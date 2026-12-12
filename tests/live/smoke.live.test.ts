/**
 * LIVE smoke test: ONE real Google API call with a short Hinglish quote.
 * Run first (`npm run test:live:smoke`); only run the six-supplier test once this passes.
 */
import { describe, expect, it } from "vitest";
import { extractQuotation } from "../../agent/lib/quote/extract";
import { live, outputMode, retry, save } from "./live-setup";

describe.skipIf(!live)("LIVE smoke: one short Hinglish quote", () => {
  it("connects, returns valid JSON, maps and validates", { timeout: 300_000 }, async () => {
    const text = "Bhai 3 ply 10x8x4 ka rate 13 rupaye per piece, GST alag se lagega. Agar 1000 lo toh 12. Delivery 5 din mein.";
    const r = await extractQuotation(text, { supplierName: "Test Supplier", outputMode, retry });
    save("smoke", r);
    if (!r.ok) throw new Error(`${r.stage}: ${r.message}\n${r.modelOutput ?? ""}\n${JSON.stringify(r.validationIssues ?? [])}`);
    console.log(JSON.stringify({ quotation: r.quotation, issues: r.issues }, null, 2));

    const q = r.quotation;
    expect(q.pricing).toMatchObject({ basis: "per_piece", unitPriceInr: { value: 13 } });
    expect(q.gst).toMatchObject({ value: { mode: "exclusive" } });
    expect(q.otherOffers.join(" ")).toMatch(/12/);
    expect(q.freight.status).toBe("unknown");
  });
});
