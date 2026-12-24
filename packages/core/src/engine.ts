import { actionText, actionTriggerText, HOLD_NOTICE, holdsTool } from "./action";
import { type Config, loadConfig } from "./config";
import { detectContext, scopesFor } from "./context";
import { cosine, type Embedder, LocalEmbedder } from "./embed";
import { createLLM, fixedLanguage, type LLM } from "./extract";
import { type MatchParts, NoteIndex } from "./index-db";
import { activate, addExamples, type LearnInput, type LearnResult, learn } from "./learn";
import { isDenied } from "./privacy";
import { type Scored, countWords, explain, formatBlock, inject } from "./retrieve";
import { isExpired, REJECT_REASONS, type RejectReason, type Status } from "./note";
import { forgetGiven, givenTo, pruneGiven, recordGiven } from "./sessions";
import { Store, type StoredNote } from "./store";
import { clearSuggestions, proposeCombined, type TidyResult, type Translation, tidy, translateNotes } from "./tidy";

export const ALWAYS_TAG = "always";

/** Rule texts this close say nearly the same thing (unrelated rules sit around 0.88 with this model). */
export const RELATED = 0.92;

export interface NoteEdit {
  body?: string;
  scope?: string;
  tags?: string[];
  when?: string;
  examples?: string[];
  not?: string[];
  triggers?: string[];
}

export interface InjectInput {
  prompt: string;
  cwd: string;
  agent: string;
  session?: string;
  /**
   * Skip notes already injected earlier in this session. For agents that keep injected
   * context in the conversation (Claude Code); call resetSession after compaction.
   */
  dedupe?: boolean;
}

export interface ActionInput {
  /** Tool name as the agent reports it ("Bash", "mcp__slack__send_message"). */
  tool: string;
  input: unknown;
  cwd: string;
  agent: string;
  session?: string;
}

/** Small bounded map: per-session memory must not grow without limit in a long-lived server. */
class Bounded<V> extends Map<string, V> {
  constructor(private max = 500) {
    super();
  }
  override set(k: string, v: V) {
    if (!this.has(k) && this.size >= this.max) this.delete(this.keys().next().value!);
    return super.set(k, v);
  }
}

/** Facade the adapters, CLI and server use. One instance per process; keeps the model warm. */
export class Garuna {
  readonly store: Store;
  readonly index: NoteIndex;
  /** Per session, in memory only (never on disk): the last topical prompt. */
  private lastPrompt = new Bounded<string>();
  private alwaysLogged = new Bounded<boolean>();

  constructor(
    readonly config: Config,
    readonly embedder: Embedder,
    private llm: LLM | null,
  ) {
    this.store = new Store(config.storePath);
    this.index = new NoteIndex(this.store, embedder);
    // What learning costs: every model call leaves its token counts (never its text) in the log.
    if (llm) llm.onUsage = (u) => this.store.log({ type: "llm", provider: llm.name, ...u });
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
    this.store.archiveExpired();
    await this.index.sync();
    const ctx = detectContext(input.cwd);
    const scopes = scopesFor(ctx);
    const sid = input.session;
    const seen = sid && input.dedupe ? givenTo(this.store, sid) : undefined;
    const { block, items, usedPrev } = await inject(
      input.prompt,
      scopes,
      this,
      { agent: input.agent, session: sid, prev: sid ? this.lastPrompt.get(sid) : undefined, exclude: seen, project: ctx.project },
      this.config.retrieval,
    );
    if (sid) {
      // A prompt becomes the context for the next one unless it had to borrow this one.
      if (!usedPrev && input.prompt.trim()) this.lastPrompt.set(sid, input.prompt.trim().slice(0, 500));
      if (seen && items.length) recordGiven(this.store, sid, [...seen, ...items.map((r) => r.id)]);
    }
    return block;
  }

