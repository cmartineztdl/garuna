import type { Store, StoreEvent } from "./store";

export interface Stats {
  days: number;
  prompts: number;
  promptsWithHits: number;
  avgHits: number;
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
}

const DAY = 86_400_000;

/** Usage summary from the event log and the notes. Prompts themselves are never logged. */
export function computeStats(store: Store, days = 30, now = Date.now()): Stats {
  const events = store.events(now - days * DAY);
  const notes = store.list().notes;
  const body = (id: string) => notes.find((n) => n.meta.id === id)?.body.replace(/\s+/g, " ").slice(0, 100) ?? "(deleted)";
  const of = (t: string) => events.filter((e) => e.type === t);

  const injected = of("injected").filter((e) => e.agent !== "preview");
  const hitsOf = (e: StoreEvent) => (Array.isArray(e.hits) ? (e.hits as { id: string }[]) : []);
  const counts = new Map<string, number>();
  for (const e of injected) for (const h of hitsOf(e)) counts.set(h.id, (counts.get(h.id) ?? 0) + 1);
  const byAgent: Record<string, number> = {};
  for (const e of injected) byAgent[String(e.agent)] = (byAgent[String(e.agent)] ?? 0) + 1;
  const totalHits = injected.reduce((a, e) => a + hitsOf(e).length, 0);

  const ineffective = new Map<string, number>();
  for (const e of of("ineffective")) ineffective.set(String(e.id), (ineffective.get(String(e.id)) ?? 0) + 1);

  const statusEvents = of("status");
  const byStatus: Record<string, number> = {};
  for (const n of notes) byStatus[n.meta.status] = (byStatus[n.meta.status] ?? 0) + 1;

  return {
    days,
    prompts: injected.length,
    promptsWithHits: injected.filter((e) => hitsOf(e).length > 0).length,
    avgHits: injected.length ? totalHits / injected.length : 0,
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
