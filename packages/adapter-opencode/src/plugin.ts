import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { callServer, finishSession, Garuna, isDenied, serverAlive, spawnDetached, staleSessions, toolSummary, trackSession, type Turn } from "@zure-garuna/core";
import { Plugin } from "@opencode/plugin";

export const AGENT = "opencode";
const LEARN_DEBOUNCE_MS = 2 * 60_000;
/** Recorded sessions idle this long that were never learned from are picked up at the next start. */
const SWEEP_IDLE_MS = 30 * 60_000;
/** Same budget as the Claude hooks: past this, answer in-process. */
const SERVER_TIMEOUT_MS = 800;

/** Minimal shape of OpenCode V2 session messages we read (see @opencode/schema session-message). */
type AnyPart = { type?: string; text?: string; name?: string; state?: { status?: string; input?: unknown; error?: { type?: string; message?: string } } };
type AnyMessage = { type?: string; text?: string; content?: AnyPart[] };

/**
 * A tool call the user refused. OpenCode's exact error shape for a denied permission is not
 * documented, so this matches defensively on the error's type or message.
 */
const isRejection = (p: AnyPart) => p.state?.status === "error" && /reject|denied|permission/i.test(`${p.state.error?.type ?? ""} ${p.state.error?.message ?? ""}`);

/** OpenCode messages → turns: user text, assistant text, one-line actions and rejections. */
export function toTurns(messages: readonly AnyMessage[]): Turn[] {
  const turns: Turn[] = [];
  for (const m of messages) {
    let role: Turn["role"] | null = null;
    let text = "";
    if (m.type === "user" && typeof m.text === "string") {
      role = "user";
      text = m.text;
    } else if (m.type === "assistant" && Array.isArray(m.content)) {
      role = "assistant";
      const lines: string[] = [];
      for (const p of m.content) {
        if (p?.type === "text" && typeof p.text === "string") lines.push(p.text);
        else if (p?.type === "tool" && typeof p.name === "string") {
          const line = toolSummary(p.name, p.state?.input);
          if (line) lines.push(line);
          if (isRejection(p)) lines.push("[user rejected the tool call]");
        }
      }
      text = lines.join("\n");
    }
    text = text.replace(/<garuna-memory>[\s\S]*?<\/garuna-memory>/g, "").trim();
    if (!role || !text) continue;
    const prev = turns.at(-1);
    if (prev?.role === role) prev.text += `\n${text}`;
    else turns.push({ role, text });
  }
  return turns;
}

/** Per-session cache of the memory block computed at prompt time, pushed on every model step. */
export class InjectionCache {
  private blocks = new Map<string, string>();
  set(session: string, block: string) {
    if (this.blocks.size > 500) this.blocks.delete(this.blocks.keys().next().value!);
    this.blocks.set(session, block);
  }
  get(session: string) {
    return this.blocks.get(session) ?? "";
  }
}

type InjectRequest = { prompt: string; cwd: string; agent: string; session: string };

/**
 * The memory block for a prompt. Asks the warm `garuna serve` first: one loaded model shared by
 * every agent process, so short-lived `opencode run`s don't load it cold. Falls back to this
 * process's engine (which loads the model on first use) when the server is down or slow.
 * No per-session dedupe: OpenCode's context hook doesn't persist the block, so every request needs it.
 */
export async function injectBlock(g: Garuna, req: InjectRequest, call: typeof callServer = callServer): Promise<string> {
  const viaServer = await call<{ block: string }>(g.config, "/api/inject", req, SERVER_TIMEOUT_MS);
  if (viaServer && typeof viaServer.block === "string") return viaServer.block;
  return g.inject(req);
}

function logError(g: Garuna | null, err: unknown) {
  try {
    const dir = join(g?.config.storePath ?? "/tmp", "logs");
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, "garuna.log"), `${new Date().toISOString()} opencode ${(err as Error)?.stack ?? err}\n`);
  } catch {}
}

