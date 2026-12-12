/**
 * Shared setup for LIVE tests (real Google API calls). Not part of `npm test`.
 * - Loads GOOGLE_GENERATIVE_AI_API_KEY from .env.local when not in the environment.
 * - Logs every rate-limit wait, so a slow run is explained.
 * - Saves each run's output under tests/live/.results/ (gitignored), to inspect without calling again.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import type { OutputMode } from "../../agent/lib/quote/extract";
import type { RetryPolicy } from "../../agent/lib/quote/retry";

if (!process.env.GOOGLE_GENERATIVE_AI_API_KEY && existsSync(".env.local")) process.loadEnvFile(".env.local");

export const live = !!process.env.GOOGLE_GENERATIVE_AI_API_KEY;

/** QUOTEWISE_OUTPUT_MODE=schema|json overrides the default, to compare the two on purpose. */
export const outputMode = (process.env.QUOTEWISE_OUTPUT_MODE as OutputMode | undefined) || undefined;

export const retry: RetryPolicy = {
  onRetry: ({ attempt, delayMs, reason }) => console.warn(`[live] attempt ${attempt} failed (rate limit or transient); waiting ${Math.round(delayMs / 1000)} s. ${reason}`),
};

export function save(name: string, data: unknown) {
  mkdirSync("tests/live/.results", { recursive: true });
  const file = `tests/live/.results/${name}.json`;
  writeFileSync(file, JSON.stringify(data, null, 2));
  console.log(`[live] saved ${file}`);
}
