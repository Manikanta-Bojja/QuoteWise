/**
 * Plain-text quotation extraction: raw supplier message → `Quotation`.
 *
 * 1. The model fills the FLAT model-facing schema (`model-schema.ts`), not the domain schema.
 *    Same model and credentials as the eve agent: Gemma 4 on the Gemini API (`../model.ts`).
 * 2. The reply is parsed and brought into the flat shape (`prepareModelReply`): format slips
 *    fixed, absent or invalid keys set to "not stated", every change reported. A reply that
 *    mostly ignores the format is rejected. Then it is checked locally with Zod.
 * 3. `mapModelOutput` converts it to the domain fields, keeping confirmed / estimated / unknown
 *    apart and turning anything missing or out of range into unknown (never 0).
 * 4. `validateQuotation` checks every value against the raw text and fixes, downgrades or
 *    rejects guesses (see `validation/`).
 * 5. The result is validated against the domain `quotationSchema`, with the raw text kept.
 *
 * Google rate limits are retried with backoff (`retry.ts`); nothing else is.
 * Failures never throw: they come back as `{ ok: false, stage, ... }` with the model's raw
 * output and the issues, so a person (or the agent) can see what went wrong.
 */
import { APICallError, generateText, type LanguageModel, NoObjectGeneratedError, Output, RetryError } from "ai";
import type { z } from "zod";
import { quotewiseModel } from "../model";
import { mapModelOutput } from "./map-model-output";
import { MAX_REPLACED_SHARE, MODEL_KEY_COUNT, type ModelQuote, modelKeyList, modelQuoteSchema, prepareModelReply, type WithdrawableField } from "./model-schema";
import { ModelCallError, type RetryPolicy, withRetry } from "./retry";
import { type Quotation, quotationSchema } from "./schema";
import { normalize, type ValidationIssue, validateQuotation } from "./validation";

/** Same model instance as `agent/agent.ts`. */
export const DEFAULT_EXTRACTION_MODEL = quotewiseModel;

/**
 * How the JSON shape is enforced.
 * - "json" (default): JSON mode (`responseMimeType: application/json`), no schema sent; the
 *   field list is in the prompt and the reply is checked locally with Zod.
 * - "schema": also send the flat schema for constrained decoding (`responseJsonSchema`).
 *   Google rejects it for gemma-4-26b-a4b-it: "The specified schema produces a constraint that
 *   has too many states for serving" (live, 2026-12-13). Kept for models that accept it.
 */
export type OutputMode = "json" | "schema";
export const DEFAULT_OUTPUT_MODE: OutputMode = "json";

type Channel = Quotation["supplier"]["channel"];

/** Each API request is cancelled (fetch aborted) if no answer arrives within this time. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 240_000;

/**
 * One event of one API attempt, reported before any parsing, mapping or validation:
 * - request_started: written immediately before the request is sent;
 * - response: the model's raw text arrived (also when it is not valid JSON);
 * - error: the API or network failed (HTTP error status, connection failure);
 * - timeout: no answer within `timeoutMs`; the request was cancelled.
 */
export type ModelEvent =
  | { event: "request_started"; attempt: number; at: string; timeoutMs: number }
  | { event: "response"; attempt: number; at: string; elapsedMs: number; text: string }
  | { event: "error"; attempt: number; at: string; elapsedMs: number; text?: string; error: { message: string; statusCode?: number; body?: string } }
  | { event: "timeout"; attempt: number; at: string; elapsedMs: number; timeoutMs: number; error: { message: string } };

/** Thrown when our request timeout fires; the request has been aborted. */
export class RequestTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`No response from the model within ${timeoutMs / 1000} s; request cancelled.`);
    this.name = "RequestTimeoutError";
  }
}

export interface ExtractOptions {
  /** Defaults to the agent's model. Tests pass a mock. */
  model?: LanguageModel;
  /** Known from context (e.g. the chat it came from); overrides what the model reads. */
  supplierName?: string;
  channel?: Channel;
  outputMode?: OutputMode;
  retry?: RetryPolicy;
  /** Per-request timeout; the request is aborted when it expires. Default 240 s. */
  requestTimeoutMs?: number;
  /**
   * Called synchronously for every API attempt: once just before the request is sent, and once
   * when its response, error or timeout happens, before the reply is parsed. Lets the raw
   * output be persisted even if parsing, mapping or validation later fails, or the run stops.
   */
  onModelEvent?: (event: ModelEvent) => void;
  abortSignal?: AbortSignal;
}

