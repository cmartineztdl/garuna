import { statSync } from "node:fs";
import type { Store } from "./store";

/**
 * Sessions are recorded when they start and cleared once learned. A session that never
 * reached a clean end (killed terminal, crash) stays recorded, and the next session start
 * picks it up once it has been idle long enough.
 */
export interface TrackedSession {
  agent: string;
  session: string;
  cwd: string;
  /** Claude Code: path of the session's transcript JSONL. */
  transcript?: string;
  /** Last time the session was seen active (ms). */
  seen: number;
  /** Failed learn attempts. */
  attempts?: number;
}

const PREFIX = "pending-";
const key = (agent: string, session: string) => `${PREFIX}${agent}-${session}`;
const MAX_ATTEMPTS = 3;
const MAX_AGE_MS = 7 * 24 * 3600_000;

export function trackSession(store: Store, s: Omit<TrackedSession, "seen" | "attempts">, now = Date.now()): void {
  const prev = store.getState<TrackedSession>(key(s.agent, s.session));
  store.setState(key(s.agent, s.session), { ...prev, ...s, seen: now });
}

/** Called after learning from a session (including "nothing to learn"). */
export function finishSession(store: Store, agent: string, session: string): void {
  store.deleteState(key(agent, session));
}

/** Records a failed attempt; after a few the session is given up on. */
export function failSession(store: Store, agent: string, session: string): void {
  const prev = store.getState<TrackedSession>(key(agent, session));
  if (!prev) return;
  if ((prev.attempts ?? 0) + 1 >= MAX_ATTEMPTS) store.deleteState(key(agent, session));
  else store.setState(key(agent, session), { ...prev, attempts: (prev.attempts ?? 0) + 1 });
}

/**
 * Sessions of `agent` idle for at least `idleMs` (by transcript mtime when there is one),
 * excluding `exclude`. Records that are too old or whose transcript is gone are dropped.
 */
export function staleSessions(store: Store, agent: string, opts: { idleMs: number; exclude?: string; limit?: number; now?: number }): TrackedSession[] {
  const now = opts.now ?? Date.now();
  const out: TrackedSession[] = [];
  for (const { value: s } of store.listState<TrackedSession>(`${PREFIX}${agent}-`)) {
    if (!s?.session || s.agent !== agent || s.session === opts.exclude) continue;
    let last = s.seen;
    if (s.transcript) {
      try {
        last = Math.max(last, statSync(s.transcript).mtimeMs);
      } catch {
        store.deleteState(key(agent, s.session)); // transcript gone: nothing to learn from
        continue;
      }
    }
    if (now - last > MAX_AGE_MS) {
      store.deleteState(key(agent, s.session));
      continue;
    }
    if (now - last >= opts.idleMs) out.push(s);
  }
  return out.sort((a, b) => a.seen - b.seen).slice(0, opts.limit ?? 3);
}

/**
 * The notes a session was already given, so it is not given them twice. Kept on disk, not in
 * the server's memory: a restarted server or a cold hook process must not forget it. Ids only,
 * never prompt text. Cleared when the agent loses its context (compaction, /clear) and dropped
 * after a week without activity, so the folder does not grow.
 */
const GIVEN = "given-";
export const GIVEN_MAX_AGE_MS = 7 * 24 * 3600_000;

export function givenTo(store: Store, session: string): Set<string> {
  return new Set(store.getState<{ ids: string[] }>(GIVEN + session)?.ids ?? []);
}

export function recordGiven(store: Store, session: string, ids: Iterable<string>, now = Date.now()): void {
  store.setState(GIVEN + session, { ids: [...ids], at: now });
}

export function forgetGiven(store: Store, session: string): void {
  store.deleteState(GIVEN + session);
}

/** Drops the records of sessions not seen for `maxAgeMs`. Returns how many. */
export function pruneGiven(store: Store, now = Date.now(), maxAgeMs = GIVEN_MAX_AGE_MS): number {
  const old = store.listState<{ at?: number }>(GIVEN).filter((e) => now - (e.value.at ?? 0) > maxAgeMs);
  for (const e of old) store.deleteState(e.key);
  return old.length;
}
