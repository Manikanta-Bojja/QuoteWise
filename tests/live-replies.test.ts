/**
 * Regression tests built on REAL Gemma 4 replies (tests/fixtures/gemma-live-replies.ts, copied
 * from the first six-supplier live run). Each reply goes through the full local pipeline with
 * a scripted model: format fixes, Zod, mapping, validation. No API calls.
 *
 * These replies all failed the old pipeline at schema_validation. The checks below pin what each
 * observed failure now does: the usable values are kept with their source; the unusable ones
 * become unknown, field by field; nothing is filled in that the supplier did not write.
 */
import { describe, expect, it } from "vitest";
import { extractQuotation, type ExtractionResult } from "../agent/lib/quote/extract";
import { calculateLandedCost } from "../agent/lib/quote/landed-cost";
import { prepareModelReply, readNumberText } from "../agent/lib/quote/model-schema";
import { challengeQuoteTexts } from "./fixtures/challenge-quote-texts";
import { GEMMA_LIVE_REPLIES } from "./fixtures/gemma-live-replies";
import { scriptedModel } from "./fixtures/scripted-replies";

type Ok = Extract<ExtractionResult, { ok: true }>;

async function replay(supplier: string): Promise<Ok> {
  const t = challengeQuoteTexts.find((x) => x.supplierName === supplier)!;
  const r = await extractQuotation(t.text, { model: scriptedModel(GEMMA_LIVE_REPLIES[supplier]!), supplierName: supplier, channel: t.channel });
  if (!r.ok) throw new Error(`${supplier}: ${r.stage}: ${r.message}`);
  return r;
}
/** The format-fix messages for one key, without the "Model JSON: <key>: " prefix. */
const fixesFor = (r: Ok, path: string) =>
  r.issues.filter((i) => i.code === "MODEL_FORMAT_FIXED" && i.path === path).map((i) => i.message.replace(`Model JSON: ${path}: `, ""));
const raw = (supplier: string) => JSON.parse(GEMMA_LIVE_REPLIES[supplier]!);

describe("all five saved real replies now pass the pipeline", () => {
  it.each(Object.keys(GEMMA_LIVE_REPLIES))("%s", async (supplier) => {
    const r = await replay(supplier);
    expect(r.quotation.supplier.name).toBe(supplier);
    // Every value kept is still tied to the supplier's own words.
    for (const fact of [r.quotation.gst, r.quotation.freight, r.quotation.spec.ply, r.quotation.spec.dimensions, r.quotation.delivery]) {
      if (fact.status !== "unknown") expect(r.quotation.rawText).toContain(fact.source);
    }
  });
});

describe("observed failure: reply wrapped in an array", () => {
  it("every real reply was a one-element array; it is unwrapped and reported", async () => {
    for (const supplier of Object.keys(GEMMA_LIVE_REPLIES)) {
      expect(Array.isArray(raw(supplier)) && raw(supplier).length, supplier).toBe(1);
      expect(fixesFor(await replay(supplier), "(reply)")).toEqual(["reply was a one-element array; used the object inside"]);
    }
  });

  it("an array of two quotations is rejected, not reduced to one", async () => {
    const one = raw("Kaveri Packwell")[0];
    const r = await extractQuotation("Rate ₹14/pc", { model: scriptedModel(JSON.stringify([one, { ...one, price: 13 }])), supplierName: "Kaveri Packwell" });
    expect(r).toMatchObject({ ok: false, stage: "schema_validation" });
    if (!r.ok) expect(r.message).toContain("array of 2 items");
    expect(prepareModelReply([one, one]).rejected).toContain("not choosing one");
  });

  it("an empty array, or an array holding a non-object, is rejected", () => {
    expect(prepareModelReply([]).rejected).toContain("array of 0 items");
    expect(prepareModelReply(["x"]).rejected).toContain("array of 1 items");
    expect(prepareModelReply("text").rejected).toBe("reply is not a JSON object");
  });
});

