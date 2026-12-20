import { Database } from "bun:sqlite";
import { join } from "node:path";
import { cosine, type Embedder } from "./embed";
import type { Status } from "./note";
import type { Store, StoredNote } from "./store";

export interface IndexedNote {
  id: string;
  scope: string;
  status: Status;
  tags: string[];
  body: string;
  vector: Float32Array;
}

export interface SyncResult {
  added: number;
  updated: number;
  removed: number;
  errors: { path: string; error: string }[];
}

/**
 * Rebuildable cache of note metadata + embeddings. Brute-force cosine search is
 * fine for thousands of short notes; swap in sqlite-vec behind this class if needed.
 */
export class NoteIndex {
  private db: Database;

  constructor(
    private store: Store,
    private embedder: Embedder,
    path: string = join(store.root, "index.sqlite"),
  ) {
    this.db = new Database(path, { create: true });
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    this.ensureModel();
  }

  /**
   * Vectors from different models (or index layouts) must never mix: rebuild on change.
   * v3: notes embedded as "query" (symmetric, see eval/RESULTS.md) and tags stored.
   */
  private ensureModel(): void {
    const want = `${this.embedder.modelId}@${this.embedder.dim}@v3`;
    const row = this.db.query<{ value: string }, []>("SELECT value FROM meta WHERE key = 'model'").get();
    if (row?.value !== want) {
      this.db.exec("DROP TABLE IF EXISTS notes");
      this.db.query("INSERT OR REPLACE INTO meta (key, value) VALUES ('model', ?)").run(want);
    }
    this.db.exec(`CREATE TABLE IF NOT EXISTS notes (
      id TEXT PRIMARY KEY, scope TEXT NOT NULL, status TEXT NOT NULL, tags TEXT NOT NULL DEFAULT '[]',
      body TEXT NOT NULL, hash TEXT NOT NULL, vector BLOB NOT NULL)`);
  }

  /** Brings the index in line with the notes on disk (hand edits included). */
  async sync(): Promise<SyncResult> {
    const { notes, errors } = this.store.list();
    const existing = new Map(
      this.db.query<{ id: string; hash: string }, []>("SELECT id, hash FROM notes").all().map((r) => [r.id, r.hash]),
    );
    const stale: StoredNote[] = notes.filter((n) => existing.get(n.meta.id) !== n.hash);
    const vectors = await this.embedder.embed(
      stale.map((n) => n.body),
      "query",
    );
    const upsert = this.db.query(
      "INSERT OR REPLACE INTO notes (id, scope, status, tags, body, hash, vector) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    const seen = new Set(notes.map((n) => n.meta.id));
    const gone = [...existing.keys()].filter((id) => !seen.has(id));
    this.db.transaction(() => {
      stale.forEach((n, i) => {
        const v = vectors[i]!;
        upsert.run(n.meta.id, n.meta.scope, n.meta.status, JSON.stringify(n.meta.tags), n.body, n.hash, new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
      });
      for (const id of gone) this.db.query("DELETE FROM notes WHERE id = ?").run(id);
    })();
    const added = stale.filter((n) => !existing.has(n.meta.id)).length;
    return { added, updated: stale.length - added, removed: gone.length, errors };
  }

  candidates(scopes: string[], statuses: Status[] = ["active"]): IndexedNote[] {
    if (scopes.length === 0) return [];
    const sp = scopes.map(() => "?").join(",");
    const st = statuses.map(() => "?").join(",");
    return this.db
      .query<{ id: string; scope: string; status: Status; tags: string; body: string; vector: Uint8Array }, string[]>(
        `SELECT id, scope, status, tags, body, vector FROM notes WHERE scope IN (${sp}) AND status IN (${st})`,
      )
      .all(...scopes, ...statuses)
      .map((r) => ({ ...r, tags: JSON.parse(r.tags) as string[], vector: new Float32Array(r.vector.buffer.slice(r.vector.byteOffset, r.vector.byteOffset + r.vector.byteLength)) }));
  }

  /** Nearest notes to an already-embedded vector. */
  nearest(vector: Float32Array, scopes: string[], statuses: Status[] = ["active"]): { note: IndexedNote; score: number }[] {
    return this.candidates(scopes, statuses)
      .map((note) => ({ note, score: cosine(vector, note.vector) }))
      .sort((a, b) => b.score - a.score);
  }

  close(): void {
    this.db.close();
  }
}
