/**
 * LIVE: four short Hinglish / contradictory quotes, one Google API call each, run in order.
 * Optional; run on purpose with `npm run test:live:cases`. Tests in a file run in order by default.
 */
import { describe, expect, it } from "vitest";
import { extractQuotation } from "../../agent/lib/quote/extract";
import { live, outputMode, rawRecorder, retry, save } from "./live-setup";

const run = async (name: string, text: string) => {
  const raw = rawRecorder(`case-${name}`);
  const r = await extractQuotation(text, { supplierName: "Test Supplier", outputMode, retry, onModelEvent: raw.record });
  save(`case-${name}`, r);
  if (!r.ok) throw new Error(`${r.stage}: ${r.message}`);
  return r.quotation;
};

describe.skipIf(!live)("LIVE: Hinglish and contradictory quotes", () => {
  it("'GST alag se lagega' is GST extra", { timeout: 300_000 }, async () => {
    const q = await run("gst-alag", "3 ply 10x8x4 ka rate ₹13 per piece, GST alag se lagega. Delivery 5 din.");
    expect(q.gst).toMatchObject({ value: { mode: "exclusive" } });
  });

  it("'agar 1000 lo toh 12' is not the main price", { timeout: 300_000 }, async () => {
    const q = await run("agar-1000", "Rate ₹14 per piece. Agar 1000 lo toh ₹12 per piece.");
    expect(q.pricing).toMatchObject({ amountInr: { value: 14 }, basis: { value: "per_piece" } });
  });

  it("'stock pe depend karta hai' leaves delivery unknown", { timeout: 300_000 }, async () => {
    const q = await run("stock", "₹15/pc + GST 18%. Delivery stock pe depend karta hai.");
    expect(q.delivery.status).toBe("unknown");
  });

  it("GST stated both ways is a conflict, not a choice", { timeout: 300_000 }, async () => {
    const q = await run("gst-both", "Rate ₹14/pc including GST. Note: GST 18% extra on all items.");
    expect(q.gst.status).toBe("unknown");
    expect(q.conflicts.map((c) => c.field)).toContain("gst");
  });
});