export default Plugin.define({
  id: "zure-garuna",
  async setup(ctx) {
    if (process.env.GARUNA_SKIP === "1") return;
    let g: Garuna | null = null;
    try {
      g = Garuna.open();
    } catch (err) {
      logError(null, err);
      return;
    }
    const garuna = g;
    const cwd = ctx.location.directory;
    const cache = new InjectionCache();
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    const registrations: { dispose: () => Promise<void> }[] = [];

    // Start the shared server if garuna is installed and it isn't running (never blocks setup).
    const bin = Bun.which("garuna");
    if (bin)
      void serverAlive(garuna.config, 200).then((up) => {
        if (!up) spawnDetached([bin, "serve", "--quiet"]);
      }, () => {});

    // 1. Retrieve once per prompt. Never edit event.prompt: edits persist into history.
    registrations.push(
      await ctx.session.hook("prompt", async (event) => {
        try {
          const text = event.prompt.text;
          if (!isDenied(cwd, garuna.config.privacy.denylist)) trackSession(garuna.store, { agent: AGENT, session: event.sessionID, cwd });
          cache.set(event.sessionID, text.trim() ? await injectBlock(garuna, { prompt: text, cwd, agent: AGENT, session: event.sessionID }) : "");
        } catch (err) {
          logError(garuna, err);
        }
      }),
    );

    // 2. Push the cached block into the system parts of every model request (not persisted).
    registrations.push(
      await ctx.session.hook("context", (event) => {
        try {
          const always = garuna.alwaysBlock(cwd, { agent: AGENT, session: event.sessionID });
          if (always) event.system.push({ type: "text", text: always });
        } catch (err) {
          logError(garuna, err);
        }
        const block = cache.get(event.sessionID);
        if (block) event.system.push({ type: "text", text: block });
      }),
    );

    // 3. Learn when a session has been idle for a while (debounced per session), and on shutdown.
    // Extraction is slow and OpenCode may exit right after `run`, so snapshot the turns and hand
    // them to a detached `garuna learn` (same as the Claude adapter). In-process only as a fallback.
    const learn = async (sessionID: string): Promise<boolean> => {
      try {
        const messages: readonly AnyMessage[] = await ctx.session.context({ sessionID: sessionID as never });
        const turns = toTurns(messages);
        if (!turns.some((t) => t.role === "user")) {
          finishSession(garuna.store, AGENT, sessionID);
          return true;
        }
        if (bin) {
          const file = join(garuna.config.storePath, "state", `turns-${AGENT}-${sessionID.replace(/[^\w-]/g, "_")}.json`);
          mkdirSync(dirname(file), { recursive: true });
          writeFileSync(file, JSON.stringify(turns), { mode: 0o600 });
          spawnDetached([bin, "learn", "--agent", AGENT, "--session", sessionID, "--cwd", cwd, "--turns-file", file]);
        } else {
          await garuna.learnSession({ turns, cwd, agent: AGENT, session: sessionID });
          finishSession(garuna.store, AGENT, sessionID);
        }
        return true;
      } catch (err) {
        logError(garuna, err);
        return false;
      }
    };
    registrations.push(
      await ctx.session.hook("experimental.idle", (event) => {
        clearTimeout(timers.get(event.sessionID));
        timers.set(
          event.sessionID,
          setTimeout(() => {
            timers.delete(event.sessionID);
            void learn(event.sessionID);
          }, LEARN_DEBOUNCE_MS),
        );
      }),
    );

    // Sessions that never reached idle or shutdown (killed process) are learned from now,
    // if OpenCode can still load them. Ones that fail are dropped rather than retried forever.
    for (const s of staleSessions(garuna.store, AGENT, { idleMs: SWEEP_IDLE_MS }))
      void (async () => {
        if (!(await learn(s.session))) finishSession(garuna.store, AGENT, s.session);
      })();

    return async () => {
      // Flush pending learning on shutdown, then release resources.
      const pending = [...timers.keys()];
      for (const t of timers.values()) clearTimeout(t);
      await Promise.allSettled(pending.map(learn));
      await Promise.allSettled(registrations.map((r) => r.dispose()));
      garuna.close();
    };
  },
});
