// Small, dependency-free text helpers: tokenizing, lexical retrieval and clustering.
// Deterministic on purpose: the loop should only spend model calls where judgment is needed.

const STOP = new Set(
  `a an the and or but if of to in on at for with from by is are was were be been can could do does did
   how what when where which who why we i you our my your it its this that these those me us they them
   there here have has had not no yes please want need get got will would should after before about into
   than then so just any all some one per via vs also`.split(/\s+/),
);

const SYNONYMS: Record<string, string> = {
  signon: "sso", saml: "sso", okta: "sso", entra: "sso", azure: "sso",
  money: "refund", refunds: "refund", refunded: "refund", refundable: "refund",
  csv: "export", excel: "export", backup: "export", download: "export",
  "429": "limit", limits: "limit", ratelimit: "limit",
  remove: "delete", deleting: "delete", deleted: "delete",
};

export function stem(word: string): string {
  if (word.length > 4 && word.endsWith("ies")) return word.slice(0, -3) + "y";
  if (word.length > 4 && word.endsWith("ing")) return word.slice(0, -3);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

export function tokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/single sign[- ]on/g, "sso")
    .replace(/rate limits?/g, "limit")
    .split(/[^a-z0-9$]+/)
    .filter((t) => t.length > 1 && !STOP.has(t))
    .map((t) => SYNONYMS[t] ?? stem(t))
    .map((t) => SYNONYMS[t] ?? t);
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

export interface Scored<T> {
  item: T;
  score: number;
}

/** BM25 over short documents. Good enough for a few hundred help-center entries. */
export function rank<T>(query: string, items: T[], textOf: (t: T) => string, k1 = 1.2, b = 0.75): Scored<T>[] {
  const docs = items.map((it) => tokens(textOf(it)));
  const avg = docs.reduce((s, d) => s + d.length, 0) / Math.max(docs.length, 1);
  const df = new Map<string, number>();
  for (const d of docs) for (const t of new Set(d)) df.set(t, (df.get(t) ?? 0) + 1);
  const q = [...new Set(tokens(query))];
  return items
    .map((item, i) => {
      const d = docs[i];
      let score = 0;
      for (const t of q) {
        const tf = d.filter((x) => x === t).length;
        if (!tf) continue;
        const n = df.get(t) ?? 0;
        const idf = Math.log(1 + (docs.length - n + 0.5) / (n + 0.5));
        score += (idf * tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * d.length) / avg));
      }
      return { item, score };
    })
    .sort((x, y) => y.score - x.score);
}
