/**
 * What the LIVE six-supplier test asserts per supplier, kept apart from `live-setup` (which
 * loads the real API key) so `tests/six-checks-guard.test.ts` can run these same checks on the
 * scripted pipeline in `npm test`. That keeps them in step with the domain model: a check on
 * an old shape fails there, offline, instead of in a live run.
 */
import { expect } from "vitest";
import type { Quotation } from "../../agent/lib/quote/schema";

const notConfirmed = (f: { status: string }) => expect(f.status).not.toBe("confirmed");

export const checks: Record<string, (q: Quotation) => void> = {
  "Kaveri Packwell": (q) => {
    expect(q.moq).toMatchObject({ status: "confirmed", value: 1000 });
    expect(q.gst).toMatchObject({ value: { mode: "exclusive", ratePercent: 18 } });
    expect(q.freight.status).toBe("unknown");
  },
  "Nilgiri Boxes": (q) => {
    expect(q.gst).toMatchObject({ value: { mode: "inclusive" } });
    expect(q.freight).toMatchObject({ status: "estimated", value: { mode: "extra" } });
    expect(q.delivery).toMatchObject({ value: { kind: "dispatch" } });
  },
  "Arya Corrugators": (q) => {
    expect(q.pricing).toMatchObject({ amountInr: { value: 42 }, basis: { value: "per_kg" }, weightPerBoxKg: { status: "estimated", value: 0.32 } });
    notConfirmed(q.freight);
    expect(q.delivery.status).toBe("unknown");
  },
  "Om Cartons": (q) => {
    expect(q.pricing).toMatchObject({ amountInr: { value: 6500 }, basis: { value: "lump_sum" }, forQuantity: { value: 500 } });
    notConfirmed(q.gst);
    notConfirmed(q.freight);
    expect(q.delivery.status).toBe("unknown");
  },
  "Sharma Traders": (q) => {
    // ₹12 kept; its unit (per piece / per kg / whole order) is not stated, so never assumed.
    expect(q.pricing).toMatchObject({ amountInr: { value: 12 }, basis: { status: "unknown" } });
    notConfirmed(q.spec.ply);
    expect(q.gst.status).toBe("unknown");
    expect(q.otherOffers.map((o) => o.wording).join(" ")).toMatch(/19/);
  },
  "Pinnacle Pack Solutions": (q) => {
    expect(q.gst).toMatchObject({ value: { mode: "exclusive" } });
    expect(q.gst.status !== "unknown" && "ratePercent" in q.gst.value && q.gst.value.ratePercent).toBeFalsy();
    expect(q.validityDays).toMatchObject({ value: 3 });
    expect(q.freight.status).toBe("unknown");
  },
};
