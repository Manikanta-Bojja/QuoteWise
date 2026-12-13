/**
 * Synthetic regression tests for the price model: invented suppliers, languages, formats and
 * pricing conventions that are NOT among the six challenge quotes, so the behaviour is shown to
 * be general. Each case runs a scripted flat model reply through the full local pipeline
 * (format fixes → mapping → validation), then the calculator and the clarification questions.
 * No API calls.
 *
 * What is pinned:
 * - the amount and the basis are independent facts, each with the supplier's words;
 * - an unknown basis is never treated as per piece, and blocks costing with a question;
 * - approximate and conditional prices are never costed as confirmed;
 * - a lump sum is costed only for the quantity it states;
 * - alternative offers keep their own condition and price, and are never costed.
 */
import { describe, expect, it } from "vitest";
import { clarificationQuestions } from "../agent/lib/quote/clarify";
import { type ExtractionResult, extractQuotation } from "../agent/lib/quote/extract";
import { calculateLandedCost } from "../agent/lib/quote/landed-cost";
import { type ModelQuote, modelQuoteSchema } from "../agent/lib/quote/model-schema";
import type { Quotation } from "../agent/lib/quote/schema";
import { scriptedModel } from "./fixtures/scripted-replies";

type Offer = ModelQuote["other_offers"][number];

/** A flat reply with nothing stated; tests fill in what the (scripted) model read. */
function reply(patch: Partial<ModelQuote>): ModelQuote {
  const m: Record<string, unknown> = { supplier: "", inclusions: [], other_offers: [], unclear: [], conflicts: [], payment: "", size: "", price_condition: "" };
  for (const f of ["price", "weight", "ply", "size", "qty", "moq", "gst", "freight", "delivery", "payment", "validity"]) {
    Object.assign(m, { [`${f}_status`]: "missing", [`${f}_src`]: "", [`${f}_note`]: "" });
  }
  Object.assign(m, { price_basis: "missing", gst: "missing", freight: "missing", delivery: "missing" });
  for (const k of ["price", "price_qty", "weight", "ply", "qty", "moq", "gst_rate", "freight_amount", "days_min", "days_max", "advance_pct", "credit_days", "cash_discount_pct", "validity"]) m[k] = null;
  return modelQuoteSchema.parse({ ...m, ...patch });
}
const offer = (o: Partial<Offer> & { words: string }): Offer => ({ condition: "", price: null, price_basis: "missing", price_qty: null, ...o });

/** Price fields of a reply: figure, basis and source in one go. */
const priced = (price: number, basis: ModelQuote["price_basis"], src: string, more: Partial<ModelQuote> = {}): Partial<ModelQuote> => ({
  price, price_basis: basis, price_status: "stated", price_src: src,
  // GST and freight settled, so each test isolates the price.
  gst: "included", gst_status: "stated", gst_src: "incl GST", freight: "included", freight_status: "stated", freight_src: "free delivery",
  ...more,
});

async function run(supplier: string, text: string, patch: Partial<ModelQuote>, quantity = 300) {
  const r: ExtractionResult = await extractQuotation(text, { model: scriptedModel(JSON.stringify(reply(patch))), supplierName: supplier });
  if (!r.ok) throw new Error(`${supplier}: ${r.stage}: ${r.message}`);
  const cost = calculateLandedCost(r.quotation as Quotation, { quantity });
  return { q: r.quotation, issues: r.issues.map((i) => `${i.code}@${i.path}`), cost, questions: clarificationQuestions(r.quotation, cost) };
}
const goods = (c: Awaited<ReturnType<typeof run>>["cost"]) => c.lines.find((l) => l.item === "goods")!;
const flag = (c: Awaited<ReturnType<typeof run>>["cost"], code: string) => c.flags.find((f) => f.code === code);

