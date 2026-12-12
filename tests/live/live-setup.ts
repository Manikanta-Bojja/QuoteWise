/**
 * Shared setup for LIVE tests (real Google API calls). Not part of `npm test`.
 * - Loads GOOGLE_GENERATIVE_AI_API_KEY from .env.local when not in the environment.
 * - `rawRecorder` writes every raw model response to disk synchronously, the moment it arrives,
 *   so an interrupted run or a later parsing failure never loses what the model said.
 * - Saves each run's final output under tests/live/.results/ (gitignored).
 */
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelResponseRecord, OutputMode } from "../../agent/lib/quote/extract";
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
 * Returns a hook that appends each raw response to `<dir>/<name>-<time>.raw.jsonl`
 * (one JSON line per attempt) synchronously, before the reply is parsed.
 */
export function rawRecorder(name: string, dir = RESULTS_DIR) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${name}-${stamp()}.raw.jsonl`);
  const record = (r: ModelResponseRecord & { label?: string }) => {
    appendFileSync(file, `${JSON.stringify(r)}\n`);
    console.log(`[live] raw response saved: ${file}${r.label ? ` (${r.label})` : ""}`);
  };
  return { file, record };
}

export function save(name: string, data: unknown, dir = RESULTS_DIR) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${name}.json`);
  writeFileSync(file, JSON.stringify(data, null, 2));
  console.log(`[live] saved ${file}`);
}
