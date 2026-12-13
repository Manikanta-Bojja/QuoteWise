import { chunkDocuments } from "./chunk";
import { knowledgeSource, loadKnowledge } from "./documents";
import { cosine, embedderFromEnv, tokenize } from "./embeddings";
import { buildIndex, getCachedIndex, indexCacheKey, setCachedIndex } from "./store";
import type { EmbeddedChunk, RetrievalHit, RetrievalResult, RetrieveOptions, SourceRef } from "./types";

export const DEFAULT_TOP_K = 4;
export const DEFAULT_MIN_SCORE = 0.12;

function lexicalOverlap(queryTokens: string[], text: string): number {
  if (queryTokens.length === 0) return 0;
  const hay = new Set(tokenize(text));
  let hit = 0;
  for (const t of queryTokens) if (hay.has(t)) hit += 1;
  return hit / queryTokens.length;
}

function hybridScore(queryVec: number[], queryTokens: string[], chunk: EmbeddedChunk): number {
  const semantic = cosine(queryVec, chunk.vector);
  const body = lexicalOverlap(queryTokens, chunk.text);
  const title = lexicalOverlap(queryTokens, `${chunk.title} ${chunk.heading} ${chunk.topics.join(" ")}`);
  return 0.4 * semantic + 0.3 * body + 0.3 * title;
}

function uniqueSources(hits: RetrievalHit[]): SourceRef[] {
  const seen = new Set<string>();
  const sources: SourceRef[] = [];
  for (const hit of hits) {
    if (seen.has(hit.documentId)) continue;
    seen.add(hit.documentId);
    sources.push({
      documentId: hit.documentId,
      title: hit.title,
      sourceName: hit.sourceName,
      sourceUrl: hit.sourceUrl,
      retrieved: hit.retrieved,
    });
  }
  return sources;
}

export async function ensureIndex(options: RetrieveOptions = {}) {
  const embedder = options.embedder ?? embedderFromEnv();
  if (options.index) return options.index;
  // Bundled server assets inside a Nitro server; the source folder elsewhere (see documents.ts).
  const key = indexCacheKey(knowledgeSource(options.knowledgeDir), embedder.id);
  const cached = getCachedIndex(key);
  if (cached) return cached;
  const built = (async () => {
    const { docs } = await loadKnowledge(options.knowledgeDir);
    const chunks = chunkDocuments(docs);
    return buildIndex(chunks, embedder);
  })();
  return setCachedIndex(key, built);
}

export async function retrieveKnowledge(query: string, options: RetrieveOptions = {}): Promise<RetrievalResult> {
  const embedder = options.embedder ?? embedderFromEnv();
  const trimmed = query.trim();
  if (!trimmed) {
    return {
      query,
      embedder: embedder.id,
      hits: [],
      sources: [],
      note: "Query was empty.",
    };
  }

  const index = options.index ?? (await ensureIndex({ ...options, embedder }));
  const [queryVec] = await embedder.embed([trimmed]);
  const queryTokens = tokenize(trimmed);
  const topK = options.topK ?? DEFAULT_TOP_K;
  const minScore = options.minScore ?? DEFAULT_MIN_SCORE;
  const topicFilter = options.topics?.map((t) => t.toLowerCase());

  const scored: RetrievalHit[] = [];
  for (const chunk of index.chunks) {
    if (topicFilter && topicFilter.length > 0) {
      const topics = chunk.topics.map((t) => t.toLowerCase());
      if (!topicFilter.some((t) => topics.includes(t))) continue;
    }
    const score = hybridScore(queryVec!, queryTokens, chunk);
    if (score < minScore) continue;
    scored.push({
      score: Math.round(score * 1000) / 1000,
      excerpt: chunk.excerpt,
      heading: chunk.heading,
      chunkId: chunk.chunkId,
      documentId: chunk.documentId,
      title: chunk.title,
      sourceName: chunk.sourceName,
      sourceUrl: chunk.sourceUrl,
      retrieved: chunk.retrieved,
      topics: chunk.topics,
    });
  }

  scored.sort((a, b) => b.score - a.score);
  const hits = scored.slice(0, topK);
  return {
    query: trimmed,
    embedder: index.embedder,
    hits,
    sources: uniqueSources(hits),
    note: hits.length === 0 ? "No passage met the similarity threshold. Do not invent an answer." : undefined,
  };
}
