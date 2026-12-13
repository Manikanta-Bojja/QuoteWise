/**
 * The smoke procedure, shared by the LIVE smoke test and the mocked guard test
 * (`tests/smoke-guard.test.ts`), so the guard checks exactly what the live test runs.
 *
 * - One attempt only (`SINGLE_ATTEMPT`): no retry on any error.
 * - The request is cancelled after 240 s (`DEFAULT_REQUEST_TIMEOUT_MS`) if Google does not answer.
 * - "request_started" is logged before the request; the response / error / timeout as it happens,
 *   before anything is parsed.
 * - `checkSmoke` lists every problem at once (domain values AND the raw key names), so one
 *   call tells us everything; nothing needs calling again to see the next failure.
 */
import { type ExtractionResult, extractQuotation } from "../../agent/lib/quote/extract";
import { rawRecorder, SINGLE_ATTEMPT, save } from "./live-setup";

export const SMOKE_TEXT = "Bhai 3 ply 10x8x4 ka rate 13 rupaye per piece, GST alag se lagega. Agar 1000 lo toh 12. Delivery 5 din mein.";

/** Keys renamed after live run 1; the raw reply must use the new ones, not the old. */
export const NEW_KEYS = ["weight", "size", "delivery", "validity"] as const;
export const OLD_KEYS = ["weight_kg", "size_l", "size_w", "size_h", "delivery_kind", "validity_days"] as const;

export async function runSmoke(options: { resultsDir?: string; outputMode?: "json" | "schema"; requestTimeoutMs?: number } = {}) {
  const raw = rawRecorder("smoke", options.resultsDir);
  const result = await extractQuotation(SMOKE_TEXT, {
    supplierName: "Test Supplier",
    outputMode: options.outputMode,
    retry: SINGLE_ATTEMPT,
    requestTimeoutMs: options.requestTimeoutMs, // tests shorten it; live uses the 240 s default
    onModelEvent: raw.record,
  });
  save("smoke", result, options.resultsDir);
  return { result, rawFile: raw.file };
}

/** Every problem with a smoke result; empty means it passed. */
export function checkSmoke(result: ExtractionResult, rawText: string | undefined): string[] {
  const problems: string[] = [];

  // 1. The raw reply's key names (checked even when extraction failed later).
  let reply: unknown;
  try {
    reply = rawText === undefined ? undefined : JSON.parse(rawText);
  } catch {
    problems.push("raw reply is not JSON");
  }
  if (Array.isArray(reply) && reply.length === 1) {
    problems.push("raw reply was wrapped in a one-element array");
    reply = reply[0];
  }
  if (reply && typeof reply === "object" && !Array.isArray(reply)) {
    const r = reply as Record<string, unknown>;
    for (const k of NEW_KEYS) if (!(k in r)) problems.push(`raw reply lacks key "${k}"`);
    for (const k of OLD_KEYS) if (k in r) problems.push(`raw reply uses old key "${k}"`);
    for (const k of NEW_KEYS) for (const s of ["_status", "_src", "_note"]) if (!(`${k}${s}` in r)) problems.push(`raw reply lacks key "${k}${s}"`);
    if (typeof r.size !== "string" || !/^\s*10\s*[x×*]\s*8\s*[x×*]\s*4\b/i.test(r.size)) problems.push(`raw "size" is ${JSON.stringify(r.size)}, expected "10x8x4"`);
    if (r.delivery !== "delivery") problems.push(`raw "delivery" is ${JSON.stringify(r.delivery)}, expected "delivery"`);
    if (r.weight !== null) problems.push(`raw "weight" is ${JSON.stringify(r.weight)}, expected null (not stated)`);
    if (r.validity !== null) problems.push(`raw "validity" is ${JSON.stringify(r.validity)}, expected null (not stated)`);
    if (typeof r.price_condition !== "string") problems.push(`raw reply lacks key "price_condition"`);
    if (!Array.isArray(r.other_offers) || r.other_offers.some((o) => typeof o !== "object")) problems.push(`raw "other_offers" is ${JSON.stringify(r.other_offers)}, expected a list of objects`);
  } else if (rawText !== undefined) {
    problems.push("raw reply is not a JSON object");
  } else {
    problems.push("no raw reply");
  }

  // 2. The extracted quotation.
  if (!result.ok) {
    problems.push(`extraction failed: ${result.stage}: ${result.message}`);
    return problems;
  }
  const q = result.quotation;
  const expectFact = (label: string, actual: unknown, want: Record<string, unknown>) => {
    const a = actual as Record<string, unknown>;
    for (const [k, v] of Object.entries(want)) {
      if (JSON.stringify(a?.[k]) !== JSON.stringify(v)) problems.push(`${label}.${k} is ${JSON.stringify(a?.[k])}, expected ${JSON.stringify(v)}`);
    }
  };
  // The figure and its basis are separate facts; "13 rupaye per piece" states both.
  expectFact("pricing.amountInr", q.pricing.amountInr, { status: "confirmed", value: 13 });
  expectFact("pricing.basis", q.pricing.basis, { status: "confirmed", value: "per_piece" });
  if (q.pricing.condition) problems.push(`main price has a condition "${q.pricing.condition}", expected none`);
  expectFact("gst", q.gst, { value: { mode: "exclusive" } });
  expectFact("spec.ply", q.spec.ply, { status: "confirmed", value: 3 });
  expectFact("spec.dimensions", q.spec.dimensions, { status: "confirmed", value: { lengthIn: 10, widthIn: 8, heightIn: 4 } });
  expectFact("delivery", q.delivery, { value: { kind: "delivery", minDays: 5, maxDays: 5 } });
  expectFact("validityDays", q.validityDays, { status: "unknown" });
  expectFact("freight", q.freight, { status: "unknown" });
  // The ₹12 for 1000 is an alternative with its own condition, never the main price.
  const offer = q.otherOffers.find((o) => o.wording.includes("12"));
  if (!offer) problems.push(`otherOffers ${JSON.stringify(q.otherOffers)} lacks the conditional ₹12 offer`);
  else {
    if (!offer.condition) problems.push(`the ₹12 offer has no condition: ${JSON.stringify(offer)}`);
    if (offer.price && offer.price.amountInr.status !== "unknown" && offer.price.amountInr.value !== 12) problems.push(`the offer's figure is ${offer.price.amountInr.value}, expected 12`);
  }
  return problems;
}
