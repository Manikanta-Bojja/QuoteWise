/**
 * Clarification questions for one supplier, from three places:
 * 1. conflicts in the quote (always asked),
 * 2. ambiguous wording (quoted back to the supplier),
 * 3. calculator flags for missing or uncertain terms (a price whose basis is unknown included),
 * 4. alternative offers whose figure has no stated basis (asked, but never costed).
 * A generic flag question is dropped when a conflict or ambiguity already asks about that field
 * in the supplier's own words. Deterministic: no LLM.
 */
import { type Flag, type FlagCode, type LandedCostResult, type QuoteField } from "./landed-cost";
import type { Quotation } from "./schema";

export type QuestionReason = "conflict" | "approximate" | "vague" | "conditional" | "missing" | "check";

export interface ClarificationQuestion {
  fields: QuoteField[];
  reason: QuestionReason;
  question: string;
  /** True when the answer can change the landed cost. */
  affectsCost: boolean;
  /** The supplier's words the question is about, if any. */
  wording?: string[];
}

const FIELD_ALIASES: [QuoteField, string[]][] = [
  ["gst", ["gst", "tax"]],
  ["freight", ["freight", "transport", "shipping"]],
  ["price", ["price", "rate", "weight", "pricing", "unitprice", "total", "cost"]],
  ["moq", ["moq", "minimum", "quantity"]],
  ["spec", ["spec", "ply", "size", "dimension"]],
  ["payment", ["payment", "credit", "advance", "discount", "cash"]],
  ["validity", ["validity", "valid"]],
  ["delivery", ["delivery", "dispatch", "stock", "lead"]],
];

/** Free-text field names ("gst/freight", "paymentTerms") → calculator fields. */
export function toFields(name: string): QuoteField[] {
  const n = name.toLowerCase();
  const hits = FIELD_ALIASES.filter(([, words]) => words.some((w) => n.includes(w))).map(([f]) => f);
  return hits.length > 0 ? [...new Set(hits)] : ["other"];
}

const COST_FIELDS = new Set<QuoteField>(["price", "gst", "freight", "moq"]);
const affectsCost = (fields: QuoteField[]) => fields.some((f) => COST_FIELDS.has(f));

/** Flags whose generic question adds nothing when the supplier's own wording is already asked about. */
const REPLACEABLE: Set<FlagCode> = new Set([
  "ESTIMATED_COST",
  "GST_UNKNOWN",
  "FREIGHT_UNKNOWN",
  "DELIVERY_UNKNOWN",
  "PRICE_UNKNOWN",
]);

const MISSING: Set<FlagCode> = new Set([
  "PRICE_UNKNOWN",
  "PRICE_BASIS_UNKNOWN",
  "WEIGHT_UNKNOWN",
  "LUMP_SUM_QUANTITY_UNKNOWN",
  "GST_UNKNOWN",
  "GST_RATE_UNKNOWN",
  "FREIGHT_UNKNOWN",
  "FREIGHT_AMOUNT_UNKNOWN",
  "MOQ_UNKNOWN",
  "SPEC_UNCONFIRMED",
  "DELIVERY_UNKNOWN",
  "VALIDITY_UNKNOWN",
]);

const FIELD_ORDER: QuoteField[] = ["price", "gst", "freight", "moq", "spec", "delivery", "payment", "validity", "other"];
const REASON_ORDER: QuestionReason[] = ["conflict", "missing", "approximate", "vague", "conditional", "check"];

export function clarificationQuestions(quotation: Quotation, cost: LandedCostResult): ClarificationQuestion[] {
  const out: ClarificationQuestion[] = [];

  for (const c of quotation.conflicts) {
    const fields = toFields(c.field);
    out.push({ fields, reason: "conflict", question: c.question, affectsCost: affectsCost(fields), wording: c.statements });
  }
  for (const a of quotation.ambiguities) {
    const fields = toFields(a.field);
    out.push({ fields, reason: a.kind, question: a.question, affectsCost: affectsCost(fields), wording: [a.wording] });
  }
  const asked = new Set(out.flatMap((q) => q.fields));
  const seen = new Set(out.map((q) => q.question));
  for (const flag of cost.flags) {
    if (!flag.askSupplier || seen.has(flag.askSupplier)) continue;
    if (REPLACEABLE.has(flag.code) && asked.has(flag.field)) continue;
    seen.add(flag.askSupplier);
    out.push({
      fields: [flag.field],
      reason: reasonFor(flag),
      question: flag.askSupplier,
      affectsCost: affectsCost([flag.field]),
    });
  }

  for (const offer of quotation.otherOffers) {
    const p = offer.price;
    if (!p || p.amountInr.status === "unknown" || p.basis.status !== "unknown") continue;
    const question = `You wrote "${offer.wording}". Is ₹${p.amountInr.value} per piece, per kg, or for the whole order?`;
    if (seen.has(question)) continue;
    seen.add(question);
    // An alternative is not the main quote, so its answer does not change this landed cost.
    out.push({ fields: ["price"], reason: "missing", question, affectsCost: false, wording: [offer.wording] });
  }

  // Questions that can change the landed cost first, then by field and reason.
  const rank = (q: ClarificationQuestion) =>
    (q.affectsCost ? 0 : 1000) + Math.min(...q.fields.map((f) => FIELD_ORDER.indexOf(f))) * 10 + REASON_ORDER.indexOf(q.reason);
  return out.sort((a, b) => rank(a) - rank(b));
}

function reasonFor(flag: Flag): QuestionReason {
  return MISSING.has(flag.code) ? "missing" : "check";
}
