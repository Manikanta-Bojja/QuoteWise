/**
 * LIVE smoke test: exactly ONE real Google API request (short Hinglish quote), no retries.
 * Run first (`npm run test:live:smoke`); only run the six-supplier test once this passes.
 * The request is cancelled after 240 s if Google does not answer (test timeout 300 s, so the
 * timeout is recorded rather than the test being cut off).
 * tests/live/.results/smoke-<time>.raw.jsonl gets "request_started" before the request and the
 * response / error / timeout as it happens, before parsing.
 * The procedure is in `smoke-run.ts`; `tests/smoke-guard.test.ts` checks it without network.
 */
import { describe, expect, it } from "vitest";
import { live, outputMode, readRawLog } from "./live-setup";
import { checkSmoke, runSmoke } from "./smoke-run";

describe.skipIf(!live)("LIVE smoke: one short Hinglish quote, one request", () => {
  it("connects, returns the flat JSON with the current key names, maps and validates", { timeout: 300_000 }, async () => {
    const { result, rawFile } = await runSmoke({ outputMode });
    const events = readRawLog(rawFile);
    console.log(JSON.stringify({ events, issues: result.ok ? result.issues : undefined }, null, 2));
    expect(events.filter((e) => e.event === "request_started"), "API requests").toHaveLength(1);
    const outcome = events.at(-1)!;
    if (outcome.event !== "response") throw new Error(`no model response: ${outcome.event}: ${JSON.stringify("error" in outcome ? outcome.error : outcome)}`);
    const problems = checkSmoke(result, outcome.text);
    expect(problems, problems.join("\n")).toEqual([]);
  });
});
