# QuoteWise

An [eve](https://eve.dev) agent that turns a pile of messy supplier quotes into a buying decision a small business owner can trust. Built for the "Quote Chaos Agent" hackathon problem.

> Status: in progress. See [BUILD_LOG.md](BUILD_LOG.md).

## What works so far

Pipeline: supplier text → extraction (model) → validation → landed cost → questions → comparison. Only extraction uses a model; everything after it is deterministic code.

- `extract_quotation` tool: plain-text quote → structured quotation. Unstated fields stay unknown. Approximate or interpreted wording is marked estimated. Conditional offers are kept apart from the main quote. Contradictions are kept as conflicts, not resolved. Rules (English + Hinglish) check the model's answer against the supplier's words and correct or reject what the words don't support.
- `calculate_landed_cost` tool: landed cost for the quantity needed (goods, GST, freight), split into confirmed, estimated and unknown, with MOQ, spec, delivery, payment and validity flags.
- `compare_suppliers` tool: per-supplier costs and clarification questions, and a comparison grouped by how complete each cost is. It is not a recommendation.
- `lookup_procurement_knowledge` tool: semantic retrieval over a small, cited procurement knowledge base (corrugated ply/GSM, GST on quotes, freight wording, MOQ/payment/validity, supplier checks). Every hit includes an excerpt and a source URL. See [docs/RAG.md](docs/RAG.md).

Not yet: a passing live run on all six quotes, recommendations, follow-up messages, PDF/photo/voice input.

## Model

One model for agent conversations and quotation extraction: `gemma-4-26b-a4b-it` on Google's Gemini API, called directly with `@ai-sdk/google` (configured in `agent/lib/model.ts`). Get a key at Google AI Studio (aistudio.google.com).

How extraction talks to the model:
1. The model fills a small **flat** JSON object (`agent/lib/quote/model-schema.ts`), not our nested domain schema. Google rejects any JSON schema for this model's constrained output, so we use JSON mode: no schema is sent, the key list is in the prompt, and the reply is checked locally with Zod.
2. Format slips are repaired, and each repair is reported. A key that is absent or invalid becomes "not stated"; it is never guessed.
3. The flat answer is mapped into the domain quotation (`map-model-output.ts`). The existing grounding and validation rules then check every value against the supplier's words.
4. Google rate limits are retried with Google's own retry delay and a bounded backoff. A daily quota is reported, not retried. Schema errors (400) are never retried.

## Run

Requires Node 24+.

```bash
npm install
cp .env.example .env.local   # then set GOOGLE_GENERATIVE_AI_API_KEY (Google AI Studio key)
npm run dev                  # opens the eve REPL
npm run typecheck
npm test                     # mocked/scripted tests only; no key needed, no API calls
npm run test:live:smoke      # LIVE: exactly ONE API request, no retry (short Hinglish quote). Run this first.
npm run test:live:six        # LIVE: the six challenge quotes, one call each, in order
npm run test:live:cases      # LIVE: four Hinglish/contradiction cases, one call each
npm run test:live            # LIVE: all of the above, one file at a time (11 calls)
npx tsx scripts/replay-live.ts tests/live/.results/six-suppliers.json   # re-check saved replies, no API calls
npm run demo                 # whole pipeline on the six challenge quotes, SCRIPTED model
npm run demo -- --live       # the same with the real model
npm run ingest-knowledge     # RAG: ingest the knowledge base and print sample retrievals (no API key)
```

Scripted tests and the scripted demo replace the model with hand-written replies. They show the code around the model works. They say nothing about how accurately a real model extracts quotes.

Live tests need `GOOGLE_GENERATIVE_AI_API_KEY`, spend free-tier quota, and take one to two minutes per call. Each request is cancelled if Google has not answered within 240 s; the stage is reported as `timeout`, and it is not retried.

Every request is logged to `tests/live/.results/<name>-<time>.raw.jsonl` (gitignored). A `request_started` line is written just before the request is sent. Then one of these follows, before anything is parsed:
- `response`: the raw text;
- `error`: the HTTP status and body;
- `timeout`.

Each run's result is saved in the same folder, so you can inspect or replay it without calling the API again. `tests/smoke-guard.test.ts` (part of `npm test`, network stubbed) proves that the smoke command makes exactly one request, logs it, and really cancels a hung request. Set `QUOTEWISE_OUTPUT_MODE=schema` to try constrained output on purpose; Gemma 4 rejects it.

## Environment variables

- `GOOGLE_GENERATIVE_AI_API_KEY`: Google AI Studio API key for the Gemini API. Used by the eve agent and by `extract_quotation`. Keep it in `.env.local` (gitignored), never in code.
- `QUOTEWISE_RAG_EMBEDDINGS`: `hashed` (default, offline) or `google` (`gemini-embedding-001` with the same Studio key). See [docs/RAG.md](docs/RAG.md).

## Known limitations

- Live status: connectivity and one short Hinglish extraction are verified, with the model's earlier key names; the current key names (`weight`, `size`, `delivery`, `validity`) have not been sent to the real model yet. The six challenge quotes have not yet passed live (first run failed on JSON format, since fixed locally; second run interrupted). Tool calling in a live conversation is unverified. Extraction accuracy is not measured.
- Gemma 4 rejects constrained JSON output ("too many states for serving"), so JSON mode with local checks is used. It does not always follow the requested shape; garbled fields become unknown.
- Live calls take about 100 s each.
- Validation recognises the phrases in `agent/lib/quote/validation/lexicon.ts`. Other wording is not recognised, and negation ("GST not included") is not handled.
- Conflict detection covers GST, freight, per-box rate and delivery time.
