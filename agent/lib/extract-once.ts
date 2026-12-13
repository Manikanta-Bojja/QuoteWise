/**
 * One incoming supplier message → the right supplier, the right procurement, and the right
 * quotation: created, updated in place, or left alone. Used by `extract_quotation`. Duplicate
 * protection is enforced here, in code, not left to the model.
 *
 * EVERY message is appended to the history (`quotation_messages`), whatever happens to it.
 *
 * Steps:
 * 1. Identity (`store/identity.ts`): which supplier business sent it. If that is ambiguous,
 *    conflicting, invalid, or the quote shows a GSTIN without saying whose it is, the message is
 *    recorded as `unresolved` (no quotation; no supplier unless certain), no quotation changes, and
 *    the buyer is asked.
 * 2. Procurement: the buying need it belongs to. An explicit procurement id, or the procurement of
 *    a referenced quotation. A requirement alone never picks an existing procurement: the same
 *    requirement can be a different order. With no procurement for it yet, one is created; with
 *    one or more, the buyer is asked (`procurement_unclear`) unless `newProcurement` is set.
 *    No requirement: no procurement (its own context).
 * 3. Duplicates, checked before any model call, among APPLIED messages only. "The same message" is
 *    the same supplier (its resolved id; or the same evidence for a supplier not saved yet) and the
 *    same text (surrounding whitespace ignored). Any change to the text is a new message.
 *    - `in_progress`: the same message is being extracted right now → share its outcome.
 *    - `same_turn`: the same message was already handled in this eve turn (any outcome).
 *    - `recently_saved`: the same message was extracted successfully in the last 15 minutes.
 *    A duplicate makes no model call and saves nothing.
 * 4. Extraction. A message already read once but left pending (unresolved after reading, or
 *    awaiting confirmation) is not read again: its stored extraction is reused, and the new
 *    history entry points at the pending one (`resolvesMessageId`).
 * 5. One transaction:
 *    - no effective quotation for (supplier, procurement) → a new quotation (a failed first
 *      attempt is kept as a failed quotation);
 *    - an effective one and the extraction failed → `not_applied`; the quotation is unchanged;
 *    - a complete revised quote that does not say whether it replaces the earlier one, while the
 *      earlier one has terms it does not mention → `needs_confirmation`; nothing changes until
 *      the buyer says `revisionMode` "replace" or "merge";
 *    - otherwise → merged in place (`merge-update.ts`).
 */
import { createHash } from "node:crypto";
import { type ExtractionResult, type ExtractOptions, extractQuotation } from "./quote/extract";
import { mergeRevision, unclearReplacement } from "./quote/merge-update";
import type { Quotation, Requirement } from "./quote/schema";
import {
  defaultDatabasePath,
  type EveOrigin,
  type MessageAction,
  type MessageResolution,
  openQuotationStore,
  PENDING_ACTIONS,
  type Procurement,
  type QuotationStore,
  type QuoteSource,
  type StoredMessage,
  type StoredQuotation,
  type Supplier,
  supplierKey,
} from "./store";
import { newIdentifiers, normalizeGstin, resolveSupplier, type SupplierCandidate, type SupplierEvidence, type SupplierResolution } from "./store/identity";

export type DuplicateReason = "in_progress" | "same_turn" | "recently_saved";

export interface IncomingQuote {
  /** The supplier's message, unchanged. */
  sourceText: string;
  channel?: Quotation["supplier"]["channel"];
  supplier?: SupplierEvidence;
  procurementId?: number;
  /** The buyer confirmed this is a separate order, even if a procurement has the same requirement. */
  newProcurement?: boolean;
  requirement?: Requirement;
  /** The buyer's answer for a complete revised quote: replace the earlier quote, or merge into it. */
  revisionMode?: "replace" | "merge";
}

export type ClarificationReason = "ambiguous" | "conflict" | "invalid" | "gstin_unclear" | "procurement_unclear" | "replacement_unclear";

export interface ProcurementCandidate {
  procurementId: number;
  requirement: Requirement;
  createdAt: string;
  quotationIds: number[];
}

