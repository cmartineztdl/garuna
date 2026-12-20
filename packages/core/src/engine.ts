import { type Config, loadConfig } from "./config";
import { detectContext, scopesFor } from "./context";
import { type Embedder, LocalEmbedder } from "./embed";
import { createLLM, type LLM } from "./extract";
import { NoteIndex } from "./index-db";
import { type LearnInput, type LearnResult, learn } from "./learn";
import { isDenied } from "./privacy";
import { formatBlock, inject } from "./retrieve";
import { Store, type StoredNote } from "./store";

export const ALWAYS_TAG = "always";

export interface InjectInput {
  prompt: string;
  cwd: string;
  agent: string;
  session?: string;
}

/** Facade the adapters, CLI and server use. One instance per process; keeps the model warm. */
export class Garuna {
  readonly store: Store;
  readonly index: NoteIndex;

  constructor(
    readonly config: Config,
    readonly embedder: Embedder,
    private llm: LLM | null,
  ) {
    this.store = new Store(config.storePath);
    this.index = new NoteIndex(this.store, embedder);
  }

  static open(opts: { config?: Config; embedder?: Embedder; llm?: LLM | null } = {}): Garuna {
    const config = opts.config ?? loadConfig();
    const embedder = opts.embedder ?? new LocalEmbedder(config.embedding.model);
    const llm = opts.llm !== undefined ? opts.llm : createLLM(config.extractor);
    return new Garuna(config, embedder, llm);
  }

  /** Returns the memory block for a prompt, or "" (denied dir, no hits). */
  async inject(input: InjectInput): Promise<string> {
    if (isDenied(input.cwd, this.config.privacy.denylist)) return "";
    await this.index.sync();
    const scopes = scopesFor(detectContext(input.cwd));
    return inject(input.prompt, scopes, this, { agent: input.agent, session: input.session }, this.config.retrieval);
  }

  /**
   * Always-on rules (tag "always", e.g. reply language or verbosity) for this directory.
   * Topic-free preferences can't be found by prompt similarity, so they are loaded once
   * per session instead. Needs no embeddings, so it is fast enough for SessionStart.
   */
  alwaysBlock(cwd: string): string {
    if (isDenied(cwd, this.config.privacy.denylist)) return "";
    const scopes = new Set(scopesFor(detectContext(cwd)));
    const notes = this.store.list().notes.filter((n) => n.meta.status === "active" && n.meta.tags.includes(ALWAYS_TAG) && scopes.has(n.meta.scope));
    return formatBlock(
      notes.map((n) => ({ id: n.meta.id, scope: n.meta.scope, body: n.body, score: 1 })),
      this.config.retrieval.maxInjectChars,
    );
  }

  async learn(input: LearnInput): Promise<LearnResult> {
    if (!this.config.learn.enabled) return { skipped: "learning disabled", lessons: [] };
    if (isDenied(input.cwd, this.config.privacy.denylist)) return { skipped: "denylisted directory", lessons: [] };
    if (!this.llm) return { skipped: "no extractor configured", lessons: [] };
    return learn(input, { store: this.store, index: this.index, embedder: this.embedder, llm: this.llm }, this.config.learn, this.config.privacy);
  }

  /**
   * Learns only from turns not seen before in this session (sessions can be resumed),
   * keeping the two previous turns as context.
   */
  async learnSession(input: LearnInput & { session: string }): Promise<LearnResult> {
    const key = `cursor-${input.agent}-${input.session}`;
    const prev = this.store.getState<{ turns: number }>(key)?.turns ?? 0;
    if (input.turns.length <= prev) return { skipped: "no new turns", lessons: [] };
    const res = await this.learn({ ...input, turns: input.turns.slice(Math.max(0, prev - 2)) });
    this.store.setState(key, { turns: input.turns.length });
    return res;
  }

  /** inbox → active, applying any supersede the note proposed. */
  async approve(id: string): Promise<StoredNote> {
    const note = this.store.get(id);
    if (!note) throw new Error(`note not found: ${id}`);
    this.store.setStatus(id, "active");
    const targets = note.meta.supersedes.filter((t) => this.store.get(t)?.meta.status === "active");
    if (targets.length) this.store.supersede(id, targets);
    await this.index.sync();
    return this.store.get(id)!;
  }

  async reject(id: string): Promise<StoredNote> {
    const n = this.store.setStatus(id, "rejected");
    await this.index.sync();
    return n;
  }

  /** Semantic search across every scope (for CLI / dashboard). */
  async search(query: string, opts: { statuses?: ("active" | "inbox" | "superseded" | "rejected")[]; limit?: number } = {}) {
    await this.index.sync();
    const [q] = await this.embedder.embed([query], "query");
    const all = this.store.list().notes.map((n) => n.meta.scope);
    return this.index
      .nearest(q!, [...new Set(all)], opts.statuses ?? ["active", "inbox"])
      .slice(0, opts.limit ?? 10);
  }

  close(): void {
    this.index.close();
  }
}
