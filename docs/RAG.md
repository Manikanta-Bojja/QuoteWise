# QuoteWise RAG subsystem

Procurement knowledge retrieval for the QuoteWise eve agent. It is a **separate module**: it does not read or write quotation extraction, the domain schema, landed-cost maths, or supplier comparison.

## What it does

1. Loads curated markdown under `agent/knowledge/` (each file has source name + URL in frontmatter).
2. Splits on headings, then into overlapping character windows.
3. Embeds each chunk as a vector and stores the index in memory (process cache).
4. Retrieves the nearest passages for a question (cosine similarity plus lexical overlap).
5. Returns **excerpts and citations** on every hit.
6. Exposes the same function as the eve tool `lookup_procurement_knowledge`.

## Layout

```
agent/knowledge/                 curated notes + SOURCES.md bibliography
agent/lib/rag/                   ingest, chunk, embed, store, retrieve
agent/tools/lookup_procurement_knowledge.ts
scripts/ingest-knowledge.ts      print corpus stats and sample queries
tests/rag/                       independent vitest coverage
```

## Embeddings and storage

| Mode | When | How |
| --- | --- | --- |
| `hashed-v1` (default) | tests, `npm test`, offline demo | 256-d feature hashing of unigrams/bigrams. No extra service. |
| Google `gemini-embedding-001` | `QUOTEWISE_RAG_EMBEDDINGS=google` and `GOOGLE_GENERATIVE_AI_API_KEY` | AI SDK `embedMany` via `google.embedding()`. |

There is **no external vector database**. Vectors live in process memory after the first ingest. Restarting the agent rebuilds the index (the corpus is small). This keeps the hackathon bundle free of Chroma/Pinecone credentials.

Hybrid score: `0.55 * cosine + 0.45 * token overlap`, so keyword questions still hit the right note when hashing is coarse.

## Setup

```bash
npm install
# hashed retrieval needs no extra env
npm test                 # includes tests/rag
npx tsx scripts/ingest-knowledge.ts
```

Optional Google embeddings (same Studio key as the rest of QuoteWise):

```bash
# .env.local
GOOGLE_GENERATIVE_AI_API_KEY=...
QUOTEWISE_RAG_EMBEDDINGS=google
```

## Eve tool

Filename is the tool name: `lookup_procurement_knowledge`.

Input: `{ query, topK?, topics? }`  
Output: `{ query, embedder, hits[], sources[], note? }`

Each hit includes `excerpt`, `title`, `sourceName`, `sourceUrl`, `chunkId`, `score`.

The agent should **not** answer specification or tax-term questions from memory when this tool returns no hits.

## Calling from code

```ts
import { retrieveKnowledge } from "../lib/rag";

const result = await retrieveKnowledge("GST extra vs inclusive");
// result.hits[0].excerpt, result.sources[0].sourceUrl
```

Pass `{ embedder, knowledgeDir, index }` in tests to stay offline and isolated.

## Knowledge boundaries

- Notes are **summaries of cited public sources**, not legal or tax advice.
- GST **rates** are not frozen in the corpus; the GST note tells the buyer to confirm the live schedule.
- Indian "3-ply" / "5-ply" is mapped to single-wall / double-wall as used by FEFCO and trade; mill flute millimetres are **not** invented.

See `agent/knowledge/SOURCES.md`.

## Limitations

- Default embeddings are lexical-ish hashing, not a large embedding model. Enough for this corpus; weaker on paraphrases. Switch to Google embeddings for better semantics.
- No PDF/OCR ingest. New knowledge is markdown with frontmatter.
- Index is per-process, not shared across serverless isolates (rebuild on cold start).
- Retrieval is not a recommendation and does not compute landed cost.
- Hinglish queries work when they share English terms (GST, ply, MOQ, freight); there is no separate Hindi index.
