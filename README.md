# QuoteWise

An [eve](https://eve.dev) agent that turns a pile of messy supplier quotes into a buying decision a small business owner can trust. Built for the "Quote Chaos Agent" hackathon problem.

> Status: in progress. See [BUILD_LOG.md](BUILD_LOG.md).

## What works so far

Pipeline: supplier text → extraction (model) → validation → saved to SQLite → landed cost → questions → comparison. Only extraction uses a model; everything after it is deterministic code, and comparing saved quotes never calls the model.

Prices: the figure and its basis (per piece, per kg, or a lump sum for a stated quantity) are separate facts, each with the supplier's words. A basis the words don't state stays unknown, is never assumed to be per piece, and the price is not costed until the supplier says. Conditional prices are costed only as estimates. Alternative offers keep their own condition and price and are never costed.

- `extract_quotation` tool: one supplier message → a structured quotation, **saved to the database**, failed attempts included. Rules for English and Hinglish check the model's answer against the supplier's words, and correct or reject what the words don't support:
  - facts the quote doesn't state stay unknown;
  - approximate or interpreted wording is marked estimated;
  - conditional offers are kept apart from the main quote;
  - contradictions are kept as conflicts, not resolved.

  It returns `supplierId`, `procurementId`, `quotationId`, `messageId` and `action`, plus the quotation with its evidence, unknowns, offers, corrections and questions, and the landed cost when a requirement is known. See [Suppliers, orders and revisions](#suppliers-orders-and-revisions).
- `calculate_landed_cost` tool: the landed cost for the quantity needed (goods, GST, freight), split into confirmed, estimated and unknown, with MOQ, spec, delivery, payment and validity flags.
- `compare_suppliers` tool: compares each supplier's current (effective) **saved** quotation with every revision applied, recalculated for the requirement. Optional inputs:
  - `procurementId`: one buying need only; its requirement is used when none is given;
  - `supplierIds`, or `suppliers` by name (a name can match several suppliers; unmatched names come back in `notFound`).

  It recalculates costs, clarification questions and a comparison grouped by how complete each cost is. It never calls the model, and it is not a recommendation.
- Database (`agent/lib/store/`, SQLite through Node's built-in `node:sqlite`; schema version 3, migrated automatically when opened):
  - suppliers, with their verified and unverified contacts;
  - procurements;
  - quotations, with fact, offer and note projections;
  - an append-only message history;
  - the buyer's own GSTINs.

  Each tool call opens the database file and closes it again.

Agent instructions (`agent/instructions.md`):
- extract each message once and report the `action`;
- pass `supplierId` / `procurementId` on later messages;
- ask the buyer whenever the tool returns `needsClarification`, then call again with the same text and the answer;
- compare saved quotes without extracting them again;
- never invent details, and label every cost confirmed, estimated or unknown.

Not yet:
- a passing live run on all six quotes;
- a live conversation using the tools;
- follow-up messages to suppliers;
- PDF, photo or voice input;
- **RAG**: no retrieval or embeddings in this branch.

## Suppliers, orders and revisions

**Supplier identity** (`agent/lib/store/identity.ts`). A name alone never identifies a supplier: two businesses can share one. The evidence, strongest first:
1. **The supplier's GSTIN**, checked for format and check character.
2. **A verified phone or email.**
3. **A verified business address together with the same supplier name.** An address alone never identifies anyone.
4. **An explicit reference**: a `supplierId` or `quotationId` from an earlier result, or `newSupplier: true` when the buyer confirms it is a different business.

How the evidence is weighed:
- A different GSTIN, or a different verified address, means a different supplier. A different phone number doesn't rule a supplier out.
- Evidence pointing at two suppliers is a `conflict`.
- A supplier with no GSTIN and no verified contact or address is `provisionalSupplier: true`.

**Verified contacts.** A phone, email or address is verified only when:
- the tool is called with `contactsConfirmedByBuyer: true`, meaning the buyer typed or confirmed the details; or
- trusted code passes `verifiedBy: "channel"`, the platform's own sender details. Only `extractOnce` callers can do this; the tool cannot.

Unverified details, such as a number read from the quote, are stored as `unconfirmed_input` notes. They are never matched on: at most they make the identity ambiguous, so the buyer is asked. Contacts saved before schema version 3 count as unverified.

**Buyer vs supplier GSTIN.** The buyer's GSTIN is never taken as a supplier's. It is recognised in three ways: it is on record, it is passed in `buyerGstin` (which records it), or the quote labels it ("your GSTIN", "bill to", "consignee"…).
- Given as `supplierGstin`, the buyer's GSTIN is refused (`invalid`).
- A GSTIN in the quote is used as the supplier's when it is labelled as theirs ("our GSTIN"…). An unlabelled one is used only if a saved supplier already has it, or if the buyer's GSTIN is on record.
- Otherwise the tool asks (`gstin_unclear`). Labels come from keywords within 40 characters before the GSTIN.

**Procurements (buying needs).** Each supplier has one effective quotation per procurement.
- An explicit `procurementId`, or a `quotationId`'s own procurement, selects one.
- A `requirement` alone creates a procurement only when none has exactly that requirement. Otherwise the tool asks (`procurement_unclear`, with `procurementCandidates`), because the same requirement can be a different order.
- `newProcurement: true` starts a separate order.

**Revisions** (`agent/lib/quote/merge-update.ts`). A message from a supplier that already has an effective quotation in the procurement updates it in place (same id):
- Only what the message states changes. Every other fact keeps its value, status and original evidence.
- Terms the supplier withdraws or makes unclear become unknown, with the supplier's words in a note.
- A new price never borrows the old price's unit.
- A message that says it replaces the earlier quote replaces it (`replaced`).
- A **complete** new quote that doesn't say so is held as `needs_confirmation`. "Complete" means the price plus at least 3 other facts. It is held when the old quote has terms the new one leaves out (`omittedTerms`). The buyer answers `revisionMode: "replace"` or `"merge"`.
- A revision that cannot be read is `not_applied`, and the quotation stays as it was.

**History and clarification.** Every incoming message is appended to `quotation_messages`, which can't be updated or deleted. Each entry has:
- the text, channel and time it arrived;
- the evidence given with it;
- its own extraction or failure, and its revision signals;
- the action and what changed;
- the eve session, turn and call ids.

A message the tool cannot apply yet is stored as `unresolved`, with no supplier unless it is certain and no quotation. That happens when the sender, GSTIN or procurement is unclear, or the evidence is invalid. The tool returns `needsClarification` with the `reason`, `message`, candidates and `messageId`. When it is called again with the same text and the buyer's answer:
- a message that was already read is applied from its stored extraction, with no second model call;
- the new entry points to the pending one (`resolvesMessageId`);
- asking the same question again in the same turn doesn't add a second entry.

**Duplicate extraction protection** (`agent/lib/extract-once.ts`). The same message means the same supplier and the same text, ignoring surrounding whitespace. It is not extracted again when:
- it is being extracted right now (`in_progress`; concurrent calls share one model call, within one process);
- it was handled in the same eve turn (`same_turn`; a failure is not retried automatically);
- it was extracted successfully in the last 15 minutes (`recently_saved`).

What a duplicate returns, and what isn't one:
- A duplicate returns `duplicate: true`, `originalQuotationId`, `originalMessageId` and a `note`, with costs recalculated for the current requirement.
- Only applied messages count. Pending ones are answered, not deduplicated.
- Changed text is a new message.
- A retry the buyer asks for in a later turn, with `supplierId`, is extracted again.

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
- Identity and revisions are tested offline only: 316 scripted tests, network blocked. No live model has filled the revision keys (`withdrawn`, `replacement_words`) yet.
- Whose GSTIN a quote shows is decided from keywords near it. Unusual wording is treated as unlabelled, and the tool then asks.
- "Verified" for a contact rests on the agent setting `contactsConfirmedByBuyer` truthfully. The tool can't check the buyer really confirmed it.
- Some protection is per process: in-flight sharing of concurrent duplicate calls. Two first quotes arriving at once for the same new requirement could create two procurements.
- A quotation saved without a requirement (no procurement) is not attached to a procurement later.
- RAG is not integrated in this branch.
