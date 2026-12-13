/**
 * Database persistence (node:sqlite), with the six challenge suppliers. No API calls:
 * `globalThis.fetch` is stubbed to fail and count, and extraction uses scripted model replies.
 *
 * Pins: migrations; exact round-trips of every fixture (also after closing and reopening the
 * file); unknown stays unknown (NULL, never a default); price amount and basis stored apart;
 * offers, evidence and uncertainty stored; failures stored; updates; list filters; supplier
 * identity; atomic saves; and comparison rerun from stored quotations with no model call,
 * matching the in-memory pipeline exactly.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { analyseQuotes, analyseStructured } from "../agent/lib/quote/analyse";
import type { Quotation } from "../agent/lib/quote/schema";
import { getPath, factPaths } from "../agent/lib/quote/validation/types";
import { analyseSaved, compareLatestSaved, extractAndSave } from "../agent/lib/saved-analysis";
import { MIGRATIONS, migrate, openDatabase, openQuotationStore, type QuotationStore, type StoredQuotation } from "../agent/lib/store";
import { challengeQuoteTexts } from "./fixtures/challenge-quote-texts";
import { challengeQuotes, meenaRequirement } from "./fixtures/challenge-quotes";
import { faithfulReply, scriptedModel } from "./fixtures/scripted-replies";

let dir = "";
let fetchCalls = 0;
let store: QuotationStore;
const dbFile = () => join(dir, "quotewise.db");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "quotewise-db-"));
  fetchCalls = 0;
  vi.stubGlobal("fetch", async () => {
    fetchCalls++;
    throw new Error("no network in store tests");
  });
  store = openQuotationStore(dbFile());
});
afterEach(() => {
  try {
    store.close();
  } catch {}
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

const textOf = (name: string) => challengeQuoteTexts.find((t) => t.supplierName === name)!;
/** Save the six hand-written fixtures as successful extractions. */
function saveFixtures(s = store) {
  return challengeQuotes.map((q) => {
    const t = textOf(q.supplier.name);
    return s.save({ sourceText: t.text, supplierName: t.supplierName, channel: t.channel }, { ok: true, quotation: q, issues: [] });
  });
}
const extracted = (r: StoredQuotation | undefined) => {
  if (r?.status !== "extracted") throw new Error(`expected an extracted quotation, got ${r?.status}`);
  return r;
};
const rows = (sql: string, ...args: (string | number)[]) => store.db.prepare(sql).all(...args) as Record<string, unknown>[];
const sharmaId = (saved: StoredQuotation[]) => saved.find((r) => r.supplier.name === "Sharma Traders")!.id;

describe("schema and migrations", () => {
  it("creates every table and records each version once", () => {
    const tables = rows("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").map((r) => r.name);
    expect(tables).toEqual(
      expect.arrayContaining(["schema_migrations", "suppliers", "quotations", "quotation_facts", "quotation_offers", "quotation_notes", "supplier_contacts", "procurements", "quotation_messages", "buyer_gstins"]),
    );
    expect(rows("SELECT version FROM schema_migrations ORDER BY version")).toEqual([{ version: 1 }, { version: 2 }, { version: 3 }]);
    expect(migrate(store.db)).toEqual([]); // already applied: nothing reruns
  });

  it("refuses a database newer than the code", () => {
    store.db.prepare("INSERT INTO schema_migrations VALUES (99, 'future', 'x')").run();
    store.close();
    expect(() => openDatabase(dbFile())).toThrow(/newer than this code knows/);
  });

  it("a failed migration leaves nothing behind", () => {
    const db = new DatabaseSync(":memory:");
    expect(() => migrate(db, [...MIGRATIONS, { version: 4, name: "broken", sql: "CREATE TABLE t2 (a); SELECT * FROM missing_table;" }])).toThrow();
    expect(db.prepare("SELECT version FROM schema_migrations ORDER BY version").all()).toEqual([{ version: 1 }, { version: 2 }, { version: 3 }]);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 't2'").all()).toEqual([]);
    db.close();
  });
});

