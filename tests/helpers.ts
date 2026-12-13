import type { QuotationFields } from "../agent/lib/quote/schema";
import { quotationFieldsSchema, UNKNOWN_PRICE } from "../agent/lib/quote/schema";
import { type ValidationResult, validateQuotation } from "../agent/lib/quote/validation";

/** A model draft where nothing is known, to fill in per test. */
export function blankDraft(patch: (q: QuotationFields) => void = () => {}): QuotationFields {
  const q = quotationFieldsSchema.parse({
    supplier: { name: "Test Supplier", channel: "other" },
    spec: { ply: { status: "unknown" }, dimensions: { status: "unknown" } },
    quotedQuantity: { status: "unknown" },
    pricing: UNKNOWN_PRICE,
    gst: { status: "unknown" },
    freight: { status: "unknown" },
    moq: { status: "unknown" },
    delivery: { status: "unknown" },
    paymentTerms: { status: "unknown" },
    validityDays: { status: "unknown" },
  });
  patch(q);
  return q;
}

/** Validate a draft against a text; also returns the issue codes by path for short assertions. */
export function check(text: string, patch: (q: QuotationFields) => void): ValidationResult & { codes: string[] } {
  const result = validateQuotation(blankDraft(patch), text);
  return { ...result, codes: result.issues.map((i) => `${i.code}@${i.path}`) };
}

type Basis = "per_piece" | "per_kg" | "lump_sum";
const UNKNOWN = { status: "unknown" } as const;
/**
 * A price for tests: amount and basis are independent; leave either out for unknown.
 * `extra` sets weightPerBoxKg, forQuantity or condition.
 */
export function testPrice(amount?: number, basis?: Basis, extra: Record<string, unknown> = {}) {
  return {
    amountInr: amount === undefined ? UNKNOWN : { status: "confirmed" as const, value: amount },
    basis: basis === undefined ? UNKNOWN : { status: "confirmed" as const, value: basis },
    weightPerBoxKg: UNKNOWN,
    forQuantity: UNKNOWN,
    ...extra,
  } as QuotationFields["pricing"];
}

/** A price as a model would cite it: the figure and its basis both from `source`. */
export function sourcedPrice(amount: number, basis: Basis, source: string, extra: Record<string, unknown> = {}) {
  return testPrice(undefined, undefined, {
    amountInr: { status: "confirmed", value: amount, source },
    basis: { status: "confirmed", value: basis, source },
    ...extra,
  });
}
