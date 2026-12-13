/**
 * Saving, reading, listing and updating supplier quotations, their suppliers, procurements and
 * the history of incoming supplier messages.
 *
 * - A quotation is stored with the supplier's original text, the supplier, the outcome of
 *   extraction (structured quotation and validation issues, or the failure) and timestamps.
 * - The structured quotation is validated against the domain schema on the way in and on the
 *   way out, so what comes back is exactly what was saved, or an error, never a guess.
 * - Unknown stays unknown: a fact the quote did not give is stored as status 'unknown' with a
 *   NULL value, never a default.
 * - A supplier's name is never its identity: `save` with only a name creates a new provisional
 *   supplier. Matching an incoming message to an existing supplier is `identity.ts`'s job, and
 *   it passes `supplierId`.
 * - Each supplier has at most one EFFECTIVE quotation per procurement: its latest extracted one.
 *   A revision updates it in place (`applyUpdate`); a failed message never replaces it.
 * - Every incoming message is appended to `quotation_messages`, which is never updated or deleted.
 * - Nothing here calls a model or calculates a cost.
 */
import type { DatabaseSync } from "node:sqlite";
import type { ExtractionFailureStage, ExtractionResult, RevisionSignals, SchemaIssue } from "../quote/extract";
import { type Ambiguity, type Conflict, type Price, type Quotation, quotationSchema, type Requirement, requirementSchema } from "../quote/schema";
import type { ValidationIssue } from "../quote/validation";
import { factPaths, getPath, type AnyFact } from "../quote/validation/types";
import { openDatabase, transaction } from "./database";

type Channel = Quotation["supplier"]["channel"];

export interface QuoteSource {
  /** The supplier's message, unchanged. */
  sourceText: string;
  /** An existing supplier (from `identity.ts`). Without it, a NEW provisional supplier is created. */
  supplierId?: number;
  /** Name for a new supplier. Defaults to the extracted supplier name; required when extraction failed. */
  supplierName?: string;
  channel?: Channel;
  /** The procurement (buying need) it belongs to; none for a quote received before a requirement. */
  procurementId?: number | null;
  /** Where the message came from in eve, kept in the message history. */
  eve?: EveOrigin;
  /** The identity evidence given with the message, verified or not (kept in the history). */
  evidence?: unknown;
  /** The pending (unresolved or unconfirmed) history entry this message settles. */
  resolvesMessageId?: number;
}

export interface EveOrigin {
  sessionId?: string;
  turnId?: string;
  callId?: string;
}

interface StoredBase {
  id: number;
  supplier: { id: number; name: string };
  procurementId: number | null;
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
  /** Only suppliers with this name (case and spacing ignored). A name can match several suppliers. */
  supplier?: string;
  supplierId?: number;
  /** Only this procurement; `null` for quotations with none. */
  procurementId?: number | null;
  status?: StoredQuotation["status"];
  /** Only each supplier's most recently saved quotation (any status, any procurement). */
  latestPerSupplier?: boolean;
  /** Only effective quotations: each supplier's latest extracted one per procurement. */
  effective?: boolean;
}

/**
 * Who vouches for a contact or address. Only `channel` (the platform integration: the sender's own
 * number or address) and `buyer` (the buyer confirmed it) are verified and can identify a supplier.
 * `unconfirmed_input` (e.g. read from the quote by a model) is kept for reference, never matched on.
 */
export type Verification = "channel" | "buyer" | "unconfirmed_input";
export const isVerified = (v: Verification | null | undefined): v is "channel" | "buyer" => v === "channel" || v === "buyer";

export interface Supplier {
  id: number;
  name: string;
  gstin: string | null;
  address: string | null;
  addressVerifiedBy: Verification | null;
  contacts: { kind: "phone" | "email"; value: string; verifiedBy: Verification }[];
  /** No GSTIN, verified contact or verified address: known by name only, so never matched by it. */
  provisional: boolean;
  createdAt: string;
}

/** Identifiers, normalised by `identity.ts`, each with who vouches for it. */
export interface SupplierIdentifiers {
  gstin?: string;
  address?: { value: string; key: string; verifiedBy: Verification };
  contacts?: { kind: "phone" | "email"; value: string; key: string; verifiedBy: Verification }[];
}

export interface Procurement {
  id: number;
  requirement: Requirement;
  createdAt: string;
}

