import type { QuotationFields } from "../agent/lib/quote/schema";
import { quotationFieldsSchema } from "../agent/lib/quote/schema";
import { type ValidationResult, validateQuotation } from "../agent/lib/quote/validation";

/** A model draft where nothing is known, to fill in per test. */
export function blankDraft(patch: (q: QuotationFields) => void = () => {}): QuotationFields {
  const q = quotationFieldsSchema.parse({
    supplier: { name: "Test Supplier", channel: "other" },
    spec: { ply: { status: "unknown" }, dimensions: { status: "unknown" } },
    quotedQuantity: { status: "unknown" },
    pricing: { basis: "per_piece", unitPriceInr: { status: "unknown" } },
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
