/**
 * Supplier identity, procurements, revised quotations and message history, through the real
 * `extract_quotation` and `compare_suppliers` tools, with the network BLOCKED: `fetch` is stubbed
 * (it plays Google with scripted replies, counts requests, and rejects anything unplanned), and a
 * dummy key is set before any import. Extraction, validation, merging and storage are real.
 *
 * Scenarios (numbered as in the milestone):
 *  1 same name, different businesses stay separate      8 changed or withdrawn terms never stay active
 *  2 same GSTIN → same supplier                          9 a failed update keeps the valid quotation
 *  3 verified phone matches without a GSTIN             10 every message stays in the history
 *  4 a name alone never merges                          11 a new procurement never overwrites
 *  5 a revised price updates in place                   12 duplicate calls still reuse the result
 *  6 delivery-only update keeps the price               13 same name + same text, different identity: not deduplicated
 *  7 partial update keeps facts and their evidence      14 migrating a version-1 database keeps records and ids
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.GOOGLE_GENERATIVE_AI_API_KEY = "AIzaDummyKeyForMockedTests_0123456789abcdef";
});

const { default: extractTool } = await import("../agent/tools/extract_quotation");
const { default: compareTool } = await import("../agent/tools/compare_suppliers");
const { resetDuplicateGuard } = await import("../agent/lib/extract-once");
const { MIGRATIONS, migrate, openQuotationStore } = await import("../agent/lib/store");
const { normalizeGstin, gstinInText, gstinsInText, phoneKey, resolveSupplier } = await import("../agent/lib/store/identity");
const { UNKNOWN_PRICE } = await import("../agent/lib/quote/schema");
const { challengeQuoteTexts } = await import("./fixtures/challenge-quote-texts");
const { challengeQuotes, meenaRequirement } = await import("./fixtures/challenge-quotes");
const { faithfulReply, toModelQuote } = await import("./fixtures/scripted-replies");
type QuotationFields = import("../agent/lib/quote/schema").QuotationFields;

const kaveri = challengeQuoteTexts.find((t) => t.supplierName === "Kaveri Packwell")!;
const GSTIN_A = "08ABCDE1234F1Z0";
const GSTIN_B = "08ABCDE9999K1ZL";

let dir = "";
let requests = 0;
/** Google answers with the next queued reply text (or an HTTP status); each answer is one request. */
let replies: (string | number)[] = [];

