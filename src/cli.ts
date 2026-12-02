#!/usr/bin/env node
// kb-gap-loop CLI. State lives in ./state (JSON files) so every step is inspectable and diffable.
//
//   npm run loop -- observe              ingest logs (PII redacted), print health
//   npm run loop -- diagnose             cluster unanswered questions into gaps
//   npm run loop -- propose              Claude drafts grounded KB entries for top gaps
//   npm run loop -- review               list proposals waiting for a human
//   npm run loop -- approve <id> --by "Name" [--note "..."]
//   npm run loop -- reject  <id> --by "Name" --note "why"
//   npm run loop -- publish              eval-gated publish of approved proposals
//   npm run loop -- measure              score the current KB on the eval set
//   npm run demo                         whole loop offline in a temp folder
//
// Add --offline to any step to use the deterministic stand-in instead of Claude.

import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { ClaudeLlm, OfflineLlm, type Llm } from "./llm.js";
import { evaluate, findGaps, health, ingest, propose, publish, review } from "./loop.js";
import { Store } from "./store.js";
import type { EvalCase, KbEntry, RawLog } from "./types.js";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    offline: { type: "boolean", default: false },
    by: { type: "string" },
    note: { type: "string" },
    state: { type: "string", default: "state" },
    data: { type: "string", default: "data" },
  },
});

const [cmd, arg] = positionals;
const pct = (x: number) => `${Math.round(x * 100)}%`;

function llm(): Llm {
  if (values.offline) return new OfflineLlm();
  if (!process.env.ANTHROPIC_API_KEY) {
    console.error("ANTHROPIC_API_KEY is not set. Add --offline to run without it.");
    process.exit(2);
  }
  return new ClaudeLlm();
}

async function run(store: Store, data: string, command: string, id?: string): Promise<void> {
  const cases = store.readJson<EvalCase[]>(join(data, "evals/cases.json"));
  const sources = Object.fromEntries(
    readdirSync(join(data, "sources")).filter((f) => f.endsWith(".md")).map((f) => [f, store.readText(join(data, "sources", f))]),
  );

  switch (command) {
    case "observe": {
      const raw = store.readJsonl<RawLog>(join(data, "logs/conversations.jsonl"));
      const events = ingest(raw);
      store.save("events", events);
      if (!store.exists("kb")) store.save("kb", store.readJson<KbEntry[]>(join(data, "kb.seed.json")));
      const h = health(events);
      console.log(`${h.conversations} conversations · answered ${pct(h.answer_rate)} · escalated ${pct(h.escalation_rate)}`);
      return;
    }
    case "diagnose": {
      const gaps = findGaps(store.load("events", []));
      store.save("gaps", gaps);
      for (const g of gaps) console.log(`${g.id}  ${String(g.count).padStart(2)} asks, ${g.escalations} escalated  "${g.label}"  e.g. ${g.questions[0]}`);
      return;
    }
    case "propose": {
      const existing = store.load("proposals", []);
      const fresh = await propose(llm(), store.load("gaps", []), sources, existing);
      store.save("proposals", [...existing, ...fresh]);
      for (const p of fresh)
        console.log(`${p.id}  ${p.status.padEnd(8)} ${p.kind.padEnd(10)} ${p.title}${p.grounding_errors.length ? `  ⚠ ${p.grounding_errors[0]}` : ""}`);
      return;
    }
    case "review": {
      for (const p of store.load("proposals", []).filter((x) => x.status === "pending" || x.status === "blocked")) {
        console.log(`\n── ${p.id} [${p.status}] ${p.kind}: ${p.title}`);
        if (p.body) console.log(p.body);
        for (const q of p.quotes) console.log(`   source ${q.source}: "${q.quote}"`);
        for (const q of p.open_questions) console.log(`   ? ${q}`);
        for (const e of p.grounding_errors) console.log(`   ⚠ ${e}`);
      }
      return;
    }
    case "approve":
    case "reject": {
      if (!id || !values.by) throw new Error(`usage: ${command} <proposal-id> --by "Your Name"`);
      const proposals = store.load("proposals", []);
      const i = proposals.findIndex((p) => p.id === id);
      if (i < 0) throw new Error(`no proposal ${id}`);
      proposals[i] = review(proposals[i], command, values.by, values.note);
      store.save("proposals", proposals);
      store.audit({ action: command, proposal: id, by: values.by, note: values.note });
      console.log(`${id} ${proposals[i].status} by ${values.by}`);
      return;
    }
    case "publish": {
      const proposals = store.load("proposals", []);
      const approved = proposals.filter((p) => p.status === "approved");
      const out = await publish(llm(), store.load("kb", []), approved, cases);
      console.log(`eval before: ${out.before.passed}/${out.before.total} (answer rate ${pct(out.before.answer_rate_on_answerable)})`);
      console.log(`eval after:  ${out.after.passed}/${out.after.total} (answer rate ${pct(out.after.answer_rate_on_answerable)})`);
      if (out.published) {
        store.save("kb", out.kb);
        store.save("proposals", proposals.map((p) => (p.status === "approved" ? { ...p, status: "published" as const } : p)));
      }
      store.audit({ action: "publish", published: out.published, reason: out.reason, before: out.before.kb_version, after: out.after.kb_version, approved: approved.map((p) => p.id) });
      console.log(out.published ? `published ${approved.length} entries (kb ${out.after.kb_version})` : `NOT published: ${out.reason}`);
      return;
    }
    case "measure": {
      const score = await evaluate(llm(), store.load("kb", []), cases);
      store.audit({ action: "measure", ...score });
      console.log(`kb ${score.kb_version}: ${score.passed}/${score.total} passed, answer rate ${pct(score.answer_rate_on_answerable)}, false answers ${score.false_answers_on_unanswerable}`);
      for (const f of score.failures) console.log(`  ✗ ${f.id}: ${f.reason}`);
      return;
    }
    case "demo": {
      const demoStore = new Store(mkdtempSync(join(tmpdir(), "kb-gap-loop-")));
      console.log(`Demo state in ${demoStore.dir}\n\n# Observe`);
      await run(demoStore, data, "observe");
      console.log("\n# Measure (before)");
      await run(demoStore, data, "measure");
      console.log("\n# Diagnose");
      await run(demoStore, data, "diagnose");
      console.log("\n# Propose");
      await run(demoStore, data, "propose");
      console.log("\n# Approve (demo reviewer approves every grounded draft; in real use a person does this)");
      for (const p of demoStore.load("proposals", []).filter((x) => x.status === "pending" && x.kind === "new_entry"))
        await run(demoStore, data, "approve", p.id).catch(() => undefined);
      console.log("\n# Publish (gated by evals)");
      await run(demoStore, data, "publish");
      console.log("\n# Measure (after)");
      await run(demoStore, data, "measure");
      return;
    }
    default:
      console.log("commands: observe | diagnose | propose | review | approve | reject | publish | measure | demo  (add --offline to skip API calls)");
  }
}

if (cmd === "demo") values.by ??= "demo-reviewer";
run(new Store(values.state!), values.data!, cmd ?? "help", arg).catch((e: Error) => {
  console.error(e.message);
  process.exit(1);
});
