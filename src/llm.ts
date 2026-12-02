import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { rank } from "./text.js";
import type { AnswerResult, Gap, KbEntry, SourceQuote } from "./types.js";

/** The two places the loop needs judgment. Everything else is deterministic code. */
export interface Llm {
  /** Answer a customer question using only the given KB entries. */
  answer(question: string, kb: KbEntry[]): Promise<AnswerResult>;
  /** Draft a KB entry for a gap, using only the given source documents. */
  draft(gap: Gap, sources: Record<string, string>): Promise<DraftOutput>;
}

export const DraftSchema = z.object({
  kind: z.enum(["new_entry", "needs_sme"]),
  title: z.string().min(3).max(120),
  body: z.string().max(1500),
  quotes: z.array(z.object({ source: z.string(), quote: z.string().min(10) })).max(8),
  open_questions: z.array(z.string()).max(5),
});
export type DraftOutput = z.infer<typeof DraftSchema>;

const AnswerSchema = z.object({
  status: z.enum(["answered", "unknown"]),
  answer: z.string(),
  kb_ids: z.array(z.string()),
});

export const DEFAULT_MODEL = "claude-haiku-5-5";

const ANSWER_SYSTEM = `You are the help-center assistant for Tasko, a project management app.
Answer ONLY from the knowledge base entries provided. If they don't contain the answer, set status "unknown"
and say you'll pass the question to the team. Never guess prices, limits or policies. Keep answers under 80 words.
Always call the "respond" tool.`;

const DRAFT_SYSTEM = `You write help-center articles for Tasko from internal source documents.
Rules:
- Use ONLY facts stated in the sources. Every fact must be backed by a quote copied EXACTLY (verbatim) from a source.
- Write for customers: short, plain language, steps where useful. No internal names or owners.
- If the sources don't answer the customers' questions, return kind "needs_sme" with an empty body and list the
  open questions a subject-matter expert must answer. Do not invent an answer.
Always call the "draft_entry" tool.`;

export class ClaudeLlm implements Llm {
  constructor(
    private client: Anthropic = new Anthropic(),
    private model: string = process.env.ANTHROPIC_MODEL ?? DEFAULT_MODEL,
  ) {}

  private async callTool<T>(system: string, user: string, tool: Anthropic.Tool, schema: z.ZodType<T>): Promise<T> {
    const res = await this.client.messages.create({
      model: this.model,
      max_tokens: 1200,
      system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
      tools: [tool],
      tool_choice: { type: "tool", name: tool.name },
      messages: [{ role: "user", content: user }],
    });
    const block = res.content.find((b) => b.type === "tool_use");
    if (!block || block.type !== "tool_use") throw new Error(`model did not call ${tool.name}`);
    return schema.parse(block.input);
  }

  answer(question: string, kb: KbEntry[]): Promise<AnswerResult> {
    const context = kb.map((e) => `<entry id="${e.id}">\n# ${e.title}\n${e.body}\n</entry>`).join("\n");
    return this.callTool(
      ANSWER_SYSTEM,
      `<knowledge_base>\n${context}\n</knowledge_base>\n\nCustomer question: ${question}`,
      {
        name: "respond",
        description: "Reply to the customer.",
        input_schema: {
          type: "object",
          properties: {
            status: { type: "string", enum: ["answered", "unknown"] },
            answer: { type: "string" },
            kb_ids: { type: "array", items: { type: "string" }, description: "ids of entries used" },
          },
          required: ["status", "answer", "kb_ids"],
        },
      },
      AnswerSchema,
    );
  }

  draft(gap: Gap, sources: Record<string, string>): Promise<DraftOutput> {
    const docs = Object.entries(sources).map(([name, text]) => `<source name="${name}">\n${text}\n</source>`).join("\n");
    return this.callTool(
      DRAFT_SYSTEM,
      `${docs}\n\nCustomers asked these questions and the assistant could not answer:\n${gap.questions.map((q) => `- ${q}`).join("\n")}\n\nDraft one help-center entry that answers them.`,
      {
        name: "draft_entry",
        description: "Propose a help-center entry for human review.",
        input_schema: {
          type: "object",
          properties: {
            kind: { type: "string", enum: ["new_entry", "needs_sme"] },
            title: { type: "string" },
            body: { type: "string" },
            quotes: {
              type: "array",
              items: {
                type: "object",
                properties: { source: { type: "string" }, quote: { type: "string" } },
                required: ["source", "quote"],
              },
            },
            open_questions: { type: "array", items: { type: "string" } },
          },
          required: ["kind", "title", "body", "quotes", "open_questions"],
        },
      },
      DraftSchema,
    );
  }
}

/**
 * Deterministic stand-in so the whole loop runs in tests, CI and demos without an API key.
 * It retrieves lexically instead of reasoning; numbers it produces measure the loop, not Claude.
 */
export class OfflineLlm implements Llm {
  async answer(question: string, kb: KbEntry[]): Promise<AnswerResult> {
    const [top] = rank(question, kb, (e) => `${e.title} ${e.title} ${e.body}`);
    if (!top || top.score < 1.5) return { status: "unknown", answer: "I'll pass this to the team.", kb_ids: [] };
    return { status: "answered", answer: top.item.body, kb_ids: [top.item.id] };
  }

  async draft(gap: Gap, sources: Record<string, string>): Promise<DraftOutput> {
    const paragraphs = Object.entries(sources).flatMap(([source, text]) =>
      text.split(/\n\s*\n/).filter((p) => !p.startsWith("#")).map((p) => ({ source, text: p.trim() })),
    );
    const query = gap.questions.join(" ");
    const hits = rank(query, paragraphs, (p) => p.text).filter((h) => h.score >= 2);
    if (hits.length === 0) {
      return {
        kind: "needs_sme",
        title: `Open question: ${gap.label}`,
        body: "",
        quotes: [],
        open_questions: [`Customers ask: "${gap.questions[0]}". What should we tell them?`],
      };
    }
    const source = hits[0].item.source;
    const chosen = hits.filter((h) => h.item.source === source).slice(0, 3).map((h) => h.item);
    const heading = /^#\s*(.+?)(?:\s*\(.*\))?\s*$/m.exec(sources[source])?.[1] ?? gap.label;
    return {
      kind: "new_entry",
      title: heading,
      body: chosen.map((p) => p.text).join("\n\n"),
      quotes: chosen.map((p) => ({ source, quote: p.text.split(/(?<=\.)\s/)[0] })) satisfies SourceQuote[],
      open_questions: [],
    };
  }
}
