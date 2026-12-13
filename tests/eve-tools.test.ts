/**
 * The eve tools on the SQLite store, WITHOUT any network: `globalThis.fetch` is stubbed to play
 * Google's part and to count every model request, and a dummy key is set before any import so
 * the real key is never loaded. The real tools, provider, prompt, parsing, validation, storage,
 * calculator and comparison run; only HTTP is fake. Each test gets its own database file
 * through QUOTEWISE_DB_PATH, which every tool call opens and closes.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.GOOGLE_GENERATIVE_AI_API_KEY = "dummy-key-for-mocked-tests";
});

const { default: extractTool } = await import("../agent/tools/extract_quotation");
const { default: compareTool } = await import("../agent/tools/compare_suppliers");
const { default: costTool } = await import("../agent/tools/calculate_landed_cost");
const { openQuotationStore } = await import("../agent/lib/store");
const { analyseQuotes } = await import("../agent/lib/quote/analyse");
const { challengeQuoteTexts } = await import("./fixtures/challenge-quote-texts");
const { meenaRequirement } = await import("./fixtures/challenge-quotes");
const { faithfulReply, scriptedModel } = await import("./fixtures/scripted-replies");

type Ctx = Parameters<typeof extractTool.execute>[1];
const ctx = { abortSignal: new AbortController().signal } as unknown as Ctx;

let dir = "";
let requests = 0;
/** Google answers with the next queued reply text; each answer is one model request. */
let replies: string[] = [];
const googleText = (text: string) =>
  new Response(JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP", index: 0 }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "quotewise-tools-"));
  process.env.QUOTEWISE_DB_PATH = join(dir, "quotewise.db");
  process.env.QUOTEWISE_LOG_DIR = join(dir, "logs"); // the tool's request log, never the real one
  requests = 0;
  replies = [];
  vi.stubGlobal("fetch", async () => {
    requests++;
    const next = replies.shift();
    if (next === undefined) throw new Error("unexpected model request");
    return googleText(next);
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.QUOTEWISE_DB_PATH;
  delete process.env.QUOTEWISE_LOG_DIR;
  rmSync(dir, { recursive: true, force: true });
});
afterAll(() => {
  delete process.env.GOOGLE_GENERATIVE_AI_API_KEY;
});

/** eve types a tool's return as a value or a stream; these tools return values. */
type Value<F extends (...a: never[]) => unknown> = Exclude<Awaited<ReturnType<F>>, AsyncIterable<unknown>>;
const extract = async (input: Parameters<typeof extractTool.execute>[0]) => (await extractTool.execute(input, ctx)) as Value<typeof extractTool.execute>;
const compare = async (input: Parameters<typeof compareTool.execute>[0]) => (await compareTool.execute(input, ctx)) as Value<typeof compareTool.execute>;
const ok = <T,>(r: T) => {
  if ((r as { status?: string }).status !== "extracted") throw new Error(`expected extracted, got ${JSON.stringify(r)}`);
  return r as Extract<T, { status: "extracted" }>;
};
/** A saved result (not a request for identity clarification). */
const saved = <T,>(r: T) => {
  if ((r as { saved?: boolean }).saved !== true) throw new Error(`expected a saved result, got ${JSON.stringify(r)}`);
  return r as Extract<T, { saved: true }>;
};
/** Extract the six challenge quotes through the tool, one model request each. */
async function extractSix() {
  const out = [];
  for (const t of challengeQuoteTexts) {
    replies.push(faithfulReply(t.supplierName));
    out.push(saved(await extract({ text: t.text, supplierName: t.supplierName, channel: t.channel })));
  }
  return out;
}
const withStore = <T>(fn: (s: ReturnType<typeof openQuotationStore>) => T) => {
  const s = openQuotationStore(process.env.QUOTEWISE_DB_PATH);
  try {
    return fn(s);
  } finally {
    s.close();
  }
};

describe("extract_quotation saves", () => {
  it("one extraction: one model request, saved, and the returned id reads back the same quotation and text", async () => {
    const t = challengeQuoteTexts.find((x) => x.supplierName === "Sharma Traders")!;
    replies.push(faithfulReply(t.supplierName));
    const r = ok(await extract({ text: t.text, supplierName: t.supplierName, channel: t.channel }));
    expect(requests).toBe(1);
    expect(r).toMatchObject({ saved: true, supplier: "Sharma Traders", status: "extracted", offers: 1 });
    const stored = withStore((s) => s.get(r.quotationId));
    expect(stored).toMatchObject({ status: "extracted", sourceText: t.text, channel: t.channel, supplier: { name: "Sharma Traders" } });
    if (stored?.status !== "extracted") throw new Error("not stored");
    const { rawText: _r, ...withoutText } = stored.quotation;
    expect(r.quotation).toEqual(withoutText);
    // Evidence, uncertainty and offers come back to the agent as stored.
    expect(r.quotation.pricing.amountInr).toMatchObject({ status: "confirmed", value: 12, source: "rate 12 rupaye hai" });
    expect(r.quotation.pricing.basis.status).toBe("unknown");
    expect(r.quotation.otherOffers[0]).toMatchObject({ wording: "agar 5-ply chahiye toh 19", condition: "agar 5-ply chahiye" });
    expect(r.unknown).toEqual(expect.arrayContaining(["pricing.basis", "gst", "freight", "moq", "delivery"]));
    expect(r.cost).toBeUndefined();
  });

  it("with a requirement, the extraction also returns the landed cost and every clarification question", async () => {
    const t = challengeQuoteTexts.find((x) => x.supplierName === "Sharma Traders")!;
    replies.push(faithfulReply(t.supplierName));
    const r = ok(await extract({ text: t.text, supplierName: t.supplierName, requirement: meenaRequirement }));
    expect(r.cost?.lines.find((l) => l.item === "goods")?.amountInr).toBeNull();
    expect(r.questions).toContain("You quoted ₹12. Is that per piece, per kg, or for the whole order?");
  });

  it("a failed extraction is saved as failed, with its text and reason, and the id reads it back", async () => {
    replies.push("this is not json");
    const t = challengeQuoteTexts.find((x) => x.supplierName === "Nilgiri Boxes")!;
    const r = saved(await extract({ text: t.text, supplierName: t.supplierName }));
    expect(requests).toBe(1);
    expect(r).toMatchObject({ saved: true, status: "failed", supplier: "Nilgiri Boxes", failure: { stage: "unparseable_output" } });
    expect(withStore((s) => s.get(r.quotationId))).toMatchObject({ status: "failed", sourceText: t.text, failure: { stage: "unparseable_output", modelOutput: "this is not json" } });
  });

  it("a failed extraction with no supplier name is saved under an 'Unnamed quote' label, not an invented name", async () => {
    replies.push("not json either");
    const r = saved(await extract({ text: "kuch bhi" }));
    expect(r).toMatchObject({ saved: true, status: "failed" });
    expect(r.supplier).toMatch(/^Unnamed quote \d{4}-/);
    expect(requests).toBe(1);
  });

  it("six suppliers are saved independently, each with its own id and text, and survive reopening", async () => {
    const out = await extractSix();
    expect(requests).toBe(6);
    expect(new Set(out.map((r) => r.quotationId)).size).toBe(6);
    expect(out.map((r) => [r.supplier, r.status])).toEqual(challengeQuoteTexts.map((t) => [t.supplierName, "extracted"]));
    const stored = withStore((s) => s.list());
    expect(stored.map((r) => r.sourceText)).toEqual(challengeQuoteTexts.map((t) => t.text));
    // A second process (a fresh handle on the same file) sees the same records.
    expect(withStore((s) => s.list())).toEqual(stored);
  });
});

describe("compare_suppliers reads the database", () => {
  it("compares the saved quotes with no model request, matching the full in-memory pipeline", async () => {
    await extractSix();
    expect(requests).toBe(6);
    const result = await compare({ requirement: meenaRequirement });
    expect(requests).toBe(6); // no model call to compare
    const pipeline = await analyseQuotes(
      challengeQuoteTexts.map((t) => ({ text: t.text, supplierName: t.supplierName, channel: t.channel })),
      meenaRequirement,
      { modelFor: (i) => scriptedModel(faithfulReply(i.supplierName!)) },
    );
    if (!("rows" in result)) throw new Error("expected a comparison");
    expect(result.compared).toBe(6);
    expect(result.rows).toEqual(pipeline.comparison.rows);
    expect(result.notes).toEqual(pipeline.comparison.notes);
    const sharma = result.suppliers.find((s) => s.supplier === "Sharma Traders")!;
    expect(sharma).toMatchObject({ status: "extracted" });
    if (sharma.status !== "extracted") throw new Error("Sharma");
    expect(sharma.questions).toContain("You quoted ₹12. Is that per piece, per kg, or for the whole order?");
    expect(sharma.cost.totals.isComplete).toBe(false);
  });

  it("recalculates for a new requirement from the same saved rows, still with no model request", async () => {
    await extractSix();
    const small = await compare({ requirement: meenaRequirement });
    const big = await compare({ requirement: { ...meenaRequirement, quantity: 2000 } });
    expect(requests).toBe(6);
    if (!("rows" in small) || !("rows" in big)) throw new Error("expected comparisons");
    expect(big.requirement.quantity).toBe(2000);
    expect(big.rows).not.toEqual(small.rows);
  });

  it("uses each supplier's effective quote (a failed revision does not replace it), and filters by name", async () => {
    const six = await extractSix();
    const kaveri = six.find((r) => r.supplier === "Kaveri Packwell")!;
    replies.push("garbled");
    const revision = await extract({ text: "revised but garbled", supplierName: "kaveri packwell", supplierId: kaveri.supplierId });
    expect(revision).toMatchObject({ action: "not_applied", quotationId: kaveri.quotationId, status: "extracted", messageFailure: { stage: "unparseable_output" } });
    const all = await compare({ requirement: meenaRequirement });
    if (!("rows" in all)) throw new Error("expected a comparison");
    expect(all.compared).toBe(6);
    expect(all.rows.find((r) => r.supplier === "Kaveri Packwell")).not.toMatchObject({ group: "failed" });
    const some = await compare({ requirement: meenaRequirement, suppliers: ["Om Cartons", "OM CARTONS", "Nobody Ltd"] });
    if (!("rows" in some)) throw new Error("expected a comparison");
    expect(some.compared).toBe(1);
    expect(some.notFound).toEqual(["Nobody Ltd"]);
    expect(requests).toBe(7);
  });

  it("with nothing saved, says so instead of comparing", async () => {
    expect(await compare({ requirement: meenaRequirement })).toMatchObject({ compared: 0, message: expect.stringMatching(/No saved quotations/) });
    expect(requests).toBe(0);
  });
});

describe("existing tools keep working", () => {
  it("calculate_landed_cost costs a quotation returned by extract_quotation", async () => {
    const t = challengeQuoteTexts.find((x) => x.supplierName === "Kaveri Packwell")!;
    replies.push(faithfulReply(t.supplierName));
    const r = ok(await extract({ text: t.text, supplierName: t.supplierName }));
    const cost = (await costTool.execute({ quotation: r.quotation, requirement: meenaRequirement }, ctx)) as Value<typeof costTool.execute>;
    expect(cost.lines.find((l) => l.item === "goods")).toMatchObject({ status: "confirmed" });
    expect(requests).toBe(1);
  });
});
