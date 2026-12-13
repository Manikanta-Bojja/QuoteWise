/**
 * The LIVE six-supplier checks (`tests/live/six-checks.ts`) run here on the SCRIPTED pipeline
 * (faithful hand-written replies, no network), so they can never drift from the domain model
 * unnoticed. This proves the checks fit the current shapes; it says nothing about real Gemma
 * output, which only `npm run test:live:six` can show.
 */
import { describe, expect, it, vi } from "vitest";
import { analyseQuotes } from "../agent/lib/quote/analyse";
import { challengeQuoteTexts } from "./fixtures/challenge-quote-texts";
import { meenaRequirement } from "./fixtures/challenge-quotes";
import { faithfulReply, scriptedModel } from "./fixtures/scripted-replies";
import { checks } from "./live/six-checks";

describe("live six-supplier checks, on scripted replies", () => {
  it("every check passes on faithful replies, and every supplier has questions", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new Error("no network in this test");
    });
    try {
      const analysis = await analyseQuotes(
        challengeQuoteTexts.map((t) => ({ text: t.text, supplierName: t.supplierName, channel: t.channel })),
        meenaRequirement,
        { modelFor: (i) => scriptedModel(faithfulReply(i.supplierName!)) },
      );
      expect(Object.keys(checks).sort()).toEqual(challengeQuoteTexts.map((t) => t.supplierName).sort());
      for (const s of analysis.suppliers) {
        if (!s.ok) throw new Error(`${s.supplier}: ${s.failure.message}`);
        checks[s.supplier]!(s.quotation);
        expect(s.questions.length, s.supplier).toBeGreaterThan(0);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
