import { z } from "zod";

/**
 * How sure we are about one piece of a quote.
 *
 * - confirmed: the supplier stated it explicitly.
 * - estimated: not definite. `basis` says which kind:
 *   - approximate: the supplier gave a rough figure ("approx ₹900", "about 0.32 kg").
 *   - interpretation: the wording had to be read one way ("all incl." read as GST included).
 *   A `note` must say why.
 * - unknown: the quote does not say. Nothing is assumed in its place.
 */
export const factStatusSchema = z.enum(["confirmed", "estimated", "unknown"]);
export type FactStatus = z.infer<typeof factStatusSchema>;

export const estimateBasisSchema = z.enum(["approximate", "interpretation"]);
export type EstimateBasis = z.infer<typeof estimateBasisSchema>;

/** Wraps a value with its certainty and, where known, the supplier's own words. */
export function fact<T extends z.ZodType>(value: T) {
  return z.discriminatedUnion("status", [
    z.object({
      status: z.literal("confirmed"),
      value,
      source: z.string().optional().describe("Supplier's own words, verbatim"),
    }),
    z.object({
      status: z.literal("estimated"),
      value,
      source: z.string().optional().describe("Supplier's own words, verbatim"),
      basis: estimateBasisSchema,
      note: z.string().min(1).describe("Why this is not confirmed"),
    }),
    z.object({
      status: z.literal("unknown"),
      note: z.string().optional().describe("What is missing or vague"),
    }),
  ]);
}

/** A fact whose value is a positive amount, count or rate. */
const positive = z.number().positive();
const nonNegative = z.number().nonnegative();

export const channelSchema = z.enum([
  "whatsapp",
  "email",
  "pdf",
  "photo",
  "voice_note",
  "formal_quotation",
  "other",
]);

export const dimensionsSchema = z.object({
  lengthIn: positive,
  widthIn: positive,
  heightIn: positive,
});

export const boxSpecSchema = z.object({
  ply: fact(z.number().int().positive()),
  dimensions: fact(dimensionsSchema),
});

/**
 * How the price is expressed. Om Cartons quotes one figure for the whole lot,
 * so a lump sum is supported alongside per piece and per kg.
 */
export const pricingSchema = z.discriminatedUnion("basis", [
  z.object({
    basis: z.literal("per_piece"),
    unitPriceInr: fact(positive),
  }),
  z.object({
    basis: z.literal("per_kg"),
    pricePerKgInr: fact(positive),
    weightPerBoxKg: fact(positive),
  }),
  z.object({
    basis: z.literal("lump_sum"),
    totalInr: fact(positive),
    forQuantity: z.number().int().positive().describe("Quantity the lump sum covers"),
  }),
]);

export const gstSchema = fact(
  z.discriminatedUnion("mode", [
    z.object({ mode: z.literal("inclusive") }),
    z.object({
      mode: z.literal("exclusive"),
      ratePercent: nonNegative.optional().describe('Leave out when the quote says "+ GST" without a rate'),
    }),
  ]),
);

export const freightSchema = fact(
  z.discriminatedUnion("mode", [
    z.object({ mode: z.literal("included") }),
    z.object({
      mode: z.literal("extra"),
      amountInr: nonNegative.optional().describe('For the whole order. Leave out when the quote says "freight extra" with no amount'),
    }),
  ]),
);

export const deliverySchema = fact(
  z.object({
    kind: z.enum(["delivery", "dispatch"]).describe("Dispatch is when it leaves the supplier, not when it arrives"),
    minDays: nonNegative,
    maxDays: nonNegative,
  }),
);

export const paymentTermsSchema = fact(
  z.object({
    description: z.string().min(1),
    advancePercent: z.number().min(0).max(100).optional(),
    creditDays: z.number().int().nonnegative().optional(),
    cashDiscountPercent: z.number().min(0).max(100).optional(),
  }),
);

/**
 * Supplier wording that needs clarifying before it can be relied on.
 * - approximate: a rough figure ("approx ₹900").
 * - vague: open to more than one reading ("all incl.", "depends on stock").
 * - conditional: applies only if something holds ("agar 5-ply chahiye", "within city limits").
 */
export const ambiguityKindSchema = z.enum(["approximate", "vague", "conditional"]);

export const ambiguitySchema = z.object({
  field: z.string().min(1).describe('Which field it affects, e.g. "gst", "freight", "delivery"'),
  kind: ambiguityKindSchema.default("vague"),
  wording: z.string().min(1).describe("Supplier's exact words"),
  question: z.string().min(1).describe("What to ask the supplier"),
});
export type Ambiguity = z.infer<typeof ambiguitySchema>;

/** Two or more statements in the same quote that cannot both be true. Neither is chosen. */
export const conflictSchema = z.object({
  field: z.string().min(1),
  statements: z.array(z.string().min(1)).min(2).describe("The supplier's conflicting words, verbatim"),
  question: z.string().min(1),
});
export type Conflict = z.infer<typeof conflictSchema>;

/** Every structured field of a quotation. This is also what the extraction model fills. */
export const quotationFieldsSchema = z.object({
  supplier: z.object({
    name: z.string().min(1),
    channel: channelSchema,
  }),
  spec: boxSpecSchema,
  quotedQuantity: fact(z.number().int().positive()),
  pricing: pricingSchema,
  gst: gstSchema,
  freight: freightSchema,
  moq: fact(z.number().int().positive()),
  delivery: deliverySchema,
  paymentTerms: paymentTermsSchema,
  validityDays: fact(z.number().int().positive()),
  inclusions: z.array(z.string()).default([]).describe("Value-adds such as printing"),
  otherOffers: z.array(z.string()).default([]).describe("Alternative offers not priced here"),
  openQuestions: z.array(z.string()).default([]).describe("Questions already asked and not answered"),
  ambiguities: z.array(ambiguitySchema).default([]),
  conflicts: z.array(conflictSchema).default([]),
});

export type QuotationFields = z.infer<typeof quotationFieldsSchema>;

export const quotationSchema = quotationFieldsSchema.extend({
  rawText: z.string().optional().describe("The supplier's original message, unchanged"),
});

export type Quotation = z.infer<typeof quotationSchema>;
export type QuotationInput = z.input<typeof quotationSchema>;

/** What the buyer actually needs. */
export const requirementSchema = z.object({
  quantity: z.number().int().positive(),
  ply: z.number().int().positive().optional(),
  dimensions: dimensionsSchema.optional(),
  neededWithinDays: z.number().nonnegative().optional(),
});

export type Requirement = z.infer<typeof requirementSchema>;
