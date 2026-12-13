/**
 * Saving, reading, listing and updating supplier quotations.
 *
 * - A quotation is stored with the supplier's original text, the supplier, the outcome of
 *   extraction (structured quotation and validation issues, or the failure) and timestamps.
 * - The structured quotation is validated against the domain schema on the way in and on the
 *   way out, so what comes back is exactly what was saved, or an error, never a guess.
 * - Unknown stays unknown: a fact the quote did not give is stored as status 'unknown' with a
 *   NULL value, never a default.
 * - Nothing here calls a model or calculates a cost.
 */
import type { DatabaseSync } from "node:sqlite";
import type { ExtractionFailureStage, ExtractionResult, SchemaIssue } from "../quote/extract";
import { type Ambiguity, type Conflict, type Price, type Quotation, quotationSchema } from "../quote/schema";
import type { ValidationIssue } from "../quote/validation";
import { factPaths, getPath, type AnyFact } from "../quote/validation/types";
import { openDatabase, transaction } from "./database";

type Channel = Quotation["supplier"]["channel"];

export interface QuoteSource {
  /** The supplier's message, unchanged. */
  sourceText: string;
  /** Who sent it. Defaults to the extracted supplier name; required when extraction failed. */
  supplierName?: string;
  channel?: Channel;
}

interface StoredBase {
  id: number;
  supplier: { id: number; name: string };
  channel: Channel | null;
  sourceText: string;
  /** 1 when saved; +1 on every update. */
  revision: number;
  createdAt: string;
  updatedAt: string;
}
export type StoredQuotation =
  | (StoredBase & { status: "extracted"; quotation: Quotation; issues: ValidationIssue[] })
  | (StoredBase & {
      status: "failed";
      failure: { stage: ExtractionFailureStage; message: string; modelOutput?: string; validationIssues?: SchemaIssue[] };
    });

export interface ListFilter {
  /** Only this supplier (matched like supplier identity: case and spacing ignored). */
  supplier?: string;
  status?: StoredQuotation["status"];
  /** Only each supplier's most recently saved quotation. */
  latestPerSupplier?: boolean;
}

export interface QuotationStore {
  readonly db: DatabaseSync;
  /** Save one extraction outcome (success or failure). */
  save(source: QuoteSource, result: ExtractionResult): StoredQuotation;
  /** Replace a stored quotation's structured data (e.g. after the supplier answered a question). */
  update(id: number, quotation: Quotation, issues?: ValidationIssue[]): StoredQuotation;
  get(id: number): StoredQuotation | undefined;
  list(filter?: ListFilter): StoredQuotation[];
  close(): void;
}

/** Supplier identity: case and spacing do not make a different supplier. */
export function supplierKey(name: string): string {
  return name.trim().replace(/\s+/g, " ").toLowerCase();
}

