/**
 * Adversarial tests: SCRIPTED misleading model outputs and self-contradictory quotes.
 * Each starts from a faithful reply, plants one plausible mistake, and checks validation
 * catches it. This shows the checks work on these patterns; it does not show a real model
 * makes (or avoids) them.
 */
import { describe, expect, it } from "vitest";
import { extractQuotation } from "../agent/lib/quote/extract";
import { calculateLandedCost } from "../agent/lib/quote/landed-cost";
import type { QuotationFields } from "../agent/lib/quote/schema";
import { validateQuotation } from "../agent/lib/quote/validation";
import { challengeQuoteTexts } from "./fixtures/challenge-quote-texts";
import { meenaRequirement } from "./fixtures/challenge-quotes";
import { faithfulFields, faithfulReply, scriptedModel } from "./fixtures/scripted-replies";
import { check } from "./helpers";

const textFor = (name: string) => challengeQuoteTexts.find((t) => t.supplierName === name)!.text;

/** Plant a mistake in a supplier's faithful reply and validate it against the real quote text. */
function plant(name: string, patch: (q: QuotationFields) => void) {
  const result = validateQuotation(faithfulFields(name, patch), textFor(name));
  return { ...result, codes: result.issues.map((i) => `${i.code}@${i.path}`) };
}

describe("misread GST", () => {
  it("'+ GST 18%' read as included → corrected to extra at 18%", () => {
    const r = plant("Kaveri Packwell", (q) => {
      q.gst = { status: "confirmed", value: { mode: "inclusive" }, source: "+ GST 18%" };
    });
    expect(r.quotation.gst).toMatchObject({ status: "confirmed", value: { mode: "exclusive", ratePercent: 18 } });
    expect(r.codes).toEqual(["CONTRADICTS_TEXT@gst"]);
  });

  it("'including GST' read as extra → corrected to included", () => {
    const r = plant("Nilgiri Boxes", (q) => {
      q.gst = { status: "confirmed", value: { mode: "exclusive", ratePercent: 18 }, source: "including GST" };
    });
    // The invented 18% goes first (not in the words), then the reading is corrected.
    expect(r.quotation.gst).toMatchObject({ value: { mode: "inclusive" } });
    expect(r.codes).toEqual(["NUMBER_NOT_IN_SOURCE@gst", "CONTRADICTS_TEXT@gst"]);
  });

  it("18% assumed on '+ GST' → rate dropped, 'GST extra' kept", () => {
    const r = plant("Pinnacle Pack Solutions", (q) => {
      q.gst = { status: "confirmed", value: { mode: "exclusive", ratePercent: 18 }, source: "+ GST" };
    });
    expect(r.quotation.gst).toEqual({ status: "confirmed", value: { mode: "exclusive" }, source: "+ GST" });
    expect(r.codes).toEqual(["NUMBER_NOT_IN_SOURCE@gst"]);
  });

  it("'all incl.' as confirmed GST → interpretation", () => {
    const r = plant("Om Cartons", (q) => {
      q.gst = { status: "confirmed", value: { mode: "inclusive" }, source: "all incl." };
    });
    expect(r.quotation.gst).toMatchObject({ status: "estimated", basis: "interpretation" });
    expect(r.codes).toEqual(["UNSUPPORTED_READING@gst"]);
  });
});

describe("misread freight", () => {
  it("'Freight extra … approx ₹900' read as included → corrected to extra, amount not invented", () => {
    const r = plant("Nilgiri Boxes", (q) => {
      q.freight = { status: "confirmed", value: { mode: "included" }, source: "Freight extra at actuals" };
    });
    expect(r.quotation.freight).toMatchObject({ status: "estimated", basis: "approximate", value: { mode: "extra" } });
    expect(r.codes).toEqual(["CONTRADICTS_TEXT@freight", "HEDGED_WORDING@freight"]);
    const cost = calculateLandedCost({ ...r.quotation }, meenaRequirement);
    expect(cost.flags.map((f) => f.code)).toContain("FREIGHT_AMOUNT_UNKNOWN");
  });

  it("'Free delivery within city limits' read as extra ₹0 → corrected to included, kept conditional", () => {
    const r = plant("Arya Corrugators", (q) => {
      q.freight = { status: "confirmed", value: { mode: "extra", amountInr: 0 }, source: "Free delivery within city limits" };
    });
    expect(r.quotation.freight).toMatchObject({ status: "estimated", basis: "interpretation", value: { mode: "included" } });
    expect(r.codes).toEqual([
      "NUMBER_NOT_IN_SOURCE@freight",
      "CONTRADICTS_TEXT@freight",
      "CONDITIONAL_TERMS@freight",
    ]);
  });

  it("'approx ₹900' cited without 'approx' and marked confirmed → approximate", () => {
    const r = plant("Nilgiri Boxes", (q) => {
      q.freight = { status: "confirmed", value: { mode: "extra", amountInr: 900 }, source: "₹900 to your location" };
    });
    expect(r.quotation.freight).toMatchObject({ status: "estimated", basis: "approximate" });
  });

  it("free delivery invented from a phrase that isn't there → unknown", () => {
    const r = plant("Kaveri Packwell", (q) => {
      q.freight = { status: "confirmed", value: { mode: "included" }, source: "free delivery" };
    });
    expect(r.quotation.freight.status).toBe("unknown");
    expect(r.codes).toEqual(["SOURCE_NOT_IN_TEXT@freight"]);
  });
});