export type ReceiveOutcome =
  | {
      kind: "saved";
      /** The quotation as it is now: the effective one, or a failed first attempt. */
      quotation: StoredQuotation;
      /** This message's history entry (for a duplicate: the original message's). */
      message: StoredMessage;
      supplier: Supplier;
      procurementId: number | null;
      action: MessageAction;
      /** For an update: what it changed and withdrew. */
      changes?: { changed: string[]; withdrawn: string[] };
      /** Set when no extraction was made because this message was already handled. */
      duplicate?: DuplicateReason;
    }
  | {
      kind: "needs_clarification";
      reason: ClarificationReason;
      message: string;
      candidates: SupplierCandidate[];
      procurementCandidates?: ProcurementCandidate[];
      /** The history entry that keeps this message (absent only if the database could not be written). */
      messageId: number;
      /** replacement_unclear: the effective quotation (unchanged) and the terms the new quote omits. */
      quotation?: StoredQuotation;
      omittedTerms?: string[];
      supplier?: Supplier;
      procurementId?: number | null;
    };

/** How long a successful extraction of the same message is reused. */
export const RECENT_DUPLICATE_WINDOW_MS = 15 * 60 * 1000;

const inFlight = new Map<string, Promise<ReceiveOutcome>>();

export interface ExtractOnceOptions extends ExtractOptions {
  /** The eve session and turn (and call) this message arrived in; enables the same-turn rule. */
  eve?: EveOrigin;
  /** Database file; default `defaultDatabasePath()`. */
  dbPath?: string;
  now?: () => Date;
}

const sameText = (a: string, b: string) => a.trim() === b.trim();
const textHash = (text: string) => createHash("sha256").update(text.trim()).digest("hex");

