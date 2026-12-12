/**
 * Flat model output (`model-schema.ts`) → domain quotation fields (`schema.ts`).
 *
 * The mapping is strict and never fills a gap:
 * - status "missing" → unknown, whatever value the model put next to it.
 * - a status that claims a value with no value (null) → unknown, reported.
 * - a value that breaks a domain rule (not positive, not whole, partial size) → unknown, reported.
 * - "stated" → confirmed; "approx" → estimated/approximate; "interpreted" → estimated/interpretation.
 *
 * It does not check the value against the quote text: that is `validation/`, which runs next.
 */
import { z } from "zod";
import type { ModelQuote, ModelStatus } from "./model-schema";
import { dimensionsSchema, type Quotation, type QuotationFields } from "./schema";
import type { AnyFact, ValidationIssue } from "./validation/types";

export interface MapOptions {
  /** From context; overrides the model. */
  supplierName?: string;
  channel?: Quotation["supplier"]["channel"];
}

const positive = z.number().positive();
/** "10x8x4", "10 X 8 X 4 in", "10×8×4 inches". */
const SIZE = /^\s*(\d+(?:\.\d+)?)\s*[x×*]\s*(\d+(?:\.\d+)?)\s*[x×*]\s*(\d+(?:\.\d+)?)\s*(?:in|inch|inches|")?\s*$/i;
const nonNegative = z.number().nonnegative();
const count = z.number().int().positive();
const percent = z.number().min(0).max(100);

export function mapModelOutput(m: ModelQuote, options: MapOptions = {}): { fields: QuotationFields; issues: ValidationIssue[] } {
  const issues: ValidationIssue[] = [];
  const issue = (code: ValidationIssue["code"], path: string, message: string, discarded?: unknown) =>
    issues.push({ code, rule: "mapping", path, message, ...(discarded === undefined ? {} : { discarded }) });

  /** One fact from value + status + source + note. `value` null/undefined means the model gave none. */
  function fact<T>(path: string, value: T | null | undefined, status: ModelStatus, src: string, note: string, check: z.ZodType<T>): AnyFact {
    const source = src.trim() || undefined;
    const why = note.trim();
    const unknown = (n?: string): AnyFact => (n || why ? { status: "unknown", note: n || why } : { status: "unknown" });

    if (status === "missing") {
      if (value != null && value !== 0) issue("MODEL_VALUE_WITHOUT_STATUS", path, `Model gave a value but marked it missing; kept as unknown`, value);
      return unknown();
    }
    if (value == null) {
      issue("MODEL_VALUE_MISSING", path, `Model marked it "${status}" but gave no value; kept as unknown`);
      return unknown();
    }
    const ok = check.safeParse(value);
    if (!ok.success) {
      issue("MODEL_VALUE_OUT_OF_RANGE", path, `Model value is not a valid ${path}: ${ok.error.issues[0]?.message ?? "invalid"}`, value);
      return unknown(`Model gave an invalid value (${JSON.stringify(value)})`);
    }
    const base = { value: ok.data, ...(source ? { source } : {}) };
    if (status === "stated") return { status: "confirmed", ...base };
    return status === "approx"
      ? { status: "estimated", ...base, basis: "approximate", note: why || "The supplier gave a rough figure" }
      : { status: "estimated", ...base, basis: "interpretation", note: why || "The supplier's wording was read one way" };
  }

  const ignore = (path: string, value: unknown, reason: string) => {
    if (value != null) issue("MODEL_FIELD_IGNORED", path, reason, value);
  };

  // Pricing
  let pricing: QuotationFields["pricing"];
  const priceFact = (path: string) => fact(path, m.price, m.price_status, m.price_src, m.price_note, positive);
  if (m.price_basis === "per_kg") {
    pricing = {
      basis: "per_kg",
      pricePerKgInr: priceFact("pricing.pricePerKgInr") as never,
      weightPerBoxKg: fact("pricing.weightPerBoxKg", m.weight, m.weight_status, m.weight_src, m.weight_note, positive) as never,
    };
  } else if (m.price_basis === "lump_sum") {
    const qty = count.safeParse(m.price_qty);
    if (qty.success) {
      pricing = { basis: "lump_sum", totalInr: priceFact("pricing.totalInr") as never, forQuantity: qty.data };
    } else {
      issue("MODEL_VALUE_MISSING", "pricing.forQuantity", "Lump sum without the quantity it covers; price kept as unknown", m.price_qty);
      pricing = { basis: "per_piece", unitPriceInr: { status: "unknown", note: "Lump sum given without the quantity it covers" } };
    }
  } else if (m.price_basis === "per_piece") {
    pricing = { basis: "per_piece", unitPriceInr: priceFact("pricing.unitPriceInr") as never };
  } else {
    if (m.price != null && m.price_status !== "missing") {
      issue("MODEL_VALUE_WITHOUT_STATUS", "pricing", "Model gave a price but no basis (per piece / per kg / lump sum); kept as unknown", m.price);
    }
    const why = m.price_note.trim();
    pricing = { basis: "per_piece", unitPriceInr: why ? { status: "unknown", note: why } : { status: "unknown" } };
  }
  if (m.price_basis !== "per_kg") ignore("pricing.weightPerBoxKg", m.weight, "Weight only applies to per-kg pricing");

  // Size: "LxWxH" with all three sides, or nothing.
  const sizeMatch = SIZE.exec(m.size);
  const size = sizeMatch ? { lengthIn: Number(sizeMatch[1]), widthIn: Number(sizeMatch[2]), heightIn: Number(sizeMatch[3]) } : null;
  if (!size && m.size.trim() && m.size_status !== "missing") {
    issue("MODEL_VALUE_OUT_OF_RANGE", "spec.dimensions", `Box size "${m.size}" is not L×W×H; kept as unknown`, m.size);
  }

  // GST and freight
  const gstValue =
    m.gst === "missing" ? null : m.gst === "included" ? { mode: "inclusive" as const } : { mode: "exclusive" as const, ...(m.gst_rate != null ? { ratePercent: m.gst_rate } : {}) };
  if (m.gst === "included") ignore("gst", m.gst_rate, "A GST rate with GST included does not change the cost; ignored");
  const freightValue =
    m.freight === "missing" ? null : m.freight === "included" ? { mode: "included" as const } : { mode: "extra" as const, ...(m.freight_amount != null ? { amountInr: m.freight_amount } : {}) };
  if (m.freight === "included") ignore("freight", m.freight_amount, "A freight amount with freight included is contradictory; ignored");

  // Delivery: a single figure is both min and max.
  const lo = m.days_min ?? m.days_max;
  const hi = m.days_max ?? m.days_min;
  const deliveryValue = m.delivery === "missing" || lo == null || hi == null ? null : { kind: m.delivery, minDays: lo, maxDays: hi };

  // Payment
  const description = m.payment.trim() || m.payment_src.trim();
  const paymentValue =
    m.payment_status === "missing" && !description
      ? null
      : description
        ? {
            description,
            ...(m.advance_pct != null ? { advancePercent: m.advance_pct } : {}),
            ...(m.credit_days != null ? { creditDays: m.credit_days } : {}),
            ...(m.cash_discount_pct != null ? { cashDiscountPercent: m.cash_discount_pct } : {}),
          }
        : null;

  const gstCheck = z.discriminatedUnion("mode", [
    z.object({ mode: z.literal("inclusive") }),
    z.object({ mode: z.literal("exclusive"), ratePercent: percent.optional() }),
  ]);
  const freightCheck = z.discriminatedUnion("mode", [
    z.object({ mode: z.literal("included") }),
    z.object({ mode: z.literal("extra"), amountInr: nonNegative.optional() }),
  ]);
  const deliveryCheck = z
    .object({ kind: z.enum(["delivery", "dispatch"]), minDays: nonNegative, maxDays: nonNegative })
    .refine((d) => d.minDays <= d.maxDays, "fewest days is more than most days");
  const paymentCheck = z.object({
    description: z.string().min(1),
    advancePercent: percent.optional(),
    creditDays: z.number().int().nonnegative().optional(),
    cashDiscountPercent: percent.optional(),
  });

  const ambiguities: QuotationFields["ambiguities"] = [];
  m.unclear.forEach((u, i) => {
    if (u.words.trim() && u.question.trim()) {
      ambiguities.push({ field: u.field.trim() || "other", kind: u.kind, wording: u.words.trim(), question: u.question.trim() });
    } else issue("MODEL_VALUE_MISSING", `unclear.${i}`, "Unclear item without wording or question; dropped", u);
  });
  const conflicts: QuotationFields["conflicts"] = [];
  m.conflicts.forEach((c, i) => {
    const statements = c.statements.map((s) => s.trim()).filter(Boolean);
    if (statements.length >= 2 && c.question.trim()) {
      conflicts.push({ field: c.field.trim() || "other", statements, question: c.question.trim() });
    } else issue("MODEL_VALUE_MISSING", `conflicts.${i}`, "Conflict needs two statements and a question; dropped", c);
  });

  const fields = {
    supplier: { name: options.supplierName ?? (m.supplier.trim() || "Unknown supplier"), channel: options.channel ?? "other" },
    spec: {
      ply: fact("spec.ply", m.ply, m.ply_status, m.ply_src, m.ply_note, count),
      dimensions: fact("spec.dimensions", size, m.size_status, m.size_src, m.size_note, dimensionsSchema),
    },
    quotedQuantity: fact("quotedQuantity", m.qty, m.qty_status, m.qty_src, m.qty_note, count),
    pricing,
    gst: fact("gst", gstValue, m.gst_status, m.gst_src, m.gst_note, gstCheck),
    freight: fact("freight", freightValue, m.freight_status, m.freight_src, m.freight_note, freightCheck),
    moq: fact("moq", m.moq, m.moq_status, m.moq_src, m.moq_note, count),
    delivery: fact("delivery", deliveryValue, m.delivery_status, m.delivery_src, m.delivery_note, deliveryCheck),
    paymentTerms: fact("paymentTerms", paymentValue, m.payment_status, m.payment_src, m.payment_note, paymentCheck),
    validityDays: fact("validityDays", m.validity, m.validity_status, m.validity_src, m.validity_note, count),
    inclusions: m.inclusions.map((s) => s.trim()).filter(Boolean),
    otherOffers: m.other_offers.map((s) => s.trim()).filter(Boolean),
    openQuestions: [],
    ambiguities,
    conflicts,
  } as QuotationFields;
  return { fields, issues };
}