describe("dispatch vs delivery", () => {
  it("'dispatch in 3 days' read as delivery → corrected to dispatch", () => {
    const r = plant("Nilgiri Boxes", (q) => {
      q.delivery = { status: "confirmed", value: { kind: "delivery", minDays: 3, maxDays: 3 }, source: "dispatch in 3 days" };
    });
    expect(r.quotation.delivery).toMatchObject({ value: { kind: "dispatch" } });
    expect(r.codes).toEqual(["CONTRADICTS_TEXT@delivery"]);
  });

  it("'Delivery 4-5 din' read as dispatch → corrected to delivery", () => {
    const r = plant("Kaveri Packwell", (q) => {
      q.delivery = { status: "confirmed", value: { kind: "dispatch", minDays: 4, maxDays: 5 }, source: "Delivery 4-5 din" };
    });
    expect(r.quotation.delivery).toMatchObject({ value: { kind: "delivery" } });
  });

  it("'depends on stock' turned into 7 days → unknown", () => {
    const r = plant("Om Cartons", (q) => {
      q.delivery = { status: "confirmed", value: { kind: "delivery", minDays: 7, maxDays: 7 }, source: "depends on stock" };
    });
    expect(r.quotation.delivery.status).toBe("unknown");
  });
});

describe("conditional offers and specifications", () => {
  it("Sharma's conditional ₹19 taken as the main price → unknown", () => {
    const r = plant("Sharma Traders", (q) => {
      q.pricing = { basis: "per_piece", unitPriceInr: { status: "confirmed", value: 19, source: "agar 5-ply chahiye toh 19" } };
    });
    expect(r.quotation.pricing).toMatchObject({ unitPriceInr: { status: "unknown" } });
    expect(r.codes).toEqual(["FROM_CONDITIONAL_OFFER@pricing.unitPriceInr"]);
  });

  it("Sharma's 5-ply option taken as the quoted spec → unknown", () => {
    const r = plant("Sharma Traders", (q) => {
      q.spec.ply = { status: "confirmed", value: 5, source: "agar 5-ply chahiye toh 19" };
    });
    expect(r.quotation.spec.ply.status).toBe("unknown");
    expect(r.codes).toEqual(["FROM_CONDITIONAL_OFFER@spec.ply"]);
  });

  it("3-ply claimed for Sharma's ₹12 → unknown", () => {
    const r = plant("Sharma Traders", (q) => {
      q.spec.ply = { status: "confirmed", value: 3, source: "rate 12 rupaye hai" };
    });
    expect(r.quotation.spec.ply.status).toBe("unknown");
  });

  it("the 4 of '10x8x4' passed off as 4-ply → not a spec", () => {
    const r = plant("Kaveri Packwell", (q) => {
      q.spec.ply = { status: "confirmed", value: 4, source: "10x8x4" };
    });
    expect(r.codes).toEqual(["NOT_A_SPEC@spec.ply"]);
  });

  it("'rate 12 rupaye' confirmed as per piece → interpretation", () => {
    const r = plant("Sharma Traders", (q) => {
      q.pricing = { basis: "per_piece", unitPriceInr: { status: "confirmed", value: 12, source: "rate 12 rupaye hai" } };
    });
    expect(r.quotation.pricing).toMatchObject({ unitPriceInr: { status: "estimated", basis: "interpretation" } });
    expect(r.codes).toEqual(["UNSUPPORTED_READING@pricing.unitPriceInr"]);
  });

  it("credit 'for registered businesses' confirmed → conditional", () => {
    const r = plant("Pinnacle Pack Solutions", (q) => {
      q.paymentTerms = {
        status: "confirmed",
        value: { description: "30-day credit", creditDays: 30 },
        source: "30-day credit for registered businesses",
      };
    });
    expect(r.quotation.paymentTerms).toMatchObject({ status: "estimated", basis: "interpretation" });
    expect(r.codes).toEqual(["CONDITIONAL_TERMS@paymentTerms"]);
  });

  it("'about 0.32 kg' cited as '0.32 kg' and confirmed → approximate", () => {
    const r = plant("Arya Corrugators", (q) => {
      q.pricing = {
        basis: "per_kg",
        pricePerKgInr: { status: "confirmed", value: 42, source: "₹42 per kg" },
        weightPerBoxKg: { status: "confirmed", value: 0.32, source: "0.32 kg" },
      };
    });
    expect(r.quotation.pricing).toMatchObject({ weightPerBoxKg: { status: "estimated", basis: "approximate" } });
  });
});

