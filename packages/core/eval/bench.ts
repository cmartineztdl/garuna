// Warm per-prompt cost with a large store: real Store + NoteIndex + retrieve(), a stand-in
// 384-dim embedder (embedding a prompt with the real warm model takes a few ms more). Free, local.
// Run: bun run bench [notes=1000]
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_RETRIEVAL, NoteIndex, retrieve, Store } from "../src";

const N = Number(process.argv[2] ?? 1000);
const dir = mkdtempSync(join(tmpdir(), "garuna-bench-"));
const store = new Store(dir);
// 384-dim like multilingual-e5-small; deterministic pseudo-random vectors per text.
const emb = {
  modelId: "bench-384", dim: 384,
  async embed(texts: string[]) {
    return texts.map((t) => {
      let h = Number(Bun.hash(t) % 2147483647n) || 1;
      const v = new Float32Array(384);
      let n = 0;
      for (let k = 0; k < 384; k++) { h = (h * 48271) % 2147483647; v[k] = h / 2147483647 - 0.5; n += v[k]! * v[k]!; }
      for (let k = 0; k < 384; k++) v[k]! /= Math.sqrt(n);
      return v;
    });
  },
};
const words = "bun test jest docker postgres redis api endpoint cursor pagination commit lint format deploy staging migration schema react hook state query cache retry timeout logging metrics auth token session cookie csrf cors".split(" ");
for (let i = 0; i < N; i++) {
  const w = Array.from({ length: 8 }, (_, k) => words[(i * 7 + k * 13) % words.length]).join(" ");
  const n = store.create({ scope: i % 3 ? "global" : "project:acme/shop", tags: [], confidence: 0.9, status: "active", body: `Rule ${i}: ${w}.`, source: { agent: "bench" } });
  store.update(n.meta.id, (d) => { d.meta.examples = [`how do I ${w}`, `fix ${w} ${i}`, `help with ${w}`, `${w} please`]; });
}
const index = new NoteIndex(store, emb, join(dir, "index.sqlite"));
let t = performance.now();
await index.sync();
console.log(`cold sync (embed ${N} notes): ${(performance.now() - t).toFixed(0)} ms`);
const times: Record<string, number[]> = { list: [], sync: [], retrieve: [], total: [] };
for (let i = 0; i < 50; i++) {
  const t0 = performance.now();
  store.list();
  const t1 = performance.now();
  await index.sync();
  const t2 = performance.now();
  await retrieve(`how do I fix the ${words[i % words.length]} config`, ["global", "project:acme/shop"], { index, embedder: emb }, DEFAULT_RETRIEVAL);
  const t3 = performance.now();
  times.list!.push(t1 - t0); times.sync!.push(t2 - t1); times.retrieve!.push(t3 - t2); times.total!.push(t3 - t1);
}
const p = (a: number[], q: number) => [...a].sort((x, y) => x - y)[Math.floor(q * (a.length - 1))]!.toFixed(1);
for (const [k, a] of Object.entries(times)) console.log(`${k.padEnd(9)} p50 ${p(a, 0.5)} ms  p95 ${p(a, 0.95)} ms`);
index.close();
rmSync(dir, { recursive: true, force: true });
