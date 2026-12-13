/**
 * Request-level extraction logs, with the network BLOCKED: `globalThis.fetch` is stubbed (it
 * plays Google and counts requests; anything unplanned throws), and a dummy key is set before
 * any import so the real key is never loaded. The real provider, extraction, retry policy,
 * storage and eve tool run; only HTTP is fake.
 *
 * Shows: success → start + response; 503 → start + error (and the retry policy unchanged);
 * timeout → start + timeout; each attempt has its own request id; the saved quotation id is
 * linked; logging changes neither results nor retries; no key, prompt, quote or reply text is
 * written.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const DUMMY_KEY = "AIzaDummyKeyForMockedTests_0123456789abcdef";
vi.hoisted(() => {
  process.env.GOOGLE_GENERATIVE_AI_API_KEY = "AIzaDummyKeyForMockedTests_0123456789abcdef";
});

const { extractQuotation } = await import("../agent/lib/quote/extract");
const { extractionRequestLog, redact } = await import("../agent/lib/extraction-log");
const { default: extractTool } = await import("../agent/tools/extract_quotation");
const { openQuotationStore } = await import("../agent/lib/store");
const { challengeQuoteTexts } = await import("./fixtures/challenge-quote-texts");
const { faithfulReply } = await import("./fixtures/scripted-replies");

const kaveri = challengeQuoteTexts.find((t) => t.supplierName === "Kaveri Packwell")!;
const REPLY = faithfulReply("Kaveri Packwell");

type Answer = "ok" | 503 | 400 | 429 | "hang" | "network";
let dir = "";
let requests = 0;
let answers: Answer[] = [];

const googleText = (text: string) =>
  new Response(JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP", index: 0 }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
const googleError = (status: number) =>
  new Response(JSON.stringify({ error: { code: status, message: status === 503 ? "This model is currently experiencing high demand." : "Bad request", status: "X" } }), {
    status,
    headers: { "content-type": "application/json" },
  });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "quotewise-log-"));
  process.env.QUOTEWISE_LOG_DIR = join(dir, "logs");
  process.env.QUOTEWISE_DB_PATH = join(dir, "quotewise.db");
  requests = 0;
  answers = [];
  vi.stubGlobal("fetch", (_url: string | URL, init?: RequestInit) => {
    requests++;
    const next = answers.shift();
    if (next === undefined) return Promise.reject(new Error("network blocked: unplanned request"));
    if (next === "ok") return Promise.resolve(googleText(REPLY));
    if (next === "network") return Promise.reject(new TypeError(`fetch failed (key=${DUMMY_KEY})`));
    if (next === "hang") {
      return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true }));
    }
    return Promise.resolve(googleError(next));
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.QUOTEWISE_LOG_DIR;
  delete process.env.QUOTEWISE_DB_PATH;
  rmSync(dir, { recursive: true, force: true });
});
afterAll(() => {
  delete process.env.GOOGLE_GENERATIVE_AI_API_KEY;
});

const noSleep = { sleep: async () => {} };
/** Every log line written in this test, parsed. */
function logLines(): Record<string, any>[] {
  const logDir = join(dir, "logs");
  return readdirSync(logDir).flatMap((f) =>
    readFileSync(join(logDir, f), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l)),
  );
}
const rawLog = () => {
  const logDir = join(dir, "logs");
  return readdirSync(logDir).map((f) => readFileSync(join(logDir, f), "utf8")).join("");
};
const events = () => logLines().map((l) => l.event);
function extract(options: { retry?: object; requestTimeoutMs?: number } = {}) {
  const log = extractionRequestLog({ model: "gemma-4-26b-a4b-it", sourceText: kaveri.text, supplierName: kaveri.supplierName });
  return extractQuotation(kaveri.text, { supplierName: kaveri.supplierName, onModelEvent: log.record, ...options }).then((r) => ({ r, log }));
}

describe("one event pair per attempt", () => {
  it("success: request_started then response_received, with duration and response length", async () => {
    answers = ["ok"];
    const { r, log } = await extract();
    expect(r.ok).toBe(true);
    expect(requests).toBe(1);
    const [start, done] = logLines();
    expect(events()).toEqual(["request_started", "response_received"]);
    expect(start).toMatchObject({ kind: "quotation_extraction", extractionId: log.extractionId, attempt: 1, timeoutMs: 240_000, model: "gemma-4-26b-a4b-it", supplier: "Kaveri Packwell" });
    expect(done).toMatchObject({ requestId: start!.requestId, attempt: 1, responseLength: REPLY.length });
    expect(done!.durationMs).toBeGreaterThanOrEqual(0);
    expect(start!.requestId).toMatch(/^req_/);
    expect(log.file).toMatch(/[\\/]logs[\\/]extraction-\d{4}-\d{2}-\d{2}\.jsonl$/);
  });

  it("HTTP 503: request_started then request_error with the status; retries unchanged, each attempt its own id", async () => {
    answers = [503, 503, "ok"];
    const { r } = await extract({ retry: noSleep });
    expect(r.ok).toBe(true);
    expect(requests).toBe(3);
    expect(events()).toEqual(["request_started", "request_error", "request_started", "request_error", "request_started", "response_received"]);
    const lines = logLines();
    expect(lines[1]!.error).toMatchObject({ type: "http", httpStatus: 503 });
    expect(lines.map((l) => l.attempt)).toEqual([1, 1, 2, 2, 3, 3]);
    const ids = lines.map((l) => l.requestId);
    expect(new Set(ids).size).toBe(3);
    expect([ids[0] === ids[1], ids[2] === ids[3], ids[4] === ids[5]]).toEqual([true, true, true]);
    expect(new Set(lines.map((l) => l.extractionId)).size).toBe(1);
  });

  it("timeout: request_started then request_timeout; never retried", async () => {
    answers = ["hang"];
    const { r } = await extract({ requestTimeoutMs: 50 });
    expect(r).toMatchObject({ ok: false, stage: "timeout" });
    expect(requests).toBe(1);
    expect(events()).toEqual(["request_started", "request_timeout"]);
    expect(logLines()[1]).toMatchObject({ attempt: 1, timeoutMs: 50 });
    expect(logLines()[1]!.durationMs).toBeGreaterThanOrEqual(40);
  });

  it("network failure: request_error of type network, with the key redacted", async () => {
    answers = ["network", "network", "network", "network"];
    const { r } = await extract({ retry: noSleep });
    expect(r.ok).toBe(false);
    const errors = logLines().filter((l) => l.event === "request_error");
    expect(errors.length).toBe(requests);
    expect(errors[0]!.error).toMatchObject({ type: "network", httpStatus: null });
    expect(rawLog()).not.toContain(DUMMY_KEY);
    expect(rawLog()).toContain("[REDACTED]");
  });
});

