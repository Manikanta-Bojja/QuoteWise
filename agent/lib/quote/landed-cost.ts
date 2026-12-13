/**
 * Deterministic landed-cost calculator. No LLM, no I/O.
 *
 * Money is computed in integer paise to avoid floating-point drift, and returned in rupees.
 * Nothing missing is ever filled in: an unknown input makes its cost line unknown.
 * A price is costed only when its basis (per piece, per kg, lump sum) is known, with the facts
 * that basis needs (weight for per kg, the quantity for a lump sum). An amount whose basis is
 * unknown is never treated as per piece. Alternative offers (`otherOffers`) are never costed.
 */
import type { FactStatus, Price, Quotation, Requirement } from "./schema";

export type CostItem = "goods" | "gst" | "freight";

export interface CostLine {
  item: CostItem;
  /** null when the cost cannot be worked out from the quote. */
  amountInr: number | null;
  status: FactStatus;
  explanation: string;
}

export type FlagSeverity = "info" | "warning" | "blocker";

/** The part of a quote a flag or question is about. */
export type QuoteField = "price" | "gst" | "freight" | "moq" | "spec" | "delivery" | "payment" | "validity" | "other";

export interface Flag {
  code: FlagCode;
  field: QuoteField;
  severity: FlagSeverity;
  message: string;
  /** What to ask the supplier to resolve this, if anything. */
  askSupplier?: string;
}

export type FlagCode =
  | "PRICE_UNKNOWN"
  | "PRICE_BASIS_UNKNOWN"
  | "WEIGHT_UNKNOWN"
  | "LUMP_SUM_QUANTITY_UNKNOWN"
  | "CONDITIONAL_PRICE"
  | "LUMP_SUM_QUANTITY_MISMATCH"
  | "MOQ_ABOVE_REQUIREMENT"
  | "MOQ_UNKNOWN"
  | "GST_UNKNOWN"
  | "GST_RATE_UNKNOWN"
  | "FREIGHT_UNKNOWN"
  | "FREIGHT_AMOUNT_UNKNOWN"
  | "ESTIMATED_COST"
  | "SPEC_MISMATCH"
  | "SPEC_UNCONFIRMED"
  | "DELIVERY_UNKNOWN"
  | "DELIVERY_TOO_LATE"
  | "DISPATCH_NOT_DELIVERY"
  | "ADVANCE_REQUIRED"
  | "CREDIT_OFFERED"
  | "CONDITIONAL_DISCOUNT"
  | "SHORT_VALIDITY"
  | "VALIDITY_UNKNOWN"
  | "OPEN_QUESTION";

export interface ConditionalSaving {
  description: string;
  amountInr: number | null;
  status: FactStatus;
}

export interface LandedCostResult {
  supplier: string;
  requestedQuantity: number;
  /** Quantity the buyer would actually pay for (raised to the MOQ when the MOQ is higher). */
  billedQuantity: number;
  surplusUnits: number;
  unitPrice: { amountInr: number | null; status: FactStatus; explanation: string };
  lines: CostLine[];
  totals: {
    confirmedInr: number;
    estimatedInr: number;
    /** confirmed + estimated. A floor, not the full cost, when anything is unknown. */
    knownInr: number;
    unknownItems: CostItem[];
    estimatedItems: CostItem[];
    isComplete: boolean;
    status: FactStatus;
  };
  /** knownInr divided by the boxes the buyer needs (not the boxes billed). */
  costPerNeededBoxInr: number | null;
  conditionalSavings: ConditionalSaving[];
  flags: Flag[];
  /** Questions to send the supplier, de-duplicated, in flag order. */
  unresolved: string[];
}

/** Rough threshold below which a quote's validity is worth warning about. */
export const SHORT_VALIDITY_DAYS = 3;

const STATUS_RANK: Record<FactStatus, number> = { confirmed: 0, estimated: 1, unknown: 2 };

