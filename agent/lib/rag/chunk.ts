import type { ChunkOptions, KnowledgeChunk, KnowledgeDocument } from "./types";

const DEFAULT_MAX = 900;
const DEFAULT_OVERLAP = 120;

function excerptOf(text: string, max = 420): string {
  const compact = text.replace(/\s+/g, " ").trim();
  if (compact.length <= max) return compact;
  return `${compact.slice(0, max).trimEnd()}…`;
}

function splitSentences(text: string): string[] {
  const parts = text.split(/(?<=[.!?])\s+(?=[A-Z0-9“"'])/);
  return parts.map((p) => p.trim()).filter(Boolean);
}

function windowed(text: string, maxChars: number, overlapChars: number): string[] {
  if (text.length <= maxChars) return [text];
  const sentences = splitSentences(text);
  const blocks: string[] = [];
  let current = "";
  for (const sentence of sentences) {
    if (!current) {
      current = sentence;
      continue;
    }
    if (current.length + 1 + sentence.length <= maxChars) {
      current = `${current} ${sentence}`;
      continue;
    }
    blocks.push(current);
    const overlap = current.slice(Math.max(0, current.length - overlapChars)).trim();
    current = overlap ? `${overlap} ${sentence}` : sentence;
  }
  if (current) blocks.push(current);
  return blocks;
}

type Section = { heading: string; body: string };

function sectionsOf(body: string): Section[] {
  const lines = body.split(/\r?\n/);
  const sections: Section[] = [];
  let heading = "";
  let buf: string[] = [];
  const flush = () => {
    const text = buf.join("\n").trim();
    if (text) sections.push({ heading, body: text });
    buf = [];
  };
  for (const line of lines) {
    const h = line.match(/^#{1,3}\s+(.+)$/);
    if (h) {
      flush();
      heading = h[1]!.trim();
      continue;
    }
    buf.push(line);
  }
  flush();
  return sections;
}

export function chunkDocument(doc: KnowledgeDocument, options: ChunkOptions = {}): KnowledgeChunk[] {
  const maxChars = options.maxChars ?? DEFAULT_MAX;
  const overlapChars = options.overlapChars ?? DEFAULT_OVERLAP;
  const chunks: KnowledgeChunk[] = [];
  let i = 0;
  for (const section of sectionsOf(doc.body)) {
    const pieces = windowed(section.body, maxChars, overlapChars);
    for (const piece of pieces) {
      const heading = section.heading;
      const text = [doc.title, heading, piece].filter(Boolean).join("\n\n");
      chunks.push({
        chunkId: `${doc.id}:${i}`,
        documentId: doc.id,
        title: doc.title,
        sourceName: doc.sourceName,
        sourceUrl: doc.sourceUrl,
        retrieved: doc.retrieved,
        topics: doc.topics,
        heading,
        text,
        excerpt: excerptOf(piece),
      });
      i += 1;
    }
  }
  return chunks;
}

export function chunkDocuments(docs: KnowledgeDocument[], options?: ChunkOptions): KnowledgeChunk[] {
  return docs.flatMap((doc) => chunkDocument(doc, options));
}