/**
 * What a message did. Applied: created, updated, replaced, unchanged, not_applied (a failed
 * revision). Pending, nothing applied: `unresolved` (the sender, GSTIN or procurement was unclear;
 * no quotation, and no supplier unless it was certain) and `needs_confirmation` (a complete revised
 * quote that did not say whether it replaces the earlier one).
 */
export type MessageAction = "created" | "updated" | "replaced" | "unchanged" | "not_applied" | "unresolved" | "needs_confirmation";
export const PENDING_ACTIONS: readonly MessageAction[] = ["unresolved", "needs_confirmation"];

export interface MessageResolution {
  reason: string;
  message: string;
  candidateSupplierIds?: number[];
  candidateProcurementIds?: number[];
  /** For needs_confirmation: the earlier terms the new quote does not mention. */
  omittedTerms?: string[];
}

export interface StoredMessage {
  id: number;
  /** Null only for an unresolved message: never a guessed quotation. */
  quotationId: number | null;
  /** Null when the sender was unclear: never a guessed supplier. */
  supplierId: number | null;
  procurementId: number | null;
  sourceText: string;
  channel: Channel | null;
  receivedAt: string;
  /** `not_extracted`: stopped before any model call (e.g. the sender was unclear). */
  outcome: "extracted" | "failed" | "not_extracted";
  action: MessageAction;
  failure?: { stage: ExtractionFailureStage; message: string };
  /** This message's own extraction, before it was merged into the quotation. */
  extracted?: Quotation;
  issues: ValidationIssue[];
  changes?: { changed: string[]; withdrawn: string[] };
  /** The message's checked revision signals (replaces / withdrawn), when it had any. */
  revision?: RevisionSignals;
  evidence?: unknown;
  resolution?: MessageResolution;
  resolvesMessageId?: number;
  eve: EveOrigin;
  /** Back-filled from a quotation saved before message history existed. */
  legacy: boolean;
}

export interface MessageFilter {
  quotationId?: number;
  supplierId?: number;
}

/** A merged revision of an effective quotation (see `quote/merge-update.ts`). */
export interface AppliedUpdate {
  quotation: Quotation;
  action: "updated" | "replaced" | "unchanged";
  changes: { changed: string[]; withdrawn: string[] };
}

export interface QuotationStore {
  readonly db: DatabaseSync;
  /** Save one extraction outcome (success or failure) as a NEW quotation, and its message. */
  save(source: QuoteSource, result: ExtractionResult): StoredQuotation;
  /** Replace a stored quotation's structured data (e.g. after the supplier answered a question). */
  update(id: number, quotation: Quotation, issues?: ValidationIssue[]): StoredQuotation;
  /** A successful revision message: apply the merged quotation in place, and record the message. */
  applyUpdate(id: number, source: QuoteSource, result: Extract<ExtractionResult, { ok: true }>, update: AppliedUpdate): { quotation: StoredQuotation; message: StoredMessage };
  /** A failed revision message: record it; the quotation is left exactly as it was. */
  recordNotApplied(id: number, source: QuoteSource, failure: Extract<ExtractionResult, { ok: false }>): StoredMessage;
  /**
   * A message that was not applied yet: `unresolved` (no quotation; supplier only if certain) or
   * `needs_confirmation` (its supplier's effective quotation). Nothing but the history changes.
   */
  recordPending(p: {
    action: "unresolved" | "needs_confirmation";
    supplierId: number | null;
    quotationId: number | null;
    procurementId: number | null;
    source: QuoteSource;
    result: ExtractionResult | null;
    resolution: MessageResolution;
  }): StoredMessage;
  get(id: number): StoredQuotation | undefined;
  list(filter?: ListFilter): StoredQuotation[];
  /** The supplier's effective quotation in this procurement, if it has one. */
  effective(supplierId: number, procurementId: number | null): StoredQuotation | undefined;

  createSupplier(name: string, identifiers?: SupplierIdentifiers): Supplier;
  /** Add identifiers a supplier did not have yet. Never replaces one it has. */
  addIdentifiers(id: number, identifiers: SupplierIdentifiers): Supplier;
  getSupplier(id: number): Supplier | undefined;
  supplierByGstin(gstin: string): Supplier | undefined;
  /** The supplier owning this VERIFIED contact. Unconfirmed contacts never identify anyone. */
  supplierByContact(kind: "phone" | "email", key: string): Supplier | undefined;
  /** Every supplier with this contact, verified or not (hints for the buyer, never identity). */
  suppliersWithContact(kind: "phone" | "email", key: string): Supplier[];
  /** Every supplier at this address, verified or not (hints, never identity on their own). */
  suppliersAtAddress(addressKey: string): Supplier[];
  suppliersNamed(name: string): Supplier[];

