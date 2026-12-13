/**
 * Duplicate protection for extract_quotation (agent/lib/extract-once.ts), with the network
 * BLOCKED: `globalThis.fetch` is stubbed (it plays Google, counts requests, and rejects anything
 * unplanned), and a dummy key is set before any import. The real tool, provider, extraction,
 * retry policy and storage run; only HTTP is fake.
 *
 * Includes a replay of the live Kaveri incident (2026-12-13, eve session 24464): in one turn, the
 * first call timed out after 240 s and saved failed record 2; the model then called again by
 * itself, which made a second extraction. Now the second call is a duplicate and makes no request.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.GOOGLE_GENERATIVE_AI_API_KEY = "AIzaDummyKeyForMockedTests_0123456789abcdef";
});

const { default: extractTool } = await import("../agent/tools/extract_quotation");
const { extractOnce, resetDuplicateGuard, RECENT_DUPLICATE_WINDOW_MS } = await import("../agent/lib/extract-once");
const { savedExtractionView } = await import("../agent/lib/saved-analysis");
const { openQuotationStore } = await import("../agent/lib/store");
const { challengeQuoteTexts } = await import("./fixtures/challenge-quote-texts");
const { meenaRequirement } = await import("./fixtures/challenge-quotes");
const { faithfulReply } = await import("./fixtures/scripted-replies");

const kaveri = challengeQuoteTexts.find((t) => t.supplierName === "Kaveri Packwell")!;
const REPLY = faithfulReply("Kaveri Packwell");

type Answer = "ok" | 400 | "hang";
let dir = "";
let requests = 0;
let answers: Answer[] = [];
/** When set, "ok" answers with this reply instead of Kaveri's faithful one. */
let replyOverride: string | undefined;

const googleText = (text: string) =>
  new Response(JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP", index: 0 }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
const google400 = () =>
  new Response(JSON.stringify({ error: { code: 400, message: "Bad request", status: "INVALID_ARGUMENT" } }), { status: 400, headers: { "content-type": "application/json" } });

beforeEach(() => {
  resetDuplicateGuard();
  dir = mkdtempSync(join(tmpdir(), "quotewise-dup-"));
  process.env.QUOTEWISE_DB_PATH = join(dir, "quotewise.db");
  process.env.QUOTEWISE_LOG_DIR = join(dir, "logs");
  requests = 0;
  answers = [];
  replyOverride = undefined;
  vi.stubGlobal("fetch", (_url: string | URL, init?: RequestInit) => {
    requests++;
    const next = answers.shift();
    if (next === undefined) return Promise.reject(new Error("network blocked: unplanned request"));
    if (next === "ok") return Promise.resolve(googleText(replyOverride ?? REPLY));
    if (next === "hang") return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true }));
    return Promise.resolve(google400());
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete process.env.QUOTEWISE_DB_PATH;
  delete process.env.QUOTEWISE_LOG_DIR;
  rmSync(dir, { recursive: true, force: true });
});
afterAll(() => {
  delete process.env.GOOGLE_GENERATIVE_AI_API_KEY;
});

type Ctx = Parameters<typeof extractTool.execute>[1];
type Input = Parameters<typeof extractTool.execute>[0];
type AnyResult = Exclude<Awaited<ReturnType<typeof extractTool.execute>>, AsyncIterable<unknown>>;
type Result = Extract<AnyResult, { saved: true }>;
let callNo = 0;
/** An eve tool context: one session and turn; every call gets its own call id, as in eve. */
const eveCtx = (turnId: string, sessionId = "session_01M9Q8GN9QE3N7Q151SMBSK718") =>
  ({ abortSignal: new AbortController().signal, callId: `call_${++callNo}`, session: { id: sessionId, turn: { id: turnId } } }) as unknown as Ctx;
const noEveCtx = () => ({ abortSignal: new AbortController().signal }) as unknown as Ctx;