function withStore<T>(dbPath: string, fn: (store: QuotationStore) => T): T {
  const store = openQuotationStore(dbPath);
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

type Clarify = { reason: ClarificationReason; message: string; candidates?: SupplierCandidate[]; procurementCandidates?: ProcurementCandidate[]; supplierId?: number | null };

export function extractOnce(input: IncomingQuote, options: ExtractOnceOptions = {}): Promise<ReceiveOutcome> {
  const { eve, dbPath = defaultDatabasePath(), now = () => new Date(), ...extractOptions } = options;
  const evidence: SupplierEvidence = { ...input.supplier, ...(input.supplier?.name || extractOptions.supplierName ? { name: input.supplier?.name ?? extractOptions.supplierName } : {}) };
  const turn = eve?.sessionId && eve.turnId ? { sessionId: eve.sessionId, turnId: eve.turnId } : undefined;
  const unresolved = (c: Clarify, result: ExtractionResult | null = null) =>
    Promise.resolve(withStore(dbPath, (store) => recordUnresolved(store, input, evidence, c, result, eve, turn)));

  // 1–2, read-only.
  const plan = withStore(dbPath, (store) => {
    const resolution = resolveSupplier(store, evidence, input.sourceText);
    const supplierId = resolution.kind === "existing" ? resolution.supplier.id : null;
    return { resolution, procurement: planProcurement(store, input, evidence, supplierId) };
  });
  const { resolution } = plan;
  if (resolution.kind === "invalid") return unresolved({ reason: "invalid", message: resolution.message });
  if (resolution.kind === "conflict") return unresolved({ reason: "conflict", message: resolution.message, candidates: resolution.candidates });
  if (resolution.kind === "gstin_unclear") return unresolved({ reason: "gstin_unclear", message: resolution.message });
  if (resolution.kind === "ambiguous") {
    // A pure repeat (name only, no other evidence) of a message one candidate already sent is a duplicate, not a new question.
    const nameOnly = !resolution.identifiers.gstin && !resolution.identifiers.address && !resolution.identifiers.contacts?.length;
    const dup = nameOnly ? withStore(dbPath, (store) => findDuplicate(store, resolution.candidates.map((c) => c.supplierId), input.sourceText, turn, now())) : undefined;
    if (dup) return Promise.resolve(dup);
    return unresolved({ reason: "ambiguous", message: resolution.message, candidates: resolution.candidates });
  }
  const supplierId = resolution.kind === "existing" ? resolution.supplier.id : null;
  if ("error" in plan.procurement) return unresolved({ reason: "invalid", message: plan.procurement.error, supplierId });
  if ("ambiguous" in plan.procurement) {
    // An exact repeat of a message this supplier already sent is still that message, not a new order question.
    const dup = supplierId !== null && !input.revisionMode ? withStore(dbPath, (store) => findDuplicate(store, [supplierId], input.sourceText, turn, now())) : undefined;
    if (dup) return Promise.resolve(dup);
    return unresolved({ ...plan.procurement.ambiguous, supplierId });
  }

  // 3. Rule 1, checked and registered synchronously so two concurrent calls cannot both start.
  const key = `${dbPath}|${whoKey(resolution, evidence)}|${textHash(input.sourceText)}|${input.revisionMode ?? ""}`;
  const running = inFlight.get(key);
  if (running) return running.then((o) => (o.kind === "saved" ? { ...o, duplicate: "in_progress" as const } : o));

  const work = (async (): Promise<ReceiveOutcome> => {
    // Rules 2 and 3 (not for the buyer's answer to a pending complete quote).
    if (!input.revisionMode) {
      const scope = resolution.kind === "existing" ? [resolution.supplier.id] : evidence.name || hasIdentifiers(resolution) ? [] : "any";
      const dup = withStore(dbPath, (store) => findDuplicate(store, scope, input.sourceText, turn, now()));
      if (dup) return dup;
    }

    // 4. A pending message with this text was already read: reuse that extraction.
    const pending = withStore(dbPath, (store) => pendingMessage(store, input.sourceText, resolution.kind === "existing" ? resolution.supplier.id : null));
    const reused = pending ? storedResult(pending) : undefined;
    const supplierName = resolution.kind === "existing" ? resolution.supplier.name : evidence.name;
    const result = reused ?? (await extractQuotation(input.sourceText, { ...extractOptions, supplierName, channel: input.channel }));

    // 5.
    return withStore(dbPath, (store) => store.transaction(() => record(store, input, evidence, result, eve, turn, pending?.id)));
  })();

  inFlight.set(key, work);
  const clear = () => {
    if (inFlight.get(key) === work) inFlight.delete(key);
  };
  work.then(clear, clear);
  return work;
}

type ProcurementPlan = { id: number | null } | { requirement: Requirement } | { error: string } | { ambiguous: Clarify };

function planProcurement(store: QuotationStore, input: IncomingQuote, evidence: SupplierEvidence, supplierId: number | null): ProcurementPlan {
  if (input.newProcurement && input.procurementId !== undefined) return { error: "newProcurement and procurementId were both given; use one." };
  if (input.procurementId !== undefined) {
    if (!store.getProcurement(input.procurementId)) return { error: `There is no procurement ${input.procurementId}.` };
    if (evidence.quotationId !== undefined) {
      const q = store.get(evidence.quotationId);
      if (q && q.procurementId !== input.procurementId) {
        return { error: `Quotation ${evidence.quotationId} belongs to procurement ${q.procurementId ?? "none"}, not ${input.procurementId}.` };
      }
    }
    return { id: input.procurementId };
  }
  if (evidence.quotationId !== undefined && !input.newProcurement) {
    const q = store.get(evidence.quotationId);
    if (q) return { id: q.procurementId };
  }
  if (input.newProcurement) return input.requirement ? { requirement: input.requirement } : { error: "newProcurement needs the requirement for the new order." };
  if (input.requirement) {
    const same = store.procurementsFor(input.requirement);
    if (same.length === 0) return { requirement: input.requirement };
    // The same requirement is not the same order. Never picked silently.
    const procurementCandidates = same.map((p) => procurementCandidate(store, p));
    const mine = supplierId === null ? [] : procurementCandidates.filter((c) => c.quotationIds.some((id) => store.get(id)?.supplier.id === supplierId));
    return {
      ambiguous: {
        reason: "procurement_unclear",
        message:
          `${same.length === 1 ? `Procurement ${same[0]!.id} has` : `Procurements ${same.map((p) => p.id).join(", ")} have`} exactly this requirement` +
          `${mine.length ? ` (this supplier already quoted in ${mine.map((c) => c.procurementId).join(", ")})` : ""}. ` +
          "The same requirement can be a different order, so none was picked. Ask the buyer: call again with that procurementId, or with newProcurement: true for a separate order.",
        procurementCandidates,
      },
    };
  }
  return { id: null };
}

function procurementCandidate(store: QuotationStore, p: Procurement): ProcurementCandidate {
  return { procurementId: p.id, requirement: p.requirement, createdAt: p.createdAt, quotationIds: store.list({ procurementId: p.id }).map((q) => q.id) };
}

function hasIdentifiers(r: Extract<SupplierResolution, { identifiers: unknown }>): boolean {
  return !!(r.identifiers.gstin || r.identifiers.address || r.identifiers.contacts?.length);
}

/** Who a message is from, for the in-flight key: the resolved supplier, or the evidence for a new one. */
function whoKey(r: Extract<SupplierResolution, { kind: "existing" | "new" }>, evidence: SupplierEvidence): string {
  if (r.kind === "existing") return `supplier:${r.supplier.id}`;
  const ids = r.identifiers;
  return `new:${[evidence.name ? supplierKey(evidence.name) : "", ids.gstin ?? "", ids.address?.key ?? "", ...(ids.contacts ?? []).map((c) => `${c.kind}=${c.key}`)].join("|")}`;
}

const isApplied = (m: StoredMessage) => !PENDING_ACTIONS.includes(m.action);

/** The original of a duplicate message (rules 2 and 3), among these suppliers' APPLIED messages ("any": all). */
function findDuplicate(
  store: QuotationStore,
  suppliers: number[] | "any",
  text: string,
  turn: { sessionId: string; turnId: string } | undefined,
  now: Date,
): ReceiveOutcome | undefined {
  const messages = (suppliers === "any" ? store.messages() : suppliers.flatMap((id) => store.messages({ supplierId: id }))).filter((m) => isApplied(m) && sameText(m.sourceText, text));
  const sameTurn = turn && messages.filter((m) => m.eve.sessionId === turn.sessionId && m.eve.turnId === turn.turnId).at(-1);
  const recent = messages.filter((m) => m.outcome === "extracted" && now.getTime() - Date.parse(m.receivedAt) <= RECENT_DUPLICATE_WINDOW_MS).sort((a, b) => a.id - b.id).at(-1);
  const original = sameTurn || recent;
  if (!original) return undefined;
  return {
    kind: "saved",
    quotation: store.get(original.quotationId!)!,
    message: original,
    supplier: store.getSupplier(original.supplierId!)!,
    procurementId: original.procurementId,
    action: original.action,
    ...(original.changes && { changes: original.changes }),
    duplicate: sameTurn ? "same_turn" : "recently_saved",
  };
}

/**
 * The latest pending (unresolved / needs_confirmation) message with this text that no later message
 * settled, from this supplier or from a sender that was not known yet. Never another known supplier's.
 */
function pendingMessage(store: QuotationStore, text: string, supplierId: number | null): StoredMessage | undefined {
  const all = store.messages();
  const settled = new Set(all.map((m) => m.resolvesMessageId).filter((id) => id !== undefined));
  return all
    .filter((m) => PENDING_ACTIONS.includes(m.action) && sameText(m.sourceText, text) && !settled.has(m.id) && (m.supplierId === null || m.supplierId === supplierId))
    .at(-1);
}

/** A pending message's stored extraction, to apply it without reading the quote again. */
function storedResult(m: StoredMessage): ExtractionResult | undefined {
  if (m.outcome !== "extracted" || !m.extracted) return undefined;
  return { ok: true, quotation: m.extracted, issues: m.issues, ...(m.revision && { revision: m.revision }) };
}

/**
 * Keep a message that could not be applied (sender, GSTIN or procurement unclear): an `unresolved`
 * history entry, with the evidence given and the extraction if it was read. No quotation, and no
 * supplier unless it is certain. Asked again in the same turn with nothing new: not appended twice.
 */
function recordUnresolved(
  store: QuotationStore,
  input: IncomingQuote,
  evidence: SupplierEvidence,
  c: Clarify,
  result: ExtractionResult | null,
  eve: EveOrigin | undefined,
  turn: { sessionId: string; turnId: string } | undefined,
  resolvesMessageId?: number,
): ReceiveOutcome {
  const resolution: MessageResolution = {
    reason: c.reason,
    message: c.message,
    ...(c.candidates?.length && { candidateSupplierIds: c.candidates.map((x) => x.supplierId) }),
    ...(c.procurementCandidates?.length && { candidateProcurementIds: c.procurementCandidates.map((x) => x.procurementId) }),
  };
  const outcome = (message: StoredMessage): ReceiveOutcome => ({
    kind: "needs_clarification",
    reason: c.reason,
    message: c.message,
    candidates: c.candidates ?? [],
    ...(c.procurementCandidates && { procurementCandidates: c.procurementCandidates }),
    messageId: message.id,
  });
  const evidenceJson = JSON.stringify(evidence);
  const repeat =
    turn &&
    store
      .messages()
      .filter((m) => m.action === "unresolved" && sameText(m.sourceText, input.sourceText) && m.eve.sessionId === turn.sessionId && m.eve.turnId === turn.turnId)
      .at(-1);
  if (repeat && repeat.resolution?.reason === c.reason && JSON.stringify(repeat.evidence) === evidenceJson && (repeat.outcome === "extracted" || !result)) return outcome(repeat);
  const message = store.recordPending({
    action: "unresolved",
    supplierId: c.supplierId ?? null,
    quotationId: null,
    procurementId: null,
    source: { sourceText: input.sourceText, channel: input.channel, eve, evidence, ...(resolvesMessageId !== undefined && { resolvesMessageId }) },
    result,
    resolution,
  });
  return outcome(message);
}

/** Step 5, inside one transaction. Identity is resolved again, now with the name the quote gave if none was passed. */
function record(
  store: QuotationStore,
  input: IncomingQuote,
  evidence: SupplierEvidence,
  result: ExtractionResult,
  eve: EveOrigin | undefined,
  turn: { sessionId: string; turnId: string } | undefined,
  pendingId: number | undefined,
): ReceiveOutcome {
  const named: SupplierEvidence = { ...evidence, name: evidence.name ?? (result.ok ? result.quotation.supplier.name : undefined) };
  const resolution = resolveSupplier(store, named, input.sourceText);
  const unresolved = (c: Clarify) => {
    const o = recordUnresolved(store, input, evidence, c, result, eve, turn, pendingId);
    return o.kind === "needs_clarification" && result.ok
      ? { ...o, message: `${o.message} The quote was read and kept in the history; after the buyer answers, call again with the same text and it is applied without reading it again.` }
      : o;
  };
  if (resolution.kind === "invalid") return unresolved({ reason: "invalid", message: resolution.message });
  if (resolution.kind === "gstin_unclear") return unresolved({ reason: "gstin_unclear", message: resolution.message });
  if (resolution.kind === "conflict" || resolution.kind === "ambiguous") return unresolved({ reason: resolution.kind, message: resolution.message, candidates: resolution.candidates });

  // The procurement is checked before any supplier is created, so nothing is written for an unclear one.
  const plan = planProcurement(store, input, evidence, resolution.kind === "existing" ? resolution.supplier.id : null);
  const knownSupplier = resolution.kind === "existing" ? resolution.supplier.id : null;
  if ("error" in plan) return unresolved({ reason: "invalid", message: plan.error, supplierId: knownSupplier });
  if ("ambiguous" in plan) return unresolved({ ...plan.ambiguous, supplierId: knownSupplier });

  const buyerGstin = evidence.buyerGstin?.trim() ? normalizeGstin(evidence.buyerGstin) : undefined;
  if (buyerGstin) store.addBuyerGstin(buyerGstin);
  const supplier =
    resolution.kind === "existing"
      ? store.addIdentifiers(resolution.supplier.id, newIdentifiers(store, resolution.supplier, resolution.identifiers))
      : store.createSupplier(named.name ?? `Unnamed quote ${new Date().toISOString()}`, resolution.identifiers);
  const procurementId = "requirement" in plan ? store.createProcurement(plan.requirement).id : plan.id;

  const source: QuoteSource = {
    sourceText: input.sourceText,
    supplierId: supplier.id,
    channel: input.channel,
    procurementId,
    eve,
    evidence,
    ...(pendingId !== undefined && { resolvesMessageId: pendingId }),
  };
  const target = store.effective(supplier.id, procurementId);
  if (!target) {
    const quotation = store.save(source, result);
    const message = store.messages({ quotationId: quotation.id }).at(-1)!;
    return { kind: "saved", quotation, message, supplier, procurementId, action: "created" };
  }
  if (target.status !== "extracted") throw new Error(`Effective quotation ${target.id} is not extracted.`);
  if (!result.ok) {
    const message = store.recordNotApplied(target.id, source, result);
    return { kind: "saved", quotation: target, message, supplier, procurementId, action: "not_applied" };
  }

  // A complete revised quote that does not say whether it replaces the earlier one: ask, change nothing.
  const unclear = input.revisionMode ? undefined : unclearReplacement(target.quotation, result.quotation, result.revision);
  if (unclear) {
    const reason = "replacement_unclear" as const;
    const text =
      `This looks like a complete revised quotation from ${supplier.name}, but it does not say whether it replaces quotation ${target.id}. ` +
      `It does not mention these earlier terms: ${unclear.omitted.join(", ")}. Merging would keep them; replacing would drop them. ` +
      'Nothing was changed. Ask the buyer, then call again with the same text and revisionMode "replace" or "merge" (it is not read again).';
    const message = store.recordPending({
      action: "needs_confirmation",
      supplierId: supplier.id,
      quotationId: target.id,
      procurementId,
      source,
      result,
      resolution: { reason, message: text, omittedTerms: unclear.omitted },
    });
    return { kind: "needs_clarification", reason, message: text, candidates: [], messageId: message.id, quotation: target, omittedTerms: unclear.omitted, supplier, procurementId };
  }
  const signals = input.revisionMode === "replace" ? { withdrawn: [], ...result.revision, replaces: result.revision?.replaces ?? { words: "(the buyer confirmed it replaces the earlier quotation)" } } : result.revision;
  const merged = mergeRevision(target.quotation, result.quotation, signals);
  const changes = { changed: merged.changed, withdrawn: merged.withdrawn };
  const { quotation, message } = store.applyUpdate(target.id, source, result, { quotation: merged.quotation, action: merged.action, changes });
  return { kind: "saved", quotation, message, supplier, procurementId, action: merged.action, changes };
}

/** What the agent is told about a duplicate: final for this call, and what to do next. */
export function duplicateNote(reason: DuplicateReason, outcome: Extract<ReceiveOutcome, { kind: "saved" }>): string {
  const id = outcome.quotation.id;
  if (outcome.message.outcome === "failed") {
    return reason === "in_progress"
      ? `Another call was already extracting this exact message and it failed (quotation ${id}). Nothing was retried. Tell the buyer it failed; try again only if the buyer asks in a new message.`
      : `This exact message already failed earlier in this turn (quotation ${id}). It was not retried. Tell the buyer it failed; try again only if the buyer asks in a new message.`;
  }
  return `This exact message was already extracted and saved (quotation ${id}); no new extraction was made. Use this result and do not call extract_quotation again for it.`;
}

/** Test helper: forget in-process state (in-flight calls). Pending extractions live in the history. */
export function resetDuplicateGuard() {
  inFlight.clear();
}