describe("logging never changes extraction", () => {
  const scenarios: [string, Answer[], object][] = [
    ["success", ["ok"], {}],
    ["503 then success", [503, "ok"], { retry: noSleep }],
    ["503 until retries run out", [503, 503, 503, 503, 503, 503], { retry: noSleep }],
    ["400 (not retried)", [400], { retry: noSleep }],
    ["timeout", ["hang"], { requestTimeoutMs: 30 }],
  ];
  for (const [name, plan, options] of scenarios) {
    it(`${name}: same result and same number of requests with and without the log`, async () => {
      answers = [...plan];
      const plain = await extractQuotation(kaveri.text, { supplierName: kaveri.supplierName, ...options });
      const plainRequests = requests;
      requests = 0;
      answers = [...plan];
      const { r: logged } = await extract(options);
      expect(logged).toEqual(plain);
      expect(requests).toBe(plainRequests);
      expect(logLines().filter((l) => l.event === "request_started")).toHaveLength(plainRequests);
    });
  }

  it("a log directory that cannot be written does not affect extraction", async () => {
    answers = ["ok"];
    const log = extractionRequestLog({ model: "m", sourceText: "x", dir: join(dir, "file-not-dir", "\0bad") });
    const r = await extractQuotation(kaveri.text, { supplierName: kaveri.supplierName, onModelEvent: log.record });
    expect(r.ok).toBe(true);
  });
});

describe("through the extract_quotation tool", () => {
  const ctx = { abortSignal: new AbortController().signal, callId: "call_test_1", session: { id: "session_test", turn: { id: "turn_7", sequence: 7 } } } as never;

  it("logs the request with eve's ids, then links it to the saved quotation id", async () => {
    answers = ["ok"];
    const out = (await extractTool.execute({ text: kaveri.text, supplierName: kaveri.supplierName }, ctx)) as { quotationId: number; status: string };
    expect(out.status).toBe("extracted");
    expect(events()).toEqual(["request_started", "response_received", "extraction_saved"]);
    const lines = logLines();
    expect(new Set(lines.map((l) => l.extractionId)).size).toBe(1);
    expect(lines[0]).toMatchObject({ kind: "quotation_extraction", eve: { sessionId: "session_test", turnId: "turn_7", callId: "call_test_1" } });
    expect(lines[2]).toMatchObject({ quotationId: out.quotationId, status: "extracted" });
    const store = openQuotationStore(process.env.QUOTEWISE_DB_PATH);
    try {
      expect(store.get(out.quotationId)?.status).toBe("extracted");
    } finally {
      store.close();
    }
  });

  it("a failed extraction is logged and linked to its failed record", async () => {
    answers = [400];
    const out = (await extractTool.execute({ text: kaveri.text, supplierName: kaveri.supplierName }, ctx)) as { quotationId: number; status: string };
    expect(out.status).toBe("failed");
    expect(requests).toBe(1);
    expect(events()).toEqual(["request_started", "request_error", "extraction_saved"]);
    expect(logLines()[1]!.error).toMatchObject({ type: "http", httpStatus: 400 });
    expect(logLines()[2]).toMatchObject({ quotationId: out.quotationId, status: "failed", failureStage: "model_call" });
  });

  it("writes no key, prompt, supplier text or model reply", async () => {
    answers = ["ok"];
    await extractTool.execute({ text: kaveri.text, supplierName: kaveri.supplierName }, ctx);
    const raw = rawLog();
    expect(raw).not.toContain(DUMMY_KEY);
    expect(raw).not.toContain("Namaste ji");
    expect(raw).not.toContain("Minimum order");
    expect(raw).not.toContain("Quotation text:"); // the prompt
    expect(raw).not.toContain(REPLY.slice(0, 40)); // the reply
    expect(logLines()[0]!.quote).toEqual({ chars: kaveri.text.length, sha256: expect.stringMatching(/^[0-9a-f]{16}$/) });
  });
});

describe("redact", () => {
  it("removes Google keys, key= parameters and the configured key", () => {
    expect(redact(`x AIzaSyA1234567890abcdefghijklmnopqrstu y`)).toBe("x [REDACTED] y");
    expect(redact(`https://g.example/v1?alt=sse&key=secret123&x=1`)).toBe("https://g.example/v1?alt=sse&key=[REDACTED]&x=1");
    expect(redact(`bearer ${DUMMY_KEY}`)).not.toContain(DUMMY_KEY);
  });
});
