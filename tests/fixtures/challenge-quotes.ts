/**
 * The six supplier replies from the hackathon brief ("The Quote Chaos Agent"), encoded as-is.
 *
 * Rule: only what the supplier's words state. Anything a reply does not mention is `unknown`.
 * Anything approximate, open to reading or conditional ("approx", "all incl.", "for registered
 * businesses") is `estimated` with a basis and a note. Every `source` is copied from
 * `challenge-quote-texts.ts`, and `tests/fixtures.test.ts` checks these fixtures pass validation
 * against those texts unchanged.
 */
import { type Quotation, type QuotationInput, quotationSchema, type Requirement } from "../../agent/lib/quote/schema";

const unknownFact = { status: "unknown" } as const;
/** A price whose figure and basis are both stated in `source`. */
const statedPrice = (amount: number, basis: "per_piece" | "per_kg" | "lump_sum", source: string) => ({
  amountInr: { status: "confirmed" as const, value: amount, source },
  basis: { status: "confirmed" as const, value: basis, source },
  weightPerBoxKg: unknownFact,
  forQuantity: unknownFact,
});
/** What the mapper writes when a figure is given without saying what it is for. */
export const BASIS_NOT_STATED = "Not stated whether the price is per piece, per kg or for the whole order";

/** Meena's need: 500 boxes, 3-ply, about 10 × 8 × 4 in, Diwali three weeks away. */
export const meenaRequirement: Requirement = {
  quantity: 500,
  ply: 3,
  dimensions: { lengthIn: 10, widthIn: 8, heightIn: 4 },
  neededWithinDays: 21,
};

const notStated = { status: "unknown" } as const;

const kaveri: QuotationInput = {
  supplier: { name: "Kaveri Packwell", channel: "whatsapp" },
  spec: {
    ply: { status: "confirmed", value: 3, source: "3 ply box" },
    dimensions: { status: "confirmed", value: { lengthIn: 10, widthIn: 8, heightIn: 4 }, source: "10x8x4" },
  },
  quotedQuantity: notStated,
  pricing: statedPrice(14, "per_piece", "₹14/pc"),
  gst: { status: "confirmed", value: { mode: "exclusive", ratePercent: 18 }, source: "+ GST 18%" },
  freight: notStated,
  moq: { status: "confirmed", value: 1000, source: "Minimum order 1000 pcs" },
  delivery: { status: "confirmed", value: { kind: "delivery", minDays: 4, maxDays: 5 }, source: "Delivery 4-5 din" },
  paymentTerms: notStated,
  validityDays: notStated,
};

const nilgiri: QuotationInput = {
  supplier: { name: "Nilgiri Boxes", channel: "email" },
  spec: { ply: notStated, dimensions: notStated },
  quotedQuantity: notStated,
  pricing: statedPrice(13.5, "per_piece", "₹13.50 per piece"),
  gst: { status: "confirmed", value: { mode: "inclusive" }, source: "including GST" },
  freight: {
    status: "estimated",
    value: { mode: "extra", amountInr: 900 },
    source: "Freight extra at actuals, approx ₹900 to your location",
    basis: "approximate",
    note: "supplier says 'at actuals, approx', so the final figure may differ",
  },
  moq: notStated,
  delivery: { status: "confirmed", value: { kind: "dispatch", minDays: 3, maxDays: 3 }, source: "dispatch in 3 days" },
  paymentTerms: notStated,
  validityDays: notStated,
};

const arya: QuotationInput = {
  supplier: { name: "Arya Corrugators", channel: "pdf" },
  spec: { ply: notStated, dimensions: notStated },
  quotedQuantity: notStated,
  pricing: {
    ...statedPrice(42, "per_kg", "₹42 per kg"),
    weightPerBoxKg: {
      status: "estimated",
      value: 0.32,
      source: "Box weight: about 0.32 kg",
      basis: "approximate",
      note: "supplier says 'about'; billed weight may differ",
    },
  },
  gst: { status: "confirmed", value: { mode: "exclusive", ratePercent: 18 }, source: "GST: 18% extra" },
  freight: {
    status: "estimated",
    value: { mode: "included" },
    source: "free delivery within city limits",
    basis: "interpretation",
    note: "free only within city limits; not stated whether the buyer's address qualifies",
  },
  moq: notStated,
  delivery: notStated,
  paymentTerms: {
    status: "confirmed",
    value: { description: "50% advance, balance on delivery", advancePercent: 50 },
    source: "50% advance, balance on delivery",
  },
  validityDays: notStated,
};

