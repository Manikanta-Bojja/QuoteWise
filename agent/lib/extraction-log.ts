/**
 * Request-level log of quotation-extraction model calls: one JSONL line per event, written
 * synchronously, so a line is on disk before the request leaves and survives a crash or a hang.
 *
 * Events (all with `kind: "quotation_extraction"`, which tells them apart from eve's own
 * conversational model calls; those are not logged here):
 * - request_started    immediately before each API attempt
 * - response_received  the model answered; duration and response length
 * - request_error      HTTP error, network failure or other API error; status and message
 * - request_timeout    our per-attempt timeout cancelled the request
 * - extraction_saved   the outcome was stored; links the extraction to its quotation id
 *
 * Every extraction gets an `extractionId`; every attempt a distinct `requestId` and its
 * `attempt` number, so retries can be told apart.
 *
 * Privacy: no prompt, no supplier text and no model reply are written. The quote is identified
 * by its length and a short SHA-256 prefix; the supplier by name. API keys are redacted from
 * every line. Files stay local under `.quotewise/logs/` (gitignored), or $QUOTEWISE_LOG_DIR.
 *
 * Logging never changes extraction: it only observes `onModelEvent`, and a failure to write a
 * line is swallowed (reported once on stderr).
 */
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ModelEvent } from "./quote/extract";

export const DEFAULT_EXTRACTION_LOG_DIR = ".quotewise/logs";

export function extractionLogDir(): string {
  return resolve(process.env.QUOTEWISE_LOG_DIR || DEFAULT_EXTRACTION_LOG_DIR);
}

export type ExtractionLogEvent = "request_started" | "response_received" | "request_error" | "request_timeout" | "extraction_saved" | "extraction_not_saved" | "duplicate_reused" | "identity_unresolved";

export interface ExtractionLogEntry {
  kind: "quotation_extraction";
  event: ExtractionLogEvent;
  at: string;
  extractionId: string;
  /** Per attempt; absent on extraction-level events. */
  requestId?: string;
  attempt?: number;
  model: string;
  supplier: string | null;
  quote: { chars: number; sha256: string };
  /** Where the call came from in eve, to cross-reference .eve/logs. */
  eve?: { sessionId?: string; turnId?: string; callId?: string };
  timeoutMs?: number;
  durationMs?: number;
  responseLength?: number;
  error?: { type: "http" | "network" | "other"; httpStatus: number | null; message: string; body?: string };
  quotationId?: number;
  status?: "extracted" | "failed";
  failureStage?: string;
  /** On `extraction_saved` / `duplicate_reused`: what the message did, and where it went. */
  action?: "created" | "updated" | "replaced" | "unchanged" | "not_applied" | "unresolved" | "needs_confirmation";
  messageId?: number;
  supplierId?: number;
  procurementId?: number | null;
  /** On `identity_unresolved`: why nothing was applied (the message is kept in history as pending). */
  identity?: "ambiguous" | "conflict" | "invalid" | "gstin_unclear" | "procurement_unclear" | "replacement_unclear";
  /** On `duplicate_reused`: why no extraction was made (see extract-once.ts). */
  duplicateReason?: "in_progress" | "same_turn" | "recently_saved";
}

type SavedWhere = Pick<ExtractionLogEntry, "action" | "messageId" | "supplierId" | "procurementId">;

export interface ExtractionLogContext {
  model: string;
  sourceText: string;
  supplierName?: string;
  eve?: ExtractionLogEntry["eve"];
  /** Default: `extractionLogDir()`. */
  dir?: string;
}

const MAX_MESSAGE = 500;
const MAX_BODY = 1000;
let warned = false;

