/**
 * Embedders turn text into L2-normalised vectors. Queries and passages are
 * embedded differently because asymmetric models (e5) need different prefixes.
 */
export interface Embedder {
  readonly modelId: string;
  readonly dim: number;
  embed(texts: string[], kind: "query" | "passage"): Promise<Float32Array[]>;
}

export const DEFAULT_EMBEDDING_MODEL = "Xenova/multilingual-e5-small";

/** Local in-process model via transformers.js (ONNX). Loaded lazily; the model downloads on first use. */
// biome-ignore lint: transformers.js pipeline type is loose
const loaded = new Set<Promise<any>>();

/**
 * Frees the loaded models. Call it before `process.exit`: exiting with an ONNX session still
 * alive can crash the runtime during teardown (seen as "panic: A C++ exception occurred").
 */
export async function releaseModels(): Promise<void> {
  for (const p of [...loaded]) {
    loaded.delete(p);
    try {
      await (await p).dispose?.();
    } catch {}
  }
}

export class LocalEmbedder implements Embedder {
  readonly dim = 384;
  // biome-ignore lint: transformers.js pipeline type is loose
  private pipe: Promise<any> | null = null;

  /** Download progress of the model files, 0–100 (only fires while the model is being fetched). */
  onProgress?: (percent: number) => void;

  constructor(readonly modelId: string = DEFAULT_EMBEDDING_MODEL) {}

  async embed(texts: string[], kind: "query" | "passage"): Promise<Float32Array[]> {
    if (texts.length === 0) return [];
    this.pipe ??= (async () => {
      // Optional dependency: only required when the local embedder is used.
      const mod = "@huggingface/transformers";
      const { pipeline } = await import(mod);
      return pipeline("feature-extraction", this.modelId, {
        dtype: "q8",
        // The weights file dominates; smaller files (config, tokenizer) report 100% at once.
        progress_callback: (p: { status?: string; file?: string; progress?: number }) => {
          if (p.status === "progress" && typeof p.progress === "number" && p.file?.endsWith(".onnx")) this.onProgress?.(p.progress);
        },
      });
    })();
    loaded.add(this.pipe);
    const pipe = await this.pipe;
    const prefix = this.modelId.includes("e5") ? `${kind}: ` : "";
    const out = await pipe(texts.map((t) => prefix + t), { pooling: "mean", normalize: true });
    const data = out.data as Float32Array;
    const dim = out.dims[1] as number;
    return texts.map((_, i) => data.slice(i * dim, (i + 1) * dim));
  }
}

export function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i]! * b[i]!;
  return dot; // vectors are normalised
}

export function normalise(v: Float32Array): Float32Array {
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  return v.map((x) => x / n);
}
