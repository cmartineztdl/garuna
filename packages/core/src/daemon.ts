import { spawn } from "node:child_process";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "./config";

/** Shared secret between the local server and its clients (hooks, dashboard). */
export function tokenPath(cfg: Config): string {
  return join(cfg.storePath, ".token");
}

export function ensureToken(cfg: Config): string {
  const p = tokenPath(cfg);
  if (existsSync(p)) return readFileSync(p, "utf8").trim();
  const token = Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64url");
  writeFileSync(p, token, { mode: 0o600 });
  chmodSync(p, 0o600);
  return token;
}

export function readToken(cfg: Config): string | null {
  try {
    return readFileSync(tokenPath(cfg), "utf8").trim();
  } catch {
    return null;
  }
}

export function serverUrl(cfg: Config): string {
  return `http://127.0.0.1:${cfg.server.port}`;
}

/** Calls the warm server. Returns null when it is not running or too slow, so callers can fall back. */
export async function callServer<T>(cfg: Config, path: string, body: unknown, timeoutMs: number): Promise<T | null> {
  const token = readToken(cfg);
  if (!token) return null;
  try {
    const res = await fetch(serverUrl(cfg) + path, {
      method: "POST",
      headers: { "content-type": "application/json", "x-garuna-token": token },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

export async function serverAlive(cfg: Config, timeoutMs = 300): Promise<boolean> {
  try {
    const res = await fetch(`${serverUrl(cfg)}/api/health`, { signal: AbortSignal.timeout(timeoutMs) });
    return res.ok;
  } catch {
    return false;
  }
}

/** Fire-and-forget: runs `argv` detached from the calling process (hooks must return fast). */
export function spawnDetached(argv: string[], env: Record<string, string | undefined> = {}): void {
  const [cmd, ...args] = argv;
  const child = spawn(cmd!, args, { detached: true, stdio: "ignore", env: { ...process.env, ...env } });
  child.unref();
}

/** The command that re-invokes this same CLI (works for linked, installed and source runs). */
export function selfCommand(): string[] {
  const script = process.argv[1];
  // Compiled binaries have no separate script; source/linked runs (incl. symlinks without extension) do.
  const isScript = !!script && script !== process.execPath && existsSync(script) && !script.startsWith("/$bunfs");
  return isScript ? [process.execPath, script] : [process.execPath];
}
