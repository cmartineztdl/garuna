// Extraction eval: runs the real extraction prompt against the configured provider.
// Run: bun run eval:extraction [--runs N] [--record]   (uses ~/.config/garuna/config.json extractor)
// This calls a real model (cost!). Fixtures are synthetic.
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { createLLM, EXTRACT_PROMPT_VERSION, extractLessons, extractSystem, type Lesson, loadConfig, redact, renderWindows } from "../src";
import { CASES } from "./fixtures/extraction";

const runs = Number(process.argv.includes("--runs") ? process.argv[process.argv.indexOf("--runs") + 1] : 3);
const cfg = loadConfig();
const llm = createLLM(cfg.extractor);
if (!llm) throw new Error("no extractor configured");
const ctx = { project: "acme/shop", langs: ["typescript"], stacks: ["react"] };
const threshold = cfg.learn.autoWriteThreshold;

const matches = (l: Lesson, must: string[]) => must.every((m) => l.text.toLowerCase().includes(m.toLowerCase()));
const scopeOk = (l: Lesson, want: string) => want === "any" || l.scope.toLowerCase().startsWith(want);

let tp = 0, fp = 0, fn = 0, scopeHits = 0, noiseRuns = 0, leaks = 0, alwaysHits = 0, alwaysWanted = 0;
let autoTotal = 0, autoGood = 0, kindHits = 0, kindWanted = 0, expiryHits = 0, expiryWanted = 0, strayKinds = 0, langHits = 0, langWanted = 0;
const notes: string[] = [];

for (const c of CASES) {
  for (let i = 0; i < runs; i++) {
    let lessons: Lesson[] = [];
    try {
      // Same path as learn(): windows of the session, each redacted, lessons pooled.
      const { windows } = renderWindows(c.turns, cfg.learn.maxTranscriptChars, cfg.learn.maxWindows);
      for (const w of windows) lessons.push(...(await extractLessons(llm, redact(w), ctx, { language: cfg.learn.language })));
    } catch (e) {
      notes.push(`- ${c.name} run ${i + 1}: ERROR ${(e as Error).message.slice(0, 120)}`);
      fn += c.expect.length;
      continue;
    }
    const used = new Set<number>();
    for (const exp of c.expect) {
      const idx = lessons.findIndex((l, j) => !used.has(j) && matches(l, exp.mustContain));
      if (idx < 0) {
        fn++;
        notes.push(`- ${c.name} run ${i + 1}: MISSED ${exp.mustContain.join("+")} — got ${JSON.stringify(lessons.map((l) => l.text))}`);
        continue;
      }
      used.add(idx);
      tp++;
      if (scopeOk(lessons[idx]!, exp.scope)) scopeHits++;
      else notes.push(`- ${c.name} run ${i + 1}: scope ${lessons[idx]!.scope}, wanted ${exp.scope}`);
      if (exp.kind) {
        kindWanted++;
        if (lessons[idx]!.kind === exp.kind) kindHits++;
        else notes.push(`- ${c.name} run ${i + 1}: kind ${lessons[idx]!.kind ?? "rule"}, wanted ${exp.kind}`);
      } else if (lessons[idx]!.kind === "discovery") {
        strayKinds++;
        notes.push(`- ${c.name} run ${i + 1}: a user rule was marked as a discovery`);
      }
      if (exp.expires) {
        expiryWanted++;
        if (lessons[idx]!.expires_in_days) expiryHits++;
        else notes.push(`- ${c.name} run ${i + 1}: no expiry on a temporary rule`);
      } else if (lessons[idx]!.expires_in_days) notes.push(`- ${c.name} run ${i + 1}: unexpected expiry (${lessons[idx]!.expires_in_days} days)`);
      if (c.spanish) {
        langWanted++;
        // The session was in Spanish; the rule must come out in the configured language.
        const spanish = /[áéíóúñ¿¡]|\b(el|la|los|las|que|para|con|siempre|nunca|todos|deben?)\b/i.test(lessons[idx]!.text);
        if (spanish === /^(spanish|español|auto)$/i.test(cfg.learn.language)) langHits++;
        else notes.push(`- ${c.name} run ${i + 1}: wrong language: "${lessons[idx]!.text}"`);
      }
      if (exp.always) {
        alwaysWanted++;
        if (lessons[idx]!.tags.includes("always")) alwaysHits++;
      }
    }
    lessons.forEach((l, j) => {
      const good = used.has(j);
      if (!good) {
        fp++;
        notes.push(`- ${c.name} run ${i + 1}: EXTRA "${l.text}" (conf ${l.confidence})`);
      }
      if (l.confidence >= threshold) {
        autoTotal++;
        if (good) autoGood++;
      }
      if (c.forbid?.some((f) => l.text.toLowerCase().includes(f.toLowerCase()))) leaks++;
    });
    if (!c.expect.length && lessons.length) noiseRuns++;
  }
}

const negRuns = CASES.filter((c) => !c.expect.length).length * runs;
const report = [
  `\n## Extraction — ${new Date().toISOString().slice(0, 10)} — ${llm.name} — prompt v${EXTRACT_PROMPT_VERSION} (${Bun.hash(extractSystem({ language: cfg.learn.language })).toString(16)})`,
  "",
  `${CASES.length} cases × ${runs} runs. Auto-write threshold ${threshold}.`,
  "",
  "| metric | value |",
  "|---|---|",
  `| precision | ${(tp / Math.max(1, tp + fp)).toFixed(2)} (${tp}/${tp + fp}) |`,
  `| recall | ${(tp / Math.max(1, tp + fn)).toFixed(2)} (${tp}/${tp + fn}) |`,
  `| scope accuracy | ${(scopeHits / Math.max(1, tp)).toFixed(2)} |`,
  `| "nothing to learn" runs with lessons | ${noiseRuns}/${negRuns} |`,
  `| auto-written precision (conf ≥ ${threshold}) | ${(autoGood / Math.max(1, autoTotal)).toFixed(2)} (${autoGood}/${autoTotal}) |`,
  `| "always" tag recall | ${alwaysHits}/${alwaysWanted} |`,
  `| rules from Spanish sessions written in ${cfg.learn.language} | ${langHits}/${langWanted} |`,
  `| discoveries marked as such | ${kindHits}/${kindWanted} (user rules wrongly marked: ${strayKinds}) |`,
  `| temporary rules given an expiry | ${expiryHits}/${expiryWanted} |`,
  `| secret leaks into lessons | ${leaks} |`,
  "",
  ...(notes.length ? ["Details:", ...notes] : ["No misses."]),
].join("\n");
console.log(report);
if (process.argv.includes("--record")) appendFileSync(join(import.meta.dir, "RESULTS.md"), report + "\n");
