import type { Config } from "./config";
import type { Embedder } from "./embed";
import { ALWAYS_TAG } from "./engine";
import { fixedLanguage, type LLM, parseJsonObject, translateRules } from "./extract";
import type { NoteIndex } from "./index-db";
import { redact } from "./privacy";
import { usageByNote } from "./stats";
import type { Store, StoredNote } from "./store";

/**
 * Upkeep of the memory as a whole. Nothing here changes an active rule on its own: expired
 * notes are archived (their date said so), everything else is a suggestion or a proposal that
 * waits in the inbox, where approving it retires the notes it replaces.
 */
export interface Suggestion {
  /** The note it is about. */
  id: string;
  /**
   * unused: not injected for a long time. graduate: injected so often it could be a static rule
   * file entry. conflict: another active rule covers the same thing and disagrees with it.
   */
  kind: "unused" | "graduate" | "conflict";
  detail: string;
  /** conflict: the rule it disagrees with. */
  other?: string;
}

export interface Proposal {
  /** The inbox note that was written (absent on a dry run). */
  id?: string;
  kind: "reword" | "merge" | "generalise";
  replaces: string[];
  reason: string;
  text?: string;
}

export interface TidyResult {
  expired: string[];
  suggestions: Suggestion[];
  proposals: Proposal[];
}

const DAY = 86_400_000;
const SUGGESTIONS_KEY = "suggestions";
const DISMISSED_KEY = "suggestions-dismissed";

export function readSuggestions(store: Store): Suggestion[] {
  const live = new Set(store.list().notes.filter((n) => n.meta.status === "active").map((n) => n.meta.id));
  return (store.getState<{ items: Suggestion[] }>(SUGGESTIONS_KEY)?.items ?? []).filter((s) => live.has(s.id));
}

/** A dismissed suggestion doesn't come back for that note. */
export function dismissSuggestion(store: Store, id: string, kind: Suggestion["kind"]): void {
  const dismissed = store.getState<string[]>(DISMISSED_KEY) ?? [];
  store.setState(DISMISSED_KEY, [...new Set([...dismissed, `${kind}:${id}`])]);
  const cur = store.getState<{ items: Suggestion[] }>(SUGGESTIONS_KEY)?.items ?? [];
  store.setState(SUGGESTIONS_KEY, { items: cur.filter((s) => !(s.id === id && s.kind === kind)) });
}

export const REWRITE_SYSTEM = `You maintain a developer's long-term memory of rules for AI coding agents. You will get a TASK and one or more numbered RULES. Write ONE rule that does the task.

- "reword": the agent kept breaking this rule even though it was shown to it. Rewrite it so it is harder to miss or misread: lead with the action, name the concrete command, tool or situation, and keep any reason the rule gives. Do not change what it asks for.
- "merge": the rules cover the same situation, fully or in part. Write one rule that keeps everything any of them requires and drops nothing. When one is a special case of the other, keep the general rule and state the special case. A stricter or more detailed version of the same instruction is not a conflict: keep the stricter one. Only if they give instructions that cannot both be followed (and neither is a special case of the other), answer {"text": "", "conflict": true}. If they are about different situations, answer {"text": ""}.
- "generalise": the same rule was learned separately in several projects. Write it once, without anything specific to one project (names, paths), so it holds everywhere it applies.

- "reconcile": the rules cover the same situation and differ, and the developer wants one rule in their place. Keep everything they share. Where they differ, keep the more specific or more complete instruction, and state any special case explicitly instead of dropping it. Always write a rule.

The rule must be imperative, self-contained, at most 3 sentences, {LANGUAGE}. If the task can't be done without changing the meaning, answer {"text": ""}.

Respond with JSON only: {"text":"…"}`;

/** The rewritten rule, "" when the task can't be done, or null when the rules disagree (merge only). */
async function rewrite(llm: LLM, task: Proposal["kind"] | "reconcile", rules: string[], language?: string): Promise<string | null> {
  const lang = fixedLanguage(language);
  const out = parseJsonObject(await llm.complete(REWRITE_SYSTEM.replace("{LANGUAGE}", lang ? `in ${lang}` : "in the language of the rules"), `TASK: ${task}\n${rules.map((r, i) => `RULE ${i + 1}: ${r}`).join("\n")}`, task)) as { text?: unknown; conflict?: unknown };
  if (task === "merge" && out.conflict === true) return null;
  return typeof out.text === "string" ? out.text.trim().slice(0, 600) : "";
}

const short = (n: StoredNote) => n.meta.id.slice(-6);

