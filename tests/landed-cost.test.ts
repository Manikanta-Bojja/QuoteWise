import { describe, expect, it } from "vitest";
import { calculateLandedCost, type LandedCostResult, worstStatus } from "../agent/lib/quote/landed-cost";
import { type Quotation, type QuotationInput, quotationSchema } from "../agent/lib/quote/schema";
import { challengeQuotes, meenaRequirement } from "./fixtures/challenge-quotes";
import { testPrice } from "./helpers";

const bySupplier = (name: string) => {
  const quote = challengeQuotes.find((q) => q.supplier.name === name);
  if (!quote) throw new Error(`fixture missing: ${name}`);
  return calculateLandedCost(quote, meenaRequirement);
};
const line = (r: LandedCostResult, item: "goods" | "gst" | "freight") => r.lines.find((l) => l.item === item)!;
const codes = (r: LandedCostResult) => r.flags.map((f) => f.code);

/** A per-piece quote where everything except the price is unknown. */
function quote(overrides: Partial<QuotationInput> = {}): Quotation {
  return quotationSchema.parse({
    supplier: { name: "Test Supplier", channel: "other" },
    spec: { ply: { status: "unknown" }, dimensions: { status: "unknown" } },
    quotedQuantity: { status: "unknown" },
    pricing: testPrice(10, "per_piece"),
    gst: { status: "confirmed", value: { mode: "inclusive" } },
    freight: { status: "confirmed", value: { mode: "included" } },
    moq: { status: "unknown" },
    delivery: { status: "unknown" },
    paymentTerms: { status: "unknown" },
    validityDays: { status: "unknown" },
    ...overrides,
  });
}