describe('observed failure: "3 ply" where a number belongs (Kaveri)', () => {
  it("is read as 3 and stays confirmed, because the supplier wrote 3 ply", async () => {
    expect(raw("Kaveri Packwell")[0].ply).toBe("3 ply");
    const r = await replay("Kaveri Packwell");
    expect(r.quotation.spec.ply).toMatchObject({ status: "confirmed", value: 3 });
    expect(fixesFor(r, "ply")).toEqual(['"3 ply" → 3']);
  });

  it("only one number with a unit that fits the key is read; nothing is guessed", () => {
    expect(readNumberText("ply", "3 ply")).toBe(3);
    expect(readNumberText("ply", "3-ply")).toBe(3);
    expect(readNumberText("price", "₹6,500")).toBe(6500);
    expect(readNumberText("price", "Rs. 13.50")).toBe(13.5);
    expect(readNumberText("gst_rate", "18%")).toBe(18);
    expect(readNumberText("days_min", "5 din")).toBe(5);
    for (const [key, text] of [["ply", "3 or 5 ply"], ["ply", "missing"], ["ply", "3 kg"], ["price", "approx 900"], ["days_min", "4-5"], ["gst_rate", "18% or 12%"], ["price", "14/pc"]]) {
      expect(readNumberText(key!, text!), `${key}: ${text}`).toBeNull();
    }
  });

  it('"missing" in a number field (Sharma ply) becomes not stated', async () => {
    expect(raw("Sharma Traders")[0].ply).toBe("missing");
    const r = await replay("Sharma Traders");
    expect(r.quotation.spec.ply.status).toBe("unknown");
    expect(fixesFor(r, "ply")[0]).toContain("not one number with a fitting unit");
  });
});

describe('observed failure: "" in a list field', () => {
  it('"" for inclusions (Kaveri) and other_offers (Arya) → empty lists', async () => {
    expect(raw("Kaveri Packwell")[0].inclusions).toBe("");
    expect(raw("Arya Corrugators")[0].other_offers).toBe("");
    expect(fixesFor(await replay("Kaveri Packwell"), "inclusions")).toEqual(['"" → []']);
    const arya = await replay("Arya Corrugators");
    expect(fixesFor(arya, "other_offers")).toEqual(['"" → []']);
    expect(arya.quotation.otherOffers).toEqual([]);
  });

  it('a non-empty string for a list (Om "all incl.", Pinnacle printing) → a one-item list, word for word', async () => {
    expect(fixesFor(await replay("Om Cartons"), "inclusions")).toEqual(['"all incl." → ["all incl."]']);
    expect(fixesFor(await replay("Pinnacle Pack Solutions"), "inclusions")).toEqual(['"one-colour logo printing" → ["one-colour logo printing"]']);
  });
});

describe("observed failure: earlier key names and per-part size keys", () => {
  it("weight_kg, delivery_kind, validity_days and size_l/w/h are read into today's keys (Kaveri size)", async () => {
    const r = await replay("Kaveri Packwell");
    expect(r.quotation.spec.dimensions).toEqual({ status: "confirmed", value: { lengthIn: 10, widthIn: 8, heightIn: 4 }, source: "10x8x4" });
    expect(fixesFor(r, "size")).toEqual(['read from legacy key "size_l"']);
  });

  it("per-part size statuses that disagree → size not stated", () => {
    const one = { ...raw("Kaveri Packwell")[0], size_w_status: "approx" };
    const p = prepareModelReply(one);
    expect((p.value as Record<string, unknown>).size_status).toBe("missing");
    expect(p.fixes.find((f) => f.key === "size_status")?.message).toContain("per-part values disagree");
  });

  it("a partial size (one side missing) is not a size", () => {
    const p = prepareModelReply({ ...raw("Kaveri Packwell")[0], size_h: null });
    expect((p.value as Record<string, unknown>).size).toBe("");
  });

  it("a legacy key that disagrees with today's key → neither is used", () => {
    const p = prepareModelReply({ ...raw("Arya Corrugators")[0], weight: 0.5 });
    expect((p.value as Record<string, unknown>).weight).toBeNull();
    expect(p.fixes.find((f) => f.key === "weight")?.message).toContain("disagree");
  });

  it("invented keys (price_basis_status, gst_rate_src, …) are dropped and reported, never read", async () => {
    const r = await replay("Om Cartons");
    const dropped = fixesFor(r, "(extra keys)")[0]!;
    for (const k of ["price_basis_status", "gst_rate_src", "days_min_status", "inclusions_note"]) expect(dropped).toContain(k);
    expect(dropped).not.toContain("size_l");
    expect(dropped).not.toContain("weight_kg");
  });
});

