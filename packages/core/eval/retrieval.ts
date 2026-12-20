// Retrieval eval: runs the real Store → NoteIndex → retrieve() path with the local model,
// sweeping the threshold around the configured default. Reports precision/recall/noise,
// per-category results on the extended suite, and latency.
//
// Run: bun run eval:retrieval [--suite base|extended|both|actions|all] [--lex-short <words>] [--model <id>] [--record]
//        [--scoring pool|calibrated] [--no-examples] [--no-followup]
import { appendFileSync, existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { actionText, cosine, DEFAULT_ACTION_RETRIEVAL, DEFAULT_EMBEDDING_MODEL, DEFAULT_RETRIEVAL, LocalEmbedder, NoteIndex, type RetrievalOptions, retrieve, Store } from "../src";
import { ACTION_CASES, SLACK_NOTE } from "./fixtures/retrieval-actions";
import { CASES, NOTES } from "./fixtures/retrieval";
import { BASE_OK, CLUSTER_NOTES, DISTRACTORS, EXTRA_CASES } from "./fixtures/retrieval-extended";

const arg = (k: string) => (process.argv.includes(k) ? process.argv[process.argv.indexOf(k) + 1] : undefined);
const flag = (k: string) => process.argv.includes(k);
const model = arg("--model") ?? DEFAULT_EMBEDDING_MODEL;
const suiteArg = arg("--suite") ?? "both";
const scoring = (arg("--scoring") ?? DEFAULT_RETRIEVAL.scoring) as RetrievalOptions["scoring"];
const useExamples = !flag("--no-examples");
const useFollowup = !flag("--no-followup");
// Every case without its own previous prompt gets an unrelated one (another case's prompt), to
// measure the harm of reading short topical prompts together with the wrong context.
const unrelatedPrev = flag("--unrelated-prev");
const lexShort = arg("--lex-short") ? Number(arg("--lex-short")) : DEFAULT_RETRIEVAL.lexShort;
const followupMaxWords = arg("--followup-words") ? Number(arg("--followup-words")) : DEFAULT_RETRIEVAL.followupMaxWords;
const embedder = new LocalEmbedder(model);

// Example prompts per note, generated once by `bun eval/gen-examples.ts` (the generator never sees the test prompts).
const EXAMPLES_PATH = join(import.meta.dir, "fixtures", arg("--examples-file") ?? "retrieval-examples.json");
const examples: Record<string, string[]> = useExamples && existsSync(EXAMPLES_PATH) ? JSON.parse(readFileSync(EXAMPLES_PATH, "utf8")) : {};

type Case = { prompt: string; expect: string[]; ok?: string[]; prev?: string; category: string };
const base: Case[] = CASES.map((c) => ({ ...c, category: c.expect.length ? "base" : "negative" }));
const distractors = Object.fromEntries(DISTRACTORS.map((d, i) => [`d${i}`, d]));
const suites = {
  base: { notes: NOTES, cases: base },
  extended: { notes: { ...NOTES, ...CLUSTER_NOTES, ...distractors }, cases: [...base.map((c) => ({ ...c, ok: BASE_OK[c.prompt] })), ...EXTRA_CASES] },
  // Tool calls instead of prompts (the PreToolUse path), against the whole extended store.
  actions: {
    notes: { ...NOTES, ...CLUSTER_NOTES, ...distractors, ...SLACK_NOTE },
    cases: ACTION_CASES.map((c): Case => ({ prompt: actionText(c.tool, c.input), expect: c.expect, ok: c.ok, category: c.expect.length ? (c.tool === "Bash" ? "shell" : "mcp") : "negative" })),
  },
};

const thresholdKey = scoring === "calibrated" ? "calMin" : "zMin";
const sweep = scoring === "calibrated" ? [2.0, 2.5, 3.0, 3.25, 3.5, 3.75, 4.0, 4.5, 5.0] : [1.5, 1.75, 2.0, 2.25, 2.5, 2.75, 3.0, 3.25, 3.5];
const promptDef = DEFAULT_RETRIEVAL[thresholdKey];

const lines: string[] = [];
const log = (s = "") => {
  console.log(s);
  lines.push(s);
};
const date = new Date().toISOString().slice(0, 10);
log(`\n## Retrieval — ${date} — ${model}`);
log("");
log(`Scoring: ${scoring}; word bonus fades past ${lexShort || "∞"} content words; examples: ${useExamples && Object.keys(examples).length ? "on" : "off"}; follow-up context: ${useFollowup ? `on (≤ ${followupMaxWords} content words)` : "off"}${unrelatedPrev ? "; every other prompt preceded by an unrelated one" : ""}.`);

for (const name of (suiteArg === "both" ? ["base", "extended"] : suiteArg === "all" ? ["base", "extended", "actions"] : [suiteArg]) as (keyof typeof suites)[]) {
  const { notes, cases } = suites[name];
  // Action text has its own, stricter thresholds (calibrated scoring only).
  const forActions = name === "actions" && scoring === "calibrated";
  const def = forActions ? DEFAULT_ACTION_RETRIEVAL.calMin : promptDef;
  const suiteOpts = forActions ? { lexWeight: DEFAULT_ACTION_RETRIEVAL.lexWeight } : {};
  const ths = forActions ? [4.0, 4.5, 5.0, 5.5, 6.0] : sweep;
  const store = new Store(mkdtempSync(join(tmpdir(), "garuna-eval-")));
  const keyOf = new Map<string, string>();
  for (const [key, body] of Object.entries(notes)) {
    const n = store.create({ body, scope: "global" });
    if (examples[key]) store.update(n.meta.id, (d) => void (d.meta.examples = examples[key]));
    keyOf.set(n.meta.id, key);
  }
  const index = new NoteIndex(store, embedder);
  let t = performance.now();
  await index.sync();
  const buildMs = performance.now() - t;

  // Cases where a generated example nearly copies the test prompt: their hits say little.
  const nearCopy = new Set<string>();
  for (const c of cases) {
    const ex = c.expect.flatMap((k) => (useExamples ? (examples[k] ?? []) : []));
    if (!ex.length) continue;
    const [q, ...vs] = await embedder.embed([c.prompt, ...ex], "query");
    if (vs.some((v) => cosine(q!, v) >= 0.95)) nearCopy.add(c.prompt);
  }

  type Row = { th: number; p: number; r: number; rClean: number; f05: number; noise: number; cats: Map<string, { tp: number; fp: number; fn: number; noisy: number; n: number }>; misses: string[]; extras: string[] };
  const rows: Row[] = [];
  const lat: number[] = [];
  for (const th of ths) {
    let tp = 0, fp = 0, fn = 0, noise = 0, tpClean = 0, fnClean = 0;
    const cats: Row["cats"] = new Map();
    const misses: string[] = [], extras: string[] = [];
    for (const c of cases) {
      t = performance.now();
      const got = (await retrieve(c.prompt, ["global"], { index, embedder }, { ...DEFAULT_RETRIEVAL, scoring, followupMaxWords, lexShort, ...suiteOpts, [thresholdKey]: th }, useFollowup ? { prev: c.prev ?? (unrelatedPrev ? cases[(cases.indexOf(c) + 7) % cases.length]!.prompt : undefined) } : {})).map((r) => keyOf.get(r.id)!);
      lat.push(performance.now() - t);
      const ok = new Set([...c.expect, ...(c.ok ?? [])]);
      const ctp = got.filter((k) => c.expect.includes(k)).length;
      const cfp = got.filter((k) => !ok.has(k));
      const missed = c.expect.filter((k) => !got.includes(k));
      tp += ctp;
      fp += cfp.length;
      fn += missed.length;
      if (!nearCopy.has(c.prompt)) {
        tpClean += ctp;
        fnClean += missed.length;
      }
      const noisy = !c.expect.length && cfp.length > 0;
      if (noisy) noise++;
      const cat = cats.get(c.category) ?? { tp: 0, fp: 0, fn: 0, noisy: 0, n: 0 };
      cats.set(c.category, { tp: cat.tp + ctp, fp: cat.fp + cfp.length, fn: cat.fn + missed.length, noisy: cat.noisy + (noisy ? 1 : 0), n: cat.n + 1 });
      if (missed.length) misses.push(`${c.prev ? `(after "${c.prev}") ` : ""}${c.prompt} → ${missed.join(", ")}`);
      if (cfp.length) extras.push(`${c.prompt} → ${cfp.join(", ")}`);
    }
    const p = tp / Math.max(1, tp + fp), r = tp / Math.max(1, tp + fn);
    rows.push({ th, p, r, rClean: tpClean / Math.max(1, tpClean + fnClean), f05: (1.25 * p * r) / Math.max(1e-9, 0.25 * p + r), noise, cats, misses, extras });
  }
  lat.sort((a, b) => a - b);
  const negatives = cases.filter((c) => !c.expect.length).length;
  const cur = rows.reduce((best, r) => (Math.abs(r.th - def) < Math.abs(best.th - def) ? r : best));
  log("");
  log(`### Suite: ${name} — ${Object.keys(notes).length} notes, ${cases.length} prompts (${negatives} negatives)`);
  if (forActions) log(`Tool calls matched through actionText(); lexWeight ${DEFAULT_ACTION_RETRIEVAL.lexWeight}.`);
  log(`Index build ${Math.round(buildMs)} ms (incl. model load). retrieve() p50 ${lat[Math.floor(lat.length / 2)]!.toFixed(1)} ms, p95 ${lat[Math.floor(lat.length * 0.95)]!.toFixed(1)} ms.`);
  log("");
  if (nearCopy.size) log(`Near-copies (an example ≥ 0.95 cosine to the test prompt), excluded from "recall*": ${[...nearCopy].map((p) => `"${p}"`).join(", ")}.`);
  log("");
  log(`| ${thresholdKey} | precision | recall | recall* | F0.5 | negatives with noise |`);
  log("|---|---|---|---|---|---|");
  for (const r of rows) log(`| ${r.th.toFixed(2)}${r === cur ? " (default)" : ""} | ${r.p.toFixed(2)} | ${r.r.toFixed(2)} | ${r.rClean.toFixed(2)} | ${r.f05.toFixed(2)} | ${r.noise}/${negatives} |`);
  if (name !== "base") {
    log("");
    log("At default, by category:");
    log("");
    log("| category | prompts | precision | recall | noisy negatives |");
    log("|---|---|---|---|---|");
    for (const [k, v] of [...cur.cats].sort()) log(`| ${k} | ${v.n} | ${(v.tp / Math.max(1, v.tp + v.fp)).toFixed(2)} | ${v.tp + v.fn ? (v.tp / (v.tp + v.fn)).toFixed(2) : "–"} | ${v.tp + v.fn ? "–" : `${v.noisy}/${v.n}`} |`);
  }
  log("");
  log("Missed at default:");
  for (const m of cur.misses) log(`- ${m}`);
  log("");
  log("Noise at default:");
  for (const m of cur.extras) log(`- ${m}`);
  index.close();
}
if (flag("--record")) appendFileSync(join(import.meta.dir, "RESULTS.md"), lines.join("\n") + "\n");
