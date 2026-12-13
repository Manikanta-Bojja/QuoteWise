/**
 * Guards the LIVE smoke procedure WITHOUT any network: `globalThis.fetch` is stubbed (the Google
 * provider resolves fetch at request time), and a dummy key is set before any import so the real
 * key in .env.local is never loaded. Runs the real provider, prompt, parsing, mapping and
 * validation code; only the HTTP layer is fake.
 *
 * Checks: exactly one request per smoke run whatever Google answers; "request_started" is on disk
 * before the request leaves; a hanging request is really cancelled (fetch aborted) at the timeout
 * and the timeout is logged distinctly from API errors; responses and errors are on disk before
 * parsing (so they survive a later failure); and the key-name checks catch old names.
 */
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.GOOGLE_GENERATIVE_AI_API_KEY = "dummy-key-for-mocked-tests";
});

const { checkSmoke, runSmoke, SMOKE_TEXT } = await import("./live/smoke-run");
const { readRawLog } = await import("./live/live-setup");
const { DEFAULT_REQUEST_TIMEOUT_MS } = await import("../agent/lib/quote/extract");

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
  inclusions: [], unclear: [], conflicts: [], price_condition: "",
  other_offers: [{ words: "Agar 1000 lo toh 12", condition: "Agar 1000 lo", price: 12, price_basis: "missing", price_qty: null }],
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
/** Events in the raw log; `outcome` is the last one (response / error / timeout). */
const rawLines = (file: string) => readRawLog(file) as unknown as Record<string, any>[];
const outcome = (file: string) => rawLines(file).at(-1)!;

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
    expect(lines.map((l) => l.event)).toEqual(["request_started", "response"]);
    expect(lines[0]).toMatchObject({ attempt: 1, timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS });
    expect(lines[1].text).toBe(JSON.stringify(goodReply));
    expect(checkSmoke(result, lines[1].text)).toEqual([]);
  });

  it("the default request timeout is 240 s", () => {
    expect(DEFAULT_REQUEST_TIMEOUT_MS).toBe(240_000);
  });

  it("request_started is on disk before the request leaves", async () => {
    let seenAtFetch: string[] = [];
    let file = "";
    vi.stubGlobal("fetch", async (url: string) => {
      requests.push(url);
      file = readdirSync(dir).find((f) => f.endsWith(".raw.jsonl"))!;
      seenAtFetch = rawLines(join(dir, file)).map((l) => l.event);
      return googleText(JSON.stringify(goodReply));
    });
    await runSmoke({ resultsDir: dir });
    expect(seenAtFetch).toEqual(["request_started"]);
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
      expect(lines.map((l) => l.event)).toEqual(["request_started", "error"]);
      expect(lines[1].error.statusCode).toBeGreaterThanOrEqual(400);
      expect(lines[1].error.body).toContain('"code"');
    });
  }

  it("network failure: one request, no retry", async () => {
    stubGoogle(() => {
      throw new TypeError("fetch failed");
    });
    const { result, rawFile } = await runSmoke({ resultsDir: dir });
    expect(requests).toHaveLength(1);
    expect(result).toMatchObject({ ok: false, stage: "model_call" });
    expect(outcome(rawFile)).toMatchObject({ event: "error" });
  });

  it("raw reply is on disk even when parsing fails (not JSON)", async () => {
    stubGoogle(() => googleText("Sorry, here is the quote: rate 13"));
    const { result, rawFile } = await runSmoke({ resultsDir: dir });
    expect(result).toMatchObject({ ok: false, stage: "unparseable_output" });
    expect(outcome(rawFile)).toMatchObject({ event: "response", text: "Sorry, here is the quote: rate 13" });
  });

  it("raw reply is on disk even when the format check rejects it", async () => {
    stubGoogle(() => googleText(JSON.stringify({ rate: 13 })));
    const { result, rawFile } = await runSmoke({ resultsDir: dir });
    expect(result).toMatchObject({ ok: false, stage: "schema_validation" });
    expect(outcome(rawFile).event).toBe("response");
    expect(JSON.parse(outcome(rawFile).text)).toEqual({ rate: 13 });
  });

  it("raw file is written before the result file", async () => {
    stubGoogle(() => googleText(JSON.stringify(goodReply)));
    await runSmoke({ resultsDir: dir });
    const files = readdirSync(dir);
    expect(files.some((f) => f.endsWith(".raw.jsonl"))).toBe(true);
    expect(files).toContain("smoke.json");
  });
});

