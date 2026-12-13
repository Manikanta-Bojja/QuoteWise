/**
 * End-to-end demo on the six challenge quotes:
 * text → extraction → validation → landed cost → questions → comparison.
 *
 *   npm run demo          SCRIPTED: the model is replaced by hand-written faithful replies.
 *                         Shows what the code does with a model's answer. Says nothing about
 *                         extraction accuracy.
 *   npm run demo -- --live   LIVE: the real model (needs GOOGLE_GENERATIVE_AI_API_KEY in env or .env.local).
 */
import { existsSync } from "node:fs";
import { analyseQuotes, type SupplierAnalysis } from "../agent/lib/quote/analyse";
import type { Quotation } from "../agent/lib/quote/schema";
import { challengeQuoteTexts } from "../tests/fixtures/challenge-quote-texts";
import { meenaRequirement } from "../tests/fixtures/challenge-quotes";
import { faithfulReply, scriptedModel } from "../tests/fixtures/scripted-replies";

const live = process.argv.includes("--live");
if (live && !process.env.GOOGLE_GENERATIVE_AI_API_KEY && existsSync(".env.local")) process.loadEnvFile(".env.local");
if (live && !process.env.GOOGLE_GENERATIVE_AI_API_KEY) {
  console.error("--live needs GOOGLE_GENERATIVE_AI_API_KEY (environment or .env.local).");
  process.exit(1);
}

const inr = (n: number | null | undefined) =>
  n == null ? "unknown" : `₹${n.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;

function fact(f: { status: string; value?: unknown; basis?: string }): string {
  if (f.status === "unknown") return "unknown";
  const v = typeof f.value === "object" ? JSON.stringify(f.value).replace(/"/g, "") : String(f.value);
  return `${v} (${f.status}${f.basis ? `, ${f.basis}` : ""})`;
}

function price(q: Quotation): string {
  const p = q.pricing;
  const parts = [`amount ${fact(p.amountInr)}`, `basis ${fact(p.basis)}`];
  if (p.weightPerBoxKg.status !== "unknown") parts.push(`weight ${fact(p.weightPerBoxKg)}`);
  if (p.forQuantity.status !== "unknown") parts.push(`for ${fact(p.forQuantity)}`);
  if (p.condition) parts.push(`only if "${p.condition}"`);
  return parts.join("; ");
}

function printSupplier(s: SupplierAnalysis) {
  console.log(`\n━━ ${s.supplier} ━━`);
  if (!s.ok) {
    console.log(`  EXTRACTION FAILED at ${s.failure.stage}: ${s.failure.message}`);
    for (const i of s.failure.validationIssues ?? []) console.log(`    ${i.path}: ${i.message}`);
    return;
  }
  const q = s.quotation;
  console.log(`  price     ${price(q)}`);
  console.log(`  gst       ${fact(q.gst)}`);
  console.log(`  freight   ${fact(q.freight)}`);
  console.log(`  spec      ply ${fact(q.spec.ply)}; size ${fact(q.spec.dimensions)}`);
  console.log(`  moq       ${fact(q.moq)}`);
  console.log(`  delivery  ${fact(q.delivery)}`);
  console.log(`  payment   ${fact(q.paymentTerms)}`);
  console.log(`  validity  ${fact(q.validityDays)}`);
  for (const o of q.otherOffers) console.log(`  other     "${o.wording}"${o.condition ? ` only if "${o.condition}"` : ""}${o.price ? `: ${o.price.amountInr.status === "unknown" ? "no figure" : fact(o.price.amountInr)}, basis ${fact(o.price.basis)}` : ""} (not costed)`);
  if (q.inclusions.length) console.log(`  includes  ${q.inclusions.join("; ")}`);
  for (const c of q.conflicts) console.log(`  CONFLICT  ${c.field}: ${c.statements.map((x) => `"${x}"`).join(" vs ")}`);
  console.log(`  validation changes: ${s.issues.length ? "" : "none"}`);
  for (const i of s.issues) console.log(`    [${i.rule}] ${i.code} ${i.path}: ${i.message}`);
  console.log("  landed cost for", s.cost.requestedQuantity, "boxes (billed", `${s.cost.billedQuantity}):`);
  for (const l of s.cost.lines) console.log(`    ${l.item.padEnd(8)} ${inr(l.amountInr).padEnd(12)} ${l.status.padEnd(10)} ${l.explanation}`);
  const t = s.cost.totals;
  console.log(
    `    total    confirmed ${inr(t.confirmedInr)} + estimated ${inr(t.estimatedInr)} = ${inr(t.knownInr)}${t.isComplete ? "" : ` + unknown ${t.unknownItems.join(", ")}`}`,
  );
  console.log("  questions for the supplier:");
  for (const qn of s.questions) console.log(`    - [${qn.reason}${qn.affectsCost ? ", cost" : ""}] ${qn.question}`);
}

async function main() {
  console.log(
    live
      ? "MODE: LIVE — extraction by the real model."
      : "MODE: SCRIPTED — the model is replaced by hand-written faithful replies. This demonstrates\n" +
          "the pipeline, not extraction accuracy. Run with --live for a real model.",
  );
  const inputs = challengeQuoteTexts.map((t) => ({
    text: t.text,
    supplierName: t.supplierName,
    channel: t.channel,
    openQuestions: t.supplierName === "Pinnacle Pack Solutions" ? ["Can you deliver in 5 days?"] : [],
  }));
  const analysis = await analyseQuotes(inputs, meenaRequirement, {
    modelFor: live ? undefined : (input) => scriptedModel(faithfulReply(input.supplierName!)),
  });
  for (const s of analysis.suppliers) printSupplier(s);

  console.log(`\n━━ Comparison: ${meenaRequirement.quantity} boxes, needed within ${meenaRequirement.neededWithinDays} days ━━`);
  console.log(
    ["supplier".padEnd(24), "group".padEnd(19), "confirmed".padEnd(11), "estimated".padEnd(11), "known".padEnd(11), "per box".padEnd(9), "unknown"].join(" "),
  );
  for (const r of analysis.comparison.rows) {
    console.log(
      [
        r.supplier.padEnd(24),
        r.group.padEnd(19),
        inr(r.confirmedInr).padEnd(11),
        inr(r.estimatedInr).padEnd(11),
        `${inr(r.knownInr)}${r.unknownItems.length ? "+" : ""}`.padEnd(11),
        inr(r.costPerNeededBoxInr).padEnd(9),
        r.unknownItems.join(", ") || "-",
      ].join(" "),
    );
  }
  for (const r of analysis.comparison.rows) {
    if (r.blockers.length) console.log(`  ${r.supplier} blockers: ${r.blockers.join(" | ")}`);
  }
  for (const n of analysis.comparison.notes) console.log(`  * ${n}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
