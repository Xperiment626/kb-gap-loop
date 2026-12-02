import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { OfflineLlm, type Llm } from "../src/llm.js";
import { checkGrounding, evaluate, findGaps, health, ingest, kbVersion, propose, publish, review } from "../src/loop.js";
import { containsPii, redact } from "../src/pii.js";
import { rank, tokens } from "../src/text.js";
import type { EvalCase, KbEntry, Proposal, RawLog } from "../src/types.js";

const DATA = join(import.meta.dirname, "..", "data");
const logs: RawLog[] = readFileSync(join(DATA, "logs/conversations.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const kb: KbEntry[] = JSON.parse(readFileSync(join(DATA, "kb.seed.json"), "utf8"));
const cases: EvalCase[] = JSON.parse(readFileSync(join(DATA, "evals/cases.json"), "utf8"));
const sources = Object.fromEntries(readdirSync(join(DATA, "sources")).map((f) => [f, readFileSync(join(DATA, "sources", f), "utf8")]));

describe("privacy", () => {
  it("redacts emails, phones and card numbers", () => {
    const out = redact("mail jdoe@corp.com or call 555-201-3344, card 4111 1111 1111 1111");
    expect(out).toBe("mail [email] or call [phone], card [card]");
    expect(containsPii(out)).toBe(false);
  });

  it("keeps no text for answered conversations and only redacted text for the rest", () => {
    const events = ingest(logs);
    expect(events.filter((e) => e.outcome === "answered").every((e) => e.redacted_question === undefined)).toBe(true);
    expect(events.every((e) => !e.redacted_question || !containsPii(e.redacted_question))).toBe(true);
    expect(JSON.stringify(events)).not.toContain("jdoe@corp.com");
  });
});

describe("observe and diagnose", () => {
  it("computes health metrics", () => {
    const h = health(ingest(logs));
    expect(h.conversations).toBe(33);
    expect(h.answer_rate).toBeCloseTo(12 / 33);
    expect(h.kb_usage["kb-plans"]).toBe(3);
  });

  it("groups unanswered questions into topical gaps and drops one-offs", () => {
    const gaps = findGaps(ingest(logs));
    const labels = gaps.map((g) => g.label).join(" | ");
    expect(labels).toMatch(/refund/);
    expect(labels).toMatch(/sso/);
    expect(labels).toMatch(/export/);
    expect(labels).toMatch(/api|limit/);
    expect(labels).not.toMatch(/weather/); // asked once: not a gap
    expect(gaps.every((g) => g.count >= 2)).toBe(true);
    expect(labels).not.toMatch(/email/); // redaction placeholders are not topics
  });

  it("gives gaps stable ids so re-running doesn't duplicate proposals", () => {
    const ids = (raw: RawLog[]) => findGaps(ingest(raw)).map((g) => g.id).sort();
    expect(ids([...logs].reverse())).toEqual(ids(logs));
  });

  it("tokenizer maps synonyms onto one topic", () => {
    expect(tokens("Single sign-on with Okta")).toEqual(["sso", "sso"]);
    expect(tokens("I want my money back")).toContain("refund");
  });
});

describe("grounding", () => {
  const ok = { kind: "new_entry" as const, body: "Refunds are available within 14 days.", quotes: [{ source: "billing-and-refunds.md", quote: "customers can get a full refund within 14 days of their first paid charge" }] };

  it("accepts quotes that are in the source", () => {
    expect(checkGrounding(ok, sources)).toEqual([]);
  });

  it("rejects invented quotes, unknown sources and invented numbers", () => {
    expect(checkGrounding({ ...ok, quotes: [{ source: "billing-and-refunds.md", quote: "refunds are available for 60 days" }] }, sources)[0]).toMatch(/quote not found/);
    expect(checkGrounding({ ...ok, quotes: [{ source: "secret.md", quote: "anything goes here" }] }, sources)[0]).toMatch(/unknown source/);
    expect(checkGrounding({ ...ok, body: "Refunds are available within 60 days." }, sources)).toContain("number 60 in the draft is not in any source");
  });

  it("ignores list numbering", () => {
    expect(checkGrounding({ ...ok, body: "1. Open Settings\n2. Refunds within 14 days" }, sources)).toEqual([]);
  });
});

describe("propose and review", () => {
  it("drafts grounded entries and parks gaps the sources can't answer", async () => {
    const proposals = await propose(new OfflineLlm(), findGaps(ingest(logs)), sources, [], new Date("2026-12-01T00:00:00Z"));
    expect(proposals.find((p) => p.title === "Billing and refunds")?.status).toBe("pending");
    const gantt = proposals.find((p) => p.kind === "needs_sme");
    expect(gantt?.open_questions[0]).toMatch(/gantt/i);
    expect(proposals.every((p) => p.status === "blocked" || p.grounding_errors.length === 0)).toBe(true);
  });

  it("blocks drafts whose quotes are not in the sources", async () => {
    const liar: Llm = {
      answer: async () => ({ status: "unknown", answer: "", kb_ids: [] }),
      draft: async () => ({ kind: "new_entry", title: "Refunds", body: "Full refund within 90 days.", quotes: [{ source: "billing-and-refunds.md", quote: "Full refund within 90 days, no questions asked." }], open_questions: [] }),
    };
    const [p] = await propose(liar, findGaps(ingest(logs)).slice(0, 1), sources, []);
    expect(p.status).toBe("blocked");
    expect(p.grounding_errors.length).toBeGreaterThan(0);
  });

  it("does not re-propose gaps that already have an open proposal", async () => {
    const gaps = findGaps(ingest(logs));
    const first = await propose(new OfflineLlm(), gaps, sources, []);
    expect(await propose(new OfflineLlm(), gaps, sources, first)).toEqual([]);
  });

  it("requires a named reviewer and a pending, publishable proposal", () => {
    const p = { id: "p1", gap_id: "gap-1", kind: "new_entry", title: "t", body: "b", quotes: [], open_questions: [], grounding_errors: [], status: "pending", created_at: "" } as Proposal;
    expect(() => review(p, "approve", " ")).toThrow(/named reviewer/);
    const approved = review(p, "approve", "Iñaki", "looks right");
    expect(approved).toMatchObject({ status: "approved", reviewed_by: "Iñaki", review_note: "looks right" });
    expect(() => review(approved, "approve", "Iñaki")).toThrow(/not pending/);
    expect(() => review({ ...p, kind: "needs_sme" }, "approve", "Iñaki")).toThrow(/open questions/);
  });
});

describe("measure and publish", () => {
  it("scores the seed KB and changes version when content changes", async () => {
    const score = await evaluate(new OfflineLlm(), kb, cases);
    expect(score.total).toBe(14);
    expect(score.false_answers_on_unanswerable).toBe(0);
    expect(kbVersion(kb)).not.toBe(kbVersion([...kb, { id: "x", title: "x", body: "x", version: 1 }]));
  });

  it("full loop: approved grounded drafts are published and the answer rate goes up", async () => {
    const llm = new OfflineLlm();
    const proposals = await propose(llm, findGaps(ingest(logs)), sources, []);
    const approved = proposals.filter((p) => p.status === "pending" && p.kind === "new_entry").map((p) => review(p, "approve", "Iñaki"));
    const out = await publish(llm, kb, approved, cases);
    expect(out.published).toBe(true);
    expect(out.after.answer_rate_on_answerable).toBeGreaterThan(out.before.answer_rate_on_answerable);
    expect(out.kb.filter((e) => e.approved_by === "Iñaki").length).toBe(approved.length);
  });

  it("refuses to publish a change that makes the assistant answer what it should decline", async () => {
    const llm = new OfflineLlm();
    const bad = review({
      id: "p-bad", gap_id: "gap-bad", kind: "new_entry", title: "Gantt chart view", body: "Gantt chart view: Tasko has a Gantt chart timeline view for every project.",
      quotes: [], open_questions: [], grounding_errors: [], status: "pending", created_at: "",
    }, "approve", "Someone");
    const out = await publish(llm, kb, [bad], cases);
    expect(out.published).toBe(false);
    expect(out.reason).toMatch(/decline/);
    expect(out.kb).toBe(kb);
  });

  it("refuses to publish when a passing case starts failing", async () => {
    // Simulates a new entry that confuses the assistant: with it in the KB, it stops answering.
    const confusable: Llm = {
      answer: async (_q, entries) =>
        entries.some((e) => e.body.includes("CONFUSING"))
          ? { status: "unknown", answer: "", kb_ids: [] }
          : { status: "answered", answer: entries.map((e) => e.body).join(" "), kb_ids: [] },
      draft: async () => { throw new Error("unused"); },
    };
    const entry = review({ id: "p2", gap_id: "gap-2", kind: "new_entry", title: "Noise", body: "CONFUSING text.", quotes: [], open_questions: [], grounding_errors: [], status: "pending", created_at: "" }, "approve", "A");
    const out = await publish(confusable, kb, [entry], cases.filter((c) => c.id.startsWith("seed")));
    expect(out.before.passed).toBe(3);
    expect(out.published).toBe(false);
    expect(out.reason).toMatch(/regressions: seed-1/);
  });
});

describe("retrieval", () => {
  it("ranks the right entry first", () => {
    expect(rank("how much does the team plan cost", kb, (e) => `${e.title} ${e.body}`)[0].item.id).toBe("kb-plans");
  });
});
