/**
 * What the extraction MODEL fills in. Deliberately separate from the domain schema in `schema.ts`.
 *
 * The domain schema (nested discriminated unions, numeric constraints) is the right shape for
 * our code, but Google rejected it as a response schema for Gemma 4 ("too many states for
 * serving"). This schema is flat: one level of fields, plain strings / nullable numbers, a few
 * short enums, no numeric limits, no defaults. Range checks and the confirmed / estimated /
 * unknown structure are applied locally in `map-model-output.ts`.
 *
 * Naming rule: every fact `<x>` has exactly one value key named `<x>` plus `<x>_status`,
 * `<x>_src` (supplier's exact words) and `<x>_note`. Gemma copied the "_status" pattern onto
 * any value key that broke this rule (weight_kg → weight_kg_status), so the rule is strict.
 * A few facts also have plain detail keys (gst_rate, days_min, …) with no status of their own.
 * Missing is explicit: status "missing" and value null / "missing" / "". It is never 0.
 */
import { z } from "zod";

/** How sure the supplier's words make the value. */
export const modelStatusSchema = z.enum(["stated", "approx", "interpreted", "missing"]);
export type ModelStatus = z.infer<typeof modelStatusSchema>;

/** Terms a revision can withdraw. `offers`: the alternative offers. */
export const WITHDRAWABLE_FIELDS = ["price", "gst", "freight", "moq", "delivery", "payment", "validity", "ply", "size", "qty", "offers"] as const;
export type WithdrawableField = (typeof WITHDRAWABLE_FIELDS)[number];

/** Keys added after the first live runs. Absent in a reply: "none", silently, and not counted as replaced. */
export const OPTIONAL_KEYS = new Set(["replacement_words", "withdrawn"]);

const num = (d: string) => z.number().nullable().describe(`${d}; null if not stated`);
const status = modelStatusSchema;
const src = z.string().describe('supplier\'s exact words, verbatim; "" if missing');
const note = z.string().describe('why approx/interpreted, or what is missing; "" if stated');
const fact = <K extends string, V extends z.ZodType>(name: K, value: V) =>
  ({ [name]: value, [`${name}_status`]: status, [`${name}_src`]: src, [`${name}_note`]: note }) as
    { [P in K]: V } & { [P in `${K}_status`]: typeof status } & { [P in `${K}_src` | `${K}_note`]: typeof src };

export const modelQuoteSchema = z.object({
  supplier: z.string().describe('supplier name as written; "" if not in the text'),
  price_basis: z.enum(["per_piece", "per_kg", "lump_sum", "missing"]).describe('only if the words say it; else "missing"'),
  ...fact("price", num("the main price figure as written, whatever its unit")),
  price_qty: num("quantity a lump-sum total covers"),
  price_condition: z.string().describe('words limiting when the main price applies; "" if unconditional'),
  ...fact("weight", num("kg per box, for per_kg pricing")),
  ...fact("ply", num("ply of the quoted box")),
  ...fact("size", z.string().describe('box size in inches as "LxWxH", e.g. "10x8x4"; "" if not stated')),
  ...fact("qty", num("quantity quoted for")),
  ...fact("moq", num("minimum order quantity")),
  ...fact("gst", z.enum(["included", "extra", "missing"])),
  gst_rate: num("GST percent, only if written"),
  ...fact("freight", z.enum(["included", "extra", "missing"]).describe("included = included or free; extra = charged")),
  freight_amount: num("freight rupees for the whole order, only if written"),
  ...fact("delivery", z.enum(["delivery", "dispatch", "missing"]).describe("dispatch = leaves the supplier; delivery = arrives")),
  days_min: num("fewest days"),
  days_max: num("most days"),
  ...fact("payment", z.string().describe('payment terms in plain words; "" if not stated')),
  advance_pct: num("advance percent, only if written"),
  credit_days: num("credit days, only if written"),
  cash_discount_pct: num("cash discount percent, only if written"),
  ...fact("validity", num("days the quote is valid")),
  inclusions: z.array(z.string()).describe("extras included in the price, e.g. printing"),
  other_offers: z
    .array(
      z.object({
        words: z.string().describe("the offer, supplier's exact words"),
        condition: z.string().describe('words saying when it applies; "" if none'),
        price: num("the offer's price figure"),
        price_basis: z.enum(["per_piece", "per_kg", "lump_sum", "missing"]),
        price_qty: num("quantity a lump-sum offer covers"),
      }),
    )
    .describe("alternative or conditional offers, separate from the main price"),
  unclear: z
    .array(
      z.object({
        field: z.string(),
        kind: z.enum(["approximate", "vague", "conditional"]),
        words: z.string().describe("supplier's exact words"),
        question: z.string(),
      }),
    )
    .describe("vague, approximate or conditional phrases"),
  conflicts: z
    .array(
      z.object({
        field: z.string(),
        statements: z.array(z.string()).describe("each contradicting statement, verbatim"),
        question: z.string(),
      }),
    )
    .describe("statements in the quote that contradict each other"),
  // Revisions of an earlier quotation. Optional: older replies without them are read as "none".
  replacement_words: z
    .string()
    .optional()
    .describe('only if this message says it replaces or cancels the earlier quotation as a whole: those exact words; else ""'),
  withdrawn: z
    .array(
      z.object({
        field: z.enum(WITHDRAWABLE_FIELDS),
        words: z.string().describe("supplier's exact words withdrawing it or making it unclear"),
      }),
    )
    .optional()
    .describe("earlier terms this message withdraws or makes unclear; [] if none"),
});

