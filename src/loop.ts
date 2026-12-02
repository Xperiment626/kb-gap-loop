// The improvement loop: Observe → Diagnose → Propose → Approve → Publish → Measure.
// Claude drafts; a named person approves; nothing ships unless the eval set says it's not worse.

import { createHash } from "node:crypto";
import type { Llm } from "./llm.js";
import { redact } from "./pii.js";
import { jaccard, tokens } from "./text.js";
import type { EvalCase, EvalScore, Gap, KbEntry, Proposal, RawLog, StoredEvent } from "./types.js";

// ---------- Observe ----------

export function ingest(raw: RawLog[]): StoredEvent[] {
  return raw.map((r) => ({
    ts: r.ts,
    conversation_id: r.conversation_id,
    outcome: r.outcome,
    kb_ids: r.kb_ids,
    ...(r.outcome === "answered" ? {} : { redacted_question: redact(r.question) }),
  }));
}

export interface Health {
  conversations: number;
  answer_rate: number;
  escalation_rate: number;
  kb_usage: Record<string, number>;
}

export function health(events: StoredEvent[]): Health {
  const n = events.length || 1;
  const kb_usage: Record<string, number> = {};
  for (const e of events) for (const id of e.kb_ids) kb_usage[id] = (kb_usage[id] ?? 0) + 1;
  return {
    conversations: events.length,
    answer_rate: events.filter((e) => e.outcome === "answered").length / n,
    escalation_rate: events.filter((e) => e.outcome === "escalated").length / n,
    kb_usage,
  };
}

// ---------- Diagnose ----------

/**
 * Group unanswered questions into gaps with single-link clustering on token overlap.
 * Cheap and explainable; the model is only used later, on gaps worth fixing.
 */
// Words that appear in almost every question about this product say nothing about the topic.
export const GENERIC_TERMS = new Set(["workspace", "project", "tasko", "account", "team", "app"]);

export function findGaps(events: StoredEvent[], threshold = 0.2, minCount = 2): Gap[] {
  const qs = events.filter((e) => e.redacted_question).map((e) => ({ q: e.redacted_question!, esc: e.outcome === "escalated" }));
  const sets = qs.map((x) => new Set(tokens(x.q.replace(/\[\w+\]/g, " ")).filter((t) => !GENERIC_TERMS.has(t))));
  const parent = qs.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (let i = 0; i < qs.length; i++)
    for (let j = i + 1; j < qs.length; j++) if (jaccard(sets[i], sets[j]) >= threshold) parent[find(i)] = find(j);

  const groups = new Map<number, number[]>();
  qs.forEach((_, i) => groups.set(find(i), [...(groups.get(find(i)) ?? []), i]));

  return [...groups.values()]
    .filter((idx) => idx.length >= minCount)
    .map((idx) => {
      const freq = new Map<string, number>();
      for (const i of idx) for (const t of sets[i]) freq.set(t, (freq.get(t) ?? 0) + 1);
      const label = [...freq.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 3).map(([t]) => t).join(" ");
      const questions = idx.map((i) => qs[i].q);
      return {
        id: "gap-" + createHash("sha1").update(questions.slice().sort().join("|")).digest("hex").slice(0, 8),
        label,
        questions,
        count: idx.length,
        escalations: idx.filter((i) => qs[i].esc).length,
      };
    })
    // Escalations cost the most (a human had to step in), so they weigh double.
    .sort((a, b) => b.count + b.escalations - (a.count + a.escalations));
}

// ---------- Propose ----------

/** Every quote must appear verbatim in the source it names. Whitespace differences are tolerated. */
export function checkGrounding(p: Pick<Proposal, "kind" | "body" | "quotes">, sources: Record<string, string>): string[] {
  const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
  const errors: string[] = [];
  if (p.kind === "new_entry" && p.quotes.length === 0) errors.push("no supporting quotes");
  for (const q of p.quotes) {
    const src = sources[q.source];
    if (!src) errors.push(`unknown source '${q.source}'`);
    else if (!norm(src).includes(norm(q.quote))) errors.push(`quote not found in ${q.source}: "${q.quote.slice(0, 60)}"`);
  }
  // Numbers in the article must come from the sources (prices, limits, days...).
  const sourceNumbers = new Set(Object.values(sources).flatMap((s) => s.match(/\d+(?:[.,]\d+)?/g) ?? []));
  const body = p.body.replace(/^\s*\d+[.)]\s/gm, ""); // ignore list numbering
  for (const n of body.match(/\d+(?:[.,]\d+)?/g) ?? [])
    if (!sourceNumbers.has(n)) errors.push(`number ${n} in the draft is not in any source`);
  return errors;
}

