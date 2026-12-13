import type { Embedder, EmbeddedChunk, KnowledgeChunk, VectorIndex } from "./types";

export async function buildIndex(chunks: KnowledgeChunk[], embedder: Embedder): Promise<VectorIndex> {
  if (chunks.length === 0) throw new Error("Cannot build a vector index from zero chunks");
  const vectors = await embedder.embed(chunks.map((c) => c.text));
  if (vectors.length !== chunks.length) {
    throw new Error(`Embedder returned ${vectors.length} vectors for ${chunks.length} chunks`);
  }
  const embedded: EmbeddedChunk[] = chunks.map((chunk, i) => ({
    ...chunk,
    vector: vectors[i]!,
  }));
  return {
    embedder: embedder.id,
    dimensions: embedded[0]!.vector.length,
    chunks: embedded,
  };
}

const cache = new Map<string, Promise<VectorIndex>>();

export function indexCacheKey(knowledgeDir: string, embedderId: string): string {
  return `${embedderId}::${knowledgeDir}`;
}

export function getCachedIndex(key: string): Promise<VectorIndex> | undefined {
  return cache.get(key);
}

export function setCachedIndex(key: string, index: Promise<VectorIndex>): Promise<VectorIndex> {
  cache.set(key, index);
  return index;
}

/** Test helper: drop in-memory indexes so ingest can be re-run. */
export function clearIndexCache(): void {
  cache.clear();
}