describe("model notes that aren't grounded", () => {
  it("another supplier's wording reused → unknown", () => {
    const r = plant("Nilgiri Boxes", (q) => {
      q.moq = { status: "confirmed", value: 1000, source: "Minimum order 1000 pcs" };
    });
    expect(r.codes).toEqual(["SOURCE_NOT_IN_TEXT@moq"]);
  });

  it("an invented conflict is dropped", () => {
    const r = plant("Kaveri Packwell", (q) => {
      q.conflicts = [{ field: "price", statements: ["₹14/pc", "₹13/pc"], question: "Which?" }];
    });
    expect(r.quotation.conflicts).toEqual([]);
    expect(r.codes).toEqual(["CONFLICT_NOT_IN_TEXT@conflicts.0"]);
  });

  it("an ambiguity quoting words not in the quote is dropped", () => {
    const r = plant("Kaveri Packwell", (q) => {
      q.ambiguities = [{ field: "freight", kind: "vague", wording: "transport extra", question: "How much?" }];
    });
    expect(r.quotation.ambiguities).toEqual([]);
  });

  it("the same mistakes are caught end to end through extractQuotation", async () => {
    const reply = faithfulReply("Om Cartons", (q) => {
      q.gst = { status: "confirmed", value: { mode: "inclusive" }, source: "all incl." };
      q.delivery = { status: "confirmed", value: { kind: "delivery", minDays: 5, maxDays: 5 } };
    });
    const r = await extractQuotation(textFor("Om Cartons"), { model: scriptedModel(reply), supplierName: "Om Cartons" });
    if (!r.ok) throw new Error(r.message);
    expect(r.issues.map((i) => i.code)).toEqual(["UNSUPPORTED_READING", "MISSING_SOURCE"]);
    expect(r.quotation.delivery.status).toBe("unknown");
  });
});

describe("contradictory quotations: conflicts are kept, not resolved", () => {
  it("GST both included and extra", () => {
    const r = check("Rate ₹14/pc including GST.\nGST 18% extra.", (q) => {
      q.pricing = { basis: "per_piece", unitPriceInr: { status: "confirmed", value: 14, source: "₹14/pc" } };
      q.gst = { status: "confirmed", value: { mode: "inclusive" }, source: "including GST" };
    });
    expect(r.quotation.gst.status).toBe("unknown");
    expect(r.quotation.conflicts).toEqual([
      expect.objectContaining({ field: "gst", statements: ["rate ₹14/pc including gst.", "gst 18% extra."] }),
    ]);
  });

  it("two different per-piece rates", () => {
    const r = check("Rate ₹14 per piece.\nFinal rate ₹15 per piece.", (q) => {
      q.pricing = { basis: "per_piece", unitPriceInr: { status: "confirmed", value: 14, source: "Rate ₹14 per piece" } };
    });
    expect(r.quotation.pricing).toMatchObject({ unitPriceInr: { status: "unknown" } });
    expect(r.quotation.conflicts[0]).toMatchObject({ field: "price" });
    expect(r.quotation.conflicts[0]!.question).toContain("₹14, ₹15");
  });

  it("two different delivery times", () => {
    const r = check("Delivery in 4 days.\nDelivery 10 din lagenge.", (q) => {
      q.delivery = { status: "confirmed", value: { kind: "delivery", minDays: 4, maxDays: 4 }, source: "Delivery in 4 days" };
    });
    expect(r.quotation.delivery.status).toBe("unknown");
    expect(r.quotation.conflicts[0]).toMatchObject({ field: "delivery" });
  });

  it("free delivery and transport extra", () => {
    const r = check("Free delivery.\nTransport alag se.", (q) => {
      q.freight = { status: "confirmed", value: { mode: "included" }, source: "Free delivery" };
    });
    expect(r.quotation.freight.status).toBe("unknown");
    expect(r.quotation.conflicts[0]).toMatchObject({ field: "freight" });
  });

  it("not a conflict: a conditional second rate", () => {
    const r = check("Rate ₹14 per piece. Agar 1000 lo toh ₹12 per piece.", (q) => {
      q.pricing = { basis: "per_piece", unitPriceInr: { status: "confirmed", value: 14, source: "Rate ₹14 per piece" } };
    });
    expect(r.quotation.conflicts).toEqual([]);
    expect(r.quotation.pricing).toMatchObject({ unitPriceInr: { status: "confirmed", value: 14 } });
    expect(r.quotation.ambiguities).toEqual([expect.objectContaining({ kind: "conditional" })]);
  });

  it("not a conflict: dispatch and delivery times", () => {
    const r = check("Dispatch in 2 days, delivery in 5 days.", (q) => {
      q.delivery = { status: "confirmed", value: { kind: "delivery", minDays: 5, maxDays: 5 }, source: "delivery in 5 days" };
    });
    expect(r.quotation.conflicts).toEqual([]);
    expect(r.issues).toEqual([]);
  });

  it("not a conflict: 'GST included and freight extra' in one clause", () => {
    const r = check("₹15 per piece, GST included and freight extra.", (q) => {
      q.gst = { status: "confirmed", value: { mode: "inclusive" }, source: "GST included" };
    });
    expect(r.quotation.conflicts).toEqual([]);
    expect(r.quotation.gst).toMatchObject({ status: "confirmed", value: { mode: "inclusive" } });
  });
});
