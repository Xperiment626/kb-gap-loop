// Redact personal data before anything is stored or sent to a model.
// Pattern-based on purpose: predictable, auditable, and good enough for support logs.
// Swap in a dedicated PII service for regulated data.

const RULES: [RegExp, string][] = [
  [/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email]"],
  [/\b(?:\+?\d{1,3}[\s.-]?)?(?:\(?\d{3}\)?[\s.-]?)\d{3}[\s.-]?\d{4}\b/g, "[phone]"],
  [/\b(?:\d[ -]?){13,19}\b/g, "[card]"],
  [/\b\d{3}-\d{2}-\d{4}\b/g, "[ssn]"],
];

export function redact(text: string): string {
  return RULES.reduce((t, [re, label]) => t.replace(re, label), text);
}

export function containsPii(text: string): boolean {
  return RULES.some(([re]) => new RegExp(re.source, re.flags).test(text));
}
