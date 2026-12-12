/**
 * Hindi/Hinglish wording: GST, freight, dispatch/delivery, hedges and conditions.
 * Each case is a SCRIPTED model draft validated against the text. It tests the lexicon and
 * rules, not whether a real model reads Hinglish correctly (tests/live/ covers some of that).
 */
import { describe, expect, it } from "vitest";
import { check } from "./helpers";

describe("GST", () => {
  it("'GST alag se lagega' is GST extra", () => {
    const r = check("Rate 13 rupaye per piece, GST alag se lagega.", (q) => {
      q.gst = { status: "confirmed", value: { mode: "inclusive" }, source: "GST alag se lagega" };
    });
    expect(r.quotation.gst).toMatchObject({ value: { mode: "exclusive" } });
    expect(r.codes).toEqual(["CONTRADICTS_TEXT@gst"]);
  });

  it("'GST ke saath' is GST included", () => {
    const r = check("₹15 per piece GST ke saath.", (q) => {
      q.gst = { status: "confirmed", value: { mode: "exclusive" }, source: "GST ke saath" };
    });
    expect(r.quotation.gst).toMatchObject({ value: { mode: "inclusive" } });
  });

  it("'GST sahit' and 'GST alag' in one quote is a conflict", () => {
    const r = check("Rate ₹14 GST sahit.\nGST alag lagega.", (q) => {
      q.gst = { status: "confirmed", value: { mode: "inclusive" }, source: "GST sahit" };
    });
    expect(r.quotation.gst.status).toBe("unknown");
    expect(r.quotation.conflicts.map((c) => c.field)).toEqual(["gst"]);
  });
});

describe("freight", () => {
  it("'transport ka kharcha alag' is freight extra, amount not invented", () => {
    const r = check("Transport ka kharcha alag rahega.", (q) => {
      q.freight = { status: "confirmed", value: { mode: "included" }, source: "Transport ka kharcha alag rahega" };
    });
    expect(r.quotation.freight).toMatchObject({ value: { mode: "extra" } });
    expect(r.quotation.freight.status !== "unknown" && r.quotation.freight.value).toEqual({ mode: "extra" });
  });

  it("'lagbhag ₹800 bhada lagega' is approximate freight extra", () => {
    const r = check("Lagbhag ₹800 bhada lagega.", (q) => {
      q.freight = { status: "confirmed", value: { mode: "extra", amountInr: 800 }, source: "Lagbhag ₹800 bhada lagega" };
    });
    expect(r.quotation.freight).toMatchObject({ status: "estimated", basis: "approximate", value: { amountInr: 800 } });
    expect(r.quotation.ambiguities).toEqual([expect.objectContaining({ field: "freight", kind: "approximate" })]);
  });
});

describe("dispatch vs delivery", () => {
  it("'2 din mein bhej denge' is dispatch", () => {
    const r = check("Maal 2 din mein bhej denge.", (q) => {
      q.delivery = { status: "confirmed", value: { kind: "delivery", minDays: 2, maxDays: 2 }, source: "2 din mein bhej denge" };
    });
    expect(r.quotation.delivery).toMatchObject({ value: { kind: "dispatch" } });
  });

  it("'5 din mein pahunch jayega' is delivery", () => {
    const r = check("5 din mein pahunch jayega.", (q) => {
      q.delivery = { status: "confirmed", value: { kind: "dispatch", minDays: 5, maxDays: 5 }, source: "5 din mein pahunch jayega" };
    });
    expect(r.quotation.delivery).toMatchObject({ value: { kind: "delivery" } });
  });

  it("'7 din mein ho jayega' says neither → interpretation", () => {
    const r = check("7 din mein ho jayega.", (q) => {
      q.delivery = { status: "confirmed", value: { kind: "delivery", minDays: 7, maxDays: 7 }, source: "7 din mein ho jayega" };
    });
    expect(r.quotation.delivery).toMatchObject({ status: "estimated", basis: "interpretation" });
    expect(r.codes).toEqual(["UNSUPPORTED_READING@delivery"]);
  });

  it("'stock pe depend karega' and 'dekh lenge' are vague, never confirmed", () => {
    const r = check("Delivery stock pe depend karega.\nDekh lenge, 5 din mein pahunch jayega.", (q) => {
      q.delivery = { status: "confirmed", value: { kind: "delivery", minDays: 5, maxDays: 5 }, source: "5 din mein pahunch jayega" };
    });
    expect(r.quotation.delivery).toMatchObject({ status: "estimated", basis: "interpretation" });
    expect(r.quotation.ambiguities.map((a) => [a.field, a.kind])).toEqual([
      ["delivery", "vague"],
      ["delivery", "vague"],
    ]);
  });
});

describe("conditions", () => {
  it("'agar 1000 lo toh ₹12' is not the main price", () => {
    const r = check("Agar 1000 lo toh ₹12 per piece, warna ₹14 per piece.", (q) => {
      q.pricing = { basis: "per_piece", unitPriceInr: { status: "confirmed", value: 12, source: "toh ₹12 per piece" } };
    });
    expect(r.quotation.pricing).toMatchObject({ unitPriceInr: { status: "unknown" } });
    expect(r.codes).toEqual(["FROM_CONDITIONAL_OFFER@pricing.unitPriceInr"]);
  });

  it("the unconditional ₹14 in the same sentence stays confirmed", () => {
    const r = check("Agar 1000 lo toh ₹12 per piece, warna ₹14 per piece.", (q) => {
      q.pricing = { basis: "per_piece", unitPriceInr: { status: "confirmed", value: 14, source: "warna ₹14 per piece" } };
    });
    expect(r.quotation.pricing).toMatchObject({ unitPriceInr: { status: "confirmed", value: 14 } });
    expect(r.quotation.conflicts).toEqual([]);
  });

  it("'1000 lene pe' discount is conditional", () => {
    const r = check("1000 lene pe 5% kam kar denge.", (q) => {
      q.paymentTerms = {
        status: "confirmed",
        value: { description: "5% off on 1000", cashDiscountPercent: 5 },
        source: "1000 lene pe 5% kam kar denge",
      };
    });
    expect(r.quotation.paymentTerms).toMatchObject({ status: "estimated", basis: "interpretation" });
    expect(r.codes).toEqual(["CONDITIONAL_TERMS@paymentTerms"]);
  });

  it("'sirf registered dealers ke liye' credit is conditional", () => {
    const r = check("30 din ka credit sirf registered dealers ke liye.", (q) => {
      q.paymentTerms = {
        status: "confirmed",
        value: { description: "30-day credit", creditDays: 30 },
        source: "30 din ka credit sirf registered dealers ke liye",
      };
    });
    expect(r.quotation.paymentTerms.status).toBe("estimated");
    expect(r.quotation.ambiguities).toEqual([expect.objectContaining({ field: "payment", kind: "conditional" })]);
  });

  it("'sab milake ₹6,500' is vague about what it covers", () => {
    const r = check("500 box sab milake ₹6,500.", (q) => {
      q.gst = { status: "confirmed", value: { mode: "inclusive" }, source: "sab milake ₹6,500" };
    });
    expect(r.quotation.gst).toMatchObject({ status: "estimated", basis: "interpretation" });
    expect(r.quotation.ambiguities).toEqual([expect.objectContaining({ field: "gst/freight", kind: "vague" })]);
  });
});