export async function tidy(
  deps: { store: Store; index: NoteIndex; embedder: Embedder; llm: LLM | null },
  config: Pick<Config, "tidy"> & { learn?: { language?: string } },
  opts: { dryRun?: boolean; now?: number } = {},
): Promise<TidyResult> {
  const cfg = config.tidy;
  const now = opts.now ?? Date.now();
  const { store } = deps;
  const expired = opts.dryRun ? [] : store.archiveExpired(new Date(now));

  const notes = store.list().notes;
  const active = notes.filter((n) => n.meta.status === "active");
  const topical = active.filter((n) => !n.meta.tags.includes(ALWAYS_TAG));
  const usage = usageByNote(store, now);
  const dismissed = new Set(store.getState<string[]>(DISMISSED_KEY) ?? []);
  const suggestions: Suggestion[] = [];

  // Unused: old enough, and never injected or not for a long time.
  for (const n of topical) {
    const age = now - Date.parse(n.meta.created);
    const last = usage[n.meta.id]?.last;
    const idle = last ? now - Date.parse(last) : age;
    if (age >= cfg.unusedDays * DAY && idle >= cfg.unusedDays * DAY)
      suggestions.push({ id: n.meta.id, kind: "unused", detail: last ? `Last injected ${Math.round(idle / DAY)} days ago.` : `Never injected in ${Math.round(age / DAY)} days.` });
  }

  // Graduate: injected in most recent sessions where it could be. Such a rule is static in
  // practice and is cheaper and more reliable in AGENTS.md / CLAUDE.md.
  const recent = store.events(now - 30 * DAY).filter((e) => e.type === "injected" && e.agent !== "preview" && typeof e.session === "string");
  const sessionsIn = (project?: string) => new Set(recent.filter((e) => !project || e.project === project).map((e) => e.session as string));
  for (const n of topical) {
    const project = n.meta.scope.startsWith("project:") ? n.meta.scope.slice(8) : undefined;
    const all = sessionsIn(project);
    if (all.size < cfg.graduateMinSessions) continue;
    const own = new Set(recent.filter((e) => Array.isArray(e.hits) && (e.hits as { id: string }[]).some((h) => h.id === n.meta.id)).map((e) => e.session as string));
    const share = own.size / all.size;
    if (share >= cfg.graduateShare)
      suggestions.push({ id: n.meta.id, kind: "graduate", detail: `Injected in ${own.size} of the last ${all.size} sessions${project ? " in this project" : ""}. It could live in ${project ? "the project's AGENTS.md or CLAUDE.md" : "your global agent instructions"} instead.` });
  }
  const kept = suggestions.filter((s) => !dismissed.has(`${s.kind}:${s.id}`));

  // Proposals written by the model. A note that already has one waiting, or had one turned
  // down, is left alone.
  const taken = new Set(notes.filter((n) => n.meta.source.agent === "tidy" && (n.meta.status === "inbox" || n.meta.status === "rejected")).flatMap((n) => n.meta.supersedes));
  const free = (n: { meta: { id: string } }) => !taken.has(n.meta.id);
  const candidates: { kind: Proposal["kind"]; notes: StoredNote[]; reason: string; scope: string }[] = [];

  // Reword: corrected again, more than once, in sessions where the rule had been injected.
  const ineffective = new Map<string, number>();
  for (const e of store.events()) if (e.type === "ineffective" && typeof e.id === "string") ineffective.set(e.id, (ineffective.get(e.id) ?? 0) + (Date.parse(String(e.ts)) >= Date.parse(store.get(e.id)?.meta.updated ?? "") ? 1 : 0));
  for (const n of active.filter(free)) {
    const times = ineffective.get(n.meta.id) ?? 0;
    if (times >= 2) candidates.push({ kind: "reword", notes: [n], scope: n.meta.scope, reason: `Clearer wording of ${short(n)}: the agent was corrected ${times} times in sessions where this rule had been injected.` });
  }

  // Merge: near-identical rules in the same scope.
  const used = new Set<string>();
  for (const n of active.filter(free)) {
    if (used.has(n.meta.id)) continue;
    const [vec] = await deps.embedder.embed([n.body], "query");
    const twin = deps.index.nearest(vec!, [n.meta.scope], ["active"]).find((x) => x.note.id !== n.meta.id && x.score >= cfg.mergeThreshold && !used.has(x.note.id) && !taken.has(x.note.id));
    const other = twin && store.get(twin.note.id);
    if (!other) continue;
    used.add(n.meta.id).add(other.meta.id);
    candidates.push({ kind: "merge", notes: [n, other], scope: n.meta.scope, reason: `Merges ${short(n)} and ${short(other)}, which say nearly the same thing.` });
  }

  // Generalise: the same rule, learned separately in several projects.
  const projectNotes = active.filter((n) => n.meta.scope.startsWith("project:") && free(n) && !used.has(n.meta.id));
  const scopes = [...new Set(projectNotes.map((n) => n.meta.scope))];
  const grouped = new Set<string>();
  for (const n of projectNotes) {
    if (grouped.has(n.meta.id)) continue;
    const [vec] = await deps.embedder.embed([n.body], "query");
    const perScope = new Map<string, string>([[n.meta.scope, n.meta.id]]);
    for (const x of deps.index.nearest(vec!, scopes, ["active"])) {
      if (x.score < cfg.mergeThreshold - 0.02) break;
      if (!perScope.has(x.note.scope) && !grouped.has(x.note.id) && !taken.has(x.note.id) && !used.has(x.note.id)) perScope.set(x.note.scope, x.note.id);
    }
    if (perScope.size < cfg.generaliseProjects) continue;
    const group = [...perScope.values()].flatMap((id) => store.get(id) ?? []);
    for (const g of group) grouped.add(g.meta.id);
    candidates.push({ kind: "generalise", notes: group, scope: "global", reason: `The same rule exists in ${group.length} projects (${group.map(short).join(", ")}). One global rule would replace them.` });
  }

  const proposals: Proposal[] = [];
  for (const c of candidates.slice(0, cfg.maxProposals)) {
    const replaces = c.notes.map((n) => n.meta.id);
    if (opts.dryRun || !deps.llm) {
      proposals.push({ kind: c.kind, replaces, reason: c.reason });
      continue;
    }
    try {
      // Two close rules rarely say exactly the same: they overlap, and one often adds a detail,
      // so the model writes the merged rule or declines. Rules that disagree are never merged:
      // the user is told instead.
      const raw = await rewrite(deps.llm, c.kind, c.notes.map((n) => n.body), config.learn?.language);
      if (raw === null) {
        const [a, b] = c.notes as [StoredNote, StoredNote];
        if (!dismissed.has(`conflict:${a.meta.id}`))
          kept.push({ id: a.meta.id, kind: "conflict", other: b.meta.id, detail: `Covers the same as ${short(b)} but disagrees with it: "${b.body.replace(/\s+/g, " ").trim().slice(0, 160)}". Keep one, or edit them so they agree.` });
        continue;
      }
      const text = redact(raw);
      if (!text || c.notes.some((n) => n.body.trim() === text)) continue;
      const first = c.notes[0]!;
      const note = store.create({
        body: text,
        scope: c.scope,
        tags: [...new Set(c.notes.flatMap((n) => n.meta.tags))].slice(0, 6),
        confidence: Math.max(...c.notes.map((n) => n.meta.confidence)),
        status: "inbox",
        supersedes: replaces,
        reason: c.reason,
        ...(first.meta.kind ? { kind: first.meta.kind } : {}),
        source: { agent: "tidy", date: new Date(now).toISOString().slice(0, 10) },
      });
      // The situations stay the same when only the wording changes.
      const examples = [...new Set(c.notes.flatMap((n) => n.meta.examples ?? []))].slice(0, 6);
      if (examples.length) store.update(note.meta.id, (d) => void (d.meta.examples = examples));
      proposals.push({ id: note.meta.id, kind: c.kind, replaces, reason: c.reason, text });
    } catch (e) {
      store.log({ type: "tidy-error", error: (e as Error).message });
      break;
    }
  }
  if (!opts.dryRun) {
    store.setState(SUGGESTIONS_KEY, { at: now, items: kept });
    store.setState("tidy-mark", { at: now });
    store.log({ type: "tidy", expired: expired.length, suggestions: kept.length, proposals: proposals.length });
  }
  return { expired, suggestions: kept, proposals };
}