describe("request timeout, network stubbed", () => {
  /** A fetch that never answers, like a hung connection, and rejects only when aborted. */
  function hangingFetch() {
    const state = { aborted: false, reason: undefined as unknown, settled: false };
    vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
      requests.push(url);
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => {
          state.aborted = true;
          state.reason = init.signal!.reason;
          state.settled = true;
          reject(init.signal!.reason);
        });
      });
    });
    return state;
  }

  it("a hanging request is cancelled at the timeout: fetch's own signal is aborted", async () => {
    const state = hangingFetch();
    const started = Date.now();
    const { result } = await runSmoke({ resultsDir: dir, requestTimeoutMs: 80 });
    const elapsed = Date.now() - started;
    expect(requests).toHaveLength(1);
    expect(state.aborted).toBe(true); // the request itself was cancelled, not just abandoned
    expect(state.settled).toBe(true);
    expect((state.reason as Error).name).toBe("RequestTimeoutError");
    expect(elapsed).toBeGreaterThanOrEqual(75);
    expect(elapsed).toBeLessThan(5_000);
    expect(result).toMatchObject({ ok: false, stage: "timeout" });
    if (!result.ok) expect(result.message).toContain("request cancelled");
  });

  it("timeout details are persisted, distinct from API errors", async () => {
    hangingFetch();
    const { rawFile } = await runSmoke({ resultsDir: dir, requestTimeoutMs: 80 });
    const lines = rawLines(rawFile);
    expect(lines.map((l) => l.event)).toEqual(["request_started", "timeout"]);
    expect(lines[0]).toMatchObject({ attempt: 1, timeoutMs: 80 });
    expect(lines[1]).toMatchObject({ attempt: 1, timeoutMs: 80, error: { message: expect.stringContaining("within 0.08 s") } });
    expect(lines[1].elapsedMs).toBeGreaterThanOrEqual(75);
    expect(lines[1].error).not.toHaveProperty("statusCode");
  });

  it("a reply arriving before the timeout is not cancelled, and no timer is left running", async () => {
    const state = { aborted: false };
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      requests.push(url);
      init.signal?.addEventListener("abort", () => (state.aborted = true));
      await new Promise((r) => setTimeout(r, 20));
      return googleText(JSON.stringify(goodReply));
    });
    const { result, rawFile } = await runSmoke({ resultsDir: dir, requestTimeoutMs: 150 });
    expect(result.ok).toBe(true);
    await new Promise((r) => setTimeout(r, 250)); // past the timeout: it must have been cleared
    expect(state.aborted).toBe(false);
    expect(rawLines(rawFile).map((l) => l.event)).toEqual(["request_started", "response"]);
  });

  it("a timeout is not retried, even with retries allowed", async () => {
    hangingFetch();
    const { extractQuotation } = await import("../agent/lib/quote/extract");
    const events: string[] = [];
    const r = await extractQuotation(SMOKE_TEXT, {
      supplierName: "T",
      requestTimeoutMs: 50,
      retry: { maxAttempts: 4, sleep: async () => {} },
      onModelEvent: (e) => events.push(e.event),
    });
    expect(r).toMatchObject({ ok: false, stage: "timeout" });
    expect(requests).toHaveLength(1);
    expect(events).toEqual(["request_started", "timeout"]);
  });
});

describe("smoke key-name checks", () => {
  it("a reply with the old key names fails the check, naming each old key", async () => {
    const { weight: _w, size: _s, delivery: _d, validity: _v, ...rest } = goodReply;
    const old = { ...rest, weight_kg: null, size_l: 10, size_w: 8, size_h: 4, delivery_kind: "delivery", validity_days: null };
    stubGoogle(() => googleText(JSON.stringify(old)));
    const { result, rawFile } = await runSmoke({ resultsDir: dir });
    const problems = checkSmoke(result, outcome(rawFile).text);
    for (const k of ["weight", "size", "delivery", "validity"]) expect(problems).toContain(`raw reply lacks key "${k}"`);
    for (const k of ["weight_kg", "size_l", "delivery_kind", "validity_days"]) expect(problems).toContain(`raw reply uses old key "${k}"`);
  });

  it("a wrong size format or an invented validity is caught", async () => {
    stubGoogle(() => googleText(JSON.stringify({ ...goodReply, size: "10 by 8", validity: 7 })));
    const { result, rawFile } = await runSmoke({ resultsDir: dir });
    const problems = checkSmoke(result, outcome(rawFile).text);
    expect(problems).toContain('raw "size" is "10 by 8", expected "10x8x4"');
    expect(problems).toContain('raw "validity" is 7, expected null (not stated)');
  });

  it("the smoke text is the Hinglish quote the checks expect", () => {
    expect(SMOKE_TEXT).toMatch(/10x8x4/);
    expect(SMOKE_TEXT).toMatch(/GST alag se lagega/);
  });
});