  /** The buyer's own GSTINs: never a supplier's. */
  addBuyerGstin(gstin: string): void;
  buyerGstins(): string[];

  createProcurement(requirement: Requirement): Procurement;
  getProcurement(id: number): Procurement | undefined;
  /** The latest procurement with exactly this requirement. */
  procurementFor(requirement: Requirement): Procurement | undefined;
  /** Every procurement with exactly this requirement, oldest first. Same requirement ≠ same order. */
  procurementsFor(requirement: Requirement): Procurement[];

  messages(filter?: MessageFilter): StoredMessage[];
  getMessage(id: number): StoredMessage | undefined;
  /** Run several operations as one transaction. */
  transaction<T>(fn: () => T): T;
  close(): void;
}

/** A name for finding same-named suppliers: case and spacing ignored. Never an identity by itself. */
export function supplierKey(name: string): string {
  return name.trim().replace(/\s+/g, " ").toLowerCase();
}

/** Canonical form of a requirement, so the same need is found again whatever the key order. */
export function requirementKey(requirement: Requirement): string {
  const r = requirementSchema.parse(requirement);
  return JSON.stringify({
    quantity: r.quantity,
    ply: r.ply ?? null,
    dimensions: r.dimensions ? [r.dimensions.lengthIn, r.dimensions.widthIn, r.dimensions.heightIn] : null,
    neededWithinDays: r.neededWithinDays ?? null,
  });
}