/** The incident's exact arguments. */
const kaveriInput: Input = { text: kaveri.text, supplierName: "Kaveri Packwell", requirement: meenaRequirement };
/** A follow-up for the same order: by its procurement id (a repeated requirement alone is asked about). */
const sameOrder = (r: { procurementId: number | null }): Input => ({ ...kaveriInput, requirement: undefined, procurementId: r.procurementId ?? undefined });
/** A saved result; fails the test if the tool asked for identity clarification instead. */
const call = async (input: Input, ctx: Ctx) => {
  const r = (await extractTool.execute(input, ctx)) as AnyResult;
  if (!r.saved) throw new Error(`expected a saved result, got ${JSON.stringify(r)}`);
  return r;
};
const records = () => {
  const store = openQuotationStore();
  try {
    return store.list();
  } finally {
    store.close();
  }
};
const logEvents = () =>
  readdirSync(join(dir, "logs")).flatMap((f) =>
    readFileSync(join(dir, "logs", f), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>),
  );

/** First call of the incident: the request hangs and our 240 s timeout cancels it (fake clock). */
async function timedOutCall(ctx: Ctx): Promise<Result> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  answers = ["hang"];
  const pending = call(kaveriInput, ctx);
  await vi.waitUntil(() => requests === 1);
  await vi.advanceTimersByTimeAsync(240_000);
  const result = await pending;
  vi.useRealTimers();
  return result;
}

describe("the live Kaveri incident, replayed", () => {
  it("timeout then the model's own second call in the same turn: no second request, the failed record is returned as a duplicate", async () => {
    const first = await timedOutCall(eveCtx("turn_0"));
    expect(first).toMatchObject({ saved: true, quotationId: 1, status: "failed", duplicate: false, failure: { stage: "timeout" } });
    expect(requests).toBe(1);

    // What the model did next in the live run: the same arguments, a new call id, the same turn.
    const second = await call(kaveriInput, eveCtx("turn_0"));
    expect(requests).toBe(1); // previously a second extraction (live record 3)
    expect(second).toMatchObject({
      saved: true,
      quotationId: 1,
      status: "failed",
      duplicate: true,
      originalQuotationId: 1,
      duplicateReason: "same_turn",
      failure: { stage: "timeout", message: "No response from the model within 240 s; request cancelled." },
    });
    expect((second as { note: string }).note).toMatch(/not retried.*buyer asks in a new message/i);
    expect(records().map((r) => [r.id, r.status])).toEqual([[1, "failed"]]);
    expect(logEvents().map((l) => l.event)).toEqual(["request_started", "request_timeout", "extraction_saved", "duplicate_reused"]);
    expect(logEvents().at(-1)).toMatchObject({ quotationId: 1, status: "failed", failureStage: "timeout", duplicateReason: "same_turn" });
  });

  it("a retry the buyer asks for in a later turn makes a new attempt and keeps the failed record unchanged", async () => {
    const failed = await timedOutCall(eveCtx("turn_0"));
    const failedBefore = records()[0];

    answers = ["ok"];
    const retry = await call({ ...sameOrder(failed), supplierId: failed.supplierId }, eveCtx("turn_1"));
    expect(requests).toBe(2);
    expect(retry).toMatchObject({ quotationId: 2, status: "extracted", duplicate: false });
    expect(records().map((r) => [r.id, r.status])).toEqual([
      [1, "failed"],
      [2, "extracted"],
    ]);
    expect(records()[0]).toEqual(failedBefore); // never overwritten
  });

  it("a failed attempt with no eve turn is not blocked: it can be retried (failures are never reused across turns)", async () => {
    answers = [400, "ok"];
    const failed = await call(kaveriInput, noEveCtx());
    expect(failed).toMatchObject({ quotationId: 1, status: "failed", duplicate: false });
    expect(await call({ ...sameOrder(failed), supplierId: failed.supplierId }, noEveCtx())).toMatchObject({ quotationId: 2, status: "extracted", duplicate: false });
    expect(requests).toBe(2);
  });
});

