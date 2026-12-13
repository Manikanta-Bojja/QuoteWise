/**
 * Procurement knowledge retrieval (RAG). Independent of quotation extraction,
 * landed-cost maths and supplier comparison.
 */
export { chunkDocument, chunkDocuments } from "./chunk";
export {
  BUNDLED_KNOWLEDGE_SOURCE,
  defaultKnowledgeDir,
  inNitroRuntime,
  KNOWLEDGE_ASSET_BASE,
  KNOWLEDGE_ASSET_PREFIX,
  type KnowledgeAssetStorage,
  knowledgeSource,
  loadBundledKnowledge,
  loadKnowledge,
  loadKnowledgeDir,
  parseMarkdownDocument,
} from "./documents";
export { cosine, embedderFromEnv, googleEmbedder, hashedEmbedder, hashedVector, tokenize } from "./embeddings";
export { retrieveKnowledge, ensureIndex, DEFAULT_MIN_SCORE, DEFAULT_TOP_K } from "./retrieve";
export { buildIndex, clearIndexCache } from "./store";
export type {
  ChunkOptions,
  Embedder,
  EmbeddedChunk,
  KnowledgeChunk,
  KnowledgeDocument,
  RetrievalHit,
  RetrievalResult,
  RetrieveOptions,
  SourceRef,
  VectorIndex,
} from "./types";