describe("round trip of the six challenge suppliers", () => {
  it("every stored quotation reads back exactly as saved, with its text, supplier, channel and timestamps", () => {
    const saved = saveFixtures();
    for (const [i, q] of challengeQuotes.entries()) {
      const r = extracted(store.get(saved[i]!.id));
      expect(r.quotation).toEqual(q);
      expect(r.sourceText).toBe(textOf(q.supplier.name).text);
      expect(r.supplier.name).toBe(q.supplier.name);
      expect(r.channel).toBe(textOf(q.supplier.name).channel);
      expect(r.revision).toBe(1);
      expect(Date.parse(r.createdAt)).not.toBeNaN();
      expect(r.updatedAt).toBe(r.createdAt);
    }
  });

  it("survives closing and reopening the database file", () => {
    saveFixtures();
    store.close();
    store = openQuotationStore(dbFile());
    expect(store.list().map((r) => extracted(r).quotation)).toEqual(challengeQuotes);
  });

  it("every fact is stored with its status, value, evidence and uncertainty, exactly as in the quotation", () => {
    const saved = saveFixtures();
    for (const [i, q] of challengeQuotes.entries()) {
      const stored = rows("SELECT * FROM quotation_facts WHERE quotation_id = ? ORDER BY path", saved[i]!.id);
      expect(stored.map((r) => r.path)).toEqual([...factPaths(q)].sort());
      for (const r of stored) {
        const f = getPath(q, r.path as string) as Record<string, unknown>;
        expect(r.status, `${q.supplier.name} ${r.path}`).toBe(f.status);
        expect(r.value_json === null ? null : JSON.parse(r.value_json as string)).toEqual(f.status === "unknown" ? null : f.value);
        expect(r.source).toBe(f.status === "unknown" ? null : (f.source ?? null));
        expect(r.note).toBe(f.note ?? null);
        expect(r.estimate_basis).toBe(f.status === "estimated" ? f.basis : null);
      }
    }
  });

  it("unknown stays unknown: NULL in the database, 'unknown' when read back, never a default", () => {
    const saved = saveFixtures();
    const unknowns = rows("SELECT q.id, f.path FROM quotation_facts f JOIN quotations q ON q.id = f.quotation_id WHERE f.status = 'unknown'");
    expect(unknowns.length).toBeGreaterThan(20);
    expect(rows("SELECT COUNT(*) AS n FROM quotation_facts WHERE status = 'unknown' AND value_json IS NOT NULL")).toEqual([{ n: 0 }]);
    for (const u of unknowns) {
      const back = extracted(store.get(u.id as number)).quotation;
      expect(getPath(back, u.path as string), `${u.path}`).not.toHaveProperty("value");
    }
    // Sharma said nothing about GST, freight, MOQ or delivery.
    const sharma = extracted(store.get(sharmaId(saved))).quotation;
    for (const f of [sharma.gst, sharma.freight, sharma.moq, sharma.delivery]) expect(f.status).toBe("unknown");
  });
});

describe("price, offers and terms are stored apart", () => {
  it("Sharma: ₹12 kept, its basis unknown (NULL, not per piece), the 5-ply ₹19 kept as an offer", () => {
    const id = sharmaId(saveFixtures());
    expect(rows("SELECT price_amount_inr, price_amount_status, price_basis, price_basis_status, price_condition FROM quotations WHERE id = ?", id)).toEqual([
      { price_amount_inr: 12, price_amount_status: "confirmed", price_basis: null, price_basis_status: "unknown", price_condition: null },
    ]);
    expect(rows("SELECT wording, condition, price_amount_inr, price_amount_status, price_basis, price_basis_status FROM quotation_offers WHERE quotation_id = ?", id)).toEqual([
      { wording: "agar 5-ply chahiye toh 19", condition: "agar 5-ply chahiye", price_amount_inr: 19, price_amount_status: "confirmed", price_basis: null, price_basis_status: "unknown" },
    ]);
    const payment = rows("SELECT status, value_json, source FROM quotation_facts WHERE quotation_id = ? AND path = 'paymentTerms'", id)[0]!;
    expect(JSON.parse(payment.value_json as string)).toMatchObject({ cashDiscountPercent: 2 });
    expect(payment.source).toMatch(/cash/i);
  });

  it("each pricing convention is stored as stated: per piece, per kg with weight, lump sum with quantity", () => {
    saveFixtures();
    const price = rows(
      "SELECT s.name, price_amount_inr AS amount, price_basis AS basis, price_weight_per_box_kg AS kg, price_for_quantity AS qty FROM quotations q JOIN suppliers s ON s.id = q.supplier_id ORDER BY q.id",
    );
    expect(price).toEqual([
      { name: "Kaveri Packwell", amount: 14, basis: "per_piece", kg: null, qty: null },
      { name: "Nilgiri Boxes", amount: 13.5, basis: "per_piece", kg: null, qty: null },
      { name: "Arya Corrugators", amount: 42, basis: "per_kg", kg: 0.32, qty: null },
      { name: "Om Cartons", amount: 6500, basis: "lump_sum", kg: null, qty: 500 },
      { name: "Sharma Traders", amount: 12, basis: null, kg: null, qty: null },
      { name: "Pinnacle Pack Solutions", amount: 15, basis: "per_piece", kg: null, qty: null },
    ]);
  });

  it("GST, freight, MOQ, delivery and payment terms are each stored with their own status and source", () => {
    saveFixtures();
    const terms = rows("SELECT path, COUNT(*) AS n FROM quotation_facts WHERE path IN ('gst','freight','moq','delivery','paymentTerms') GROUP BY path ORDER BY path");
    expect(terms).toEqual(["delivery", "freight", "gst", "moq", "paymentTerms"].map((path) => ({ path, n: 6 })));
  });

  it("ambiguities and conflicts are stored with the supplier's words and the question", () => {
    const saved = saveFixtures();
    const expected = challengeQuotes.reduce((n, q) => n + q.ambiguities.length + q.conflicts.length, 0);
    expect(rows("SELECT COUNT(*) AS n FROM quotation_notes")).toEqual([{ n: expected }]);
    for (const [i, q] of challengeQuotes.entries()) {
      const notes = rows("SELECT kind, field, wording_json, question FROM quotation_notes WHERE quotation_id = ? ORDER BY position", saved[i]!.id);
      expect(notes.map((n) => [n.field, JSON.parse(n.wording_json as string), n.question])).toEqual([
        ...q.ambiguities.map((a) => [a.field, a.wording, a.question]),
        ...q.conflicts.map((c) => [c.field, c.statements, c.question]),
      ]);
    }
  });
});