describe("concurrent identical calls share one extraction", () => {
  it("success: one request, one record, both calls get it; the second is marked in_progress", async () => {
    answers = ["ok"];
    const [a, b] = await Promise.all([call(kaveriInput, eveCtx("turn_0")), call(kaveriInput, eveCtx("turn_0"))]);
    expect(requests).toBe(1);
    expect(records()).toHaveLength(1);
    expect(a).toMatchObject({ quotationId: 1, status: "extracted", duplicate: false });
    expect(b).toMatchObject({ quotationId: 1, status: "extracted", duplicate: true, originalQuotationId: 1, duplicateReason: "in_progress" });
    const { duplicate: _a, ...aView } = a as Record<string, unknown>;
    const { duplicate: _b, originalQuotationId: _o, originalMessageId: _m, duplicateReason: _r, note: _n, ...bView } = b as Record<string, unknown>;
    expect(bView).toEqual(aView);
  });

  it("failure: the waiting call gets the same failed record and does not extract again", async () => {
    answers = [400];
    const [a, b] = await Promise.all([call(kaveriInput, noEveCtx()), call(kaveriInput, noEveCtx())]);
    expect(requests).toBe(1);
    expect(records()).toHaveLength(1);
    expect(a).toMatchObject({ quotationId: 1, status: "failed", duplicate: false });
    expect(b).toMatchObject({ quotationId: 1, status: "failed", duplicate: true, originalQuotationId: 1, duplicateReason: "in_progress" });
  });

  it("different quotes at the same time are not merged", async () => {
    const sharma = challengeQuoteTexts.find((t) => t.supplierName === "Sharma Traders")!;
    answers = ["ok", "ok"];
    const [a, b] = await Promise.all([call(kaveriInput, noEveCtx()), call({ text: sharma.text, supplierName: sharma.supplierName }, noEveCtx())]);
    expect(requests).toBe(2);
    expect([a.duplicate, b.duplicate]).toEqual([false, false]);
    expect(records()).toHaveLength(2);
  });
});

describe("a quote extracted recently is reused", () => {
  it("same quote in a later turn or session: no request, original id, duplicate: true", async () => {
    answers = ["ok"];
    await call(kaveriInput, eveCtx("turn_0"));
    const again = await call(kaveriInput, eveCtx("turn_5", "session_other"));
    const noEve = await call({ ...kaveriInput, supplierName: "  kaveri   PACKWELL " }, noEveCtx()); // same supplier, other spelling
    const noName = await call({ text: `\n${kaveri.text}  ` }, noEveCtx()); // surrounding whitespace only
    expect(requests).toBe(1);
    for (const r of [again, noEve, noName]) expect(r).toMatchObject({ quotationId: 1, duplicate: true, originalQuotationId: 1, duplicateReason: "recently_saved" });
    expect((again as { note: string }).note).toMatch(/already extracted and saved \(quotation 1\)/);
    expect(records()).toHaveLength(1);
  });

  it("a changed requirement reuses the saved extraction but recalculates the cost", async () => {
    answers = ["ok"];
    const first = await call(kaveriInput, eveCtx("turn_0"));
    const bigger = { ...meenaRequirement, quantity: 2000 };
    const again = await call({ ...kaveriInput, requirement: bigger }, eveCtx("turn_1"));
    expect(requests).toBe(1);
    expect(again).toMatchObject({ duplicate: true, originalQuotationId: 1 });
    const expected = savedExtractionView(records()[0]!, bigger);
    expect(expected.status === "extracted" && again.status === "extracted").toBe(true);
    if (expected.status !== "extracted" || again.status !== "extracted" || first.status !== "extracted") return;
    expect(again.cost).toEqual(expected.cost);
    expect(again.questions).toEqual(expected.questions);
    expect(again.cost).not.toEqual(first.cost);
  });

  it("after the 15-minute window the same message is extracted again, and applied to the same quotation (no change)", async () => {
    answers = ["ok", "ok"];
    const t0 = new Date();
    const saved = (o: Awaited<ReturnType<typeof extractOnce>>) => {
      if (o.kind !== "saved") throw new Error(o.message);
      return o;
    };
    const first = saved(await extractOnce({ sourceText: kaveri.text, supplier: { name: kaveri.supplierName } }, { now: () => t0 }));
    const inside = saved(await extractOnce({ sourceText: kaveri.text, supplier: { name: kaveri.supplierName } }, { now: () => new Date(t0.getTime() + RECENT_DUPLICATE_WINDOW_MS - 1000) }));
    const after = saved(
      await extractOnce({ sourceText: kaveri.text, supplier: { supplierId: first.supplier.id } }, { now: () => new Date(t0.getTime() + RECENT_DUPLICATE_WINDOW_MS + 1000) }),
    );
    expect([first.duplicate, inside.duplicate, after.duplicate]).toEqual([undefined, "recently_saved", undefined]);
    expect([first.quotation.id, inside.quotation.id, after.quotation.id]).toEqual([1, 1, 1]);
    expect([first.action, after.action]).toEqual(["created", "unchanged"]);
    expect(requests).toBe(2);
  });
});

