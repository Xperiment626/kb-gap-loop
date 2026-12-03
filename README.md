# kb-gap-loop

[![ci](https://github.com/Xperiment626/kb-gap-loop/actions/workflows/ci.yml/badge.svg)](https://github.com/Xperiment626/kb-gap-loop/actions/workflows/ci.yml)

**Interactive demo (runs in the browser, no API calls):** https://xperiment626.github.io/ai-demos/kb.html

**A support assistant that gets better every week, with a person approving every change.**

When an AI help-center assistant can't answer something, that question is the most useful data you have. `kb-gap-loop` turns those misses into reviewed, grounded knowledge-base articles. It only ships them when the eval set says the assistant got better and not worse.

```
 Observe ──▶ Diagnose ──▶ Propose ──▶ Approve ──▶ Publish ──▶ Measure
 logs, PII    cluster      Claude       named      eval-gated   answer rate,
 redacted     misses into  drafts from  human      (blocked on  false answers,
              gaps         source docs  reviewer   regressions) per-case diffs
     ▲                                                              │
     └──────────────────────────── next week ◀──────────────────────┘
```

The demo domain is a project-management SaaS ("Tasko") with a 5-article help center, 33 support conversations and 5 internal source documents (billing, SSO, export, API, deletion).

## What each step does

| Step | How | Why it's built that way |
|---|---|---|
| **Observe** | Ingest conversation logs. Answered conversations keep only outcome + articles used. Unanswered ones keep the question **with emails, phones and card numbers redacted**. | Data minimization: the loop never stores text it doesn't need. |
| **Diagnose** | Cluster unanswered questions by token overlap (synonyms like SAML/Okta → `sso`). One-off questions are ignored. Gaps are ranked by volume and escalations. | Deterministic and free. The model is only used where judgment is needed. |
| **Propose** | Claude drafts an article per gap **using only the internal sources**, with a verbatim quote for every fact. Code then verifies every quote exists in the named source and every number in the draft appears in a source. If the sources don't cover it (e.g. "do you have Gantt charts?"), the draft becomes `needs_sme` with questions for an expert instead of an invented answer. | Hallucinated policies are the main risk of auto-generated help content. Ungrounded drafts are `blocked` before a human ever sees them. |
| **Approve** | `approve <id> --by "Name"` / `reject`. Needs a named reviewer and is written to an append-only audit log. `needs_sme` drafts can't be approved. | A person owns every change that reaches customers. |
| **Publish** | Build a candidate KB, run the **same eval set** on current vs. candidate, publish only if nothing regresses and the assistant doesn't start answering questions it should decline. | Every content change is scored before it ships, like a test suite for prompts and knowledge. |
| **Measure** | Answer rate on answerable questions, false answers on out-of-scope ones (weather, discount codes, features that don't exist), required facts per answer, KB version hash. | Answer rate alone rewards making things up; the out-of-scope cases catch that. |

## Run it

```bash
npm install
npm run demo          # whole loop, offline, in a temp folder: no API key, no cost
npm test              # 18 tests
```

The offline demo uses a deterministic stand-in for Claude (lexical retrieval instead of reasoning). Its numbers show the loop working, not model quality. On the sample data:

```
# Measure (before)   kb 069665b906: 7/14 passed, answer rate 36%, false answers 0
# Diagnose           refunds (4 asks, 1 escalated), SSO (4), export (4), API limits (3), deletion (2), Gantt (2)
# Propose            5 grounded drafts + 1 needs_sme (Gantt: not in any source)
# Publish            eval 7/14 → 13/14, published 5 entries
# Measure (after)    answer rate 91%, false answers 0, 1 remaining failure listed
```

With Claude, step by step:

```bash
export ANTHROPIC_API_KEY=...
npm run loop -- observe
npm run loop -- measure
npm run loop -- diagnose
npm run loop -- propose
npm run loop -- review
npm run loop -- approve prop-9632e7db --by "Iñaki" --note "matches finance policy"
npm run loop -- publish
```

State is plain JSON in `./state` (events, gaps, proposals, kb, audit.jsonl), so every step can be inspected and diffed.

## Design notes

- **Claude is called in two places only**: answering customers (forced `respond` tool, KB-only) and drafting articles (forced `draft_entry` tool). Both outputs are validated with Zod; system prompts use prompt caching.
- **Grounding is checked in code, not trusted.** The model must quote its sources; the quotes are string-matched against the files.
- **The publish gate compares per case**, so a change that fixes five questions but breaks one is blocked and the broken case is named.
- **Offline mode everywhere** (`--offline`) so tests, CI and demos never spend money.

## Layout

```
src/
  loop.ts     observe, diagnose, propose, review, evaluate, publish
  llm.ts      Claude client (tool use + Zod) and offline stand-in
  pii.ts      redaction
  text.ts     tokenizer, BM25, Jaccard
  store.ts    JSON file state + audit log
  cli.ts      commands
data/         seed KB, internal sources, conversation logs, eval cases
tests/        vitest
```

## License

MIT