describe("comparison from stored quotations, without a model", () => {
  it("matches the in-memory comparison of the same fixtures exactly", () => {
    saveFixtures();
    store.close();
    store = openQuotationStore(dbFile());
    const fromDb = compareLatestSaved(store, meenaRequirement);
    const inMemory = analyseStructured(challengeQuotes, meenaRequirement);
    expect(fromDb.comparison).toEqual(inMemory.comparison);
    expect(fromDb.suppliers.map((s) => s.ok && s.cost)).toEqual(inMemory.suppliers.map((s) => s.ok && s.cost));
    expect(fetchCalls).toBe(0);
  });

  it("extract once and save, then rerun from the database: same result as the full pipeline, no further model call", async () => {
    let modelCalls = 0;
    for (const t of challengeQuoteTexts) {
      const reply = faithfulReply(t.supplierName);
      const model = scriptedModel(reply);
      const generate = model.doGenerate.bind(model);
      model.doGenerate = async (o) => {
        modelCalls++;
        return generate(o);
      };
      const r = await extractAndSave(store, { sourceText: t.text, supplierName: t.supplierName, channel: t.channel }, { model });
      expect(r.status).toBe("extracted");
    }
    expect(modelCalls).toBe(6);
    const pipeline = await analyseQuotes(
      challengeQuoteTexts.map((t) => ({ text: t.text, supplierName: t.supplierName, channel: t.channel })),
      meenaRequirement,
      { modelFor: (i) => scriptedModel(faithfulReply(i.supplierName!)) },
    );
    store.close();
    store = openQuotationStore(dbFile());
    const fromDb = compareLatestSaved(store, meenaRequirement);
    expect(fromDb.comparison).toEqual(pipeline.comparison);
    expect(fromDb.suppliers.map((s) => s.ok && s.issues)).toEqual(pipeline.suppliers.map((s) => s.ok && s.issues));
    expect(modelCalls).toBe(6);
    expect(fetchCalls).toBe(0);
  });

  it("reruns for a different requirement from the same stored rows", () => {
    saveFixtures();
    const bigger = { ...meenaRequirement, quantity: 1000 };
    expect(compareLatestSaved(store, bigger).comparison).toEqual(analyseStructured(challengeQuotes, bigger).comparison);
  });

  it("Sharma is not costed from the database either", () => {
    saveFixtures();
    const sharma = compareLatestSaved(store, meenaRequirement).suppliers.find((s) => s.supplier === "Sharma Traders")!;
    if (!sharma.ok) throw new Error("expected Sharma to be stored as extracted");
    expect(sharma.cost.lines.find((l) => l.item === "goods")!.amountInr).toBeNull();
    expect(sharma.cost.flags.map((f) => f.code)).toContain("PRICE_BASIS_UNKNOWN");
  });
});