describe("challenge fixtures", () => {
  it("all six parse", () => {
    expect(challengeQuotes).toHaveLength(6);
  });

  it("Kaveri Packwell: MOQ 1000 forces double quantity, freight unknown", () => {
    const r = bySupplier("Kaveri Packwell");
    expect(r.billedQuantity).toBe(1000);
    expect(r.surplusUnits).toBe(500);
    expect(line(r, "goods")).toMatchObject({ amountInr: 14000, status: "confirmed" });
    expect(line(r, "gst")).toMatchObject({ amountInr: 2520, status: "confirmed" });
    expect(line(r, "freight")).toMatchObject({ amountInr: null, status: "unknown" });
    expect(r.totals).toMatchObject({ confirmedInr: 16520, estimatedInr: 0, knownInr: 16520, isComplete: false });
    expect(r.totals.unknownItems).toEqual(["freight"]);
    expect(r.costPerNeededBoxInr).toBe(33.04);
    expect(codes(r)).toEqual(expect.arrayContaining(["MOQ_ABOVE_REQUIREMENT", "FREIGHT_UNKNOWN"]));
    expect(codes(r)).not.toContain("SPEC_UNCONFIRMED");
    expect(codes(r)).not.toContain("DELIVERY_TOO_LATE");
  });

  it("Nilgiri Boxes: GST included, freight is an approximate extra", () => {
    const r = bySupplier("Nilgiri Boxes");
    expect(line(r, "goods")).toMatchObject({ amountInr: 6750, status: "confirmed" });
    expect(line(r, "gst")).toMatchObject({ amountInr: 0, status: "confirmed" });
    expect(line(r, "freight")).toMatchObject({ amountInr: 900, status: "estimated" });
    expect(r.totals).toMatchObject({ confirmedInr: 6750, estimatedInr: 900, knownInr: 7650, isComplete: true, status: "estimated" });
    expect(r.costPerNeededBoxInr).toBe(15.3);
    expect(codes(r)).toEqual(
      expect.arrayContaining(["ESTIMATED_COST", "DISPATCH_NOT_DELIVERY", "MOQ_UNKNOWN", "SPEC_UNCONFIRMED"]),
    );
  });

  it("Arya Corrugators: per-kg price converts via an approximate weight", () => {
    const r = bySupplier("Arya Corrugators");
    expect(r.unitPrice).toMatchObject({ amountInr: 13.44, status: "estimated" });
    expect(line(r, "goods")).toMatchObject({ amountInr: 6720, status: "estimated" });
    expect(line(r, "gst")).toMatchObject({ amountInr: 1209.6, status: "estimated" });
    expect(line(r, "freight")).toMatchObject({ amountInr: 0, status: "estimated" });
    expect(r.totals).toMatchObject({ confirmedInr: 0, estimatedInr: 7929.6, knownInr: 7929.6, isComplete: true });
    expect(r.costPerNeededBoxInr).toBe(15.86);
    expect(codes(r)).toEqual(expect.arrayContaining(["ADVANCE_REQUIRED", "DELIVERY_UNKNOWN"]));
  });

  it("Om Cartons: lump sum for exactly 500, 'all incl.' kept as estimated", () => {
    const r = bySupplier("Om Cartons");
    expect(r.billedQuantity).toBe(500);
    expect(r.unitPrice.amountInr).toBe(13);
    expect(line(r, "goods")).toMatchObject({ amountInr: 6500, status: "confirmed" });
    expect(line(r, "gst")).toMatchObject({ amountInr: 0, status: "estimated" });
    expect(line(r, "freight")).toMatchObject({ amountInr: 0, status: "estimated" });
    expect(r.totals).toMatchObject({ knownInr: 6500, isComplete: true, status: "estimated" });
    expect(codes(r)).toContain("DELIVERY_UNKNOWN");
    expect(codes(r)).not.toContain("MOQ_UNKNOWN");
  });

  it("Sharma Traders: ₹12 is stated but not what it is for, so nothing is costed", () => {
    const r = bySupplier("Sharma Traders");
    expect(r.unitPrice).toMatchObject({ amountInr: null, status: "unknown" });
    expect(r.unitPrice.explanation).toContain("₹12");
    expect(line(r, "goods")).toMatchObject({ amountInr: null, status: "unknown" });
    expect(r.totals).toMatchObject({ knownInr: 0, isComplete: false, status: "unknown" });
    expect(r.totals.unknownItems).toEqual(["goods", "gst", "freight"]);
    expect(r.costPerNeededBoxInr).toBeNull();
    expect(r.conditionalSavings).toEqual([{ description: "2% off the goods for cash payment", amountInr: null, status: "unknown" }]);
    expect(r.flags.find((f) => f.code === "PRICE_BASIS_UNKNOWN")).toMatchObject({
      severity: "blocker",
      askSupplier: "You quoted ₹12. Is that per piece, per kg, or for the whole order?",
    });
    expect(codes(r)).toEqual(expect.arrayContaining(["GST_UNKNOWN", "FREIGHT_UNKNOWN", "SPEC_UNCONFIRMED", "CONDITIONAL_DISCOUNT"]));
    // The ₹19 alternative is never costed in place of the main price.
    expect(JSON.stringify(r)).not.toContain("19");
  });

  it("freight extra with no amount is unknown, not zero", () => {
    const r = calculateLandedCost(quote({ freight: { status: "confirmed", value: { mode: "extra" } } }), { quantity: 500 });
    expect(line(r, "freight")).toMatchObject({ amountInr: null, status: "unknown" });
    expect(codes(r)).toContain("FREIGHT_AMOUNT_UNKNOWN");
  });

  it("every flag names the field it is about", () => {
    for (const q of challengeQuotes) {
      for (const f of calculateLandedCost(q, meenaRequirement).flags) expect(f.field, f.code).toBeTruthy();
    }
  });

  it("GST estimated only because the goods are gets no GST question", () => {
    const r = bySupplier("Arya Corrugators");
    expect(line(r, "gst").status).toBe("estimated");
    expect(r.flags.filter((f) => f.code === "ESTIMATED_COST" && f.field === "gst")).toEqual([]);
  });

  it("Pinnacle Pack Solutions: '+ GST' without a rate stays unknown", () => {
    const r = bySupplier("Pinnacle Pack Solutions");
    expect(line(r, "goods")).toMatchObject({ amountInr: 7500, status: "confirmed" });
    expect(line(r, "gst")).toMatchObject({ amountInr: null, status: "unknown" });
    expect(r.totals.knownInr).toBe(7500);
    expect(codes(r)).toEqual(
      expect.arrayContaining(["GST_RATE_UNKNOWN", "SHORT_VALIDITY", "CREDIT_OFFERED", "OPEN_QUESTION"]),
    );
    expect(r.unresolved).toContain("Can you deliver in 5 days?");
  });
});