/** Whether the daily automatic run is due. */
export function tidyDue(store: Store, now = Date.now()): boolean {
  return now - (store.getState<{ at: number }>("tidy-mark")?.at ?? 0) >= DAY;
}

export interface Translation {
  id: string;
  from: string;
  to: string;
}

/**
 * Rewrites active and inbox notes that are in another language into `language`, in place: a
 * translation changes the wording, not the rule, so it is not a supersede. Example prompts stay
 * as they are (they are matched against what the user types, in whatever language that is).
 */
export async function translateNotes(deps: { store: Store; llm: LLM }, language: string, opts: { dryRun?: boolean; batch?: number } = {}): Promise<Translation[]> {
  const notes = deps.store.list().notes.filter((n) => n.meta.status === "active" || n.meta.status === "inbox");
  const size = opts.batch ?? 20;
  const done: Translation[] = [];
  for (let i = 0; i < notes.length; i += size) {
    const batch = notes.slice(i, i + size);
    const texts = await translateRules(deps.llm, batch.map((n) => n.body.trim()), language);
    batch.forEach((n, j) => {
      const to = texts[j];
      if (!to) return;
      done.push({ id: n.meta.id, from: n.body.trim(), to });
      if (opts.dryRun) return;
      deps.store.update(n.meta.id, (d) => void (d.body = to));
      deps.store.log({ type: "translated", id: n.meta.id, language });
    });
  }
  return done;
}

/** One rule written from several that cover the same thing (a draft for the user to edit; nothing is saved). */
export async function proposeCombined(llm: LLM, rules: string[], language?: string): Promise<string> {
  return redact((await rewrite(llm, "reconcile", rules, language)) ?? "");
}

/** Drops waiting suggestions about any of these notes (they were just dealt with). */
export function clearSuggestions(store: Store, ids: string[]): void {
  const cur = store.getState<{ at?: number; items: Suggestion[] }>(SUGGESTIONS_KEY);
  if (cur?.items.length) store.setState(SUGGESTIONS_KEY, { ...cur, items: cur.items.filter((s) => !ids.includes(s.id) && !(s.other && ids.includes(s.other))) });
}