export function openQuotationStore(path?: string, options: { now?: () => Date } = {}): QuotationStore {
  const db = openDatabase(path);
  const now = () => (options.now ?? (() => new Date()))().toISOString();

  const insertMessage = (
    m: Pick<StoredMessage, "quotationId" | "supplierId" | "procurementId" | "action"> & {
      source: QuoteSource;
      result: ExtractionResult | null;
      changes?: StoredMessage["changes"];
      resolution?: MessageResolution;
    },
  ): number => {
    const failure = m.result && !m.result.ok ? m.result : null;
    const ok = m.result?.ok ? m.result : null;
    const extracted = ok ? quotationSchema.parse(ok.quotation) : null;
    const { lastInsertRowid } = db
      .prepare(
        `INSERT INTO quotation_messages (quotation_id, supplier_id, procurement_id, source_text, channel, received_at, outcome, action,
           failure_stage, failure_message, failure_json, extracted_json, issues_json, changes_json, revision_json, evidence_json,
           resolution_json, resolves_message_id, eve_session_id, eve_turn_id, eve_call_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        m.quotationId,
        m.supplierId,
        m.procurementId,
        m.source.sourceText,
        m.source.channel ?? extracted?.supplier.channel ?? null,
        now(),
        ok ? "extracted" : failure ? "failed" : "not_extracted",
        m.action,
        failure?.stage ?? null,
        failure?.message ?? null,
        failureJson(failure),
        extracted ? JSON.stringify(extracted) : null,
        JSON.stringify(ok ? ok.issues : []),
        m.changes ? JSON.stringify(m.changes) : null,
        ok?.revision ? JSON.stringify(ok.revision) : null,
        m.source.evidence !== undefined ? JSON.stringify(m.source.evidence) : null,
        m.resolution ? JSON.stringify(m.resolution) : null,
        m.source.resolvesMessageId ?? null,
        m.source.eve?.sessionId ?? null,
        m.source.eve?.turnId ?? null,
        m.source.eve?.callId ?? null,
      );
    return Number(lastInsertRowid);
  };

  const writeIdentifiers = (id: number, ids: SupplierIdentifiers) => {
    const at = now();
    if (ids.gstin) db.prepare("UPDATE suppliers SET gstin = ? WHERE id = ? AND gstin IS NULL").run(ids.gstin, id);
    if (ids.address) {
      const { address: a } = ids;
      db.prepare("UPDATE suppliers SET address = ?, address_key = ?, address_verified_by = ? WHERE id = ? AND address IS NULL").run(a.value, a.key, a.verifiedBy, id);
      // The same address, now verified: upgrade (never downgrade, never replace a different one).
      if (isVerified(a.verifiedBy)) db.prepare("UPDATE suppliers SET address_verified_by = ? WHERE id = ? AND address_key = ? AND address_verified_by = 'unconfirmed_input'").run(a.verifiedBy, id, a.key);
    }
    for (const c of ids.contacts ?? []) {
      db.prepare("INSERT OR IGNORE INTO supplier_contacts (supplier_id, kind, value, value_key, verified_by, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, c.kind, c.value, c.key, c.verifiedBy, at);
      if (isVerified(c.verifiedBy)) {
        db.prepare("UPDATE supplier_contacts SET verified_by = ? WHERE supplier_id = ? AND kind = ? AND value_key = ? AND verified_by = 'unconfirmed_input'").run(c.verifiedBy, id, c.kind, c.key);
      }
    }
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
      const quotation = result.ok ? quotationSchema.parse(result.quotation) : null;
      const at = now();
      const id = transaction(db, () => {
        let supplierId = source.supplierId;
        if (supplierId === undefined) {
          const name = source.supplierName?.trim() || (result.ok ? result.quotation.supplier.name : "");
          if (!name) throw new Error("A failed extraction needs a supplier name to be saved.");
          supplierId = store.createSupplier(name).id;
        } else if (!store.getSupplier(supplierId)) throw new Error(`No supplier ${supplierId}.`);
        const procurementId = source.procurementId ?? null;
        const failure = result.ok ? null : result;
        const { lastInsertRowid } = db
          .prepare(
            `INSERT INTO quotations (supplier_id, procurement_id, channel, source_text, status, failure_stage, failure_message, failure_json,
               quotation_json, issues_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            supplierId,
            procurementId,
            source.channel ?? quotation?.supplier.channel ?? null,
            source.sourceText,
            result.ok ? "extracted" : "failed",
            failure?.stage ?? null,
            failure?.message ?? null,
            failureJson(failure),
            quotation ? JSON.stringify(quotation) : null,
            JSON.stringify(result.ok ? result.issues : []),
            at,
            at,
          );
        const id = Number(lastInsertRowid);
        writeProjections(id, quotation);
        insertMessage({ quotationId: id, supplierId: supplierId!, procurementId, action: "created", source, result });
        return id;
      });
      return store.get(id)!;
    },

    applyUpdate(id, source, result, update) {
      return transaction(db, () => {
        const current = store.get(id);
        if (current?.status !== "extracted") throw new Error(`Quotation ${id} is not an extracted quotation; nothing to update.`);
        const quotation = update.action === "unchanged" ? current : store.update(id, update.quotation);
        const messageId = insertMessage({
          quotationId: id,
          supplierId: current.supplier.id,
          procurementId: current.procurementId,
          action: update.action,
          source,
          result,
          changes: update.changes,
        });
        return { quotation, message: store.getMessage(messageId)! };
      });
    },

    recordNotApplied(id, source, failure) {
      return transaction(db, () => {
        const current = store.get(id);
        if (!current) throw new Error(`No stored quotation ${id}.`);
        const messageId = insertMessage({ quotationId: id, supplierId: current.supplier.id, procurementId: current.procurementId, action: "not_applied", source, result: failure });
        return store.getMessage(messageId)!;
      });
    },

    recordPending(p) {
      if (p.action === "needs_confirmation" && (p.quotationId === null || p.supplierId === null)) throw new Error("needs_confirmation needs its quotation and supplier.");
      const id = insertMessage({ ...p, quotationId: p.action === "unresolved" ? null : p.quotationId, changes: undefined });
      return store.getMessage(id)!;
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
      if (filter.supplierId !== undefined) {
        where.push("q.supplier_id = ?");
        args.push(filter.supplierId);
      }
      if (filter.procurementId !== undefined) {
        where.push(filter.procurementId === null ? "q.procurement_id IS NULL" : "q.procurement_id = ?");
        if (filter.procurementId !== null) args.push(filter.procurementId);
      }
      if (filter.effective) where.push("q.id IN (SELECT id FROM effective_quotations)");
      if (filter.status) {
        where.push("q.status = ?");
        args.push(filter.status);
      }
      if (filter.latestPerSupplier) where.push("q.id = (SELECT MAX(id) FROM quotations WHERE supplier_id = q.supplier_id)");
      const sql = `${SELECT}${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY q.id`;
      return (db.prepare(sql).all(...args) as unknown as Row[]).map(fromRow);
    },

    effective(supplierId, procurementId) {
      const row = db
        .prepare(`${SELECT} WHERE q.id IN (SELECT id FROM effective_quotations WHERE supplier_id = ? AND procurement_id IS ?)`)
        .get(supplierId, procurementId) as unknown as Row | undefined;
      return row && fromRow(row);
    },

    createSupplier(name, identifiers = {}) {
      const key = supplierKey(name);
      if (!key) throw new Error("A supplier needs a name.");
      return transaction(db, () => {
        const { lastInsertRowid } = db.prepare("INSERT INTO suppliers (name, name_key, created_at) VALUES (?, ?, ?)").run(name.trim(), key, now());
        const id = Number(lastInsertRowid);
        writeIdentifiers(id, identifiers);
        return store.getSupplier(id)!;
      });
    },

    addIdentifiers(id, identifiers) {
      return transaction(db, () => {
        if (!store.getSupplier(id)) throw new Error(`No supplier ${id}.`);
        writeIdentifiers(id, identifiers);
        return store.getSupplier(id)!;
      });
    },

    getSupplier(id) {
      const row = db.prepare("SELECT * FROM suppliers WHERE id = ?").get(id) as unknown as SupplierRow | undefined;
      return row && supplierFromRow(row, db);
    },

    supplierByGstin(gstin) {
      const row = db.prepare("SELECT * FROM suppliers WHERE gstin = ?").get(gstin) as unknown as SupplierRow | undefined;
      return row && supplierFromRow(row, db);
    },

    supplierByContact(kind, key) {
      const row = db
        .prepare("SELECT s.* FROM suppliers s JOIN supplier_contacts c ON c.supplier_id = s.id WHERE c.kind = ? AND c.value_key = ? AND c.verified_by IN ('channel', 'buyer')")
        .get(kind, key) as unknown as SupplierRow | undefined;
      return row && supplierFromRow(row, db);
    },

    suppliersWithContact(kind, key) {
      return (
        db.prepare("SELECT DISTINCT s.* FROM suppliers s JOIN supplier_contacts c ON c.supplier_id = s.id WHERE c.kind = ? AND c.value_key = ? ORDER BY s.id").all(kind, key) as unknown as SupplierRow[]
      ).map((r) => supplierFromRow(r, db));
    },

    suppliersAtAddress(key) {
      return (db.prepare("SELECT * FROM suppliers WHERE address_key = ? ORDER BY id").all(key) as unknown as SupplierRow[]).map((r) => supplierFromRow(r, db));
    },

    addBuyerGstin(gstin) {
      if (store.supplierByGstin(gstin)) throw new Error(`GSTIN ${gstin} is saved as supplier ${store.supplierByGstin(gstin)!.id}'s; it cannot also be the buyer's.`);
      db.prepare("INSERT OR IGNORE INTO buyer_gstins (gstin, created_at) VALUES (?, ?)").run(gstin, now());
    },

    buyerGstins() {
      return (db.prepare("SELECT gstin FROM buyer_gstins ORDER BY gstin").all() as { gstin: string }[]).map((r) => r.gstin);
    },

    suppliersNamed(name) {
      return (db.prepare("SELECT * FROM suppliers WHERE name_key = ? ORDER BY id").all(supplierKey(name)) as unknown as SupplierRow[]).map((r) => supplierFromRow(r, db));
    },

    createProcurement(requirement) {
      const parsed = requirementSchema.parse(requirement);
      const { lastInsertRowid } = db
        .prepare("INSERT INTO procurements (requirement_json, requirement_key, created_at) VALUES (?, ?, ?)")
        .run(JSON.stringify(parsed), requirementKey(parsed), now());
      return store.getProcurement(Number(lastInsertRowid))!;
    },

    getProcurement(id) {
      const row = db.prepare("SELECT * FROM procurements WHERE id = ?").get(id) as ProcurementRow | undefined;
      return row && procurementFromRow(row);
    },

    procurementsFor(requirement) {
      return (db.prepare("SELECT * FROM procurements WHERE requirement_key = ? ORDER BY id").all(requirementKey(requirement)) as unknown as ProcurementRow[]).map(procurementFromRow);
    },

    procurementFor(requirement) {
      const row = db.prepare("SELECT * FROM procurements WHERE requirement_key = ? ORDER BY id DESC LIMIT 1").get(requirementKey(requirement)) as ProcurementRow | undefined;
      return row && procurementFromRow(row);
    },

    messages(filter = {}) {
      const where: string[] = [];
      const args: number[] = [];
      if (filter.quotationId !== undefined) {
        where.push("quotation_id = ?");
        args.push(filter.quotationId);
      }
      if (filter.supplierId !== undefined) {
        where.push("supplier_id = ?");
        args.push(filter.supplierId);
      }
      const sql = `SELECT * FROM quotation_messages${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY id`;
      return (db.prepare(sql).all(...args) as unknown as MessageRow[]).map(messageFromRow);
    },

    getMessage(id) {
      const row = db.prepare("SELECT * FROM quotation_messages WHERE id = ?").get(id) as unknown as MessageRow | undefined;
      return row && messageFromRow(row);
    },

    transaction(fn) {
      return transaction(db, fn);
    },

    close() {
      db.close();
    },
  };
  return store;
}