describe("failures, updates and listing", () => {
  it("a failed extraction is stored with its text, stage and model reply, and shows as failed in the comparison", async () => {
    const t = textOf("Nilgiri Boxes");
    const r = await extractAndSave(store, { sourceText: t.text, supplierName: t.supplierName, channel: t.channel }, { model: scriptedModel("not json at all") });
    expect(r).toMatchObject({ status: "failed", sourceText: t.text, supplier: { name: "Nilgiri Boxes" }, failure: { stage: "unparseable_output", modelOutput: "not json at all" } });
    expect(store.get(r.id)).toEqual(r);
    expect(rows("SELECT COUNT(*) AS n FROM quotation_facts WHERE quotation_id = ?", r.id)).toEqual([{ n: 0 }]);
    const row = compareLatestSaved(store, meenaRequirement).comparison.rows[0]!;
    expect(row).toMatchObject({ supplier: "Nilgiri Boxes", group: "failed" });
    expect(row.failure).toMatch(/^unparseable_output/);
  });

  it("an update (the supplier answered) replaces the data, keeps the text, bumps revision and updated time", () => {
    let t = 0;
    store.close();
    store = openQuotationStore(dbFile(), { now: () => new Date(Date.UTC(2026, 11, 13, 10, 0, t++)) });
    const id = sharmaId(saveFixtures());
    const before = extracted(store.get(id));
    const answered: Quotation = structuredClone(before.quotation);
    answered.pricing.basis = { status: "confirmed", value: "per_piece", source: "per piece hai" };
    const after = extracted(store.update(id, answered));
    expect(after).toMatchObject({ id, revision: 2, sourceText: before.sourceText, createdAt: before.createdAt });
    expect(after.updatedAt > before.updatedAt).toBe(true);
    expect(after.quotation.pricing.basis).toEqual({ status: "confirmed", value: "per_piece", source: "per piece hai" });
    expect(rows("SELECT price_basis, price_basis_status FROM quotations WHERE id = ?", id)).toEqual([{ price_basis: "per_piece", price_basis_status: "confirmed" }]);
    expect(rows("SELECT COUNT(*) AS n FROM quotation_facts WHERE quotation_id = ?", id)).toEqual([{ n: factPaths(answered).length }]);
    expect(rows("SELECT COUNT(*) AS n FROM quotation_offers WHERE quotation_id = ?", id)).toEqual([{ n: 1 }]);
    // Now costed: 500 × ₹12.
    const sharma = analyseSaved([after], meenaRequirement).suppliers[0]!;
    expect(sharma.ok && sharma.cost.lines.find((l) => l.item === "goods")!.amountInr).toBe(6000);
  });

  it("an invalid quotation is refused and nothing is written", () => {
    const bad = { ...structuredClone(challengeQuotes[0]!), pricing: { amountInr: { status: "confirmed", value: -5 } } } as unknown as Quotation;
    expect(() => store.save({ sourceText: "x", supplierName: "Bad Co" }, { ok: true, quotation: bad, issues: [] })).toThrow();
    expect(rows("SELECT COUNT(*) AS n FROM quotations")).toEqual([{ n: 0 }]);
    expect(rows("SELECT COUNT(*) AS n FROM suppliers")).toEqual([{ n: 0 }]);
    expect(() => store.update(12345, challengeQuotes[0]!)).toThrow(/No stored quotation/);
  });

  it("a name is never an identity: a name-only save makes a new provisional supplier; supplierId reuses one; list filters", () => {
    const saved = saveFixtures();
    const kaveri = challengeQuotes[0]!;
    const kaveriId = saved.find((r) => r.supplier.name === "Kaveri Packwell")!.supplier.id;
    const sameName = store.save({ sourceText: "another quote", supplierName: "  kaveri   PACKWELL " }, { ok: true, quotation: kaveri, issues: [] });
    const sameSupplier = store.save({ sourceText: "revised quote", supplierId: kaveriId }, { ok: true, quotation: kaveri, issues: [] });
    store.save({ sourceText: "garbled", supplierName: "Unknown Sender" }, { ok: false, stage: "unparseable_output", message: "bad", rawText: "garbled" });
    expect(sameName.supplier.id).not.toBe(kaveriId);
    expect(store.getSupplier(sameName.supplier.id)).toMatchObject({ name: "kaveri   PACKWELL", provisional: true });
    expect(sameSupplier.supplier).toEqual({ id: kaveriId, name: "Kaveri Packwell" });
    expect(rows("SELECT COUNT(*) AS n FROM suppliers")).toEqual([{ n: 8 }]);
    expect(store.list({ supplier: "KAVERI packwell" }).map((r) => r.sourceText)).toEqual([textOf("Kaveri Packwell").text, "another quote", "revised quote"]);
    expect(store.list({ supplierId: kaveriId }).map((r) => r.sourceText)).toEqual([textOf("Kaveri Packwell").text, "revised quote"]);
    expect(store.list({ status: "failed" }).map((r) => r.supplier.name)).toEqual(["Unknown Sender"]);
    const latest = store.list({ latestPerSupplier: true });
    expect(latest).toHaveLength(8);
    expect(latest.find((r) => r.supplier.id === kaveriId)!.id).toBe(sameSupplier.id);
    expect(store.get(99999)).toBeUndefined();
    // Every save is also a message in the history.
    expect(store.messages()).toHaveLength(9);
  });

  it("a failed extraction with no supplier name is refused", () => {
    expect(() => store.save({ sourceText: "" }, { ok: false, stage: "empty_input", message: "empty", rawText: "" })).toThrow(/supplier name/);
  });
});
