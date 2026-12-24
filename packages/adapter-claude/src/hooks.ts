import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { callServer, type Config, Garuna, isDenied, loadConfig, selfCommand, serverAlive, spawnDetached, staleSessions, Store, takeLearnedNotice, type TrackedSession, trackSession } from "@zure-garuna/core";

/** Subset of Claude Code's hook stdin we rely on. Extra fields are ignored. */
export interface HookInput {
  session_id?: string;
  transcript_path?: string;
  cwd?: string;
  hook_event_name?: string;
  prompt?: string;
  source?: string;
  reason?: string;
  tool_name?: string;
  tool_input?: unknown;
}

export const AGENT = "claude-code";
const SERVER_TIMEOUT_MS = 800;
/** Before a tool call only the warm server is asked, and briefly: a tool call must not wait for a model to load. */
const ACTION_TIMEOUT_MS = 500;
/** A recorded session idle this long without having been learned from is swept at the next start. */
const SWEEP_IDLE_MS = 30 * 60_000;

type Spawn = (argv: string[]) => void;

function learnArgv(s: { session: string; transcript: string; cwd: string }, delayMs?: number, keep = false): string[] {
  return [
    ...selfCommand(), "learn",
    "--agent", AGENT,
    "--transcript", s.transcript,
    "--session", s.session,
    "--cwd", s.cwd,
    ...(delayMs ? ["--delay", String(delayMs)] : []),
    // The session goes on: keep it recorded so its end (or an unclean exit) is still learned from.
    ...(keep ? ["--keep"] : []),
  ];
}

export const HOOK_EVENTS = ["session-start", "user-prompt-submit", "pre-tool-use", "stop", "pre-compact", "session-end"] as const;
export type HookEvent = (typeof HOOK_EVENTS)[number];

/**
 * Output for PreToolUse. Without a permission decision the call goes through the normal
 * permission flow and the rules reach the model next to the tool's result. A held call is
 * denied once, with the rules as the reason, so the model sees them before it acts.
 */
export function actionOutput(res: { block: string; hold: boolean; notice: string }): string {
  if (!res.block) return "";
  return JSON.stringify({
    hookSpecificOutput: res.hold
      ? { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: res.notice }
      : { hookEventName: "PreToolUse", additionalContext: res.block },
  });
}

function logError(cfg: Config | null, err: unknown): void {
  try {
    const dir = join(cfg?.storePath ?? "/tmp", "logs");
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, "garuna.log"), `${new Date().toISOString()} claude-hook ${(err as Error)?.stack ?? err}\n`);
  } catch {}
}

async function ensureServer(cfg: Config, spawn: Spawn): Promise<void> {
  if (!(await serverAlive(cfg, 200))) spawn([...selfCommand(), "serve", "--quiet"]);
}

/** Output for UserPromptSubmit: JSON additionalContext, or nothing. */
export function promptOutput(block: string): string {
  if (!block) return "";
  return JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: block } });
}

/**
 * Handles one hook call. Never throws and never blocks the agent:
 * every failure ends as empty output with exit code 0.
 */
