# QuoteWise

An [eve](https://eve.dev) agent that turns a pile of messy supplier quotes into a buying decision a small business owner can trust. Built for the "Quote Chaos Agent" hackathon problem.

> Status: in progress. See [BUILD_LOG.md](BUILD_LOG.md).

## What works so far

Pipeline: supplier text → extraction (model) → validation → saved to SQLite → landed cost → questions → comparison. Only extraction uses a model; everything after it is deterministic code, and comparing saved quotes never calls the model.

Prices: the figure and its basis (per piece, per kg, or a lump sum for a stated quantity) are separate facts, each with the supplier's words. A basis the words don't state stays unknown, is never assumed to be per piece, and the price is not costed until the supplier says. Conditional prices are costed only as estimates. Alternative offers keep their own condition and price and are never costed.

- `extract_quotation` tool: plain-text quote → structured quotation, **saved to the database** (failed attempts too). Returns the quotation id, supplier, status, the quotation with its evidence and uncertainty, what is unknown, offers, corrections and questions (plus the landed cost when a requirement is given). Unstated fields stay unknown. Approximate or interpreted wording is marked estimated. Conditional offers are kept apart from the main quote. Contradictions are kept as conflicts, not resolved. Rules (English + Hinglish) check the model's answer against the supplier's words and correct or reject what the words don't support. The same quote is never extracted twice by accident: if it is being extracted, was handled in the same eve turn, or was extracted in the last 15 minutes, the tool returns the saved record with `duplicate: true` and its `originalQuotationId` (costs recalculated for the current requirement). Corrected text, or a retry the buyer asks for in a later message, is always extracted afresh.
- Supplier identity: a supplier is matched by GSTIN, then a verified phone or email, then a verified address with the name, then an explicit `supplierId` / `quotationId`. A name alone never merges two suppliers: if it is unclear who sent a message, the tool asks (`needsClarification`) and saves nothing. Results carry `supplierId` and `procurementId` (one buying need).
- Revised quotations: each supplier has one current (effective) quotation per procurement. A revision ("revised rate ₹15", "delivery now 7 days") updates it in place (`action: "updated"`, same id), changing only what it states and keeping every other fact with its original evidence; withdrawn or unclear terms become unknown; a failed revision (`not_applied`) leaves it unchanged. Every incoming message is kept in an append-only history (`quotation_messages`).
- `calculate_landed_cost` tool: landed cost for the quantity needed (goods, GST, freight), split into confirmed, estimated and unknown, with MOQ, spec, delivery, payment and validity flags.
- `compare_suppliers` tool: reads each supplier's current (effective) **saved** quotation, optionally for one procurement (or only the named suppliers) and recalculates per-supplier costs, clarification questions and a comparison grouped by how complete each cost is, for the requirement given. It never calls the model. It is not a recommendation.
- Database (`agent/lib/store/`, SQLite through Node's built-in `node:sqlite`): stores each supplier's original text, the structured quotation (or the extraction failure), validation issues and timestamps. `agent/lib/saved-analysis.ts` extracts once and saves (`extractAndSave`), and reruns landed cost, questions and comparison from stored quotations with no model call (`analyseSaved`, `compareLatestSaved`). The `extract_quotation` and `compare_suppliers` tools use it; each tool call opens the database file and closes it again.

Agent instructions (`agent/instructions.md`): extract and save each new quote once, report saved or failed, compare saved quotes without re-extracting, ask for the quantity when missing, never invent details, label every cost confirmed, estimated or unknown, and explain why a supplier is suggested or excluded.

Not yet: a passing live run on all six quotes, a live conversation using the tools, follow-up messages, PDF/photo/voice input.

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
npm run test:live:sharma     # LIVE: Sharma's quote only, exactly ONE request, no retry
npm run test:live            # LIVE: all of the above, one file at a time (12 calls)
npx tsx scripts/replay-live.ts tests/live/.results/six-suppliers.json   # re-check saved replies, no API calls
npm run demo                 # whole pipeline on the six challenge quotes, SCRIPTED model
npm run demo -- --live       # the same with the real model
npm run demo:saved           # SCRIPTED, no network: the eve tools extract + save six quotes, then compare from SQLite (0 model calls)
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
- `QUOTEWISE_DB_PATH` (optional): the SQLite database file. Default `.quotewise/quotewise.db` (gitignored).
- `QUOTEWISE_LOG_DIR` (optional): where `extract_quotation` writes its request log, one JSONL line per model attempt event (`request_started`, `response_received`, `request_error`, `request_timeout`, `extraction_saved` with the quotation id, `duplicate_reused`). Default `.quotewise/logs/` (gitignored). No keys, prompts, quote text or replies are logged.

## Known limitations

- **Live status:** one short Hinglish extraction passed, with the model's earlier key names. The current reply format (renamed keys, `price_condition`, structured `other_offers`) has **not** been answered by the real model: the three attempts since got two 503s and one timeout. The six challenge quotes have never passed live. The five real replies from the first six-quote run are replayed offline only. The eve tools and agent instructions are untested in a live conversation. Extraction accuracy is not measured. See the verification table in BUILD_LOG.md.
- The database is one file for everyone, with no separation between buyers or sessions. On Vercel the file would not persist: use a persistent `QUOTEWISE_DB_PATH` (self-hosted) or a hosted database.
- A price's unit is recognised from English/Hinglish cue words only; any other wording leaves it unknown, and the price is not costed.
- Gemma 4 rejects constrained JSON output ("too many states for serving"), so JSON mode with local checks is used. It does not always follow the requested shape; garbled fields become unknown.
- Live calls take about 100 s each.
- Validation recognises the phrases in `agent/lib/quote/validation/lexicon.ts`. Other wording is not recognised, and negation ("GST not included") is not handled.
- Conflict detection covers GST, freight, per-box rate and delivery time.