const om: QuotationInput = {
  supplier: { name: "Om Cartons", channel: "photo" },
  spec: { ply: notStated, dimensions: notStated },
  quotedQuantity: { status: "confirmed", value: 500, source: "500 box" },
  pricing: {
    // One figure for the lot: the quantity it covers is written beside it.
    ...statedPrice(6500, "lump_sum", "500 box — ₹6,500 all incl."),
    forQuantity: { status: "confirmed", value: 500, source: "500 box — ₹6,500 all incl." },
  },
  gst: {
    status: "estimated",
    value: { mode: "inclusive" },
    source: "all incl.",
    basis: "interpretation",
    note: "'all incl.' read as including GST; not spelled out",
  },
  freight: {
    status: "estimated",
    value: { mode: "included" },
    source: "all incl.",
    basis: "interpretation",
    note: "'all incl.' read as including delivery; not spelled out",
  },
  moq: notStated,
  delivery: { status: "unknown", note: "supplier wrote 'depends on stock'" },
  paymentTerms: notStated,
  validityDays: notStated,
};

const sharma: QuotationInput = {
  supplier: { name: "Sharma Traders", channel: "voice_note" },
  spec: {
    // The ₹12 rate names no spec. 3-ply is only implied by "agar 5-ply chahiye toh 19"; not assumed.
    ply: { status: "unknown", note: "₹12 rate given without a spec; only the ₹19 option names 5-ply" },
    dimensions: notStated,
  },
  quotedQuantity: notStated,
  // The figure ₹12 is stated; what it is for (per piece, per kg, the whole order) is not.
  pricing: {
    amountInr: { status: "confirmed", value: 12, source: "rate 12 rupaye hai" },
    basis: { status: "unknown", note: BASIS_NOT_STATED },
    weightPerBoxKg: notStated,
    forQuantity: notStated,
  },
  gst: notStated,
  freight: notStated,
  moq: notStated,
  delivery: notStated,
  paymentTerms: {
    status: "confirmed",
    value: { description: "2% less for cash payment", cashDiscountPercent: 2 },
    source: "Cash payment pe 2% aur kam kar denge",
  },
  validityDays: notStated,
  // An alternative with its own condition and figure; never the main price.
  otherOffers: [
    {
      wording: "agar 5-ply chahiye toh 19",
      condition: "agar 5-ply chahiye",
      price: {
        amountInr: { status: "confirmed", value: 19, source: "agar 5-ply chahiye toh 19" },
        basis: { status: "unknown", note: BASIS_NOT_STATED },
        weightPerBoxKg: notStated,
        forQuantity: notStated,
      },
    },
  ],
};

const pinnacle: QuotationInput = {
  supplier: { name: "Pinnacle Pack Solutions", channel: "formal_quotation" },
  spec: { ply: notStated, dimensions: notStated },
  quotedQuantity: notStated,
  pricing: statedPrice(15, "per_piece", "₹15 per piece"),
  gst: { status: "confirmed", value: { mode: "exclusive" }, source: "+ GST" },
  freight: notStated,
  moq: notStated,
  delivery: { status: "confirmed", value: { kind: "delivery", minDays: 7, maxDays: 7 }, source: "Delivery: 7 days" },
  paymentTerms: {
    status: "estimated",
    value: { description: "30-day credit for registered businesses", creditDays: 30 },
    source: "30-day credit for registered businesses",
    basis: "interpretation",
    note: "credit only for registered businesses; not known whether the buyer qualifies",
  },
  validityDays: { status: "confirmed", value: 3, source: "quote is valid for 3 days" },
  inclusions: ["One-colour logo printing"],
  openQuestions: ["Can you deliver in 5 days?"],
};

export const challengeQuotes: Quotation[] = [kaveri, nilgiri, arya, om, sharma, pinnacle].map((q) =>
  quotationSchema.parse(q),
);
