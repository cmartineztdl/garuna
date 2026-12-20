// Generates example prompts for every retrieval-fixture note with the configured extractor
// (GARUNA_CONFIG; default claude-cli:haiku) and caches them as a fixture. The generator sees
// only the rules, never the test prompts. Calls a model: run deliberately.
// Run: bun eval/gen-examples.ts [--langs en,es] [--out retrieval-examples.json]
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createLLM, generateExamples, loadConfig } from "../src";
import { NOTES } from "./fixtures/retrieval";
import { CLUSTER_NOTES, DISTRACTORS } from "./fixtures/retrieval-extended";

const arg = (k: string) => (process.argv.includes(k) ? process.argv[process.argv.indexOf(k) + 1] : undefined);
const langs = arg("--langs")?.split(",").filter(Boolean) ?? [];
const out = join(import.meta.dir, "fixtures", arg("--out") ?? "retrieval-examples.json");
const llm = createLLM(loadConfig().extractor);
if (!llm) throw new Error("no extractor configured");

const all = { ...NOTES, ...CLUSTER_NOTES, ...Object.fromEntries(DISTRACTORS.map((d, i) => [`d${i}`, d])) };
const keys = Object.keys(all);
const result: Record<string, string[]> = {};
const BATCH = 20;
for (let i = 0; i < keys.length; i += BATCH) {
  const batch = keys.slice(i, i + BATCH);
  const ex = await generateExamples(llm, batch.map((k) => all[k]!), langs);
  batch.forEach((k, j) => (result[k] = ex[j]!));
  console.error(`${Math.min(i + BATCH, keys.length)}/${keys.length}`);
}
const empty = keys.filter((k) => !result[k]?.length);
if (empty.length) console.error(`no examples for: ${empty.join(", ")}`);
writeFileSync(out, JSON.stringify({ _generatedBy: llm.name, _languages: langs, ...result }, null, 1) + "\n");
console.error(`wrote ${out}`);