  /** Why each of the closest rules would or would not be given for a prompt. Read-only: nothing is logged. */
  async explain(input: { prompt: string; cwd: string; limit?: number }): Promise<Scored[]> {
    if (isDenied(input.cwd, this.config.privacy.denylist)) return [];
    await this.index.sync();
    return explain(input.prompt, scopesFor(detectContext(input.cwd)), this, this.config.retrieval, input.limit);
  }

  /**
   * How one note scores for a prompt, in its own scope, next to the active rules it would compete
   * with. `draft` replaces what the note is matched with (rule text, `when`, examples,
   * counter-examples, triggers) without saving anything, so a change can be tried first; a note
   * waiting in the inbox is scored as if it were active. null: unknown, or loaded at session
   * start instead of matched.
   */
  async explainNote(prompt: string, id: string, draft: Partial<MatchParts> = {}): Promise<Scored | null> {
    const note = this.store.get(id);
    if (!note) return null;
    await this.index.sync();
    const scopes = [...new Set(["global", note.meta.scope])];
    const parts: MatchParts = { body: note.body, when: note.meta.when, examples: note.meta.examples, not: note.meta.not, triggers: note.meta.triggers, ...draft };
    const override = await this.index.build({ id: note.meta.id, scope: note.meta.scope, status: "active", tags: note.meta.tags }, parts);
    return (await explain(prompt, scopes, this, this.config.retrieval, Number.POSITIVE_INFINITY, { override })).find((r) => r.id === note.meta.id) ?? null;
  }

  /**
   * Memory for an action the agent is about to take (a shell command, an MCP tool call). A rule
   * matters most at the moment it applies, and the prompt often doesn't mention it ("tell the
   * team we shipped" → a Slack message). A note is given once per session, shared with prompt
   * injection. `hold`: the tool is one that should wait for the rules (`actions.hold`).
   */
  async injectAction(input: ActionInput): Promise<{ block: string; hold: boolean; notice: string }> {
    const none = { block: "", hold: false, notice: "" };
    if (!this.config.actions.enabled || isDenied(input.cwd, this.config.privacy.denylist)) return none;
    const text = actionText(input.tool, input.input);
    if (!text) return none;
    this.store.archiveExpired();
    await this.index.sync();
    const sid = input.session;
    const seen = sid ? givenTo(this.store, sid) : new Set<string>();
    const ctx = detectContext(input.cwd);
    const { block, items } = await inject(
      text,
      scopesFor(ctx),
      this,
      { agent: input.agent, session: sid, exclude: seen, via: "action", tool: input.tool.slice(0, 80), project: ctx.project, also: actionTriggerText(input.tool, input.input) },
      { ...this.config.retrieval, calMin: this.config.actions.calMin, lexWeight: this.config.actions.lexWeight },
    );
    if (sid && items.length) recordGiven(this.store, sid, [...seen, ...items.map((r) => r.id)]);
    const hold = block !== "" && holdsTool(input.tool, this.config.actions.hold);
    return { block, hold, notice: hold ? `${HOLD_NOTICE}\n${block}` : "" };
  }

  /**
   * Forget what this session was given (after compaction or /clear the agent no longer has it).
   * `why` is logged, so rules given again for that reason can be told from the rest.
   */
  resetSession(session: string, why?: string): void {
    forgetGiven(this.store, session);
    this.lastPrompt.delete(session);
    if (why) this.store.log({ type: "session-reset", session, why });
  }

