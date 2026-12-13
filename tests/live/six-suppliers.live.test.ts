/**
 * LIVE: the six challenge quotes through the whole pipeline, one Google API call per supplier,
 * one at a time (six calls in total, plus waits on rate limits). Run after the smoke test passes.
 *
 * Asserts what matters to the buyer (nothing hedged confirmed, nothing unstated filled in, key
 * figures right), not exact JSON. All per-supplier problems are collected and reported together,
 * so one run shows everything without calling the model again.
 */
import { describe, expect, it } from "vitest";
import { analyseQuotes } from "../../agent/lib/quote/analyse";
import { challengeQuoteTexts } from "../fixtures/challenge-quote-texts";
import { meenaRequirement } from "../fixtures/challenge-quotes";
import { live, outputMode, rawRecorder, retry, save } from "./live-setup";
import { checks } from "./six-checks";

describe.skipIf(!live)("LIVE: six challenge quotes through the whole pipeline", () => {
  // Six calls, each up to 240 s, plus rate-limit waits.
  it("extracts, costs, questions and compares all six", { timeout: 3_600_000 }, async () => {
    const raw = rawRecorder("six-suppliers");
    const analysis = await analyseQuotes(
      challengeQuoteTexts.map((t) => ({ text: t.text, supplierName: t.supplierName, channel: t.channel })),
      meenaRequirement,
      // Each request start and raw outcome is on disk as it happens, so an interrupted run keeps it.
      { outputMode, retry, onModelEvent: (input, _i, e) => raw.record({ ...e, label: input.supplierName }) },
    );
    save("six-suppliers", analysis);

    const problems: string[] = [];
    for (const s of analysis.suppliers) {
      if (!s.ok) {
        problems.push(`${s.supplier}: ${s.failure.stage}: ${s.failure.message}`);
        continue;
      }
      console.log(`[live] ${s.supplier}: issues ${JSON.stringify(s.issues.map((i) => `${i.code}@${i.path}`))}`);
      try {
        checks[s.supplier]!(s.quotation);
        expect(s.questions.length).toBeGreaterThan(0);
      } catch (e) {
        problems.push(`${s.supplier}: ${(e as Error).message.split("\n")[0]}`);
      }
    }
    expect(problems, problems.join("\n")).toEqual([]);
  });
});
