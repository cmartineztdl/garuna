import { readFileSync } from "node:fs";

export interface Turn {
  role: "user" | "assistant";
  text: string;
}

/** Strips harness-injected blocks so only what the human typed (or the model said) remains. */
export function cleanText(text: string): string {
  return text
    .replace(/<(system-reminder|garuna-memory|command-[a-z-]+|local-command-[a-z-]+|pasted_content[^>]*)>[\s\S]*?<\/\1>/g, "")
    .replace(/<\/?pasted_content[^>]*>/g, "")
    .trim();
}

const oneLine = (s: string, max: number) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
};

/**
 * One line for an agent action worth knowing when reading a correction ("no, don't run that"):
 * shell commands and file edits. Reads, searches and other tools are left out as noise.
 */
export function toolSummary(name: string, input: unknown): string | null {
  const i = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const n = name.toLowerCase();
  if ((n === "bash" || n === "shell") && typeof i.command === "string") return `[ran: ${oneLine(i.command, 160)}]`;
  const file = [i.file_path, i.filePath, i.notebook_path, i.path].find((v): v is string => typeof v === "string");
  if (["edit", "multiedit", "notebookedit", "patch", "apply_patch"].includes(n) && file) return `[edited ${file}]`;
  if (n === "write" && file) return `[wrote ${file}]`;
  return null;
}

const REJECTED = "The user doesn't want to proceed with this tool use";

/** A tool result that records the user refusing a tool call, with their feedback when given. */
export function rejectionNote(content: unknown): string | null {
  const text = typeof content === "string" ? content : Array.isArray(content) ? content.map((p: any) => (typeof p?.text === "string" ? p.text : "")).join("\n") : "";
  if (!text.startsWith(REJECTED)) return null;
  const said = /the user said:\s*([\s\S]*)$/i.exec(text)?.[1]?.trim();
  return said ? `[user rejected the tool call: ${said}]` : "[user rejected the tool call]";
}

/** One line for an action that ended in an error: what failed is what a discovery is made of. */
export function failureNote(content: unknown): string | null {
  const text = typeof content === "string" ? content : Array.isArray(content) ? content.map((p: any) => (typeof p?.text === "string" ? p.text : "")).join("\n") : "";
  // The most telling line is usually the first one that names an error, else the last one.
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  // A bare exit status says nothing about what went wrong.
  if (!lines.length || (lines.length === 1 && /^exit code \d+$/i.test(lines[0]!))) return null;
  const line = lines.find((l) => /error|fail|denied|not found|cannot|refus|invalid|unauthori[sz]ed|forbidden|timed? ?out/i.test(l)) ?? lines.at(-1)!;
  return `[failed: ${oneLine(line, 200)}]`;
}

const INTERRUPTED = /^\[Request interrupted by user[^\]]*\]$/;

/**
 * Claude Code transcript JSONL → turns. The format is internal and changes between
 * versions, so this is defensive: unknown lines are skipped, never thrown on.
 */
export function parseClaudeTranscript(jsonl: string): Turn[] {
  const turns: Turn[] = [];
  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue;
    let o: any;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if ((o.type !== "user" && o.type !== "assistant") || o.isSidechain) continue;
    const msg = o.message;
    if (!msg || (msg.role !== "user" && msg.role !== "assistant")) continue;
    const parts: string[] = [];
    if (typeof msg.content === "string") parts.push(msg.content);
    else if (Array.isArray(msg.content))
      for (const p of msg.content) {
        if (p?.type === "text" && typeof p.text === "string") parts.push(INTERRUPTED.test(p.text.trim()) ? "[user interrupted]" : p.text);
        else if (p?.type === "tool_use" && msg.role === "assistant") {
          const line = toolSummary(String(p.name ?? ""), p.input);
          if (line) parts.push(line);
        } else if (p?.type === "tool_result" && p.is_error) {
          // A refusal is the user speaking; any other error is what the action ran into.
          const line = rejectionNote(p.content) ?? failureNote(p.content);
          if (line) parts.push(line);
        }
      }
    const text = cleanText(parts.join("\n"));
    if (!text) continue;
    const prev = turns.at(-1);
    if (prev && prev.role === msg.role) prev.text += `\n${text}`;
    else turns.push({ role: msg.role, text });
  }
  return turns;
}

export function readClaudeTranscript(path: string): Turn[] {
  return parseClaudeTranscript(readFileSync(path, "utf8"));
}

const render = (t: Turn, maxChars: number) =>
  t.role === "user"
    ? `USER: ${t.text.length > maxChars - 20 ? `${t.text.slice(0, maxChars - 20)} […]` : t.text}`
    : `ASSISTANT: ${t.text.length > 1500 ? `${t.text.slice(0, 1500)} […]` : t.text}`;

/**
 * Splits a long session into windows of at most `maxChars`, oldest first, so early
 * corrections are not lost. Consecutive windows share `overlap` turns of context.
 * Returns at most `maxWindows` (the most recent) and how many were dropped.
 */
export function renderWindows(turns: Turn[], maxChars: number, maxWindows = 4, overlap = 2): { windows: string[]; dropped: number } {
  const parts = turns.map((t) => render(t, maxChars));
  const windows: string[] = [];
  let start = 0;
  while (start < parts.length) {
    let end = start;
    let len = 0;
    while (end < parts.length && (end === start || len + parts[end]!.length + 2 <= maxChars)) len += parts[end++]!.length + 2;
    windows.push(parts.slice(start, end).join("\n\n"));
    if (end >= parts.length) break;
    start = Math.max(start + 1, end - overlap);
  }
  const dropped = Math.max(0, windows.length - maxWindows);
  return { windows: windows.slice(dropped), dropped };
}

/**
 * Renders turns for the extractor, keeping the most recent content when over budget.
 * Assistant turns are truncated harder: the user's words are what we learn from.
 */
export function renderTranscript(turns: Turn[], maxChars: number): string {
  const parts = turns.map((t) =>
    t.role === "user" ? `USER: ${t.text}` : `ASSISTANT: ${t.text.length > 1500 ? `${t.text.slice(0, 1500)} […]` : t.text}`,
  );
  const out: string[] = [];
  let len = 0;
  for (let i = parts.length - 1; i >= 0; i--) {
    if (len + parts[i]!.length > maxChars) break;
    out.unshift(parts[i]!);
    len += parts[i]!.length + 2;
  }
  return out.join("\n\n");
}