describe("observed failure: invalid or inconsistent status/value pairs fall back per field", () => {
  it('price_basis "interpreted" (Sharma) → basis unknown, figure kept; the rest of the quote is kept', async () => {
    expect(raw("Sharma Traders")[0].price_basis).toBe("interpreted");
    const r = await replay("Sharma Traders");
    expect(r.quotation.pricing).toMatchObject({ amountInr: { value: 12 }, basis: { status: "unknown" } });
    expect(r.issues.map((i) => `${i.code}@${i.path}`)).toContain("MODEL_FORMAT_FIXED@price_basis");
    expect(r.quotation.paymentTerms).toMatchObject({ status: "confirmed", value: { cashDiscountPercent: 2 } });
    expect(r.quotation.otherOffers).toEqual([{ wording: "agar 5-ply chahiye toh 19" }]);
    // The model's own question about the basis is kept for Meena.
    expect(r.quotation.ambiguities.map((a) => a.wording)).toContain("rate 12 rupaye hai");
  });

  it('delivery_kind "missing" with 7 days stated (Pinnacle) → delivery unknown, question kept', async () => {
    const r = await replay("Pinnacle Pack Solutions");
    expect(r.quotation.delivery.status).toBe("unknown");
    expect(r.issues.map((i) => `${i.code}@${i.path}`)).toContain("MODEL_VALUE_MISSING@delivery");
    expect(r.quotation.ambiguities.find((a) => a.wording === "Delivery: 7 days")?.question).toContain("dispatch");
  });

  it('an unclear item of kind "missing" (Pinnacle gst_rate) keeps its words as vague', async () => {
    const r = await replay("Pinnacle Pack Solutions");
    expect(r.quotation.ambiguities).toContainEqual(expect.objectContaining({ field: "gst_rate", kind: "vague", wording: "+ GST" }));
    expect(fixesFor(r, "unclear")[0]).toContain('kind "missing"');
  });
});

describe("source text and uncertainty are preserved", () => {
  it("approximate weight stays estimated/approximate with its source (Arya)", async () => {
    const r = await replay("Arya Corrugators");
    expect(r.quotation.pricing).toMatchObject({
      amountInr: { status: "confirmed", value: 42, source: "₹42 per kg" },
      basis: { status: "confirmed", value: "per_kg", source: "₹42 per kg" },
      weightPerBoxKg: { status: "estimated", basis: "approximate", value: 0.32 },
    });
  });

  it("free delivery 'within city limits' stays an interpretation, with the condition asked about (Arya)", async () => {
    const r = await replay("Arya Corrugators");
    expect(r.quotation.freight).toMatchObject({ status: "estimated", basis: "interpretation", value: { mode: "included" } });
    expect(r.quotation.ambiguities.map((a) => a.wording)).toContain("within city limits");
  });

  it('"4-5 din" keeps the range and the supplier\'s words (Kaveri)', async () => {
    const r = await replay("Kaveri Packwell");
    expect(r.quotation.delivery).toMatchObject({ value: { kind: "delivery", minDays: 4, maxDays: 5 }, source: "Delivery 4-5 din" });
  });
});

