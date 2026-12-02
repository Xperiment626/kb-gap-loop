import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Gap, KbEntry, Proposal, StoredEvent } from "./types.js";

interface Files {
  events: StoredEvent[];
  kb: KbEntry[];
  gaps: Gap[];
  proposals: Proposal[];
}

/** Plain JSON files: easy to inspect, diff and back up. Swap for a database later. */
export class Store {
  constructor(readonly dir: string) {
    mkdirSync(dir, { recursive: true });
  }

  exists(name: keyof Files): boolean {
    return existsSync(join(this.dir, `${name}.json`));
  }

  load<K extends keyof Files>(name: K, fallback: Files[K]): Files[K] {
    const p = join(this.dir, `${name}.json`);
    return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as Files[K]) : fallback;
  }

  save<K extends keyof Files>(name: K, value: Files[K]): void {
    writeFileSync(join(this.dir, `${name}.json`), JSON.stringify(value, null, 2));
  }

  /** Append-only record of who approved what and what each publish did to the scores. */
  audit(entry: Record<string, unknown>): void {
    appendFileSync(join(this.dir, "audit.jsonl"), JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n");
  }

  readText(path: string): string {
    return readFileSync(path, "utf8");
  }

  readJson<T>(path: string): T {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  }

  readJsonl<T>(path: string): T[] {
    return readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as T);
  }
}
