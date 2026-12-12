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
import type { Quotation } from "../../agent/lib/quote/schema";
import { challengeQuoteTexts } from "../fixtures/challenge-quote-texts";
import { meenaRequirement } from "../fixtures/challenge-quotes";
import { live, outputMode, rawRecorder, retry, save } from "./live-setup";

const notConfirmed = (f: { status: string }) => expect(f.status).not.toBe("confirmed");

const checks: Record<string, (q: Quotation) => void> = {
  "Kaveri Packwell": (q) => {
    expect(q.moq).toMatchObject({ status: "confirmed", value: 1000 });
    expect(q.gst).toMatchObject({ value: { mode: "exclusive", ratePercent: 18 } });
    expect(q.freight.status).toBe("unknown");
  },
  "Nilgiri Boxes": (q) => {
    expect(q.gst).toMatchObject({ value: { mode: "inclusive" } });
    expect(q.freight).toMatchObject({ status: "estimated", value: { mode: "extra" } });
    expect(q.delivery).toMatchObject({ value: { kind: "dispatch" } });
  },
  "Arya Corrugators": (q) => {
    expect(q.pricing).toMatchObject({ basis: "per_kg", weightPerBoxKg: { status: "estimated", value: 0.32 } });
    notConfirmed(q.freight);
    expect(q.delivery.status).toBe("unknown");
  },
  "Om Cartons": (q) => {
    expect(q.pricing).toMatchObject({ basis: "lump_sum", forQuantity: 500, totalInr: { value: 6500 } });
    notConfirmed(q.gst);
    notConfirmed(q.freight);
    expect(q.delivery.status).toBe("unknown");
  },
  "Sharma Traders": (q) => {
    expect(q.pricing).toMatchObject({ basis: "per_piece", unitPriceInr: { value: 12 } });
    notConfirmed(q.spec.ply);
    expect(q.gst.status).toBe("unknown");
    expect(q.otherOffers.join(" ")).toMatch(/19/);
  },
  "Pinnacle Pack Solutions": (q) => {
    expect(q.gst).toMatchObject({ value: { mode: "exclusive" } });
    expect(q.gst.status !== "unknown" && "ratePercent" in q.gst.value && q.gst.value.ratePercent).toBeFalsy();
    expect(q.validityDays).toMatchObject({ value: 3 });
    expect(q.freight.status).toBe("unknown");
  },
};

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
