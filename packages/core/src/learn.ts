import type { Config } from "./config";
import { detectContext, type ProjectContext } from "./context";
import type { Embedder } from "./embed";
import { EXTRACT_PROMPT_VERSION, extractLessons, judge, type Lesson, type LLM } from "./extract";
import type { NoteIndex } from "./index-db";
import { redact } from "./privacy";
import type { Store } from "./store";
import { renderTranscript, type Turn } from "./transcript";

export interface LearnInput {
  turns: Turn[];
  cwd: string;
  agent: string;
  session?: string;
}

export type LessonOutcome =
  | { kind: "created"; id: string; status: "active" | "inbox"; supersedes: string[] }
  | { kind: "duplicate"; of: string };

export interface LearnResult {
  skipped?: string;
  lessons: { lesson: Lesson; outcome: LessonOutcome }[];
}

/** Maps the extractor's scope to a stored scope, never trusting free-form values. */
export function resolveScope(raw: string, ctx: ProjectContext): string {
  const s = raw.trim().toLowerCase();
  if (s === "project" || s.startsWith("project")) return `project:${ctx.project}`;
  const m = /^(lang|stack):([a-z0-9+#._-]+)$/.exec(s);
  if (m) return `${m[1]}:${m[2]}`;
  return "global";
}

export async function learn(
  input: LearnInput,
  deps: { store: Store; index: NoteIndex; embedder: Embedder; llm: LLM },
  cfg: Config["learn"],
  privacy: Config["privacy"],
): Promise<LearnResult> {
  const userTurns = input.turns.filter((t) => t.role === "user").length;
  if (userTurns < cfg.minUserMessages) return { skipped: `only ${userTurns} user messages`, lessons: [] };

  let transcript = renderTranscript(input.turns, cfg.maxTranscriptChars);
  if (privacy.redact) transcript = redact(transcript);
  const ctx = detectContext(input.cwd);
  const lessons = await extractLessons(deps.llm, transcript, ctx);

  const results: LearnResult["lessons"] = [];
  for (const lesson of lessons) {
    await deps.index.sync();
    const scope = resolveScope(lesson.scope, ctx);
    const [vec] = await deps.embedder.embed([lesson.text], "passage");
    const neighbours = deps.index.nearest(vec!, [scope], ["active", "inbox"]);

    const top = neighbours[0];
    if (top && top.score >= cfg.dedupeThreshold) {
      results.push({ lesson, outcome: { kind: "duplicate", of: top.note.id } });
      deps.store.log({ type: "duplicate", of: top.note.id, agent: input.agent, session: input.session });
      continue;
    }

    let duplicateOf: string | null = null;
    const supersedes: string[] = [];
    for (const n of neighbours.filter((n) => n.score >= cfg.conflictThreshold).slice(0, 3)) {
      const rel = await judge(deps.llm, lesson.text, n.note.body);
      if (rel === "duplicate") {
        duplicateOf = n.note.id;
        break;
      }
      if (rel === "contradicts" && n.note.status === "active") supersedes.push(n.note.id);
    }
    if (duplicateOf) {
      results.push({ lesson, outcome: { kind: "duplicate", of: duplicateOf } });
      deps.store.log({ type: "duplicate", of: duplicateOf, agent: input.agent, session: input.session });
      continue;
    }

    const status = lesson.confidence >= cfg.autoWriteThreshold ? "active" : "inbox";
    const note = deps.store.create({
      body: redact(lesson.text),
      scope,
      tags: lesson.tags,
      confidence: lesson.confidence,
      status,
      supersedes,
      source: { agent: input.agent, session: input.session, project: ctx.project, date: new Date().toISOString().slice(0, 10) },
    });
    // Inbox notes carry the intent; the supersede happens on approval.
    if (status === "active" && supersedes.length) deps.store.supersede(note.meta.id, supersedes);
    results.push({ lesson, outcome: { kind: "created", id: note.meta.id, status, supersedes } });
  }
  await deps.index.sync();
  deps.store.log({
    type: "learned",
    agent: input.agent,
    session: input.session,
    extractor: deps.llm.name,
    promptVersion: EXTRACT_PROMPT_VERSION,
    created: results.filter((r) => r.outcome.kind === "created").length,
    duplicates: results.filter((r) => r.outcome.kind === "duplicate").length,
  });
  return { lessons: results };
}