describe('"all incl." is never confirmed GST or freight inclusion (Om)', () => {
  it("as the model sent it (interpreted) → estimated/interpretation, with a question", async () => {
    const r = await replay("Om Cartons");
    expect(r.quotation.gst).toMatchObject({ status: "estimated", basis: "interpretation", value: { mode: "inclusive" }, source: "all incl." });
    expect(r.quotation.freight).toMatchObject({ status: "estimated", basis: "interpretation", value: { mode: "included" }, source: "all incl." });
    // The model cited only "₹6,500"; the 500 it covers is written beside it, in the same sentence.
    expect(r.quotation.pricing).toMatchObject({
      amountInr: { status: "confirmed", value: 6500, source: "₹6,500" },
      basis: { status: "confirmed", value: "lump_sum" },
      forQuantity: { status: "confirmed", value: 500, source: "500 box — ₹6,500 all incl." },
    });
  });

  it('even if the model claims "stated", validation downgrades it', async () => {
    const reply = { ...raw("Om Cartons")[0], gst_status: "stated", freight_status: "stated" };
    const t = challengeQuoteTexts.find((x) => x.supplierName === "Om Cartons")!;
    const r = await extractQuotation(t.text, { model: scriptedModel(JSON.stringify([reply])), supplierName: "Om Cartons", channel: t.channel });
    if (!r.ok) throw new Error(r.message);
    expect(r.quotation.gst).toMatchObject({ status: "estimated", basis: "interpretation" });
    expect(r.quotation.freight).toMatchObject({ status: "estimated", basis: "interpretation" });
    expect(r.issues.map((i) => `${i.code}@${i.path}`)).toEqual(expect.arrayContaining(["UNSUPPORTED_READING@gst", "UNSUPPORTED_READING@freight"]));
  });
});

// Semantic audit (2026-12-13): what each real reply means for Meena, including the landed cost.
const MEENA = { quantity: 500, neededWithinDays: 21 };
/** Replays a real reply with some keys changed, to test what a model might send next time. */
async function replayWith(supplier: string, change: Record<string, unknown>): Promise<Ok> {
  const t = challengeQuoteTexts.find((x) => x.supplierName === supplier)!;
  const reply = [{ ...raw(supplier)[0], ...change }];
  const r = await extractQuotation(t.text, { model: scriptedModel(JSON.stringify(reply)), supplierName: supplier, channel: t.channel });
  if (!r.ok) throw new Error(`${supplier}: ${r.stage}: ${r.message}`);
  return r;
}