export type ExtractionFailureStage =
  | "empty_input"
  | "model_call"
  | "rate_limited"
  | "quota_exhausted"
  | "timeout"
  | "unparseable_output"
  | "schema_validation";

export interface SchemaIssue {
  path: string;
  message: string;
}

/**
 * What a message says about an EARLIER quotation from the same supplier, each backed by the
 * supplier's exact words (checked against the message). Absent from a first quotation, normally.
 * - replaces: the message replaces the earlier quotation as a whole; nothing old carries over.
 * - withdrawn: earlier terms it withdraws or makes unclear; they must not stay active.
 */
export interface RevisionSignals {
  replaces?: { words: string };
  withdrawn: { field: WithdrawableField; words: string }[];
}

export type ExtractionResult =
  | {
      ok: true;
      quotation: Quotation;
      /** What mapping and validation changed or dropped. Empty when the model was faithful. */
      issues: ValidationIssue[];
      /** Only used when the message revises a saved quotation (see merge-update.ts). */
      revision?: RevisionSignals;
    }
  | {
      ok: false;
      stage: ExtractionFailureStage;
      message: string;
      rawText: string;
      /** The model's raw reply, when there was one. */
      modelOutput?: string;
      validationIssues?: SchemaIssue[];
    };

export const EXTRACTION_SYSTEM_PROMPT = `You turn one supplier's quotation for corrugated packaging boxes into one flat JSON object.

Use only what the quotation text says.
- Every fact has four keys: the value, <name>_status, <name>_src and <name>_note.
- _status: "stated" (said definitely), "approx" (rough figure: approx, about, around, lagbhag, at actuals), "interpreted" (wording had to be read one way, e.g. "all incl." read as GST included), "missing" (not in the text).
- Not in the text: value null (numbers), "missing" (choices) or "" (text); _status "missing"; _src "". Never use 0 for missing.
- _src: the supplier's exact words that state the value, copied verbatim and short. Not translated, not paraphrased.
- _note: for approx or interpreted, say why; for missing, may say what is missing; else "".
- Never fill GST, freight, delivery time, ply, size, payment terms, minimum order or validity from typical practice.
- Wording that depends on something ("subject to availability", "dekh lenge") is not a value: missing, and list it in "unclear".
- price is the figure the supplier wrote; price_basis says what it is for, only if the words say so: per_piece ("/pc", "per box", "each"), per_kg ("per kg"), lump_sum (a total for a stated quantity, with price_qty). If the words do not say, price keeps the figure and price_basis is "missing". Never assume per piece.
- If the main price applies only under a condition ("for orders above 2000"), copy those words into price_condition.
- An alternative or conditional offer beside the main quote ("agar double wall chahiye toh 24", "2000 lene pe 11", "only for orders above 1000") is not the main quote: put it in other_offers with its words, its condition, and its own price, price_basis and price_qty, and never use its price or spec for the main fields.
- List every vague, approximate or conditional phrase in "unclear" with field, kind ("approximate", "vague" or "conditional"), the exact words and a short polite question for the supplier.
- If the quote contradicts itself (GST both included and extra, two different rates, two delivery times), do not choose: set that fact missing and add a "conflicts" entry quoting each statement verbatim, with a question.
- The message may revise an earlier quotation ("revised rate", "ab delivery 7 din"). Fill only what this message says; everything else is missing. If it withdraws an earlier term or makes it unclear ("freight ab alag se batayenge", "old rate valid nahi hai"), add it to "withdrawn" with the field and the exact words. Only if it says it replaces or cancels the earlier quotation as a whole, copy those words into replacement_words.

Return one JSON object (not an array) with exactly these keys and no others:
${modelKeyList()}
Amounts are plain numbers (₹2,400 → 2400).

The text may mix Hindi and English: din = days, rupaye = rupees, kam = less, agar = if, chahiye = needed, toh = then, alag = separate (extra), lagega = will be charged, ke saath / sahit = including, bhada / kiraya = freight, lagbhag = about, bhej denge = will dispatch, pahunch jayega = will be delivered, dekh lenge = we will see.`;

