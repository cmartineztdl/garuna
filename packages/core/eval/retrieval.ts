// Retrieval eval: runs the real Store → NoteIndex → retrieve() path with the local model,
// sweeping zMin around the configured default. Reports precision/recall/noise and latency.
// Run: bun run eval:retrieval [--model <id>] [--record]
import { appendFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_EMBEDDING_MODEL, DEFAULT_RETRIEVAL, LocalEmbedder, NoteIndex, retrieve, Store } from "../src";
import { CASES, NOTES } from "./fixtures/retrieval";

const arg = (k: string) => (process.argv.includes(k) ? process.argv[process.argv.indexOf(k) + 1] : undefined);
const model = arg("--model") ?? DEFAULT_EMBEDDING_MODEL;
const embedder = new LocalEmbedder(model);
const store = new Store(mkdtempSync(join(tmpdir(), "garuna-eval-")));
const keyOf = new Map<string, string>();
for (const [key, body] of Object.entries(NOTES)) keyOf.set(store.create({ body, scope: "global" }).meta.id, key);
const index = new NoteIndex(store, embedder);

let t = performance.now();
await index.sync();
const coldMs = performance.now() - t;

type Row = { zMin: number; p: number; r: number; f05: number; noise: number; misses: string[] };
const rows: Row[] = [];
const lat: number[] = [];
for (let zMin = 1.5; zMin <= 3.501; zMin += 0.25) {
  let tp = 0, fp = 0, fn = 0, noise = 0;
  const misses: string[] = [];
  for (const c of CASES) {
    t = performance.now();
    const got = (await retrieve(c.prompt, ["global"], { index, embedder }, { ...DEFAULT_RETRIEVAL, zMin })).map((r) => keyOf.get(r.id)!);
    lat.push(performance.now() - t);
    tp += got.filter((k) => c.expect.includes(k)).length;
    fp += got.filter((k) => !c.expect.includes(k)).length;
    const missed = c.expect.filter((k) => !got.includes(k));
    fn += missed.length;
    if (missed.length) misses.push(`${c.prompt} → ${missed.join(", ")}`);
    if (!c.expect.length && got.length) noise++;
  }
  const p = tp / Math.max(1, tp + fp), r = tp / Math.max(1, tp + fn);
  rows.push({ zMin, p, r, f05: (1.25 * p * r) / Math.max(1e-9, 0.25 * p + r), noise, misses });
}
lat.sort((a, b) => a - b);
const negatives = CASES.filter((c) => !c.expect.length).length;
const cur = rows.find((r) => Math.abs(r.zMin - DEFAULT_RETRIEVAL.zMin) < 1e-9)!;
const report = [
  `\n## Retrieval — ${new Date().toISOString().slice(0, 10)} — ${model}`,
  "",
  `${Object.keys(NOTES).length} notes, ${CASES.length} prompts (${negatives} negatives). Index build ${Math.round(coldMs)} ms (incl. model load). retrieve() p50 ${lat[Math.floor(lat.length / 2)]!.toFixed(1)} ms, p95 ${lat[Math.floor(lat.length * 0.95)]!.toFixed(1)} ms.`,
  `Defaults: ${JSON.stringify({ minScore: DEFAULT_RETRIEVAL.minScore, zMin: DEFAULT_RETRIEVAL.zMin, lexWeight: DEFAULT_RETRIEVAL.lexWeight, topK: DEFAULT_RETRIEVAL.topK })}`,
  "",
  "| zMin | precision | recall | F0.5 | negatives with noise |",
  "|---|---|---|---|---|",
  ...rows.map((r) => `| ${r.zMin.toFixed(2)}${r === cur ? " (default)" : ""} | ${r.p.toFixed(2)} | ${r.r.toFixed(2)} | ${r.f05.toFixed(2)} | ${r.noise}/${negatives} |`),
  "",
  "Missed at default:",
  ...cur.misses.map((m) => `- ${m}`),
].join("\n");
console.log(report);
if (process.argv.includes("--record")) appendFileSync(join(import.meta.dir, "RESULTS.md"), report + "\n");
index.close();
