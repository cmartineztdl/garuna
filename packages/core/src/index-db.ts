import { Database } from "bun:sqlite";
import { join } from "node:path";
import { BACKGROUND_PROMPTS } from "./background";
import { cosine, type Embedder } from "./embed";
import type { Status } from "./note";
import type { Store, StoredNote } from "./store";

export interface IndexedNote {
  id: string;
  scope: string;
  status: Status;
  tags: string[];
  body: string;
  /** Embedding of the rule text. */
  vector: Float32Array;
  /** Embeddings of the rule text, then of `when` (if any), then of each example prompt. */
  vectors: Float32Array[];
  /** Per vector: mean and standard deviation of its cosine against generic prompts. */
  cal: [number, number][];
  /** First vector that is matched against prompts: 1 when the note has a `when` line (the rule text then only serves duplicates and search). */
  from: number;
  /** Embeddings of the prompts the note must not come up for. */
  neg: Float32Array[];
  /** Text whose words count for the word bonus: `when` if there is one, else the rule text. */
  match: string;
  triggers: string[];
}

/** What a note is matched with, as written in its frontmatter. */
export interface MatchParts {
  body: string;
  when?: string;
  examples?: string[];
  not?: string[];
  triggers?: string[];
}

const clean = (xs?: string[]) => (xs ?? []).map((x) => x.trim()).filter(Boolean);

export interface SyncResult {
  added: number;
  updated: number;
  removed: number;
  errors: { path: string; error: string }[];
}

/** How one note scores against one query. */
export interface NoteScore {
  note: IndexedNote;
  /** Cosine of the rule text (used for duplicates and conflicts). */
  score: number;
  /** Best cosine over rule text and examples. */
  best: number;
  /** Best calibrated score over rule text and examples: (cos − mean) / sd. */
  cal: number;
  /** Closest counter-example (`not`), or -1. At or above `best`, the note stays out. */
  neg: number;
}

const toBlob = (vs: Float32Array[]) => {
  const out = new Float32Array(vs.reduce((a, v) => a + v.length, 0));
  let o = 0;
  for (const v of vs) {
    out.set(v, o);
    o += v.length;
  }
  return new Uint8Array(out.buffer);
};
const fromBlob = (b: Uint8Array, dim: number) => {
  const all = new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
  const out: Float32Array[] = [];
  for (let i = 0; i < all.length; i += dim) out.push(all.subarray(i, i + dim));
  return out;
};

function calibrate(v: Float32Array, background: Float32Array[]): [number, number] {
  const c = background.map((b) => cosine(v, b));
  const mean = c.reduce((a, x) => a + x, 0) / c.length;
  const sd = Math.sqrt(c.reduce((a, x) => a + (x - mean) ** 2, 0) / c.length);
  return [mean, Math.max(sd, 0.01)]; // floor: a note that matches nothing generic must not explode
}

type Extra = Pick<IndexedNote, "from" | "match" | "triggers">;
const partsOf = (n: StoredNote): MatchParts => ({ body: n.body, when: n.meta.when, examples: n.meta.examples, not: n.meta.not, triggers: n.meta.triggers });
/** Texts embedded for matching, in order: rule text, `when`, examples. */
const positives = (p: MatchParts) => [p.body, ...clean(p.when ? [p.when] : []), ...clean(p.examples)];
const extraOf = (p: MatchParts): Extra => {
  const when = p.when?.trim();
  return { from: when ? 1 : 0, match: when || p.body, triggers: clean(p.triggers) };
};

/**
 * Rebuildable cache of note metadata + embeddings. Brute-force cosine search is
 * fine for thousands of short notes; swap in sqlite-vec behind this class if needed.
 */
export class NoteIndex {
  private db: Database;
  private background: Float32Array[] | null = null;