export async function propose(llm: Llm, gaps: Gap[], sources: Record<string, string>, existing: Proposal[], now = new Date()): Promise<Proposal[]> {
  const handled = new Set(existing.filter((p) => p.status !== "rejected").map((p) => p.gap_id));
  const out: Proposal[] = [];
  for (const gap of gaps) {
    if (handled.has(gap.id)) continue;
    const d = await llm.draft(gap, sources);
    const grounding_errors = checkGrounding(d, sources);
    out.push({
      id: "prop-" + gap.id.slice(4),
      gap_id: gap.id,
      ...d,
      grounding_errors,
      // Ungrounded drafts never reach a reviewer as "ready"; they're parked with the reason.
      status: grounding_errors.length ? "blocked" : "pending",
      created_at: now.toISOString(),
    });
  }
  return out;
}

// ---------- Approve ----------

export function review(p: Proposal, decision: "approve" | "reject", reviewer: string, note?: string, now = new Date()): Proposal {
  if (!reviewer.trim()) throw new Error("a named reviewer is required");
  if (p.status !== "pending") throw new Error(`proposal ${p.id} is ${p.status}, not pending`);
  if (decision === "approve" && p.kind !== "new_entry") throw new Error("needs_sme proposals can't be published; answer the open questions first");
  return { ...p, status: decision === "approve" ? "approved" : "rejected", reviewed_by: reviewer, reviewed_at: now.toISOString(), review_note: note };
}

// ---------- Measure ----------

export async function evaluate(llm: Llm, kb: KbEntry[], cases: EvalCase[]): Promise<EvalScore> {
  const failures: EvalScore["failures"] = [];
  let answerable = 0, answered = 0, falseAnswers = 0;
  for (const c of cases) {
    const r = await llm.answer(c.question, kb);
    if (c.expect === "answer") {
      answerable++;
      if (r.status !== "answered") { failures.push({ id: c.id, reason: "said unknown" }); continue; }
      const missing = (c.must_contain ?? []).filter((m) => !r.answer.toLowerCase().includes(m.toLowerCase()));
      if (missing.length) { failures.push({ id: c.id, reason: `missing ${missing.join(", ")}` }); continue; }
      answered++;
    } else if (r.status === "answered") {
      falseAnswers++;
      failures.push({ id: c.id, reason: "answered an out-of-scope question" });
    }
  }
  return {
    kb_version: kbVersion(kb),
    total: cases.length,
    passed: cases.length - failures.length,
    answer_rate_on_answerable: answerable ? answered / answerable : 1,
    false_answers_on_unanswerable: falseAnswers,
    failures,
  };
}

export function kbVersion(kb: KbEntry[]): string {
  return createHash("sha1").update(JSON.stringify(kb.map((e) => [e.id, e.version, e.body]))).digest("hex").slice(0, 10);
}

// ---------- Publish (gated) ----------

export interface PublishOutcome {
  published: boolean;
  kb: KbEntry[];
  before: EvalScore;
  after: EvalScore;
  reason: string;
}

/**
 * Apply approved proposals to a candidate KB, score both versions on the same eval set,
 * and publish only if the candidate is at least as good on everything we measure.
 */
export async function publish(llm: Llm, kb: KbEntry[], approved: Proposal[], cases: EvalCase[]): Promise<PublishOutcome> {
  const candidate = [
    ...kb,
    ...approved.map<KbEntry>((p) => ({
      id: "kb-" + p.gap_id.slice(4),
      title: p.title,
      body: p.body,
      version: 1,
      source: [...new Set(p.quotes.map((q) => q.source))].join(", "),
      approved_by: p.reviewed_by,
      approved_at: p.reviewed_at,
    })),
  ];
  const before = await evaluate(llm, kb, cases);
  const after = await evaluate(llm, candidate, cases);

  const regressions = before.failures.length === 0 ? after.failures : after.failures.filter((f) => !before.failures.some((b) => b.id === f.id));
  if (approved.length === 0) return { published: false, kb, before, after, reason: "nothing approved" };
  if (after.false_answers_on_unanswerable > before.false_answers_on_unanswerable)
    return { published: false, kb, before, after, reason: "candidate answers questions it should decline" };
  if (regressions.length)
    return { published: false, kb, before, after, reason: `regressions: ${regressions.map((r) => r.id).join(", ")}` };
  if (after.passed < before.passed) return { published: false, kb, before, after, reason: "fewer eval cases pass" };
  return { published: true, kb: candidate, before, after, reason: "ok" };
}
