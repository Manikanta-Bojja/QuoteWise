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
import { MAX_REPLACED_SHARE, MODEL_KEY_COUNT, type ModelQuote, modelKeyList, modelQuoteSchema, prepareModelReply } from "./model-schema";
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

/** What one API attempt returned, before any parsing, mapping or validation. */
export interface ModelResponseRecord {
  /** 1 for the first attempt, 2 for a retry, … */
  attempt: number;
  at: string;
  /** The model's raw text, when a response arrived (also when it is not valid JSON). */
  text?: string;
  /** Present when the attempt failed. */
  error?: { message: string; statusCode?: number; body?: string };
}

export interface ExtractOptions {
  /** Defaults to the agent's model. Tests pass a mock. */
  model?: LanguageModel;
  /** Known from context (e.g. the chat it came from); overrides what the model reads. */
  supplierName?: string;
  channel?: Channel;
  outputMode?: OutputMode;
  retry?: RetryPolicy;
  /**
   * Called synchronously after every API attempt, before the reply is parsed, so the raw
   * response can be persisted even if parsing, mapping or validation later fails.
   */
  onModelResponse?: (record: ModelResponseRecord) => void;
  abortSignal?: AbortSignal;
}

export type ExtractionFailureStage =
  | "empty_input"
  | "model_call"
  | "rate_limited"
  | "quota_exhausted"
  | "unparseable_output"
  | "schema_validation";

export interface SchemaIssue {
  path: string;
  message: string;
}

export type ExtractionResult =
  | {
      ok: true;
      quotation: Quotation;
      /** What mapping and validation changed or dropped. Empty when the model was faithful. */
      issues: ValidationIssue[];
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
- Wording that depends on something ("depends on stock", "dekh lenge") is not a value: missing, and list it in "unclear".
- A conditional offer ("agar 5-ply chahiye toh 19", "1000 lene pe 13", "only for orders above 1000") is not the main quote: put it in other_offers in the supplier's words and never use its price or spec for the main fields.
- Do not assume a unit the supplier did not write: "rate 12 rupaye" does not say per piece, so price_status "interpreted".
- List every vague, approximate or conditional phrase in "unclear" with field, kind ("approximate", "vague" or "conditional"), the exact words and a short polite question for the supplier.
- If the quote contradicts itself (GST both included and extra, two different rates, two delivery times), do not choose: set that fact missing and add a "conflicts" entry quoting each statement verbatim, with a question.

Return one JSON object (not an array) with exactly these keys and no others:
${modelKeyList()}
Amounts are plain numbers (₹6,500 → 6500).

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
    const call = { model: options.model ?? DEFAULT_EXTRACTION_MODEL, system: EXTRACTION_SYSTEM_PROMPT, prompt, temperature: 0, abortSignal: options.abortSignal };
    let attempt = 0;
    const result = await withRetry<{ output: unknown }>(async () => {
      attempt++;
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
        options.onModelResponse?.({ attempt, at: new Date().toISOString(), text: r.text });
        return r;
      } catch (error) {
        options.onModelResponse?.({ attempt, at: new Date().toISOString(), ...responseOf(error) });
        throw error;
      }
    }, options.retry);
    reply = result.output;
  } catch (error) {
    return describeFailure(error, rawText);
  }

  const { value, fixes, replaced } = prepareModelReply(reply);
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
  return { ok: true, quotation: parsed.data, issues };
}

function describeFailure(error: unknown, rawText: string): ExtractionResult {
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

function responseOf(error: unknown): Pick<ModelResponseRecord, "text" | "error"> {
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
