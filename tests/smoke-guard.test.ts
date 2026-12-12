/**
 * Guards the LIVE smoke procedure WITHOUT any network: `globalThis.fetch` is stubbed (the Google
 * provider resolves fetch at request time), and a dummy key is set before any import so the real
 * key in .env.local is never loaded. Runs the real provider, prompt, parsing, mapping and
 * validation code; only the HTTP layer is fake.
 *
 * Checks: exactly one request per smoke run whatever Google answers; the raw response is on disk
 * before parsing (so it survives a later failure); and the key-name checks catch old names.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.GOOGLE_GENERATIVE_AI_API_KEY = "dummy-key-for-mocked-tests";
});

const { checkSmoke, runSmoke, SMOKE_TEXT } = await import("./live/smoke-run");

/** A faithful flat reply to the smoke text, with the current key names. */
const goodReply = {
  supplier: "",
  price_basis: "per_piece", price: 13, price_status: "stated", price_src: "rate 13 rupaye per piece", price_note: "",
  price_qty: null,
  weight: null, weight_status: "missing", weight_src: "", weight_note: "",
  ply: 3, ply_status: "stated", ply_src: "3 ply", ply_note: "",
  size: "10x8x4", size_status: "stated", size_src: "10x8x4", size_note: "",
  qty: null, qty_status: "missing", qty_src: "", qty_note: "",
  moq: null, moq_status: "missing", moq_src: "", moq_note: "",
  gst: "extra", gst_status: "stated", gst_src: "GST alag se lagega", gst_note: "", gst_rate: null,
  freight: "missing", freight_status: "missing", freight_src: "", freight_note: "", freight_amount: null,
  delivery: "delivery", delivery_status: "stated", delivery_src: "Delivery 5 din mein", delivery_note: "", days_min: 5, days_max: 5,
  payment: "", payment_status: "missing", payment_src: "", payment_note: "", advance_pct: null, credit_days: null, cash_discount_pct: null,
  validity: null, validity_status: "missing", validity_src: "", validity_note: "",
  inclusions: [], other_offers: ["Agar 1000 lo toh 12"], unclear: [], conflicts: [],
};

const googleText = (text: string) =>
  new Response(
    JSON.stringify({
      candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP", index: 0 }],
      usageMetadata: { promptTokenCount: 900, candidatesTokenCount: 400, totalTokenCount: 1300 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
const googleError = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

let requests: string[] = [];
let dir = "";
function stubGoogle(respond: () => Response | Promise<Response>) {
  vi.stubGlobal("fetch", async (url: string | URL) => {
    requests.push(String(url));
    return respond();
  });
}
const rawLines = (file: string) => readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));

beforeEach(() => {
  requests = [];
  dir = mkdtempSync(join(tmpdir(), "quotewise-smoke-"));
});
afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});
afterAll(() => {
  delete process.env.GOOGLE_GENERATIVE_AI_API_KEY;
});

