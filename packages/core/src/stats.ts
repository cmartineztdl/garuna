import { countWords } from "./retrieve";
import type { Store, StoreEvent } from "./store";

/** How often one note reached an agent. Counted over the whole event log. */
export interface NoteUsage {
  total: number;
  d7: number;
  d30: number;
  /** By how it got there: matched to a prompt, matched to an action, or loaded as an always-rule. */
  prompt: number;
  action: number;
  session: number;
  /** Distinct sessions it was injected in. */
  sessions: number;
  first: string;
  last: string;
}

export interface DayUsage {
  date: string;
  prompts: number;
  withHits: number;
  /** Notes injected that day, by any route. */
  injections: number;
}

export type InjectVia = "prompt" | "action" | "session";
const hitsOf = (e: StoreEvent) => (Array.isArray(e.hits) ? (e.hits as { id: string; score?: number }[]) : []);
const viaOf = (e: StoreEvent): InjectVia => (e.via === "action" || e.via === "session" ? e.via : "prompt");
const isInjection = (e: StoreEvent) => e.type === "injected" && e.agent !== "preview";

/** Per-note injection counts from the whole event log (previews excluded). */
export function usageByNote(store: Store, now = Date.now()): Record<string, NoteUsage> {
  const out: Record<string, NoteUsage> = {};
  const sessions = new Map<string, Set<string>>();
  for (const e of store.events()) {
    if (!isInjection(e)) continue;
    const ts = String(e.ts ?? "");
    const age = now - Date.parse(ts);
    for (const h of hitsOf(e)) {
      const u = (out[h.id] ??= { total: 0, d7: 0, d30: 0, prompt: 0, action: 0, session: 0, sessions: 0, first: ts, last: ts });
      u.total++;
      u[viaOf(e)]++;
      if (age <= 7 * DAY) u.d7++;
      if (age <= 30 * DAY) u.d30++;
      if (ts > u.last) u.last = ts;
      if (typeof e.session === "string") {
        let set = sessions.get(h.id);
        if (!set) sessions.set(h.id, (set = new Set()));
        set.add(e.session);
      }
    }
  }
  for (const [id, set] of sessions) out[id]!.sessions = set.size;
  return out;
}

/** Every time one note was injected, newest first. */
export function noteHistory(store: Store, id: string, limit = 200): { ts: string; agent: string; via: InjectVia; session?: string; score?: number }[] {
  const out: { ts: string; agent: string; via: InjectVia; session?: string; score?: number }[] = [];
  for (const e of store.events()) {
    if (!isInjection(e)) continue;
    const h = hitsOf(e).find((x) => x.id === id);
    if (h) out.push({ ts: String(e.ts ?? ""), agent: String(e.agent ?? ""), via: viaOf(e), ...(typeof e.session === "string" ? { session: e.session } : {}), ...(typeof h.score === "number" ? { score: h.score } : {}) });
  }
  return out.sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0)).slice(0, limit);
}

const localDay = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

export interface Stats {
  days: number;
  prompts: number;
  promptsWithHits: number;
  avgHits: number;
  /** Agent actions checked against memory (PreToolUse), and how many got a note. */
  actions: number;
  actionsWithHits: number;
  /** Note injections by any route (prompt, action, always-rules at session start). */
  injections: number;
  /** One entry per day of the window, oldest first (local dates). */
  daily: DayUsage[];
  /** Per-note counts over the whole log, not only the window. */
  perNote: Record<string, NoteUsage>;
  byAgent: Record<string, number>;
  topNotes: { id: string; count: number; body: string }[];
  /** Active notes older than a week that were never injected in the window (always-notes excluded). */
  neverInjected: { id: string; body: string; created: string }[];
  learnRuns: number;
  learnErrors: number;
  created: number;
  duplicates: number;
  approved: number;
  rejected: number;
  conflicts: number;
  /** Notes re-learned in a session where they had already been injected: the rule isn't working. */
  ineffective: { id: string; count: number; body: string }[];
  byStatus: Record<string, number>;
  /** Over the whole memory: how lessons from each extraction prompt fared in review (the number a prompt change should move). */
  review: { prompt: string; kept: number; rejected: number; waiting: number }[];
  /** Why lessons were turned down (rejected notes with a reason). */
  rejectedWhy: Record<string, number>;
  /** What learning and upkeep used in the window, per model. Recorded since this was added; nothing before. */
  llm: LLMTotals[];
  /** The same, per kind of call (extract, judge, examples…). */
  llmByPurpose: (Omit<LLMTotals, "model"> & { purpose: string })[];
  /** Total cost in USD of the calls whose cost is known, and how many calls have none. */
  llmCost: number;
  llmUnpriced: number;
  /** When model calls started being recorded (null: no call yet). */
  llmSince: string | null;
  /** Learning runs in the window since then: what the cost is divided by for "per run". */
  llmRuns: number;
  /** Estimated tokens put into agents' contexts in the window (characters / 4). */
  injectedTokens: number;
  /** The same, counted and not estimated: characters and words of the blocks given. */
  injectedChars: number;
  injectedWords: number;
  /** Sessions that got memory in the window, most recent first (at most 100). */
  sessions: SessionUsage[];
  /** How many sessions got memory in the window. */
  sessionCount: number;
  /** How what one session gets is spread over all those sessions (null: none). */
  perSession: Record<"chars" | "words" | "tokens" | "notes", Spread> | null;
}