export function extractionRequestLog(context: ExtractionLogContext) {
  const dir = context.dir ?? extractionLogDir();
  const extractionId = `ext_${randomUUID()}`;
  const requestIds = new Map<number, string>();
  const requestIdFor = (attempt: number) => {
    if (!requestIds.has(attempt)) requestIds.set(attempt, `req_${randomUUID()}`);
    return requestIds.get(attempt)!;
  };
  const base = {
    kind: "quotation_extraction" as const,
    extractionId,
    model: context.model,
    supplier: context.supplierName ?? null,
    quote: { chars: context.sourceText.length, sha256: createHash("sha256").update(context.sourceText).digest("hex").slice(0, 16) },
    ...(context.eve && { eve: context.eve }),
  };
  let file = "";

  const write = (entry: Omit<ExtractionLogEntry, keyof typeof base>) => {
    const line = redact(JSON.stringify({ ...base, ...entry }));
    try {
      mkdirSync(dir, { recursive: true });
      file = join(dir, `extraction-${entry.at.slice(0, 10)}.jsonl`);
      appendFileSync(file, `${line}\n`);
    } catch (error) {
      if (!warned) {
        warned = true;
        console.error(`[quotewise] extraction log not written (${dir}): ${error instanceof Error ? error.message : error}`);
      }
    }
  };

  return {
    extractionId,
    /** The file last written to (empty until the first event). */
    get file() {
      return file;
    },

    /** Pass as `onModelEvent`. */
    record(e: ModelEvent) {
      const attempt = { requestId: requestIdFor(e.attempt), attempt: e.attempt, at: e.at };
      switch (e.event) {
        case "request_started":
          return write({ event: "request_started", ...attempt, timeoutMs: e.timeoutMs });
        case "response":
          return write({ event: "response_received", ...attempt, durationMs: e.elapsedMs, responseLength: e.text.length });
        case "timeout":
          return write({ event: "request_timeout", ...attempt, durationMs: e.elapsedMs, timeoutMs: e.timeoutMs });
        case "error":
          return write({
            event: "request_error",
            ...attempt,
            durationMs: e.elapsedMs,
            error: {
              type: e.error.statusCode !== undefined ? "http" : NETWORK.test(e.error.message) ? "network" : "other",
              httpStatus: e.error.statusCode ?? null,
              message: e.error.message.slice(0, MAX_MESSAGE),
              ...(e.error.body !== undefined && { body: e.error.body.slice(0, MAX_BODY) }),
            },
          });
      }
    },

    /** After the outcome was stored. `status` / `failure` are this message's extraction outcome. */
    saved(record: { id: number; status: "extracted" | "failed"; failure?: { stage: string } }, where: SavedWhere = {}) {
      write({
        event: "extraction_saved",
        at: new Date().toISOString(),
        quotationId: record.id,
        status: record.status,
        ...(record.failure && { failureStage: record.failure.stage }),
        ...where,
      });
    },

    /** Nothing was applied: the buyer must settle the sender, GSTIN, procurement or replacement first. The message is in history. */
    unresolved(reason: NonNullable<ExtractionLogEntry["identity"]>, messageId?: number) {
      write({ event: "identity_unresolved", at: new Date().toISOString(), identity: reason, ...(messageId !== undefined && { messageId }) });
    },

    /** No extraction was made: this quote was already handled; `record` is the original. */
    duplicate(record: { id: number; status: "extracted" | "failed"; failure?: { stage: string } }, reason: NonNullable<ExtractionLogEntry["duplicateReason"]>, where: SavedWhere = {}) {
      write({
        event: "duplicate_reused",
        at: new Date().toISOString(),
        quotationId: record.id,
        status: record.status,
        ...(record.failure && { failureStage: record.failure.stage }),
        duplicateReason: reason,
        ...where,
      });
    },

    /** The outcome could not be stored (the error is re-thrown by the caller). */
    notSaved(error: unknown) {
      write({
        event: "extraction_not_saved",
        at: new Date().toISOString(),
        error: { type: "other", httpStatus: null, message: (error instanceof Error ? error.message : String(error)).slice(0, MAX_MESSAGE) },
      });
    },
  };
}

export type ExtractionRequestLog = ReturnType<typeof extractionRequestLog>;

const NETWORK = /fetch failed|network|socket|ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|UND_ERR|Headers Timeout|Cannot connect/i;

/** Remove anything key-like: Google keys, `key=` query parameters, and the configured key itself. */
export function redact(line: string): string {
  let out = line.replace(/AIza[0-9A-Za-z_-]{20,}/g, "[REDACTED]").replace(/([?&]key=)[^&\s"\\]+/gi, "$1[REDACTED]");
  const key = process.env.GOOGLE_GENERATIVE_AI_API_KEY;
  if (key && key.length >= 8) out = out.split(key).join("[REDACTED]");
  return out;
}