export type ModelQuote = z.infer<typeof modelQuoteSchema>;

type Shape = typeof modelQuoteSchema.shape;
const SHAPE = modelQuoteSchema.shape as Record<string, z.ZodType>;

/** Every key with its expected form, one per line, for the prompt. Generated, so it never drifts. */
export function modelKeyList(): string {
  return Object.entries(SHAPE)
    .map(([k, s]) => `"${k}": ${describeType(s)}`)
    .join("\n");
}

function describeType(s: z.ZodType): string {
  if (s instanceof z.ZodOptional) {
    const inner = s.unwrap() as z.ZodType;
    return describeType(s.description ? inner.describe(s.description) : inner);
  }
  const d = s.description ? ` (${s.description})` : "";
  if (s instanceof z.ZodEnum) return `${s.options.map((o) => `"${o}"`).join(" | ")}${d}`;
  if (s instanceof z.ZodNullable) return `number or null${d}`;
  if (s instanceof z.ZodString) return `string${d}`;
  if (s instanceof z.ZodArray) {
    const item = s.element;
    if (item instanceof z.ZodObject) {
      const fields = Object.entries(item.shape as Record<string, z.ZodType>).map(([k, v]) => `"${k}": ${describeType(v).replace(/ \(.*\)$/, "")}`);
      return `[{${fields.join(", ")}}]${d}`;
    }
    return `[string]${d}`;
  }
  return "value";
}

/**
 * Text the model may put where a number belongs, read only when it is ONE number with a unit
 * that fits the key ("3 ply" for ply, "₹2,400" for price, "18%" for a percent). Anything else
 * ("approx 900", "4-5", "3 or 5 ply", "missing") is not read: the key becomes not stated.
 * Whether the number is right is still checked against the supplier's words in `validation/`.
 */
const NUMBER = String.raw`(\d{1,3}(?:,\d{2,3})+|\d+)(?:\.(\d+))?`;
const RUPEES = String.raw`(?:₹|rs\.?|inr|rupees?|rupaye)?`;
const unit = (prefix: string, suffix: string) => new RegExp(String.raw`^\s*${prefix}\s*${NUMBER}\s*${suffix}\s*$`, "i");
const DAYS = String.raw`(?:days?|din)?`;
const PLAIN = unit("", "");
const NUMBER_TEXT: Record<string, RegExp> = {
  price: unit(RUPEES, String.raw`(?:\/-)?`),
  freight_amount: unit(RUPEES, String.raw`(?:\/-)?`),
  ply: unit("", String.raw`(?:-?\s*ply)?`),
  weight: unit("", String.raw`(?:kg|kgs)?`),
  gst_rate: unit("", "%?"),
  advance_pct: unit("", "%?"),
  cash_discount_pct: unit("", "%?"),
  days_min: unit("", DAYS),
  days_max: unit("", DAYS),
  credit_days: unit("", DAYS),
  validity: unit("", DAYS),
  qty: unit("", String.raw`(?:pcs|pieces?|boxes|box|nos?)?`),
  moq: unit("", String.raw`(?:pcs|pieces?|boxes|box|nos?)?`),
  price_qty: unit("", String.raw`(?:pcs|pieces?|boxes|box|nos?)?`),
};

/** Reads `v` as one number with a unit that fits `key`; null when it is anything else. */
export function readNumberText(key: string, v: string): number | null {
  const m = (NUMBER_TEXT[key] ?? PLAIN).exec(v);
  if (!m) return null;
  return Number(`${m[1]!.replace(/,/g, "")}${m[2] ? `.${m[2]}` : ""}`);
}

/**
 * Key names the model was asked for in live run 1 (before the naming rule), and how they map to
 * today's keys. Only these exact names are accepted; nothing else is guessed from a key name.
 */