export async function handleHook(
  event: HookEvent,
  input: HookInput,
  deps: { config?: Config; garuna?: () => Garuna; spawn?: Spawn } = {},
): Promise<string> {
  if (process.env.GARUNA_SKIP === "1") return "";
  const spawn = deps.spawn ?? spawnDetached;
  let cfg: Config | null = null;
  try {
    cfg = deps.config ?? loadConfig();
    const cwd = input.cwd ?? process.cwd();
    switch (event) {
      case "session-start": {
        if (!deps.garuna) await ensureServer(cfg, spawn);
        // After compaction or /clear the model no longer has earlier injections: allow them again.
        const lost = input.session_id && (input.source === "compact" || input.source === "clear") ? input.source : null;
        if (lost && !deps.garuna) await callServer(cfg, "/api/session/reset", { session: input.session_id }, 300);
        const g = deps.garuna?.() ?? Garuna.open({ config: cfg, llm: null });
        try {
          // Done here too, on disk: it must not depend on the server being up.
          if (lost) g.resetSession(input.session_id!, lost);
          if (input.session_id && input.transcript_path && !isDenied(cwd, cfg.privacy.denylist))
            trackSession(g.store, { agent: AGENT, session: input.session_id, transcript: input.transcript_path, cwd });
          // Learn from earlier sessions that never reached a clean SessionEnd (killed terminal, crash).
          for (const s of staleSessions(g.store, AGENT, { idleMs: SWEEP_IDLE_MS, exclude: input.session_id }))
            if (s.transcript) spawn(learnArgv({ session: s.session, transcript: s.transcript, cwd: s.cwd }));
          const block = g.alwaysBlock(cwd, { agent: AGENT, session: input.session_id });
          // systemMessage is shown to the user; additionalContext goes to the model.
          const notice = input.source === "startup" || input.source === undefined ? takeLearnedNotice(g.store) : "";
          if (!block && !notice) return "";
          return JSON.stringify({
            ...(notice ? { systemMessage: notice } : {}),
            ...(block ? { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: block } } : {}),
          });
        } finally {
          if (!deps.garuna) g.close();
        }
      }

      case "user-prompt-submit": {
        if (!input.prompt?.trim()) return "";
        // Claude Code keeps injected context in the conversation: don't repeat a note within a session.
        const req = { prompt: input.prompt, cwd, agent: AGENT, session: input.session_id, dedupe: true };
        const viaServer = deps.garuna ? null : await callServer<{ block: string }>(cfg, "/api/inject", req, SERVER_TIMEOUT_MS);
        if (viaServer) return promptOutput(viaServer.block);
        // Cold path: answer in-process (slower, loads the model) and warm the server for next time.
        if (!deps.garuna) await ensureServer(cfg, spawn);
        const g = deps.garuna?.() ?? Garuna.open({ config: cfg, llm: null });
        try {
          return promptOutput(await g.inject(req));
        } finally {
          if (!deps.garuna) g.close();
        }
      }

      case "pre-tool-use": {
        if (!cfg.actions.enabled || !input.tool_name) return "";
        const req = { tool: input.tool_name, input: input.tool_input, cwd, agent: AGENT, session: input.session_id };
        if (deps.garuna) return actionOutput(await deps.garuna().injectAction(req));
        const res = await callServer<{ block: string; hold: boolean; notice: string }>(cfg, "/api/action", req, ACTION_TIMEOUT_MS);
        return res ? actionOutput(res) : "";
      }

      // Learning during the session: a long session is otherwise read only at its end, in a
      // few windows, and what was said early is lost.
      case "stop":
      case "pre-compact": {
        const mid = cfg.learn.midSession;
        if (!cfg.learn.enabled || !mid.enabled || !input.transcript_path || !input.session_id || isDenied(cwd, cfg.privacy.denylist)) return "";
        const store = deps.garuna?.().store ?? new Store(cfg.storePath);
        const key = `mid-${AGENT}-${input.session_id}`;
        const now = Date.now();
        if (event === "stop") {
          // Counted from the last mid-session run, or from when the session was first seen.
          const since = store.getState<{ at: number }>(key)?.at ?? store.getState<TrackedSession>(`pending-${AGENT}-${input.session_id}`)?.seen ?? now;
          if (!store.getState(key) && !store.getState(`pending-${AGENT}-${input.session_id}`)) store.setState(key, { at: now });
          if (now - since < mid.everyMinutes * 60_000) return "";
        }
        store.setState(key, { at: now });
        spawn(learnArgv({ session: input.session_id, transcript: input.transcript_path, cwd }, event === "stop" ? 1500 : 0, true));
        return "";
      }

      case "session-end": {
        if (!input.transcript_path || !input.session_id) return "";
        // 1.5 s delay: the transcript is written asynchronously.
        spawn(learnArgv({ session: input.session_id, transcript: input.transcript_path, cwd }, 1500));
        return "";
      }
    }
  } catch (err) {
    logError(cfg, err);
    return "";
  }
}
