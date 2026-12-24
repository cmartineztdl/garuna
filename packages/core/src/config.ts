import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { DEFAULT_ACTION_RETRIEVAL } from "./action";
import { DEFAULT_EMBEDDING_MODEL } from "./embed";
import { DEFAULT_RETRIEVAL } from "./retrieve";

const expandHome = (p: string) => (p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : p);

export const ProviderSchema = z.discriminatedUnion("provider", [
  z.object({ provider: z.literal("claude-cli"), model: z.string().default("haiku"), bin: z.string().default("claude") }),
  z.object({
    provider: z.literal("anthropic"),
    model: z.string().default("claude-haiku-5-5"),
    apiKeyEnv: z.string().default("ANTHROPIC_API_KEY"),
    baseUrl: z.string().optional(),
  }),
  z.object({
    provider: z.literal("ollama"),
    model: z.string().default("qwen2.5:7b"),
    baseUrl: z.string().default("http://127.0.0.1:11434"),
  }),
  z.object({
    provider: z.literal("openai-compatible"),
    model: z.string(),
    baseUrl: z.string(),
    apiKeyEnv: z.string().default("OPENAI_API_KEY"),
  }),
  z.object({ provider: z.literal("none") }),
]);
export type ProviderConfig = z.infer<typeof ProviderSchema>;

