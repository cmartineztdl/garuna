import type { Config } from "./config";
import { detectContext, type ProjectContext, scopesFor } from "./context";
import type { Embedder } from "./embed";
import { amendRule, EXTRACT_PROMPT_VERSION, extractLessons, generateExamples, judge, type Lesson, type LLM, type TurnedDown } from "./extract";
import { REJECT_REASON_TEXT, type RejectReason } from "./note";
import type { NoteIndex } from "./index-db";
import { redact } from "./privacy";
import type { Store } from "./store";
import { renderWindows, type Turn } from "./transcript";

export interface LearnInput {
  turns: Turn[];
  cwd: string;
  agent: string;
  session?: string;
  /** Send every new lesson to the inbox, whatever its confidence (bulk runs over old sessions). */
  review?: boolean;
}

export type LessonOutcome =
  | { kind: "created"; id: string; status: "active" | "inbox"; supersedes: string[]; amends?: string }
  | { kind: "duplicate"; of: string; rejected?: boolean }
  /** Folded into a lesson that was still waiting in the inbox. */
  | { kind: "amended"; id: string };

/**
 * What the user turned down and why, most recent first, for the extractor. "covered" is left
 * out: it says the rule was already there, not that the lesson was the wrong kind.
 */
export function turnedDown(store: Store, max: number): TurnedDown[] {
  if (max <= 0) return [];
  return store
    .list()
    .notes.filter((n) => n.meta.status === "rejected" && n.meta.rejected_reason && n.meta.rejected_reason !== "covered")
    .sort((a, b) => (a.meta.updated < b.meta.updated ? 1 : -1))
    .slice(0, max)
    .map((n) => ({ text: n.body, why: REJECT_REASON_TEXT[n.meta.rejected_reason as RejectReason] ?? n.meta.rejected_reason! }));
}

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
  // A turn made only of "[failed: …]" lines is an action's error, not the user speaking.
  const userTurns = input.turns.filter((t) => t.role === "user" && t.text.split("\n").some((l) => l.trim() && !l.startsWith("[failed: "))).length;
  if (userTurns < cfg.minUserMessages) return { skipped: `only ${userTurns} user messages`, lessons: [] };

  const ctx = detectContext(input.cwd);
  const { windows, dropped } = renderWindows(input.turns, cfg.maxTranscriptChars, cfg.maxWindows);
  if (dropped) deps.store.log({ type: "learn-truncated", agent: input.agent, session: input.session, droppedWindows: dropped });
  const lessons: Lesson[] = [];
  const declined = turnedDown(deps.store, cfg.feedbackExamples);
  for (const w of windows) lessons.push(...(await extractLessons(deps.llm, privacy.redact ? redact(w) : w, ctx, { discoveries: cfg.discoveries, language: cfg.language, turnedDown: declined })));

  // Duplicates are looked for in every scope visible here, not only the lesson's own:
  // the same rule must not exist as both global and project.
  const visible = scopesFor(ctx);
  const results: LearnResult["lessons"] = [];
  /** Notes that keep the example prompts of the rule they amend. */
  const keepExamples = new Set<string>();
  const short = (id: string) => id.slice(-6);
  for (const lesson of lessons) {
    await deps.index.sync(); // includes notes created for earlier lessons of this session
    const scope = resolveScope(lesson.scope, ctx);
    const [vec] = await deps.embedder.embed([lesson.text], "query");
    // Rejected notes count: a lesson you said no to must not come back.
    const neighbours = deps.index.nearest(vec!, [...new Set([scope, ...visible])], ["active", "inbox", "rejected"]);

    const duplicate = (of: { id: string; status: string }) => {
      const rejected = of.status === "rejected";
      results.push({ lesson, outcome: { kind: "duplicate", of: of.id, ...(rejected ? { rejected } : {}) } });
      deps.store.log({ type: "duplicate", of: of.id, rejected, agent: input.agent, session: input.session });
      if (!rejected) recordEvidence(deps.store, of.id, input, cfg);
    };

    const top = neighbours[0];
    if (top && top.score >= cfg.dedupeThreshold) {
      duplicate(top.note);
      continue;
    }

    const discovery = lesson.kind === "discovery";
    const close = neighbours.filter((n) => n.score >= cfg.conflictThreshold).slice(0, cfg.judgeTopK);
    // The same rule in use in another project (a session that moved between repositories, or a
    // habit of the user's that isn't about one repo). Those scopes aren't visible from here, so
    // the search above can't see it and the rule used to be written once per project.
    const others = scope === "global" || scope.startsWith("project:") ? [...new Set(deps.store.list().notes.map((n) => n.meta.scope))].filter((s) => s.startsWith("project:") && s !== scope && !visible.includes(s)) : [];
    const far = discovery ? undefined : deps.index.nearest(vec!, others, ["active"])[0];
    const elsewhere = far && far.score >= cfg.conflictThreshold ? far : undefined;
    const relations = await judge(deps.llm, lesson.text, [...close, ...(elsewhere ? [elsewhere] : [])].map((n) => n.note.body));
    const dupIdx = relations.slice(0, close.length).indexOf("duplicate");
    if (dupIdx >= 0) {
      duplicate(close[dupIdx]!.note);
      continue;
    }
    const twin = elsewhere && (elsewhere.score >= cfg.dedupeThreshold || relations[close.length] === "duplicate") ? elsewhere.note : undefined;
    // Only a rule in the same scope is replaced: a project exception must not retire a global rule.
    const supersedes = close.filter((n, i) => relations[i] === "contradicts" && n.note.status === "active" && n.note.scope === scope).map((n) => n.note.id);
    const conflicts = close.filter((n, i) => relations[i] === "contradicts" && n.note.status === "active" && n.note.scope !== scope).map((n) => n.note.id);
    const source = { agent: input.agent, session: input.session, project: ctx.project, date: new Date().toISOString().slice(0, 10), prompt: EXTRACT_PROMPT_VERSION };
    const expires = lesson.expires_in_days ? { expires: new Date(Date.now() + lesson.expires_in_days * 86_400_000).toISOString().slice(0, 10) } : {};

    // A lesson that adds to a rule already there (a detail, an exception) belongs in that rule:
    // written as a second note, the two drift apart and both have to be kept up. So the rule is
    // proposed again with the addition, and approving it retires the old wording.
    const refined = twin ? undefined : close.find((n, i) => relations[i] === "refines" && n.note.scope === scope && n.note.status !== "rejected")?.note;
    const old = refined && deps.store.get(refined.id);
    if (old) {
      let text = "";
      try {
        text = redact(await amendRule(deps.llm, old.body, lesson.text, cfg.language));
      } catch (e) {
        deps.store.log({ type: "learn-error", stage: "amend", error: (e as Error).message });
      }
      if (text && old.meta.status === "inbox") {
        // Nobody has approved the old wording yet: the waiting lesson simply gets better.
        deps.store.update(old.meta.id, (d) => {
          d.body = text;
          d.meta.tags = [...new Set([...d.meta.tags, ...lesson.tags])].slice(0, 6);
          d.meta.confidence = Math.max(d.meta.confidence, lesson.confidence);
        });
        deps.store.log({ type: "amended", id: old.meta.id, agent: input.agent, session: input.session });
        recordEvidence(deps.store, old.meta.id, input, cfg);
        results.push({ lesson, outcome: { kind: "amended", id: old.meta.id } });
        continue;
      }
      if (text) {
        const note = deps.store.create({
          body: text,
          scope,
          tags: [...new Set([...old.meta.tags, ...lesson.tags])].slice(0, 6),
          confidence: lesson.confidence,
          status: "inbox",
          supersedes: [...new Set([old.meta.id, ...supersedes])],
          reason: `Adds to ${short(old.meta.id)} what a later session taught: "${redact(lesson.text).replace(/\s+/g, " ").slice(0, 300)}"`,
          ...(old.meta.kind ? { kind: old.meta.kind } : {}),
          ...expires,
          source,
        });
        // The situations stay the same: what the rule is matched with carries over.
        deps.store.update(note.meta.id, (d) => {
          for (const k of ["examples", "when", "not", "triggers"] as const) if (old.meta[k] !== undefined) (d.meta as Record<string, unknown>)[k] = old.meta[k];
        });
        if (old.meta.examples?.length) keepExamples.add(note.meta.id);
        results.push({ lesson, outcome: { kind: "created", id: note.meta.id, status: "inbox", supersedes: note.meta.supersedes, amends: old.meta.id } });
        continue;
      }
    }

    const finalScope = twin ? "global" : scope;
    const broad = finalScope === "global" || lesson.tags.includes("always");
    // A discovery is the agent's own conclusion, not the user's word: it is never written unreviewed.
    // Neither is a rule widened to every project.
    const status = lesson.confidence >= cfg.autoWriteThreshold && !(cfg.reviewBroad && broad) && !discovery && !input.review && !twin ? "active" : "inbox";
    if (twin) supersedes.push(twin.id);
    const note = deps.store.create({
      body: redact(lesson.text),
      scope: finalScope,
      tags: lesson.tags,
      confidence: lesson.confidence,
      status,
      supersedes,
      ...(twin ? { reason: `The same rule is in use in ${twin.scope.slice(8)} (${short(twin.id)}) and came up again in ${ctx.project}. One rule for every project would replace it.` } : {}),
      ...(discovery ? { kind: "discovery" as const } : {}),
      ...expires,
      source,
    });
    if (conflicts.length) deps.store.log({ type: "conflict", id: note.meta.id, with: conflicts });
    // Inbox notes carry the intent; the supersede happens on approval.
    if (status === "active" && supersedes.length) deps.store.supersede(note.meta.id, supersedes);
    results.push({ lesson, outcome: { kind: "created", id: note.meta.id, status, supersedes } });
  }
  if (cfg.examples.enabled) {
    const created = results.flatMap((r) => (r.outcome.kind === "created" && !keepExamples.has(r.outcome.id) ? [r.outcome.id] : []));
    await addExamples(deps, cfg, created);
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

const isBroad = (n: { meta: { scope: string; tags: string[] } }) => n.meta.scope === "global" || n.meta.tags.includes("always");

/** inbox → active, applying any supersede the note proposed. */
export function activate(store: Store, id: string, reason?: string): void {
  const note = store.get(id);
  if (!note) throw new Error(`note not found: ${id}`);
  store.setStatus(id, "active", reason ? { reason } : {});
  const targets = note.meta.supersedes.filter((t) => store.get(t)?.meta.status === "active");
  if (targets.length) store.supersede(id, targets);
}

/**
 * A lesson learned again is evidence, not noise: count the sessions it came up in, promote an
 * inbox note once it recurs, and flag a note that was injected in this very session yet had to
 * be corrected again (the rule exists but isn't working). Only another session counts: re-reading
 * the overlapping turns of the same session proves nothing.
 */
function recordEvidence(store: Store, id: string, input: LearnInput, cfg: Config["learn"]): void {
  const note = store.get(id);
  if (!note || !input.session) return;
  if (note.meta.source.session === input.session || note.meta.last_seen_session === input.session) return;
  const seen = (note.meta.seen ?? 1) + 1;
  store.update(id, (d) => {
    d.meta.seen = seen;
    d.meta.last_seen = new Date().toISOString().slice(0, 10);
    d.meta.last_seen_session = input.session;
  });
  const createdAt = Date.parse(note.meta.created);
  const injectedHere = store
    .events(createdAt)
    .some((e) => e.type === "injected" && e.session === input.session && Array.isArray(e.hits) && (e.hits as { id: string }[]).some((h) => h.id === id));
  if (note.meta.status === "active" && injectedHere) store.log({ type: "ineffective", id, agent: input.agent, session: input.session });
  if (note.meta.status === "inbox" && seen >= cfg.promoteAfterSessions && !(cfg.reviewBroad && isBroad(note))) activate(store, id, "recurred");
}

/**
 * Writes example prompts on the given notes, then on up to `backfillPerRun` other active or
 * inbox notes that have none yet (older notes, manual adds). Never throws: retrieval works
 * without examples, only less well, and the next run tries again.
 */
export async function addExamples(
  deps: { store: Store; llm: LLM },
  cfg: Pick<Config["learn"], "examples">,
  ids: string[],
): Promise<number> {
  const missing = deps.store
    .list()
    .notes.filter((n) => !ids.includes(n.meta.id) && ["active", "inbox"].includes(n.meta.status) && !n.meta.examples?.length)
    .slice(0, cfg.examples.backfillPerRun)
    .map((n) => n.meta.id);
  const todo = [...ids, ...missing];
  let done = 0;
  for (let i = 0; i < todo.length; i += 20) {
    const batch = todo.slice(i, i + 20).flatMap((id) => deps.store.get(id) ?? []);
    try {
      const ex = await generateExamples(deps.llm, batch.map((n) => n.body), cfg.examples.languages);
      batch.forEach((n, j) => {
        if (!ex[j]?.length) return;
        deps.store.update(n.meta.id, (d) => void (d.meta.examples = ex[j]!.map(redact)));
        done++;
      });
    } catch (e) {
      deps.store.log({ type: "examples-error", error: (e as Error).message });
      break;
    }
  }
  return done;
}