export interface Spread {
  min: number;
  mean: number;
  median: number;
  p75: number;
  p90: number;
  p95: number;
  max: number;
}

/** Percentiles by linear interpolation between the two nearest values. */
export function spread(values: number[]): Spread {
  const v = [...values].sort((a, b) => a - b);
  const at = (p: number) => {
    const i = (v.length - 1) * p, lo = Math.floor(i), hi = Math.ceil(i);
    return Math.round(v[lo]! + (v[hi]! - v[lo]!) * (i - lo));
  };
  return { min: v[0]!, mean: Math.round(v.reduce((a, b) => a + b, 0) / v.length), median: at(0.5), p75: at(0.75), p90: at(0.9), p95: at(0.95), max: v[v.length - 1]! };
}

export interface LLMTotals {
  model: string;
  calls: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** USD; null when no call of this model has a known cost. */
  cost: number | null;
}

export interface SessionUsage {
  session: string;
  agent: string;
  project?: string;
  /** Notes given (a note counts once per time it was given). */
  notes: number;
  /** Characters and words of everything given (counted). */
  chars: number;
  words: number;
  /** Estimated tokens of everything given (characters / 4). */
  tokens: number;
  last: string;
}

export type Prices = Record<string, { input: number; output: number }>;

/** Rough token count of text: no tokenizer runs here, and for short English or Spanish rules characters / 4 is close. */
export const estimateTokens = (chars: number) => Math.ceil(chars / 4);

/** The extraction prompt a note came from: recorded on the note, or read from the learn run that wrote it. */
function promptOf(n: { meta: { created: string; source: { agent: string; session?: string; prompt?: unknown } } }, learned: StoreEvent[]): string {
  if (typeof n.meta.source.prompt === "string") return n.meta.source.prompt;
  if (!n.meta.source.session) return "–";
  const run = learned.find((e) => e.session === n.meta.source.session && String(e.ts) >= n.meta.created);
  return typeof run?.promptVersion === "string" ? run.promptVersion : "–";
}

const DAY = 86_400_000;

