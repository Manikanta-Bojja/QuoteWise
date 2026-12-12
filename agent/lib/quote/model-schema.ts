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

const num = (d: string) => z.number().nullable().describe(`${d}; null if not stated`);
const status = modelStatusSchema;
const src = z.string().describe('supplier\'s exact words, verbatim; "" if missing');
const note = z.string().describe('why approx/interpreted, or what is missing; "" if stated');
const fact = <K extends string, V extends z.ZodType>(name: K, value: V) =>
  ({ [name]: value, [`${name}_status`]: status, [`${name}_src`]: src, [`${name}_note`]: note }) as
    { [P in K]: V } & { [P in `${K}_status`]: typeof status } & { [P in `${K}_src` | `${K}_note`]: typeof src };

export const modelQuoteSchema = z.object({
  supplier: z.string().describe('supplier name as written; "" if not in the text'),
  price_basis: z.enum(["per_piece", "per_kg", "lump_sum", "missing"]),
  ...fact("price", num("rupees per piece, per kg, or the lump-sum total")),
  price_qty: num("quantity a lump-sum total covers"),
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
  other_offers: z.array(z.string()).describe("conditional or alternative offers, in the supplier's words"),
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

const PLAIN_NUMBER = /^\s*-?\d+(?:\.\d+)?\s*$/;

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
}

/**
 * Brings a raw model reply into the flat schema's shape before the Zod check. Every change is
 * reported, and none supplies a value: anything absent or unreadable becomes "not stated".
 * - a reply wrapped in a one-element array (`[{...}]`) → the object inside;
 * - a number written as a plain numeric string ("3") → 3;
 * - text where a number belongs ("3 ply", "approx 900") → null (not a guessed number);
 * - a single string where a list of strings belongs → [string]; "" → [];
 * - a list item that is malformed → dropped;
 * - a key that is absent or has a wrong type / enum value → "not stated";
 * - keys the schema does not have → dropped.
 * Whether a remaining value is right is decided later, against the supplier's words.
 */
export function prepareModelReply(raw: unknown): PreparedReply {
  const fixes: PreparedReply["fixes"] = [];
  const replaced: string[] = [];
  let obj = raw;
  if (Array.isArray(obj) && obj.length === 1 && isRecord(obj[0])) {
    obj = obj[0];
    fixes.push({ key: "(reply)", message: "reply was a one-element array; used the object inside" });
  }
  if (!isRecord(obj)) return { value: obj, fixes, replaced };

  const out: Record<string, unknown> = {};
  for (const [key, schema] of Object.entries(SHAPE)) {
    let v = obj[key];
    if (schema instanceof z.ZodNullable && typeof v === "string") {
      const fixed = PLAIN_NUMBER.test(v) ? Number(v) : null;
      fixes.push({ key, message: `${JSON.stringify(v)} → ${fixed}${fixed === null && v.trim() ? " (not a plain number; treated as not stated)" : ""}` });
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
      if (Array.isArray(v)) {
        const element = schema.element as z.ZodType;
        const kept = v.filter((item) => element.safeParse(item).success);
        if (kept.length < v.length) fixes.push({ key, message: `dropped ${v.length - kept.length} malformed item(s): ${JSON.stringify(v.filter((i) => !kept.includes(i)))}` });
        v = kept;
      }
    }
    if (!schema.safeParse(v).success) {
      const fallback = notStated(schema);
      fixes.push({ key, message: v === undefined ? "absent; treated as not stated" : `invalid ${JSON.stringify(v)}; treated as not stated` });
      replaced.push(key);
      v = fallback;
    }
    out[key] = v;
  }
  const extra = Object.keys(obj).filter((k) => !(k in SHAPE));
  if (extra.length) fixes.push({ key: "(extra keys)", message: `dropped keys not in the schema: ${extra.join(", ")}` });
  return { value: out as Partial<Record<keyof Shape, unknown>>, fixes, replaced };
}

/** More than this share of keys absent/invalid means the reply did not follow the format at all. */
export const MAX_REPLACED_SHARE = 0.5;
export const MODEL_KEY_COUNT = Object.keys(SHAPE).length;

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}
