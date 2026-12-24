import { tmpdir } from "node:os";
import { z } from "zod";
import type { ProviderConfig } from "./config";

export const EXTRACT_PROMPT_VERSION = "8";

export const EXTRACT_SYSTEM = `You maintain a long-term memory of a software developer's preferences and corrections, learned from their sessions with AI coding agents.

Read the session transcript and extract LESSONS: durable, reusable rules about HOW THE AGENT WORKS that it should follow in future sessions: how it communicates, which tools and commands it uses, what it must not touch or must ask before doing, how it tests, commits, reviews and ships. A constraint tied to this repository ("don't edit token.ts, the mobile app shares it") is a lesson: keep the exact file, command and service names, do not generalise it.

Lines in square brackets are events, not speech: "[ran: …]", "[edited …]" and "[wrote …]" are the agent's actions; "[failed: …]" is the error an action ended with; "[user rejected the tool call: …]" and "[user interrupted]" mean the user stopped what the agent was doing. A rejection or interruption is a strong sign of a correction: the lesson is what the user wanted instead (often in the text that follows), not the rejected action itself.

Extract ONLY when the USER:
- corrected the agent ("no, use X", "don't do Y", "that's wrong because…", or by rejecting or interrupting an action and saying what to do instead),
- stated a preference or convention ("I prefer…", "always…", "never…", "in this repo we…"),
- had to repeat the same instruction,
- explicitly approved a way of working as the one to keep ("perfect, always do it like this", "yes, that's how I want it from now on"). Plain thanks or "looks good" about one result is NOT approval of a rule.

Do NOT extract:
- one-off fixes, bug details, or task-specific instructions that won't recur,
- anything the assistant said or decided on its own (except DISCOVERIES, below),
- facts about the code that the agent can read from the repo,
- product or design decisions about WHAT the project builds: how a screen, page, component, API, data model or architecture should look or behave ("the sidebar stays fixed", "suggestions go in the Inbox, not in the Usage tab", "the export button goes in the toolbar"). Even when stated with "always" or "never", they are requirements of that product and belong in its own documentation, not in the agent's memory. Ask: is this about how the agent should work, or about what the software should be? Only the first is a lesson,
- secrets, credentials, personal data, or customer data.

Each lesson:
- "text": one imperative, self-contained rule, max 3 sentences, understandable with no other context. {LANGUAGE}
- "scope": "global" if it is a personal preference that applies everywhere; "lang:<language>" or "stack:<framework>" if it is about a language/framework in general; "project" if it only applies to this repository.
- "tags": 1-4 short lowercase topic tags. If the lesson is a topic-free behaviour preference that applies to EVERY request regardless of the task — reply language, tone, answer length/verbosity, preamble, how to report progress — you MUST include the tag "always" (e.g. "Answer in two sentences without preamble." → tags ["communication","always"]). Never use "always" for coding rules.
- "confidence": 0-1, how sure you are this is a durable rule the user wants remembered (explicit corrections ≥ 0.85; inferred preferences ≤ 0.7).
- "expires_in_days": only when the user described a temporary circumstance that will stop being true ("CI is out of minutes this month", "the staging server is down until Friday"): the number of days it will probably hold (1-90). Omit it for everything else.
{DISCOVERIES}

Most sessions contain NO lessons. Returning {"lessons": []} is the correct, common answer.

Respond with JSON only, no prose: {"lessons":[{"text":"…","scope":"…","tags":["…"],"confidence":0.0}]} ("kind" and "expires_in_days" only when they apply).`;

const DISCOVERIES_ON = `
DISCOVERIES are a second, rarer kind of lesson: something the AGENT found out the hard way in this session that the next session would otherwise have to find out again. All of these must hold:
- an action failed or a first approach turned out wrong ("[failed: …]", an error, a wasted detour), AND the session shows what worked instead;
- the cause is a lasting property of this project, its tooling or an external service (not a typo, a flaky network, or a bug that is now fixed);
- it cannot be read from the repository's files.
Write it as an imperative rule that states the working approach and, briefly, why ("Publish to npm from an interactive terminal: two-factor approval can't complete in a non-interactive shell."). Add "kind": "discovery", scope "project" (or "stack:<x>" / "lang:<x>" when it is about the tool in general, never "global"), confidence ≤ 0.7. At most 2 per session. When unsure, leave it out.`;
const DISCOVERIES_OFF = `Never extract something the agent found out on its own.`;