  /**
   * Always-on rules (tag "always", e.g. reply language or verbosity) for this directory.
   * Topic-free preferences can't be found by prompt similarity, so they are loaded once
   * per session instead. Needs no embeddings, so it is fast enough for SessionStart.
   */
  alwaysBlock(cwd: string, who?: { agent: string; session?: string }): string {
    if (isDenied(cwd, this.config.privacy.denylist)) return "";
    pruneGiven(this.store);
    const scopes = new Set(scopesFor(detectContext(cwd)));
    const notes = this.store.list().notes.filter((n) => n.meta.status === "active" && n.meta.tags.includes(ALWAYS_TAG) && scopes.has(n.meta.scope) && !isExpired(n.meta));
    // Logged once per session and process, so the dashboards can count always-rules too.
    const key = `${who?.agent}:${who?.session}`;
    const block = formatBlock(
      notes.map((n) => ({ id: n.meta.id, scope: n.meta.scope, body: n.body, score: 1 })),
      this.config.retrieval.maxInjectChars,
      this.config.retrieval.framing,
    );
    if (who && notes.length && !this.alwaysLogged.has(key)) {
      this.alwaysLogged.set(key, true);
      this.store.log({ type: "injected", via: "session", agent: who.agent, session: who.session, hits: notes.map((n) => ({ id: n.meta.id, score: 1 })), chars: block.length, words: countWords(block) });
    }
    return block;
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
    this.store.setState(key, { turns: input.turns.length, at: Date.now() });
    return res;
  }

  /** Whether this session was already learned from (to any point). */
  learnedFrom(agent: string, session: string): boolean {
    return this.store.getState(`cursor-${agent}-${session}`) !== null;
  }

  /** Upkeep of the whole memory; see tidy.ts. */
  async tidy(opts: { dryRun?: boolean } = {}): Promise<TidyResult> {
    await this.index.sync();
    const res = await tidy({ store: this.store, index: this.index, embedder: this.embedder, llm: this.llm }, this.config, opts);
    await this.index.sync();
    return res;
  }

  /** Rewrites notes in other languages into `learn.language` (or the one given), in place. */
  async translate(opts: { dryRun?: boolean; language?: string } = {}): Promise<{ language: string; changed: Translation[] }> {
    const language = fixedLanguage(opts.language ?? this.config.learn.language);
    if (!language) throw new Error('learn.language is "auto": name a language, e.g. `garuna translate --to English`');
    if (!this.llm) throw new Error("translating needs the extractor model");
    const changed = await translateNotes({ store: this.store, llm: this.llm }, language, { dryRun: opts.dryRun });
    if (!opts.dryRun && changed.length) await this.index.sync();
    return { language, changed };
  }

  /** Writes example prompts on active/inbox notes that have none (all of them, or up to `limit`). */
  async backfillExamples(limit = Number.POSITIVE_INFINITY): Promise<number> {
    if (!this.llm) throw new Error("no extractor configured: examples are written by the extractor model");
    const n = await addExamples({ store: this.store, llm: this.llm }, { examples: { ...this.config.learn.examples, backfillPerRun: limit } }, []);
    await this.index.sync();
    return n;
  }

  /** inbox → active, applying any supersede the note proposed. */
  async approve(id: string): Promise<StoredNote> {
    activate(this.store, id);
    await this.index.sync();
    return this.store.get(id)!;
  }

  /**
   * Turns a lesson down for good. `reason` says why (REJECT_REASONS): it is kept on the note and
   * shown to the extractor, so the same kind of lesson stops being proposed.
   */
  async reject(id: string, reason?: string): Promise<StoredNote> {
    if (reason !== undefined && !(REJECT_REASONS as readonly string[]).includes(reason)) throw new Error(`unknown reason "${reason}": use ${REJECT_REASONS.join(", ")}`);
    if (!this.store.get(id)) throw new Error(`note not found: ${id}`);
    if (reason) this.store.update(id, (d) => void (d.meta.rejected_reason = reason as RejectReason));
    const n = this.store.setStatus(id, "rejected", reason ? { why: reason } : {});
    await this.index.sync();
    return n;
  }