export function openQuotationStore(path?: string, options: { now?: () => Date } = {}): QuotationStore {
  const db = openDatabase(path);
  const now = () => (options.now ?? (() => new Date()))().toISOString();

  const supplierId = (name: string): number => {
    const key = supplierKey(name);
    if (!key) throw new Error("A quotation needs a supplier name.");
    db.prepare("INSERT INTO suppliers (name, name_key, created_at) VALUES (?, ?, ?) ON CONFLICT (name_key) DO NOTHING").run(name.trim(), key, now());
    return (db.prepare("SELECT id FROM suppliers WHERE name_key = ?").get(key) as { id: number }).id;
  };

  const writeProjections = (id: number, q: Quotation | null) => {
    for (const table of ["quotation_facts", "quotation_offers", "quotation_notes"]) db.prepare(`DELETE FROM ${table} WHERE quotation_id = ?`).run(id);
    const p = q?.pricing;
    db.prepare(
      `UPDATE quotations SET price_amount_inr = ?, price_amount_status = ?, price_basis = ?, price_basis_status = ?,
         price_for_quantity = ?, price_weight_per_box_kg = ?, price_condition = ? WHERE id = ?`,
    ).run(
      p ? known(p.amountInr) : null,
      p?.amountInr.status ?? null,
      p ? known(p.basis) : null,
      p?.basis.status ?? null,
      p ? known(p.forQuantity) : null,
      p ? known(p.weightPerBoxKg) : null,
      p?.condition ?? null,
      id,
    );
    if (!q) return;

    const fact = db.prepare(
      "INSERT INTO quotation_facts (quotation_id, path, status, value_json, estimate_basis, source, note) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    for (const path of factPaths(q)) {
      const f = getPath(q, path) as AnyFact;
      fact.run(
        id,
        path,
        f.status,
        f.status === "unknown" ? null : JSON.stringify(f.value),
        f.status === "estimated" ? f.basis : null,
        f.status === "unknown" ? null : (f.source ?? null),
        "note" in f ? (f.note ?? null) : null,
      );
    }
    const offer = db.prepare(
      `INSERT INTO quotation_offers (quotation_id, position, wording, condition, price_amount_inr, price_amount_status, price_basis, price_basis_status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    q.otherOffers.forEach((o, i) => {
      const op: Price | undefined = o.price;
      offer.run(id, i, o.wording, o.condition ?? null, op ? known(op.amountInr) : null, op?.amountInr.status ?? null, op ? known(op.basis) : null, op?.basis.status ?? null);
    });
    const note = db.prepare(
      "INSERT INTO quotation_notes (quotation_id, position, kind, field, ambiguity_kind, wording_json, question) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    const notes: (["ambiguity", Ambiguity] | ["conflict", Conflict])[] = [
      ...q.ambiguities.map((a) => ["ambiguity", a] as ["ambiguity", Ambiguity]),
      ...q.conflicts.map((c) => ["conflict", c] as ["conflict", Conflict]),
    ];
    notes.forEach(([kind, n], i) =>
      note.run(id, i, kind, n.field, kind === "ambiguity" ? (n as Ambiguity).kind : null, JSON.stringify(kind === "ambiguity" ? (n as Ambiguity).wording : (n as Conflict).statements), n.question),
    );
  };

  const store: QuotationStore = {
    db,

    save(source, result) {
      const name = source.supplierName?.trim() || (result.ok ? result.quotation.supplier.name : "");
      if (!name) throw new Error("A failed extraction needs a supplier name to be saved.");
      const quotation = result.ok ? quotationSchema.parse(result.quotation) : null;
      const at = now();
      const id = transaction(db, () => {
        const failure = result.ok ? null : result;
        const { lastInsertRowid } = db
          .prepare(
            `INSERT INTO quotations (supplier_id, channel, source_text, status, failure_stage, failure_message, failure_json,
               quotation_json, issues_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            supplierId(name),
            source.channel ?? quotation?.supplier.channel ?? null,
            source.sourceText,
            result.ok ? "extracted" : "failed",
            failure?.stage ?? null,
            failure?.message ?? null,
            failure && (failure.modelOutput !== undefined || failure.validationIssues)
              ? JSON.stringify({ modelOutput: failure.modelOutput, validationIssues: failure.validationIssues })
              : null,
            quotation ? JSON.stringify(quotation) : null,
            JSON.stringify(result.ok ? result.issues : []),
            at,
            at,
          );
        const id = Number(lastInsertRowid);
        writeProjections(id, quotation);
        return id;
      });
      return store.get(id)!;
    },

    update(id, quotation, issues) {
      const parsed = quotationSchema.parse(quotation);
      transaction(db, () => {
        const { changes } = db
          .prepare(
            `UPDATE quotations SET status = 'extracted', failure_stage = NULL, failure_message = NULL, failure_json = NULL,
               quotation_json = ?, issues_json = COALESCE(?, issues_json), revision = revision + 1, updated_at = ? WHERE id = ?`,
          )
          .run(JSON.stringify(parsed), issues ? JSON.stringify(issues) : null, now(), id);
        if (changes === 0) throw new Error(`No stored quotation ${id}.`);
        writeProjections(id, parsed);
      });
      return store.get(id)!;
    },

    get(id) {
      const row = db.prepare(`${SELECT} WHERE q.id = ?`).get(id) as unknown as Row | undefined;
      return row && fromRow(row);
    },

    list(filter = {}) {
      const where: string[] = [];
      const args: (string | number)[] = [];
      if (filter.supplier !== undefined) {
        where.push("s.name_key = ?");
        args.push(supplierKey(filter.supplier));
      }
      if (filter.status) {
        where.push("q.status = ?");
        args.push(filter.status);
      }
      if (filter.latestPerSupplier) where.push("q.id = (SELECT MAX(id) FROM quotations WHERE supplier_id = q.supplier_id)");
      const sql = `${SELECT}${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY q.id`;
      return (db.prepare(sql).all(...args) as unknown as Row[]).map(fromRow);
    },

    close() {
      db.close();
    },
  };
  return store;
}

/** A fact's value when known; NULL (unknown) otherwise. */
function known<T>(f: { status: string; value?: T }): T | null {
  return f.status === "unknown" ? null : (f.value as T);
}

const SELECT = `SELECT q.*, s.name AS supplier_name FROM quotations q JOIN suppliers s ON s.id = q.supplier_id`;

interface Row {
  id: number;
  supplier_id: number;
  supplier_name: string;
  channel: string | null;
  source_text: string;
  status: "extracted" | "failed";
  failure_stage: string | null;
  failure_message: string | null;
  failure_json: string | null;
  quotation_json: string | null;
  issues_json: string;
  revision: number;
  created_at: string;
  updated_at: string;
}

function fromRow(r: Row): StoredQuotation {
  const base: StoredBase = {
    id: r.id,
    supplier: { id: r.supplier_id, name: r.supplier_name },
    channel: r.channel as Channel | null,
    sourceText: r.source_text,
    revision: r.revision,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
  if (r.status === "extracted") {
    return { ...base, status: "extracted", quotation: quotationSchema.parse(JSON.parse(r.quotation_json!)), issues: JSON.parse(r.issues_json) };
  }
  const extra = r.failure_json ? (JSON.parse(r.failure_json) as { modelOutput?: string; validationIssues?: SchemaIssue[] }) : {};
  return { ...base, status: "failed", failure: { stage: r.failure_stage as ExtractionFailureStage, message: r.failure_message!, ...extra } };
}

/** Open the store, run `fn`, and always close it. One short-lived handle per call: nothing stays open between tool calls. */
export async function withQuotationStore<T>(fn: (store: QuotationStore) => T | Promise<T>, path?: string): Promise<T> {
  const store = openQuotationStore(path);
  try {
    return await fn(store);
  } finally {
    store.close();
  }
}
