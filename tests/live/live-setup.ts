/**
 * Shared setup for LIVE tests (real Google API calls). Not part of `npm test`.
 * - Loads GOOGLE_GENERATIVE_AI_API_KEY from .env.local when not in the environment.
 * - `rawRecorder` writes every model event to disk synchronously: "request_started" just before
 *   each request, then its response / error / timeout the moment it happens. An interrupted or
 *   hung run, or a later parsing failure, never loses what was sent or what came back.
 * - Saves each run's final output under tests/live/.results/ (gitignored).
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelEvent, OutputMode } from "../../agent/lib/quote/extract";
import type { RetryPolicy } from "../../agent/lib/quote/retry";

if (!process.env.GOOGLE_GENERATIVE_AI_API_KEY && existsSync(".env.local")) process.loadEnvFile(".env.local");

export const live = !!process.env.GOOGLE_GENERATIVE_AI_API_KEY;
export const RESULTS_DIR = "tests/live/.results";

/** QUOTEWISE_OUTPUT_MODE=schema|json overrides the default, to compare the two on purpose. */
export const outputMode = (process.env.QUOTEWISE_OUTPUT_MODE as OutputMode | undefined) || undefined;

/** Bounded retries on rate limits and transient errors, logged. For multi-call runs. */
export const retry: RetryPolicy = {
  onRetry: ({ attempt, delayMs, reason }) => console.warn(`[live] attempt ${attempt} failed (rate limit or transient); waiting ${Math.round(delayMs / 1000)} s. ${reason}`),
};

/** Exactly one attempt: no retry of any kind. */
export const SINGLE_ATTEMPT: RetryPolicy = { maxAttempts: 1 };

const stamp = () => new Date().toISOString().replace(/[:.]/g, "-");

/**
 * Returns a hook that appends each model event to `<dir>/<name>-<time>.raw.jsonl` (one JSON line
 * per event) synchronously: "request_started" before the request, then its outcome.
 */
export function rawRecorder(name: string, dir = RESULTS_DIR) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${name}-${stamp()}.raw.jsonl`);
  const record = (e: ModelEvent & { label?: string }) => {
    appendFileSync(file, `${JSON.stringify(e)}\n`);
    const detail = e.event === "request_started" ? `timeout ${e.timeoutMs / 1000} s` : `after ${Math.round(e.elapsedMs / 1000)} s`;
    console.log(`[live] ${e.event} (attempt ${e.attempt}, ${detail})${e.label ? ` ${e.label}` : ""} → ${file}`);
  };
  return { file, record };
}

/** Reads a raw log back: one event per line. */
export function readRawLog(file: string): (ModelEvent & { label?: string })[] {
  return readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

export function save(name: string, data: unknown, dir = RESULTS_DIR) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${name}.json`);
  writeFileSync(file, JSON.stringify(data, null, 2));
  console.log(`[live] saved ${file}`);
}
