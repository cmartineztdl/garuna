import type { Embedder } from "./embed";
import type { NoteIndex } from "./index-db";
import { scopeKind } from "./note";
import type { Store } from "./store";

export interface RetrievalOptions {
  topK: number;
  minScore: number;
  maxInjectChars: number;
  /** Added to project-scoped scores so local rules win ties. */
  projectBoost: number;
  /** Prompts are truncated before embedding. */
  maxPromptChars: number;
}

// Placeholders until extraction-eval tunes them.
export const DEFAULT_RETRIEVAL: RetrievalOptions = {
  topK: 5,
  minScore: 0.8,
  maxInjectChars: 2000,
  projectBoost: 0.02,
  maxPromptChars: 2000,
};

export interface Retrieved {
  id: string;
  scope: string;
  score: number;
  body: string;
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
  return deps.index
    .nearest(q!, scopes)
    .map(({ note, score }) => ({
      id: note.id,
      scope: note.scope,
      body: note.body,
      score: score + (note.scope.startsWith("project:") ? opts.projectBoost : 0),
    }))
    .filter((r) => r.score >= opts.minScore)
    .sort((a, b) => b.score - a.score)
    .slice(0, opts.topK);
}

/** Renders the injection block, dropping lowest-scored lines to fit the budget. */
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
