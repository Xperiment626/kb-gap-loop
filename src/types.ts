export type Outcome = "answered" | "unknown" | "escalated";

/** A raw conversation log line as it arrives from the support channel. */
export interface RawLog {
  ts: string;
  conversation_id: string;
  question: string;
  outcome: Outcome;
  kb_ids: string[];
}

/**
 * What we keep. Answered questions keep only their outcome and the KB entries used:
 * no text. Unanswered ones keep a PII-redacted question, because that text is the
 * signal for what's missing.
 */
export interface StoredEvent {
  ts: string;
  conversation_id: string;
  outcome: Outcome;
  kb_ids: string[];
  redacted_question?: string;
}

export interface KbEntry {
  id: string;
  title: string;
  body: string;
  version: number;
  source?: string;
  approved_by?: string;
  approved_at?: string;
}

export interface Gap {
  id: string;
  label: string;
  questions: string[];
  count: number;
  escalations: number;
}

export interface SourceQuote {
  source: string;
  quote: string;
}

export type ProposalStatus = "pending" | "approved" | "rejected" | "published" | "blocked";

export interface Proposal {
  id: string;
  gap_id: string;
  kind: "new_entry" | "needs_sme";
  title: string;
  body: string;
  quotes: SourceQuote[];
  open_questions: string[];
  grounding_errors: string[];
  status: ProposalStatus;
  created_at: string;
  reviewed_by?: string;
  reviewed_at?: string;
  review_note?: string;
}

export interface EvalCase {
  id: string;
  question: string;
  expect: "answer" | "unknown";
  must_contain?: string[];
}

export interface AnswerResult {
  status: "answered" | "unknown";
  answer: string;
  kb_ids: string[];
}

export interface EvalScore {
  kb_version: string;
  total: number;
  passed: number;
  answer_rate_on_answerable: number;
  false_answers_on_unanswerable: number;
  failures: { id: string; reason: string }[];
}