  /**
   * Changes a note by hand: its text, where it applies, its tags, and what it is matched with.
   * An empty `when`, or an empty list, removes that field. Logged with the fields that changed,
   * so an edit made before approving counts as a correction of the proposal.
   */
  async edit(id: string, change: NoteEdit, via = "manual"): Promise<StoredNote> {
    const cur = this.store.get(id);
    if (!cur) throw new Error(`note not found: ${id}`);
    const list = (xs: string[]) => [...new Set(xs.map((x) => String(x).trim()).filter(Boolean))].slice(0, 12);
    const changed: string[] = [];
    this.store.update(id, (n) => {
      const set = <K extends "scope" | "tags" | "when" | "examples" | "not" | "triggers">(k: K, v: unknown) => {
        if (JSON.stringify(n.meta[k] ?? null) === JSON.stringify(v ?? null)) return;
        if (v === undefined) delete n.meta[k];
        else (n.meta as Record<string, unknown>)[k] = v;
        changed.push(k);
      };
      if (typeof change.body === "string" && change.body.trim() && change.body.trim() !== n.body) {
        n.body = change.body.trim();
        changed.push("body");
      }
      if (typeof change.scope === "string") set("scope", change.scope);
      if (change.tags) set("tags", list(change.tags).map((t) => t.toLowerCase()));
      if (typeof change.when === "string") set("when", change.when.trim().slice(0, 300) || undefined);
      for (const k of ["examples", "not", "triggers"] as const) if (change[k]) set(k, list(change[k]!).length ? list(change[k]!) : undefined);
    });
    if (changed.length) this.store.log({ type: "edited", id, via, changed, ...(cur.meta.status === "inbox" ? { inbox: true } : {}) });
    await this.index.sync();
    return this.store.get(id)!;
  }

  /**
   * What each lesson waiting in the inbox sits next to, so the inbox can be read by topic: the
   * rules in use that say nearly the same, the other waiting lessons about it, and the closest
   * lesson that was turned down, with why. Closeness is of rule text, as for duplicates.
   */
  async inboxContext(near = RELATED): Promise<Record<string, { active: { id: string; score: number }[]; inbox: { id: string; score: number }[]; rejected?: { id: string; score: number; reason?: string } }>> {
    await this.index.sync();
    const scopes = [...new Set(this.store.list().notes.map((n) => n.meta.scope))];
    const waiting = this.index.candidates(scopes, ["inbox"]);
    const out: Awaited<ReturnType<Garuna["inboxContext"]>> = {};
    for (const n of waiting) {
      const close = (statuses: Status[]) =>
        this.index
          .nearest(n.vector, scopes, statuses)
          .filter((x) => x.note.id !== n.id && x.score >= near)
          .slice(0, 3)
          .map((x) => ({ id: x.note.id, score: Math.round(x.score * 1000) / 1000 }));
      const [turned] = close(["rejected"]);
      out[n.id] = { active: close(["active"]), inbox: close(["inbox"]), ...(turned ? { rejected: { ...turned, reason: this.store.get(turned.id)?.meta.rejected_reason } } : {}) };
    }
    return out;
  }

  /** A draft of one rule in place of several that cover the same thing. Saves nothing. */
  async proposeCombined(ids: string[]): Promise<string> {
    if (!this.llm) throw new Error("proposing a rule needs the extractor model");
    const notes = ids.map((id) => this.store.get(id) ?? fail(`note not found: ${id}`));
    return proposeCombined(this.llm, notes.map((n) => n.body), this.config.learn.language);
  }

