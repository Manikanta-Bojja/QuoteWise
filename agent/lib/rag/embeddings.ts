import type { Embedder } from "./types";

/** Feature-hash width: small enough to store, enough for a short corpus. */
export const HASHED_DIMENSIONS = 256;

const STOP = new Set([
  "a", "an", "the", "and", "or", "of", "to", "in", "on", "for", "is", "are", "be", "as",
  "by", "with", "from", "that", "this", "it", "not", "if", "at", "vs",
]);

export function tokenize(text: string): string[] {
  const matches = text.toLowerCase().match(/[a-z0-9]+(?:-[a-z0-9]+)*|[%]/g) ?? [];
  return matches.filter((t) => (t.length > 1 || /[0-9%]/.test(t)) && !STOP.has(t));
}

function fnv1a(token: string): number {
  let h = 2166136261;
  for (let i = 0; i < token.length; i++) {
    h ^= token.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function addFeature(vec: Float64Array, token: string, weight: number) {
  const h = fnv1a(token);
  const index = h % vec.length;
  const sign = h & 1 ? 1 : -1;
  vec[index]! += sign * weight;
}

export function hashedVector(text: string): number[] {
  const vec = new Float64Array(HASHED_DIMENSIONS);
  const tokens = tokenize(text);
  for (let i = 0; i < tokens.length; i++) {
    addFeature(vec, tokens[i]!, 1);
    if (i + 1 < tokens.length) addFeature(vec, `${tokens[i]}_${tokens[i + 1]}`, 0.75);
  }
  let norm = 0;
  for (const v of vec) norm += v * v;
  norm = Math.sqrt(norm) || 1;
  return Array.from(vec, (v) => v / norm);
}

export function cosine(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < n; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  const d = Math.sqrt(na) * Math.sqrt(nb);
  return d === 0 ? 0 : dot / d;
}

/** Deterministic embedder. No network. Default for tests and for running without extra services. */
export const hashedEmbedder: Embedder = {
  id: "hashed-v1",
  async embed(texts: string[]) {
    return texts.map(hashedVector);
  },
};

/**
 * Optional Google embeddings (AI SDK). Import lives inside the factory so the
 * hashed path does not pull the provider until asked.
 */
export function googleEmbedder(modelId = "gemini-embedding-001"): Embedder {
  return {
    id: `google:${modelId}`,
    async embed(texts: string[]) {
      const { embedMany } = await import("ai");
      const { google } = await import("@ai-sdk/google");
      const result = await embedMany({
        model: google.embedding(modelId),
        values: texts,
      });
      return result.embeddings;
    },
  };
}

export function embedderFromEnv(): Embedder {
  const mode = (process.env.QUOTEWISE_RAG_EMBEDDINGS ?? "hashed").toLowerCase();
  if (mode === "google") return googleEmbedder();
  return hashedEmbedder;
}