describe("explicit amount + known basis", () => {
  it("English email, per piece ('each') → costed, confirmed", async () => {
    const text = "Dear Sir,\nOur price is Rs 9.75 each, incl GST, with free delivery.\nRegards, Deccan Cartons";
    const { q, cost } = await run("Deccan Cartons", text, priced(9.75, "per_piece", "Rs 9.75 each"));
    expect(q.pricing.basis).toEqual({ status: "confirmed", value: "per_piece", source: "Rs 9.75 each" });
    expect(goods(cost)).toMatchObject({ amountInr: 2925, status: "confirmed" });
  });

  it("Hinglish WhatsApp, per kg with a stated box weight → costed per box", async () => {
    const text = "Bhai ₹58 per kg, ek box 0.25 kg ka hai. incl GST, free delivery.";
    const { q, cost } = await run(
      "Ganga Pack House",
      text,
      priced(58, "per_kg", "₹58 per kg", { weight: 0.25, weight_status: "stated", weight_src: "ek box 0.25 kg" }),
    );
    expect(q.pricing).toMatchObject({ basis: { value: "per_kg" }, weightPerBoxKg: { status: "confirmed", value: 0.25 } });
    expect(cost.unitPrice).toMatchObject({ amountInr: 14.5, status: "confirmed" });
    expect(goods(cost)).toMatchObject({ amountInr: 4350, status: "confirmed" });
  });

  it("a basis the words contradict is corrected; the figure is unchanged", async () => {
    const text = "Rate ₹60 per kg. incl GST, free delivery.";
    const { q, issues } = await run("Coastal Corrugation", text, priced(60, "per_piece", "Rate ₹60 per kg"));
    expect(q.pricing).toMatchObject({ amountInr: { value: 60 }, basis: { status: "confirmed", value: "per_kg" } });
    expect(issues).toContain("CONTRADICTS_TEXT@pricing.basis");
  });
});

describe("explicit amount + unknown basis: never per piece, never costed, always asked", () => {
  const cases: [string, string, number, string][] = [
    ["Patel Packaging", "Rate 22. incl GST, free delivery.", 22, "Rate 22"],
    ["Lakshmi Box Works", "Bhav 18 rupaye. incl GST, free delivery.", 18, "Bhav 18 rupaye"],
    ["Himalaya Board", "Price: ₹2,400\nincl GST, free delivery.", 2400, "Price: ₹2,400"],
    // A unit word the lexicon does not know ("prati dabba" = per box) is not guessed either.
    ["Narmada Cartons", "₹11 prati dabba. incl GST, free delivery.", 11, "₹11 prati dabba"],
  ];
  for (const [supplier, text, amount, src] of cases) {
    it(`${supplier}: "${src}"`, async () => {
      for (const basis of ["missing", "per_piece"] as const) {
        const { q, cost, questions } = await run(supplier, text, priced(amount, basis, src));
        expect(q.pricing.amountInr, basis).toEqual({ status: "confirmed", value: amount, source: src });
        expect(q.pricing.basis.status, basis).toBe("unknown");
        expect(cost.unitPrice.amountInr).toBeNull();
        expect(goods(cost)).toMatchObject({ amountInr: null, status: "unknown" });
        expect(cost.totals).toMatchObject({ knownInr: 0, isComplete: false });
        expect(cost.costPerNeededBoxInr).toBeNull();
        const ask = flag(cost, "PRICE_BASIS_UNKNOWN");
        expect(ask?.severity).toBe("blocker");
        expect(questions.map((x) => x.question)).toContain(ask!.askSupplier);
        expect(ask!.askSupplier).toContain(`₹${amount.toLocaleString("en-IN")}`);
      }
    });
  }

  it("units for both piece and kg in the same clause → unknown, not a guess", async () => {
    const text = "₹14 per pc or per kg as you like. incl GST, free delivery.";
    const { q, issues } = await run("Vindhya Paper", text, priced(14, "per_piece", "₹14 per pc or per kg as you like"));
    expect(q.pricing.basis.status).toBe("unknown");
    expect(issues).toContain("BASIS_NOT_STATED@pricing.basis");
  });
});

describe("approximate amount", () => {
  it("approximate + known basis → costed, but only as an estimate", async () => {
    const text = "Approx ₹11 per piece. incl GST, free delivery.";
    const { q, cost } = await run("Konkan Kraft", text, { ...priced(11, "per_piece", "Approx ₹11 per piece"), price_status: "approx", price_note: "approx" });
    expect(q.pricing.amountInr).toMatchObject({ status: "estimated", basis: "approximate", value: 11 });
    expect(q.pricing.basis).toMatchObject({ status: "confirmed", value: "per_piece" });
    expect(goods(cost)).toMatchObject({ amountInr: 3300, status: "estimated" });
    expect(cost.totals.status).toBe("estimated");
  });

  it("approximate, model claims 'stated' → validation makes it an estimate", async () => {
    const text = "Lagbhag 16 rupaye per piece. incl GST, free delivery.";
    const { q } = await run("Malwa Boxes", text, priced(16, "per_piece", "Lagbhag 16 rupaye per piece"));
    expect(q.pricing.amountInr).toMatchObject({ status: "estimated", basis: "approximate", value: 16 });
  });

  it("approximate + unknown basis → not costed", async () => {
    const text = "Around 16 rupaye. incl GST, free delivery.";
    const { q, cost } = await run("Malwa Boxes", text, { ...priced(16, "missing", "Around 16 rupaye"), price_status: "approx", price_note: "around" });
    expect(q.pricing.amountInr).toMatchObject({ status: "estimated", value: 16 });
    expect(q.pricing.basis.status).toBe("unknown");
    expect(goods(cost).amountInr).toBeNull();
    expect(flag(cost, "PRICE_BASIS_UNKNOWN")).toBeDefined();
  });
});