  constructor(
    private store: Store,
    private embedder: Embedder,
    path: string = join(store.root, "index.sqlite"),
  ) {
    this.db = new Database(path, { create: true });
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value BLOB NOT NULL)");
    this.ensureLayout();
  }

  /**
   * Vectors from different models, background sets or index layouts must never mix: rebuild on change.
   * v4: rule text + example prompts per note, each with a calibration against BACKGROUND_PROMPTS.
   * v5: a `when` line matched instead of the rule text, counter-examples and triggers.
   */
  private ensureLayout(): void {
    const want = `${this.embedder.modelId}@${this.embedder.dim}@v5@bg${Bun.hash(BACKGROUND_PROMPTS.join("\n")).toString(16)}`;
    const row = this.db.query<{ value: string }, []>("SELECT value FROM meta WHERE key = 'model'").get();
    if (String(row?.value ?? "") !== want) {
      this.db.exec("DROP TABLE IF EXISTS notes");
      this.db.query("DELETE FROM meta WHERE key = 'background'").run();
      this.db.query("INSERT OR REPLACE INTO meta (key, value) VALUES ('model', ?)").run(want);
    }
    this.db.exec(`CREATE TABLE IF NOT EXISTS notes (
      id TEXT PRIMARY KEY, scope TEXT NOT NULL, status TEXT NOT NULL, tags TEXT NOT NULL DEFAULT '[]',
      body TEXT NOT NULL, hash TEXT NOT NULL, vectors BLOB NOT NULL, cal TEXT NOT NULL,
      neg BLOB NOT NULL, extra TEXT NOT NULL)`);
  }

  private async backgroundVectors(): Promise<Float32Array[]> {
    if (this.background) return this.background;
    const row = this.db.query<{ value: Uint8Array }, []>("SELECT value FROM meta WHERE key = 'background'").get();
    if (row) this.background = fromBlob(row.value, this.embedder.dim);
    else {
      this.background = await this.embedder.embed(BACKGROUND_PROMPTS, "query");
      this.db.query("INSERT OR REPLACE INTO meta (key, value) VALUES ('background', ?)").run(toBlob(this.background));
    }
    return this.background;
  }

  /** Brings the index in line with the notes on disk (hand edits included). */
  async sync(): Promise<SyncResult> {
    const { notes, errors } = this.store.list();
    const existing = new Map(
      this.db.query<{ id: string; hash: string }, []>("SELECT id, hash FROM notes").all().map((r) => [r.id, r.hash]),
    );
    const stale: StoredNote[] = notes.filter((n) => existing.get(n.meta.id) !== n.hash);
    const parts = stale.map((n) => partsOf(n));
    const texts = parts.map((p) => [...positives(p), ...clean(p.not)]);
    const flat = texts.length ? await this.embedder.embed(texts.flat(), "query") : [];
    const bg = stale.length ? await this.backgroundVectors() : [];
    const upsert = this.db.query(
      "INSERT OR REPLACE INTO notes (id, scope, status, tags, body, hash, vectors, cal, neg, extra) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const seen = new Set(notes.map((n) => n.meta.id));
    const gone = [...existing.keys()].filter((id) => !seen.has(id));
    this.db.transaction(() => {
      let o = 0;
      stale.forEach((n, i) => {
        const all = flat.slice(o, o + texts[i]!.length);
        o += texts[i]!.length;
        const p = parts[i]!;
        const vs = all.slice(0, positives(p).length);
        upsert.run(n.meta.id, n.meta.scope, n.meta.status, JSON.stringify(n.meta.tags), n.body, n.hash, toBlob(vs), JSON.stringify(vs.map((v) => calibrate(v, bg))), toBlob(all.slice(vs.length)), JSON.stringify(extraOf(p)));
      });
      for (const id of gone) this.db.query("DELETE FROM notes WHERE id = ?").run(id);
    })();
    const added = stale.filter((n) => !existing.has(n.meta.id)).length;
    return { added, updated: stale.length - added, removed: gone.length, errors };
  }

  /** Decoded rows by id, reused while the row's hash is unchanged (another process may rewrite rows). */
  private decoded = new Map<string, { hash: string; note: IndexedNote }>();

  candidates(scopes: string[], statuses: Status[] = ["active"]): IndexedNote[] {
    if (scopes.length === 0) return [];
    const sp = scopes.map(() => "?").join(",");
    const st = statuses.map(() => "?").join(",");
    const rows = this.db
      .query<{ id: string; hash: string }, string[]>(`SELECT id, hash FROM notes WHERE scope IN (${sp}) AND status IN (${st})`)
      .all(...scopes, ...statuses);
    const full = this.db.query<{ id: string; scope: string; status: Status; tags: string; body: string; hash: string; vectors: Uint8Array; cal: string; neg: Uint8Array; extra: string }, [string]>(
      "SELECT id, scope, status, tags, body, hash, vectors, cal, neg, extra FROM notes WHERE id = ?",
    );
    const out: IndexedNote[] = [];
    for (const { id, hash } of rows) {
      const hit = this.decoded.get(id);
      if (hit?.hash === hash) {
        out.push(hit.note);
        continue;
      }
      const r = full.get(id);
      if (!r) continue;
      const vectors = fromBlob(r.vectors, this.embedder.dim);
      const note: IndexedNote = { id: r.id, scope: r.scope, status: r.status, body: r.body, tags: JSON.parse(r.tags) as string[], vector: vectors[0]!, vectors, cal: JSON.parse(r.cal) as [number, number][], neg: fromBlob(r.neg, this.embedder.dim), ...(JSON.parse(r.extra) as Extra) };
      this.decoded.set(id, { hash: r.hash, note });
      out.push(note);
    }
    if (this.decoded.size > 2 * rows.length + 1000) this.decoded.clear(); // bounded; refills on the next call
    return out;
  }

  /** Nearest notes by rule text only (duplicates, conflicts, search), best first. */
  nearest(vector: Float32Array, scopes: string[], statuses: Status[] = ["active"]): { note: IndexedNote; score: number }[] {
    return this.candidates(scopes, statuses)
      .map((note) => ({ note, score: cosine(vector, note.vector) }))
      .sort((a, b) => b.score - a.score);
  }

  /**
   * Every candidate scored against a query, over what each note is matched with (its `when` line
   * or rule text, and its example prompts). Hot path: plain loops. `override` stands in for the
   * stored note with the same id, or is added: a draft being tried before it is saved.
   */
  score(vector: Float32Array, scopes: string[], statuses: Status[] = ["active"], override?: IndexedNote): NoteScore[] {
    const dim = vector.length;
    const out: NoteScore[] = [];
    const dot = (v: Float32Array) => {
      let c = 0;
      for (let k = 0; k < dim; k++) c += vector[k]! * v[k]!;
      return c;
    };
    const pool = override ? [...this.candidates(scopes, statuses).filter((n) => n.id !== override.id), override] : this.candidates(scopes, statuses);
    for (const note of pool) {
      let best = -1;
      let cal = Number.NEGATIVE_INFINITY;
      let rule = 0;
      for (let i = 0; i < note.vectors.length; i++) {
        const c = dot(note.vectors[i]!);
        if (i === 0) rule = c;
        if (i < note.from) continue;
        const m = note.cal[i];
        const z = m ? (c - m[0]) / m[1] : c;
        if (c > best) best = c;
        if (z > cal) cal = z;
      }
      let neg = -1;
      for (const v of note.neg) neg = Math.max(neg, dot(v));
      out.push({ note, score: rule, best, cal, neg });
    }
    return out;
  }

  /** A note as the index would hold it, without storing it: for trying a draft against a prompt. */
  async build(base: Pick<IndexedNote, "id" | "scope" | "status" | "tags">, p: MatchParts): Promise<IndexedNote> {
    const pos = positives(p);
    const all = await this.embedder.embed([...pos, ...clean(p.not)], "query");
    const bg = await this.backgroundVectors();
    const vectors = all.slice(0, pos.length);
    return { ...base, body: p.body, vector: vectors[0]!, vectors, cal: vectors.map((v) => calibrate(v, bg)), neg: all.slice(pos.length), ...extraOf(p) };
  }

  close(): void {
    this.db.close();
  }
}
