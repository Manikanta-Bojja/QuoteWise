/** A curated knowledge file after frontmatter is parsed. */
export type KnowledgeDocument = {
  id: string;
  title: string;
  topics: string[];
  sourceName: string;
  sourceUrl: string;
  retrieved: string;
  fileName: string;
  body: string;
};

export type ChunkOptions = {
  /** Target maximum characters per chunk (heading + body). */
  maxChars?: number;
  /** Overlap in characters when a section is split. */
  overlapChars?: number;
};

export type KnowledgeChunk = {
  chunkId: string;
  documentId: string;
  title: string;
  sourceName: string;
  sourceUrl: string;
  retrieved: string;
  topics: string[];
  heading: string;
  text: string;
  excerpt: string;
};

export type EmbeddedChunk = KnowledgeChunk & {
  vector: number[];
};

export type VectorIndex = {
  embedder: string;
  dimensions: number;
  chunks: EmbeddedChunk[];
};

export type Embedder = {
  id: string;
  embed(texts: string[]): Promise<number[][]>;
};

export type RetrieveOptions = {
  topK?: number;
  minScore?: number;
  topics?: string[];
  embedder?: Embedder;
  index?: VectorIndex;
  knowledgeDir?: string;
};

export type RetrievalHit = {
  score: number;
  excerpt: string;
  heading: string;
  chunkId: string;
  documentId: string;
  title: string;
  sourceName: string;
  sourceUrl: string;
  retrieved: string;
  topics: string[];
};

export type SourceRef = {
  documentId: string;
  title: string;
  sourceName: string;
  sourceUrl: string;
  retrieved: string;
};

export type RetrievalResult = {
  query: string;
  embedder: string;
  hits: RetrievalHit[];
  sources: SourceRef[];
  note?: string;
};
