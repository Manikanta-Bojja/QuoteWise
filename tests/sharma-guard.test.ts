/**
 * Guards the LIVE Sharma procedure WITHOUT any network: `globalThis.fetch` is stubbed and a
 * dummy key is set before any import, so the real key is never loaded. The real provider,
 * prompt, parsing, mapping, validation, calculator and questions run; only HTTP is fake.
 * Checks: exactly one request whatever Google answers, both events on disk, the result saved,
 * and that `checkSharma` passes a faithful reply and catches an assumed unit.
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.GOOGLE_GENERATIVE_AI_API_KEY = "dummy-key-for-mocked-tests";
});

const { checkSharma, runSharma, SHARMA_TEXT } = await import("./live/sharma-run");
const { readRawLog } = await import("./live/live-setup");

/** What a faithful model would return under the current prompt and flat schema. */
const faithful = {
  supplier: "",
  price_basis: "missing", price: 12, price_status: "stated", price_src: "rate 12 rupaye hai", price_note: "", price_qty: null, price_condition: "",
  weight: null, weight_status: "missing", weight_src: "", weight_note: "",
  ply: null, ply_status: "missing", ply_src: "", ply_note: "",
  size: "", size_status: "missing", size_src: "", size_note: "",
  qty: null, qty_status: "missing", qty_src: "", qty_note: "",
  moq: null, moq_status: "missing", moq_src: "", moq_note: "",
  gst: "missing", gst_status: "missing", gst_src: "", gst_note: "", gst_rate: null,
  freight: "missing", freight_status: "missing", freight_src: "", freight_note: "", freight_amount: null,
  delivery: "missing", delivery_status: "missing", delivery_src: "", delivery_note: "", days_min: null, days_max: null,
  payment: "2% less for cash payment", payment_status: "stated", payment_src: "Cash payment pe 2% aur kam kar denge", payment_note: "",
  advance_pct: null, credit_days: null, cash_discount_pct: 2,
  validity: null, validity_status: "missing", validity_src: "", validity_note: "",
  inclusions: [],
  other_offers: [{ words: "agar 5-ply chahiye toh 19", condition: "agar 5-ply chahiye", price: 19, price_basis: "missing", price_qty: null }],
  unclear: [],
  conflicts: [],
};
const googleText = (text: string) =>
  new Response(JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP", index: 0 }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

let requests: string[] = [];
let dir = "";
const stub = (respond: () => Response) =>
  vi.stubGlobal("fetch", async (url: string | URL) => {
    requests.push(String(url));
    return respond();
  });
beforeEach(() => {
  requests = [];
  dir = mkdtempSync(join(tmpdir(), "quotewise-sharma-"));
});
afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});
afterAll(() => {
  delete process.env.GOOGLE_GENERATIVE_AI_API_KEY;
});

describe("Sharma live procedure, network stubbed", () => {
  it("uses the exact quotation text", () => {
    expect(SHARMA_TEXT).toBe("Bhaiya rate 12 rupaye hai, lekin agar 5-ply chahiye toh 19. Cash payment pe 2% aur kam kar denge.");
  });

  it("a faithful reply: one request, raw log and result saved, every check passes", async () => {
    stub(() => googleText(JSON.stringify(faithful)));
    const out = await runSharma({ resultsDir: dir });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toContain("gemma-4-26b-a4b-it");
    expect(readRawLog(out.rawFile).map((e) => e.event)).toEqual(["request_started", "response"]);
    expect(existsSync(join(dir, "sharma.json"))).toBe(true);
    expect(checkSharma(out)).toEqual([]);
  });

  it("a reply that assumes per piece for ₹12 and ₹19 is refused by validation (basis unknown)", async () => {
    stub(() => googleText(JSON.stringify({ ...faithful, price_basis: "per_piece", other_offers: [{ ...faithful.other_offers[0], price_basis: "per_piece" }] })));
    const problems = checkSharma(await runSharma({ resultsDir: dir }));
    // Validation already refuses both assumed units, so the checks pass on the corrected result.
    expect(problems).toEqual([]);
    expect(requests).toHaveLength(1);
  });

  it("a reply that puts ₹19 or 5-ply in the main price is caught", async () => {
    stub(() => googleText(JSON.stringify({ ...faithful, price: 19, price_src: "agar 5-ply chahiye toh 19", ply: 5, ply_status: "stated", ply_src: "5-ply", other_offers: [] })));
    const problems = checkSharma(await runSharma({ resultsDir: dir }));
    expect(problems.join("\n")).toMatch(/1\. amount unknown/);
    expect(problems.join("\n")).toMatch(/3\. no offer with ₹19/);
  });

  it("a 503 is one request, no retry, and is reported", async () => {
    stub(() => new Response(JSON.stringify({ error: { code: 503, status: "UNAVAILABLE" } }), { status: 503, headers: { "content-type": "application/json" } }));
    const out = await runSharma({ resultsDir: dir });
    expect(requests).toHaveLength(1);
    expect(readRawLog(out.rawFile).map((e) => e.event)).toEqual(["request_started", "error"]);
    expect(checkSharma(out)[0]).toMatch(/extraction failed: rate_limited|extraction failed: model_call/);
  });
});
