import type { Ambiguity, Conflict, EstimateBasis, QuotationFields } from "../schema";
import type { Location, TextContext } from "./text";

export type ValidationIssueCode =
  | "MISSING_SOURCE"
  | "SOURCE_NOT_IN_TEXT"
  | "NUMBER_NOT_IN_SOURCE"
  | "NOT_A_SPEC"
  | "FROM_CONDITIONAL_OFFER"
  | "CONTRADICTS_TEXT"
  | "UNSUPPORTED_READING"
  | "READING_STATED_IN_TEXT"
  | "BASIS_NOT_STATED"
  | "OFFER_NOT_IN_TEXT"
  | "CONDITION_NOT_IN_TEXT"
  | "HEDGED_WORDING"
  | "CONDITIONAL_TERMS"
  | "CONFLICTING_STATEMENTS"
  | "AMBIGUITY_NOT_IN_TEXT"
  | "CONFLICT_NOT_IN_TEXT"
  | "SUPPLIER_NAME_NOT_IN_TEXT"
  // A revision's "replaces the earlier quote" or "withdrawn" words, not found in the message.
  | "REVISION_WORDS_NOT_IN_TEXT"
  // Raised while mapping the flat model output to the domain schema (rule "mapping").
  | "MODEL_VALUE_MISSING"
  | "MODEL_VALUE_WITHOUT_STATUS"
  | "MODEL_VALUE_OUT_OF_RANGE"
  | "MODEL_FIELD_IGNORED"
  | "MODEL_FORMAT_FIXED";

export interface ValidationIssue {
  code: ValidationIssueCode;
  /** Which rule raised it. */
  rule: string;
  /** Field path, e.g. "gst" or "pricing.weightPerBoxKg". */
  path: string;
  message: string;
  /** What the model had put there before the rule changed it. */
  discarded?: unknown;
}

export type AnyFact =
  | { status: "confirmed"; value: unknown; source?: string }
  | { status: "estimated"; value: unknown; source?: string; basis: EstimateBasis; note: string }
  | { status: "unknown"; note?: string };

export type KnownFact = Exclude<AnyFact, { status: "unknown" }>;

export interface FactCheck {
  path: string;
  fact: KnownFact;
  /** Normalized `fact.source`. Rules after `provenance` can rely on it being in the text. */
  source: string;
  where: Location | undefined;
  ctx: TextContext;
  /** The whole draft, read-only, for rules that compare fields. */
  quotation: QuotationFields;
}

/** What a fact rule decided. `fact` replaces the current fact; an unknown fact stops later rules. */
export interface FactOutcome {
  fact?: AnyFact;
  issues?: Omit<ValidationIssue, "rule">[];
}

/** Checks one fact. Rules run in order; each sees the previous rule's result. */
export interface FactRule {
  id: string;
  appliesTo(path: string): boolean;
  check(input: FactCheck): FactOutcome;
}

/** Checks the whole quote against the whole text. May edit `quotation` in place. */
export interface QuoteRule {
  id: string;
  check(quotation: QuotationFields, ctx: TextContext): {
    issues?: Omit<ValidationIssue, "rule">[];
    ambiguities?: Ambiguity[];
    conflicts?: Conflict[];
  };
}

/** The facts of one price, in checking order: the basis rule reads the quantity checked before it. */
export const PRICE_PARTS = ["amountInr", "forQuantity", "weightPerBoxKg", "basis"] as const;
const priceParts = (prefix: string) => PRICE_PARTS.map((p) => `${prefix}.${p}`);

/** True for the facts of the main price or of an offer's price. */
export const isPricePath = (path: string, part?: (typeof PRICE_PARTS)[number]) =>
  /^(pricing|otherOffers\.\d+\.price)\.\w+$/.test(path) && (!part || path.endsWith(`.${part}`));
/** True for the facts of an alternative offer. */
export const isOfferPath = (path: string) => path.startsWith("otherOffers.");

export const FACT_PATHS = [
  "spec.ply",
  "spec.dimensions",
  "quotedQuantity",
  ...priceParts("pricing"),
  "gst",
  "freight",
  "moq",
  "delivery",
  "paymentTerms",
  "validityDays",
];

/** Every fact of a quotation: the fixed ones, then each offer's price facts. */
export function factPaths(quotation: { otherOffers: { price?: unknown }[] }): string[] {
  return [...FACT_PATHS, ...quotation.otherOffers.flatMap((o, i) => (o.price ? priceParts(`otherOffers.${i}.price`) : []))];
}

type Mutable = Record<string, unknown>;

export function getPath(obj: object, path: string): unknown {
  return path.split(".").reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Mutable)[k] : undefined), obj);
}

export function setPath(obj: object, path: string, value: unknown) {
  const keys = path.split(".");
  const last = keys.pop()!;
  const parent = keys.reduce<Mutable>((o, k) => o[k] as Mutable, obj as Mutable);
  parent[last] = value;
}

/** Replace a fact with unknown, keeping why. */
export function unknownBecause(note: string): AnyFact {
  return { status: "unknown", note };
}

/** Downgrade a confirmed fact; leaves an estimated one as it is. */
export function downgrade(fact: KnownFact, basis: EstimateBasis, note: string): KnownFact {
  if (fact.status === "estimated") return fact;
  return { status: "estimated", value: fact.value, source: fact.source, basis, note };
}