describe("conditional price offers", () => {
  it("a main price declared with its condition → costed only as an estimate, the condition asked", async () => {
    const text = "₹10 per box for orders above 250 boxes. incl GST, free delivery.";
    const { q, cost, questions } = await run(
      "Tapti Pack",
      text,
      priced(10, "per_piece", "₹10 per box for orders above 250 boxes", { price_condition: "for orders above 250 boxes" }),
    );
    expect(q.pricing.condition).toBe("for orders above 250 boxes");
    expect(goods(cost)).toMatchObject({ amountInr: 3000, status: "estimated" });
    expect(goods(cost).explanation).toContain("only if");
    expect(questions.map((x) => x.question)).toContain(flag(cost, "CONDITIONAL_PRICE")!.askSupplier);
  });

  it("a conditional figure used as the main price without its condition → unknown", async () => {
    const text = "Rate ₹12 per piece. If you take 1000 pcs then ₹10 per piece. incl GST, free delivery.";
    const { q, issues } = await run("Tapti Pack", text, priced(10, "per_piece", "If you take 1000 pcs then ₹10 per piece"));
    expect(q.pricing.amountInr.status).toBe("unknown");
    expect(issues).toContain("FROM_CONDITIONAL_OFFER@pricing.amountInr");
  });

  it("a condition that is not in the quote is removed", async () => {
    const text = "₹10 per box. incl GST, free delivery.";
    const { q, issues } = await run("Tapti Pack", text, priced(10, "per_piece", "₹10 per box", { price_condition: "for registered dealers only" }));
    expect(q.pricing.condition).toBeUndefined();
    expect(issues).toContain("CONDITION_NOT_IN_TEXT@pricing.condition");
  });
});

describe("lump-sum prices tied to a stated quantity", () => {
  it("'300 boxes ... total ₹3,600' for 300 needed → costed as the lump sum", async () => {
    const text = "300 boxes - total ₹3,600. incl GST, free delivery.";
    const { q, cost } = await run("Sabarmati Sacks", text, priced(3600, "lump_sum", "total ₹3,600", { price_qty: 300 }));
    expect(q.pricing).toMatchObject({
      amountInr: { status: "confirmed", value: 3600 },
      basis: { status: "confirmed", value: "lump_sum" },
      forQuantity: { status: "confirmed", value: 300 },
    });
    expect(goods(cost)).toMatchObject({ amountInr: 3600, status: "confirmed" });
    expect(cost.unitPrice.amountInr).toBe(12);
  });

  it("the same lump sum when 500 are needed → not scaled, blocker", async () => {
    const text = "300 boxes - total ₹3,600. incl GST, free delivery.";
    const { cost } = await run("Sabarmati Sacks", text, priced(3600, "lump_sum", "total ₹3,600", { price_qty: 300 }), 500);
    expect(goods(cost).amountInr).toBeNull();
    expect(flag(cost, "LUMP_SUM_QUANTITY_MISMATCH")?.askSupplier).toBe("What is the total for 500 pcs?");
  });

  it("a total with no quantity → not costed, asks how many it covers", async () => {
    const text = "Total ₹3,600 all inclusive. incl GST, free delivery.";
    const { q, cost } = await run("Sabarmati Sacks", text, priced(3600, "lump_sum", "Total ₹3,600 all inclusive"));
    expect(q.pricing).toMatchObject({ basis: { status: "confirmed", value: "lump_sum" }, forQuantity: { status: "unknown" } });
    expect(flag(cost, "LUMP_SUM_QUANTITY_UNKNOWN")?.askSupplier).toBe("How many pcs does the ₹3,600 total cover?");
  });

  it("a quantity the model invents (not in the quote) → not used", async () => {
    const text = "Total ₹3,600. incl GST, free delivery.";
    const { q, cost } = await run("Sabarmati Sacks", text, priced(3600, "lump_sum", "Total ₹3,600", { price_qty: 300 }));
    expect(q.pricing.forQuantity.status).toBe("unknown");
    expect(goods(cost).amountInr).toBeNull();
  });
});

