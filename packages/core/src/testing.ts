import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Embedder, normalise } from "./embed";

/** Deterministic bag-of-words embedder for tests: shared words → higher cosine. */
export class FakeEmbedder implements Embedder {
  readonly dim = 4096; // wide enough that hash collisions between words are rare
  calls = 0;
  constructor(readonly modelId = "fake-bow") {}
  async embed(texts: string[]): Promise<Float32Array[]> {
    this.calls += texts.length;
    return texts.map((t) => {
      const v = new Float32Array(this.dim);
      for (const w of t.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) v[Number(Bun.hash(w) % BigInt(this.dim))]! += 1;
      return normalise(v);
    });
  }
}

export function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "garuna-test-"));
}
