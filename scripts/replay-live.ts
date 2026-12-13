/**
 * Replays saved REAL model replies (from a live run, tests/live/.results/*.json) through the
 * current local pipeline: format fixes, Zod, mapping, validation. Makes NO API calls, so changes
 * to local code can be checked against real outputs without spending quota.
 *
 *   npx tsx scripts/replay-live.ts tests/live/.results/six-suppliers.json
 *
 * Replays failed results (whose raw reply was saved). Successful results already went through
 * the pipeline.
 */
import { readFileSync } from "node:fs";
import { extractQuotation } from "../agent/lib/quote/extract";
import { calculateLandedCost } from "../agent/lib/quote/landed-cost";
import { scriptedModel } from "../tests/fixtures/scripted-replies";
import { challengeQuoteTexts } from "../tests/fixtures/challenge-quote-texts";
const run = JSON.parse(readFileSync(process.argv[2]!, "utf8"));
async function main() {
for (const s of run.suppliers) {
  const out = s.ok ? undefined : s.failure.modelOutput;
  if (!out) { console.log(`== ${s.supplier}: no saved reply (${s.ok ? "ok" : s.failure.stage})`); continue; }
  const t = challengeQuoteTexts.find((x) => x.supplierName === s.supplier)!;
  const r = await extractQuotation(t.text, { model: scriptedModel(out), supplierName: t.supplierName, channel: t.channel });
  if (!r.ok) { console.log(`== ${s.supplier}: ${r.stage} ${JSON.stringify(r.validationIssues)}`); continue; }
  const q = r.quotation;
  const f = (x: { status: string; basis?: string; value?: unknown; note?: string }) =>
    (x.status === "unknown" ? "unknown" : `${x.status}${x.basis ? "/" + x.basis : ""} ${JSON.stringify(x.value)}`) + (x.note ? ` [${x.note}]` : "");
  const p = q.pricing;
  console.log(`== ${s.supplier}`);
  console.log(`  price amount ${f(p.amountInr)} | basis ${f(p.basis)}${p.weightPerBoxKg.status !== "unknown" ? " | weight " + f(p.weightPerBoxKg) : ""}${p.forQuantity.status !== "unknown" ? " | for " + f(p.forQuantity) : ""}${p.condition ? ` | only if "${p.condition}"` : ""}`);
  console.log(`  ply ${f(q.spec.ply)} | size ${f(q.spec.dimensions)} | moq ${f(q.moq)} | validity ${f(q.validityDays)}`);
  console.log(`  gst ${f(q.gst)} | freight ${f(q.freight)}`);
  console.log(`  delivery ${f(q.delivery)} | payment ${f(q.paymentTerms)}`);
  console.log(`  otherOffers ${JSON.stringify(q.otherOffers.map((o) => ({ ...o, price: o.price && { amount: f(o.price.amountInr), basis: f(o.price.basis) } })))} | conflicts ${q.conflicts.length}`);
  console.log(`  ambiguities ${JSON.stringify(q.ambiguities.map((a) => `${a.kind}: ${a.wording} → ${a.question}`))}`);
  console.log(`  issues ${JSON.stringify(r.issues.filter((i) => i.code !== "MODEL_FORMAT_FIXED").map((i) => i.code + "@" + i.path))}`);
  // Meena's requirement: 500 boxes within 21 days.
  const c = calculateLandedCost(q, { quantity: 500, neededWithinDays: 21 });
  const lines = c.lines.map((l) => `${l.item} ${l.amountInr === null ? "?" : "₹" + l.amountInr} (${l.status})`).join(", ");
  console.log(`  landed cost: ${lines} → known ₹${c.totals.knownInr} (${c.totals.status}${c.totals.isComplete ? "" : ", a floor: " + c.totals.unknownItems.join("/") + " unknown"})`);
}
}

void main();