describe("edge cases", () => {
  const need = { quantity: 500 };

  it("does not scale a lump sum quoted for a different quantity", () => {
    const r = calculateLandedCost(
      quote({ pricing: testPrice(6500, "lump_sum", { forQuantity: { status: "confirmed", value: 400 } }) }),
      need,
    );
    expect(line(r, "goods").amountInr).toBeNull();
    expect(r.costPerNeededBoxInr).toBeNull();
    expect(codes(r)).toContain("LUMP_SUM_QUANTITY_MISMATCH");
    expect(r.unresolved).toContain("What is the total for 500 pcs?");
  });

  it("per-kg price without a weight leaves goods and GST unknown", () => {
    const r = calculateLandedCost(
      quote({
        pricing: testPrice(42, "per_kg"),
        gst: { status: "confirmed", value: { mode: "exclusive", ratePercent: 18 } },
      }),
      need,
    );
    expect(line(r, "goods").status).toBe("unknown");
    expect(line(r, "gst")).toMatchObject({ amountInr: null, status: "unknown" });
    expect(r.totals.knownInr).toBe(0);
    expect(r.flags.find((f) => f.code === "WEIGHT_UNKNOWN")).toMatchObject({ severity: "blocker", askSupplier: "What is the weight of one box in kg?" });
  });

  it("missing price is a blocker, not zero", () => {
    const r = calculateLandedCost(quote({ pricing: testPrice(undefined, "per_piece") }), need);
    expect(line(r, "goods").amountInr).toBeNull();
    expect(r.flags.find((f) => f.code === "PRICE_UNKNOWN")?.severity).toBe("blocker");
  });

  it("MOQ at or below the need changes nothing", () => {
    const r = calculateLandedCost(quote({ moq: { status: "confirmed", value: 500 } }), need);
    expect(r.billedQuantity).toBe(500);
    expect(codes(r)).not.toContain("MOQ_ABOVE_REQUIREMENT");
    expect(codes(r)).not.toContain("MOQ_UNKNOWN");
  });

  it("an estimated MOQ above the need makes goods estimated", () => {
    const r = calculateLandedCost(quote({ moq: { status: "estimated", value: 800, basis: "approximate", note: "said 'around 800'" } }), need);
    expect(r.billedQuantity).toBe(800);
    expect(line(r, "goods")).toMatchObject({ amountInr: 8000, status: "estimated" });
    expect(r.costPerNeededBoxInr).toBe(16);
  });

  it("flags a confirmed ply mismatch as a blocker", () => {
    const r = calculateLandedCost(quote({ spec: { ply: { status: "confirmed", value: 5 }, dimensions: { status: "unknown" } } }), {
      quantity: 500,
      ply: 3,
    });
    expect(r.flags.find((f) => f.code === "SPEC_MISMATCH")).toMatchObject({ severity: "blocker" });
  });

  it("treats rotated dimensions as the same box", () => {
    const r = calculateLandedCost(
      quote({
        spec: {
          ply: { status: "unknown" },
          dimensions: { status: "confirmed", value: { lengthIn: 4, widthIn: 10, heightIn: 8 } },
        },
      }),
      { quantity: 500, dimensions: { lengthIn: 10, widthIn: 8, heightIn: 4 } },
    );
    expect(codes(r)).not.toContain("SPEC_MISMATCH");
  });

  it("flags delivery past the deadline", () => {
    const r = calculateLandedCost(
      quote({ delivery: { status: "confirmed", value: { kind: "delivery", minDays: 10, maxDays: 25 } } }),
      { quantity: 500, neededWithinDays: 21 },
    );
    expect(codes(r)).toContain("DELIVERY_TOO_LATE");
  });

  it("keeps paise exact", () => {
    const r = calculateLandedCost(
      quote({
        pricing: testPrice(13.33, "per_piece"),
        gst: { status: "confirmed", value: { mode: "exclusive", ratePercent: 18 } },
      }),
      { quantity: 3 },
    );
    expect(line(r, "goods").amountInr).toBe(39.99);
    expect(line(r, "gst").amountInr).toBe(7.2); // 39.99 × 18% = 7.1982 → ₹7.20
    expect(r.totals.knownInr).toBe(47.19);
  });

  it("de-duplicates supplier questions", () => {
    const r = calculateLandedCost(quote({ openQuestions: ["How long is this rate valid?"] }), need);
    expect(r.unresolved.filter((q) => q === "How long is this rate valid?")).toHaveLength(1);
  });
});

describe("schema", () => {
  it("rejects an estimated value without a note", () => {
    expect(() => quote({ moq: { status: "estimated", value: 800 } as never })).toThrow();
  });

  it("rejects a negative price", () => {
    expect(() => quote({ pricing: testPrice(-1, "per_piece") })).toThrow();
  });

  it("drops a value given on an unknown field", () => {
    const parsed = quotationSchema.safeParse({ ...quote(), moq: { status: "unknown", value: 5 } });
    // Zod strips unknown keys, so the value is dropped rather than trusted.
    expect(parsed.success && parsed.data.moq).toEqual({ status: "unknown" });
  });
});

describe("worstStatus", () => {
  it("ranks unknown > estimated > confirmed", () => {
    expect(worstStatus()).toBe("confirmed");
    expect(worstStatus("confirmed", "estimated")).toBe("estimated");
    expect(worstStatus("estimated", "unknown", "confirmed")).toBe("unknown");
  });
});
