# QuoteWise Build Log

## RAG subsystem (branch `feature/rag-subsystem`)

Independent procurement knowledge retrieval. Does **not** change extraction, schema, landed-cost or comparison.

- Curated markdown under `assets/knowledge/` (originally root `knowledge/`; see the bundling entry below) with source frontmatter (FEFCO/ISO/BIS, CGST Act, Incoterms 2020, Indian Contract Act, MSMED Act s.15, GeM/GSTIN).
- `agent/lib/rag/`: load → heading chunk → embeddings → in-memory vectors → hybrid retrieve (cosine + lexical) with excerpt + URL on every hit.
- Default embedder is local feature hashing (no extra dependency, `npm test` stays offline). Optional Google `gemini-embedding-001` via `QUOTEWISE_RAG_EMBEDDINGS=google`.
- Eve tool `lookup_procurement_knowledge` is a thin wrapper, same pattern as the other tools.
- Tests in `tests/rag/` (sample questions + fixture document + boundary check that RAG does not import `lib/quote`).
- Docs: [docs/RAG.md](docs/RAG.md).


## What we are building

QuoteWise is an [eve](https://eve.dev) agent for the hackathon problem "The Quote Chaos Agent". It takes messy supplier quotes (WhatsApp text, email, PDF, handwritten photo, Hinglish voice note, formal quotation) and turns them into a buying decision a small-business buyer can trust.

Persona: Meena, a sweet-shop owner in Jaipur who needs 500 corrugated boxes (3-ply, 10x8x4 in) within three weeks, with six conflicting quotes.

Expected solution:
- Normalise quotes to a comparable landed cost for the quantity actually needed (per piece vs per kg, GST in or out, freight, minimum order, payment terms).
- Spot hidden issues: spec mismatch (5-ply), MOQ above need, vague delivery before a deadline, quote validity, and value-adds like printing or credit.
- Say what is unknown and what to ask each supplier.
- Recommend who to call and what to say, with enough "why" to be trusted. The buyer decides.
- Track follow-ups (unanswered questions, expiring quotes).
- Never send or commit anything to a supplier without the buyer's approval.
- Work in Hinglish and English; maths must be computed by tools, not guessed.

Judged on usefulness, judgement, fit of eve features, creativity, and README clarity. Submission is a zip (without `node_modules`, `.eve`, `.output`, `.env.local`) with a README covering what it does, eve features used, how to run, env var names, and example conversations. Memory and sandbox setup are out of scope.

## Architecture and technology decisions

- Framework: eve 1.11.0 (Vercel, filesystem-first agents; an agent is a directory under `agent/`). Scaffolded with `eve init quotewise --non-interactive`, the documented non-interactive path.
- Language: TypeScript (strict), Zod for tool schemas, `ai` SDK as pulled by the scaffold.
- Model: `gemma-4-26b-a4b-it` on Google's Gemini API (Google AI Studio), called directly through `@ai-sdk/google`; one instance in `agent/lib/model.ts` serves both the eve agent and extraction. Needs `GOOGLE_GENERATIVE_AI_API_KEY`. (Phases 0–3 used the scaffold default `openai/gpt-6-luna-fast` via Vercel AI Gateway; see the model-switch log entry.)
- Channel: default `eve` channel with `localDev()` auth (open on localhost only).
- Runtime: Node >= 24 (scaffold said 26.x; relaxed to `>=24` because the local machine runs 24.14.1 and eve requires >=24).
- Planned eve features (not built): tools for deterministic maths, a skill for procurement red flags, human-in-the-loop approval for outgoing messages, a schedule for follow-ups, evals to prove the comparison is right. We will only add what fits the problem.
- Initially no database, RAG, OCR, or frontend. A SQLite database has since been added for quotations, suppliers, procurements and message history (see the log). RAG was added later as `agent/lib/rag/` (in-memory vectors, not an external database) and merged into `integrate/procurement-rag` (see the integration entry at the end of the log). OCR and a frontend are still not built.
- Money maths lives in plain TypeScript under `agent/lib/` (eve's place for agent-only helpers), independent of the LLM. The eve tool is a thin wrapper, so the same code is unit-tested directly.
- Tests: Vitest (resolves the project's bundler-style imports without extra config).
- Extraction calls the model from code with the AI SDK (`generateText` + `Output.object`), the same pattern eve's docs use for voice-note transcription; it uses the agent's model and credentials. A deterministic validation layer sits after the model, so "never guess" is enforced by code, not only by the prompt.
- Only extraction uses a model. Validation, landed cost, questions and comparison are deterministic and unit-tested.
- Validation is modular (Phase 3): one rule per concern under `agent/lib/quote/validation/rules/`, and all phrases (English + Hinglish) as data in `validation/lexicon.ts`, matched by one ordered-cue matcher. New wording means a lexicon entry, not a new regex.
- Tests are split: `npm test` runs mocked/scripted tests only; `npm run test:live*` runs `tests/live/` against the real model. Scripted tests prove the code around the model, never extraction accuracy.
- The model fills a flat model-facing schema (`model-schema.ts`), separate from the domain schema, in JSON mode with local Zod checks. Google rejects constrained output for Gemma 4 with both our schemas. A strict mapper (`map-model-output.ts`) converts the flat reply into the domain quotation; the validation rules are unchanged.

## Project structure

The project now lives directly in `chaos_agent/` (moved up from `chaos_agent/quotewise/`).

```
chaos_agent/
  agent/
    agent.ts                       model + reasoning config
    instructions.md                system prompt: tool use (extract + save once, compare saved), honesty about costs
    channels/eve.ts                default eve channel + auth
    lib/quote/schema.ts            Zod quotation + requirement schemas
    lib/quote/landed-cost.ts       deterministic landed-cost calculator
    lib/model.ts                   the one model (Gemma 4 on Gemini API) for agent + extraction
    lib/quote/extract.ts           text → quotation (model call, error reporting)
    lib/quote/model-schema.ts      flat schema the model fills; reply preparation (format fixes)
    lib/quote/map-model-output.ts  flat model reply → domain quotation fields (strict)
    lib/quote/retry.ts             Google rate-limit / transient-error retries
    lib/quote/validation/          deterministic checks on extracted quotations
      index.ts                     rule runner (order documented there)
      lexicon.ts                   English/Hinglish cue phrases (data)
      text.ts                      normalising, sentences/clauses, cue matching
      types.ts                     rule interfaces, issue codes, fact paths
      rules/provenance.ts          cited words exist; numbers are written in them
      rules/spec.ts                ply/size written as such, not from a conditional offer
      rules/price.ts               a figure from a conditional clause is not the main price
      rules/basis.ts               price basis (per piece / per kg / lump sum) only when the words say it
      rules/readings.ts            GST incl/extra, freight incl/extra, dispatch/delivery
      rules/certainty.ts           hedged or conditional wording is never confirmed
      rules/conflicts.ts           contradictory statements → unknown + conflict
      rules/notes.ts               ground model notes; add missed ambiguities
      rules/offers.ts              offers and conditions must be in the quote
    lib/quote/clarify.ts           per-supplier clarification questions
    lib/quote/compare.ts           supplier comparison (known / estimated / unknown)
    lib/quote/analyse.ts           pipeline: extract → validate → cost → questions → compare
    lib/store/                     SQLite storage only (node:sqlite): migrations, suppliers, procurements, effective quotations, message history
    lib/store/identity.ts          which supplier sent a message: GSTIN > verified phone/email > address + name > explicit id; never a name alone
    lib/quote/merge-update.ts      a revision merged into the effective quotation (partial updates, withdrawals, replacement)
    lib/saved-analysis.ts          bridge: extractAndSave; analyse/compare saved quotes (no model); tool views
    lib/extraction-log.ts          JSONL request log of extraction model calls (.quotewise/logs/)
    lib/extract-once.ts            one supplier message → identity, procurement, duplicates, extraction, create / update / not applied
    tools/calculate_landed_cost.ts eve tool wrapping the calculator
    tools/extract_quotation.ts     eve tool: one supplier message → new quotation or in-place revision, with history
    tools/compare_suppliers.ts     eve tool: compare the effective quotations, optionally of one procurement (no model call)
    tools/web_search.ts            disableTool(): removes eve's built-in web_search (Gemma rejects Google Search)
    tools/lookup_procurement_knowledge.ts  eve tool: RAG lookup over the knowledge notes (excerpts + source URLs; no quote data)
    lib/rag/                       RAG: load notes, chunk, embed (hashed or Google), in-memory index, hybrid retrieve
  scripts/
    demo-pipeline.ts               end-to-end demo on the six quotes (scripted or --live)
    replay-live.ts                 re-run saved real model replies through local code (no API)
    ingest-knowledge.ts            RAG: build the index from assets/knowledge/ and print sample retrievals (hashed embedder)
    demo-saved.ts                  SCRIPTED: eve tools extract + save six quotes, compare from SQLite
  tests/
    fixtures/challenge-quotes.ts      the six suppliers as structured quotes + Meena's requirement
    fixtures/challenge-quote-texts.ts the six supplier messages as plain text
    fixtures/scripted-replies.ts      hand-written "faithful model" replies (SCRIPTED)
    helpers.ts                        blank draft + validate helper
    fixtures.test.ts                  fixtures agree with the supplier wording
    landed-cost.test.ts               calculator
    extraction.test.ts                extraction mechanics and failures (scripted)
    adversarial.test.ts               misleading model outputs, contradictory quotes (scripted)
    hinglish.test.ts                  Hindi/Hinglish wording cases (scripted)
    pipeline.test.ts                  questions + comparison end to end (scripted)
    model-extraction.test.ts          flat schema, mapping, format fixes, retries (scripted)
    live/live-setup.ts                key loading, retry logging, saving results
    live/smoke.live.test.ts           LIVE: one short Hinglish quote (exactly 1 request, no retry)
    live/smoke-run.ts                 the smoke procedure + checks, shared with smoke-guard
    smoke-guard.test.ts               smoke procedure with fetch stubbed: 1 request, event log, timeout cancel (no network)
    live-replies.test.ts              the five REAL Gemma replies from live run 1, replayed locally (no network)
    fixtures/gemma-live-replies.ts    those replies, copied verbatim from tests/live/.results/six-suppliers.json
    live/six-suppliers.live.test.ts   LIVE: the six challenge quotes (6 calls, in order)
    live/cases.live.test.ts           LIVE: four Hinglish/contradiction cases (4 calls)
    live/six-checks.ts                the six-supplier live checks (no key loading)
    six-checks-guard.test.ts          those live checks run on the scripted pipeline, so they track the domain
    live/sharma.live.test.ts          LIVE: Sharma only (exactly 1 request, no retry)
    live/sharma-run.ts                the Sharma procedure + checks, shared with sharma-guard
    sharma-guard.test.ts              Sharma procedure with fetch stubbed (no network)
    pricing-generality.test.ts        synthetic suppliers and pricing conventions (scripted)
    store.test.ts                     SQLite round trips, projections, updates, comparison from the database
    eve-tools.test.ts                 the eve tools on SQLite, fetch stubbed and counted
    extraction-log.test.ts            extraction request logs, network blocked
    duplicate-extraction.test.ts      duplicate protection, incl. the live Kaveri incident replayed; network blocked
    supplier-identity.test.ts         identity, revisions, history, procurements, migration (the 14 milestone scenarios); network blocked
    rag/                              RAG chunking, retrieval, tool and bundled-asset loading tests (hashed embedder, offline)
    live/.results/                    saved live outputs (gitignored)
  assets/knowledge/                RAG notes with source frontmatter; SOURCES.md is the bibliography (not indexed).
                                   Nitro's default private server-assets folder: bundled into .output, never served
  docs/RAG.md                      RAG design notes (from the RAG branch; see the integration entry for where it differs from the code)
  AGENTS.md / CLAUDE.md            eve-provided guidance for coding agents
  BUILD_LOG.md                     this file
  README.md                        short run instructions
  .env.example                     env var names only
  package.json, tsconfig.json, .gitignore, .vercelignore
```

Folders to add when needed: `agent/skills/`, `agent/subagents/`, `agent/schedules/`, `evals/`. Git: branch `main`. Commits: `16fc2d3` checkpoint (all work up to the interrupted run 2), `2322d29` smoke-test safety and response logging, `fa48064` request timeout and request-start logging, `bf65b02` hardening, semantic audit, price model, SQLite storage and eve tools.

## Setup commands

```bash
npm install
cp .env.example .env.local                        # then set GOOGLE_GENERATIVE_AI_API_KEY
npm run typecheck
npm test                                          # mocked/scripted tests only
npm run test:live:smoke                           # LIVE: exactly one request, no retry; run first (needs GOOGLE_GENERATIVE_AI_API_KEY)
npm run test:live:six                             # LIVE: six suppliers, one call each, in order
npm run test:live:cases                           # LIVE: four Hinglish/contradiction cases
npm run test:live:sharma                          # LIVE: Sharma only, exactly one request, no retry
npm run test:live                                 # LIVE: all four files, one at a time (12 calls)
npx tsx scripts/replay-live.ts tests/live/.results/six-suppliers.json   # replay saved replies, no API
npm run demo                                      # pipeline on the six quotes, SCRIPTED model
npm run demo -- --live                            # same with the real model
npm run demo:saved                                # SCRIPTED: eve tools + SQLite, 0 model calls to compare
npm run dev                                       # interactive REPL
npm exec -- eve dev --no-ui                       # headless server at http://127.0.0.1:2000
npx eve info                                      # resolved app info
```

## Verification status: scripted vs live (2026-12-13)

Scripted and mocked checks replace the model or the network. They show that the code around the model behaves; they say **nothing** about how accurately a real model extracts quotes.

| What | Scripted / mocked | Live (real Gemma) |
| --- | --- | --- |
| Calculator, validation, questions, comparison, RAG retrieval | `npm test` 342/342 | n/a (no model involved) |
| Extraction with the flat schema, original key names | yes | **1 short Hinglish quote passed** (smoke run 1, 2026-12-12) |
| Extraction with the current keys and the price model (`price_condition`, object `other_offers`) | yes | **not verified**: smoke 2 got a 503, smoke 3 got no answer in 300 s, the Sharma check got a 503. The unplanned live run of 2026-12-13 (see "Incident") had 2 replies parse (smoke, case `gst-alag`); not reviewed, so not counted |
| Six challenge quotes | yes (faithful scripted replies) | **never passed**. Run 1: five replies, all rejected by the then-strict checks; Nilgiri had a headers timeout. Run 2: interrupted. Those five replies now pass locally as offline replays (`live-replies.test.ts`), which is not a new live run |
| SQLite storage, saved comparison | yes (`store.test.ts`) | n/a (no model involved) |
| eve tools (`extract_quotation` saves, `compare_suppliers` reads) | yes, called directly with `fetch` stubbed (`eve-tools.test.ts`, `demo:saved`) | **one live run** (eve session 24464): first call timed out (record 2), the model's own second call extracted Kaveri in 13.9 s (record 3). Duplicate protection since then: mocked only |
| Agent follows `instructions.md` | no test | **not verified** |

## What is currently working

- `npm run typecheck` passes.
- `eve dev --no-ui` starts and prints `[DEV] ready at http://127.0.0.1:2000`.
- `POST /eve/v1/session` returned `ok: true` with a session id.
- `eve info`: compile ready, 0 errors, 0 warnings, instructions loaded.
- Not verified: an actual model reply, because no `AI_GATEWAY_API_KEY` is configured in this environment.
- Phase 1: quotation schema, landed-cost calculator, `calculate_landed_cost` tool, six fixtures. `npm test`: 21/21 pass. Typecheck clean. `eve info`: 8 tools (7 built-in + ours), 0 diagnostics.
- Not verified: the model calling `calculate_landed_cost` in a live conversation (no model credentials).
- Phase 2: plain-text extraction (`extract_quotation` tool), grounding checks, raw-text fixtures. `npm test`: 46 passed, 6 skipped (live). Typecheck clean. `eve info`: 9 tools, 0 diagnostics.
- Not verified (at Phase 2; superseded below): extraction by a real model. The six live tests are written but have never run (no `AI_GATEWAY_API_KEY`).
- Phase 3: modular semantic validation, conflicts, Hinglish cues, clarification questions, supplier comparison, `compare_suppliers` tool, demo script. `npm test`: 97 passed (6 files). `npm run test:live`: 5 skipped (no key). Typecheck clean. `eve info`: 10 tools, 0 diagnostics. `npm run demo` runs end to end in scripted mode.
- Still not verified (at Phase 3; superseded below): any real-model extraction, and any live agent conversation.
- Model switch: agent and extraction now use `gemma-4-26b-a4b-it` via `@ai-sdk/google`. Typecheck clean; `npm test` 97/97 (mocked); `eve info` compile ready, 10 tools, 0 diagnostics. No live Gemini call made yet (no `GOOGLE_GENERATIVE_AI_API_KEY` configured).
- Gemma 4 compatibility: flat model schema + JSON mode + strict mapping + rate-limit retries. `npm test` 146/146 (mocked). Typecheck clean. Live: connectivity and one short Hinglish extraction verified (smoke test passed). The six-supplier live run has NOT passed (run 1 failed on format; run 2 interrupted). See the log entry below.
- Smoke safety (no API calls made): the smoke test is single-attempt, persists the raw response before parsing, and checks the new key names. Proven against a stubbed `fetch`: one request whether Google answers 200, 429, 503, 400 or the network fails. `npm test` 158/158 (8 files). Typecheck clean.
- Live smoke with the current key names, tried twice: a 503, then no answer within 300 s. Key names still unverified live.
- Request timeout (no API calls made): every extraction request is aborted after 240 s. The raw log gets `request_started` before each request and `response` / `error` / `timeout` after it. Proven against a stubbed `fetch`. `npm test` 164/164 (8 files). Typecheck clean.
- Real-reply hardening (no API calls made): all five saved real Gemma replies (live run 1), which all failed at `schema_validation` before, now go through the local pipeline. Every value kept is backed by the supplier's words; unusable values become unknown per field. `npm test` 193/193 (9 files). Typecheck clean. These are replays of OLD replies, not a new live run.
- Semantic audit of the five real replies (no API calls made): Sharma keeps the quoted ₹12 as text (superseded by the price model below: ₹12 is now an amount with an unknown basis), with no rate and no landed cost. Pinnacle's "+ GST" is confirmed as extra, with no rate. Arya's free delivery stays conditional. Om's "all incl." stays an interpretation. Kaveri's 4–5 days stay traceable. `npm test` 210/210 (9 files). Typecheck clean.
- Price model (no API calls made): a price's amount and basis are now independent facts. An unknown basis is never treated as per piece and blocks costing with a question. Alternative offers are structured (words, condition, own price) and never costed. `npm test` 233/233 (10 files). Typecheck clean. The Sharma fixture's ground truth changed: ₹12 confirmed, basis unknown, so it is no longer costed.
- Live Sharma check of the price model (2026-12-13): ONE request; Google answered 503 "high demand" after 0.9 s. Not retried. No model output, so the new prompt and flat schema are still **unverified live**.
- Database persistence (2026-12-13; no API calls): SQLite through `node:sqlite`, a storage module kept apart from the calculator and the eve tools, and comparison rerun from stored quotations without a model. `npm test` 258/258 (12 files). Typecheck clean. `eve build` OK.
- Hardening (2026-12-13; mocked only, no API calls):
  - Unresolved messages are kept in the history.
  - Contacts and addresses identify a supplier only when verified; an address needs the same name too.
  - The buyer's GSTIN is told apart from the supplier's.
  - Complete revised quotes that don't say whether they replace the earlier one are held for confirmation.
  - Identical requirements are never matched to an existing procurement silently.
  - Schema version 3. `npm test` 316/316. Typecheck clean. `eve build` OK. `demo:saved` OK.
- Supplier identity and revised quotations (2026-12-13; mocked only, no API calls):
  - Suppliers are identified by GSTIN, then a verified phone or email, then a verified address with the name, then an explicit supplier or quotation id. A name alone never merges; an ambiguous identity asks the buyer.
  - Each supplier has one effective quotation per procurement (buying need). A revision updates it in place, changing only what it states; a failed revision never replaces it.
  - Every message is kept in an append-only history.
  - Schema migration 2 keeps every record and id.
  - `npm test` 310/310 (17 files). Typecheck clean. `eve build` OK. `npm run demo:saved` OK.
- Duplicate protection for `extract_quotation` (2026-12-13; mocked only): an identical quote that is being extracted, was handled in the same eve turn, or was extracted in the last 15 minutes is not extracted again; the call returns `duplicate: true` and the original quotation id. `npm test` 296/296 (16 files). Typecheck clean. `eve build` OK.
- Extraction request logs (2026-12-13; no API calls): `extract_quotation` writes one JSONL line per model attempt event (started / response / error / timeout) and links the extraction to its saved quotation id, under `.quotewise/logs/`. No keys, prompts, quote text or replies are logged. `npm test` 283/283 (15 files). Typecheck clean. `eve build` OK.
- eve `web_search` disabled (2026-12-13; no API calls): Gemma rejected the Google Search tool eve attached to every step, costing one rejected call per step. Only that tool is removed; 9 tools remain, including the three QuoteWise tools. eve's own model retries (up to 5 attempts on a 503) cannot be bounded through public configuration. `npm test` 269/269, typecheck clean, `eve build` OK.
- eve tools on the database (2026-12-13; no API calls): `extract_quotation` extracts and saves, failures included; `compare_suppliers` compares saved quotations with no model call; agent instructions rewritten. `npm test` 268/268 (13 files). Typecheck clean. `eve build` OK. `npm run demo:saved` makes 6 model requests to extract and 0 to compare.

## Pending work and next steps

1. Run `npm run test:live:smoke` (one request), and only if it passes, `npm run test:live:six` once, with the current key names (never tried live). Raw responses land in `tests/live/.results/*.raw.jsonl` as they arrive. Check results with `scripts/replay-live.ts` before calling again. Look into the ~100 s per call. Record real accuracy here.
2. Agent instructions are written (tool use, honesty about costs, recommending vs excluding). Still to do: confirm a live REPL conversation that calls `extract_quotation` once per quote and then `compare_suppliers` without re-extracting, ideally as an eval.
3. Recommendation with reasons on top of the comparison (deadline, MOQ surplus, unknowns), clearly separate from the facts.
4. Follow-up message drafts per supplier from `questions`, with human-in-the-loop approval before anything is sent.
5. Schedules for follow-ups (Pinnacle's unanswered question, 3-day validity); evals; final README with example conversations.

## Log

### Phase 0: Project initialization (2026-12-12)

- Read the hackathon brief (single .docx holding problem statement and requirements).
- Inspected eve: npm package `eve` 1.11.0, CLI `eve init [target] --non-interactive`, bundled docs in `node_modules/eve/docs`.
- Ran `eve init quotewise --non-interactive`.
- Replaced placeholder `agent/instructions.md` with a minimal QuoteWise identity that forbids invented numbers.
- Added `.env.example`, rewrote `README.md`, relaxed `engines.node` to `>=24`.
- `eve dev` auto-installed the optional devDependency `just-bash` (used by eve's built-in shell tooling); left in place.
- Verified typecheck, dev server start, and session creation. Stopped the dev server afterwards.

### Phase 1: Quotation model and landed-cost calculator (2026-12-12)

**Data model** (`agent/lib/quote/schema.ts`). Every uncertain field is a `fact`:
- `confirmed`: the supplier said it outright (optional verbatim `source`).
- `estimated`: approximate ("approx ₹900", "about 0.32 kg") or needs reading ("all incl."). A `note` is required.
- `unknown`: not stated. No value is allowed; Zod strips one if given.

Fields: supplier name and channel; spec (ply, dimensions); quoted quantity; pricing as `per_piece`, `per_kg` (rate + weight per box) or `lump_sum` (total + quantity, needed for Om Cartons); GST (`inclusive`, or `exclusive` with an optional rate, since Pinnacle writes "+ GST" without one); freight (`included` or `extra` amount); MOQ; delivery (`delivery` vs `dispatch`, min/max days); payment terms (advance %, credit days, cash discount %); validity days; inclusions; other offers; open questions. `requirementSchema`: quantity, optional ply, dimensions and deadline in days.

**Calculator** (`agent/lib/quote/landed-cost.ts`), pure, in integer paise:
1. Billed quantity = needed quantity, raised to the MOQ if the MOQ is higher (surplus reported). MOQ unknown → flagged, unless the quote is explicitly for the needed quantity.
2. Unit price: per piece as given; per kg = rate × weight; lump sum = total ÷ quantity, only when it covers exactly the billed quantity. Never scaled.
3. Goods = unit × billed. GST = rate × goods when exclusive, 0 when inclusive, unknown when the treatment or the rate is not stated. Freight as stated, or unknown.
4. Each line takes the worst status of its inputs. Totals: confirmed, estimated, known (= floor when anything is unknown), unknown items, `isComplete`. Cost per needed box = known ÷ needed boxes (so an MOQ surplus shows up in it).
5. Flags (info/warning/blocker), each with a supplier question where one helps: MOQ, unknown price/GST/freight, estimated costs, spec mismatch or unconfirmed, delivery unknown/too late/dispatch only, advance, credit, cash discount (reported separately, not in totals), short or unknown validity, open questions. `unresolved` = the de-duplicated questions.

**Decisions**
- No assumed defaults: no 18% GST where a rate isn't given, no free delivery where it isn't mentioned, no spec where the quote doesn't name one.
- Om's "all incl." is read as GST and delivery included, but kept `estimated` with a note.
- Sharma's ₹12 is read as the 3-ply rate (₹19 is named as 5-ply), kept `estimated`; the 5-ply offer is in `otherOffers`.
- Arya's "free delivery within city limits" is `estimated` included: not stated whether Meena qualifies.
- Nilgiri gives dispatch, not delivery, time.
- Meena's deadline is 21 days ("Diwali is three weeks away").
- Recommendation and ranking are deliberately out of scope.

**Tests** (`tests/landed-cost.test.ts`, 21): exact figures for all six suppliers; lump sum for a different quantity; per-kg without weight; missing price; MOQ at/below/above need (confirmed and estimated); ply mismatch; rotated dimensions; late delivery; paise rounding; question de-duplication; schema rejects an estimate with no note and a negative price; a value on an unknown field is dropped.

**Results for 500 boxes**

| Supplier | Billed | Goods | GST | Freight | Known total | Status | Per needed box |
|---|---|---|---|---|---|---|---|
| Kaveri Packwell | 1000 | ₹14,000 | ₹2,520 | unknown | ₹16,520+ | incomplete | ₹33.04+ |
| Nilgiri Boxes | 500 | ₹6,750 | incl. | ~₹900 | ₹7,650 | estimated | ₹15.30 |
| Arya Corrugators | 500 | ~₹6,720 | ~₹1,209.60 | ~free | ~₹7,929.60 | estimated | ₹15.86 |
| Om Cartons | 500 | ₹6,500 | ~incl. | ~incl. | ₹6,500 | estimated | ₹13.00 |
| Sharma Traders | 500 | ₹6,000 | unknown | unknown | ₹6,000+ | incomplete | ₹12.00+ |
| Pinnacle Pack | 500 | ₹7,500 | rate unknown | unknown | ₹7,500+ | incomplete | ₹15.00+ |

### Phase 2: Plain-text quotation extraction (2026-12-12)

**Pipeline** (`agent/lib/quote/extract.ts`, `extractQuotation(rawText, options)`):
1. Empty text fails at once (`empty_input`).
2. The model fills `quotationFieldsSchema` through AI SDK structured output (`generateText` + `Output.object`, temperature 0), with a system prompt that forbids filling unstated fields and requires verbatim `source` quotes. Default model: `openai/gpt-6-luna-fast`, the agent's own. Optional `supplierName`/`channel` hints override what the model reads.
3. `groundQuotation` (below) corrects the draft and records every change as an issue.
4. The result is validated against `quotationSchema`, with `rawText` kept unchanged.
- Result: `{ ok: true, quotation, issues }`, or `{ ok: false, stage, message, rawText, modelOutput?, validationIssues? }` with stage `empty_input`, `model_call`, `unparseable_output` or `schema_validation`. It never throws. Schema errors carry field paths and the model's raw reply.
- eve tool `extract_quotation` (text, optional supplierName, channel) returns the same result, so failures reach the agent and the user.

**Grounding checks** (`agent/lib/quote/grounding.ts`, no LLM). For every fact that is not `unknown`:
- No `source` → unknown (`MISSING_SOURCE`).
- `source` not in the raw text (after lower-casing and unifying quotes, dashes and spaces) → unknown (`SOURCE_NOT_IN_TEXT`).
- A number in the value not written in the source → unknown (`NUMBER_NOT_IN_SOURCE`). One exception: an exclusive GST rate not in the source is dropped and "GST extra" is kept (Pinnacle's "+ GST").
- Hedge words in the same sentence/line as the source make `confirmed` → `estimated` (`HEDGED_WORDING`): approx, about, around, roughly, lagbhag, ~, at actuals, tentative (approximate); all incl. (interpretation, GST and freight only, so Om's ₹6,500 stays confirmed); depends, subject to (interpretation).
- Ambiguities: the model's are kept if their wording is in the text, otherwise dropped (`AMBIGUITY_NOT_IN_TEXT`). Every hedged sentence the model missed is added with a stock question.
- A supplier name not in the text (and not given as a hint) is reported (`SUPPLIER_NAME_NOT_IN_TEXT`).

**Schema changes**
- Estimated facts now need `basis`: `approximate` (rough figure) or `interpretation` (wording read one way). The calculator treats both as estimated.
- `quotationFieldsSchema` (what the model fills) plus `quotationSchema` = fields + `rawText`. New `ambiguities` list: field, exact wording, question.
- Fixture sources for Arya and Pinnacle now match the plain-text versions word for word.

**Fixtures**: `challenge-quote-texts.ts`. Kaveri, Om and Sharma use the brief's words. Nilgiri, Arya and Pinnacle are described rather than quoted in the brief, so their texts restate only the brief's facts (Nilgiri's P.S. is verbatim). Om's photo and Sharma's voice note are given as text (no OCR or transcription). Pinnacle's unanswered question is Meena's message, not part of the quote, so extraction can't see it.

**Tests** (`tests/extraction.test.ts`, 25, scripted model via `MockLanguageModelV4`):
- All six suppliers: a faithful model reply keeps the raw text and gives exactly the fixture's landed-cost lines and totals.
- Hedged wording becomes ambiguities without help from the model: Om "all incl." and "depends on stock", Nilgiri "at actuals, approx", Arya "about 0.32 kg". Kaveri has none.
- Model mistakes caught: "all incl." as confirmed GST; "depends on stock" turned into 7 days; delivery with no source; "₹900" cited without its "approx"; "0.32 kg" without its "about"; 18% assumed on "+ GST"; invented free delivery; 3-ply claimed for Sharma; an ambiguity quoting words not in the text; a made-up supplier name.
- Failures: empty text (model not called), non-JSON reply, schema-breaking JSON (paths reported), model error, and the prompt carries the raw text and hints.
- `tests/extraction.live.test.ts`: 6 real-model tests asserting what matters per supplier (Om GST, freight and delivery not confirmed; no GST rate for Pinnacle; Sharma ply not confirmed, and so on). Skipped: no key.

**Findings**
- Sharma: the Phase 1 fixture read ₹12 as 3-ply (`estimated`). Under the grounding rule there is no "3" in his words, so extraction makes ply `unknown` and keeps the wording as an ambiguity. The fixture is unchanged (the landed cost is the same); decide whether to align it.

**Known limits**
- Real-model extraction quality is unmeasured until the live tests run.
- The checks test words and numbers, not meaning: a model citing "+ GST" but marking GST inclusive, or calling dispatch "delivery", passes. The live tests target these.
- Hedges are found per sentence/line: "about" in an unrelated part of the same sentence downgrades a fact; a hedge in a different sentence is missed. Conditionals like "agar" (if) are not detected; Sharma's spec question depends on the model listing it.
- Word numbers: only one–ten, fifteen, twenty, thirty, hundred, thousand.
- `ambiguities` are not yet part of the calculator's `unresolved` questions.

### Phase 3: Extraction reliability and supplier comparison (2026-12-12)

**Fixture corrections** (each now passes validation against its text unchanged, enforced by `tests/fixtures.test.ts`):
- Sharma ply: `estimated 3` → `unknown`. His ₹12 rate names no spec; only the ₹19 option names 5-ply.
- Sharma price: `confirmed` → `estimated/interpretation`. "rate 12 rupaye hai" does not say per piece.
- Sharma other offer: `5-ply at ₹19/pc` → his words, `"agar 5-ply chahiye toh 19"`. "/pc" and "₹" were ours.
- Pinnacle credit: `confirmed` → `estimated/interpretation`. "for registered businesses" is a condition Meena may not meet.
- Effect on costs: Sharma's goods (₹6,000) and cash saving (₹120) are now estimated, not confirmed. No totals changed.

**Validation rewrite** (`agent/lib/quote/validation/`, replaces `grounding.ts`). Runner order: conflicts (whole text) → per fact: provenance → spec → price → readings → certainty → notes (whole text). A rule that makes a fact unknown stops the rest for it.
- provenance: cited words must exist and contain every number in the value. Optional numbers (GST rate, freight amount, payment percentages) that fail are dropped instead of discarding the fact.
- spec: a ply must be written "<n> ply" (the 4 of "10x8x4" is not 4-ply); a size must look like L×W×H; neither may come from a conditional clause.
- price: a price from a conditional clause ("agar … toh 19", "1000 lene pe …") is never the main price → unknown. A per-piece or per-kg reading needs the unit in the words, else it is downgraded to interpretation.
- readings (one factory, three uses): GST included/extra, freight included/extra, dispatch/delivery. Text clearly says the other reading → corrected, and the old value is kept in the issue. Text says both → unknown. Text says neither → confirmed becomes interpretation. Amounts and rates are never invented when correcting (only a "%" figure from the same clause is used).
- certainty: approximate wording in the sentence → approximate; vague wording ("depends", "dekh lenge"; "all incl." only for GST and freight) → interpretation; a conditional clause → interpretation with the condition in the note.
- conflicts: unconditional statements that cannot both hold (GST included and extra, freight included and extra, two per-box rates, two delivery times) → field unknown and a `conflicts` entry with both statements. Conditional alternatives and dispatch-vs-delivery times are not conflicts.
- notes: the model's ambiguities and conflicts are kept only if their words are in the text. Hedged, vague or conditional sentences it missed are added, each with a kind (approximate / vague / conditional) and a question.
- Lexicon: cue phrases are data. Words are matched in order within 3 tokens, so "GST: 18% extra" matches "gst extra" but "GST included and freight extra" does not read as "freight included" (an earlier unordered matcher did; caught by a test). Hinglish entries include GST alag / ke saath / sahit, bhada / kiraya / transport kharcha alag, bhej denge vs pahunch jayega, lagbhag, dekh lenge, stock pe, agar … toh, lene pe, sirf … ke liye, sab milake.

**Schema**: `ambiguities[].kind`; `conflicts[]` (field, ≥2 verbatim statements, question); freight `extra` amount now optional ("transport alag" with no figure). Calculator: `FREIGHT_AMOUNT_UNKNOWN`; every flag names its `field`; GST no longer gets its own "confirm GST" question when it is only estimated because the goods are (Arya).

**Prompt**: conditional offers go to otherOffers; no unit unless written; contradictions go to conflicts, not a choice; more Hinglish glossary.

**Questions** (`clarify.ts`): conflicts first, then ambiguities quoted back in the supplier's words, then calculator flags. A generic flag question is dropped when the supplier's own wording already covers that field (e.g. Om's "all incl." replaces separate GST and freight questions). Sorted by field (price, GST, freight, MOQ, spec, delivery, payment, validity), and marked when the answer can change the cost.

**Comparison** (`compare.ts`): groups `complete_confirmed` / `complete_estimated` / `incomplete` / `failed`, ordered by known cost per needed box within a group. Keeps confirmed, estimated and unknown amounts apart, lists blockers and terms, and states that it is not a recommendation and that incomplete totals are minimums. Adds a note when an incomplete supplier only looks cheaper.

**Pipeline** (`analyse.ts`): `analyseQuotes(texts)` = extract → validate → cost → questions → compare; a failed extraction stays visible as a `failed` row. Buyer-side open questions (Pinnacle's "5 days?") come from context, not the quote. `analyseStructured(quotations)` backs the new `compare_suppliers` tool.

**Tests**: 97 mocked/scripted, all passing:
- fixtures 7
- calculator 24
- extraction mechanics 13
- adversarial 29: wrong GST, freight and dispatch readings; conditional prices and specs; hidden hedges; borrowed or invented wording; invented conflicts; and seven contradiction / non-contradiction cases.
- Hinglish 14
- pipeline 10

Live: 5 tests in `tests/live/` (six-quote pipeline plus four Hinglish/conflict texts), skipped, never run.

**Demo** (`npm run demo`, scripted model), 500 boxes:

| Supplier | Group | Confirmed | Estimated | Unknown |
|---|---|---|---|---|
| Om Cartons | complete, estimated | ₹6,500 | ₹0 (GST, freight "all incl.") | – |
| Nilgiri Boxes | complete, estimated | ₹6,750 | ₹900 freight | – |
| Arya Corrugators | complete, estimated | ₹0 | ₹7,929.60 | – |
| Sharma Traders | incomplete | ₹0 | ₹6,000 | GST, freight |
| Pinnacle Pack | incomplete | ₹7,500 | ₹0 | GST rate, freight |
| Kaveri Packwell | incomplete (billed 1000) | ₹16,520 | ₹0 | freight |

**Limitations**
- No claim of semantic accuracy: every passing extraction test uses hand-written model replies. Real accuracy is unknown until the live tests run.
- The rules read cue words, not meaning. Wording outside the lexicon is not recognised; a reading with no cue is only downgraded, not checked. Negation ("GST not included") is not handled.
- Sentences are split on line breaks and ". " before a capital, clauses on commas, semicolons, but/lekin/magar. Run-on messages without punctuation give coarse context.
- Conflict detection covers GST, freight, per-box rate and delivery days only. It does not cover MOQ, validity, payment terms, or a per-kg rate against a per-piece rate.
- Unit conversions are rejected: "2 weeks" extracted as 14 days fails the number check and becomes unknown.
- Some questions overlap (Sharma gets a generic "Is this rate for 3-ply?" and the model's "Is the ₹12 rate for 3-ply boxes?").
- Questions are English only. Drafting messages in the buyer's language is later work.

### Model switch: Vercel AI Gateway → Google Gemini API (2026-12-13)

**Why.** The team decided to call Google AI Studio's Gemini API directly instead of routing through Vercel AI Gateway: one provider account and one key, no Gateway in between. The app had never made a live call through the Gateway, so no measured results are lost.

**Model and provider.**
- Model: `gemma-4-26b-a4b-it`.
- Provider: Google Generative AI (Gemini API), via the official AI SDK provider `@ai-sdk/google`.
- `agent/lib/model.ts` holds the single instance, `google("gemma-4-26b-a4b-it")`. `agent/agent.ts` passes it to eve as a model instance, so eve no longer routes through the Gateway. `extractQuotation` uses the same instance by default.
- `agent.ts` sets `modelContextWindowTokens: 256_000`. eve has no Gateway metadata for a direct model and uses this figure to decide when to compact.
- `reasoning: "high"` was removed (provider default). Gemma models don't take Gemini's thinking settings, and sending them risks a rejected request.
- No other provider and no fallback model.

**Dependencies.**
- Added `@ai-sdk/google` 4.0.139. It uses the same `@ai-sdk/provider` 4.0.40 and `@ai-sdk/provider-utils` 5.0.92 as `ai` 7.1.5, so there is one copy of each.
- Nothing removed: `@ai-sdk/gateway` is a dependency of `ai` itself and is no longer used by our code.

**Environment variables.**
- `AI_GATEWAY_API_KEY` → `GOOGLE_GENERATIVE_AI_API_KEY`, in `.env.example`, the live tests, the demo script and the docs.
- The key is read by the provider at request time from the environment or `.env.local`, which is gitignored. It is never in code.

**What changed in code.** `agent/lib/model.ts` (new), `agent/agent.ts`, the default model in `agent/lib/quote/extract.ts`, and the env var name in `scripts/demo-pipeline.ts`, `tests/live/extraction.live.test.ts` and `tests/extraction.test.ts` (an error-message string). Not changed: schema, calculator, validation rules, prompt, tools, architecture.

**Compatibility check** (from the provider source and docs; not yet confirmed by a live call):
- `@ai-sdk/google` does not list Gemma 4 among its known models, but it accepts any model ID. It treats unknown Gemma IDs like Gemma 3:
  - The system prompt is sent as part of the first user message, because Gemma has no `systemInstruction`. Extraction's system prompt therefore arrives as user text; behaviour should be the same, but this is unverified.
  - Function tools are declared supported. Gemma 4 has native function calling (Google's Gemma 4 docs). Whether the Gemini API exposes it for this model is unconfirmed until a live call.
  - Structured output: the provider sends `responseMimeType: application/json` plus `responseJsonSchema`. Google's docs do not say that the Gemini API enforces a response schema for Gemma 4, and the provider marks this as "unknown" for Gemma.
  - If the API rejects the schema or ignores it, extraction fails visibly (`model_call` or `unparseable_output`). It never fails silently. The Zod schema and the validation layer still check every reply.

**Test results.**
- Typecheck: clean.
- `npm test` (mocked/scripted): 97/97 passed.
- `npm run test:live`: 5 skipped. `GOOGLE_GENERATIVE_AI_API_KEY` is not configured, so no live Gemini API call has been made.
- `eve info`: compile ready, 10 tools, 0 diagnostics.
- `npm run demo` (scripted): unchanged, no validation changes for all six suppliers.
- The extraction default model resolves to provider `google.generative-ai`, model `gemma-4-26b-a4b-it` (checked locally, no network).

**Remaining limitations.**
- Connectivity, structured output and tool calling with Gemma 4 on the Gemini API are all unverified until the key is set and `npm run test:live` runs.
- Real-model extraction accuracy is still unmeasured.
- Gemma's 26B A4B model is smaller than the previous default. Its accuracy on Hinglish and messy quotes is unknown.
- Gemini API free-tier rate limits may throttle the six-quote live run.

### Gemma 4 compatibility: flat extraction schema and rate limits (2026-12-13)

**Actual Google API errors (live).**
- Domain schema as response schema (reported by the team's live run, then reproduced with our flat schema on 2026-12-13): `400: The specified schema produces a constraint that has too many states for serving. Typical causes of this error are schemas with lots of text (for example, very long property or enum names), schemas with long array length limits (especially when nested), or schemas using complex value matchers (for example, integers or numbers with minimum/maximum bounds or strings with complex formats like date-time)`.
- Six-supplier live run (team's run, before this change): free-tier input-tokens-per-minute quota exceeded (429).
- During our run 1: `503: This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.` (retried once after 2 s, then succeeded); and `Cannot connect to API: Headers Timeout Error` (no response headers within the HTTP client's timeout; Nilgiri).

**Why the original schema was incompatible.** Google compiles a response schema into a decoding constraint. The domain schema had nested discriminated unions (one per fact, each with three branches), numeric bounds (`positive`, `int`, `0..100`), optional keys, defaults and arrays of objects. In total that was 18 union branches and about 15.6 K characters of JSON Schema, which exceeded the limit Google serves for this model. The flat schema (no unions, no bounds, about 8.7 K characters, about 60 keys) was also rejected with the same 400. So for `gemma-4-26b-a4b-it`, constrained output is unusable with any schema of the size we need. We did not change the model.

**New extraction architecture** (domain schema, calculator, validation rules and comparison unchanged):
1. `model-schema.ts`: a flat, model-facing schema, separate from the domain schema. Each fact `<x>` has exactly four keys: `<x>` (value), `<x>_status` (`stated` | `approx` | `interpreted` | `missing`), `<x>_src` (verbatim words) and `<x>_note`. Detail keys (`gst_rate`, `days_min`, …) have no status of their own. Values are nullable numbers, short enums, plain strings, and two lists of small flat objects (`unclear`, `conflicts`). Missing is explicit (null / "missing" / ""), never 0. The prompt's key list is generated from this schema.
2. `extract.ts`: JSON mode by default (`responseMimeType: application/json`, `structuredOutputs: false`, no schema sent). `outputMode: "schema"` remains available, for models that accept it.
3. `prepareModelReply`: repairs format slips seen live, each reported as `MODEL_FORMAT_FIXED`.
   - A one-element array is unwrapped.
   - `"3"` becomes 3.
   - Other text where a number belongs (`"3 ply"`) becomes null, never a guess.
   - `""` becomes `[]` for lists.
   - Malformed list items are dropped.
   - An absent key, or one with a wrong type or enum value, is treated as not stated.
   - Invented extra keys are dropped.
   - A reply with more than half its keys absent or invalid is rejected (`schema_validation`).
   - Then a local Zod check.
4. `map-model-output.ts` builds the domain quotation:
   - `stated` → confirmed; `approx` → estimated/approximate; `interpreted` → estimated/interpretation; `missing` → unknown, whatever value sits next to it.
   - Faults are reported: a status without a value (`MODEL_VALUE_MISSING`), a value marked missing (`MODEL_VALUE_WITHOUT_STATUS`), a value breaking a domain rule (`MODEL_VALUE_OUT_OF_RANGE`), a lump sum without its quantity, and a size that isn't L×W×H.
   - Every one of these gives unknown, never 0 or confirmed.
5. Existing `validateQuotation` (grounding, readings, conditional offers, conflicts) runs unchanged, then the domain `quotationSchema` check. Raw text is kept.
6. `retry.ts`: the AI SDK's own retries are off (`maxRetries: 0`).
   - 429 per-minute: waits Google's delay (`Retry-After` header, RetryInfo `retryDelay`, or "retry in Ns"), otherwise exponential backoff (2, 4, 8 s). At most 4 attempts, and no single wait over 65 s.
   - 429 daily quota (`PerDay` quota id): no retry, stage `quota_exhausted`, quota id in the message.
   - 500/502/503/504 and retryable network failures: backoff.
   - 400 (schema) and other errors: never retried.
   - New failure stages `rate_limited` and `quota_exhausted`.
7. Live tests are split into one smoke call, the six suppliers and four cases. Calls run strictly in order; `analyseQuotes` was already sequential. `test:live` runs files one at a time. Retries are logged and results saved to `tests/live/.results/`. `scripts/replay-live.ts` re-runs saved real replies through the local pipeline without calling the API.
8. Issue codes added (`validation/types.ts`): MODEL_VALUE_MISSING, MODEL_VALUE_WITHOUT_STATUS, MODEL_VALUE_OUT_OF_RANGE, MODEL_FIELD_IGNORED, MODEL_FORMAT_FIXED. No validation rule was changed or relaxed.

**Live runs, in order** (each one deliberate): smoke 3 requests; run 1, 6 requests + 1 retry after a 503; run 2, an unknown number before it was stopped (no output was saved).

| # | What | Mode | Result |
|---|---|---|---|
| 1 | smoke (short Hinglish quote) | schema | 400 "too many states" in 0.9 s, not retried |
| 2 | smoke | JSON | Reply received (~100 s). Failed local Zod: `"ply": "3"`, `"inclusions": ""`. The values themselves were right. |
| 3 | smoke, after the numeric-string / empty-list fixes | JSON | **PASSED.** ₹13 per piece confirmed, GST extra ("GST alag se lagega"), 3-ply and 10×8×4 confirmed, "Agar 1000 lo toh 12" kept as other offer (not the main price), freight unknown, delivery 5 days. Issues: only the two format fixes. |
| 4 | six suppliers (run 1) | JSON | **FAILED**, 405 s. 1 call hit 503 (retried, then succeeded). Nilgiri: headers timeout. The other five each returned an array-wrapped object, invented per-part keys (`size_l_status`, `weight_kg_status`), `"ply": "3 ply"`, `price_basis: "interpreted"` (Sharma) and an `unclear` kind `"missing"` (Pinnacle). All five failed the then-strict Zod check. No 429 occurred. |
| 5 | six suppliers (run 2), after the fixes below | JSON | **INTERRUPTED** by the user before finishing. It saves only at the end, so no output and no result. Its orphaned test process was found afterwards and stopped. |

After run 1, without calling the API again:
- Diagnosed from the saved replies.
- Renamed keys so each value key equals its status prefix (`weight_kg` → `weight`, `size_l/w/h` → `size` "LxWxH", `delivery_kind` → `delivery`, `validity_days` → `validity`). Gemma had copied the `_status` suffix onto every mismatched value key.
- Moved the key list into the prompt.
- Made absent/invalid keys per-field "not stated" instead of a whole-quote failure.
- Added network timeouts to the retried errors.
- Replaying run 1 through the current code (`scripts/replay-live.ts`) now gives five quotations instead of five failures. Because run 1 used the old key names, ply, size, weight, delivery and validity come out unknown in that replay: lost safely, not guessed.
  - Kaveri: ₹14/pc confirmed, MOQ 1000 confirmed, GST extra 18%.
  - Arya: ₹42/kg confirmed; payment 50% advance.
  - Om: ₹6,500 lump sum for 500; GST and freight interpreted, not confirmed.
  - Sharma: price unknown (Gemma wrote "interpreted" as the basis); the 5-ply offer is kept apart.
  - Pinnacle: ₹15/pc; GST extra (estimated); credit conditional.

**Tests** (mocked/scripted, no API): 146 passed in 7 files.
- fixtures 7
- landed-cost 24
- extraction 14
- adversarial 29
- hinglish 14
- pipeline 10
- model-extraction 48. These cover:
  - flat-schema shape;
  - fixture round trip for all six;
  - missing values;
  - invented numbers;
  - GST included vs extra;
  - Hinglish conditional price;
  - contradictions;
  - invalid JSON, schema failures and format slips seen live;
  - output modes;
  - retries (per-minute wait, Retry-After, 503 backoff, daily quota, over-limit wait, 400 not retried, timeout).

Typecheck clean. Scripted demo unchanged (no validation changes for all six).

**Verified live vs only mocked.**
- Verified live:
  - API key and connectivity to Gemini with `gemma-4-26b-a4b-it` via `@ai-sdk/google`.
  - Constrained output (`responseJsonSchema`) is rejected for this model.
  - JSON mode returns usable JSON.
  - One short Hinglish quote extracted correctly end to end through mapping and validation (the smoke run used the earlier key names; see limitations).
  - The 503 retry path worked once.
- Only mocked: everything in the "Tests" list above, including the 429 handling (no 429 was seen in our runs), the current key names and prompt, and all six challenge quotes.
- Not verified at all: real-model extraction of the six challenge quotes, real-model handling of conflicts, and tool calling in a live eve conversation.

**Remaining limitations.**
- The current key layout and prompt have never been sent to the real model. The one live success used the earlier names.
- Calls take ~100 s each. The cause is unknown (load, or model reasoning time). A call can hit the HTTP client's headers timeout, which is now retried but costs another long call.
- Gemma 4 does not follow the requested JSON shape reliably. Fields it garbles become unknown, which is safe but loses information. A whole quote is lost only if over half its keys are unusable.
- No 429 was observed in our runs, so the per-minute and daily quota handling is tested only against scripted Google error bodies, shaped like Google's documented format.

### Smoke-test safety before the next live call (2026-12-13; no API calls)

- **Checkpoint.** Branch `quotewise-gemma-extraction`, commit `16fc2d3`: all work to date (50 files). `.env.local` and `tests/live/.results/` are excluded, and a scan for Google-key patterns found nothing.
- **Exactly one request.** The smoke test passes `retry: { maxAttempts: 1 }`, and the AI SDK's own retries were already off (`maxRetries: 0`). There is no vitest config, so no test-level retries, and the file has one test. `tests/smoke-guard.test.ts` runs the same procedure (`tests/live/smoke-run.ts`) with the real provider, prompt, parsing, mapping and validation code, but with `globalThis.fetch` stubbed:
  - It shows exactly one request for each of: a success, a 429 per-minute quota error, a 503, a 400 and a network failure.
  - The request goes to the `gemma-4-26b-a4b-it` endpoint in JSON mode with no `responseJsonSchema`.
  - A dummy key is set before import, so the real key is never loaded by mocked tests.
- **Raw response persisted first.** `extractQuotation` has a new `onModelResponse` hook, called synchronously after every API attempt and before the reply is parsed:
  - It records the raw text, including text that isn't JSON, or the error's status code and body.
  - Live tests append each record to `tests/live/.results/<name>-<time>.raw.jsonl` immediately. The six-supplier test records each supplier as it arrives, so an interrupted run (like run 2) keeps what it got.
  - Guard tests show the raw file exists when parsing fails and when the format check rejects the reply.
- **New key names checked.** `checkSmoke` inspects the raw reply as well as the result. It requires the keys `weight`, `size`, `delivery` and `validity` with their `_status`/`_src`/`_note` keys, `size` as "10x8x4", `delivery` = "delivery", and `weight` and `validity` null. It flags the old keys (`weight_kg`, `size_l/w/h`, `delivery_kind`, `validity_days`) and a one-element-array wrapper. It also checks the extracted quotation (₹13 per piece, GST extra, 3-ply, 10×8×4, delivery 5 days, validity and freight unknown, the ₹12 offer kept apart). All problems are listed at once, so one call shows everything.
- **Tests:** 158 mocked, all passing, in 8 files (the 146 before + 12 smoke-guard). Typecheck clean. No live call made.

### Live smoke attempt with the current key names (2026-12-13)

- Commit `2322d29` ("Add safe live extraction smoke tests and response logging"). Before committing: `git diff --check` clean, `.env.local` and `tests/live/.results/` not staged, 158/158 mocked tests and typecheck passing.
- Ran `npm run test:live:smoke` once. Exactly one API request was made: the raw log `tests/live/.results/smoke-2026-12-12T19-31-14-057Z.raw.jsonl` has one line, attempt 1.
- Google answered `503 UNAVAILABLE: This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.` after about 0.9 s. It was not retried, as designed for the smoke test, and the error was recorded before parsing.
- Result: the current key names (`weight`, `size`, `delivery`, `validity`) are **still not verified** against a real Gemma response; no model output was received. The six-supplier test was not run.
- Second attempt, same day, on request: `npm run test:live:smoke` once more. One request, per the smoke procedure proven in `tests/smoke-guard.test.ts`. **No response arrived within 300 s.** Vitest's test timeout ended the test (`TestTimeoutError: Test timed out in 300000ms`) and the process exited. No retry was made.
- No raw file was written for this attempt. The hook fires only when a response or an error comes back, and a request that hangs produces neither. The HTTP request itself had no timeout of its own; only the test timeout stopped it.
- Status: the current key names are **still not verified** against a real Gemma response. Over three live attempts today: one passed (old key names), one got a 503 and one got no answer in 300 s. Gemma 4 on the free tier looks unreliable at present.
- Gap found: a hung request leaves no record. Possible fix, not yet made: abort the request after a set time via `abortSignal`, so the hook records a timeout error, and log "request sent" before the call.

### Request timeout and request-start logging (2026-12-13; no API calls)

This closes the gap left by the second smoke attempt, where a hung request left no record and was stopped only by vitest's test timeout.

- **240 s request timeout, really cancelled.**
  - `extractQuotation` starts a timer for each attempt (`requestTimeoutMs`, default `DEFAULT_REQUEST_TIMEOUT_MS` = 240 000).
  - When it fires, it aborts an `AbortController` whose signal is the request's `abortSignal`, combined with any caller signal via `AbortSignal.any`. The Google provider hands that signal to `fetch`, so the HTTP request itself is aborted, not merely left waiting. The timer is cleared when the request settles.
  - A timeout fails with the new stage `timeout` and the message "No response from the model within 240 s; request cancelled." It is not retried: it is not an HTTP error, so `retry.ts` passes it through.
- **Event log.** The hook `onModelResponse` became `onModelEvent`, called synchronously for each attempt:
  - `request_started` (attempt, time, timeoutMs), immediately before the request is sent;
  - then exactly one of: `response` (raw text, including a reply that is not JSON), `error` (HTTP status / connection failure, with status code and body) or `timeout` (elapsedMs, timeoutMs, no status code).
  - Each event carries `elapsedMs`. Timeouts are recorded distinctly from API errors.
  - Live tests append every event to `tests/live/.results/<name>-<time>.raw.jsonl` as it happens, so even a hang leaves a `request_started` line and then a `timeout` line. `analyseQuotes` passes `onModelEvent` and `requestTimeoutMs` through. `readRawLog` reads a log back.
- **Live test timeouts** are longer than the request timeout, so a hang is recorded, not cut off: smoke 300 s (one request), cases 300 s each, six suppliers 3 600 s (was 900 s; six requests of up to 240 s each, plus rate-limit waits).
- **Tests** (stubbed `fetch`, `tests/smoke-guard.test.ts`, 18 tests; was 12):
  - `request_started` is on disk when `fetch` is called.
  - A `fetch` that never answers is aborted at the timeout. Its own signal fires with `RequestTimeoutError`, one request is made, and the stage is `timeout`.
  - The timeout event is persisted with timeoutMs and elapsedMs and no status code.
  - A reply arriving before the timeout is not cancelled, and the timer is cleared.
  - A timeout is not retried even when retries are allowed.
  - Success logs `request_started` then `response` with the raw text.
  - 429 / 503 / 400 log `request_started` then `error` with status and body; a network failure logs `error`.
  - A non-JSON reply logs `response` with its text.
  - The default timeout is 240 s.
- **Totals:** `npm test` 164/164 (8 files). Typecheck clean. No live API calls; extraction architecture and model unchanged.

### Hardening against the real Gemma replies (2026-12-13; no API calls)

Input: `tests/live/.results/six-suppliers.json`, saved by live run 1 (2026-12-12). It holds five real replies, all rejected at `schema_validation`; Nilgiri has none, because its call ended in `Headers Timeout Error`. The replies were copied verbatim into `tests/fixtures/gemma-live-replies.ts`, so the tests don't depend on the gitignored folder. No model, provider, domain schema or calculator change.

**What the five replies actually got wrong**

| Failure | Seen in | Now |
| --- | --- | --- |
| Whole reply wrapped in a one-element array | all 5 | Unwrapped and reported. An array of 0 or 2+ items, or holding a non-object, is **rejected** (`schema_validation`, "not choosing one"). |
| `"ply": "3 ply"` (text in a number field) | Kaveri | Read as 3, but only when the text is ONE number with a unit that fits the key (`3 ply`, `₹6,500`, `18%`, `5 din`). Anything else becomes null / not stated: `3 or 5 ply`, `3 kg` for ply, `approx 900`, `4-5`, `14/pc`. The value is then still checked against the source by validation. |
| `"ply": "missing"` | Sharma | Not one number, so not stated. |
| `""` in a list field (`inclusions`, `other_offers`) | Kaveri, Arya, Sharma, Om, Pinnacle | `[]`, reported. A non-empty string becomes a one-item list, word for word. |
| Earlier key names (`weight_kg`, `delivery_kind`, `validity_days`, `size_l`/`size_w`/`size_h`) | all 5 (run 1 predates the renaming) | Read into today's keys, but only those exact names. Size needs all three sides as numbers, and the per-part `_status` / `_src` / `_note` must agree across the three parts, else the size is not stated. If an old and a current key both appear with different values, neither is used. |
| Invented keys (`price_basis_status`, `gst_rate_src`, `days_min_note`, …; up to 42 in Om) | all 5 | Dropped and reported, never read. |
| `price_basis: "interpreted"` (invalid enum value) | Sharma | Basis not stated, so the price is unknown (`MODEL_VALUE_WITHOUT_STATUS`). The rest of the quote is kept. |
| `delivery_kind: "missing"` with 7 days stated | Pinnacle | Delivery unknown (`MODEL_VALUE_MISSING`). The model's own question (dispatch or delivery?) is kept. |
| `unclear` item with kind `"missing"` | Pinnacle | Kept as `vague` with its wording and question (it was dropped before). An item with no words or question is still dropped. |
| `"all incl."` read as GST included and freight included | Om | Not confirmed. The model sent `interpreted`, giving estimated / interpretation. If a model claims `stated`, the existing reading rule downgrades it (`UNSUPPORTED_READING`), because no wording states GST or freight outright. |

Code: `prepareModelReply` in `agent/lib/quote/model-schema.ts` (new `readNumberText`, legacy-key handling, array rejection, `unclear` kind fix). `extract.ts` reports a rejected reply. No mapper or validation rule was changed.

**Replay of the six (local, scripted model, `npx tsx scripts/replay-live.ts tests/live/.results/six-suppliers.json`)**

| Supplier | Before | Now (checked against the supplier's text) |
| --- | --- | --- |
| Kaveri | schema_validation | ₹14/pc confirmed; 3-ply confirmed; 10×8×4 confirmed; GST 18% extra confirmed; MOQ 1000 confirmed; delivery 4–5 days estimated/interpretation; freight and validity unknown |
| Nilgiri | model_call (network timeout) | no saved reply; nothing to replay |
| Arya | schema_validation | ₹42/kg confirmed; weight 0.32 kg estimated/approximate; GST 18% extra confirmed; freight included estimated/interpretation, plus a "within city limits" question; 50% advance confirmed; ply, size and delivery unknown |
| Om | schema_validation | ₹6,500 lump sum for 500 confirmed; GST and freight estimated/interpretation ("all incl."); delivery unknown, plus a "depends on stock" question |
| Sharma | schema_validation | price unknown (invalid basis), plus the model's per-piece-or-per-kg question; 2% cash discount confirmed; "agar 5-ply chahiye toh 19" kept as another offer; ply unknown |
| Pinnacle | schema_validation | ₹15/pc confirmed; GST extra estimated/interpretation, plus a GST-rate question; validity 3 days confirmed; 30-day credit estimated/interpretation (conditional); delivery unknown, plus the dispatch-or-delivery question |

**Tests:** `tests/live-replies.test.ts`, 26 tests, one or more for every failure above, run on the real replies. `tests/model-extraction.test.ts` changed in 3 tests whose expected behaviour changed on purpose, plus 3 new ones:
- `"3 ply"` → 3, reported; and a new test that text not fitting the pattern stays not stated;
- the `unclear` kind is now kept as vague, and an item without wording is still dropped (new test);
- a lone `size_l_status` gives "per-part values disagree" (new test); an absent status is still not stated.

`npm test` 193/193 (9 files). Typecheck clean. No live API calls.

**Remaining limitations**
- These are replays of OLD replies from the earlier key names. The current key names (`weight`, `size`, `delivery`, `validity`) are still unverified live, and the legacy-key reading exists only for old replies and for a model that slips back.
- Nilgiri was never extracted live (network timeout in run 1).
- Pinnacle's "Delivery: 7 days" is lost (unknown) because the model left the kind as `missing`. That is the conservative result; the question to the supplier is kept.
- Sharma's ₹12 becomes unknown because the model sent an invalid basis. Conservative, but Meena loses the figure until the supplier answers the question.
- `readNumberText` knows only the units listed in `model-schema.ts`. A new unit spelling becomes not stated, never a guessed number.
- Semantic accuracy is shown only for these five replies. It is not measured on new live output.

### Semantic audit of the five real replies (2026-12-13; no API calls)

The aim: check that each real reply means the right thing for Meena, including the landed cost, not just that it parses.
- Method: a local replay with a scripted model (`scripts/replay-live.ts` now also prints notes, questions and the landed cost for 500 boxes within 21 days).
- No change to the model, provider, domain schema or calculator.

**Before and after (the values that changed are in bold)**

| Supplier | Field | Before | After |
| --- | --- | --- | --- |
| Sharma | price | unknown, note "Unit not specified" (the ₹12 survived only in a question's wording) | **unknown, note `Quoted ₹12 ("rate 12 rupaye hai") without saying per piece, per kg or for the whole order; unit unknown`** |
| Sharma | landed cost | goods / GST / freight unknown, PRICE_UNKNOWN blocker, no per-box figure | unchanged (verified by test) |
| Sharma | 5-ply offer | "agar 5-ply chahiye toh 19" in other offers | unchanged; not in the price |
| Pinnacle | GST | estimated/interpretation, exclusive, no rate | **confirmed, exclusive, no rate**, source "+ GST" (`READING_STATED_IN_TEXT`) |
| Pinnacle | GST cost line | unknown, "GST extra, rate not stated", GST_RATE_UNKNOWN | unchanged: no rate invented; the total is a floor |
| Arya | freight | estimated/interpretation, note "interpreted 'Free delivery' as freight included" (no condition) | estimated/interpretation, **note + `; conditional: "freight: free delivery within city limits"`** (`CONDITIONAL_TERMS`) |
| Arya | question | vague: "within city limits" → "specify the city limits…" | **conditional**: same wording and question |
| Arya | freight cost line | ₹0, estimated, "Included (interpreted …)" | ₹0, estimated, **"Included (… conditional: … within city limits)"** |
| Om | GST / freight | estimated/interpretation from "all incl.", question "Does that include GST and delivery to my location?" | unchanged (verified, including when a model claims "stated") |
| Om | cost lines | GST ₹0 and freight ₹0, both estimated; the total is estimated, not confirmed | unchanged |
| Kaveri | delivery | estimated/interpretation, delivery 4–5 days, source "Delivery 4-5 din", the model's note | unchanged; a model saying "dispatch" is corrected to the supplier's word "Delivery" (`CONTRADICTS_TEXT`) |

**Changes (narrow)**
- `map-model-output.ts`: when a price has no valid unit, it stays unknown. The quoted figure goes into the note only if `price_src` is in the supplier's text and contains that number. Otherwise the note says the figure was not found, and the number is not kept.
  - If the model asked nothing about the price, a question is added: "Is ₹12 per piece, per kg, or for the whole order?".
  - `extract.ts` passes the raw text in as `sourceText` for this check only.
- `validation/rules/readings.ts`: for GST and freight only, an interpretation becomes confirmed when all of these hold:
  - the cited words carry only this reading's cue ("+ GST", "GST extra", "free delivery");
  - the sentence has no approximate, vague or conditional wording;
  - any GST rate or freight amount in the value is also in those words.
  - The new issue code is `READING_STATED_IN_TEXT`. Delivery versus dispatch is never confirmed this way.
- `validation/rules/certainty.ts`: an estimated fact inside a conditional clause gets the condition added to its note if the note doesn't already mention it. This means a conditional offer never reads as unconditional, and a good note (like the hand-written Arya fixture's) is kept.
- `validation/rules/notes.ts`: a question the model called "vague" is relabelled "conditional" when its wording is in a conditional clause. The model's question is kept.

**Tests**
- `tests/live-replies.test.ts` has 17 new tests (43 in total), all on the real replies. They cover:
  - each corrected interpretation;
  - the landed cost for each case (Sharma not costed; Pinnacle GST unknown; Arya freight estimated with the condition; Om's GST and freight estimated, so the total is not confirmed);
  - cases where a model changes its claims: an 18% rate the model adds is removed by provenance, while GST extra stays confirmed; "stated" for Arya's freight still stays conditional; a figure that is not in the text is not kept as a note; a model's "dispatch" for Kaveri is corrected.
- `npm test` 210/210 (9 files). Typecheck clean. The six hand-written fixture tests still pass unchanged. No live API calls.

**Remaining limitations**
- The domain has no "unknown price basis": Sharma's price is stored as `per_piece` with an unknown rate, and the costing text reads "Per-piece rate not stated". The note and the question say the unit is unknown, but that one costing line is misleading. Fixing it means changing the domain schema or the calculator's wording, which was out of scope.
- Arya's freight is costed as ₹0 (estimated), and the total is marked complete but estimated. Whether Meena's address is within city limits is unknown; she has to read the condition to know the ₹0 may not hold.
- Om's "all incl." puts ₹0 for GST and ₹0 for freight into an estimated total. That is right as an estimate, but the confirmed part covers only the ₹6,500.
- Kaveri's "delivery" kind depends on the model's interpretation of the word "Delivery". It stays estimated.
- Pinnacle's "Delivery: 7 days" is still unknown, because the model left the kind out. The dispatch-or-delivery question is kept.
- Every finding comes from replaying OLD replies (earlier key names). Nothing here was measured on new live output.

### Architecture: price amount and basis as independent facts (2026-12-13; no API calls)

**Problem.** The domain had one price fact per basis (`per_piece.unitPriceInr`, `per_kg.pricePerKgInr`, `lump_sum.totalInr`). A figure could not exist without a basis, so a stated figure with an unstated unit had nowhere to go. The old code either:
- assumed per piece (the hand-written Sharma fixture read ₹12 as per piece, estimated, and the calculator costed 500 × ₹12 = ₹6,000; the comparison then said "Sharma Traders looks cheaper");
- or dropped the figure entirely (the mapper's per_piece / unknown fallback).

**Decision.** `pricing` is one object of independent facts. Each has its own confirmed / estimated / unknown status and the supplier's words:

```
pricing: {
  amountInr      fact  the figure as written ("₹9", "approx ₹11")
  basis          fact  per_piece | per_kg | lump_sum; unknown when the words do not say
  weightPerBoxKg fact  used only for per_kg
  forQuantity    fact  the quantity a lump sum covers; used only for lump_sum
  condition?     text  supplier's words when the price applies only if something holds
}
otherOffers: [{ wording, condition?, price?: <same price shape> }]
```

- **Model-facing flat schema:**
  - `price` (figure) and `price_basis` (`missing` allowed) were already separate.
  - Added `price_condition`.
  - `other_offers` became a flat object list `{words, condition, price, price_basis, price_qty}`. Plain-string offers (the earlier format, seen live) keep their words and nothing more.
  - The prompt now says "price is the figure; price_basis only if the words say so; never assume per piece". Its examples are generic; they no longer quote the challenge texts.
- **Mapper:**
  - `price_basis: "missing"` means basis unknown, while the figure is kept.
  - Weight is read only for per kg, and the quantity only for a lump sum.
  - An offer's figure is cited by the offer's own words.
- **Validation:** fact paths are dynamic, so each offer's price facts are checked like the main price's.
  - New rule `basis.ts`: the basis must be in the words around the cited price (per-unit cue; "kg"; "total" or the covered quantity written beside it). Clause first, then sentence.
    - Exactly the model's basis → kept.
    - Exactly another basis → corrected, with the figure unchanged.
    - None, or several ("per pc or per kg") → unknown (`BASIS_NOT_STATED`).
  - The old price rule's "unit not stated → downgrade the figure" moved here, as a decision about the basis, not the figure.
  - `price.ts`: a figure from a conditional clause is still not the main price, unless that condition is declared on the price.
  - `provenance.ts`: a lump-sum quantity may be found in the sentence beside the cited total; the source then widens to that sentence.
  - `certainty.ts`: it does not "hedge" a basis or quantity, and an offer's own condition does not downgrade the offer's figure.
  - New rule `offers.ts`: an offer whose words are not in the quote is dropped (`OFFER_NOT_IN_TEXT`); a condition not in the quote is removed (`CONDITION_NOT_IN_TEXT`).
  - `conflicts.ts`: a clause that is a declared alternative, with its condition found in the quote, is not a second rate.
- **Calculator:** it costs only when the basis is known and the facts that basis needs are known.
  - New blocker flags, each with a question: `PRICE_BASIS_UNKNOWN` ("You quoted ₹X. Is that per piece, per kg, or for the whole order?"), `WEIGHT_UNKNOWN`, `LUMP_SUM_QUANTITY_UNKNOWN`.
  - `CONDITIONAL_PRICE` makes the goods at most estimated and asks whether the condition applies.
  - Unit status is the worst of amount, basis and weight / quantity.
  - Alternatives are never costed.
- **Questions (`clarify.ts`):** the new flags are "missing" questions. An offer whose figure has no basis gets its own question, marked as not affecting the cost. Questions that can change the cost are sorted first.
- **No supplier-specific logic.** `agent/` contains no supplier names and no challenge-text phrases (the prompt examples and code comments were rewritten generically). The lexicon keeps general trade wording such as "within city" and "registered business".

**Fixture changes (deliberate):**
- All six fixtures use the new shape.
- Om's price source is the sentence "500 box — ₹6,500 all incl.", because the covered quantity is part of it.
- Sharma's ground truth changed: ₹12 confirmed from "rate 12 rupaye hai", basis unknown. The "agar 5-ply chahiye toh 19" option is now an offer: wording, condition "agar 5-ply chahiye", and figure ₹19 with an unknown basis. Sharma is no longer costed, and drops to the end of the incomplete group; the comparison no longer calls it "cheaper".

**Replay of the five saved real replies (local):**
- Kaveri, Arya and Pinnacle: unchanged costs.
- Om: amount ₹6,500 confirmed (cited "₹6,500"), basis lump_sum confirmed from the "500 box" beside it, quantity 500 (source widened to the sentence), same ₹6,500 cost.
- Sharma: amount ₹12 kept as estimated/interpretation (Gemma marked it "interpreted" under the OLD prompt), basis unknown, not costed. The plain-text offer is kept as `{wording: "agar 5-ply chahiye toh 19"}`.

**Tests:** `npm test` 233/233 (10 files). Typecheck clean. No live API calls. Changes in this step:
- `tests/pricing-generality.test.ts` (new, 23 tests): invented suppliers (Deccan, Ganga, Patel, Lakshmi, Himalaya, Narmada, Konkan, Malwa, Tapti, Sabarmati, Krishna, Coastal, Vindhya) in English email, Hinglish WhatsApp and terse formats, covering:
  - per piece / per kg / lump sum stated;
  - amount with an unknown basis (four wordings, each with a model that leaves the basis out and one that claims per piece);
  - "per pc or per kg" (ambiguous);
  - approximate amount with a known or unknown basis;
  - a declared conditional price;
  - a conditional figure misused as the main price;
  - an invented condition;
  - a lump sum for the needed quantity, for a different quantity, with no quantity, and with an invented quantity;
  - three alternatives with separate conditions, with invented offers or conditions dropped, a figure not in the offer's words, and plain-text offers.
- Existing tests were updated where the old behaviour was the assumption being removed:
  - Sharma is not costed (was ₹6,000);
  - "rate 12 rupaye" claimed per piece → basis unknown (was: figure downgraded);
  - a per-kg price with no weight → `WEIGHT_UNKNOWN` (was `PRICE_UNKNOWN`);
  - the comparison order and notes;
  - the real-reply Sharma tests (the figure is now an amount, not a note).
- The previous step's mapper-only Sharma note and its added question were removed. The generic `PRICE_BASIS_UNKNOWN` question replaces them.

**Limitations**
- Basis evidence comes from the lexicon. A unit word it doesn't know ("prati dabba") leaves the basis unknown. That is safe (the price is not costed, and is asked about) but needs vocabulary for other languages. Unit cues are English / Hinglish only.
- The lump-sum quantity is accepted only if the number is in the cited words or their sentence. A quantity stated elsewhere in the quote stays unknown.
- Alternatives are recorded and asked about, but never costed or compared. The comparison only lists them as "not costed".
- A main price declared conditional is costed as an estimate with the condition shown. A conditional figure the model passes off as the main price without declaring the condition is still dropped (`FROM_CONDITIONAL_OFFER`).
- The live Sharma reply was produced under the old prompt (figure marked "interpreted"). The new prompt and the `price_condition` and object-list `other_offers` keys are **unverified live**; the smoke test now checks for them.
- The domain-schema change affects every consumer of `pricing`. Everything in this repository was updated; nothing outside it exists yet.

### Live Sharma check of the price model (2026-12-13; ONE API request)

**Purpose:** check the current prompt and flat schema (`price` / `price_basis`, `price_condition`, object `other_offers`) against real Gemma output, on Sharma's voice note: "Bhaiya rate 12 rupaye hai, lekin agar 5-ply chahiye toh 19. Cash payment pe 2% aur kam kar denge."

**Procedure** (`tests/live/sharma-run.ts`, run with `npm run test:live:sharma`):
- One attempt (`SINGLE_ATTEMPT`), no retry, 240 s request timeout, 300 s test timeout.
- The raw events go to `tests/live/.results/sharma-<time>.raw.jsonl` as they happen. The result, landed cost (Meena's requirement) and questions go to `tests/live/.results/sharma.json`.
- `checkSharma` checks every expected behaviour against the quote's words:
  1. ₹12 confirmed, cited from the supplier's words;
  2. basis unknown, no condition on the main price;
  3. a separate offer holding ₹19, with the 5-ply condition, and the main ply unknown;
  4. the offer's basis unknown;
  5. a 2% cash discount, with "cash" kept and its source in the text;
  6. GST, freight, delivery, MOQ, validity and size unknown; no unit price, goods cost or per-box cost, and a `PRICE_BASIS_UNKNOWN` blocker;
  7. questions about the unit of ₹12 and of ₹19.
- Guarded offline by `tests/sharma-guard.test.ts` (5 tests, fetch stubbed):
  - the exact text;
  - a faithful reply makes 1 request, logs both events, saves the result and passes all checks;
  - assumed per-piece units for ₹12 and ₹19 are refused by validation;
  - ₹19 or 5-ply in the main price is caught;
  - a 503 makes 1 request, is not retried, and is reported.
- `npm test` 238/238 (11 files). Typecheck clean.

**Result:** one request (`request_started` at 07:36:23.539Z), then `error` after 875 ms: **HTTP 503 UNAVAILABLE, "This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later."** Stage `model_call`. No automatic retry. `sharma.json` records `ok: false` with no cost and no questions, because there was nothing to cost.

**What this tells us:**
- Connectivity, the key and the single-attempt guard work: exactly one request was made and logged.
- Nothing about Gemma's behaviour under the new prompt or schema. Expectations 1 to 7 are **not verified live**.
- Live attempts so far: smoke 1 passed (old key names), smoke 2 was a 503, smoke 3 timed out, and this Sharma check was a 503. Google's capacity for `gemma-4-26b-a4b-it` is unreliable at these times. The schema was not changed in response.

### Database persistence (2026-12-13; no API calls)

**Goal:** store extracted quotations, so they can be read back, listed, updated and compared again without repeating model calls.

**Choice: SQLite through Node's built-in `node:sqlite`.**
- Relational, one file, no server, and no new dependency: it ships with Node 24, which the project already requires (`engines.node >= 24`).
- No native build step, unlike `better-sqlite3` on Windows.
- Synchronous API, so transactions are straightforward.
- Postgres would add a server and connection management that a single-user procurement assistant doesn't need yet.
- Trade-off: Node still labels `node:sqlite` experimental (it prints an `ExperimentalWarning`). The API used is small (`DatabaseSync`, `prepare`, `exec`, `run`, `get`, `all`), so moving to `better-sqlite3` or Postgres later is a contained change.

**Architecture**
```
agent/lib/store/database.ts     open, PRAGMAs (foreign keys, WAL, busy timeout), versioned migrations
agent/lib/store/quotations.ts   save / get / list / update; supplier identity; projections
agent/lib/store/index.ts        public surface
agent/lib/saved-analysis.ts     the bridge: extractAndSave, analyseSaved, compareLatestSaved
```
- **Separation:**
  - `agent/lib/store/` imports only domain types and schema (and, as types only, the extraction result type and the validation helpers `factPaths` / `getPath`). It never imports the calculator, comparison, questions or eve tools, and never calls a model.
  - The bridge is the only place where storage meets the pipeline.
  - Nothing in `agent/tools` or `agent.ts` imports the database, so the agent bundle is unchanged (`eve build` passes).
- **Extraction unchanged:** `extractAndSave` calls the existing `extractQuotation` and stores whatever it returns, success or failure.
- **No calculation on the way in:** costs and questions are not stored. They are recomputed from the stored quotation on demand (`analyseSaved`), so they always reflect the current calculator and any requirement.

**Schema (migration 1)**
- `suppliers`: `name`, plus a unique `name_key` (lower-case, single spaces). Supplier identity ignores case and spacing; the first spelling seen is kept as the display name.
- `quotations`:
  - supplier, channel, `source_text` (the original message, unchanged);
  - `status` (`extracted` | `failed`), and for failures the stage, message and model reply / schema issues;
  - `quotation_json`, the validated structured quotation and the source of truth when reading;
  - `issues_json` (what validation changed);
  - `revision`, `created_at`, `updated_at`;
  - a price summary: amount, basis, quantity, weight and condition, each NULL when unknown, plus amount and basis status columns.
  - CHECKs: extracted ⇔ quotation present; failed ⇔ failure stage present.
- `quotation_facts`: one row per fact path, from the domain's own `factPaths`. That covers price amount, basis, weight and quantity; spec; quoted quantity; GST; freight; MOQ; delivery; payment; validity; and each offer's price parts. Each row has the status, `value_json`, estimate basis (approximate / interpretation), the supplier's words (`source`) and the note. CHECKs: unknown ⇔ `value_json IS NULL`; estimated ⇔ estimate basis present. **An unknown can't be stored with a value.**
- `quotation_offers`: wording, condition, and the offer's amount and basis (NULL when unknown) with their status. Offers are kept apart from the main price and never costed.
- `quotation_notes`: ambiguities and conflicts, with the supplier's words and the question to ask.
- `schema_migrations`: applied versions. Migrations are append-only, and each runs in one transaction (a failing one leaves nothing behind). A database newer than the code is refused.

**Decisions**
- **JSON as the source of truth, tables as projections.** The domain quotation is a nested, discriminated structure (confirmed / estimated / unknown facts, unions for GST and freight). Rebuilding it from columns would duplicate the schema and risk drift. Instead:
  - the quotation is stored as validated JSON and re-validated with `quotationSchema` when read, so a corrupt row fails loudly rather than becoming a guess;
  - the relational tables are written from it in the same transaction, for querying and audit.
  - Tests check that the projections match the JSON fact by fact.
- **Unknown is NULL plus a status, never a default:** there is no `DEFAULT` on any value column, and unknown facts have no `value` when read back.
- **Saves and updates are atomic:** the row, supplier and projections are written in one `BEGIN IMMEDIATE` transaction, and invalid quotations are refused before anything is written.
- **Updates** replace the structured quotation (e.g. after the supplier answers a question), rewrite the projections, keep the original text and creation time, and increment `revision`.

**Tests:** `tests/store.test.ts`, 20 tests on a temporary database file, with `fetch` stubbed to fail and count. They cover:
- migrations: all tables are created, version 1 is recorded once, re-running does nothing, a newer database is refused, and a failed migration is rolled back;
- round-trips: all six challenge fixtures read back `toEqual` the originals, including after closing and reopening the file, with text, supplier, channel and timestamps;
- every fact projection equals the quotation (status, value, source, note, estimate basis), and unknowns are NULL and read back with no value;
- Sharma: ₹12 confirmed with basis NULL / unknown; the "agar 5-ply chahiye toh 19" offer with its condition, ₹19 and basis unknown; the 2% cash discount with its cash source;
- the price conventions per supplier (per piece, per kg with 0.32 kg, lump sum for 500, basis unknown);
- GST, freight, MOQ, delivery and payment stored for all six; ambiguities and conflicts stored with their words and questions;
- comparison from the database **equals** the in-memory comparison of the fixtures exactly;
- extracting six quotes (scripted model, 6 calls) and saving them, then reopening and comparing, **equals** the full `analyseQuotes` pipeline, with no further model call and 0 network calls;
- a rerun for 1,000 boxes from the same rows; Sharma is still not costed from the database;
- a failed extraction is stored (stage, model reply) and appears as a failed row;
- an update records Sharma's answer (basis per piece): revision 2, the projections are rewritten, and it is now costed at ₹6,000;
- invalid saves write nothing;
- supplier identity, and the supplier, status and latest-per-supplier filters.

**Results:** `npm test` 258/258 (12 files). `npm run typecheck` clean. `git diff --check` clean. `eve build` succeeds. `tests/live/.results/` is unchanged, so no API calls were made.

**Limitations**
- `node:sqlite` is still marked experimental in Node 24 and prints a warning.
- No eve tool uses the database yet: the agent's tools still pass quotations in tool arguments. Saving from `extract_quotation` and comparing saved quotes from a tool is the next step. It needs a decision on where the file lives in deployment.
- On Vercel, the serverless filesystem is temporary, so a SQLite file there would not persist. A hosted deployment needs a persistent volume (self-hosted) or a hosted database. The storage API is small enough to re-implement against Postgres.
- Updates overwrite: earlier revisions are not kept, only the revision counter.
- A change to the domain schema needs a migration plan for stored `quotation_json` (reading validates it, so old rows would fail loudly rather than silently).
- One user, one database: no multi-tenant separation, authentication or concurrent-writer tuning beyond WAL and a 5 s busy timeout.
- Supplier identity is by normalised name only: two suppliers with the same name merge, and one supplier writing its name two different ways stays two suppliers.

### eve tools connected to the database (2026-12-13; no API calls)

**`extract_quotation`** (`agent/tools/extract_quotation.ts`)
- Calls the existing `extractAndSave`, which calls the existing `extractQuotation` once. There is no second extraction path.
- Input: `text`, optional `supplierName`, `channel`, and now `requirement`.
- Every outcome is saved. **Extracted** saves the original text, the validated quotation and the validation issues. **Failed** saves the text, the stage and message, and the model reply when there was one.
- A failed quote with no known sender (so no name could be read) is saved under the label `Unnamed quote <ISO time>`. That is a label, not an invented supplier name, and it is unique so unnamed quotes never merge. This logic lives in `extractAndSave`, so the attempt is saved without a second model call.
- Returns (`savedExtractionView` in `agent/lib/saved-analysis.ts`) `saved: true`, `quotationId`, `supplier` and `status`, then:
  - **extracted:** the structured quotation without the raw text (each fact confirmed / estimated / unknown, with the supplier's words and notes; offers; ambiguities; conflicts); `unknown` (the fact paths the quote doesn't give, leaving out price parts its unit doesn't use, such as weight for a per-piece price); the number of offers; `corrections` (validation messages); and `questions`. Without a requirement, the questions are the quote's own ambiguity and conflict questions. With one, they are the full clarification questions, and `cost` (the landed cost) is added.
  - **failed:** the stage and message (not the model's raw reply).
- Clarification questions and costs are derived, not stored. The stored quotation keeps everything they are derived from (unknowns, estimates, ambiguities, conflicts, offers), and they are recalculated on demand.

**`compare_suppliers`** (`agent/tools/compare_suppliers.ts`)
- The input is now `requirement` plus optional `suppliers` (names). It no longer takes quotation bodies: it reads each supplier's latest saved quotation from SQLite.
- It then runs the existing `analyseSaved`: `assess` (landed cost, questions) and `compareSuppliers`. The pricing schema and calculator are unchanged.
- Returns `compared`, `notFound` (names with nothing saved), the comparison `rows` and `notes`, and per supplier the `quotationId`, `cost` and `questions` (or the failure). Quotation bodies are left out, since the agent saw them at extraction.
- A failed latest attempt appears as a `failed` row. A name given twice is compared once. With nothing saved, it returns `compared: 0` and a message.
- It imports nothing from extraction's model path and never calls a model.

**`calculate_landed_cost`** is unchanged. It still costs a quotation passed to it, for example the one `extract_quotation` returns.

**Clean tools:** each tool is a thin wrapper. The database (`withQuotationStore`: open, run, always close) and the bridge are imported inside `execute`, so loading the tool list doesn't open a database or load `node:sqlite`. Each call opens the file at `QUOTEWISE_DB_PATH` (default `.quotewise/quotewise.db`) and closes it, so no handle survives between calls or across eve's durable steps. `eve build` bundles the store into the server chunk, with `node:sqlite` left as a runtime import (Node 24).

**Agent instructions** (`agent/instructions.md`) were rewritten from the skeleton text:
- extract and save each new quote once, one call per supplier;
- tell the buyer whether it was saved or failed, and why;
- never re-extract to compare; compare saved quotes with `compare_suppliers`;
- ask for the requirement (at least the quantity) when it is missing;
- never invent supplier details;
- say confirmed / estimated / unknown for every cost, and treat incomplete totals as minimums;
- don't cost a price with an unstated unit, or alternative offers;
- explain why a supplier is suggested or out of the running, and what answer would change that;
- if no cost is complete, give the questions instead of picking a supplier;
- never contact suppliers.

**Tests:** `tests/eve-tools.test.ts`, 10 tests that call the real tools. `fetch` plays Google, from the scripted faithful replies, and counts every model request. A dummy key is used, and each test gets a temporary database. They show:
- one extraction makes 1 request and is saved; the returned id reads back the same quotation, text, channel and supplier; Sharma's evidence, unknown basis and 5-ply offer come back to the agent as stored;
- with a requirement, the cost is returned (Sharma not costed) along with the ₹12 unit question;
- a failed extraction is saved as failed (stage and model reply) and readable by id; with no name, it is saved under an `Unnamed quote …` label;
- six suppliers are saved independently with distinct ids and texts, and a fresh handle sees the same records;
- comparison reads SQLite with **0 extra model requests** and equals the full in-memory pipeline's rows and notes; Sharma's ₹12 question is present;
- the comparison is recalculated for 2,000 boxes from the same rows, still with 0 requests;
- the latest quote per supplier is used, a later failed Kaveri attempt shows as a failed row, and the name filter (with duplicates and unknown names) works;
- with nothing saved, the tool says so;
- `calculate_landed_cost` still costs a quotation returned by `extract_quotation`.

**Scripted demo:** `npm run demo:saved` (`scripts/demo-saved.ts`) runs the real tools with stubbed `fetch` on a temporary database. It extracts and saves the six quotes (6 requests), then compares for 500 and 1,000 boxes (0 requests each). The 500-box rows match `npm run demo`:
- complete_estimated: Om ₹13/box, Nilgiri ₹15.30, Arya ₹15.86;
- incomplete: Pinnacle, Kaveri, Sharma (unit unknown, not costed).

At 1,000 boxes, Om drops to incomplete, because its lump sum covers 500 and is not scaled.

**Results:** `npm test` 268/268 (13 files). `npm run typecheck` clean. `eve build` succeeds. `git diff --check` clean. `tests/live/.results/` is unchanged and no `.quotewise/` folder was created, so no API calls were made and no stray database exists.

**Limitations**
- The agent's tool use is **not tested end to end with a real model**. The tests call the tools directly. Whether Gemma follows the new instructions (extract once, compare without re-extracting, ask for the quantity) is unverified, and needs a live eve session or an eval.
- The database has one file per deployment, with no per-buyer or per-session separation: every conversation sees every saved quote. Fine for a single buyer; multi-user use needs a buyer or session key on `quotations`.
- On Vercel the file system is temporary, so saved quotes would not persist between invocations. Use `eve start`/self-hosting with a persistent `QUOTEWISE_DB_PATH`, or move the store to a hosted database.
- Re-sending the same quote saves a second record (the latest wins in comparison). There is no deduplication by text.
- There's no tool yet to answer a supplier's question by updating a saved quote (`store.update` exists), to list saved quotes, or to delete them.
- The tool's `unknown` list covers the main quote's facts. The offers' own unknowns show only inside `quotation.otherOffers`.

### eve: built-in `web_search` disabled; eve's model retries examined (2026-12-13; no API calls)

**What the eve log showed** (reported from a live `eve dev` session):
1. Google answered `503` "high demand" for Gemma, and eve retried automatically.
2. Every step logged `Combination of function and provider-defined tools is unsupported` and `Google Search requires Gemini 2.0 or newer`.

**Cause of 2:**
- eve 1.11.0 gives every agent a default set of tools, including the provider-managed `web_search`.
- The docs say direct Google models before Gemini 3 don't get it. Our model, however, comes from `@ai-sdk/google`, so eve attached Google Search to Gemma anyway. Gemma accepts neither Google Search nor provider tools mixed with function tools.
- eve's recovery layer (`execution/model-port/default-policies.js`, read only) then retries the step without `web_search`. So **every model step made one rejected call first**, which also adds load to a model already answering 503s.

**Change:** a new file, `agent/tools/web_search.ts`, containing `export default disableTool()`. This is the documented way to remove one default tool (`docs/concepts/built-in-tools.md`). `defaultTools: false` was not used, because that would remove every default tool. No model, provider, database or extraction change.

**Verified without API calls:**
- `eve info --json`, before: `bash, read_file, write_file, edit_file, web_fetch, web_search, agent, calculate_landed_cost, compare_suppliers, extract_quotation` (10).
- `eve info --json`, after: `bash, read_file, write_file, edit_file, web_fetch, agent, calculate_landed_cost, compare_suppliers, extract_quotation` (9). Nothing in it mentions `web_search` or Google Search. 0 errors, 0 warnings.
- Built manifest (`.output/server/_chunks/node-server.mjs`): eve's default `tools/web_search.ts` is `"shadowed"` by the application's `tools/web_search.ts`, which is `"disabled"`. The three QuoteWise tools are present.
- `npm test` 269/269 (14 files). `npm run typecheck` clean. `eve build` succeeds. `git diff --check` clean. `tests/live/.results/` unchanged.
- **Not yet verified live:** that a real `eve dev` turn no longer logs the two Google Search errors. That needs one live turn.

**eve's retries on 503 (inspected, not changed):**
- eve's model-call retry (`execution/model-port/call/retry.js`) retries an error eve classifies as transient (a 503 is one), **up to 5 attempts**. The waits back off exponentially (about 0.5 s, 1 s, 2 s, 4 s, plus up to 250 ms jitter, capped at 30 s), or follow `Retry-After` / `retry-after-ms` when Google sends it (also capped at 30 s). Each attempt is logged as `model call failed transiently — retrying`, and the run records `model.retried`.
- The retry function accepts extra policies that can only make it stricter: a "stop" from any policy wins. Those policies are wired inside eve's default harness, though. They're **not exposed** through `defineAgent`, `limits` or any documented option in 1.11.0. `maxRetries` in eve's public types applies only to `decide()` calls.
- **Conclusion:** eve's retries for the agent's own model calls can't be bounded further without changing framework internals, which we don't do. They are already bounded at 5 attempts per model call, at most about 8 s of backoff plus the calls themselves, unless Google sends a longer `Retry-After`.
- What we *do* control:
  - QuoteWise's own extraction call inside `extract_quotation` uses `agent/lib/quote/retry.ts`: at most 4 attempts on a 503, backoff from 2 s, a Google delay over 65 s not waited out, AI SDK retries off, and each attempt cancelled after 240 s. It was not changed in this task.
  - Removing `web_search` removes one guaranteed failing call per agent step.
- Options for later, not done:
  - lower the extraction policy's `maxAttempts` for interactive use;
  - ask the eve maintainers for a public retry policy;
  - treat repeated 503s as "try again later" in the instructions.

### Diagnosis of the first live eve extraction (2026-12-13; read-only, no API calls)

- The first real eve conversation called `extract_quotation` for Kaveri Packwell. The tool returned `saved: true`, `quotationId: 1`, status failed.
- **SQLite (opened read-only):** record 1 exists. Supplier: Kaveri Packwell. Original text preserved exactly. Status `failed`. Stage `timeout`, with the message "No response from the model within 240 s; request cancelled." No quotation data, and no fact, offer or note rows.
- **Timing:** the tool opened the database at 08:14:15.160 and saved the failure at 08:18:15.181, which is 240.02 s.
- **Exactly one extraction request.** The timeout applies per attempt and a timeout is never retried. A second attempt would need at least a 2 s backoff, which doesn't fit in the remaining 21 ms.
- **What it was not:**
  - a 503, which arrives within about 1 s and would have been retried, ending as `model_call`;
  - a network timeout (undici's own limit is 300 s);
  - rate-limit retries running out (that would be `rate_limited` / `quota_exhausted`).
- **What it was:** no response from Google within the 240 s limit, which was respected. Because the extraction call doesn't stream, a queued or hung request can't be told apart from a slow one.
- **Same-day context:**
  - The earlier eve session (08:02–08:07) logged 7 "high demand" 503 retries on eve's own conversational calls.
  - The extraction session logged no retries and no Google Search errors, which suggests the `web_search` fix works live.
- **Conclusion:** the failure came from model availability or latency, not from the application.
- **Gap found:** the production tool had no request-level log, so the diagnosis rested on timestamps. That led to the next entry.
- **Side effect:** the read-only open created SQLite's `-shm` and `-wal` files (the WAL is 0 bytes and the file is gitignored). The main database file is unchanged.

### Request-level logs for extraction model calls (2026-12-13; no API calls)

**Goal:** every live extraction request can be diagnosed from its own log, without eve's general logs or timestamps.

**Implementation**
- New module `agent/lib/extraction-log.ts`, `extractionRequestLog({ model, sourceText, supplierName?, eve? })`.
- It only **observes** the existing `onModelEvent` hook of `extractQuotation`. The extraction code, the retry policy (`retry.ts`) and the 240 s per-attempt timeout are unchanged, and no retries were added.
- Each line is appended synchronously, so `request_started` is on disk before the request leaves. A write failure is swallowed and reported once on stderr, so extraction never fails because of logging.
- Files: `.quotewise/logs/extraction-<UTC date>.jsonl`, or `$QUOTEWISE_LOG_DIR`. They are gitignored through `.quotewise`, and `extraction-*.jsonl` is also ignored for a custom folder.
- `extract_quotation` creates one logger per call. It passes the logger to `extractAndSave` as `onModelEvent`. After saving it writes `extraction_saved` with the quotation id; if saving throws, it writes `extraction_not_saved` and rethrows.

**Events** (each line: `kind: "quotation_extraction"`, `event`, `at`, `extractionId`, `model`, `supplier`, `quote: {chars, sha256 prefix}`, and `eve: {sessionId, turnId, callId}` when called from eve):

| event | when | extra fields |
| --- | --- | --- |
| `request_started` | immediately before each API attempt | `requestId`, `attempt`, `timeoutMs` |
| `response_received` | the model answered (also when the reply then fails parsing) | `requestId`, `attempt`, `durationMs`, `responseLength` |
| `request_error` | HTTP error, network failure, other API error | `requestId`, `attempt`, `durationMs`, `error: {type: http/network/other, httpStatus, message, body}` (message up to 500 chars, body up to 1,000) |
| `request_timeout` | our timeout cancelled the request | `requestId`, `attempt`, `durationMs`, `timeoutMs` |
| `extraction_saved` | the outcome was stored | `quotationId`, `status`, `failureStage` |
| `extraction_not_saved` | storing failed | `error.message` |

- **Telling calls apart:** each extraction has one `extractionId`. Each attempt has its own `requestId` (`req_<uuid>`) and `attempt` number, shared by that attempt's start and outcome lines.
- **Extraction vs eve's own calls:** every line has `kind: "quotation_extraction"`, and eve's conversational model calls never go to this file (they're in `.eve/logs/`). The `eve` ids cross-reference the two.
- **Quotation id:** request events happen before the record exists, so `extraction_saved` links the `extractionId` to the `quotationId`.

**Security and privacy**
- No prompt, no supplier text and no model reply are logged. The quote is identified by its length and a 16-hex-character SHA-256 prefix (to match repeats without the content); the supplier by name.
- A failed reply's text is still kept where it was before: in the failed record's `failure_json` in the local database.
- Every line passes through `redact`, which removes `AIza…` keys, `key=` URL parameters and the configured key value itself.
- Files stay local. Nothing is sent anywhere.

**Tests:** `tests/extraction-log.test.ts`, 14 tests. The network is blocked: `fetch` is stubbed, counts requests and throws on anything unplanned. A dummy key is used, and the real provider runs.
- success → `request_started` + `response_received` (duration, response length);
- 503, 503, then success → three start/error-or-response pairs, attempts 1–3, three distinct request ids, one extraction id, and the retry count unchanged;
- timeout → `request_started` + `request_timeout`, 1 request, not retried;
- network failure → `request_error` of type `network`, with the key redacted;
- logging never changes extraction: for success, 503-then-success, 503 until retries run out (4 requests), 400 (not retried) and timeout, the result `toEqual`s the unlogged result with the same number of requests;
- a log folder that can't be written doesn't affect extraction;
- through the eve tool: eve's session, turn and call ids are recorded, and `extraction_saved` carries the quotation id (success, and a failed 400 record with `failureStage: model_call`);
- no key, prompt, supplier text or model reply appears in the file;
- `redact` covers all three key forms.

**Fixed while testing:**
- The existing tool tests (`eve-tools.test.ts`) and `npm run demo:saved` redirected the database to a temporary folder but not the new log folder. One run therefore wrote 108 test lines to the real `.quotewise/logs/`; all were from that run, with no eve session ids.
- Both now set `QUOTEWISE_LOG_DIR` to their temporary folder, and that stray folder was deleted.
- The real `.quotewise/quotewise.db` (record 1) was not touched.

**Results:**
- `npm test` 283/283 (15 files). `npm run typecheck` clean, also with unused-code checks on. `eve build` succeeds. `npm run demo:saved` makes 6 extraction requests and 0 for comparing. `git diff --check` clean.
- `tests/live/.results/` is unchanged and no API calls were made.

**Limitations**
- **Not yet seen live:** the first real eve extraction will show whether the Google provider surfaces 503 / network details as expected. The mocks follow the provider's real error path.
- Logs are never rotated or deleted (one file per UTC day).
- A slow response still looks like a hang until the timeout, because the call doesn't stream. The log now shows exactly when each attempt started and ended.

### Why eve called `extract_quotation` twice (2026-12-13; read-only, no API calls)

- **What happened:** the first successful live eve extraction was eve session 24464, `turn_0`, with Kaveri Packwell.
  - Call 1 (`call_2726…`) timed out after 240 s and saved failed record 2.
  - Call 2 (`call_1013…`) made a fresh extraction in 13.9 s and saved record 3.
  - The buyer never asked for a retry.
- **Evidence:** eve's OpenTelemetry trace (`.eve/traces/v1/9e053d4b…`), `.quotewise/logs/extraction-2026-12-13.jsonl`, and SQLite opened read-only and immutable, which left no sidecar files and the hash unchanged.
  - **Step 0:** the model reply ends in a tool call (`finish_reason: tool-calls`), then call 1 runs 08:32:50–08:36:50.
  - **Step 1:** a new model reply (6.2 s, `tool-calls`), then call 2 runs 08:36:56–08:37:10.
  - **Step 2:** the model writes the summary (`stop`).
- **Root cause: the model chose to call again.**
  - Every step has `agent.step.attempt = 0`, so eve did not re-run a step.
  - The two calls have different call ids, with a model reply between them.
  - The tool returned normally instead of throwing, so the harness had nothing to retry.
  - Our code never retries a timeout, and each call made exactly one Google request.
  - Both calls had identical arguments.
  - The model's reasoning at step 1 quotes the "offer to try again only if the buyer asks" instruction, then decides to retry anyway.
- **Lesson:** a prompt line is not enough. Duplicate protection has to be in the tool.

### Duplicate protection for `extract_quotation` (2026-12-13; mocked, no API calls planned)

**Rules** (`agent/lib/extract-once.ts`, `extractOnce`). These are checked before any model call. "The same quote" means:
- the same message text, ignoring surrounding whitespace;
- the same supplier, ignoring case and spacing. When no supplier name is given, the text alone is matched.

| # | Rule | Reason code | What happens |
| --- | --- | --- | --- |
| 1 | The same quote is being extracted right now | `in_progress` | Waits and shares the original's result (success or failure). No second request, no second record. |
| 2 | The same quote was already handled in this eve turn (same eve `session.id` + `turn.id`), whatever the outcome | `same_turn` | Returns that record. **A failure is never retried automatically within a turn.** This is the Kaveri incident. |
| 3 | The same quote was extracted successfully in the last 15 minutes | `recently_saved` | Returns that record. |
| - | Anything else | none | A fresh extraction, saved as a new record |

"Anything else" includes:
- corrected or new text (any change);
- the same text from another named supplier;
- a retry the buyer asks for in a later turn;
- a failed quote outside an eve turn;
- a success older than 15 minutes.

**Behaviour:**
- **A duplicate is final.** It makes no model request and saves nothing. The tool returns the original record's normal view, plus:
  - `duplicate: true`;
  - `originalQuotationId`;
  - `duplicateReason`;
  - a `note`. For a failure, the note says to report it and to try again only if the buyer asks in a new message.
- Fresh results now carry `duplicate: false`.
- **Costs are always recalculated** for the requirement passed in the current call, so a reused extraction gets the current requirement's landed cost and questions.
- **Records are never overwritten or deleted.** Every fresh attempt, failed ones included, is a new row. The extraction code, retry policy, 240 s timeout, schema, pricing model and model are unchanged.
- **Logging:** a duplicate writes one `duplicate_reused` line (quotation id, status, failure stage, reason) and no request events.
- **Instructions:** `instructions.md` has one added line: a `duplicate: true` result is final.

**Where the state lives:**
- Rules 1 and 2 use process memory: the in-flight calls, and up to 1,000 (turn, quote) → quotation id entries.
- Each key includes the database path, and a remembered record must still match the text and supplier, so one database can never answer for another.
- Rule 3 reads the database.
- **Limitation:** rules 1 and 2 cover one running agent process (`eve dev`, or one server). Several instances sharing one database would be protected only by rule 3. Doing better would need the eve turn stored per record, which is a schema change that was not made.

**Tests:** `tests/duplicate-extraction.test.ts`, 13 tests, network blocked.

The Kaveri incident replayed with the same arguments, session and turn:
- Call 1 hangs, and the 240 s timeout fires on a fake clock. Record 1 is saved as failed.
- Call 2 has a new call id and the same turn. It makes **0 requests** and returns `duplicate: true` for record 1, with reason `same_turn` and the timeout message. Only one record exists.
- The log reads started, timeout, saved, `duplicate_reused`.

The other tests:
- an explicit retry in a later turn makes 1 request and creates new record 2; failed record 1 is unchanged (deep-equal);
- a failure outside an eve turn can be retried;
- concurrent identical calls, success: 1 request, 1 record; the waiting call gets an identical view plus `duplicate: true` and `in_progress`;
- concurrent identical calls, failure: 1 request, and the waiting call is not re-extracted;
- concurrent different quotes are not merged;
- a recent success is reused in a later turn, in another session, with a respelled supplier name, and with no name and extra whitespace;
- a changed requirement reuses the extraction, and the cost and questions equal a fresh calculation for the new requirement (and differ from the first);
- the 15-minute window: reused just inside it, extracted afresh just outside it;
- corrected text after a success, and after a failure, in the same turn is extracted afresh;
- the same text under another supplier is a new quote;
- the turn memory never crosses databases.

**Results:**
- `npm test`: 296/296 (16 files).
- `npm run typecheck` clean, also with unused-code checks on.
- `eve build` succeeds.
- `npm run demo:saved`: 6 extraction requests, 0 for comparisons.
- `git diff --check` clean.
- The real `.quotewise/quotewise.db` (records 1–3) is unchanged: same hash, opened read-only.

### Incident: an unplanned live test run (2026-12-13, about 09:34–09:38 UTC)

**What happened:**
- While checking this change, I (Claude) ran `npx vitest run` instead of `npm test`.
- Unlike `npm test`, that command does not exclude `tests/live/`. So the live tests loaded the real key and called Google, against the standing "no Google API calls" rule.
- I noticed after about 4 minutes and stopped the processes I had started.

**Requests:** five live Gemma requests, read from the new raw files in `tests/live/.results/`. None was retried.

| Test | Started (UTC) | Outcome |
| --- | --- | --- |
| smoke | 09:34:12 | reply after 159 s |
| Sharma | 09:34:12 | 503 high demand |
| six-suppliers, Kaveri | 09:34:12 | no answer before the stop |
| case `gst-alag` | 09:34:14 | reply after 67 s |
| case `agar-1000` | 09:35:22 | no answer before the stop |

**What it changed:**
- `tests/live/.results/smoke.json`, `sharma.json` and `case-gst-alag.json` were overwritten with this run's results. The folder is gitignored and local; the earlier raw `.jsonl` files are kept.
- The real database and the real `.quotewise/logs` were not touched.
- These results were not reviewed and are not counted as verification.

**Prevention:** run the suite only with `npm test`, or with explicit offline test files.

### Supplier identity and revised quotations (2026-12-13; mocked only, no API calls)

**Goal:**
- A supplier is a business, not a name.
- A revision updates that supplier's quotation for the same buying need instead of adding another.
- Every message stays on record.

**Migration 2** (`agent/lib/store/database.ts`). It is applied automatically when a database is opened, in one transaction. Existing files open as before.

| Change | What it does |
| --- | --- |
| `suppliers` rebuilt | The UNIQUE `name_key` constraint is dropped, so two businesses can share a name. New columns `gstin` (UNIQUE), `address` and `address_key`. Ids, names and created times are copied unchanged. |
| `supplier_contacts` (new) | Verified phone numbers and email addresses; each has one owner. |
| `procurements` (new) | One buying need: `requirement_json` and a canonical `requirement_key`. |
| `quotations.procurement_id` (new column) | NULL for legacy rows, which become a context of their own. Indexed for the effective lookup. |
| `quotation_messages` (new) | An append-only history of every incoming message. Triggers reject `UPDATE` and `DELETE`. |
| `effective_quotations` (new view) | Each supplier's latest extracted quotation per procurement. |

Each history row holds:
- the supplier, procurement and quotation;
- the original text, channel and received time;
- the outcome: extracted or failed, with the stage and message;
- the message's own extraction, before merging, and its issues;
- the action: `created`, `updated`, `replaced`, `unchanged` or `not_applied`;
- what changed or was withdrawn;
- the eve session, turn and call ids.

The migration also back-fills the history: each existing quotation becomes one `created` message, marked `legacy`, received at its `created_at`.

How the table rebuild is made safe:
- A migration can be marked `rebuildsTables`. SQLite then switches foreign keys off around its transaction, which is its documented rebuild procedure.
- `PRAGMA foreign_key_check` must come back clean before the migration commits.
- Nested store operations now use savepoints, so one message is a single transaction.

**Legacy data:**
- Every quotation, id, text and timestamp is kept. Nothing is deleted or rewritten.
- Each legacy supplier keeps its id and becomes provisional: no GSTIN, contact or address.
- Legacy suppliers are never merged. Version 1 had already grouped messages by name: that grouping is kept, but not repeated for new messages.
- For example, on the real database Kaveri's records 1 and 2 (failed) and 3 (extracted) stay as they are. Record 3 becomes Kaveri's effective quotation in the "no procurement" context.
- A later name-only message from "Kaveri Packwell" asks which supplier it is, because the name alone does not identify it.

**How a supplier is matched** (`agent/lib/store/identity.ts`; read-only, never writes):
1. **GSTIN.** The format and check character are verified. It is given, or found exactly once in the quote text.
2. **Verified phone or email.** These are tool inputs from the channel or the buyer, never read from the quote text. A phone is compared on its last 10 digits; an email in lower case.
3. **Verified address together with the name.**
4. **Explicit reference.** A `supplierId` or `quotationId` from an earlier result, or `newSupplier: true` (the buyer confirmed it is a different business).

The outcomes:
- **existing:** one supplier, and nothing points elsewhere. Identifiers it did not have yet are added, never replaced.
- **new:** a new supplier. It is provisional when it has no identifiers.
- **ambiguous:** same-named suppliers that the evidence neither confirms nor rules out.
- **conflict:** for example, a GSTIN belongs to one supplier and the phone to another.
- **invalid:** for example, a bad GSTIN or an unknown id.

What rules a supplier out, and what doesn't:
- A different GSTIN or a different verified address rules a same-named supplier out, so the message makes a new supplier.
- A different phone number does not rule it out, because a business can have several numbers. The tool asks instead.

On ambiguous, conflict or invalid, nothing is extracted or saved. The tool returns `needsClarification` with the candidates (ids, GSTIN, contacts, address, latest quotation). If the sender was only found to be ambiguous after reading the quote (no name given), the extraction is kept in memory for 15 minutes, so the follow-up call does not read it again.

**Procurement:**
- An explicit `procurementId` is used as given.
- Otherwise, a referenced quotation's procurement is used.
- Otherwise, a requirement reuses the latest procurement with exactly that requirement, or creates one.
- With none of these, the quotation has no procurement.
- A new requirement is a new procurement, so its quotes never overwrite older ones.
- With no requirement passed, costs use the procurement's requirement.

**Revisions** (`agent/lib/quote/merge-update.ts`, pure). The message is extracted on its own. In it, "unknown" means not addressed, never removed.
- **Stated facts:** a fact the revision states replaces the old one, with the revision's words as evidence. Restating the same value keeps the original evidence, except that an estimate now confirmed becomes confirmed.
- **Unmentioned facts:** these keep their value, status and original evidence.
- **The price is one unit:** a new figure or basis replaces the whole price. An old unit is never attached to a new figure, so "Ab ₹12 final" leaves the unit unknown.
- **Withdrawn or unclear terms:** a fact the revision withdraws becomes unknown, with a note quoting the supplier's words. "Withdraws" means either a checked `withdrawn` entry, or the revision's own conflict or vague wording about that fact without a new value ("GST ka dekh lenge").
- **Replacement as a whole:** when the message says it replaces the earlier quote (`replacement_words`, checked against the text), nothing carries over.
- **Lists:** offers, inclusions and open questions are kept, and new ones added. An offers withdrawal clears the old offers. Old ambiguities and conflicts about a changed or withdrawn fact are dropped; the rest are kept.

The extraction extension is the smallest one needed:
- The flat model schema gains two **optional** keys: `replacement_words` (a string) and `withdrawn` (`[{field, words}]`, over a fixed field list). The prompt gains one paragraph about them.
- A reply without these keys means "none", silently, so older replies and every saved live reply parse as before.
- Their words must appear in the message (issue `REVISION_WORDS_NOT_IN_TEXT`). Otherwise they are ignored.
- They travel as `revision` on a successful extraction result. They are not part of the quotation or pricing schema.

**Flow** (`agent/lib/extract-once.ts`, used by `extract_quotation`):
1. Identity and procurement (read-only).
2. Duplicates.
3. Extraction, with the retry policy and 240 s timeout unchanged.
4. One transaction:
   - no effective quotation for (supplier, procurement): a new quotation. A failed first attempt is still saved as a failed quotation, as before.
   - an effective quotation, and the extraction succeeded: it is merged in place. The id stays, the revision goes up by one, and the projections are rewritten.
   - an effective quotation, and the extraction failed: the message is stored as `not_applied`, and the quotation is untouched.

**Duplicate protection, now keyed on supplier identity:**
- A message is the same if it has the same supplier id, or the same evidence for a supplier not saved yet, plus the same text.
- In progress (in-flight): unchanged.
- **Same turn and recently saved now read the message history** in SQLite, using the eve session, turn and call ids stored on each message. They therefore also hold across restarts; the earlier in-memory limit for same-turn now applies to in-flight only.
- A name-only repeat of a message a candidate supplier already sent is still a duplicate.
- A repeat carrying identifiers the candidate does not have is asked about, not folded in.
- An explicit retry in a later turn, with `supplierId`, makes a new attempt.

**Tools and agent:**
- `extract_quotation`:
  - new inputs: `supplierId`, `quotationId`, `newSupplier`, `supplierGstin`, `supplierPhone`, `supplierEmail`, `supplierAddress`, `procurementId`;
  - returns `supplierId`, `provisionalSupplier`, `procurementId`, `messageId`, `action`, `update {changed, withdrawn}`, `messageFailure`, or `needsClarification` with candidates;
  - the log lines carry the action and ids, plus a new `identity_unresolved` event.
- `compare_suppliers`:
  - compares effective quotations only. A supplier with only failed attempts is shown as failed;
  - optional `procurementId`, `supplierIds`, and a requirement defaulting to the procurement's;
  - same-named suppliers are labelled "Name (supplier N)".
- `instructions.md`: reuse the `supplierId` and `procurementId`, never pick a candidate for the buyer, ask when identity is unclear, report the action, and compare effective quotations.

**Tests:** `tests/supplier-identity.test.ts`, 14 tests through the real tools. The network is blocked and the replies are scripted.
1. Same name with different GSTINs: two suppliers, and the comparison labels them apart.
2. The same GSTIN (also in another case or spelling, and also found only in the quote text) resolves to the same supplier and updates in place.
3. A phone in two formats matches; so does an email.
4. A name alone: ambiguous, with 0 requests and nothing saved. Then `newSupplier` gives a separate supplier; two same-named suppliers are both offered; a GSTIN and a phone pointing at different suppliers is a conflict.
5. A revised price updates the same id (revision 2, still one quotation), and costs follow the revision.
6. A delivery-only update keeps the confirmed price and its evidence.
7. A GST-only update: every other fact deep-equals the original, evidence included, and the facts table agrees.
8. Changed and withdrawn terms:
   - a withdrawal makes the fact unknown with the supplier's words in its note;
   - vague wording withdraws GST;
   - an invented withdrawal is ignored, and the message is `unchanged`;
   - a replacement carries nothing over;
   - a new figure with no unit never borrows the old one.
9. Unparseable and HTTP 400 revisions are `not_applied`, the quotation deep-equals the one before, and both are in the history.
10. The history holds four messages in order, with each message's own extraction and its changes. `UPDATE` and `DELETE` are refused.
11. A new requirement gives a new procurement and a new quotation, and the old one is unchanged. The same requirement reuses its procurement and updates only its own quotation. Comparing by procurement uses only that procurement.
12. Repeats by id, by GSTIN and by name only make 0 requests. Concurrent calls for a supplier not saved yet make one request and create one supplier.
13. Same name and the same text with different GSTINs: not deduplicated (two requests). With an unknown phone it asks instead.
14. A version-1 database file with legacy rows (Kaveri ids 1–3, Om id 7):
    - opens at version 2, the foreign-key check is clean, and the ids, texts and statuses are unchanged;
    - effective = 3, with four legacy history messages;
    - the legacy suppliers are provisional, and a new same-named supplier is not merged with them;
    - re-opening does nothing.

**Existing tests updated for the new rules:**
- `store.test.ts`: the migration versions; a name-only save now makes a new provisional supplier.
- `eve-tools.test.ts`: a garbled revision is `not_applied`, and the comparison keeps the effective quote.
- `duplicate-extraction.test.ts`: an explicit retry or a corrected quote passes `supplierId`; a corrected quote updates the same quotation; a re-sent message after the window is `unchanged`.
- `model-extraction.test.ts`: `withdrawn` is the fourth list of flat objects.

**Results:**
- `npm test`: 310/310 (17 files).
- `npm run typecheck` clean.
- `eve build` succeeds.
- `npm run demo:saved`: 6 extraction requests and 0 for comparisons, with the same comparison as before.
- Only these four commands were run.
- The real `.quotewise/quotewise.db` has not been opened: its hash is unchanged, and it is migrated the next time eve opens it.
- `tests/live/.results/` is unchanged.

**Limitations and open edge cases:**
- **Live behaviour not seen yet:** whether Gemma fills `withdrawn` / `replacement_words` sensibly. The offline tests use scripted replies.
- **Two kinds of revision look the same:** a revision that restates a full quote without saying it replaces the old one is merged, so terms it leaves out stay active.
- **A name-only revision asks the buyer** unless the agent passes `supplierId` / `quotationId` (by design; it relies on the agent following the instructions).
- **"Verified" is the caller's word:** the tool cannot check that a phone or address passed in is verified.
- **A GSTIN in the quote text** is used only when exactly one valid GSTIN appears. A buyer's GSTIN alone in the text would be taken as the supplier's.
- **Same requirement, same procurement:** identical requirements share a procurement. Two separate orders with exactly the same requirement need an explicit new `procurementId` flow, which is not built yet.
- **Not attached later:** a quotation saved before any requirement (no procurement) is not attached to a procurement later.
- **Duplicates across procurements:** a duplicate of a message saved for another procurement returns that original (and its procurement), as the duplicate rule has always done.
- **Not in the history:**
  - messages refused for identity, which are not saved;
  - manual `store.update` calls (not supplier messages).
- **Legacy back-fill:** a legacy row updated before version 2 is back-filled with its current data.
- **In-flight sharing and the kept extraction** live in process memory.


### Hardening: identity, history, GSTIN, complete revisions, procurement (2026-12-13; mocked only, no API calls)

**Migration 3** (rebuilds tables; ids and rows copied unchanged):
- `quotation_messages`: new actions `unresolved` (no quotation, no supplier unless certain) and `needs_confirmation`, and a new outcome `not_extracted`. New columns: `revision_json`, `evidence_json`, `resolution_json`, `resolves_message_id`. Still append-only.
- `supplier_contacts.verified_by` (`channel` | `buyer` | `unconfirmed_input`). Only verified contacts are unique and matched on. Older contacts become `unconfirmed_input`.
- `suppliers.address_verified_by`, and a new `buyer_gstins` table.

**The six fixes:**
1. **Unclear sender:** every message whose sender, GSTIN or procurement is unclear is stored as `unresolved`. The effective quotation is untouched. A message that was already read keeps its extraction, and the buyer's answer applies it without reading it again (`resolvesMessageId`). The in-memory pending cache was removed.
2. **Address matching:** needs the same name plus a verified address on both sides. An address alone, or an unverified one, only produces an ambiguous result with candidates.
3. **Contact verification:** phone, email and address are unverified unless `contactsConfirmedByBuyer` is set (tool), or `verifiedBy: "channel"` comes from trusted code. Unverified contacts are kept as notes and only ever make a match ambiguous.
4. **Buyer vs supplier GSTIN:** GSTINs in the quote are labelled by nearby words ("our" / "your", "bill to", …). The buyer's GSTIN (on record, or `buyerGstin`) is never taken as the supplier's, and given as `supplierGstin` it is refused. An unlabelled GSTIN is used only if a saved supplier has it, or if the buyer's GSTIN is on record. Otherwise the result is `gstin_unclear` and the buyer is asked.
5. **Complete revised quotes:** a quote with the price plus at least 3 other facts that does not say it replaces the old one, while the old one has terms it omits, becomes `needs_confirmation` (`omittedTerms`). The buyer answers with `revisionMode` `replace` or `merge`.
6. **Procurement:** a requirement alone never picks an existing procurement. If one or more procurements have the same requirement, the result is `procurement_unclear` with candidates. An explicit `procurementId` or `quotationId` reuses one; `newProcurement` starts a separate order.

**Duplicate protection** now considers only applied messages, and runs before the procurement question.

**Tests:** 6 new tests (H1–H6) in `tests/supplier-identity.test.ts`. Existing tests were updated to pass `procurementId` for follow-ups, mark contacts as confirmed, and expect schema version 3.

**Results:** `npm test` 316/316 (17 files). Typecheck clean. `eve build` succeeds. `demo:saved` makes 6 extraction requests and 0 for comparisons. The real database hash is unchanged.

**Open:**
- (Done in the documentation sync below.) `instructions.md` and the README did not describe the new inputs yet.
- GSTIN labelling uses keyword heuristics.
- Two concurrent first quotes with the same new requirement could create two procurements.

### Documentation sync (2026-12-13; no code changes, no API calls)

`agent/instructions.md`, `README.md` and this log were brought in line with the code. This was checked against the tool schemas in `agent/tools/extract_quotation.ts` and `agent/tools/compare_suppliers.ts`, and against `extract-once.ts`, `store/identity.ts`, `store/quotations.ts` and `quote/merge-update.ts`.

**`agent/instructions.md`:**
- How to use `supplierId` / `quotationId`.
- `supplierGstin` vs `buyerGstin`.
- `contactsConfirmedByBuyer`, only for details the buyer gave or confirmed; an address counts only with the name.
- `newSupplier`.
- Procurement selection: `procurementId`, `procurementCandidates`, `newProcurement`.
- A table of every `needsClarification` reason, with the input that answers it.
- `revisionMode`.
- All actions, and duplicates.

**`README.md`:**
- Tool and database descriptions updated.
- A new section, "Suppliers, orders and revisions", covering:
  - identity evidence and its order;
  - verified contacts, buyer vs supplier GSTIN;
  - procurements;
  - revisions and complete-quote confirmation;
  - history and clarification;
  - duplicate protection.
- New known limitations.
- RAG stated as not integrated.

**This log:**
- Corrected the outdated "no database" note.
- Test count updated to 316/316.
- Status entry for the hardening added.

**Not changed:** application code and tests. Nothing was run except reading files: the documentation describes code that was last verified by `npm test` 316/316, typecheck, `eve build` and `demo:saved` in the hardening entry above.

### Integration: procurement + RAG merge (2026-12-13; no API calls)

We merged `origin/feature/procurement-rag-improvements` into `integrate/procurement-rag`. The merge was already in progress. It was not aborted, reset or redone, and nothing is committed.

**Conflicts resolved** by combining the procurement side (stage 2) with the RAG side (stage 3):

| File | Resolution |
|---|---|
| `package.json` | Both scripts kept: `demo:saved` (ours) and `ingest-knowledge` (theirs). Our `test:live:sharma` is kept; the RAG branch had dropped it. Dependencies and devDependencies were identical on both sides and match the root entry of the merged `package-lock.json`. No new packages: RAG uses `ai` and `@ai-sdk/google`, already present. |
| `agent/instructions.md` | All supplier identity, supplier id, procurement, revision, partial update, clarification, duplicate and comparison instructions kept unchanged. Added: a "which tool for what" table; a general rule to explain limitations instead of guessing (from theirs); and a `lookup_procurement_knowledge` section. That section covers: inputs; answering only from `hits` excerpts; naming each source (`title` + `sourceUrl`); saying so when `hits` is empty; never filling a supplier's unknowns from the notes; and keeping costing (quotation tools) apart from background (knowledge notes). |
| `README.md` | All procurement documentation kept. Added: the `lookup_procurement_knowledge` tool; a "Procurement knowledge (RAG)" section (knowledge base format, pipeline, embeddings, tool input and output, ingestion check, tests); the `npm run ingest-knowledge` command; and the `QUOTEWISE_RAG_EMBEDDINGS` variable. Replaced the "RAG not in this branch" lines with RAG limitations. All of it was checked against `agent/lib/rag/*.ts`, the tool schema and the script. |
| `BUILD_LOG.md` | Both histories kept. The RAG branch's "RAG subsystem" section at the top merged cleanly. The one conflicting architecture line now records both the database and the RAG module. The project tree and test count were updated, and this entry added. |

**Where the RAG branch's docs differ from its code.** I documented the code; the RAG section at the top of this log and `docs/RAG.md` are kept as written.
- The notes live in `knowledge/` at the project root, not `agent/knowledge/`.
- The retrieval score is 0.4 × cosine + 0.3 × body word overlap + 0.3 × title/heading/topic overlap, with a minimum of 0.12. `docs/RAG.md` says 0.55 / 0.45.
- `scripts/ingest-knowledge.ts` always uses the hashed embedder; `QUOTEWISE_RAG_EMBEDDINGS` affects only the tool's lookups. The script's own comment says otherwise.

**Checks:**
- No conflict markers remain in the four files.
- `git diff --check` is clean for the working tree. In the index it flags one line in the incoming `docs/RAG.md`: a markdown hard line break (two trailing spaces), left as is.
- `git status` shows no unmerged paths. `MERGE_HEAD` is still present, so the merge is ready for the user to commit.
- All RAG files are present: `agent/lib/rag/` (7 files), the tool, `docs/RAG.md`, `knowledge/` (6 notes and `SOURCES.md`), `scripts/ingest-knowledge.ts`, and `tests/rag/` (3 test files and a fixture).

**Results:**
- `npm test`: 333/333 (20 files), including `tests/rag`. The RAG tests use the offline hashed embedder; `QUOTEWISE_RAG_EMBEDDINGS` was unset and is not `google` in `.env.local`.
- `npm run typecheck` clean.
- `.\node_modules\.bin\eve.cmd build` succeeds, and `lookup_procurement_knowledge` is in the discovery manifest.
- `npm run demo:saved`: 6 extraction requests (scripted, no network) and 0 for comparisons.
- No live tests and no Google calls. The real `.quotewise/quotewise.db` is unchanged (same sha256).

**Open, from the RAG branch:**
- The built server finds the notes at `<project>/knowledge`, relative to `.output/server/_chunks/`, and `eve build` does not copy them into `.output`. Running from this checkout works. A deployment that ships only `.output` would fail every lookup with "No knowledge markdown". The fix is to bundle the notes or configure the path; it is not made here, because this was a docs and conflict resolution only. *(Fixed in the next entry: the notes are now bundled as server assets.)*
- Google embeddings and the RAG tool in a live conversation are untested.

### RAG notes bundled into the build (2026-12-13; no API calls)

**Problem.** The loader read the notes from `<project>/knowledge` (a path relative to the module, which in the bundle resolves outside `.output`), and `eve build` did not copy them. A deployment of `.output` alone failed every lookup with "No knowledge markdown".

**Constraint found.** The task asked for Nitro's `serverAssets` "where compatible". eve 1.11 is not compatible with a project-level setting:
- `toNitroConfig` in `node_modules/eve/dist/src/internal/nitro/host/create-host-nitro.js` builds the whole Nitro config: `rootDir` = project root, `serverDir: false`, `publicAssets: []`, `scanDirs: []`, and no `serverAssets`.
- c12 looks for `nitro.config` only in `.eve/builds/<random>/nitro/`, which is new on every build.
- `defineAgent({ build })` accepts only `externalDependencies`.
- Nitro always adds one server-asset folder by default: `{ baseName: "server", dir: resolve(serverDir || rootDir, "assets") }` (`node_modules/nitro/dist/_chunks/nitro.mjs`). Under eve that is `<project>/assets/`.

So the supported route is Nitro's default server-asset folder, and the notes moved there.

**What changed:**
| File | Change |
|---|---|
| `knowledge/` → `assets/knowledge/` | `git mv` of all 7 files. Byte-identical (sha256 checked before and after); frontmatter and bodies untouched. |
| `agent/lib/rag/documents.ts` | `defaultKnowledgeDir()` now points at `assets/knowledge/` (module-relative, as before; no `process.cwd()`). Added `loadBundledKnowledge(storage)`, which reads keys `knowledge:<file>.md` with the same filter (top-level `*.md`, not `SOURCES.md`), order and `parseMarkdownDocument`; `loadKnowledge(dir?)`, which picks the source; `inNitroRuntime()` (`globalThis.__nitro__`); `nitroKnowledgeStorage()` (`await import("nitro/storage")` → `useStorage("assets:server")`); `knowledgeSource(dir?)`. `loadKnowledgeDir` is unchanged apart from sharing the file filter. |
| `agent/lib/rag/retrieve.ts` | `ensureIndex` calls `await loadKnowledge(options.knowledgeDir)` and caches by `knowledgeSource(...)`. Chunking, embeddings, scoring, `topK` and `minScore` are unchanged. |
| `agent/lib/rag/index.ts` | Exports the new loader functions and constants. |
| `package.json`, `package-lock.json` | Added `unstorage@^2.0.0-beta.0`. Nitro's storage runtime imports it, and Nitro lists it only as a dev dependency with `autoInstall`. This is the range Nitro asks for (npm `latest`). Lockfile: one package added; npm recomputed `dev`/`devOptional` flags on others, with no version changes. |
| `tests/rag/bundled-assets.test.ts` | 9 new tests, offline. |
| `README.md`, `docs/RAG.md` | Paths, how the notes ship, limitations. `docs/RAG.md` also corrected to the real score weights (0.4 / 0.3 / 0.3, minimum 0.12). |

**How it works at runtime.**
- `eve build` turns each note into `.output/server/_virtual/<file>.md.mjs` (the text as a string). These are listed in `.output/server/_chunks/storage.mjs` as `server:knowledge:<file>.md`. That chunk is mounted at `/assets` in Nitro's storage. No `.md` file is in `.output`, and `.output/public` is empty.
- Inside the built server, `loadKnowledge()` sees `globalThis.__nitro__`, imports `nitro/storage` (bundled to `./storage.mjs`), and reads `useStorage("assets:server")`, keys `knowledge:<file>.md`.
- Outside Nitro (vitest, `npm run ingest-knowledge`), it reads `assets/knowledge/` relative to `documents.ts`. An explicit `knowledgeDir` still wins.

**Tests added** (`tests/rag/bundled-assets.test.ts`):
- the notes are in `assets/knowledge/`, with no root `knowledge/` and no `public/knowledge/`;
- the asset base and prefix constants;
- server-asset loading gives the same six documents, metadata and bodies as disk loading (`toEqual`);
- `SOURCES.md`, nested keys and other folders are skipped, and byte values are decoded;
- an empty bundle gives a clear error;
- outside Nitro, loading works after `chdir` to another folder;
- an explicit `knowledgeDir` wins even inside Nitro;
- inside Nitro the source is the bundle;
- hashed embeddings remain the default.

**Checks:**
| Check | Result |
|---|---|
| `npm test` | 342/342 (21 files) |
| `npm run typecheck` | clean |
| `.\node_modules\.bin\eve.cmd build` | succeeds; `lookup_procurement_knowledge` in the discovery manifest; 0 `.md` files in `.output`; `.output/public` empty |
| `npm run demo:saved` | 6 extraction requests (scripted), 0 for comparisons. PowerShell shows `NativeCommandError` only for Node's SQLite ExperimentalWarning on stderr |
| Real `.quotewise/quotewise.db` | unchanged (same sha256) |

**Deployment smoke test.** The scripts are in the session scratchpad, not the repo.
- *Setup.*
  - `.output` was copied alone into a new temp folder, and the working directory was set there.
  - Environment: `QUOTEWISE_RAG_EMBEDDINGS=hashed`, an empty `GOOGLE_GENERATIVE_AI_API_KEY`, and the DB and log paths inside the temp folder.
  - Every `fs` read inside the source checkout was made to throw. A control read of `assets/knowledge/` was confirmed blocked first.
  - The built `node-server.mjs` was imported with a test-only loader hook. The hook appended in memory only an export of the bundled `lookup_procurement_knowledge` and `retrieveKnowledge`; no file was changed.
- *Results:*
  - The server was in Nitro mode.
  - `useStorage("assets:server").getKeys("knowledge")` listed all 7 files.
  - Six tool calls each returned 3 hits with `hashed-v1`, the expected top document, and `sourceName` / `sourceUrl`:
    - 3-ply vs 5-ply → corrugated-board-construction (0.527);
    - GST → gst-for-quotations (0.775);
    - freight → freight-and-delivery-terms (0.525);
    - MOQ → moq-payment-validity (0.216);
    - supplier GSTIN → supplier-evaluation (0.318);
    - GSM → corrugated-dimensions-gsm-strength (0.467).
  - All six documents appeared among retrieved hits.
  - A nonsense query returned 0 hits and the "do not invent" note.
  - 0 attempted reads of the source checkout.
- *Not public.* The real server was started from the same `.output`-only folder (`node .output/server/index.mjs`) and stopped afterwards. `/` returned 200. Six guesses at a note URL returned 404, with no note text in any body:
  - `/knowledge/…`
  - `/assets/knowledge/…`
  - `/server/knowledge/…`
  - `/<file>.md`
  - `/_virtual/…`
  - `/_nitro/assets/…`
- No chat turn and no model or Google call was made.

**Limits:**
- The smoke test called the tool directly, not through an agent conversation.
- The route depends on Nitro's default `assets/` folder. A future eve that exposes `serverAssets`, or a Nitro that changes the default, should be checked against this smoke test.
- `assets/knowledge/SOURCES.md` still mentions `agent/knowledge/*.md`; it was left byte-identical. *(Corrected in the next entry.)*

### Docs: stale knowledge-folder references (2026-12-13; docs only)

- `assets/knowledge/SOURCES.md`: the first paragraph now says `assets/knowledge/*.md` instead of `agent/knowledge/*.md`. This is the only change to any file in `assets/knowledge/`; the six notes are untouched.
- `README.md`: removed the limitation bullet saying `SOURCES.md` was stale.
- `BUILD_LOG.md`: the RAG subsystem summary at the top now names `assets/knowledge/`.
- Left as written: the dated merge entry ("The notes live in `knowledge/` at the project root", "`knowledge/` (6 notes …)") and the bundling entry's move table. They describe the state at the time.
- No code changed and nothing was run.