export const ConfigSchema = z.object({
  storePath: z.string().default("~/.local/share/garuna"),
  embedding: z.object({ model: z.string().default(DEFAULT_EMBEDDING_MODEL) }).prefault({}),
  retrieval: z
    .object({
      scoring: z.enum(["pool", "calibrated"]).default(DEFAULT_RETRIEVAL.scoring),
      calMin: z.number().default(DEFAULT_RETRIEVAL.calMin),
      relMargin: z.number().default(DEFAULT_RETRIEVAL.relMargin),
      topK: z.number().int().positive().default(DEFAULT_RETRIEVAL.topK),
      minScore: z.number().default(DEFAULT_RETRIEVAL.minScore),
      zMin: z.number().default(DEFAULT_RETRIEVAL.zMin),
      lexWeight: z.number().default(DEFAULT_RETRIEVAL.lexWeight),
      lexShort: z.number().min(0).default(DEFAULT_RETRIEVAL.lexShort),
      smallPool: z.number().int().default(DEFAULT_RETRIEVAL.smallPool),
      smallPoolMinScore: z.number().default(DEFAULT_RETRIEVAL.smallPoolMinScore),
      maxInjectChars: z.number().int().positive().default(DEFAULT_RETRIEVAL.maxInjectChars),
      projectBoost: z.number().default(DEFAULT_RETRIEVAL.projectBoost),
      maxPromptChars: z.number().int().positive().default(DEFAULT_RETRIEVAL.maxPromptChars),
      followupMaxWords: z.number().int().min(0).default(DEFAULT_RETRIEVAL.followupMaxWords),
      framing: z.boolean().default(DEFAULT_RETRIEVAL.framing),
    })
    .prefault({}),
  learn: z
    .object({
      enabled: z.boolean().default(true),
      autoWriteThreshold: z.number().min(0).max(1).default(0.8),
      /**
       * Global and "always" lessons reach every project and both agents, so they wait in the
       * inbox for approval whatever their confidence. Project/lang/stack lessons auto-write.
       */
      reviewBroad: z.boolean().default(true),
      /** An inbox lesson learned again in this many sessions is promoted to active (broad ones still need review). */
      promoteAfterSessions: z.number().int().min(2).default(2),
      /** Near-identical text: skipped without asking the judge. Contradictions reach 0.94, so keep this high. */
      dedupeThreshold: z.number().default(0.98),
      /** Neighbours at or above this cosine go to the judge (contradictions measured from 0.86). */
      conflictThreshold: z.number().default(0.84),
      judgeTopK: z.number().int().positive().default(3),
      /**
       * Lessons the user turned down with a reason, shown to the extractor before each session
       * (most recent first) so it stops proposing that kind. 0: off.
       */
      feedbackExamples: z.number().int().min(0).default(8),
      /** Example prompts per note (matched at retrieval). Languages empty → the rule's own language (measured better). */
      examples: z.object({ enabled: z.boolean().default(true), languages: z.array(z.string()).default([]), backfillPerRun: z.number().int().min(0).default(20) }).prefault({}),
      /** Long sessions are split into windows of maxTranscriptChars; at most this many (most recent) are read. */
      maxWindows: z.number().int().positive().default(4),
      minUserMessages: z.number().int().default(2),
      /**
       * Learn while a session is still running (not only when it ends), so long sessions lose
       * nothing: at most every `everyMinutes`, and before the agent compacts its context.
       */
      midSession: z.object({ enabled: z.boolean().default(true), everyMinutes: z.number().positive().default(20) }).prefault({}),
      /**
       * The language rules are written in, whatever language the session was in, so memory
       * stays in one language. "auto" writes each rule in the language the user used.
       */
      language: z.string().min(2).default("English"),
      /** Also keep what the agent found out the hard way (failed, then worked). Always reviewed first. */
      discoveries: z.boolean().default(true),
      maxTranscriptChars: z.number().int().default(60_000),
    })
    .prefault({}),
  /**
   * Memory at action time: a shell command or MCP tool call the agent is about to make is
   * matched against the notes, like a prompt. `hold`: tool-name patterns (regex) for calls that
   * can't be taken back; those wait once, so the agent sees the rule before acting, not after.
   */
  actions: z
    .object({
      enabled: z.boolean().default(true),
      /** Like retrieval.calMin and retrieval.lexWeight, for action text (stricter: most tool calls are routine). */
      calMin: z.number().default(DEFAULT_ACTION_RETRIEVAL.calMin),
      lexWeight: z.number().default(DEFAULT_ACTION_RETRIEVAL.lexWeight),
      hold: z.array(z.string()).default(["^mcp__.*(send|post|publish|reply|comment|create_event|schedule)"]),
    })
    .prefault({}),
  extractor: ProviderSchema.default({ provider: "claude-cli", model: "haiku", bin: "claude" }),
  /**
   * Upkeep (`garuna tidy`, and at most once a day after learning): unused notes are suggested
   * for archiving, rules that keep being corrected get a proposed rewording, near-duplicates a
   * proposed merge, a rule repeated across projects a broader version. Proposals wait in the inbox.
   */
  tidy: z
    .object({
      auto: z.boolean().default(true),
      /** Active notes not injected for this long (and at least this old) are suggested for archiving. */
      unusedDays: z.number().int().positive().default(90),
      /** A note injected in at least this share of its recent sessions could live in AGENTS.md instead. */
      graduateShare: z.number().min(0).max(1).default(0.6),
      graduateMinSessions: z.number().int().positive().default(10),
      /** Same-scope notes at or above this cosine are checked for a merge. */
      mergeThreshold: z.number().default(0.9),
      /** A rule seen in this many projects is proposed as a broader one. */
      generaliseProjects: z.number().int().min(2).default(3),
      /** Model-written proposals per run. */
      maxProposals: z.number().int().min(0).default(5),
    })
    .prefault({}),
  privacy: z
    .object({
      /** Absolute paths or globs (`~` allowed). Matching cwd → no inject, no learn. */
      denylist: z.array(z.string()).default([]),
      redact: z.boolean().default(true),
    })
    .prefault({}),
  /**
   * Prices in USD per million tokens, by model name, for providers that don't report what a
   * call cost (the claude CLI does; the API, Ollama and OpenAI-compatible servers don't).
   * Only used to show the cost of learning.
   */
  costs: z.record(z.string(), z.object({ input: z.number().min(0), output: z.number().min(0) })).default({}),
  server: z.object({ port: z.number().int().default(47821) }).prefault({}),
});
export type Config = z.infer<typeof ConfigSchema>;

export function configPath(): string {
  return expandHome(process.env.GARUNA_CONFIG ?? "~/.config/garuna/config.json");
}

/** File config + GARUNA_STORE override, with paths expanded. */
export function loadConfig(path = configPath()): Config {
  let raw: unknown = {};
  if (existsSync(path)) raw = JSON.parse(readFileSync(path, "utf8"));
  const cfg = ConfigSchema.parse(raw);
  cfg.storePath = resolve(expandHome(process.env.GARUNA_STORE ?? cfg.storePath));
  cfg.privacy.denylist = cfg.privacy.denylist.map(expandHome);
  return cfg;
}

export function writeDefaultConfig(path = configPath()): boolean {
  if (existsSync(path)) return false;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(ConfigSchema.parse({}), null, 2) + "\n");
  return true;
}
