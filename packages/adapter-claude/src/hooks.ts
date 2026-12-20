import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { callServer, type Config, Garuna, loadConfig, selfCommand, serverAlive, spawnDetached } from "@garuna/core";

/** Subset of Claude Code's hook stdin we rely on. Extra fields are ignored. */
export interface HookInput {
  session_id?: string;
  transcript_path?: string;
  cwd?: string;
  hook_event_name?: string;
  prompt?: string;
  source?: string;
  reason?: string;
}

export const AGENT = "claude-code";
const SERVER_TIMEOUT_MS = 800;

export type HookEvent = "session-start" | "user-prompt-submit" | "session-end";

function logError(cfg: Config | null, err: unknown): void {
  try {
    const dir = join(cfg?.storePath ?? "/tmp", "logs");
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, "garuna.log"), `${new Date().toISOString()} claude-hook ${(err as Error)?.stack ?? err}\n`);
  } catch {}
}

async function ensureServer(cfg: Config): Promise<void> {
  if (!(await serverAlive(cfg, 200))) spawnDetached([...selfCommand(), "serve", "--quiet"]);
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
export async function handleHook(event: HookEvent, input: HookInput, deps: { config?: Config; garuna?: () => Garuna } = {}): Promise<string> {
  if (process.env.GARUNA_SKIP === "1") return "";
  let cfg: Config | null = null;
  try {
    cfg = deps.config ?? loadConfig();
    const cwd = input.cwd ?? process.cwd();
    switch (event) {
      case "session-start": {
        await ensureServer(cfg);
        const g = deps.garuna?.() ?? Garuna.open({ config: cfg, llm: null });
        try {
          const block = g.alwaysBlock(cwd);
          return block ? JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: block } }) : "";
        } finally {
          if (!deps.garuna) g.close();
        }
      }

      case "user-prompt-submit": {
        if (!input.prompt?.trim()) return "";
        const req = { prompt: input.prompt, cwd, agent: AGENT, session: input.session_id };
        const viaServer = deps.garuna ? null : await callServer<{ block: string }>(cfg, "/api/inject", req, SERVER_TIMEOUT_MS);
        if (viaServer) return promptOutput(viaServer.block);
        // Cold path: answer in-process (slower, loads the model) and warm the server for next time.
        if (!deps.garuna) await ensureServer(cfg);
        const g = deps.garuna?.() ?? Garuna.open({ config: cfg, llm: null });
        try {
          return promptOutput(await g.inject(req));
        } finally {
          if (!deps.garuna) g.close();
        }
      }

      case "session-end": {
        if (!input.transcript_path || !input.session_id) return "";
        spawnDetached([
          ...selfCommand(), "learn",
          "--agent", AGENT,
          "--transcript", input.transcript_path,
          "--session", input.session_id,
          "--cwd", cwd,
          "--delay", "1500", // transcript is written asynchronously
        ]);
        return "";
      }
    }
  } catch (err) {
    logError(cfg, err);
    return "";
  }
}