describe("semantic audit: Sharma (₹12, unit not stated)", () => {
  it("keeps the quoted ₹12 as the figure, with the supplier's words; the basis is unknown", async () => {
    const r = await replay("Sharma Traders");
    expect(r.quotation.pricing).toEqual({
      // The model marked the figure "interpreted" (unsure of the unit); the figure itself is kept.
      amountInr: { status: "estimated", value: 12, source: "rate 12 rupaye hai", basis: "interpretation", note: "Unit not specified" },
      basis: { status: "unknown", note: "Not stated whether the price is per piece, per kg or for the whole order" },
      weightPerBoxKg: { status: "unknown" },
      forQuantity: { status: "unknown" },
    });
  });

  it("no landed cost is calculated: goods unknown, basis flagged as a blocker with a question, no per-box figure", async () => {
    const c = calculateLandedCost((await replay("Sharma Traders")).quotation, MEENA);
    expect(c.unitPrice).toMatchObject({ amountInr: null, status: "unknown" });
    expect(c.lines.find((l) => l.item === "goods")).toMatchObject({ amountInr: null, status: "unknown" });
    expect(c.totals).toMatchObject({ confirmedInr: 0, estimatedInr: 0, knownInr: 0, isComplete: false, status: "unknown" });
    expect(c.costPerNeededBoxInr).toBeNull();
    expect(c.flags.find((f) => f.code === "PRICE_BASIS_UNKNOWN")).toMatchObject({
      severity: "blocker",
      askSupplier: "You quoted ₹12. Is that per piece, per kg, or for the whole order?",
    });
    // The 2% cash discount cannot be turned into rupees without a price.
    expect(c.conditionalSavings).toEqual([expect.objectContaining({ amountInr: null, status: "unknown" })]);
  });

  it("keeps the ₹19 five-ply alternative as a separate offer, outside the price", async () => {
    const r = await replay("Sharma Traders");
    expect(r.quotation.otherOffers).toEqual([{ wording: "agar 5-ply chahiye toh 19" }]);
    expect(JSON.stringify(r.quotation.pricing)).not.toContain("19");
  });

  it("the basis question is asked even when the model asked nothing", async () => {
    const r = await replayWith("Sharma Traders", { unclear: [] });
    const c = calculateLandedCost(r.quotation, MEENA);
    expect(c.unresolved).toContain("You quoted ₹12. Is that per piece, per kg, or for the whole order?");
  });

  it("a figure that is not in the supplier's words is not kept", async () => {
    const r = await replayWith("Sharma Traders", { price: 11 });
    expect(r.quotation.pricing.amountInr.status).toBe("unknown");
    expect(r.issues.map((i) => `${i.code}@${i.path}`)).toContain("NUMBER_NOT_IN_SOURCE@pricing.amountInr");
    expect(r.quotation.pricing.amountInr).toEqual({ status: "unknown", note: "Numbers not in the supplier's words: 11" });
  });
});

describe('semantic audit: Pinnacle ("+ GST", no rate)', () => {
  it('"+ GST" confirms GST extra; the rate stays unknown, never 18%', async () => {
    const r = await replay("Pinnacle Pack Solutions");
    expect(r.quotation.gst).toEqual({ status: "confirmed", value: { mode: "exclusive" }, source: "+ GST" });
    expect(r.issues.map((i) => `${i.code}@${i.path}`)).toContain("READING_STATED_IN_TEXT@gst");
    expect(r.quotation.ambiguities.find((a) => a.field === "gst_rate")?.question).toContain("GST percentage");
  });

  it("landed cost leaves GST unknown (no invented rate), so the total is only a floor", async () => {
    const c = calculateLandedCost((await replay("Pinnacle Pack Solutions")).quotation, MEENA);
    expect(c.lines.find((l) => l.item === "gst")).toMatchObject({ amountInr: null, status: "unknown", explanation: "GST extra, rate not stated" });
    expect(c.totals).toMatchObject({ confirmedInr: 7500, knownInr: 7500, isComplete: false, status: "unknown" });
    expect(c.totals.unknownItems).toContain("gst");
    expect(c.flags.map((f) => f.code)).toContain("GST_RATE_UNKNOWN");
  });

  it("an 18% rate the model adds is removed (not in the words); only GST extra is confirmed", async () => {
    const r = await replayWith("Pinnacle Pack Solutions", { gst_rate: 18 });
    expect(r.quotation.gst).toEqual({ status: "confirmed", value: { mode: "exclusive" }, source: "+ GST" });
    expect(r.issues.find((i) => i.code === "NUMBER_NOT_IN_SOURCE" && i.path === "gst")).toMatchObject({ discarded: 18 });
    const c = calculateLandedCost(r.quotation, MEENA);
    expect(c.lines.find((l) => l.item === "gst")).toMatchObject({ amountInr: null, status: "unknown" });
  });
});

