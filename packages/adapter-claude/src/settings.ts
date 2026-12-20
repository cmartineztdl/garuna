import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** Marker that identifies hooks garuna owns inside a user's settings.json. */
const MARKER = "garuna hook claude";

const EVENTS: [event: string, sub: string, timeout: number][] = [
  ["SessionStart", "session-start", 5],
  ["UserPromptSubmit", "user-prompt-submit", 15],
  ["SessionEnd", "session-end", 2],
];

type Settings = { hooks?: Record<string, { matcher?: string; hooks: { type: string; command: string; timeout?: number }[] }[]> } & Record<string, unknown>;

export function claudeSettingsPath(): string {
  return join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "settings.json");
}

const isOurs = (h: { command?: string }) => typeof h.command === "string" && h.command.includes(MARKER);

/** Pure: returns settings with garuna's hooks removed. User entries are untouched. */
export function withoutGaruna(s: Settings): Settings {
  const out: Settings = structuredClone(s);
  for (const [event, groups] of Object.entries(out.hooks ?? {})) {
    const kept = groups.map((g) => ({ ...g, hooks: g.hooks.filter((h) => !isOurs(h)) })).filter((g) => g.hooks.length > 0);
    if (kept.length) out.hooks![event] = kept;
    else delete out.hooks![event];
  }
  if (out.hooks && Object.keys(out.hooks).length === 0) delete out.hooks;
  return out;
}

/** Pure + idempotent: removes any previous garuna hooks, then appends the current ones. */
export function withGaruna(s: Settings, garunaCmd = "garuna"): Settings {
  const out = withoutGaruna(s);
  out.hooks ??= {};
  for (const [event, sub, timeout] of EVENTS) {
    (out.hooks[event] ??= []).push({
      hooks: [{ type: "command", command: `command -v ${garunaCmd} >/dev/null 2>&1 && ${garunaCmd} ${MARKER.split(" ").slice(1).join(" ")} ${sub} || true`, timeout }],
    });
  }
  return out;
}

/** Atomic write with a one-time backup of the previous file. */
export function updateSettingsFile(path: string, change: (s: Settings) => Settings): { backup: string | null } {
  let current: Settings = {};
  let backup: string | null = null;
  if (existsSync(path)) {
    current = JSON.parse(readFileSync(path, "utf8"));
    backup = `${path}.garuna-backup`;
    copyFileSync(path, backup);
  }
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(change(current), null, 2) + "\n");
  renameSync(tmp, path);
  return { backup };
}