function failureJson(failure: Extract<ExtractionResult, { ok: false }> | null): string | null {
  return failure && (failure.modelOutput !== undefined || failure.validationIssues)
    ? JSON.stringify({ modelOutput: failure.modelOutput, validationIssues: failure.validationIssues })
    : null;
}

interface SupplierRow {
  id: number;
  name: string;
  gstin: string | null;
  address: string | null;
  address_verified_by: Verification | null;
  created_at: string;
}

function supplierFromRow(r: SupplierRow, db: DatabaseSync): Supplier {
  const contacts = (
    db.prepare("SELECT kind, value, verified_by AS verifiedBy FROM supplier_contacts WHERE supplier_id = ? ORDER BY kind, value_key").all(r.id) as unknown as Supplier["contacts"]
  ).map((c) => ({ kind: c.kind, value: c.value, verifiedBy: c.verifiedBy }));
  const addressVerifiedBy = r.address ? (r.address_verified_by ?? "unconfirmed_input") : null;
  const provisional = !r.gstin && !isVerified(addressVerifiedBy) && !contacts.some((c) => isVerified(c.verifiedBy));
  return { id: r.id, name: r.name, gstin: r.gstin, address: r.address, addressVerifiedBy, contacts, provisional, createdAt: r.created_at };
}