describe("semantic audit: Arya (free delivery within city limits)", () => {
  it("freight stays an interpretation whose note names the condition, and is never confirmed", async () => {
    const r = await replay("Arya Corrugators");
    expect(r.quotation.freight).toMatchObject({ status: "estimated", basis: "interpretation", value: { mode: "included" }, source: "Free delivery within city limits" });
    expect((r.quotation.freight as { note: string }).note).toContain('conditional: "freight: free delivery within city limits"');
    expect(r.issues.map((i) => `${i.code}@${i.path}`)).toContain("CONDITIONAL_TERMS@freight");
  });

  it("even a model claiming it as stated does not make it unconditional", async () => {
    const r = await replayWith("Arya Corrugators", { freight_status: "stated" });
    expect(r.quotation.freight).toMatchObject({ status: "estimated", basis: "interpretation" });
    expect((r.quotation.freight as { note: string }).note).toContain("within city limits");
  });

  it("the geographic question is kept, and recorded as a condition", async () => {
    const r = await replay("Arya Corrugators");
    expect(r.quotation.ambiguities).toContainEqual({
      field: "freight",
      kind: "conditional",
      wording: "within city limits",
      question: "Could you please specify the city limits for the free delivery?",
    });
  });

  it("landed cost: ₹0 freight is an estimate carrying the condition, not a confirmed figure", async () => {
    const c = calculateLandedCost((await replay("Arya Corrugators")).quotation, MEENA);
    const freight = c.lines.find((l) => l.item === "freight")!;
    expect(freight).toMatchObject({ amountInr: 0, status: "estimated" });
    expect(freight.explanation).toContain("within city limits");
    expect(c.totals.confirmedInr).toBe(0);
    expect(c.totals.status).toBe("estimated");
    expect(c.totals.estimatedItems).toContain("freight");
  });
});

describe('semantic audit: Om ("all incl.")', () => {
  it("GST and freight inclusion stay interpretations, and Meena is asked what is included", async () => {
    const r = await replay("Om Cartons");
    for (const f of [r.quotation.gst, r.quotation.freight]) expect(f).toMatchObject({ status: "estimated", basis: "interpretation", source: "all incl." });
    expect(r.quotation.ambiguities.find((a) => a.wording.includes("all incl."))?.question).toContain("include GST and delivery");
  });

  it("landed cost: GST and freight ₹0 are estimates, so the total is not confirmed", async () => {
    const c = calculateLandedCost((await replay("Om Cartons")).quotation, MEENA);
    for (const item of ["gst", "freight"] as const) expect(c.lines.find((l) => l.item === item)).toMatchObject({ amountInr: 0, status: "estimated" });
    expect(c.totals).toMatchObject({ confirmedInr: 6500, status: "estimated" });
    expect(c.totals.estimatedItems).toEqual(expect.arrayContaining(["gst", "freight"]));
    expect(c.flags.filter((f) => f.code === "ESTIMATED_COST")).toHaveLength(2);
  });
});

describe('semantic audit: Kaveri ("Delivery 4-5 din")', () => {
  it("keeps the 4–5 day range and the words it was read from", async () => {
    const r = await replay("Kaveri Packwell");
    expect(r.quotation.delivery).toEqual({
      status: "estimated",
      basis: "interpretation",
      value: { kind: "delivery", minDays: 4, maxDays: 5 },
      source: "Delivery 4-5 din",
      note: "interpreted 'Delivery' as arrival at destination",
    });
  });

  it("delivery vs dispatch is never confirmed by the reading rule (only GST and freight are)", async () => {
    const r = await replay("Kaveri Packwell");
    // Only the format note about the earlier key name; no validation rule changed the delivery.
    expect(r.issues.filter((i) => i.path === "delivery").map((i) => i.code)).toEqual(["MODEL_FORMAT_FIXED"]);
  });

  it('a model reading "Delivery 4-5 din" as dispatch is corrected to the supplier\'s word', async () => {
    const r = await replayWith("Kaveri Packwell", { delivery_kind: "dispatch" });
    expect(r.quotation.delivery).toMatchObject({ value: { kind: "delivery", minDays: 4, maxDays: 5 }, source: "Delivery 4-5 din" });
    expect(r.issues.map((i) => `${i.code}@${i.path}`)).toContain("CONTRADICTS_TEXT@delivery");
  });
});

