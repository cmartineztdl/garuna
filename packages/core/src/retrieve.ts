import type { Embedder } from "./embed";
import type { IndexedNote, NoteIndex } from "./index-db";
import { scopeKind } from "./note";
import type { Store } from "./store";

export interface RetrievalOptions {
  /**
   * "pool": z-score of each note's cosine within this query's candidate pool.
   * "calibrated": each note's cosine measured against its own baseline on generic prompts.
   */
  scoring: "pool" | "calibrated";
  /** Required calibrated score (+ boosts) when scoring is "calibrated". */
  calMin: number;
  /** Keep only notes scoring within this much of the best one (Infinity: off). */
  relMargin: number;
  topK: number;
  /** Absolute cosine floor: nothing below this is ever injected. */
  minScore: number;
  /** Required z-score of (cosine + boosts) within the query's candidate pool. */
  zMin: number;
  /** Score bonus per shared content word (max 2) between prompt and note (tuned for calibrated scoring). */
  lexWeight: number;
  /** Prompts up to this many content words get the full word bonus; longer ones get proportionally less (0: always full). */
  lexShort: number;
  /** Below this many candidates z-scores are unstable: fall back to `smallPoolMinScore`. */
  smallPool: number;
  smallPoolMinScore: number;
  maxInjectChars: number;
  /** Added to project-scoped z-scores so local rules win ties. */
  projectBoost: number;
  /** Prompts are truncated before embedding. */
  maxPromptChars: number;
  /** A prompt with at most this many content words is read together with the previous one. */
  followupMaxWords: number;
  /** Start the block with MEMORY_FRAMING. */
  framing: boolean;
}

// Tuned by eval/retrieval.ts (see eval/RESULTS.md) for multilingual-e5-small.
// Calibrated scoring is independent of store size; pool z-scores pass noise once a store
// holds ~100 notes (the best of 100 random notes is ~2.5 sd above the mean by chance).
export const DEFAULT_RETRIEVAL: RetrievalOptions = {
  scoring: "calibrated",
  calMin: 4,
  relMargin: 0.5,
  topK: 3,
  minScore: 0.78,
  zMin: 2.5,
  lexWeight: 1,
  lexShort: 8,
  smallPool: 8,
  smallPoolMinScore: 0.8,
  maxInjectChars: 2000,
  projectBoost: 0.25,
  maxPromptChars: 2000,
  followupMaxWords: 3,
  framing: false,
};

export interface Retrieved {
  id: string;
  scope: string;
  score: number;
  body: string;
}

const STOPWORDS = new Set(
  "the and for this that with not never always use you can add new into from have make when what how should please una uno los las por del para que esto este esta con sin como cuando siempre nunca usa usar".split(" ").map((w) => w.slice(0, 5)),
);

/** Accent-folded 5-char word stems, a cheap cross-language-ish lexical signal. */
export function contentStems(text: string): Set<string> {
  const words = text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").match(/[a-z0-9]{3,}/g) ?? [];
  return new Set(words.map((w) => w.slice(0, 5)).filter((w) => !STOPWORDS.has(w)));
}

export function isFollowUp(prompt: string, maxWords = DEFAULT_RETRIEVAL.followupMaxWords): boolean {
  return prompt.length < 80 && contentStems(prompt).size <= maxWords;
}

/** "yes, go ahead" carries no topic: read it together with the previous prompt of the session. */
export function contextualPrompt(prompt: string, prev?: string, maxWords = DEFAULT_RETRIEVAL.followupMaxWords): string {
  return prev && isFollowUp(prompt, maxWords) ? `${prev}\n${prompt}` : prompt;
}

/**
 * Notes for a prompt. A short prompt that finds nothing on its own ("yes, go ahead") is
 * retried together with the session's previous prompt; a short topical prompt
 * ("run the unit tests") keeps its own results and is never mixed with an old topic.
 */
export async function retrieve(
  prompt: string,
  scopes: string[],
  deps: { index: NoteIndex; embedder: Embedder },
  opts: RetrievalOptions = DEFAULT_RETRIEVAL,
  ctx: { prev?: string; usedPrev?: boolean; also?: string } = {},
): Promise<Retrieved[]> {
  const own = await retrieveText(prompt.trim(), scopes, deps, opts, ctx.also);
  if (own.length || !ctx.prev || !isFollowUp(prompt.trim(), opts.followupMaxWords)) return own;
  ctx.usedPrev = true; // tells the caller this prompt leaned on the previous one
  return retrieveText(contextualPrompt(prompt.trim(), ctx.prev, opts.followupMaxWords), scopes, deps, opts, ctx.also);
}

const fold = (s: string) => s.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
const triggerRes = new Map<string, RegExp | null>();

/**
 * The first of a note's triggers found in the text, or undefined. A trigger is a word or phrase,
 * matched whole and without regard to case or accents; `*` stands for any run of non-space
 * characters ("mcp__*slack*"). Shorter than 3 characters, it never matches.
 */
