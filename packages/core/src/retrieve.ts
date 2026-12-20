import type { Embedder } from "./embed";
import type { NoteIndex } from "./index-db";
import { scopeKind } from "./note";
import type { Store } from "./store";

export interface RetrievalOptions {
  topK: number;
  /** Absolute cosine floor: nothing below this is ever injected. */
  minScore: number;
  /** Required z-score of (cosine + boosts) within the query's candidate pool. */
  zMin: number;
  /** z-score bonus per shared content word (max 2) between prompt and note. */
  lexWeight: number;
  /** Below this many candidates z-scores are unstable: fall back to `smallPoolMinScore`. */
  smallPool: number;
  smallPoolMinScore: number;
  maxInjectChars: number;
  /** Added to project-scoped z-scores so local rules win ties. */
  projectBoost: number;
  /** Prompts are truncated before embedding. */
  maxPromptChars: number;
}

// Tuned by eval/retrieval.ts (see eval/RESULTS.md) for multilingual-e5-small.
export const DEFAULT_RETRIEVAL: RetrievalOptions = {
  topK: 5,
  minScore: 0.78,
  zMin: 2.5,
  lexWeight: 0.5,
  smallPool: 8,
  smallPoolMinScore: 0.8,
  maxInjectChars: 2000,
  projectBoost: 0.25,
  maxPromptChars: 2000,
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

export async function retrieve(
  prompt: string,
  scopes: string[],
  deps: { index: NoteIndex; embedder: Embedder },
  opts: RetrievalOptions = DEFAULT_RETRIEVAL,
): Promise<Retrieved[]> {
  const text = prompt.trim().slice(0, opts.maxPromptChars);
  if (!text) return [];
  const [q] = await deps.embedder.embed([text], "query");
  // "always" notes are loaded once per session (Garuna.alwaysBlock), not per prompt.
  const pool = deps.index.nearest(q!, scopes).filter((p) => !p.note.tags.includes("always"));
  if (pool.length === 0) return [];

  const qStems = contentStems(text);
  const cos = pool.map((p) => p.score);
  const mean = cos.reduce((a, b) => a + b, 0) / cos.length;
  const sd = Math.sqrt(cos.reduce((a, b) => a + (b - mean) ** 2, 0) / cos.length) || 1;
  const small = pool.length < opts.smallPool;

  return pool
    .map(({ note, score }) => {
      const shared = [...contentStems(`${note.body} ${note.tags.join(" ")}`)].filter((w) => qStems.has(w)).length;
      const project = note.scope.startsWith("project:") ? opts.projectBoost : 0;
      const z = (score - mean) / sd + opts.lexWeight * Math.min(shared, 2) + project;
      return { id: note.id, scope: note.scope, body: note.body, cos: score, z, shared };
    })
    // Small pools: z-scores are meaningless, so require a high cosine AND a shared word (or a very high cosine).
    .filter((r) => r.cos >= opts.minScore && (small ? r.cos >= opts.smallPoolMinScore && (r.shared > 0 || r.cos >= 0.9) : r.z >= opts.zMin))
    .sort((a, b) => b.z - a.z)
    .slice(0, opts.topK)
    .map(({ id, scope, body, cos }) => ({ id, scope, body, score: cos }));
}

/** Renders the injection block, dropping lowest-ranked lines to fit the budget. */
export function formatBlock(items: Retrieved[], maxChars: number): string {
  if (items.length === 0) return "";
  const open = "<garuna-memory>\n";
  const close = "</garuna-memory>";
  let out = open;
  for (const r of items) {
    const line = `- [${scopeKind(r.scope)}] ${r.body.replace(/\s+/g, " ")}\n`;
    if (out.length + line.length + close.length > maxChars) break;
    out += line;
  }
  return out === open ? "" : out + close;
}

/** Retrieve + format + log (ids and scores only, never the prompt). */
export async function inject(
  prompt: string,
  scopes: string[],
  deps: { index: NoteIndex; embedder: Embedder; store: Store },
  ctx: { agent: string; session?: string },
  opts: RetrievalOptions = DEFAULT_RETRIEVAL,
): Promise<string> {
  const items = await retrieve(prompt, scopes, deps, opts);
  const block = formatBlock(items, opts.maxInjectChars);
  deps.store.log({
    type: "injected",
    agent: ctx.agent,
    session: ctx.session,
    promptHash: Bun.hash(prompt).toString(16),
    hits: items.map((r) => ({ id: r.id, score: Number(r.score.toFixed(4)) })),
  });
  return block;
}
