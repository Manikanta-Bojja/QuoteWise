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
  const f = (x: { status: string; basis?: string; value?: unknown }) => x.status === "unknown" ? "unknown" : `${x.status}${x.basis ? "/" + x.basis : ""} ${JSON.stringify(x.value)}`;
  const p = q.pricing as unknown as Record<string, never> & { basis: string; forQuantity?: number };
  console.log(`== ${s.supplier}`);
  console.log(`  pricing ${p.basis}: ${f(p.unitPriceInr ?? p.pricePerKgInr ?? p.totalInr)}${p.weightPerBoxKg ? " weight " + f(p.weightPerBoxKg) : ""}${p.forQuantity ? " for " + p.forQuantity : ""}`);
  console.log(`  ply ${f(q.spec.ply)} | size ${f(q.spec.dimensions)} | moq ${f(q.moq)} | validity ${f(q.validityDays)}`);
  console.log(`  gst ${f(q.gst)} | freight ${f(q.freight)}`);
  console.log(`  delivery ${f(q.delivery)} | payment ${f(q.paymentTerms)}`);
  console.log(`  otherOffers ${JSON.stringify(q.otherOffers)} | conflicts ${q.conflicts.length} | ambiguities ${q.ambiguities.length}`);
  console.log(`  issues ${JSON.stringify(r.issues.map((i) => i.code + "@" + i.path))}`);
}
}

void main();