const LEGACY_KEYS: Record<string, string> = { weight_kg: "weight", delivery_kind: "delivery", validity_days: "validity" };
const SIZE_PARTS = ["size_l", "size_w", "size_h"] as const;
const FACT_SUFFIXES = ["_status", "_src", "_note"] as const;

/** What a key holds when the model left it out or filled it badly: always "not stated". */
function notStated(s: z.ZodType): unknown {
  if (s instanceof z.ZodEnum) return "missing";
  if (s instanceof z.ZodNullable) return null;
  if (s instanceof z.ZodString) return "";
  return [];
}

export interface PreparedReply {
  value: Partial<ModelQuote> | unknown;
  /** One line per change, for the issue list. */
  fixes: { key: string; message: string }[];
  /** Keys that were absent or invalid (replaced by "not stated"). */
  replaced: string[];
  /** Set when the reply cannot be used at all (e.g. an array of several quotations). */
  rejected?: string;
}

/**
 * Brings a raw model reply into the flat schema's shape before the Zod check. Every change is
 * reported, and none supplies a value: anything absent, unreadable or inconsistent becomes
 * "not stated", field by field. All cases below were seen in real Gemma 4 replies.
 * - A one-element array (`[{...}]`) → the object inside. Any other array (several quotations,
 *   or none) is rejected: we never pick one.
 * - Legacy key names from live run 1 (`weight_kg`, `delivery_kind`, `validity_days`, and size as
 *   `size_l`/`size_w`/`size_h`) → today's keys, with their `_status`/`_src`/`_note`. A per-part
 *   size status/source must agree across all three parts, else the size is not stated. If the
 *   current key is also present with a different value, the field is not stated.
 * - Text where a number belongs: read only if it is one number with a fitting unit ("3 ply" → 3,
 *   "₹2,400" → 2400); otherwise null ("missing", "approx 900", "4-5").
 * - A single string where a list of strings belongs → [string]; "" → [].
 * - An `unclear` item with an invalid kind keeps its wording, as kind "vague" (the domain's
 *   default); other malformed list items are dropped.
 * - A key that is absent, or has a wrong type / enum value (`price_basis: "interpreted"`) → not stated.
 * - Keys the schema does not have (`price_basis_status`, `gst_rate_src`, …) → dropped.
 * Whether a remaining value is right is decided later, against the supplier's words.
 */
