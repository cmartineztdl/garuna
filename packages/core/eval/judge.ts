// Judge eval: the relation the judge gives a new lesson against rules already in memory
// (duplicate / contradicts / refines / unrelated), with the configured provider.
// Run: bun run eval:judge [--runs N] [--record]. This calls a real model (cost!). Fixtures are synthetic.
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { createLLM, JUDGE_SYSTEM, judge, loadConfig, type Relation } from "../src";
import { JUDGE_CASES } from "./fixtures/judge";

const runs = Number(process.argv.includes("--runs") ? process.argv[process.argv.indexOf("--runs") + 1] : 3);
const llm = createLLM(loadConfig().extractor);
if (!llm) throw new Error("no extractor configured");

const RELS: Relation[] = ["duplicate", "contradicts", "refines", "unrelated"];
const confusion = new Map<string, number>();
const notes: string[] = [];
let right = 0, total = 0;
for (const c of JUDGE_CASES) {
  for (let i = 0; i < runs; i++) {
    let got: Relation[];
    try {
      got = await judge(llm, c.neu, c.olds.map((o) => o.text));
    } catch (e) {
      notes.push(`- ERROR ${(e as Error).message.slice(0, 120)}`);
      got = c.olds.map(() => "unrelated");
    }
    c.olds.forEach((o, j) => {
      total++;
      confusion.set(`${o.expect}>${got[j]}`, (confusion.get(`${o.expect}>${got[j]}`) ?? 0) + 1);
      if (got[j] === o.expect) right++;
      else notes.push(`- run ${i + 1}: wanted ${o.expect}, got ${got[j]} — NEW "${c.neu}" / OLD "${o.text}"`);
    });
  }
}
const n = (want: Relation, got: Relation) => confusion.get(`${want}>${got}`) ?? 0;
const report = [
  `\n## Judge — ${new Date().toISOString().slice(0, 10)} — ${llm.name} (${Bun.hash(JUDGE_SYSTEM).toString(16)})`,
  "",
  `${JUDGE_CASES.length} cases (${JUDGE_CASES.reduce((a, c) => a + c.olds.length, 0)} pairs) × ${runs} runs. Accuracy ${(right / total).toFixed(2)} (${right}/${total}).`,
  "",
  `| wanted ↓ / got → | ${RELS.join(" | ")} | recall |`,
  `|---|${RELS.map(() => "---").join("|")}|---|`,
  ...RELS.map((w) => {
    const row = RELS.map((g) => n(w, g));
    return `| ${w} | ${row.join(" | ")} | ${(n(w, w) / Math.max(1, row.reduce((a, b) => a + b, 0))).toFixed(2)} |`;
  }),
  "",
  ...(notes.length ? ["Details:", ...notes] : ["No misses."]),
].join("\n");
console.log(report);
if (process.argv.includes("--record")) appendFileSync(join(import.meta.dir, "RESULTS.md"), report + "\n");