export function triggerHit(triggers: string[], text: string): string | undefined {
  if (!triggers.length) return undefined;
  const t = fold(text);
  return triggers.find((raw) => {
    let re = triggerRes.get(raw);
    if (re === undefined) {
      const w = fold(raw.trim());
      const src = w.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "\\S*").replace(/\s+/g, "\\s+");
      re = w.replace(/\*/g, "").length < 3 ? null : new RegExp(`${/^[a-z0-9]/.test(w) ? "(?<![a-z0-9])" : ""}${src}${/[a-z0-9]$/.test(w) ? "(?![a-z0-9])" : ""}`);
      if (triggerRes.size > 5000) triggerRes.clear();
      triggerRes.set(raw, re);
    }
    return re?.test(t) ?? false;
  });
}

/** Content stems per indexed note; the index reuses note objects while they are unchanged. */
const noteStems = new WeakMap<object, Set<string>>();

/** One note's score for a prompt, with everything that went into it. */
export interface Scored {
  id: string;
  scope: string;
  body: string;
  /** Cosine similarity of the prompt to the rule text or its closest example prompt. */
  cos: number;
  /** How far the prompt is above what this note scores on unrelated prompts (before bonuses). */
  base: number;
  /** Word stems the prompt and the note share. */
  shared: string[];
  /** Added for shared words and for project scope. */
  bonus: number;
  /** base + bonus: what is compared with `need`. */
  z: number;
  need: number;
  pass: boolean;
  /** Passed and made the final cut (close enough to the best one, within topK). */
  chosen: boolean;
  /** The trigger of the note found in the prompt or action: it passes whatever its score. */
  trigger?: string;
  /** Held back: the prompt is closer to one of the note's counter-examples than to what it should match. */
  blocked?: boolean;
}

/** Beyond the prompt: text only triggers are looked for in (the raw command behind an action), and a draft note to score in place of the stored one. */
export interface ScoreExtra {
  also?: string;
  override?: IndexedNote;
}

/** Scores every candidate. With `all`, notes under the cosine floor are scored too (for explaining, not for the hot path). */
async function scoreText(
  prompt: string,
  scopes: string[],
  deps: { index: NoteIndex; embedder: Embedder },
  opts: RetrievalOptions,
  all = false,
  extra: ScoreExtra = {},
): Promise<Scored[]> {
  const text = prompt.slice(0, opts.maxPromptChars);
  if (!text) return [];
  const [q] = await deps.embedder.embed([text], "query");
  // "always" notes are loaded once per session (Garuna.alwaysBlock), not per prompt.
  const pool = deps.index.score(q!, scopes, ["active"], extra.override).filter((p) => !p.note.tags.includes("always"));
  if (pool.length === 0) return [];
  const triggerText = extra.also ? `${text}\n${extra.also}` : text;
  // A trigger is the user's own word for "this is the situation": it passes whatever the score,
  // and a counter-example can't hold it back. Otherwise a prompt closer to a counter-example
  // than to anything the note should match keeps the note out.
  const gate = (s: Scored, p: (typeof pool)[number]): Scored => {
    const trigger = triggerHit(p.note.triggers, triggerText);
    if (trigger) return { ...s, trigger, pass: true };
    return p.neg >= p.best ? { ...s, blocked: true, pass: false } : s;
  };

  const qStems = contentStems(text);
  // A shared word says a lot in a short prompt ("run the tests with jest") and little in a
  // long message, which shares an ordinary word ("change", "missing") with almost any rule.
  // So the word bonus fades as the prompt grows past `lexShort` content words.
  const fade = opts.lexShort > 0 ? Math.min(1, opts.lexShort / Math.max(1, qStems.size)) : 1;
  const boosts = (note: (typeof pool)[number]["note"]) => {
    let stems = noteStems.get(note);
    if (!stems) noteStems.set(note, (stems = contentStems(`${note.match} ${note.tags.join(" ")}`)));
    const shared = [...stems].filter((w) => qStems.has(w));
    const project = note.scope.startsWith("project:") ? opts.projectBoost : 0;
    return { shared, bonus: opts.lexWeight * Math.min(shared.length, 2) * fade + project };
  };

  let scored: Scored[];
  if (opts.scoring === "calibrated") {
    // Independent of the pool: a note passes on how far this prompt is above its own baseline.
    // Below the cosine floor a note can't pass, so its word bonus is never computed.
    scored = (all ? pool : pool.filter((p) => p.best >= opts.minScore || p.note.triggers.length)).map((p) => {
      const { note, best, cal } = p;
      const { shared, bonus } = boosts(note);
      const z = cal + bonus;
      return gate({ id: note.id, scope: note.scope, body: note.body, cos: best, base: cal, shared, bonus, z, need: opts.calMin, pass: best >= opts.minScore && z >= opts.calMin, chosen: false }, p);
    });
  } else {
    const cos = pool.map((p) => p.best);
    const mean = cos.reduce((a, b) => a + b, 0) / cos.length;
    const sd = Math.sqrt(cos.reduce((a, b) => a + (b - mean) ** 2, 0) / cos.length) || 1;
    const small = pool.length < opts.smallPool;
    scored = pool.map((p) => {
      const { note, best } = p;
      const { shared, bonus } = boosts(note);
      const base = (best - mean) / sd;
      const z = base + bonus;
      // Small pools: z-scores are meaningless, so require a high cosine AND a shared word (or a very high cosine).
      const pass = best >= opts.minScore && (small ? best >= opts.smallPoolMinScore && (shared.length > 0 || best >= 0.9) : z >= opts.zMin);
      return gate({ id: note.id, scope: note.scope, body: note.body, cos: best, base, shared, bonus, z, need: opts.zMin, pass, chosen: false }, p);
    });
  }
  // Triggered notes first: they are certain. The rest keep to the margin of the best scored one.
  scored.sort((a, b) => Number(!!b.trigger) - Number(!!a.trigger) || b.z - a.z);
  const passed = scored.filter((r) => r.pass);
  const top = passed.find((r) => !r.trigger)?.z ?? 0;
  for (const r of passed.filter((r) => r.trigger || r.z >= top - opts.relMargin).slice(0, opts.topK)) r.chosen = true;
  return scored;
}

