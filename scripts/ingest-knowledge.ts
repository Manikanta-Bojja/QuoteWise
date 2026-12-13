/**
 * Ingest the curated knowledge directory, build the vector index, and run a few
 * sample queries. Uses the hashed embedder unless QUOTEWISE_RAG_EMBEDDINGS=google.
 *
 *   npx tsx scripts/ingest-knowledge.ts
 *   npx tsx scripts/ingest-knowledge.ts "what is 3-ply"
 */
import { chunkDocuments, loadKnowledgeDir, retrieveKnowledge } from "../agent/lib/rag";
import { hashedEmbedder } from "../agent/lib/rag/embeddings";
import { buildIndex } from "../agent/lib/rag/store";

const samples = [
  "What is the difference between 3-ply and 5-ply corrugated boxes?",
  "GST extra or inclusive on a quotation",
  "ex-works versus door delivery freight",
  "MOQ is 1000 but I only need 500 boxes",
  "How do I check a supplier GSTIN?",
];

const extra = process.argv.slice(2).filter((a) => !a.startsWith("-"));
const queries = extra.length > 0 ? extra : samples;

const docs = loadKnowledgeDir();
const chunks = chunkDocuments(docs);
const index = await buildIndex(chunks, hashedEmbedder);

console.log(`Documents: ${docs.length}`);
for (const d of docs) {
  console.log(`  - ${d.id}  ←  ${d.sourceName}`);
  console.log(`    ${d.sourceUrl}`);
}
console.log(`Chunks: ${chunks.length}`);
console.log(`Embedder: ${index.embedder} (${index.dimensions} dimensions)`);
console.log("");

for (const query of queries) {
  const result = await retrieveKnowledge(query, { index, embedder: hashedEmbedder });
  console.log(`Q: ${query}`);
  if (result.hits.length === 0) {
    console.log(`  (no hits) ${result.note ?? ""}`);
    continue;
  }
  for (const hit of result.hits) {
    console.log(`  [${hit.score}] ${hit.title} / ${hit.heading}`);
    console.log(`      ${hit.sourceUrl}`);
    console.log(`      ${hit.excerpt.slice(0, 180)}…`);
  }
  console.log("");
}
