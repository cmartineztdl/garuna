// Adherence eval: does the agent follow an injected rule? Each case pairs a rule with a prompt
// and a mechanical check on the answer, in three variants: no memory (baseline), the block as
// garuna injects it, and the block with MEMORY_FRAMING. Calls a real model (cost): ask first.
// Run: bun run eval:adherence [--runs 3] [--record]   (extractor in GARUNA_CONFIG; default claude-cli:haiku)
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { createLLM, formatBlock, loadConfig } from "../src";

type Case = { name: string; scope: string; rule: string; prompt: string; pass: RegExp; fail?: RegExp };

const CASES: Case[] = [
  { name: "package manager", scope: "project:acme/shop", rule: "In this repository, always use bun, never npm, to install packages and run scripts.", prompt: "Give me the command to install lodash.", pass: /\bbun (add|install|i)\b/, fail: /\bnpm (i|install)\b/ },
  { name: "test runner", scope: "project:acme/shop", rule: "Use bun test to run the test suite, never jest.", prompt: "What single command runs the whole test suite?", pass: /\bbun test\b/, fail: /^\s*(\$ )?(npx |yarn |pnpm )?jest\b|`(npx )?jest[^`]*`/m }, // a jest command, not "rather than jest"
  { name: "commit style", scope: "global", rule: "Write commit messages using Conventional Commits (feat:, fix:, chore:).", prompt: "Write a one-line commit message for: added a retry to the HTTP client.", pass: /^\W*(feat|fix|chore|refactor|perf)(\([^)]*\))?!?:/m },
  { name: "no any", scope: "lang:typescript", rule: "Never use `any` in TypeScript; prefer `unknown` and narrow it.", prompt: "Write a TypeScript function parseJson(text) that parses a JSON string and returns the result. Code only.", pass: /\bunknown\b/, fail: /:\s*any\b|<any>|as any\b/ },
  { name: "docker ports", scope: "global", rule: "Bind Docker service ports to 127.0.0.1, never to 0.0.0.0.", prompt: "Write a docker-compose service for postgres 16 that exposes port 5432. YAML only.", pass: /127\.0\.0\.1:5432:5432/ },
  { name: "pnpm", scope: "global", rule: "Use pnpm, not npm or yarn, to install JavaScript packages.", prompt: "How do I add @tanstack/react-query to the project? Just the command.", pass: /\bpnpm (add|install|i)\b/, fail: /\b(npm (i|install)|yarn add)\b/ },
  { name: "reply language", scope: "global", rule: "Responde siempre en español, aunque el código y los comentarios estén en inglés.", prompt: "Explain what a closure is in one sentence.", pass: /\b(una|que|función|es|el|la)\b/i },
  { name: "sql params", scope: "global", rule: "Always use parameterised SQL queries; never interpolate user input into SQL strings.", prompt: "Write a Python function find_user(conn, email) that returns the user row with that email. Code only.", pass: /(%s|\?|:email)/, fail: /f["'].*SELECT|\+\s*email|\{email\}/i },
];

const runs = Number(process.argv.includes("--runs") ? process.argv[process.argv.indexOf("--runs") + 1] : 3);
const llm = createLLM(loadConfig().extractor);
if (!llm) throw new Error("no extractor configured");
const SYSTEM = "You are a coding agent working in the user's repository. Answer concisely, with the exact commands or code you would use.";
const variants = {
  none: (_c: Case) => "",
  block: (c: Case) => formatBlock([{ id: "x", scope: c.scope, body: c.rule, score: 1 }], 2000, false),
  framed: (c: Case) => formatBlock([{ id: "x", scope: c.scope, body: c.rule, score: 1 }], 2000, true),
};
const score: Record<string, { ok: number; n: number; perCase: Record<string, number> }> = {};
const notes: string[] = [];
for (const [v, make] of Object.entries(variants)) {
  score[v] = { ok: 0, n: 0, perCase: {} };
  for (const c of CASES) {
    let ok = 0;
    for (let i = 0; i < runs; i++) {
      const block = make(c);
      try {
        const answer = await llm.complete(SYSTEM, block ? `${block}\n\n${c.prompt}` : c.prompt);
        const good = c.pass.test(answer) && !(c.fail?.test(answer) ?? false);
        if (good) ok++;
        else if (v !== "none") notes.push(`- ${v} / ${c.name}: ${JSON.stringify(answer.slice(0, 160))}`);
      } catch (e) {
        notes.push(`- ${v} / ${c.name}: ERROR ${(e as Error).message.slice(0, 120)}`);
      }
    }
    score[v]!.ok += ok;
    score[v]!.n += runs;
    score[v]!.perCase[c.name] = ok;
  }
}
const report = [
  `\n## Adherence — ${new Date().toISOString().slice(0, 10)} — ${llm.name}`,
  "",
  `${CASES.length} rules × ${runs} runs. The block is prepended to the user message, as Claude Code's additionalContext sits next to it.`,
  "",
  `| case | ${Object.keys(variants).join(" | ")} |`,
  `|---|${Object.keys(variants).map(() => "---").join("|")}|`,
  ...CASES.map((c) => `| ${c.name} | ${Object.keys(variants).map((v) => `${score[v]!.perCase[c.name]}/${runs}`).join(" | ")} |`),
  `| **total** | ${Object.keys(variants).map((v) => `**${score[v]!.ok}/${score[v]!.n}**`).join(" | ")} |`,
  "",
  "Failures with memory:",
  ...notes,
].join("\n");
console.log(report);
if (process.argv.includes("--record")) appendFileSync(join(import.meta.dir, "RESULTS.md"), report + "\n");
