/**
 * SCRIPTED model replies: what a faithful extraction model should return for each challenge quote,
 * in the flat model-facing shape (`model-schema.ts`).
 * Written by hand from the fixtures. They are not real model output, and passing tests with them
 * says nothing about how well a real model extracts. Use them to test the code around the model.
 */
import { MockLanguageModelV4 } from "ai/test";
import type { ModelQuote, ModelStatus } from "../../agent/lib/quote/model-schema";
import type { Quotation, QuotationFields } from "../../agent/lib/quote/schema";
import { challengeQuotes } from "./challenge-quotes";

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};

/** A model that replies with exactly this text. */
export function scriptedModel(reply: string) {
  return new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [{ type: "text", text: reply }],
      finishReason: { unified: "stop", raw: undefined },
      usage,
      warnings: [],
    }),
  });
}

/** Ambiguities a careful reader would list, beyond the hedges validation finds by itself. */
const modelAmbiguities: Record<string, QuotationFields["ambiguities"]> = {
  "Arya Corrugators": [
    {
      field: "freight",
      kind: "conditional",
      wording: "Free delivery within city limits",
      question: "Is my address within your city limits?",
    },
  ],
  "Sharma Traders": [
    {
      field: "spec",
      kind: "conditional",
      wording: "rate 12 rupaye hai, lekin agar 5-ply chahiye toh 19",
      question: "Is the ₹12 rate for 3-ply boxes of 10x8x4 inches?",
    },
    { field: "price", kind: "vague", wording: "rate 12 rupaye hai", question: "Is ₹12 the price per box?" },
  ],
  "Pinnacle Pack Solutions": [
    {
      field: "paymentTerms",
      kind: "conditional",
      wording: "30-day credit for registered businesses",
      question: "Does the 30-day credit apply to my shop?",
    },
  ],
};

const fixtureFor = (name: string) => {
  const q = challengeQuotes.find((f) => f.supplier.name === name);
  if (!q) throw new Error(`no fixture for ${name}`);
  return q;
};

/** The faithful reply as an object, optionally edited to script a model mistake. */
export function faithfulFields(name: string, patch: (q: QuotationFields) => void = () => {}): QuotationFields {
  const { rawText: _ignored, ...fields } = structuredClone(fixtureFor(name)) as Quotation;
  // Meena's own unanswered question is conversation context, not part of the quote text.
  const q: QuotationFields = { ...fields, openQuestions: [], ambiguities: modelAmbiguities[name] ?? [], conflicts: [] };
  patch(q);
  return q;
}

/** The faithful reply as the model would send it: the flat model-facing JSON. */
export const faithfulReply = (name: string, patch?: (q: QuotationFields) => void) =>
  JSON.stringify(toModelQuote(faithfulFields(name, patch)));

type Fact = { status: string; value?: unknown; source?: string; basis?: string; note?: string };

/** Domain fields → the flat shape the model fills (the inverse of `mapModelOutput`). */
export function toModelQuote(q: QuotationFields): ModelQuote {
  const f = <V>(fact: Fact, pick: (v: never) => V) => ({
    v: fact.status === "unknown" ? null : pick(fact.value as never),
    status: (fact.status === "confirmed" ? "stated" : fact.status === "unknown" ? "missing" : fact.basis === "approximate" ? "approx" : "interpreted") as ModelStatus,
    src: fact.status === "unknown" ? "" : (fact.source ?? ""),
    note: fact.status === "confirmed" ? "" : (fact.note ?? ""),
  });
  const id = (v: number) => v;
  const p = q.pricing;
  const price = f(p.amountInr, id);
  const weight = f(p.weightPerBoxKg, id);
  const known = <V>(x: { status: string; value?: unknown }, fallback: V) => (x.status === "unknown" ? fallback : (x.value as V));
  const ply = f(q.spec.ply, id);
  const size = f(q.spec.dimensions, (d: { lengthIn: number; widthIn: number; heightIn: number }) => d);
  const qty = f(q.quotedQuantity, id);
  const moq = f(q.moq, id);
  const gst = f(q.gst, (g: { mode: string; ratePercent?: number }) => g);
  const freight = f(q.freight, (g: { mode: string; amountInr?: number }) => g);
  const delivery = f(q.delivery, (d: { kind: "delivery" | "dispatch"; minDays: number; maxDays: number }) => d);
  const pay = f(q.paymentTerms, (t: { description: string; advancePercent?: number; creditDays?: number; cashDiscountPercent?: number }) => t);
  const validity = f(q.validityDays, id);
  return {
    supplier: q.supplier.name,
    price_basis: known(p.basis, "missing" as const),
    price: price.v,
    price_qty: known(p.forQuantity, null),
    price_condition: p.condition ?? "",
    price_status: price.status,
    price_src: price.src,
    price_note: price.note,
    weight: weight.v,
    weight_status: weight.status,
    weight_src: weight.src,
    weight_note: weight.note,
    ply: ply.v,
    ply_status: ply.status,
    ply_src: ply.src,
    ply_note: ply.note,
    size: size.v ? `${size.v.lengthIn}x${size.v.widthIn}x${size.v.heightIn}` : "",
    size_status: size.status,
    size_src: size.src,
    size_note: size.note,
    qty: qty.v,
    qty_status: qty.status,
    qty_src: qty.src,
    qty_note: qty.note,
    moq: moq.v,
    moq_status: moq.status,
    moq_src: moq.src,
    moq_note: moq.note,
    gst: gst.v ? (gst.v.mode === "inclusive" ? "included" : "extra") : "missing",
    gst_rate: gst.v?.ratePercent ?? null,
    gst_status: gst.status,
    gst_src: gst.src,
    gst_note: gst.note,
    freight: freight.v ? (freight.v.mode as "included" | "extra") : "missing",
    freight_amount: freight.v?.amountInr ?? null,
    freight_status: freight.status,
    freight_src: freight.src,
    freight_note: freight.note,
    delivery: delivery.v?.kind ?? "missing",
    days_min: delivery.v?.minDays ?? null,
    days_max: delivery.v?.maxDays ?? null,
    delivery_status: delivery.status,
    delivery_src: delivery.src,
    delivery_note: delivery.note,
    payment: pay.v?.description ?? "",
    advance_pct: pay.v?.advancePercent ?? null,
    credit_days: pay.v?.creditDays ?? null,
    cash_discount_pct: pay.v?.cashDiscountPercent ?? null,
    payment_status: pay.status,
    payment_src: pay.src,
    payment_note: pay.note,
    validity: validity.v,
    validity_status: validity.status,
    validity_src: validity.src,
    validity_note: validity.note,
    inclusions: q.inclusions,
    other_offers: q.otherOffers.map((o) => ({
      words: o.wording,
      condition: o.condition ?? "",
      price: o.price ? known(o.price.amountInr, null) : null,
      price_basis: o.price ? known(o.price.basis, "missing" as const) : "missing",
      price_qty: o.price ? known(o.price.forQuantity, null) : null,
    })),
    unclear: q.ambiguities.map((a) => ({ field: a.field, kind: a.kind, words: a.wording, question: a.question })),
    conflicts: q.conflicts.map((c) => ({ field: c.field, statements: c.statements, question: c.question })),
    replacement_words: "",
    withdrawn: [],
  };
}