interface ProcurementRow {
  id: number;
  requirement_json: string;
  created_at: string;
}

function procurementFromRow(r: ProcurementRow): Procurement {
  return { id: r.id, requirement: requirementSchema.parse(JSON.parse(r.requirement_json)), createdAt: r.created_at };
}

interface MessageRow {
  id: number;
  quotation_id: number | null;
  supplier_id: number | null;
  procurement_id: number | null;
  source_text: string;
  channel: string | null;
  received_at: string;
  outcome: StoredMessage["outcome"];
  action: MessageAction;
  failure_stage: string | null;
  failure_message: string | null;
  extracted_json: string | null;
  issues_json: string;
  changes_json: string | null;
  revision_json: string | null;
  evidence_json: string | null;
  resolution_json: string | null;
  resolves_message_id: number | null;
  eve_session_id: string | null;
  eve_turn_id: string | null;
  eve_call_id: string | null;
  legacy: number;
}

function messageFromRow(r: MessageRow): StoredMessage {
  const eve: EveOrigin = {};
  if (r.eve_session_id) eve.sessionId = r.eve_session_id;
  if (r.eve_turn_id) eve.turnId = r.eve_turn_id;
  if (r.eve_call_id) eve.callId = r.eve_call_id;
  return {
    id: r.id,
    quotationId: r.quotation_id,
    supplierId: r.supplier_id,
    procurementId: r.procurement_id,
    sourceText: r.source_text,
    channel: r.channel as Channel | null,
    receivedAt: r.received_at,
    outcome: r.outcome,
    action: r.action,
    ...(r.failure_stage && { failure: { stage: r.failure_stage as ExtractionFailureStage, message: r.failure_message! } }),
    ...(r.extracted_json && { extracted: quotationSchema.parse(JSON.parse(r.extracted_json)) }),
    issues: JSON.parse(r.issues_json),
    ...(r.changes_json && { changes: JSON.parse(r.changes_json) }),
    ...(r.revision_json && { revision: JSON.parse(r.revision_json) }),
    ...(r.evidence_json && { evidence: JSON.parse(r.evidence_json) }),
    ...(r.resolution_json && { resolution: JSON.parse(r.resolution_json) }),
    ...(r.resolves_message_id !== null && { resolvesMessageId: r.resolves_message_id }),
    eve,
    legacy: r.legacy === 1,
  };
}

/** A fact's value when known; NULL (unknown) otherwise. */
function known<T>(f: { status: string; value?: T }): T | null {
  return f.status === "unknown" ? null : (f.value as T);
}

const SELECT = `SELECT q.*, s.name AS supplier_name FROM quotations q JOIN suppliers s ON s.id = q.supplier_id`;

interface Row {
  id: number;
  supplier_id: number;
  procurement_id: number | null;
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
    procurementId: r.procurement_id,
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
