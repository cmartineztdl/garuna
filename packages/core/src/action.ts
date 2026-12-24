/**
 * Turns a tool call the agent is about to make into text that memory can be matched against.
 * Returns "" for tools not worth checking (reads, searches, edits): only shell commands and
 * MCP tools are, because that is where a remembered rule changes what should happen
 * ("use bun test", "keep Slack messages short").
 */
export function actionText(tool: string, input: unknown, maxChars = 600): string {
  const i = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const n = tool.toLowerCase();
  let text = "";
  if (n === "bash" || n === "shell") {
    if (typeof i.command !== "string" || !i.command.trim()) return "";
    // The agent's own one-line description reads like a prompt, which is what notes and their
    // example prompts are matched against; the raw command matched worse and added noise
    // (eval/RESULTS.md, suite "actions"). The command is the fallback when there is none.
    const description = typeof i.description === "string" ? i.description.trim() : "";
    text = description || i.command;
  } else if (n.startsWith("mcp__")) {
    // mcp__<server>__<tool> → "slack: send message", then the text the call carries.
    const [, server = "", name = ""] = tool.split("__");
    const strings: string[] = [];
    const walk = (v: unknown, depth: number) => {
      if (strings.length >= 12 || depth > 3) return;
      if (typeof v === "string") {
        // Ids, URLs and tokens say nothing about the topic.
        if (v.length >= 3 && /\s/.test(v.trim())) strings.push(v.trim());
      } else if (Array.isArray(v)) for (const x of v) walk(x, depth + 1);
      else if (v && typeof v === "object") for (const x of Object.values(v)) walk(x, depth + 1);
    };
    walk(i, 0);
    text = `${server.replace(/[_-]+/g, " ")}: ${name.replace(/[_-]+/g, " ")}\n${strings.join("\n")}`;
  }
  return text.replace(/[ \t]+/g, " ").trim().slice(0, maxChars);
}

/** Where a note's triggers are also looked for at action time: the tool's name and the raw command, which the matched text may leave out. */
export function actionTriggerText(tool: string, input: unknown, maxChars = 2000): string {
  const i = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  return `${tool}\n${typeof i.command === "string" ? i.command : ""}`.slice(0, maxChars);
}

/**
 * Thresholds for action text, stricter than for prompts: most tool calls are routine, and a
 * shared word ("version", "files") says less in a command than in a request. Tuned on the
 * "actions" suite of eval/retrieval.ts: silent on all 18 routine calls.
 */
export const DEFAULT_ACTION_RETRIEVAL = { calMin: 5, lexWeight: 0.5 };

/** Whether a tool call should wait for the rules (see `actions.hold`). Bad patterns never match. */
export function holdsTool(tool: string, patterns: string[]): boolean {
  return patterns.some((p) => {
    try {
      return new RegExp(p, "i").test(tool);
    } catch {
      return false;
    }
  });
}

export const HOLD_NOTICE = "Zure Garuna: rules the user saved apply to this action. Follow them, then call the tool again if it is still the right step (this notice is shown once per rule).";