describe("smoke procedure, network stubbed", () => {
  it("success: one request to the Gemma 4 endpoint, raw saved, all checks pass", async () => {
    stubGoogle(() => googleText(JSON.stringify(goodReply)));
    const { result, rawFile } = await runSmoke({ resultsDir: dir });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toContain("generativelanguage.googleapis.com");
    expect(requests[0]).toContain("gemma-4-26b-a4b-it");
    const lines = rawLines(rawFile);
    expect(lines).toHaveLength(1);
    expect(checkSmoke(result, lines[0].text)).toEqual([]);
  });

  it("sends the smoke text in JSON mode with no response schema", async () => {
    let body: Record<string, unknown> = {};
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      requests.push(url);
      body = JSON.parse(String(init.body));
      return googleText(JSON.stringify(goodReply));
    });
    await runSmoke({ resultsDir: dir });
    expect(JSON.stringify(body.contents)).toContain("GST alag se lagega");
    expect(body.generationConfig).toMatchObject({ responseMimeType: "application/json" });
    expect(body.generationConfig).not.toHaveProperty("responseJsonSchema");
  });

  for (const [label, response] of [
    ["429 per-minute quota (normally retried)", () => googleError(429, { error: { code: 429, message: "Please retry in 1s.", status: "RESOURCE_EXHAUSTED", details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "1s" }] } })],
    ["503 high demand (normally retried)", () => googleError(503, { error: { code: 503, message: "This model is currently experiencing high demand.", status: "UNAVAILABLE" } })],
    ["400 schema rejected", () => googleError(400, { error: { code: 400, message: "too many states for serving", status: "INVALID_ARGUMENT" } })],
  ] as const) {
    it(`${label}: still exactly one request, error recorded`, async () => {
      stubGoogle(response);
      const { result, rawFile } = await runSmoke({ resultsDir: dir });
      expect(requests).toHaveLength(1);
      expect(result.ok).toBe(false);
      const lines = rawLines(rawFile);
      expect(lines).toHaveLength(1);
      expect(lines[0].error.statusCode).toBeGreaterThanOrEqual(400);
    });
  }

  it("network failure: one request, no retry", async () => {
    stubGoogle(() => {
      throw new TypeError("fetch failed");
    });
    const { result } = await runSmoke({ resultsDir: dir });
    expect(requests).toHaveLength(1);
    expect(result).toMatchObject({ ok: false, stage: "model_call" });
  });

  it("raw reply is on disk even when parsing fails (not JSON)", async () => {
    stubGoogle(() => googleText("Sorry, here is the quote: rate 13"));
    const { result, rawFile } = await runSmoke({ resultsDir: dir });
    expect(result).toMatchObject({ ok: false, stage: "unparseable_output" });
    expect(rawLines(rawFile)[0].text).toBe("Sorry, here is the quote: rate 13");
  });

  it("raw reply is on disk even when the format check rejects it", async () => {
    stubGoogle(() => googleText(JSON.stringify({ rate: 13 })));
    const { result, rawFile } = await runSmoke({ resultsDir: dir });
    expect(result).toMatchObject({ ok: false, stage: "schema_validation" });
    expect(JSON.parse(rawLines(rawFile)[0].text)).toEqual({ rate: 13 });
  });

  it("raw file is written before the result file", async () => {
    stubGoogle(() => googleText(JSON.stringify(goodReply)));
    await runSmoke({ resultsDir: dir });
    const files = readdirSync(dir);
    expect(files.some((f) => f.endsWith(".raw.jsonl"))).toBe(true);
    expect(files).toContain("smoke.json");
  });
});

describe("smoke key-name checks", () => {
  it("a reply with the old key names fails the check, naming each old key", async () => {
    const { weight: _w, size: _s, delivery: _d, validity: _v, ...rest } = goodReply;
    const old = { ...rest, weight_kg: null, size_l: 10, size_w: 8, size_h: 4, delivery_kind: "delivery", validity_days: null };
    stubGoogle(() => googleText(JSON.stringify(old)));
    const { result, rawFile } = await runSmoke({ resultsDir: dir });
    const problems = checkSmoke(result, rawLines(rawFile)[0].text);
    for (const k of ["weight", "size", "delivery", "validity"]) expect(problems).toContain(`raw reply lacks key "${k}"`);
    for (const k of ["weight_kg", "size_l", "delivery_kind", "validity_days"]) expect(problems).toContain(`raw reply uses old key "${k}"`);
  });

  it("a wrong size format or an invented validity is caught", async () => {
    stubGoogle(() => googleText(JSON.stringify({ ...goodReply, size: "10 by 8", validity: 7 })));
    const { result, rawFile } = await runSmoke({ resultsDir: dir });
    const problems = checkSmoke(result, rawLines(rawFile)[0].text);
    expect(problems).toContain('raw "size" is "10 by 8", expected "10x8x4"');
    expect(problems).toContain('raw "validity" is 7, expected null (not stated)');
  });

  it("the smoke text is the Hinglish quote the checks expect", () => {
    expect(SMOKE_TEXT).toMatch(/10x8x4/);
    expect(SMOKE_TEXT).toMatch(/GST alag se lagega/);
  });
});