/** "auto" (or nothing) keeps the user's language; anything else is the one language every rule is written in. */
export const fixedLanguage = (language?: string): string | null => (!language || language.trim().toLowerCase() === "auto" ? null : language.trim());
const KEEP_VERBATIM = "Keep commands, code, file names, product names and quoted text exactly as they are.";
const languageLine = (language?: string) => {
  const l = fixedLanguage(language);
  return l ? `Write it in ${l}, whatever language the session is in. ${KEEP_VERBATIM}` : "Write it in the language the user used.";
};

export const extractSystem = (opts: { discoveries?: boolean; language?: string } = {}) =>
  EXTRACT_SYSTEM.replace("{DISCOVERIES}", opts.discoveries === false ? DISCOVERIES_OFF : DISCOVERIES_ON).replace("{LANGUAGE}", languageLine(opts.language));

export const TRANSLATE_SYSTEM = `You maintain a developer's long-term memory of rules for AI coding agents. Every rule must be written in {LANGUAGE}.

For each numbered RULE: if it is already in {LANGUAGE}, answer null. Otherwise translate it into {LANGUAGE} without adding, dropping or softening anything. ${KEEP_VERBATIM}

Respond with JSON only: {"texts":["…"|null, …]} with exactly one entry per RULE, in order.`;

/** For each rule: its text in `language`, or null when it is already in it (or the model gave nothing usable). */
export async function translateRules(llm: LLM, rules: string[], language: string): Promise<(string | null)[]> {
  if (rules.length === 0) return [];
  const out = parseJsonObject(await llm.complete(TRANSLATE_SYSTEM.replaceAll("{LANGUAGE}", language), rules.map((r, i) => `RULE ${i + 1}: ${r}`).join("\n"), "translate")) as { texts?: unknown[] };
  const texts = Array.isArray(out.texts) ? out.texts : [];
  return rules.map((r, i) => {
    const t = texts[i];
    return typeof t === "string" && t.trim().length >= 3 && t.trim() !== r.trim() ? t.trim().slice(0, 600) : null;
  });
}

export const JUDGE_SYSTEM = `You compare a NEW rule with numbered OLD rules from a developer's memory. For each OLD rule, in order, decide:
- "duplicate": NEW says the same thing as OLD (wording may differ).
- "contradicts": following NEW means not following OLD (NEW replaces OLD).
- "refines": NEW is about the same situation as OLD and adds to it without contradicting it: a detail, an exception, a stricter condition, the reason. One rule could say both, and the developer would expect to find them together.
- "unrelated": otherwise, including rules about different situations that only share a topic or a tool.
Answer with JSON only: {"relations":["duplicate"|"contradicts"|"refines"|"unrelated", ...]} with exactly one entry per OLD rule.`;

export const AMEND_SYSTEM = `You maintain a developer's long-term memory of rules for AI coding agents. A later session taught something that belongs with a rule already in memory.

Write ONE rule that says everything OLD says plus what NEW adds. Keep OLD's wording where NEW changes nothing, drop nothing either of them requires, and state an exception or condition explicitly. Imperative, self-contained, at most 3 sentences, {LANGUAGE}. If NEW adds nothing to OLD, or they can't both be followed, answer {"text": ""}.

Respond with JSON only: {"text":"…"}`;

/** OLD with what NEW adds, as one rule; "" when there is nothing to add or the two can't be one rule. */
export async function amendRule(llm: LLM, old: string, add: string, language?: string): Promise<string> {
  const lang = fixedLanguage(language);
  const out = parseJsonObject(await llm.complete(AMEND_SYSTEM.replace("{LANGUAGE}", lang ? `in ${lang}` : "in the language of OLD"), `OLD: ${old}\nNEW: ${add}`, "amend")) as { text?: unknown };
  const text = typeof out.text === "string" ? out.text.trim().slice(0, 600) : "";
  return text === old.trim() ? "" : text;
}

export const EXAMPLES_SYSTEM = `You help a memory system decide when to show a coding agent one of a developer's rules.

For each numbered RULE, write 4 short prompts (4 to 15 words) that the developer might type to a coding agent in a situation where that rule matters. Each prompt must describe a task or question, as a developer would actually phrase it; never restate or mention the rule. Vary the situations: different tasks, files and phrasings. {LANGS}

Respond with JSON only: {"examples":[["…","…","…","…"], …]} with exactly one array per RULE, in order.`;

