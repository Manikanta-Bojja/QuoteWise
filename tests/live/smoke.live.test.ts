/**
 * LIVE smoke test: exactly ONE real Google API request (short Hinglish quote), no retries.
 * Run first (`npm run test:live:smoke`); only run the six-supplier test once this passes.
 * The raw response is saved to tests/live/.results/smoke-<time>.raw.jsonl before parsing.
 * The procedure is in `smoke-run.ts`; `tests/smoke-guard.test.ts` checks it without network.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { live, outputMode } from "./live-setup";
import { checkSmoke, runSmoke } from "./smoke-run";

describe.skipIf(!live)("LIVE smoke: one short Hinglish quote, one request", () => {
  it("connects, returns the flat JSON with the current key names, maps and validates", { timeout: 300_000 }, async () => {
    const { result, rawFile } = await runSmoke({ outputMode });
    const lines = readFileSync(rawFile, "utf8").trim().split("\n");
    expect(lines, "API attempts").toHaveLength(1);
    const raw = JSON.parse(lines[0]!) as { text?: string; error?: unknown };
    console.log(JSON.stringify({ raw, issues: result.ok ? result.issues : undefined }, null, 2));
    const problems = checkSmoke(result, raw.text);
    expect(problems, problems.join("\n")).toEqual([]);
  });
});