export async function extractQuotation(rawText: string, options: ExtractOptions = {}): Promise<ExtractionResult> {
  if (!rawText.trim()) {
    return { ok: false, stage: "empty_input", message: "The quotation text is empty.", rawText };
  }

  const hints = [
    options.supplierName ? `Supplier name: ${options.supplierName}` : undefined,
    options.channel ? `Received via: ${options.channel}` : undefined,
  ].filter(Boolean);
  const prompt = [...hints, "Quotation text:", '"""', rawText, '"""'].join("\n");
  const mode = options.outputMode ?? DEFAULT_OUTPUT_MODE;

  let reply: unknown;
  try {
    const timeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    const emit = options.onModelEvent ?? (() => {});
    let attempt = 0;
    const result = await withRetry<{ output: unknown }>(async () => {
      attempt++;
      // Our own timer aborts the request itself (the provider passes the signal to fetch).
      const timer = new AbortController();
      let timedOut = false;
      const handle = setTimeout(() => {
        timedOut = true;
        timer.abort(new RequestTimeoutError(timeoutMs));
      }, timeoutMs);
      const abortSignal = options.abortSignal ? AbortSignal.any([options.abortSignal, timer.signal]) : timer.signal;
      const call = { model: options.model ?? DEFAULT_EXTRACTION_MODEL, system: EXTRACTION_SYSTEM_PROMPT, prompt, temperature: 0, abortSignal };
      const started = Date.now();
      const at = () => new Date().toISOString();
      emit({ event: "request_started", attempt, at: at(), timeoutMs });
      try {
        const r = await (mode === "schema"
          ? generateText({
              ...call,
              output: Output.object({ schema: modelQuoteSchema }),
              providerOptions: { google: { structuredOutputs: true } },
              maxRetries: 0, // retries are ours: rate limits only, see retry.ts
            })
          : generateText({
              ...call,
              output: Output.json(),
              providerOptions: { google: { structuredOutputs: false } },
              maxRetries: 0,
            }));
        emit({ event: "response", attempt, at: at(), elapsedMs: Date.now() - started, text: r.text });
        return r;
      } catch (error) {
        const elapsedMs = Date.now() - started;
        if (timedOut) {
          const timeout = new RequestTimeoutError(timeoutMs);
          emit({ event: "timeout", attempt, at: at(), elapsedMs, timeoutMs, error: { message: timeout.message } });
          throw timeout; // not retried: see retry.ts (not an HTTP error)
        }
        if (NoObjectGeneratedError.isInstance(error) && error.text !== undefined) {
          // A reply arrived but is not JSON: log it as the response it is; parsing reports the rest.
          emit({ event: "response", attempt, at: at(), elapsedMs, text: error.text });
        } else {
          emit({ event: "error", attempt, at: at(), elapsedMs, ...responseOf(error) });
        }
        throw error;
      } finally {
        clearTimeout(handle);
      }
    }, options.retry);
    reply = result.output;
  } catch (error) {
    return describeFailure(error, rawText);
  }

  const { value, fixes, replaced, rejected } = prepareModelReply(reply);
  if (rejected) {
    return { ok: false, stage: "schema_validation", message: `The model's reply cannot be used: ${rejected}.`, rawText, modelOutput: JSON.stringify(reply) };
  }
  const checked = modelQuoteSchema.safeParse(value);
  if (!checked.success || replaced.length > MODEL_KEY_COUNT * MAX_REPLACED_SHARE) {
    return {
      ok: false,
      stage: "schema_validation",
      message: "The model's JSON does not match the extraction schema.",
      rawText,
      modelOutput: JSON.stringify(reply),
      validationIssues: checked.success
        ? [{ path: "", message: `${replaced.length} of ${MODEL_KEY_COUNT} keys absent or invalid: ${replaced.join(", ")}` }]
        : toIssues(checked.error),
    };
  }
  const draft: ModelQuote = checked.data;

  const mapped = mapModelOutput(draft, { supplierName: options.supplierName, channel: options.channel });
  const { quotation, issues } = validateQuotation(mapped.fields, rawText);
  const revision = revisionSignals(draft, rawText, issues);
  issues.unshift(
    ...fixes.map((f) => ({ code: "MODEL_FORMAT_FIXED" as const, rule: "mapping", path: f.key, message: `Model JSON: ${f.key}: ${f.message}` })),
    ...mapped.issues,
  );
  if (!options.supplierName && !normalize(rawText).includes(normalize(quotation.supplier.name))) {
    issues.push({
      code: "SUPPLIER_NAME_NOT_IN_TEXT",
      rule: "supplier-name",
      path: "supplier.name",
      message: `Supplier name "${quotation.supplier.name}" is not in the quote; pass supplierName to set it`,
    });
  }

  const parsed = quotationSchema.safeParse({ ...quotation, rawText });
  if (!parsed.success) {
    return {
      ok: false,
      stage: "schema_validation",
      message: "The checked quotation does not match the domain schema.",
      rawText,
      validationIssues: toIssues(parsed.error),
    };
  }
  return { ok: true, quotation: parsed.data, issues, ...((revision.replaces || revision.withdrawn.length) && { revision }) };
}