/** Usage summary from the event log and the notes. Prompts themselves are never logged. */
export function computeStats(store: Store, days = 30, now = Date.now(), prices: Prices = {}): Stats {
  const events = store.events(now - days * DAY);
  const notes = store.list().notes;
  const body = (id: string) => notes.find((n) => n.meta.id === id)?.body.replace(/\s+/g, " ").slice(0, 100) ?? "(deleted)";
  const of = (t: string) => events.filter((e) => e.type === t);

  const all = events.filter(isInjection);
  const injected = all.filter((e) => viaOf(e) === "prompt");
  const actions = all.filter((e) => viaOf(e) === "action");
  const counts = new Map<string, number>();
  for (const e of all) for (const h of hitsOf(e)) counts.set(h.id, (counts.get(h.id) ?? 0) + 1);
  const daily = new Map<string, DayUsage>();
  for (let i = days - 1; i >= 0; i--) {
    const date = localDay(now - i * DAY);
    daily.set(date, { date, prompts: 0, withHits: 0, injections: 0 });
  }
  for (const e of all) {
    const d = daily.get(localDay(Date.parse(String(e.ts))));
    if (!d) continue;
    const n = hitsOf(e).length;
    d.injections += n;
    if (viaOf(e) === "prompt") {
      d.prompts++;
      if (n) d.withHits++;
    }
  }
  const byAgent: Record<string, number> = {};
  for (const e of injected) byAgent[String(e.agent)] = (byAgent[String(e.agent)] ?? 0) + 1;
  const totalHits = injected.reduce((a, e) => a + hitsOf(e).length, 0);

  const ineffective = new Map<string, number>();
  for (const e of of("ineffective")) ineffective.set(String(e.id), (ineffective.get(String(e.id)) ?? 0) + 1);

  const statusEvents = of("status");
  const byStatus: Record<string, number> = {};
  for (const n of notes) byStatus[n.meta.status] = (byStatus[n.meta.status] ?? 0) + 1;

  const learned = store.events().filter((e) => e.type === "learned");
  const review = new Map<string, { prompt: string; kept: number; rejected: number; waiting: number }>();
  const rejectedWhy: Record<string, number> = {};
  for (const n of notes) {
    if (n.meta.status === "rejected" && n.meta.rejected_reason) rejectedWhy[n.meta.rejected_reason] = (rejectedWhy[n.meta.rejected_reason] ?? 0) + 1;
    if (["manual", "dashboard", "tidy"].includes(n.meta.source.agent)) continue;
    const prompt = promptOf(n, learned);
    const row = review.get(prompt) ?? { prompt, kept: 0, rejected: 0, waiting: 0 };
    // Archived is no verdict on the lesson (expired, or put away), so it counts for neither side.
    if (n.meta.status === "active" || n.meta.status === "superseded") row.kept++;
    else if (n.meta.status === "rejected") row.rejected++;
    else if (n.meta.status === "inbox") row.waiting++;
    review.set(prompt, row);
  }

  // Model calls: tokens per model and per kind of call. Cost is the provider's own figure when
  // it gave one, else the configured price for that model, else unknown.
  const totals = () => ({ calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: null as number | null });
  const byModel = new Map<string, ReturnType<typeof totals>>();
  const byPurpose = new Map<string, ReturnType<typeof totals>>();
  let llmCost = 0, llmUnpriced = 0;
  for (const e of of("llm")) {
    const n = (k: string) => (typeof e[k] === "number" ? (e[k] as number) : 0);
    const price = prices[String(e.model)];
    const cost = typeof e.cost === "number" ? e.cost : price ? ((n("input") + n("cacheRead") + n("cacheWrite")) * price.input + n("output") * price.output) / 1e6 : null;
    if (cost === null) llmUnpriced++;
    else llmCost += cost;
    for (const [map, key] of [[byModel, String(e.model ?? "unknown")], [byPurpose, String(e.purpose ?? "other")]] as const) {
      const t = map.get(key) ?? totals();
      t.calls++;
      t.input += n("input");
      t.output += n("output");
      t.cacheRead += n("cacheRead");
      t.cacheWrite += n("cacheWrite");
      if (cost !== null) t.cost = (t.cost ?? 0) + cost;
      map.set(key, t);
    }
  }
  const firstLlm = store.events().find((e) => e.type === "llm");

  // What each session was given. Events from before sizes were logged are sized from the notes
  // as they are now (each line is "- [scope] rule", inside the block's tags).
  const sizes = new Map(notes.map((n) => [n.meta.id, n.body.replace(/\s+/g, " ").length + n.meta.scope.split(":")[0]!.length + 6]));
  const charsOf = (e: StoreEvent) => (typeof e.chars === "number" ? e.chars : hitsOf(e).length ? 32 + hitsOf(e).reduce((a, h) => a + (sizes.get(h.id) ?? 150), 0) : 0);
  // Per note: its words plus the "-" and "[scope]" of its line; the block's two tags count as two more.
  const wordSizes = new Map(notes.map((n) => [n.meta.id, countWords(n.body) + 2]));
  const wordsOf = (e: StoreEvent) => (typeof e.words === "number" ? e.words : hitsOf(e).length ? 2 + hitsOf(e).reduce((a, h) => a + (wordSizes.get(h.id) ?? 25), 0) : 0);
  const perSession = new Map<string, SessionUsage>();
  let injectedTokens = 0, injectedChars = 0, injectedWords = 0;
  for (const e of all) {
    const chars = charsOf(e), words = wordsOf(e);
    const tokens = estimateTokens(chars);
    injectedTokens += tokens;
    injectedChars += chars;
    injectedWords += words;
    if (!tokens || typeof e.session !== "string") continue;
    const key = `${e.agent}:${e.session}`;
    const s = perSession.get(key) ?? { session: e.session, agent: String(e.agent), notes: 0, chars: 0, words: 0, tokens: 0, last: String(e.ts) };
    s.notes += hitsOf(e).length;
    s.chars += chars;
    s.words += words;
    s.tokens += tokens;
    s.last = String(e.ts);
    if (typeof e.project === "string") s.project = e.project;
    perSession.set(key, s);
  }

  return {
    days,
    llm: [...byModel].map(([model, t]) => ({ model, ...t })).sort((a, b) => b.input + b.output - (a.input + a.output)),
    llmByPurpose: [...byPurpose].map(([purpose, t]) => ({ purpose, ...t })).sort((a, b) => b.input + b.output - (a.input + a.output)),
    llmCost,
    llmUnpriced,
    llmSince: firstLlm ? String(firstLlm.ts) : null,
    llmRuns: firstLlm ? of("learned").filter((e) => String(e.ts) >= String(firstLlm.ts)).length : 0,
    injectedTokens,
    injectedChars,
    injectedWords,
    sessions: [...perSession.values()].sort((a, b) => (a.last < b.last ? 1 : -1)).slice(0, 100),
    sessionCount: perSession.size,
    perSession: perSession.size
      ? { chars: spread([...perSession.values()].map((s) => s.chars)), words: spread([...perSession.values()].map((s) => s.words)), tokens: spread([...perSession.values()].map((s) => s.tokens)), notes: spread([...perSession.values()].map((s) => s.notes)) }
      : null,
    review: [...review.values()].sort((a, b) => a.prompt.localeCompare(b.prompt, undefined, { numeric: true })),
    rejectedWhy,
    prompts: injected.length,
    promptsWithHits: injected.filter((e) => hitsOf(e).length > 0).length,
    avgHits: injected.length ? totalHits / injected.length : 0,
    actions: actions.length,
    actionsWithHits: actions.filter((e) => hitsOf(e).length > 0).length,
    injections: all.reduce((a, e) => a + hitsOf(e).length, 0),
    daily: [...daily.values()],
    perNote: usageByNote(store, now),
    byAgent,
    topNotes: [...counts].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([id, count]) => ({ id, count, body: body(id) })),
    neverInjected: notes
      .filter((n) => n.meta.status === "active" && !n.meta.tags.includes("always") && !counts.has(n.meta.id) && now - Date.parse(n.meta.created) > 7 * DAY)
      .map((n) => ({ id: n.meta.id, body: body(n.meta.id), created: n.meta.created.slice(0, 10) })),
    learnRuns: of("learned").length,
    learnErrors: of("learn-error").length,
    created: of("learned").reduce((a, e) => a + Number(e.created ?? 0), 0),
    duplicates: of("learned").reduce((a, e) => a + Number(e.duplicates ?? 0), 0),
    approved: statusEvents.filter((e) => e.status === "active").length,
    rejected: statusEvents.filter((e) => e.status === "rejected").length,
    conflicts: of("conflict").length,
    ineffective: [...ineffective].sort((a, b) => b[1] - a[1]).map(([id, count]) => ({ id, count, body: body(id) })),
    byStatus,
  };
}

/**
 * One-line summary of what learning added since the last notice, for the user (not the model).
 * Advances the marker, so each lesson is announced once across agents.
 */
export function takeLearnedNotice(store: Store): string {
  // The marker is the creation time of the newest note already accounted for (not the clock),
  // so a note written in the same millisecond as a notice is never skipped.
  const key = "notice-mark";
  const mark = store.getState<{ created: string }>(key)?.created;
  const notes = store.list().notes;
  const newest = notes.reduce((m, n) => (n.meta.created > m ? n.meta.created : m), "1970-01-01T00:00:00.000Z");
  store.setState(key, { created: newest });
  if (mark === undefined) return ""; // first run: existing notes are not news
  const fresh = notes.filter((n) => n.meta.source.agent !== "manual" && n.meta.created > mark);
  if (!fresh.length) return "";
  const active = fresh.filter((n) => n.meta.status === "active").length;
  const waiting = fresh.filter((n) => n.meta.status === "inbox").length;
  const parts = [active && `${active} active`, waiting && `${waiting} waiting for review (garuna inbox)`].filter(Boolean);
  return `Zure Garuna learned ${fresh.length} ${fresh.length === 1 ? "rule" : "rules"} since your last session: ${parts.join(", ")}.`;
}
