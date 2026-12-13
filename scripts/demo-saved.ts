/**
 * Scripted demo of persistence, through the real eve tools:
 *   1. extract_quotation on the six challenge quotes → six saved quotations (6 model requests).
 *   2. compare_suppliers twice (500 and 1,000 boxes) → read from SQLite, 0 model requests.
 *
 *   npm run demo:saved
 *
 * SCRIPTED: no network. `fetch` is replaced by hand-written faithful replies and counts every
 * request; a dummy key is set so the real key is never read. The database and the request
 * logs are in a temporary folder, deleted at the end. Says nothing about real extraction accuracy.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.GOOGLE_GENERATIVE_AI_API_KEY = "dummy-key-for-scripted-demo";
const dir = mkdtempSync(join(tmpdir(), "quotewise-demo-"));
process.env.QUOTEWISE_DB_PATH = join(dir, "quotewise.db");
process.env.QUOTEWISE_LOG_DIR = join(dir, "logs"); // request logs go to the temporary folder too

let requests = 0;
const queue: string[] = [];
globalThis.fetch = async () => {
  requests++;
  const text = queue.shift();
  if (text === undefined) throw new Error("unexpected model request");
  return new Response(JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP", index: 0 }] }), {
    headers: { "content-type": "application/json" },
  });
};

async function main() {
  const { default: extractTool } = await import("../agent/tools/extract_quotation");
  const { default: compareTool } = await import("../agent/tools/compare_suppliers");
  const { challengeQuoteTexts } = await import("../tests/fixtures/challenge-quote-texts");
  const { meenaRequirement } = await import("../tests/fixtures/challenge-quotes");
  const { faithfulReply } = await import("../tests/fixtures/scripted-replies");
  const ctx = { abortSignal: new AbortController().signal } as never;
  const inr = (n: number | null | undefined) => (n == null ? "?" : `₹${n.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`);

  console.log(`Database: ${process.env.QUOTEWISE_DB_PATH}\n\n1. extract_quotation (one per supplier)`);
  for (const t of challengeQuoteTexts) {
    queue.push(faithfulReply(t.supplierName));
    const r = (await extractTool.execute({ text: t.text, supplierName: t.supplierName, channel: t.channel }, ctx)) as Record<string, any>;
    const p = r.quotation?.pricing;
    const price = p ? `${p.amountInr.status === "unknown" ? "?" : inr(p.amountInr.value)} ${p.basis.status === "unknown" ? "(unit unknown)" : p.basis.value}` : "";
    console.log(`  #${r.quotationId} ${r.supplier}: ${r.status} | ${price} | unknown: ${r.unknown?.join(", ") || "-"} | offers ${r.offers ?? 0}`);
  }
  console.log(`  model requests so far: ${requests}`);

  for (const quantity of [meenaRequirement.quantity, 1000]) {
    const before = requests;
    const c = (await compareTool.execute({ requirement: { ...meenaRequirement, quantity } }, ctx)) as Record<string, any>;
    console.log(`\n2. compare_suppliers for ${quantity} boxes (read from SQLite; model requests: ${requests - before})`);
    for (const row of c.rows) {
      console.log(`  ${row.supplier.padEnd(24)} ${row.group.padEnd(19)} known ${inr(row.knownInr).padEnd(10)} per box ${inr(row.costPerNeededBoxInr).padEnd(8)} unknown: ${row.unknownItems.join("/") || "-"}${row.blockers.length ? ` | ${row.blockers.join("; ")}` : ""}`);
    }
  }
  console.log(`\nTotal model requests: ${requests} (6 extractions, 0 for comparisons)`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => rmSync(dir, { recursive: true, force: true }));