  /**
   * Ends with one rule where there were several about the same thing: either one of them is
   * kept and the others are put away (`keep`), or a new rule (`text`) replaces them all.
   */
  async combine(ids: string[], choice: { keep: string } | { text: string }): Promise<StoredNote> {
    const notes = [...new Set(ids)].map((id) => this.store.get(id) ?? fail(`note not found: ${id}`));
    if (notes.length < 2) throw new Error("two or more notes are needed");
    let result: StoredNote;
    if ("keep" in choice) {
      result = notes.find((n) => n.meta.id === choice.keep) ?? fail("the note to keep is not one of them");
      for (const n of notes) if (n.meta.id !== choice.keep) this.store.setStatus(n.meta.id, "archived", { reason: "another rule covers it", by: choice.keep });
    } else {
      const text = choice.text.trim();
      if (text.length < 3) throw new Error("the rule is empty");
      const first = notes[0]!;
      result = this.store.create({
        body: text,
        scope: notes.every((n) => n.meta.scope === first.meta.scope) ? first.meta.scope : "global",
        tags: [...new Set(notes.flatMap((n) => n.meta.tags))].slice(0, 6),
        confidence: 1,
        source: { agent: "dashboard", date: new Date().toISOString().slice(0, 10) },
      });
      const examples = [...new Set(notes.flatMap((n) => n.meta.examples ?? []))].slice(0, 6);
      if (examples.length) this.store.update(result.meta.id, (d) => void (d.meta.examples = examples));
      this.store.supersede(result.meta.id, notes.map((n) => n.meta.id));
    }
    clearSuggestions(this.store, notes.map((n) => n.meta.id));
    await this.index.sync();
    return this.store.get(result.meta.id)!;
  }

  /**
   * Takes back a replacement (a merge, a rewording, a newer rule that superseded older ones):
   * the notes it replaced become active again and the replacement is archived. Restoring one
   * replaced note on its own would leave it active next to the rule that already contains it.
   */
  async undoReplace(id: string): Promise<{ restored: string[] }> {
    const n = this.store.get(id);
    if (!n) throw new Error(`note not found: ${id}`);
    const restored = n.meta.supersedes.filter((old) => {
      const o = this.store.get(old);
      return o?.meta.status === "superseded" && o.meta.superseded_by === id;
    });
    if (!restored.length) throw new Error("this note replaced nothing that can be brought back");
    for (const old of restored) {
      this.store.update(old, (o) => {
        o.meta.status = "active";
        o.meta.superseded_by = null;
      });
      this.store.log({ type: "status", id: old, status: "active", reason: "replacement undone" });
    }
    this.store.update(id, (x) => void (x.meta.supersedes = x.meta.supersedes.filter((s) => !restored.includes(s))));
    this.store.setStatus(id, "archived", { reason: "replacement undone" });
    await this.index.sync();
    return { restored };
  }

  /**
   * How the active notes relate, for drawing memory as a map: two notes are linked when each is
   * among the other's `k` closest, or when they are closer than `strong`. Embedding scores of
   * unrelated rules sit high (around 0.88), so a plain threshold would link everything.
   */
  async links(opts: { k?: number; strong?: number; max?: number } = {}): Promise<{ a: string; b: string; score: number }[]> {
    await this.index.sync();
    const scopes = [...new Set(this.store.list().notes.map((n) => n.meta.scope))];
    const notes = this.index.candidates(scopes, ["active"]).slice(0, opts.max ?? 400);
    const k = opts.k ?? 3;
    const strong = opts.strong ?? 0.9;
    const near = notes.map((n, i) => notes.flatMap((m, j) => (i === j ? [] : [{ j, score: cosine(n.vector, m.vector) }])).sort((x, y) => y.score - x.score).slice(0, k));
    const out: { a: string; b: string; score: number }[] = [];
    near.forEach((list, i) => {
      for (const { j, score } of list) {
        const mutual = near[j]!.some((x) => x.j === i);
        if ((mutual || score >= strong) && !out.some((l) => (l.a === notes[j]!.id && l.b === notes[i]!.id) || (l.a === notes[i]!.id && l.b === notes[j]!.id)))
          out.push({ a: notes[i]!.id, b: notes[j]!.id, score: Math.round(score * 1000) / 1000 });
      }
    });
    return out;
  }

  /** Semantic search across every scope (for CLI / dashboard). */
  async search(query: string, opts: { statuses?: Status[]; limit?: number } = {}) {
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

function fail(message: string): never {
  throw new Error(message);
}
