import { appendFileSync, closeSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isExpired, type Kind, type Note, type NoteMeta, NoteParseError, parseNote, serializeNote, type Status } from "./note";
import { ulid } from "./ulid";

export interface StoredNote extends Note {
  path: string;
  mtimeMs: number;
  hash: string;
}

export interface StoreEvent {
  type: string;
  ts?: string;
  [k: string]: unknown;
}

export interface NewNote {
  body: string;
  scope: string;
  tags?: string[];
  confidence?: number;
  status?: Status;
  source?: NoteMeta["source"];
  supersedes?: string[];
  kind?: Kind;
  expires?: string;
  reason?: string;
}

const safeKey = (k: string) => k.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 200);

/** Markdown notes on disk are the source of truth. */
export class Store {
  readonly notesDir: string;
  readonly eventsPath: string;

  constructor(readonly root: string) {
    this.notesDir = join(root, "notes");
    this.eventsPath = join(root, "events.jsonl");
    mkdirSync(this.notesDir, { recursive: true });
  }

  pathFor(id: string): string {
    if (!/^[0-9A-Za-z_-]+$/.test(id)) throw new Error(`invalid note id: ${id}`);
    return join(this.notesDir, `${id}.md`);
  }

  /** Parsed notes by path, reused while the file's identity, size and mtime are unchanged. */
  private parsed = new Map<string, { key: string; note: StoredNote }>();

  /**
   * Reads every note; malformed files are reported, never thrown. Only files that changed since
   * the last call are parsed again (a stat per note instead of a read and a YAML parse), so hand
   * edits and other processes' writes are still seen. Returned notes are shared: don't mutate them.
   */
  list(): { notes: StoredNote[]; errors: { path: string; error: string }[] } {
    const notes: StoredNote[] = [];
    const errors: { path: string; error: string }[] = [];
    const present = new Set<string>();
    for (const f of readdirSync(this.notesDir)) {
      if (!f.endsWith(".md")) continue;
      const path = join(this.notesDir, f);
      present.add(path);
      try {
        const st = statSync(path);
        const key = `${st.ino}:${st.size}:${st.mtimeMs}`;
        const hit = this.parsed.get(path);
        if (hit?.key === key) {
          notes.push(hit.note);
          continue;
        }
        const note = this.readPath(path);
        this.parsed.set(path, { key, note });
        notes.push(note);
      } catch (e) {
        this.parsed.delete(path);
        if (e instanceof NoteParseError) errors.push({ path, error: e.message });
        else if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; // deleted between readdir and stat
      }
    }
    for (const path of this.parsed.keys()) if (!present.has(path)) this.parsed.delete(path);
    notes.sort((a, b) => (a.meta.id < b.meta.id ? -1 : a.meta.id > b.meta.id ? 1 : 0));
    return { notes, errors };
  }

