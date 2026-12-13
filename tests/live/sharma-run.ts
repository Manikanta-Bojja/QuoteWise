/**
 * The single-request Sharma check of the price model, shared by the LIVE test
 * (`sharma.live.test.ts`) and the mocked guard (`tests/sharma-guard.test.ts`), so the guard
 * checks exactly what the live test runs.
 *
 * - One attempt only (`SINGLE_ATTEMPT`): no retry on any error. 240 s request timeout.
 * - "request_started", then the response / error / timeout, go to the raw log as they happen.
 * - The extraction result, landed cost and questions are saved to
 *   tests/live/.results/sharma.json (gitignored).
 * - `checkSharma` lists every problem at once, each field checked against the quote's words.
 */
import { clarificationQuestions } from "../../agent/lib/quote/clarify";
import { extractQuotation } from "../../agent/lib/quote/extract";
import { calculateLandedCost } from "../../agent/lib/quote/landed-cost";
import type { Quotation } from "../../agent/lib/quote/schema";
import { normalize } from "../../agent/lib/quote/validation";
import { challengeQuoteTexts } from "../fixtures/challenge-quote-texts";
import { meenaRequirement } from "../fixtures/challenge-quotes";
import { rawRecorder, SINGLE_ATTEMPT, save } from "./live-setup";

const input = challengeQuoteTexts.find((t) => t.supplierName === "Sharma Traders")!;
export const SHARMA_TEXT = input.text;

export async function runSharma(options: { resultsDir?: string; requestTimeoutMs?: number } = {}) {
  const raw = rawRecorder("sharma", options.resultsDir);
  const result = await extractQuotation(SHARMA_TEXT, {
    supplierName: input.supplierName,
    channel: input.channel,
    retry: SINGLE_ATTEMPT,
    requestTimeoutMs: options.requestTimeoutMs,
    onModelEvent: raw.record,
  });
  const cost = result.ok ? calculateLandedCost(result.quotation as Quotation, meenaRequirement) : undefined;
  const questions = result.ok && cost ? clarificationQuestions(result.quotation, cost) : undefined;
  save("sharma", { result, cost, questions }, options.resultsDir);
  return { result, cost, questions, rawFile: raw.file };
}

/** Every problem with the result; empty means every expected behaviour held. */
export function checkSharma(out: Awaited<ReturnType<typeof runSharma>>): string[] {
  const problems: string[] = [];
  const { result, cost, questions } = out;
  if (!result.ok) return [`extraction failed: ${result.stage}: ${result.message}`];
  const q = result.quotation;
  const inText = (s: string | undefined) => !!s && normalize(SHARMA_TEXT).includes(normalize(s));
  const p = q.pricing;

  // 1. ₹12 kept as an explicitly stated amount, cited from the supplier's words.
  if (p.amountInr.status === "unknown") problems.push(`1. amount unknown (${p.amountInr.note ?? "no note"}), expected ₹12`);
  else {
    if (p.amountInr.value !== 12) problems.push(`1. amount is ${p.amountInr.value}, expected 12`);
    if (p.amountInr.status !== "confirmed") problems.push(`1. amount is ${p.amountInr.status}/${p.amountInr.basis} ("${p.amountInr.note}"), expected confirmed (stated)`);
    if (!inText(p.amountInr.source) || !p.amountInr.source?.includes("12")) problems.push(`1. amount source "${p.amountInr.source}" is not the supplier's ₹12 wording`);
  }
  // 2. Basis unknown.
  if (p.basis.status !== "unknown") problems.push(`2. basis is ${p.basis.status} ${JSON.stringify(p.basis.value)}, expected unknown`);
  if (p.condition) problems.push(`2. main price has condition "${p.condition}", expected none`);

  // 3–4. The 5-ply ₹19 option kept separately, its unit not assumed.
  const offer = q.otherOffers.find((o) => o.wording.includes("19"));
  if (!offer) problems.push(`3. no offer with ₹19: ${JSON.stringify(q.otherOffers)}`);
  else {
    if (!inText(offer.wording)) problems.push(`3. offer wording "${offer.wording}" is not in the quote`);
    if (!offer.condition || !/5.?ply/i.test(offer.condition)) problems.push(`3. offer condition is ${JSON.stringify(offer.condition)}, expected the 5-ply condition`);
    if (offer.price) {
      if (offer.price.amountInr.status !== "unknown" && offer.price.amountInr.value !== 19) problems.push(`3. offer figure is ${offer.price.amountInr.value}, expected 19`);
      if (offer.price.basis.status !== "unknown") problems.push(`4. offer basis is ${JSON.stringify(offer.price.basis.value)}, expected unknown`);
    } else problems.push("3. offer has no price (the ₹19 figure was not kept as a figure)");
  }
  if (q.spec.ply.status !== "unknown") problems.push(`3. main ply is ${q.spec.ply.value}, expected unknown (5-ply belongs to the offer)`);

  // 5. 2% cash discount, with its condition (cash payment).
  const pay = q.paymentTerms;
  if (pay.status === "unknown") problems.push("5. payment terms unknown, expected the 2% cash discount");
  else {
    if (pay.value.cashDiscountPercent !== 2) problems.push(`5. cash discount is ${pay.value.cashDiscountPercent}, expected 2`);
    if (!/cash/i.test(`${pay.source} ${pay.value.description}`)) problems.push(`5. payment "${pay.value.description}" / "${pay.source}" does not keep the cash condition`);
    if (!inText(pay.source)) problems.push(`5. payment source "${pay.source}" is not in the quote`);
  }

  // Nothing the quote does not say.
  for (const [name, f] of [["gst", q.gst], ["freight", q.freight], ["delivery", q.delivery], ["moq", q.moq], ["validity", q.validityDays], ["size", q.spec.dimensions]] as const) {
    if (f.status !== "unknown") problems.push(`${name} is ${f.status} ${JSON.stringify(f.value)}, but the quote does not say`);
  }

  // 6. No landed cost on an assumed unit.
  if (!cost) problems.push("6. no landed cost result");
  else {
    if (cost.unitPrice.amountInr !== null) problems.push(`6. unit price costed at ${cost.unitPrice.amountInr}`);
    const goods = cost.lines.find((l) => l.item === "goods");
    if (goods?.amountInr != null) problems.push(`6. goods costed at ₹${goods.amountInr}`);
    if (cost.costPerNeededBoxInr !== null) problems.push(`6. cost per box ${cost.costPerNeededBoxInr}`);
    if (!cost.flags.some((f) => f.code === "PRICE_BASIS_UNKNOWN" && f.severity === "blocker")) problems.push("6. no PRICE_BASIS_UNKNOWN blocker");
  }

  // 7. Questions: the unit of ₹12 (and of ₹19, when its figure was kept).
  const asked = (questions ?? []).map((x) => x.question);
  if (!asked.some((x) => x.includes("₹12") && /per piece, per kg, or for the whole order/.test(x))) problems.push(`7. no question about the unit of ₹12: ${JSON.stringify(asked)}`);
  if (offer?.price && offer.price.basis.status === "unknown" && !asked.some((x) => x.includes("₹19"))) problems.push(`7. no question about the unit of ₹19: ${JSON.stringify(asked)}`);
  return problems;
}