/** Example prompts for each rule (one call per batch). `languages` empty → the rule's own language. */
export async function generateExamples(llm: LLM, rules: string[], languages: string[] = []): Promise<string[][]> {
  if (rules.length === 0) return [];
  const langs = languages.length
    ? `Write the prompts in these languages, spread evenly: ${languages.join(", ")}.`
    : "Write the prompts in the language the rule is written in.";
  const out = parseJsonObject(await llm.complete(EXAMPLES_SYSTEM.replace("{LANGS}", langs), rules.map((r, i) => `RULE ${i + 1}: ${r}`).join("\n"), "examples")) as { examples?: unknown[] };
  const ex = Array.isArray(out.examples) ? out.examples : [];
  return rules.map((_, i) => (Array.isArray(ex[i]) ? (ex[i] as unknown[]).filter((x): x is string => typeof x === "string" && x.trim().length > 0).slice(0, 6) : []));
}

export const LessonSchema = z.object({
  text: z.string().min(3).max(600),
  scope: z.string(),
  tags: z.array(z.string()).max(6).default([]),
  confidence: z.number().min(0).max(1),
  kind: z.enum(["rule", "discovery"]).optional().catch(undefined),
  expires_in_days: z.number().int().min(1).max(90).optional().catch(undefined),
});
export type Lesson = z.infer<typeof LessonSchema>;

/** What one model call used. `cost` in USD, only when the provider reports it (the claude CLI does). */
export interface LLMUsage {
  /** The model that answered, as the provider names it. */
  model: string;
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  cost?: number;
  /** What the call was for: extract, judge, examples, amend, translate, or a tidy task. */
  purpose?: string;
}

export interface LLM {
  readonly name: string;
  complete(system: string, user: string, purpose?: string): Promise<string>;
  /** Called after each answer with what it used; the engine logs it (numbers only, never text). */
  onUsage?: (u: LLMUsage) => void;
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** Extracts the first JSON object from model output (tolerates code fences / stray prose). */
export function parseJsonObject(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text)?.[1];
  const src = fenced ?? text;
  const start = src.indexOf("{");
  const end = src.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("no JSON object in model output");
  return JSON.parse(src.slice(start, end + 1));
}

export function parseLessons(text: string): Lesson[] {
  const raw = parseJsonObject(text) as { lessons?: unknown[] };
  if (!Array.isArray(raw?.lessons)) throw new Error("model output has no lessons array");
  return raw.lessons.flatMap((l) => {
    const r = LessonSchema.safeParse(l);
    return r.success ? [r.data] : [];
  });
}

/** A lesson the user turned down, and why, shown to the extractor so it stops proposing that kind. */
export interface TurnedDown {
  text: string;
  why: string;
}

/** The block the extractor reads before the transcript; "" when there is nothing to show. */
export function turnedDownBlock(items: TurnedDown[] = []): string {
  if (!items.length) return "";
  const lines = items.map((t) => `- "${t.text.replace(/\s+/g, " ").trim().slice(0, 240)}" (turned down: ${t.why})`);
  return `<turned-down>\nThe developer reviewed these lessons, proposed from earlier sessions, and turned them down. Do not extract lessons of the same kind from this session.\n${lines.join("\n")}\n</turned-down>\n\n`;
}

export async function extractLessons(llm: LLM, transcript: string, ctx: { project: string; langs: string[]; stacks: string[] }, opts: { discoveries?: boolean; language?: string; turnedDown?: TurnedDown[] } = {}): Promise<Lesson[]> {
  const user = `Project: ${ctx.project}\nLanguages: ${ctx.langs.join(", ") || "unknown"}\nStacks: ${ctx.stacks.join(", ") || "none"}\n\n${turnedDownBlock(opts.turnedDown)}<transcript>\n${transcript}\n</transcript>`;
  const lessons = parseLessons(await llm.complete(extractSystem(opts), user, "extract"));
  // Off means off, whatever the model returned; and a discovery is never a global rule.
  return lessons.flatMap((l) => (l.kind !== "discovery" ? [l] : opts.discoveries === false ? [] : [{ ...l, scope: l.scope.trim().toLowerCase() === "global" ? "project" : l.scope, confidence: Math.min(l.confidence, 0.7) }]));
}

export type Relation = "duplicate" | "contradicts" | "refines" | "unrelated";

/** One call for all neighbours: relation of NEW to each OLD rule, in order. */
export async function judge(llm: LLM, newText: string, oldTexts: string[]): Promise<Relation[]> {
  if (oldTexts.length === 0) return [];
  const user = `${oldTexts.map((t, i) => `OLD ${i + 1}: ${t}`).join("\n")}\nNEW: ${newText}`;
  const out = parseJsonObject(await llm.complete(JUDGE_SYSTEM, user, "judge")) as { relations?: unknown[] };
  const rel = Array.isArray(out.relations) ? out.relations : [];
  return oldTexts.map((_, i) => (rel[i] === "duplicate" || rel[i] === "contradicts" || rel[i] === "refines" ? rel[i] : "unrelated"));
}