export function prepareModelReply(raw: unknown): PreparedReply {
  const fixes: PreparedReply["fixes"] = [];
  const replaced: string[] = [];
  let obj = raw;
  if (Array.isArray(obj)) {
    if (obj.length === 1 && isRecord(obj[0])) {
      obj = obj[0];
      fixes.push({ key: "(reply)", message: "reply was a one-element array; used the object inside" });
    } else {
      return { value: raw, fixes, replaced, rejected: `reply is an array of ${obj.length} items, not one quotation; not choosing one` };
    }
  }
  if (!isRecord(obj)) return { value: obj, fixes, replaced, rejected: "reply is not a JSON object" };
  const input: Record<string, unknown> = { ...obj };
  const consumed = new Set<string>();

  // Legacy names → current names, only where the current key is absent or agrees.
  const adopt = (from: string, to: string, value: unknown) => {
    consumed.add(from);
    if (value === undefined) return;
    if (to in obj && JSON.stringify(obj[to]) !== JSON.stringify(value)) {
      input[to] = undefined; // contradictory: neither is used
      fixes.push({ key: to, message: `"${from}" (${JSON.stringify(value)}) and "${to}" (${JSON.stringify(obj[to])}) disagree; treated as not stated` });
      return;
    }
    if (!(to in obj)) {
      input[to] = value;
      fixes.push({ key: to, message: `read from legacy key "${from}"` });
    }
  };
  for (const [old, now] of Object.entries(LEGACY_KEYS)) {
    if (!(old in obj) && !FACT_SUFFIXES.some((s) => `${old}${s}` in obj)) continue;
    adopt(old, now, obj[old]);
    for (const s of FACT_SUFFIXES) adopt(`${old}${s}`, `${now}${s}`, obj[`${old}${s}`]);
  }
  if (SIZE_PARTS.some((p) => p in obj || `${p}_status` in obj)) {
    const parts = SIZE_PARTS.map((p) => obj[p]);
    for (const p of SIZE_PARTS) consumed.add(p);
    if (parts.some((v) => v !== undefined && v !== null)) {
      // All three sides as plain numbers, or no size at all: a partial size is not a size.
      const sides = parts.map((v) => (typeof v === "number" ? v : typeof v === "string" ? readNumberText("size_side", v) : null));
      adopt("size_l", "size", sides.every((n) => typeof n === "number" && n > 0) ? `${sides[0]}x${sides[1]}x${sides[2]}` : "");
    }
    for (const s of FACT_SUFFIXES) {
      const values = SIZE_PARTS.map((p) => obj[`${p}${s}`]);
      SIZE_PARTS.forEach((p) => consumed.add(`${p}${s}`));
      if (values.every((v) => v === undefined)) continue;
      if (values.every((v) => JSON.stringify(v) === JSON.stringify(values[0]))) {
        adopt(`size_l${s}`, `size${s}`, values[0]);
      } else {
        // Disagreeing (or partly absent) per-part statuses / sources: the size is not stated.
        input[`size${s}`] = s === "_status" ? "missing" : "";
        fixes.push({ key: `size${s}`, message: `per-part values disagree (${values.map((v) => JSON.stringify(v) ?? "absent").join(", ")}); treated as not stated` });
      }
    }
  }

  const out: Record<string, unknown> = {};
  for (const [key, declared] of Object.entries(SHAPE)) {
    const schema = declared instanceof z.ZodOptional ? (declared.unwrap() as z.ZodType) : declared;
    let v = input[key];
    if (schema instanceof z.ZodNullable && typeof v === "string") {
      const fixed = readNumberText(key, v);
      fixes.push({ key, message: `${JSON.stringify(v)} → ${fixed}${fixed === null && v.trim() ? " (not one number with a fitting unit; treated as not stated)" : ""}` });
      v = fixed;
    }
    if (schema instanceof z.ZodArray) {
      if (typeof v === "string" && schema.element instanceof z.ZodString) {
        const fixed = v.trim() ? [v] : [];
        fixes.push({ key, message: `${JSON.stringify(v)} → ${JSON.stringify(fixed)}` });
        v = fixed;
      } else if (v === "") {
        fixes.push({ key, message: `"" → []` });
        v = [];
      }
      if (Array.isArray(v) && key === "unclear") v = v.map((item) => fixUnclearKind(item, fixes));
      if (Array.isArray(v) && key === "other_offers") v = v.map((item) => offerFromText(item, fixes));
      if (Array.isArray(v)) {
        const element = schema.element as z.ZodType;
        const kept = v.filter((item) => element.safeParse(item).success);
        if (kept.length < v.length) fixes.push({ key, message: `dropped ${v.length - kept.length} malformed item(s): ${JSON.stringify(v.filter((i) => !kept.includes(i)))}` });
        v = kept;
      }
    }
    if (v === undefined && OPTIONAL_KEYS.has(key)) {
      out[key] = notStated(schema);
      continue;
    }
    if (!schema.safeParse(v).success) {
      const fallback = notStated(schema);
      fixes.push({ key, message: v === undefined ? "absent; treated as not stated" : `invalid ${JSON.stringify(v)}; treated as not stated` });
      replaced.push(key);
      v = fallback;
    }
    out[key] = v;
  }
  const extra = Object.keys(obj).filter((k) => !(k in SHAPE) && !consumed.has(k));
  if (extra.length) fixes.push({ key: "(extra keys)", message: `dropped keys not in the schema: ${extra.join(", ")}` });
  return { value: out as Partial<Record<keyof Shape, unknown>>, fixes, replaced };
}

/** An offer given as plain text (the earlier format) keeps its words; nothing else is read from it. */
function offerFromText(item: unknown, fixes: PreparedReply["fixes"]): unknown {
  if (typeof item !== "string") return item;
  if (!item.trim()) return item; // dropped as malformed below
  fixes.push({ key: "other_offers", message: `offer as plain text ${JSON.stringify(item)}; kept as its words, with no price, basis or condition read from it` });
  return { words: item, condition: "", price: null, price_basis: "missing", price_qty: null };
}

const UNCLEAR_KINDS = ["approximate", "vague", "conditional"];

/** An `unclear` item whose kind is not one of ours keeps its wording as "vague". */
function fixUnclearKind(item: unknown, fixes: PreparedReply["fixes"]): unknown {
  if (!isRecord(item) || UNCLEAR_KINDS.includes(item.kind as string)) return item;
  if (typeof item.words !== "string" || typeof item.question !== "string") return item;
  fixes.push({ key: "unclear", message: `kind ${JSON.stringify(item.kind)} is not approximate/vague/conditional; kept as "vague": ${JSON.stringify(item.words)}` });
  return { ...item, kind: "vague" };
}

/** More than this share of keys absent/invalid means the reply did not follow the format at all. */
export const MAX_REPLACED_SHARE = 0.5;
export const MODEL_KEY_COUNT = Object.keys(SHAPE).length;

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}