const googleText = (text: string) =>
  new Response(JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP", index: 0 }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

beforeEach(() => {
  resetDuplicateGuard();
  dir = mkdtempSync(join(tmpdir(), "quotewise-identity-"));
  process.env.QUOTEWISE_DB_PATH = join(dir, "quotewise.db");
  process.env.QUOTEWISE_LOG_DIR = join(dir, "logs");
  requests = 0;
  replies = [];
  vi.stubGlobal("fetch", async () => {
    requests++;
    const next = replies.shift();
    if (next === undefined) throw new Error("network blocked: unplanned request");
    if (typeof next === "number") {
      return new Response(JSON.stringify({ error: { code: next, message: "Bad request", status: "X" } }), { status: next, headers: { "content-type": "application/json" } });
    }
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

type Ctx = Parameters<typeof extractTool.execute>[1];
type Input = Parameters<typeof extractTool.execute>[0];
type AnyResult = Exclude<Awaited<ReturnType<typeof extractTool.execute>>, AsyncIterable<unknown>>;
type Saved = Extract<AnyResult, { saved: true }>;
type Clarify = Extract<AnyResult, { saved: false }>;
let callNo = 0;
const ctx = (turnId = "turn_0") =>
  ({ abortSignal: new AbortController().signal, callId: `call_${++callNo}`, session: { id: "session_identity", turn: { id: turnId } } }) as unknown as Ctx;
const run = async (input: Input, turn?: string) => (await extractTool.execute(input, ctx(turn))) as AnyResult;
const saved = async (input: Input, turn?: string): Promise<Saved> => {
  const r = await run(input, turn);
  if (!r.saved) throw new Error(`expected a saved result, got ${JSON.stringify(r)}`);
  return r;
};
const clarify = async (input: Input, turn?: string): Promise<Clarify> => {
  const r = await run(input, turn);
  if (r.saved) throw new Error(`expected a clarification, got ${JSON.stringify(r)}`);
  return r;
};
const extracted = (r: Saved) => {
  if (r.status !== "extracted") throw new Error(`expected extracted, got ${JSON.stringify(r)}`);
  return r;
};
const withStore = <T,>(fn: (s: ReturnType<typeof openQuotationStore>) => T) => {
  const s = openQuotationStore();
  try {
    return fn(s);
  } finally {
    s.close();
  }
};
const compare = async (input: Parameters<typeof compareTool.execute>[0]) => (await compareTool.execute(input, ctx())) as Exclude<Awaited<ReturnType<typeof compareTool.execute>>, AsyncIterable<unknown>>;

/** A reply for a revision message: every fact unknown except what `set` fills, plus the revision keys. */
function revisionReply(set: (q: QuotationFields) => void, extra: { replacement_words?: string; withdrawn?: { field: string; words: string }[] } = {}) {
  const q: QuotationFields = {
    supplier: { name: "Kaveri Packwell", channel: "whatsapp" },
    spec: { ply: { status: "unknown" }, dimensions: { status: "unknown" } },
    quotedQuantity: { status: "unknown" },
    pricing: structuredClone(UNKNOWN_PRICE),
    gst: { status: "unknown" },
    freight: { status: "unknown" },
    moq: { status: "unknown" },
    delivery: { status: "unknown" },
    paymentTerms: { status: "unknown" },
    validityDays: { status: "unknown" },
    inclusions: [],
    otherOffers: [],
    openQuestions: [],
    ambiguities: [],
    conflicts: [],
  };
  set(q);
  return JSON.stringify({ ...toModelQuote(q), ...extra });
}

const REVISED_PRICE = "Revised rate is ₹15 per box.";
const revisedPriceReply = () =>
  revisionReply((q) => {
    q.pricing.amountInr = { status: "confirmed", value: 15, source: "₹15 per box" };
    q.pricing.basis = { status: "confirmed", value: "per_piece", source: "₹15 per box" };
  });
const DELIVERY_ONLY = "Delivery will now take 7 days.";
const deliveryReply = () =>
  revisionReply((q) => {
    q.delivery = { status: "confirmed", value: { kind: "delivery", minDays: 7, maxDays: 7 }, source: "Delivery will now take 7 days" };
  });

/** Kaveri's first quote, saved through the tool as a new supplier in a procurement for Meena's requirement. */
async function kaveriFirst(extra: Partial<Input> = {}) {
  replies.push(faithfulReply("Kaveri Packwell"));
  return extracted(await saved({ text: kaveri.text, supplierName: "Kaveri Packwell", requirement: meenaRequirement, ...extra }));
}

describe("supplier identity", () => {
  it("1. two businesses with the same name but different GSTINs stay separate suppliers, each with its own quotation", async () => {
    const a = await kaveriFirst({ supplierGstin: GSTIN_A });
    replies.push(faithfulReply("Kaveri Packwell"));
    const b = extracted(await saved({ text: `${kaveri.text} (Jodhpur branch)`, supplierName: "Kaveri Packwell", supplierGstin: GSTIN_B, procurementId: a.procurementId! }));
    expect(b.supplierId).not.toBe(a.supplierId);
    expect(b.quotationId).not.toBe(a.quotationId);
    expect([a.action, b.action]).toEqual(["created", "created"]);
    expect(withStore((s) => [s.getSupplier(a.supplierId)!.gstin, s.getSupplier(b.supplierId)!.gstin])).toEqual([GSTIN_A, GSTIN_B]);
    // The comparison keeps them apart and says which is which.
    const c = await compare({ procurementId: a.procurementId! });
    if (!("rows" in c)) throw new Error("expected a comparison");
    expect(c.rows.map((r) => r.supplier).sort()).toEqual([`Kaveri Packwell (supplier ${a.supplierId})`, `Kaveri Packwell (supplier ${b.supplierId})`]);
  });

  it("2. the same GSTIN resolves to the same supplier, even under another spelling, and even when only the quote text carries it", async () => {
    expect(normalizeGstin("08abcde1234f1z0")).toBe(GSTIN_A);
    expect(normalizeGstin("08ABCDE1234F1Z1")).toBeUndefined(); // wrong check character
    const first = await kaveriFirst({ supplierGstin: GSTIN_A });
    replies.push(revisedPriceReply());
    const byGstin = extracted(await saved({ text: REVISED_PRICE, supplierName: "Kaveri Packwell Pvt. Ltd.", supplierGstin: "08abcde1234f1z0", procurementId: first.procurementId! }));
    expect(byGstin).toMatchObject({ supplierId: first.supplierId, quotationId: first.quotationId, action: "updated" });

    const inText = `GSTIN: ${GSTIN_A}. ${DELIVERY_ONLY}`;
    expect(gstinInText(inText)).toBe(GSTIN_A);
    replies.push(revisionReply((q) => (q.delivery = { status: "confirmed", value: { kind: "delivery", minDays: 7, maxDays: 7 }, source: "Delivery will now take 7 days" })));
    const fromText = await saved({ text: inText, procurementId: first.procurementId! });
    expect(fromText).toMatchObject({ supplierId: first.supplierId, quotationId: first.quotationId, action: "updated" });
    expect(withStore((s) => s.list())).toHaveLength(1);
  });

  it("3. with no GSTIN, a verified phone number matches the supplier (in any format); an email too", async () => {
    expect(phoneKey("+91 98290-12345")).toBe(phoneKey("09829012345"));
    const first = await kaveriFirst({ supplierPhone: "+91 98290-12345", contactsConfirmedByBuyer: true });
    replies.push(revisedPriceReply());
    const update = await saved({ text: REVISED_PRICE, supplierPhone: "09829012345", contactsConfirmedByBuyer: true, procurementId: first.procurementId! });
    expect(update).toMatchObject({ supplierId: first.supplierId, quotationId: first.quotationId, action: "updated", provisionalSupplier: false });

    replies.push(deliveryReply());
    const byEmail = await saved({ text: DELIVERY_ONLY, supplierId: first.supplierId, supplierEmail: "Sales@Kaveri.example", contactsConfirmedByBuyer: true, procurementId: first.procurementId! });
    expect(byEmail.supplierId).toBe(first.supplierId);
    replies.push(revisionReply((q) => (q.moq = { status: "confirmed", value: 500, source: "MOQ to 500" })));
    const again = await saved({ text: "We can reduce the MOQ to 500.", supplierEmail: "sales@kaveri.example", contactsConfirmedByBuyer: true, procurementId: first.procurementId! });
    expect(again.supplierId).toBe(first.supplierId);
  });

  it("4. a name alone never merges: the buyer is asked, nothing is read or applied (the message is kept); then the answer is used", async () => {
    const first = await kaveriFirst();
    expect(first.provisionalSupplier).toBe(true);
    const before = requests;
    const ask = await clarify({ text: "Naya rate ₹13/pc hai.", supplierName: "kaveri packwell" });
    expect(ask).toMatchObject({ needsClarification: true, reason: "ambiguous" });
    expect(ask.candidates).toEqual([expect.objectContaining({ supplierId: first.supplierId, name: "Kaveri Packwell", latestQuotationId: first.quotationId, provisional: true })]);
    expect(requests).toBe(before); // no model call
    expect(withStore((s) => [s.list().length, s.messages().map((m) => m.action)])).toEqual([1, ["created", "unresolved"]]);

    // The buyer says it is a different business with the same name.
    replies.push(revisionReply((q) => {
      q.pricing.amountInr = { status: "confirmed", value: 13, source: "₹13/pc" };
      q.pricing.basis = { status: "confirmed", value: "per_piece", source: "₹13/pc" };
    }));
    const other = await saved({ text: "Naya rate ₹13/pc hai.", supplierName: "Kaveri Packwell", newSupplier: true });
    expect(other.supplierId).not.toBe(first.supplierId);
    expect(other.action).toBe("created");

    // Now two suppliers share the name: both are offered, neither is picked.
    const two = await clarify({ text: "Delivery 3 din.", supplierName: "Kaveri Packwell" });
    expect(two.candidates.map((c) => c.supplierId)).toEqual([first.supplierId, other.supplierId]);

    // Conflicting evidence is never resolved by guessing.
    withStore((s) => s.addIdentifiers(first.supplierId, { gstin: GSTIN_A }));
    withStore((s) => s.addIdentifiers(other.supplierId, { contacts: [{ kind: "phone", value: "9829012345", key: "9829012345", verifiedBy: "buyer" }] }));
    const conflict = await clarify({ text: "Delivery 3 din.", supplierGstin: GSTIN_A, supplierPhone: "9829012345", contactsConfirmedByBuyer: true });
    expect(conflict.reason).toBe("conflict");
    expect(requests).toBe(before + 1);
  });
});

describe("revised quotations", () => {
  it("5. a revised price updates the existing effective quotation in place: same id, no second quotation", async () => {
    const first = await kaveriFirst();
    replies.push(revisedPriceReply());
    const r = extracted(await saved({ text: REVISED_PRICE, supplierId: first.supplierId, procurementId: first.procurementId! }));
    expect(r).toMatchObject({ quotationId: first.quotationId, action: "updated", update: { changed: ["pricing"], withdrawn: [] }, duplicate: false });
    expect(r.quotation.pricing.amountInr).toEqual({ status: "confirmed", value: 15, source: "₹15 per box" });
    expect(withStore((s) => s.list({ effective: true }).map((q) => [q.id, q.revision]))).toEqual([[first.quotationId, 2]]);
    expect(withStore((s) => s.list())).toHaveLength(1);
    // Costs follow the revision.
    expect(r.cost?.lines.find((l) => l.item === "goods")?.amountInr).toBe(15 * 1000); // at the MOQ of 1,000, as before
  });

  it("6. a delivery-only update keeps the confirmed price (and its evidence)", async () => {
    const first = await kaveriFirst();
    replies.push(deliveryReply());
    const r = extracted(await saved({ text: DELIVERY_ONLY, quotationId: first.quotationId }));
    expect(r).toMatchObject({ quotationId: first.quotationId, action: "updated", update: { changed: ["delivery"] } });
    expect(r.quotation.pricing).toEqual(first.quotation.pricing);
    expect(r.quotation.pricing.amountInr.status).toBe("confirmed");
    expect(r.quotation.delivery).toEqual({ status: "confirmed", value: { kind: "delivery", minDays: 7, maxDays: 7 }, source: "Delivery will now take 7 days" });
  });

  it("7. a partial update changes only what it states; every other fact keeps its value, status and original evidence", async () => {
    const first = await kaveriFirst();
    replies.push(revisionReply((q) => (q.gst = { status: "confirmed", value: { mode: "inclusive" }, source: "GST is included" })));
    const r = extracted(await saved({ text: "GST is included in the revised rate.", supplierId: first.supplierId, procurementId: first.procurementId! }));
    expect(r.update).toEqual({ changed: ["gst"], withdrawn: [] });
    const { gst: newGst, ...rest } = r.quotation;
    const { gst: oldGst, ...before } = first.quotation;
    expect(rest).toEqual(before);
    expect(oldGst).not.toEqual(newGst);
    expect(newGst).toEqual({ status: "confirmed", value: { mode: "inclusive" }, source: "GST is included" });
    // The stored facts table shows the same: old evidence for old facts, new evidence for the new one.
    const facts = withStore((s) => s.db.prepare("SELECT path, source FROM quotation_facts WHERE quotation_id = ? AND path IN ('gst', 'pricing.amountInr')").all(first.quotationId));
    expect(Object.fromEntries(facts.map((f) => [f.path, f.source]))).toEqual({ gst: "GST is included", "pricing.amountInr": (first.quotation.pricing.amountInr as { source: string }).source });
  });

  it("8. a withdrawn or unclear term never stays active; a replacement carries nothing over; withdrawal words not in the message are ignored", async () => {
    const first = await kaveriFirst();
    const p = first.procurementId!;
    // Withdrawn.
    replies.push(revisionReply(() => {}, { withdrawn: [{ field: "delivery", words: "Delivery date abhi confirm nahi hai" }] }));
    const w = extracted(await saved({ text: "Delivery date abhi confirm nahi hai, baad mein batayenge.", supplierId: first.supplierId, procurementId: p }));
    expect(w.update).toEqual({ changed: [], withdrawn: ["delivery"] });
    expect(w.quotation.delivery).toEqual({ status: "unknown", note: 'Withdrawn or made unclear by the supplier\'s revision: "Delivery date abhi confirm nahi hai"' });
    expect(w.unknown).toContain("delivery");
    // Made unclear by the revision's own vague wording.
    replies.push(revisionReply((q) => q.ambiguities.push({ field: "gst", kind: "vague", wording: "GST ka dekh lenge", question: "Is GST included or extra?" })));
    const v = extracted(await saved({ text: "GST ka dekh lenge.", supplierId: first.supplierId, procurementId: p }));
    expect(v.update?.withdrawn).toEqual(["gst"]);
    expect(v.quotation.gst.status).toBe("unknown");
    // A withdrawal the model invented (words not in the message) is ignored: the price stays.
    replies.push(revisionReply(() => {}, { withdrawn: [{ field: "price", words: "old rate cancelled" }] }));
    const h = extracted(await saved({ text: "Thank you ji.", supplierId: first.supplierId, procurementId: p }));
    expect(h.action).toBe("unchanged");
    expect(h.quotation.pricing).toEqual(first.quotation.pricing);
    // Replaced as a whole: only what the new message says.
    replies.push(
      revisionReply(
        (q) => {
          q.pricing.amountInr = { status: "confirmed", value: 13, source: "₹13/pc" };
          q.pricing.basis = { status: "confirmed", value: "per_piece", source: "₹13/pc" };
        },
        { replacement_words: "Please ignore our earlier quotation" },
      ),
    );
    const rep = extracted(await saved({ text: "Please ignore our earlier quotation. New rate ₹13/pc.", supplierId: first.supplierId, procurementId: p }));
    expect(rep).toMatchObject({ action: "replaced", quotationId: first.quotationId });
    expect(rep.quotation.pricing.amountInr).toMatchObject({ value: 13 });
    expect([rep.quotation.moq.status, rep.quotation.spec.ply.status, rep.quotation.gst.status]).toEqual(["unknown", "unknown", "unknown"]);
    // A new price with no unit never borrows the old unit.
    replies.push(revisionReply((q) => (q.pricing.amountInr = { status: "confirmed", value: 12, source: "₹12" })));
    const noUnit = extracted(await saved({ text: "Ab ₹12 final.", supplierId: first.supplierId, procurementId: p }));
    expect(noUnit.quotation.pricing.basis.status).toBe("unknown");
  });

  it("9. a failed update keeps the last valid quotation exactly; the failed message is in the history", async () => {
    const first = await kaveriFirst();
    const before = withStore((s) => s.get(first.quotationId));
    replies.push("this is not json");
    const r = await saved({ text: REVISED_PRICE, supplierId: first.supplierId, procurementId: first.procurementId! });
    expect(r).toMatchObject({ action: "not_applied", quotationId: first.quotationId, status: "extracted", messageFailure: { stage: "unparseable_output" } });
    expect(withStore((s) => s.get(first.quotationId))).toEqual(before);
    replies.push(400);
    await saved({ text: DELIVERY_ONLY, supplierId: first.supplierId, procurementId: first.procurementId! });
    expect(withStore((s) => s.get(first.quotationId))).toEqual(before);
    expect(withStore((s) => s.messages({ quotationId: first.quotationId }).map((m) => [m.action, m.outcome, m.failure?.stage]))).toEqual([
      ["created", "extracted", undefined],
      ["not_applied", "failed", "unparseable_output"],
      ["not_applied", "failed", "model_call"],
    ]);
  });

  it("10. every incoming message stays in the append-only history, with its own extraction and what it changed", async () => {
    const first = await kaveriFirst();
    const p = first.procurementId!;
    replies.push(revisedPriceReply());
    await saved({ text: REVISED_PRICE, supplierId: first.supplierId, procurementId: p });
    replies.push(deliveryReply());
    await saved({ text: DELIVERY_ONLY, supplierId: first.supplierId, procurementId: p });
    replies.push("garbled");
    await saved({ text: "????", supplierId: first.supplierId, procurementId: p });
    const history = withStore((s) => s.messages({ supplierId: first.supplierId }));
    expect(history.map((m) => [m.sourceText, m.action, m.quotationId, m.procurementId])).toEqual([
      [kaveri.text, "created", first.quotationId, p],
      [REVISED_PRICE, "updated", first.quotationId, p],
      [DELIVERY_ONLY, "updated", first.quotationId, p],
      ["????", "not_applied", first.quotationId, p],
    ]);
    expect(history[1]!.extracted?.pricing.amountInr).toMatchObject({ value: 15 }); // its own facts, before merging
    expect(history[1]!.extracted?.delivery.status).toBe("unknown");
    expect(history[2]!.changes).toEqual({ changed: ["delivery"], withdrawn: [] });
    expect(history[0]!.eve).toMatchObject({ sessionId: "session_identity", turnId: "turn_0" });
    // Append-only.
    withStore((s) => {
      expect(() => s.db.prepare("UPDATE quotation_messages SET source_text = 'x'").run()).toThrow(/append-only/);
      expect(() => s.db.prepare("DELETE FROM quotation_messages").run()).toThrow(/append-only/);
    });
  });
});

describe("procurements", () => {
  it("11. a new requirement is a new procurement: its quote never overwrites the older one; the same order is named by its id", async () => {
    const first = await kaveriFirst();
    const bigger = { ...meenaRequirement, quantity: 2000 };
    replies.push(revisedPriceReply());
    const second = extracted(await saved({ text: REVISED_PRICE, supplierId: first.supplierId, requirement: bigger }));
    expect(second.procurementId).not.toBe(first.procurementId);
    expect(second.quotationId).not.toBe(first.quotationId);
    expect(second.action).toBe("created");
    expect(withStore((s) => extractedOf(s.get(first.quotationId)).quotation.pricing)).toEqual(first.quotation.pricing);
    // The same requirement again is not assumed to be the same order: asked, nothing read.
    const ask = await clarify({ text: DELIVERY_ONLY, supplierId: first.supplierId, requirement: { ...meenaRequirement } });
    expect(ask).toMatchObject({ reason: "procurement_unclear", procurementCandidates: [expect.objectContaining({ procurementId: first.procurementId })] });
    // Named by its id → an update of that one only.
    replies.push(deliveryReply());
    const third = await saved({ text: DELIVERY_ONLY, supplierId: first.supplierId, procurementId: first.procurementId! });
    expect(third).toMatchObject({ procurementId: first.procurementId, quotationId: first.quotationId, action: "updated" });
    expect(withStore((s) => extractedOf(s.get(second.quotationId)).quotation.delivery)).toEqual(second.quotation.delivery);
    // Comparing one procurement uses only its quotations.
    const c = await compare({ procurementId: second.procurementId! });
    expect(c).toMatchObject({ compared: 1, requirement: bigger });
  });
});

describe("duplicate protection with identities", () => {
  it("12. repeated calls for the same message still reuse the result (by supplier id, or name only)", async () => {
    const first = await kaveriFirst({ supplierGstin: GSTIN_A });
    const n = requests;
    const byId = await saved({ text: kaveri.text, supplierId: first.supplierId, requirement: meenaRequirement }, "turn_1");
    const byGstin = await saved({ text: kaveri.text, supplierGstin: GSTIN_A }, "turn_2");
    const byName = await saved({ text: kaveri.text, supplierName: "Kaveri Packwell" }, "turn_3");
    expect(requests).toBe(n);
    for (const r of [byId, byGstin, byName]) expect(r).toMatchObject({ duplicate: true, originalQuotationId: first.quotationId, duplicateReason: "recently_saved" });
    // Concurrent identical calls for a supplier not saved yet: one request, one supplier.
    replies.push(faithfulReply("Kaveri Packwell"));
    const [a, b] = await Promise.all([
      saved({ text: `${kaveri.text} `, supplierName: "Kaveri Packwell", supplierGstin: GSTIN_B, newSupplier: true }),
      saved({ text: `${kaveri.text} `, supplierName: "Kaveri Packwell", supplierGstin: GSTIN_B, newSupplier: true }),
    ]);
    expect(requests).toBe(n + 1);
    expect(a.supplierId).toBe(b.supplierId);
    expect(b).toMatchObject({ duplicate: true, duplicateReason: "in_progress" });
  });

  it("13. same name and identical text from two different businesses are not deduplicated", async () => {
    const a = await kaveriFirst({ supplierGstin: GSTIN_A });
    replies.push(faithfulReply("Kaveri Packwell"));
    const b = await saved({ text: kaveri.text, supplierName: "Kaveri Packwell", supplierGstin: GSTIN_B, procurementId: a.procurementId! });
    expect(b).toMatchObject({ duplicate: false, action: "created" });
    expect(b.supplierId).not.toBe(a.supplierId);
    expect(requests).toBe(2);
    // Same name and text, a phone the saved supplier does not have: asked, never folded into its result.
    const c = await clarify({ text: kaveri.text, supplierName: "Kaveri Packwell", supplierPhone: "9811122233" });
    expect(c.reason).toBe("ambiguous");
    expect(requests).toBe(2);
  });
});

describe("migration of an existing database", () => {
  it("14. a version-1 database opens: records, ids and texts kept, history back-filled, suppliers provisional and never merged", () => {
    const file = join(dir, "legacy.db");
    const db = new DatabaseSync(file);
    db.exec("PRAGMA foreign_keys = ON");
    migrate(db, [MIGRATIONS[0]!]);
    const at = "2026-12-13T08:18:15.181Z";
    db.prepare("INSERT INTO suppliers (id, name, name_key, created_at) VALUES (1, 'Kaveri Packwell', 'kaveri packwell', ?), (4, 'Om Cartons', 'om cartons', ?)").run(at, at);
    const q = JSON.stringify(challengeQuotes[0]);
    const insert = db.prepare(
      `INSERT INTO quotations (id, supplier_id, channel, source_text, status, failure_stage, failure_message, quotation_json, issues_json, created_at, updated_at)
       VALUES (?, ?, NULL, ?, ?, ?, ?, ?, '[]', ?, ?)`,
    );
    insert.run(1, 1, kaveri.text, "failed", "timeout", "No response from the model within 240 s; request cancelled.", null, at, at);
    insert.run(2, 1, kaveri.text, "failed", "timeout", "No response from the model within 240 s; request cancelled.", null, at, at);
    insert.run(3, 1, kaveri.text, "extracted", null, null, q, at, at);
    insert.run(7, 4, "Om quote", "failed", "model_call", "503", null, at, at);
    db.close();

    const store = openQuotationStore(file);
    try {
      expect(store.db.prepare("SELECT version FROM schema_migrations ORDER BY version").all()).toEqual([{ version: 1 }, { version: 2 }, { version: 3 }]);
      expect(store.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(store.list().map((r) => [r.id, r.supplier.id, r.status, r.sourceText, r.procurementId])).toEqual([
        [1, 1, "failed", kaveri.text, null],
        [2, 1, "failed", kaveri.text, null],
        [3, 1, "extracted", kaveri.text, null],
        [7, 4, "failed", "Om quote", null],
      ]);
      expect(store.list({ effective: true }).map((r) => r.id)).toEqual([3]);
      expect(store.effective(1, null)?.id).toBe(3);
      expect(store.messages().map((m) => [m.quotationId, m.action, m.outcome, m.legacy, m.receivedAt])).toEqual([
        [1, "created", "failed", true, at],
        [2, "created", "failed", true, at],
        [3, "created", "extracted", true, at],
        [7, "created", "failed", true, at],
      ]);
      expect(store.getSupplier(1)).toMatchObject({ name: "Kaveri Packwell", provisional: true, gstin: null });
      expect(store.getSupplier(4)).toMatchObject({ name: "Om Cartons", provisional: true });
      // A same-named supplier can now exist; the legacy one is not merged with it by name.
      const other = store.createSupplier("Kaveri Packwell", { gstin: GSTIN_A });
      expect(other.id).not.toBe(1);
      expect(store.suppliersNamed("KAVERI PACKWELL").map((s) => s.id)).toEqual([1, other.id]);
      // Opening again changes nothing.
      expect(migrate(store.db)).toEqual([]);
    } finally {
      store.close();
    }
  });
});

describe("hardening", () => {
  it("H1. a message whose sender is unclear is kept in the append-only history, with no supplier or quotation; the answer applies it without reading it again", async () => {
    const first = await kaveriFirst();
    const before = withStore((s) => s.get(first.quotationId));
    // Name only: asked before reading. Asked again in the same turn with nothing new: not appended twice.
    const ask = await clarify({ text: REVISED_PRICE, supplierName: "Kaveri Packwell" });
    expect((await clarify({ text: REVISED_PRICE, supplierName: "Kaveri Packwell" })).messageId).toBe(ask.messageId);
    expect(withStore((s) => s.getMessage(ask.messageId))).toMatchObject({
      action: "unresolved",
      outcome: "not_extracted",
      supplierId: null,
      quotationId: null,
      procurementId: null,
      sourceText: REVISED_PRICE,
      resolution: { reason: "ambiguous", candidateSupplierIds: [first.supplierId] },
      evidence: { name: "Kaveri Packwell" },
    });
    // Read, then unclear: no name given, and the quote's own name matches a saved supplier.
    replies.push(deliveryReply());
    const n = requests;
    const read = await clarify({ text: DELIVERY_ONLY });
    expect(requests).toBe(n + 1);
    expect(withStore((s) => s.getMessage(read.messageId))).toMatchObject({ action: "unresolved", outcome: "extracted", supplierId: null, quotationId: null });
    expect(withStore((s) => s.get(first.quotationId))).toEqual(before);
    // The buyer's answer: applied from the stored reading (no second request) and linked to the pending entry.
    const applied = await saved({ text: DELIVERY_ONLY, supplierId: first.supplierId, procurementId: first.procurementId! }, "turn_1");
    expect(requests).toBe(n + 1);
    expect(applied).toMatchObject({ action: "updated", quotationId: first.quotationId, update: { changed: ["delivery"] } });
    expect(withStore((s) => s.getMessage(applied.messageId)!.resolvesMessageId)).toBe(read.messageId);
    // Invalid evidence is kept too.
    expect((await clarify({ text: "GSTIN 08ABCDE1234F1Z1 hai", supplierGstin: "08ABCDE1234F1Z1" })).reason).toBe("invalid");
    expect(withStore((s) => s.messages().map((m) => m.action))).toEqual(["created", "unresolved", "unresolved", "updated", "unresolved"]);
    withStore((s) => expect(() => s.db.prepare("DELETE FROM quotation_messages WHERE action = 'unresolved'").run()).toThrow(/append-only/));
  });

  it("H2. an address identifies a supplier only together with the same name, and only when both addresses are verified", async () => {
    const ADDR = "Plot 12, Sitapura Industrial Area, Jaipur";
    const first = await kaveriFirst({ supplierAddress: ADDR, contactsConfirmedByBuyer: true });
    expect(first.provisionalSupplier).toBe(false);
    const n = requests;
    // A verified address alone (no name): never an identity.
    const alone = await clarify({ text: DELIVERY_ONLY, supplierAddress: ADDR.toUpperCase(), contactsConfirmedByBuyer: true });
    expect(alone).toMatchObject({ reason: "ambiguous", candidates: [expect.objectContaining({ supplierId: first.supplierId })] });
    // The same address under another name: not merged.
    expect((await clarify({ text: DELIVERY_ONLY, supplierName: "Sitapura Cartons", supplierAddress: ADDR, contactsConfirmedByBuyer: true })).reason).toBe("ambiguous");
    // The same name with an unverified address: asked, not matched.
    expect((await clarify({ text: DELIVERY_ONLY, supplierName: "Kaveri Packwell", supplierAddress: ADDR })).reason).toBe("ambiguous");
    expect(requests).toBe(n);
    // Name AND verified address: that supplier.
    replies.push(deliveryReply());
    const both = await saved({ text: DELIVERY_ONLY, supplierName: "kaveri packwell", supplierAddress: ADDR, contactsConfirmedByBuyer: true, procurementId: first.procurementId! });
    expect(both).toMatchObject({ supplierId: first.supplierId, quotationId: first.quotationId, action: "updated" });
  });

  it("H3. a phone or email that is not verified (e.g. read from the quote) never identifies a supplier; the buyer's confirmation does", async () => {
    const PHONE = "98290 12345";
    const first = await kaveriFirst({ supplierPhone: PHONE }); // passed without the buyer's confirmation
    expect(first.provisionalSupplier).toBe(true);
    expect(withStore((s) => s.getSupplier(first.supplierId)!.contacts)).toEqual([{ kind: "phone", value: PHONE, verifiedBy: "unconfirmed_input" }]);
    const n = requests;
    const ask = await clarify({ text: REVISED_PRICE, supplierPhone: "+91 9829012345" });
    expect(ask).toMatchObject({ reason: "ambiguous", candidates: [expect.objectContaining({ supplierId: first.supplierId, contacts: [`${PHONE} (unverified)`] })] });
    expect(requests).toBe(n);
    // The buyer confirms the number for this supplier: verified from now on.
    replies.push(revisedPriceReply());
    await saved({ text: REVISED_PRICE, supplierId: first.supplierId, supplierPhone: PHONE, contactsConfirmedByBuyer: true, procurementId: first.procurementId! });
    expect(withStore((s) => s.getSupplier(first.supplierId))).toMatchObject({ provisional: false, contacts: [{ kind: "phone", value: PHONE, verifiedBy: "buyer" }] });
    replies.push(deliveryReply());
    const byPhone = await saved({ text: DELIVERY_ONLY, supplierPhone: "09829012345", contactsConfirmedByBuyer: true, procurementId: first.procurementId! });
    expect(byPhone).toMatchObject({ supplierId: first.supplierId, quotationId: first.quotationId, action: "updated" });
  });

  it("H4. the buyer's GSTIN is never taken as the supplier's; a GSTIN whose owner is unclear is asked about", async () => {
    const BUYER = "27AAPFU0939F1ZV";
    expect(gstinsInText(`Our GSTIN ${GSTIN_A}, your GSTIN ${BUYER}`)).toEqual([
      { gstin: GSTIN_A, label: "supplier" },
      { gstin: BUYER, label: "buyer" },
    ]);
    // Labelled as the buyer's: ignored.
    replies.push(faithfulReply("Kaveri Packwell"));
    const a = await saved({ text: `${kaveri.text} Bill to your GSTIN ${BUYER}.`, supplierName: "Kaveri Packwell", requirement: meenaRequirement });
    expect(withStore((s) => s.getSupplier(a.supplierId)!.gstin)).toBeNull();
    // Unlabelled, the buyer's GSTIN not on record, no supplier has it: asked; nothing read or applied.
    const n = requests;
    const unclear = `GSTIN ${BUYER}. ${DELIVERY_ONLY}`;
    expect(await clarify({ text: unclear, supplierId: a.supplierId, procurementId: a.procurementId! })).toMatchObject({ reason: "gstin_unclear" });
    expect(requests).toBe(n);
    // The buyer says it is theirs: recorded as the buyer's; the message applies; the supplier gets no GSTIN.
    replies.push(deliveryReply());
    expect(await saved({ text: unclear, supplierId: a.supplierId, procurementId: a.procurementId!, buyerGstin: BUYER })).toMatchObject({ action: "updated", supplierId: a.supplierId });
    expect(withStore((s) => [s.buyerGstins(), s.getSupplier(a.supplierId)!.gstin])).toEqual([[BUYER], null]);
    // On record now: given as a supplier's GSTIN it is refused; unlabelled in a quote it is skipped.
    expect((await clarify({ text: `${DELIVERY_ONLY} ji`, supplierId: a.supplierId, supplierGstin: BUYER })).reason).toBe("invalid");
    // "Our GSTIN" is the supplier's; and with the buyer's on record, another unlabelled GSTIN is the supplier's.
    replies.push(deliveryReply());
    await saved({ text: `Our GSTIN ${GSTIN_A}. Bill to GSTIN ${BUYER}. ${DELIVERY_ONLY}`, supplierId: a.supplierId, procurementId: a.procurementId! });
    expect(withStore((s) => s.getSupplier(a.supplierId)!.gstin)).toBe(GSTIN_A);
    expect(withStore((s) => resolveSupplier(s, { name: "Om Cartons" }, `GSTIN ${GSTIN_B}, ${BUYER}`))).toMatchObject({ kind: "new", identifiers: { gstin: GSTIN_B } });
  });

  it("H5. a complete revised quote that does not say whether it replaces the earlier one is held for the buyer; then merged or replaced as told", async () => {
    const first = await kaveriFirst();
    const p = first.procurementId!;
    const before = withStore((s) => s.get(first.quotationId));
    const full = (rate: number, text: string) => {
      replies.push(
        revisionReply((q) => {
          q.pricing.amountInr = { status: "confirmed", value: rate, source: `₹${rate}/pc` };
          q.pricing.basis = { status: "confirmed", value: "per_piece", source: `₹${rate}/pc` };
          q.gst = { status: "confirmed", value: { mode: "exclusive", ratePercent: 18 }, source: "+ GST 18%" };
          q.delivery = { status: "confirmed", value: { kind: "delivery", minDays: 6, maxDays: 6 }, source: "Delivery 6 din" };
          q.validityDays = { status: "confirmed", value: 7, source: "Rate valid 7 days" };
        }),
      );
      return text;
    };
    const T1 = full(13, "Revised quote: rate ₹13/pc + GST 18%. Delivery 6 din. Rate valid 7 days.");
    const ask = await clarify({ text: T1, supplierId: first.supplierId, procurementId: p });
    expect(ask).toMatchObject({ reason: "replacement_unclear", quotationId: first.quotationId, omittedTerms: ["spec.ply", "spec.dimensions", "moq"] });
    expect(withStore((s) => s.get(first.quotationId))).toEqual(before);
    expect(withStore((s) => s.getMessage(ask.messageId))).toMatchObject({ action: "needs_confirmation", quotationId: first.quotationId, supplierId: first.supplierId, outcome: "extracted" });
    // "merge": the omitted terms stay, from the stored reading (no second request).
    const n = requests;
    const merged = extracted(await saved({ text: T1, supplierId: first.supplierId, procurementId: p, revisionMode: "merge" }));
    expect(requests).toBe(n);
    expect(merged).toMatchObject({ action: "updated", quotationId: first.quotationId });
    expect([merged.quotation.moq, merged.quotation.pricing.amountInr]).toEqual([first.quotation.moq, { status: "confirmed", value: 13, source: "₹13/pc" }]);
    expect(withStore((s) => s.getMessage(merged.messageId)!.resolvesMessageId)).toBe(ask.messageId);
    // Another complete quote, "replace": the omitted terms are dropped, not kept active.
    const T2 = full(12, "Final offer: rate ₹12/pc + GST 18%. Delivery 6 din. Rate valid 7 days.");
    expect((await clarify({ text: T2, supplierId: first.supplierId, procurementId: p })).omittedTerms).toEqual(["spec.ply", "spec.dimensions", "moq"]);
    const replaced = extracted(await saved({ text: T2, supplierId: first.supplierId, procurementId: p, revisionMode: "replace" }));
    expect(replaced).toMatchObject({ action: "replaced", quotationId: first.quotationId });
    expect([replaced.quotation.moq.status, replaced.quotation.spec.ply.status, replaced.quotation.pricing.amountInr]).toEqual(["unknown", "unknown", { status: "confirmed", value: 12, source: "₹12/pc" }]);
    expect(withStore((s) => s.messages({ quotationId: first.quotationId }).map((m) => m.action))).toEqual(["created", "needs_confirmation", "updated", "needs_confirmation", "replaced"]);
  });

  it("H6. an identical requirement never silently picks an existing order: an explicit id reuses it, newProcurement starts a separate one", async () => {
    const first = await kaveriFirst();
    const nilgiri = challengeQuoteTexts.find((t) => t.supplierName === "Nilgiri Boxes")!;
    const n = requests;
    const ask = await clarify({ text: nilgiri.text, supplierName: "Nilgiri Boxes", requirement: meenaRequirement });
    expect(ask).toMatchObject({ reason: "procurement_unclear", procurementCandidates: [expect.objectContaining({ procurementId: first.procurementId, quotationIds: [first.quotationId] })] });
    expect(requests).toBe(n);
    expect(withStore((s) => s.getMessage(ask.messageId))).toMatchObject({
      action: "unresolved",
      supplierId: null,
      quotationId: null,
      resolution: { reason: "procurement_unclear", candidateProcurementIds: [first.procurementId] },
    });
    expect(withStore((s) => s.suppliersNamed("Nilgiri Boxes"))).toEqual([]); // nothing created
    // Explicit id: the same order.
    replies.push(faithfulReply("Nilgiri Boxes"));
    expect(await saved({ text: nilgiri.text, supplierName: "Nilgiri Boxes", procurementId: first.procurementId! })).toMatchObject({ procurementId: first.procurementId, action: "created" });
    // newProcurement: a separate order with the same requirement; the first order's quotation is untouched.
    replies.push(deliveryReply());
    const separate = await saved({ text: DELIVERY_ONLY, supplierId: first.supplierId, requirement: meenaRequirement, newProcurement: true });
    expect(separate).toMatchObject({ action: "created" });
    expect(separate.procurementId).not.toBe(first.procurementId);
    expect(withStore((s) => extractedOf(s.get(first.quotationId)).quotation.delivery)).toEqual(first.quotation.delivery);
    // Two orders share the requirement now: both offered, neither picked.
    const two = await clarify({ text: REVISED_PRICE, supplierId: first.supplierId, requirement: meenaRequirement });
    expect(two.procurementCandidates?.map((c) => c.procurementId)).toEqual([first.procurementId, separate.procurementId]);
    // Both at once is refused; a quotation reference uses its own procurement.
    expect((await clarify({ text: REVISED_PRICE, supplierId: first.supplierId, procurementId: first.procurementId!, newProcurement: true })).reason).toBe("invalid");
    replies.push(revisedPriceReply());
    expect(await saved({ text: REVISED_PRICE, quotationId: first.quotationId, requirement: meenaRequirement })).toMatchObject({
      procurementId: first.procurementId,
      quotationId: first.quotationId,
      action: "updated",
    });
  });
});

function extractedOf<T extends { status: string } | undefined>(r: T) {
  if (r?.status !== "extracted") throw new Error("expected an extracted quotation");
  return r as Extract<NonNullable<T>, { status: "extracted" }>;
}
