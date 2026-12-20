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
    let text = "";
    if (typeof msg.content === "string") text = msg.content;
    else if (Array.isArray(msg.content))
      text = msg.content
        .filter((p: any) => p?.type === "text" && typeof p.text === "string")
        .map((p: any) => p.text)
        .join("\n");
    text = cleanText(text);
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
