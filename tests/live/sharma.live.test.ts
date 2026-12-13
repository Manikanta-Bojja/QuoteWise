/**
 * LIVE: exactly ONE real Google API request (Sharma Traders' voice note), no retries, to check
 * the price model's flat schema and prompt against real Gemma output.
 * Run with `npm run test:live:sharma`. The 240 s request timeout fires before the 300 s test
 * timeout, so a hang is recorded rather than cut off.
 * Raw log: tests/live/.results/sharma-<time>.raw.jsonl; result: tests/live/.results/sharma.json.
 * The procedure and checks are in `sharma-run.ts`; `tests/sharma-guard.test.ts` checks them
 * without network.
 */
import { describe, expect, it } from "vitest";
import { live, readRawLog } from "./live-setup";
import { checkSharma, runSharma } from "./sharma-run";

describe.skipIf(!live)("LIVE Sharma: one request through the price model", () => {
  it("keeps ₹12 with an unknown unit, the ₹19 5-ply offer apart, the 2% cash discount, and costs nothing", { timeout: 300_000 }, async () => {
    const out = await runSharma();
    const events = readRawLog(out.rawFile);
    console.log(JSON.stringify({ events, issues: out.result.ok ? out.result.issues : undefined, questions: out.questions }, null, 2));
    expect(events.filter((e) => e.event === "request_started"), "API requests").toHaveLength(1);
    const problems = checkSharma(out);
    expect(problems, problems.join("\n")).toEqual([]);
  });
});