const TIMEOUT_MS = 120_000;

async function postJson(url: string, body: unknown, headers: Record<string, string> = {}): Promise<any> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`${url} → HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`missing env ${name}`);
  return v;
}

export function createLLM(cfg: ProviderConfig): LLM | null {
  switch (cfg.provider) {
    case "none":
      return null;
    case "claude-cli":
      return {
        name: `claude-cli:${cfg.model}`,
        async complete(system, user, purpose) {
          const proc = Bun.spawn(
            [
              cfg.bin, "-p", "--model", cfg.model, "--output-format", "json",
              "--no-session-persistence", "--system-prompt", system, "--tools", "",
              "--disable-slash-commands", "--strict-mcp-config",
            ],
            // Neutral cwd so no project hooks/MCP load; GARUNA_SKIP stops our own hooks re-firing.
            { cwd: tmpdir(), stdin: new TextEncoder().encode(user), stdout: "pipe", stderr: "pipe", env: { ...process.env, GARUNA_SKIP: "1" } },
          );
          const timer = setTimeout(() => proc.kill(), TIMEOUT_MS);
          const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
          clearTimeout(timer);
          if (code !== 0) throw new Error(`claude -p exited ${code}: ${err.slice(0, 300)}`);
          const res = JSON.parse(out) as { is_error?: boolean; result?: string; modelUsage?: Record<string, Record<string, unknown>> };
          if (res.is_error || typeof res.result !== "string") throw new Error(`claude -p error: ${out.slice(0, 300)}`);
          // One entry per model that took part, with the CLI's own cost figure (list prices).
          for (const [model, u] of Object.entries(res.modelUsage ?? {}))
            this.onUsage?.({ model, input: num(u.inputTokens), output: num(u.outputTokens), cacheRead: num(u.cacheReadInputTokens), cacheWrite: num(u.cacheCreationInputTokens), ...(typeof u.costUSD === "number" ? { cost: u.costUSD } : {}), purpose });
          return res.result;
        },
      };
    case "anthropic":
      return {
        name: `anthropic:${cfg.model}`,
        async complete(system, user, purpose) {
          const { default: Anthropic } = await import("@anthropic-ai/sdk");
          // Explicit key env if set; otherwise the SDK resolves ANTHROPIC_API_KEY / AUTH_TOKEN / `ant auth login`.
          const apiKey = process.env[cfg.apiKeyEnv];
          const client = new Anthropic({ ...(apiKey ? { apiKey } : {}), ...(cfg.baseUrl ? { baseURL: cfg.baseUrl } : {}), timeout: TIMEOUT_MS });
          const res = await client.messages.create({
            model: cfg.model,
            max_tokens: 16000,
            output_config: { effort: "low" }, // short structured extraction
            system,
            messages: [{ role: "user", content: user }],
          });
          this.onUsage?.({ model: res.model ?? cfg.model, input: num(res.usage?.input_tokens), output: num(res.usage?.output_tokens), cacheRead: num(res.usage?.cache_read_input_tokens), cacheWrite: num(res.usage?.cache_creation_input_tokens), purpose });
          if (res.stop_reason === "refusal") throw new Error("anthropic: request refused");
          return res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
        },
      };
    case "ollama":
      return {
        name: `ollama:${cfg.model}`,
        async complete(system, user, purpose) {
          const r = await postJson(`${cfg.baseUrl}/api/chat`, {
            model: cfg.model,
            stream: false,
            format: "json",
            messages: [{ role: "system", content: system }, { role: "user", content: user }],
          });
          this.onUsage?.({ model: cfg.model, input: num(r.prompt_eval_count), output: num(r.eval_count), purpose });
          return r.message?.content ?? "";
        },
      };
    case "openai-compatible":
      return {
        name: `openai:${cfg.model}`,
        async complete(system, user, purpose) {
          const r = await postJson(
            `${cfg.baseUrl.replace(/\/$/, "")}/chat/completions`,
            { model: cfg.model, messages: [{ role: "system", content: system }, { role: "user", content: user }] },
            { authorization: `Bearer ${requireEnv(cfg.apiKeyEnv)}` },
          );
          this.onUsage?.({ model: r.model ?? cfg.model, input: num(r.usage?.prompt_tokens), output: num(r.usage?.completion_tokens), purpose });
          return r.choices?.[0]?.message?.content ?? "";
        },
      };
  }
}