describe("new or corrected quotes are always extracted", () => {
  const corrected: Input = { ...kaveriInput, text: `${kaveri.text} Rate valid for 7 days.` };

  it("corrected text after a success, in the same turn: fresh extraction, applied to the same quotation", async () => {
    answers = ["ok"];
    const first = await call(kaveriInput, eveCtx("turn_0"));
    // The scripted reply for the corrected message also reads the new validity.
    replyOverride = faithfulReply("Kaveri Packwell", (q) => {
      q.validityDays = { status: "confirmed", value: 7, source: "Rate valid for 7 days" };
    });
    answers = ["ok"];
    const r = await call({ ...sameOrder(first), text: corrected.text, supplierId: first.supplierId }, eveCtx("turn_0"));
    expect(requests).toBe(2);
    expect(r).toMatchObject({ quotationId: 1, duplicate: false, action: "updated", update: { changed: ["validityDays"] } });
  });

  it("corrected text after a failure, in the same turn: fresh extraction; the failure is kept", async () => {
    answers = [400, "ok"];
    const failed = await call(kaveriInput, eveCtx("turn_0"));
    const r = await call({ ...sameOrder(failed), text: corrected.text, supplierId: failed.supplierId }, eveCtx("turn_0"));
    expect(requests).toBe(2);
    expect(r).toMatchObject({ quotationId: 2, status: "extracted", duplicate: false });
    expect(records().map((x) => x.status)).toEqual(["failed", "extracted"]);
  });

  it("the same text from a different named supplier is a different quote", async () => {
    answers = ["ok", "ok"];
    const first = await call(kaveriInput, eveCtx("turn_0"));
    const r = await call({ ...sameOrder(first), supplierName: "Kaveri Packwell Unit 2" }, eveCtx("turn_0"));
    expect(requests).toBe(2);
    expect(r).toMatchObject({ duplicate: false, quotationId: 2 });
  });
});

describe("history is per database", () => {
  it("never reuses a record from another database, even with the same session and turn ids", async () => {
    answers = [400];
    await call(kaveriInput, eveCtx("turn_0"));
    // Another database (for example a different QUOTEWISE_DB_PATH): its quotation 1 must not be reused.
    process.env.QUOTEWISE_DB_PATH = join(dir, "other.db");
    answers = ["ok"];
    const r = await call(kaveriInput, eveCtx("turn_0"));
    expect(r).toMatchObject({ quotationId: 1, status: "extracted", duplicate: false });
    expect(requests).toBe(2);
  });
});