describe("alternative offers with separate conditions", () => {
  const text = "Rate ₹9 per pc, incl GST, free delivery. For 5 ply ₹14 per pc. Above 2000 pcs ₹8.50 per pc. Printing wala box 12.";
  const offers = [
    offer({ words: "For 5 ply ₹14 per pc", condition: "For 5 ply", price: 14, price_basis: "per_piece" }),
    offer({ words: "Above 2000 pcs ₹8.50 per pc", condition: "Above 2000 pcs", price: 8.5, price_basis: "per_piece" }),
    offer({ words: "Printing wala box 12", condition: "Printing wala box", price: 12, price_basis: "per_piece" }),
  ];

  it("each offer keeps its words, condition and own price; only the main price is costed", async () => {
    const { q, cost } = await run("Krishna Corrugators", text, { ...priced(9, "per_piece", "Rate ₹9 per pc"), other_offers: offers });
    expect(goods(cost)).toMatchObject({ amountInr: 2700, status: "confirmed" });
    expect(q.otherOffers.map((o) => [o.wording, o.condition, o.price?.amountInr.status === "unknown" ? null : o.price?.amountInr.value])).toEqual([
      ["For 5 ply ₹14 per pc", "For 5 ply", 14],
      ["Above 2000 pcs ₹8.50 per pc", "Above 2000 pcs", 8.5],
      ["Printing wala box 12", "Printing wala box", 12],
    ]);
    // An offer's own condition does not hedge its figure; its basis is checked like the main one.
    expect(q.otherOffers[0]!.price).toMatchObject({ amountInr: { status: "confirmed" }, basis: { status: "confirmed", value: "per_piece" } });
    expect(q.otherOffers[2]!.price!.basis.status).toBe("unknown"); // "box 12" does not say per box
    expect(JSON.stringify(cost.lines)).not.toMatch(/14|8\.5|2,?400/);
  });

  it("an offer whose figure has no stated basis gets its own question, which does not change the cost", async () => {
    const { questions } = await run("Krishna Corrugators", text, { ...priced(9, "per_piece", "Rate ₹9 per pc"), other_offers: offers });
    const q = questions.find((x) => x.wording?.[0] === "Printing wala box 12");
    expect(q).toMatchObject({ question: 'You wrote "Printing wala box 12". Is ₹12 per piece, per kg, or for the whole order?', affectsCost: false });
  });

  it("an offer not in the quote is dropped; a condition not in the quote is removed", async () => {
    const { q, issues } = await run("Krishna Corrugators", text, {
      ...priced(9, "per_piece", "Rate ₹9 per pc"),
      other_offers: [
        offer({ words: "Free printing on 1000+", condition: "on 1000+" }),
        offer({ words: "For 5 ply ₹14 per pc", condition: "for repeat customers", price: 14, price_basis: "per_piece" }),
      ],
    });
    expect(q.otherOffers).toHaveLength(1);
    expect(q.otherOffers[0]!.condition).toBeUndefined();
    expect(issues).toEqual(expect.arrayContaining(["OFFER_NOT_IN_TEXT@otherOffers.0", "CONDITION_NOT_IN_TEXT@otherOffers.1.condition"]));
  });

  it("an offer figure not in its own words → unknown", async () => {
    const { q } = await run("Krishna Corrugators", text, {
      ...priced(9, "per_piece", "Rate ₹9 per pc"),
      other_offers: [offer({ words: "For 5 ply ₹14 per pc", condition: "For 5 ply", price: 15, price_basis: "per_piece" })],
    });
    expect(q.otherOffers[0]!.price!.amountInr.status).toBe("unknown");
  });

  it("offers given as plain text (earlier reply format) keep their words and nothing more", async () => {
    const legacy = { ...reply(priced(9, "per_piece", "Rate ₹9 per pc")), other_offers: ["For 5 ply ₹14 per pc"] };
    const r = await extractQuotation(text, { model: scriptedModel(JSON.stringify(legacy)), supplierName: "Krishna Corrugators" });
    if (!r.ok) throw new Error(r.message);
    expect(r.quotation.otherOffers).toEqual([{ wording: "For 5 ply ₹14 per pc" }]);
  });
});
