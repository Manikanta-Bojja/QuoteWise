# QuoteWise RAG subsystem

Procurement knowledge retrieval for the QuoteWise eve agent. It is a **separate module**: it does not read or write quotation extraction, the domain schema, landed-cost maths, or supplier comparison.

## What it does

1. Loads curated markdown from `assets/knowledge/` (each file has source name + URL in frontmatter). In a built server the files come from the bundle, not the disk (see [Deployment](#deployment-how-the-notes-ship)).
2. Splits on headings, then into overlapping character windows.
3. Embeds each chunk as a vector and stores the index in memory (process cache).
4. Retrieves the nearest passages for a question (cosine similarity plus lexical overlap).
5. Returns **excerpts and citations** on every hit.
6. Exposes the same function as the eve tool `lookup_procurement_knowledge`.

## Layout

```
assets/knowledge/                curated notes + SOURCES.md bibliography (private Nitro server assets)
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

Hybrid score: `0.4 * cosine + 0.3 * overlap with the chunk text + 0.3 * overlap with title, heading and topics`, so keyword questions still hit the right note when hashing is coarse. Hits below 0.12 are dropped.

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

## Deployment: how the notes ship

The notes are bundled into the built server as **private Nitro server assets**, so a deployment that contains only `.output` can answer lookups.

- **Why `assets/knowledge/`.** eve 1.11 builds the Nitro config itself and has no setting for Nitro's `serverAssets`. Nitro always adds one default server-asset folder, `{ baseName: "server", dir: <rootDir>/assets }`, and eve sets `rootDir` to the project root. So `assets/` is the supported place for private server files under eve, and the notes live in `assets/knowledge/`.
- **What `eve build` does with them.** Each file becomes a module in `.output/server/_virtual/` (for example `gst-for-quotations.md.mjs`, the text as a string), listed in `.output/server/_chunks/storage.mjs` under the key `server:knowledge:<file>.md`. That storage is mounted at `assets`, so server code reads it with `useStorage("assets:server")` from `nitro/storage`, keys `knowledge:<file>.md`. No `.md` file is copied into `.output`.
- **Not public.** eve builds with `publicAssets: []`; only a `public/` folder is served over HTTP. Server assets are reachable only through server code.
- **How the loader picks a source** (`loadKnowledge` in `agent/lib/rag/documents.ts`):
  1. an explicit `knowledgeDir` is read from disk (test fixtures);
  2. inside a Nitro server (`globalThis.__nitro__` is set: a built `.output`, `eve start`, `eve dev`) the bundled assets are read through `useStorage("assets:server")`;
  3. elsewhere (vitest, `tsx` scripts) `assets/knowledge/` is read from disk, found relative to the module file, never through `process.cwd()`.

  Sources 2 and 3 yield the same files, parsing and order; the index cache key names the source.
- **Runtime dependency.** Nitro's storage runtime imports `unstorage`, which Nitro bundles into `.output/server/_libs/unstorage.mjs`. It is a direct dependency (`unstorage@^2.0.0-beta.0`, the version Nitro asks for) because Nitro does not install it itself.
- **Changing the notes** needs a rebuild: the built server reads only what was bundled.

## Knowledge boundaries

- Notes are **summaries of cited public sources**, not legal or tax advice.
- GST **rates** are not frozen in the corpus; the GST note tells the buyer to confirm the live schedule.
- Indian "3-ply" / "5-ply" is mapped to single-wall / double-wall as used by FEFCO and trade; mill flute millimetres are **not** invented.

See `assets/knowledge/SOURCES.md`.

## Limitations

- Default embeddings are lexical-ish hashing, not a large embedding model. Enough for this corpus; weaker on paraphrases. Switch to Google embeddings for better semantics.
- No PDF/OCR ingest. New knowledge is markdown with frontmatter.
- Index is per-process, not shared across serverless isolates (rebuild on cold start).
- Retrieval is not a recommendation and does not compute landed cost.
- Hinglish queries work when they share English terms (GST, ply, MOQ, freight); there is no separate Hindi index.
