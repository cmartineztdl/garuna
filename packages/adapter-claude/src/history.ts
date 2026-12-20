import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface PastSession {
  session: string;
  transcript: string;
  /** Directory the session ran in, read from the transcript ("" when it doesn't say). */
  cwd: string;
  mtimeMs: number;
}

/** First `cwd` a transcript mentions; only its head is read (transcripts can be very large). */
function transcriptCwd(path: string): string {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(64 * 1024);
    const n = readSync(fd, buf, 0, buf.length, 0);
    for (const line of buf.subarray(0, n).toString("utf8").split("\n")) {
      try {
        const cwd = JSON.parse(line)?.cwd;
        if (typeof cwd === "string" && cwd) return cwd;
      } catch {}
    }
  } finally {
    closeSync(fd);
  }
  return "";
}

/**
 * Claude Code sessions kept on this machine, newest first: `<config>/projects/<slug>/<session>.jsonl`.
 * The layout is internal to Claude Code, so everything unexpected is skipped, never thrown on.
 */
export function listClaudeSessions(opts: { sinceMs?: number; root?: string } = {}): PastSession[] {
  const root = opts.root ?? join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "projects");
  const out: PastSession[] = [];
  let dirs: string[] = [];
  try {
    dirs = readdirSync(root);
  } catch {
    return [];
  }
  for (const d of dirs) {
    let files: string[] = [];
    try {
      files = readdirSync(join(root, d));
    } catch {
      continue;
    }
    for (const f of files) {
      if (!f.endsWith(".jsonl")) continue;
      const transcript = join(root, d, f);
      try {
        const st = statSync(transcript);
        if (!st.isFile() || (opts.sinceMs && st.mtimeMs < opts.sinceMs)) continue;
        out.push({ session: f.slice(0, -6), transcript, cwd: transcriptCwd(transcript), mtimeMs: st.mtimeMs });
      } catch {}
    }
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}