/** The reply's revision keys, kept only when the supplier's words are really in the message. */
function revisionSignals(draft: ModelQuote, rawText: string, issues: ValidationIssue[]): RevisionSignals {
  const text = normalize(rawText);
  const inText = (words: string, path: string) => {
    const ok = !!words.trim() && text.includes(normalize(words.trim()));
    if (!ok && words.trim()) {
      issues.push({ code: "REVISION_WORDS_NOT_IN_TEXT", rule: "revision", path, message: `"${words}" is not in the message; ignored`, discarded: words });
    }
    return ok;
  };
  const replacement = draft.replacement_words ?? "";
  return {
    ...(inText(replacement, "replacement_words") && { replaces: { words: replacement.trim() } }),
    withdrawn: (draft.withdrawn ?? []).filter((w) => inText(w.words, `withdrawn.${w.field}`)).map((w) => ({ field: w.field, words: w.words.trim() })),
  };
}

function describeFailure(error: unknown, rawText: string): ExtractionResult {
  if (error instanceof RequestTimeoutError) return { ok: false, stage: "timeout", message: error.message, rawText };
  if (error instanceof ModelCallError) {
    const f = error.failure;
    const stage = f.kind === "error" ? "model_call" : f.kind;
    const quota = f.kind !== "error" && f.quotaIds.length ? ` [quota: ${f.quotaIds.join(", ")}]` : "";
    return { ok: false, stage, message: `${f.message}${quota}`, rawText };
  }
  if (NoObjectGeneratedError.isInstance(error)) {
    const modelOutput = error.text;
    let json: unknown;
    try {
      json = modelOutput === undefined ? undefined : JSON.parse(modelOutput);
    } catch {
      json = undefined;
    }
    if (json === undefined) {
      return {
        ok: false,
        stage: "unparseable_output",
        message: "The model did not return valid JSON.",
        rawText,
        modelOutput,
      };
    }
    const check = modelQuoteSchema.safeParse(json);
    return {
      ok: false,
      stage: "schema_validation",
      message: "The model's JSON does not match the extraction schema.",
      rawText,
      modelOutput,
      validationIssues: check.success ? [{ path: "", message: errorMessage(error.cause ?? error) }] : toIssues(check.error),
    };
  }
  return { ok: false, stage: "model_call", message: `Model call failed: ${errorMessage(error)}`, rawText };
}

function responseOf(error: unknown): { text?: string; error: { message: string; statusCode?: number; body?: string } } {
  const e = RetryError.isInstance(error) ? error.lastError : error;
  if (NoObjectGeneratedError.isInstance(e)) return { text: e.text, error: { message: errorMessage(e) } };
  if (APICallError.isInstance(e)) return { error: { message: e.message, statusCode: e.statusCode, body: e.responseBody } };
  return { error: { message: errorMessage(e) } };
}

function toIssues(error: z.ZodError): SchemaIssue[] {
  return error.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