  get(id: string): StoredNote | null {
    try {
      return this.readPath(this.pathFor(id));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
  }

  create(input: NewNote): StoredNote {
    const now = new Date().toISOString();
    const meta: NoteMeta = {
      id: ulid(),
      scope: input.scope,
      tags: input.tags ?? [],
      confidence: input.confidence ?? 1,
      status: input.status ?? "active",
      supersedes: input.supersedes ?? [],
      superseded_by: null,
      ...(input.kind && input.kind !== "rule" ? { kind: input.kind } : {}),
      ...(input.expires ? { expires: input.expires } : {}),
      ...(input.reason ? { reason: input.reason } : {}),
      source: input.source ?? { agent: "manual", date: now.slice(0, 10) },
      created: now,
      updated: now,
    };
    const note = this.write({ meta, body: input.body });
    this.log({ type: "created", id: meta.id, status: meta.status, scope: meta.scope });
    return note;
  }

  /** Applies a change and bumps `updated`; unknown frontmatter keys survive. */
  update(id: string, change: (n: Note) => Note | void): StoredNote {
    const cur = this.get(id);
    if (!cur) throw new Error(`note not found: ${id}`);
    const draft: Note = { meta: structuredClone(cur.meta), body: cur.body };
    const next = change(draft) ?? draft;
    next.meta.updated = new Date().toISOString();
    return this.write(next);
  }

  setStatus(id: string, status: Status, extra: Record<string, unknown> = {}): StoredNote {
    const n = this.update(id, (n) => {
      n.meta.status = status;
    });
    this.log({ type: "status", id, status, ...extra });
    return n;
  }

  /** Archives active and inbox notes whose `expires` day has passed. Cheap: uses the parsed-note cache. */
  archiveExpired(now = new Date()): string[] {
    const due = this.list().notes.filter((n) => (n.meta.status === "active" || n.meta.status === "inbox") && isExpired(n.meta, now));
    for (const n of due) this.setStatus(n.meta.id, "archived", { reason: "expired" });
    return due.map((n) => n.meta.id);
  }

  /** Marks `oldIds` superseded by `newId`. Never deletes. */
  supersede(newId: string, oldIds: string[]): void {
    for (const old of oldIds) {
      this.update(old, (n) => {
        n.meta.status = "superseded";
        n.meta.superseded_by = newId;
      });
      this.log({ type: "superseded", id: old, by: newId });
    }
    this.update(newId, (n) => {
      n.meta.supersedes = [...new Set([...n.meta.supersedes, ...oldIds])];
    });
  }

  /** Small per-key state (e.g. how many turns of a session were already learned from). */
  getState<T>(key: string): T | null {
    try {
      return JSON.parse(readFileSync(join(this.root, "state", `${safeKey(key)}.json`), "utf8")) as T;
    } catch {
      return null;
    }
  }

  setState(key: string, value: unknown): void {
    mkdirSync(join(this.root, "state"), { recursive: true });
    writeFileSync(join(this.root, "state", `${safeKey(key)}.json`), JSON.stringify(value));
  }

  /** State entries whose key starts with `prefix`, newest write last. */
  listState<T>(prefix: string): { key: string; value: T }[] {
    const dir = join(this.root, "state");
    let files: string[] = [];
    try {
      files = readdirSync(dir);
    } catch {
      return [];
    }
    const p = safeKey(prefix);
    return files
      .filter((f) => f.startsWith(p) && f.endsWith(".json"))
      .flatMap((f) => {
        try {
          return [{ key: f.slice(0, -5), value: JSON.parse(readFileSync(join(dir, f), "utf8")) as T }];
        } catch {
          return [];
        }
      });
  }

  deleteState(key: string): void {
    rmSync(join(this.root, "state", `${safeKey(key)}.json`), { force: true });
  }

  /** Parsed events and how far into the file they reach: the log is append-only, so only the tail is read again. */
  private evCache: { offset: number; events: StoreEvent[] } = { offset: 0, events: [] };

  /** Events from the append-only log, oldest first. Unparseable lines are skipped. Don't mutate the result. */
  events(sinceMs = 0): StoreEvent[] {
    let size = 0;
    try {
      size = statSync(this.eventsPath).size;
    } catch {
      return [];
    }
    if (size < this.evCache.offset) this.evCache = { offset: 0, events: [] }; // truncated or replaced
    if (size > this.evCache.offset) {
      const fd = openSync(this.eventsPath, "r");
      try {
        const buf = Buffer.alloc(size - this.evCache.offset);
        readSync(fd, buf, 0, buf.length, this.evCache.offset);
        // Only whole lines: a writer may be in the middle of the last one.
        const end = buf.lastIndexOf(10);
        if (end >= 0) {
          for (const line of buf.subarray(0, end).toString("utf8").split("\n")) {
            if (!line) continue;
            try {
              this.evCache.events.push(JSON.parse(line) as StoreEvent);
            } catch {}
          }
          this.evCache.offset += end + 1;
        }
      } finally {
        closeSync(fd);
      }
    }
    return sinceMs ? this.evCache.events.filter((e) => Date.parse(e.ts ?? "") >= sinceMs) : this.evCache.events;
  }

  log(event: StoreEvent): void {
    appendFileSync(this.eventsPath, JSON.stringify({ ts: new Date().toISOString(), ...event }) + "\n");
  }

  private write(note: Note): StoredNote {
    const path = this.pathFor(note.meta.id);
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, serializeNote(note));
    renameSync(tmp, path); // atomic on the same filesystem
    return this.readPath(path);
  }

  private readPath(path: string): StoredNote {
    const text = readFileSync(path, "utf8");
    const note = parseNote(text);
    const expected = path.slice(this.notesDir.length + 1, -3);
    if (note.meta.id !== expected) throw new NoteParseError(`id ${note.meta.id} does not match filename ${expected}`);
    return { ...note, path, mtimeMs: statSync(path).mtimeMs, hash: Bun.hash(text).toString(16) };
  }
}