async function retrieveText(
  prompt: string,
  scopes: string[],
  deps: { index: NoteIndex; embedder: Embedder },
  opts: RetrievalOptions,
  also?: string,
): Promise<Retrieved[]> {
  const scored = await scoreText(prompt, scopes, deps, opts, false, { also });
  return scored.filter((r) => r.chosen).map(({ id, scope, body, cos }) => ({ id, scope, body, score: cos }));
}

/** Why each note would or would not be injected for a prompt: the closest `limit` notes with their scores. */
export async function explain(
  prompt: string,
  scopes: string[],
  deps: { index: NoteIndex; embedder: Embedder },
  opts: RetrievalOptions = DEFAULT_RETRIEVAL,
  limit = 8,
  extra: ScoreExtra = {},
): Promise<Scored[]> {
  return (await scoreText(prompt.trim(), scopes, deps, opts, true, extra)).slice(0, limit);
}

/** Words in a block of text, as split on whitespace: an exact count, next to the estimated tokens. */
export const countWords = (text: string) => text.split(/\s+/).filter(Boolean).length;

/** Optional first line of the block, telling the model what the rules are. Measured by eval/adherence.ts. */
export const MEMORY_FRAMING = "Rules this user taught you in earlier sessions. Follow them whenever they apply to this request.";

/** Renders the injection block, dropping lowest-ranked lines to fit the budget. */
export function formatBlock(items: Retrieved[], maxChars: number, framing = false): string {
  if (items.length === 0) return "";
  const open = `<garuna-memory>\n${framing ? `${MEMORY_FRAMING}\n` : ""}`;
  const close = "</garuna-memory>";
  let out = open;
  for (const r of items) {
    const line = `- [${scopeKind(r.scope)}] ${r.body.replace(/\s+/g, " ")}\n`;
    if (out.length + line.length + close.length > maxChars) break;
    out += line;
  }
  return out === open ? "" : out + close;
}

/**
 * Retrieve + format + log (ids and scores only, never the prompt).
 * `prev`: the session's previous prompt, for follow-ups. `exclude`: notes the agent already has.
 */
export async function inject(
  prompt: string,
  scopes: string[],
  deps: { index: NoteIndex; embedder: Embedder; store: Store },
  ctx: { agent: string; session?: string; prev?: string; exclude?: ReadonlySet<string>; via?: "action"; tool?: string; project?: string; also?: string },
  opts: RetrievalOptions = DEFAULT_RETRIEVAL,
): Promise<{ block: string; items: Retrieved[]; usedPrev: boolean }> {
  const rctx: { prev?: string; usedPrev?: boolean; also?: string } = { prev: ctx.prev, also: ctx.also };
  const found = await retrieve(prompt, scopes, deps, opts, rctx);
  const items = ctx.exclude ? found.filter((r) => !ctx.exclude!.has(r.id)) : found;
  const block = formatBlock(items, opts.maxInjectChars, opts.framing);
  // Actions are checked on every tool call: only the ones that got a note are worth a log line.
  if (ctx.via === "action" && items.length === 0) return { block, items, usedPrev: false };
  deps.store.log({
    type: "injected",
    ...(ctx.via ? { via: ctx.via, tool: ctx.tool } : {}),
    agent: ctx.agent,
    session: ctx.session,
    ...(ctx.project ? { project: ctx.project } : {}),
    promptHash: Bun.hash(prompt).toString(16),
    hits: items.map((r) => ({ id: r.id, score: Number(r.score.toFixed(4)) })),
    // The size of what the agent was given, so the cost of injection can be counted.
    ...(block ? { chars: block.length, words: countWords(block) } : {}),
    ...(found.length > items.length ? { repeated: found.length - items.length } : {}),
  });
  return { block, items, usedPrev: rctx.usedPrev === true };
}