export function worstStatus(...statuses: FactStatus[]): FactStatus {
  return statuses.reduce<FactStatus>((worst, s) => (STATUS_RANK[s] > STATUS_RANK[worst] ? s : worst), "confirmed");
}

const toPaise = (inr: number) => Math.round(inr * 100);
const toInr = (paise: number) => paise / 100;
const fmt = (inr: number) => `₹${inr.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;

export function calculateLandedCost(quote: Quotation, requirement: Requirement): LandedCostResult {
  const flags: Flag[] = [];
  const requested = requirement.quantity;

  // 1. Quantity: raise to MOQ when the supplier will not sell fewer.
  let billed = requested;
  let quantityStatus: FactStatus = "confirmed";
  const moq = quote.moq;
  if (moq.status !== "unknown") {
    if (moq.value > requested) {
      billed = moq.value;
      quantityStatus = moq.status;
      flags.push({
        code: "MOQ_ABOVE_REQUIREMENT",
        field: "moq",
        severity: "warning",
        message: `Minimum order is ${moq.value} (${moq.status}), but only ${requested} are needed. Costs below are for ${moq.value}; ${moq.value - requested} would be surplus.`,
        askSupplier: `Can you supply ${requested} pcs instead of the ${moq.value} minimum? At what rate?`,
      });
    }
  } else if (!coversRequestedQuantity(quote, requested)) {
    flags.push({
      code: "MOQ_UNKNOWN",
      field: "moq",
      severity: "info",
      message: "Minimum order quantity not stated.",
      askSupplier: `Is there a minimum order? Can you supply exactly ${requested} pcs at this rate?`,
    });
  }

  // 2. Unit price and goods subtotal.
  const unit = unitPrice(quote, billed, flags);
  let goodsPaise: number | null = null;
  let goodsStatus: FactStatus = "unknown";
  let goodsExplanation = unit.explanation;
  const p = quote.pricing;
  if (p.basis.status !== "unknown" && p.basis.value === "lump_sum") {
    if (unit.amountInr !== null && p.amountInr.status !== "unknown" && p.forQuantity.status !== "unknown") {
      goodsPaise = toPaise(p.amountInr.value);
      goodsStatus = worstStatus(unit.status, quantityStatus);
      goodsExplanation = `Lump sum ${fmt(p.amountInr.value)} for ${p.forQuantity.value} pcs`;
    }
  } else if (unit.amountInr !== null) {
    goodsPaise = toPaise(unit.amountInr) * billed;
    goodsStatus = worstStatus(unit.status, quantityStatus);
    goodsExplanation = `${fmt(unit.amountInr)} × ${billed} pcs`;
  }
  if (goodsPaise !== null && p.condition) goodsExplanation += `, only if "${p.condition}"`;
  const goods: CostLine = {
    item: "goods",
    amountInr: goodsPaise === null ? null : toInr(goodsPaise),
    status: goodsPaise === null ? "unknown" : goodsStatus,
    explanation: goodsExplanation,
  };

  // 3. GST on goods.
  const gst = gstLine(quote, goodsPaise, goods.status, flags);

  // 4. Freight.
  const freight = freightLine(quote, flags);

  const lines = [goods, gst, freight];
  for (const line of lines) {
    // GST that is only estimated because the goods are needs no GST question of its own.
    const inheritedOnly = line.item === "gst" && quote.gst.status === "confirmed";
    if (line.status === "estimated" && !inheritedOnly) {
      flags.push({
        code: "ESTIMATED_COST",
        field: itemField(line.item),
        severity: "warning",
        message: `${line.item} is estimated: ${line.explanation}`,
        askSupplier: estimatedQuestion(line.item),
      });
    }
  }

  // 5. Totals.
  let confirmedPaise = 0;
  let estimatedPaise = 0;
  for (const line of lines) {
    if (line.amountInr === null) continue;
    if (line.status === "confirmed") confirmedPaise += toPaise(line.amountInr);
    else estimatedPaise += toPaise(line.amountInr);
  }
  const knownPaise = confirmedPaise + estimatedPaise;
  const unknownItems = lines.filter((l) => l.status === "unknown").map((l) => l.item);
  const estimatedItems = lines.filter((l) => l.status === "estimated").map((l) => l.item);

  // 6. Non-price terms that change risk or cash flow.
  const conditionalSavings = paymentTermFlags(quote, goodsPaise, goods.status, flags);
  specFlags(quote, requirement, flags);
  deliveryFlags(quote, requirement, flags);
  validityFlags(quote, flags);
  for (const q of quote.openQuestions) {
    flags.push({ code: "OPEN_QUESTION", field: "other", severity: "warning", message: `Unanswered: ${q}`, askSupplier: q });
  }

  return {
    supplier: quote.supplier.name,
    requestedQuantity: requested,
    billedQuantity: billed,
    surplusUnits: billed - requested,
    unitPrice: unit,
    lines,
    totals: {
      confirmedInr: toInr(confirmedPaise),
      estimatedInr: toInr(estimatedPaise),
      knownInr: toInr(knownPaise),
      unknownItems,
      estimatedItems,
      isComplete: unknownItems.length === 0,
      status: worstStatus(...lines.map((l) => l.status)),
    },
    costPerNeededBoxInr: goods.amountInr === null ? null : Math.round(knownPaise / requested) / 100,
    conditionalSavings,
    flags,
    unresolved: [...new Set(flags.flatMap((f) => (f.askSupplier ? [f.askSupplier] : [])))],
  };
}

/** True when the quote is explicitly for the quantity needed, so MOQ is not a concern. */
function coversRequestedQuantity(quote: Quotation, requested: number): boolean {
  const p = quote.pricing;
  if (p.basis.status !== "unknown" && p.basis.value === "lump_sum" && p.forQuantity.status !== "unknown" && p.forQuantity.value === requested) return true;
  return quote.quotedQuantity.status === "confirmed" && quote.quotedQuantity.value === requested;
}

function unitPrice(quote: Quotation, billed: number, flags: Flag[]): LandedCostResult["unitPrice"] {
  const p = quote.pricing;
  const unit = pricePerBox(p, billed, flags);
  if (unit.amountInr === null || !p.condition) return unit;
  // A price that applies only under a condition is never costed as certain.
  flags.push({
    code: "CONDITIONAL_PRICE",
    field: "price",
    severity: "warning",
    message: `The price applies only if: "${p.condition}".`,
    askSupplier: `You wrote "${p.condition}". Does that condition apply to my order? If not, what is the rate?`,
  });
  return { ...unit, status: worstStatus(unit.status, "estimated"), explanation: `${unit.explanation}, only if "${p.condition}"` };
}

/** "₹9" or "The price" for messages, from what is known. */
function figure(p: Price): string {
  if (p.amountInr.status === "unknown") return "The price";
  const words = p.amountInr.source ? ` ("${p.amountInr.source}")` : "";
  return `${fmt(p.amountInr.value)}${words}`;
}

/** Price per box from the independent facts of a price; unknown when any needed fact is. */
function pricePerBox(p: Price, billed: number, flags: Flag[]): LandedCostResult["unitPrice"] {
  if (p.amountInr.status === "unknown") {
    const what = p.basis.status === "unknown" ? "Price" : p.basis.value === "per_kg" ? "Per-kg rate" : p.basis.value === "lump_sum" ? "Total" : "Per-piece rate";
    return priceUnknown(flags, "PRICE_UNKNOWN", withNote(`${what} not stated`, p.amountInr), "What is your rate per piece for my order?");
  }
  if (p.basis.status === "unknown") {
    return priceUnknown(
      flags,
      "PRICE_BASIS_UNKNOWN",
      withNote(`${figure(p)} is quoted, but not whether it is per piece, per kg or for the whole order; not costed`, p.basis),
      `You quoted ${fmt(p.amountInr.value)}. Is that per piece, per kg, or for the whole order?`,
    );
  }
  const amount = p.amountInr;
  const basisStatus = p.basis.status;
  switch (p.basis.value) {
    case "per_piece":
      return { amountInr: amount.value, status: worstStatus(amount.status, basisStatus), explanation: `${fmt(amount.value)}/pc` };
    case "per_kg": {
      if (p.weightPerBoxKg.status === "unknown") {
        return priceUnknown(flags, "WEIGHT_UNKNOWN", `${fmt(amount.value)}/kg, but the weight of one box is not stated`, "What is the weight of one box in kg?");
      }
      const perBoxPaise = Math.round(amount.value * p.weightPerBoxKg.value * 100);
      return {
        amountInr: toInr(perBoxPaise),
        status: worstStatus(amount.status, basisStatus, p.weightPerBoxKg.status),
        explanation: `${fmt(amount.value)}/kg × ${p.weightPerBoxKg.value} kg = ${fmt(toInr(perBoxPaise))}/box`,
      };
    }
    case "lump_sum": {
      if (p.forQuantity.status === "unknown") {
        return priceUnknown(
          flags,
          "LUMP_SUM_QUANTITY_UNKNOWN",
          `${fmt(amount.value)} is a total, but not for how many pcs`,
          `How many pcs does the ${fmt(amount.value)} total cover?`,
        );
      }
      const qty = p.forQuantity.value;
      if (qty !== billed) {
        flags.push({
          code: "LUMP_SUM_QUANTITY_MISMATCH",
          field: "price",
          severity: "blocker",
          message: `Lump sum covers ${qty} pcs but ${billed} are needed. Not scaled: a lump sum need not be linear.`,
          askSupplier: `What is the total for ${billed} pcs?`,
        });
        return { amountInr: null, status: "unknown", explanation: `Lump sum is for ${qty} pcs, not ${billed}` };
      }
      return {
        amountInr: Math.round(toPaise(amount.value) / qty) / 100,
        status: worstStatus(amount.status, basisStatus, p.forQuantity.status),
        explanation: `${fmt(amount.value)} ÷ ${qty} pcs`,
      };
    }
  }
}

function priceUnknown(flags: Flag[], code: FlagCode, explanation: string, askSupplier: string) {
  flags.push({ code, field: "price", severity: "blocker", message: explanation, askSupplier });
  return { amountInr: null, status: "unknown" as const, explanation };
}

function gstLine(quote: Quotation, goodsPaise: number | null, goodsStatus: FactStatus, flags: Flag[]): CostLine {
  const g = quote.gst;
  if (g.status === "unknown") {
    flags.push({
      code: "GST_UNKNOWN",
      field: "gst",
      severity: "warning",
      message: "Quote does not say whether GST is included.",
      askSupplier: "Is your rate inclusive of GST? If not, at what rate?",
    });
    return { item: "gst", amountInr: null, status: "unknown", explanation: "Not stated whether GST is included" };
  }
  if (g.value.mode === "inclusive") {
    return { item: "gst", amountInr: 0, status: g.status, explanation: withNote("Included in price", g) };
  }
  const rate = g.value.ratePercent;
  if (rate === undefined) {
    flags.push({
      code: "GST_RATE_UNKNOWN",
      field: "gst",
      severity: "warning",
      message: "GST is extra, but the rate is not stated.",
      askSupplier: "Which GST rate applies to this quote?",
    });
    return { item: "gst", amountInr: null, status: "unknown", explanation: "GST extra, rate not stated" };
  }
  if (goodsPaise === null) {
    return { item: "gst", amountInr: null, status: "unknown", explanation: `${rate}% extra on an unknown subtotal` };
  }
  return {
    item: "gst",
    amountInr: toInr(Math.round((goodsPaise * rate) / 100)),
    status: worstStatus(g.status, goodsStatus),
    explanation: withNote(`${rate}% on ${fmt(toInr(goodsPaise))}`, g),
  };
}

function freightLine(quote: Quotation, flags: Flag[]): CostLine {
  const f = quote.freight;
  if (f.status === "unknown") {
    flags.push({
      code: "FREIGHT_UNKNOWN",
      field: "freight",
      severity: "warning",
      message: "Delivery/freight charge not stated.",
      askSupplier: "Is delivery to my location included? If not, what is the freight charge?",
    });
    return { item: "freight", amountInr: null, status: "unknown", explanation: withNote("Not stated", f) };
  }
  if (f.value.mode === "included") {
    return { item: "freight", amountInr: 0, status: f.status, explanation: withNote("Included", f) };
  }
  if (f.value.amountInr === undefined) {
    flags.push({
      code: "FREIGHT_AMOUNT_UNKNOWN",
      field: "freight",
      severity: "warning",
      message: "Freight is charged extra, but the amount is not stated.",
      askSupplier: "What will the freight charge be to my location?",
    });
    return { item: "freight", amountInr: null, status: "unknown", explanation: withNote("Extra, amount not stated", f) };
  }
  return {
    item: "freight",
    amountInr: f.value.amountInr,
    status: f.status,
    explanation: withNote(`${fmt(f.value.amountInr)} extra`, f),
  };
}

export function itemField(item: CostItem): QuoteField {
  return item === "goods" ? "price" : item;
}

function withNote(text: string, f: { status: FactStatus; note?: string }): string {
  return f.note ? `${text} (${f.note})` : text;
}

function estimatedQuestion(item: CostItem): string {
  switch (item) {
    case "goods":
      return "Can you confirm the exact price per box for this order?";
    case "gst":
      return "Can you confirm the GST treatment and rate on this quote?";
    case "freight":
      return "Can you confirm the exact delivery charge to my location?";
  }
}

function paymentTermFlags(
  quote: Quotation,
  goodsPaise: number | null,
  goodsStatus: FactStatus,
  flags: Flag[],
): ConditionalSaving[] {
  const pt = quote.paymentTerms;
  if (pt.status === "unknown") return [];
  const savings: ConditionalSaving[] = [];
  const t = pt.value;
  if (t.advancePercent !== undefined && t.advancePercent > 0) {
    flags.push({
      code: "ADVANCE_REQUIRED",
      field: "payment",
      severity: "info",
      message: `${t.advancePercent}% advance required (${t.description}).`,
    });
  }
  if (t.creditDays !== undefined && t.creditDays > 0) {
    flags.push({ code: "CREDIT_OFFERED", field: "payment", severity: "info", message: `${t.creditDays}-day credit offered (${t.description}).` });
  }
  if (t.cashDiscountPercent !== undefined && t.cashDiscountPercent > 0) {
    const amount = goodsPaise === null ? null : toInr(Math.round((goodsPaise * t.cashDiscountPercent) / 100));
    savings.push({
      description: `${t.cashDiscountPercent}% off the goods for cash payment`,
      amountInr: amount,
      status: amount === null ? "unknown" : worstStatus(pt.status, goodsStatus),
    });
    flags.push({
      code: "CONDITIONAL_DISCOUNT",
      field: "payment",
      severity: "info",
      message: `${t.cashDiscountPercent}% less for cash payment. Not included in the totals.`,
      askSupplier: `Is the ${t.cashDiscountPercent}% cash discount on the rate before GST, and does it need a GST invoice?`,
    });
  }
  return savings;
}

function specFlags(quote: Quotation, req: Requirement, flags: Flag[]) {
  const { ply, dimensions } = quote.spec;
  if (req.ply !== undefined) {
    if (ply.status === "unknown") {
      flags.push({
        code: "SPEC_UNCONFIRMED",
        field: "spec",
        severity: "warning",
        message: "Ply not stated in the quote.",
        askSupplier: `Is this rate for ${req.ply}-ply?`,
      });
    } else if (ply.value !== req.ply) {
      flags.push({
        code: "SPEC_MISMATCH",
        field: "spec",
        severity: "blocker",
        message: `Quoted ${ply.value}-ply, needed ${req.ply}-ply.`,
        askSupplier: `What is your rate for ${req.ply}-ply?`,
      });
    } else if (ply.status === "estimated") {
      flags.push({
        code: "SPEC_UNCONFIRMED",
        field: "spec",
        severity: "warning",
        message: `Ply read as ${ply.value} but not stated outright${ply.note ? ` (${ply.note})` : ""}.`,
        askSupplier: `Please confirm this rate is for ${req.ply}-ply.`,
      });
    }
  }
  if (req.dimensions !== undefined) {
    const want = `${req.dimensions.lengthIn}×${req.dimensions.widthIn}×${req.dimensions.heightIn} in`;
    if (dimensions.status === "unknown") {
      flags.push({
        code: "SPEC_UNCONFIRMED",
        field: "spec",
        severity: "warning",
        message: "Box size not stated in the quote.",
        askSupplier: `Is this rate for ${want} boxes?`,
      });
    } else if (!sameDimensions(dimensions.value, req.dimensions)) {
      const d = dimensions.value;
      flags.push({
        code: "SPEC_MISMATCH",
        field: "spec",
        severity: "blocker",
        message: `Quoted ${d.lengthIn}×${d.widthIn}×${d.heightIn} in, needed ${want}.`,
        askSupplier: `What is your rate for ${want}?`,
      });
    }
  }
}

function sameDimensions(a: Requirement["dimensions"] & {}, b: Requirement["dimensions"] & {}): boolean {
  const sa = [a.lengthIn, a.widthIn, a.heightIn].sort((x, y) => x - y);
  const sb = [b.lengthIn, b.widthIn, b.heightIn].sort((x, y) => x - y);
  return sa.every((v, i) => v === sb[i]);
}

function deliveryFlags(quote: Quotation, req: Requirement, flags: Flag[]) {
  const d = quote.delivery;
  if (d.status === "unknown") {
    flags.push({
      code: "DELIVERY_UNKNOWN",
      field: "delivery",
      severity: "warning",
      message: `Delivery time not stated${d.note ? ` (${d.note})` : ""}.`,
      askSupplier: "Can you confirm the stock and the delivery date?",
    });
    return;
  }
  if (d.value.kind === "dispatch") {
    flags.push({
      code: "DISPATCH_NOT_DELIVERY",
      field: "delivery",
      severity: "info",
      message: `Quote gives dispatch in ${daysText(d.value)}, not delivery. Transit time is not stated.`,
      askSupplier: "How many days from dispatch to delivery at my location?",
    });
  }
  if (req.neededWithinDays !== undefined && d.value.maxDays > req.neededWithinDays) {
    flags.push({
      code: "DELIVERY_TOO_LATE",
      field: "delivery",
      severity: "blocker",
      message: `Up to ${d.value.maxDays} days, but needed within ${req.neededWithinDays}.`,
      askSupplier: `Can you deliver within ${req.neededWithinDays} days?`,
    });
  }
}

const daysText = (d: { minDays: number; maxDays: number }) =>
  d.minDays === d.maxDays ? `${d.maxDays} days` : `${d.minDays}-${d.maxDays} days`;

function validityFlags(quote: Quotation, flags: Flag[]) {
  const v = quote.validityDays;
  if (v.status === "unknown") {
    flags.push({
      code: "VALIDITY_UNKNOWN",
      field: "validity",
      severity: "info",
      message: "Quote validity not stated.",
      askSupplier: "How long is this rate valid?",
    });
  } else if (v.value <= SHORT_VALIDITY_DAYS) {
    flags.push({
      code: "SHORT_VALIDITY",
      field: "validity",
      severity: "warning",
      message: `Quote valid for only ${v.value} days.`,
    });
  }
}
