/**
 * One incoming supplier message → the right supplier, the right procurement, and the right
 * quotation: created, updated in place, or left alone (a failed revision). Used by
 * `extract_quotation`. Duplicate protection is enforced here, in code, not left to the model.
 *
 * Steps:
 * 1. Identity (`store/identity.ts`): which supplier business sent it. An ambiguous or
 *    conflicting identity stops here: nothing is extracted or saved; the buyer is asked.
 * 2. Procurement: the buying need it belongs to. An explicit procurement id, the procurement of
 *    a referenced quotation, or the requirement (the latest procurement with exactly that
 *    requirement, else a new one). No requirement yet: no procurement (its own context).
 * 3. Duplicates, checked before any model call. "The same message" is the same supplier (its
 *    resolved id; or the same evidence for a supplier not saved yet) and the same text
 *    (surrounding whitespace ignored). Any change to the text is a new or corrected message.
 *    - `in_progress`: the same message is being extracted right now → share its outcome.
 *    - `same_turn`: the same message was already handled in this eve turn (any outcome) → a
 *      failure is never retried automatically; the buyer can ask again in a later turn.
 *    - `recently_saved`: the same message was extracted successfully in the last 15 minutes.
 *    A duplicate makes no model call and saves nothing; it returns the original message and
 *    its quotation as it is now. Rules 2 and 3 read the message history, so they hold across
 *    restarts; rule 1 holds within one process.
 * 4. Extraction (the existing pipeline, retry policy and timeout, unchanged).
 * 5. One transaction:
 *    - no effective quotation for (supplier, procurement) → a new quotation (also when the
 *      extraction failed: a failed first attempt is kept as a failed quotation);
 *    - an effective one and the extraction succeeded → merged in place (`merge-update.ts`);
 *    - an effective one and the extraction failed → the message is recorded as not applied;
 *      the effective quotation is unchanged.
 *    Every message is appended to the history, whatever happened.
 */
import { createHash } from "node:crypto";
import { type ExtractionResult, type ExtractOptions, extractQuotation } from "./quote/extract";
import { mergeRevision } from "./quote/merge-update";
import type { Quotation, Requirement } from "./quote/schema";
import {
  defaultDatabasePath,
  type EveOrigin,
  type MessageAction,
  openQuotationStore,
  type QuotationStore,
  type StoredMessage,
  type StoredQuotation,
  type Supplier,
  supplierKey,
} from "./store";
import { newIdentifiers, resolveSupplier, type SupplierCandidate, type SupplierEvidence, type SupplierResolution } from "./store/identity";

export type DuplicateReason = "in_progress" | "same_turn" | "recently_saved";

export interface IncomingQuote {
  /** The supplier's message, unchanged. */
  sourceText: string;
  channel?: Quotation["supplier"]["channel"];
  supplier?: SupplierEvidence;
  procurementId?: number;
  requirement?: Requirement;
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
  | { kind: "needs_clarification"; reason: "ambiguous" | "conflict" | "invalid"; message: string; candidates: SupplierCandidate[] };

/** How long a successful extraction of the same message is reused. */
export const RECENT_DUPLICATE_WINDOW_MS = 15 * 60 * 1000;
/** How long an extraction made for a message whose sender turned out ambiguous is kept for the follow-up call. */
const PENDING_RESULT_MS = 15 * 60 * 1000;

const inFlight = new Map<string, Promise<ReceiveOutcome>>();
/** Extractions already paid for but not saved (sender ambiguous after reading it): reused once. */
const pendingResults = new Map<string, { result: ExtractionResult; at: number }>();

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

export function extractOnce(input: IncomingQuote, options: ExtractOnceOptions = {}): Promise<ReceiveOutcome> {
  const { eve, dbPath = defaultDatabasePath(), now = () => new Date(), ...extractOptions } = options;
  const evidence: SupplierEvidence = { ...input.supplier, ...(input.supplier?.name || extractOptions.supplierName ? { name: input.supplier?.name ?? extractOptions.supplierName } : {}) };
  const turn = eve?.sessionId && eve.turnId ? { sessionId: eve.sessionId, turnId: eve.turnId } : undefined;

  // 1–2, read-only.
  const plan = withStore(dbPath, (store) => {
    const resolution = resolveSupplier(store, evidence, input.sourceText);
    const procurement = planProcurement(store, input, evidence);
    return { resolution, procurement };
  });
  if ("error" in plan.procurement) return Promise.resolve({ kind: "needs_clarification", reason: "invalid", message: plan.procurement.error, candidates: [] });
  const { resolution } = plan;
  if (resolution.kind === "invalid") return Promise.resolve({ kind: "needs_clarification", reason: "invalid", message: resolution.message, candidates: [] });
  if (resolution.kind === "conflict") return Promise.resolve({ kind: "needs_clarification", reason: "conflict", message: resolution.message, candidates: resolution.candidates });
  if (resolution.kind === "ambiguous") {
    // A pure repeat (name only, no other evidence) of a message one candidate already sent is a duplicate, not a new question.
    const nameOnly = !resolution.identifiers.gstin && !resolution.identifiers.address && !resolution.identifiers.contacts?.length;
    const dup = nameOnly ? withStore(dbPath, (store) => findDuplicate(store, resolution.candidates.map((c) => c.supplierId), input.sourceText, turn, now())) : undefined;
    if (dup) return Promise.resolve(dup);
    return Promise.resolve({ kind: "needs_clarification", reason: "ambiguous", message: resolution.message, candidates: resolution.candidates });
  }

  // 3. Rule 1, checked and registered synchronously so two concurrent calls cannot both start.
  const key = `${dbPath}|${whoKey(resolution, evidence)}|${textHash(input.sourceText)}`;
  const running = inFlight.get(key);
  if (running) return running.then((o) => (o.kind === "saved" ? { ...o, duplicate: "in_progress" as const } : o));

  const work = (async (): Promise<ReceiveOutcome> => {
    // Rules 2 and 3.
    const scope = resolution.kind === "existing" ? [resolution.supplier.id] : evidence.name || hasIdentifiers(resolution) ? [] : "any";
    const dup = withStore(dbPath, (store) => findDuplicate(store, scope, input.sourceText, turn, now()));
    if (dup) return dup;

    // 4.
    const pendingKey = `${dbPath}|${textHash(input.sourceText)}`;
    const pending = pendingResults.get(pendingKey);
    pendingResults.delete(pendingKey);
    const supplierName = resolution.kind === "existing" ? resolution.supplier.name : evidence.name;
    const result =
      pending && now().getTime() - pending.at <= PENDING_RESULT_MS
        ? pending.result
        : await extractQuotation(input.sourceText, { ...extractOptions, supplierName, channel: input.channel });

    // 5.
    const outcome = withStore(dbPath, (store) => store.transaction(() => record(store, input, evidence, result, eve)));
    if (outcome.kind === "needs_clarification" && result.ok) pendingResults.set(pendingKey, { result, at: now().getTime() });
    return outcome;
  })();

  inFlight.set(key, work);
  const clear = () => {
    if (inFlight.get(key) === work) inFlight.delete(key);
  };
  work.then(clear, clear);
  return work;
}

type ProcurementPlan = { id: number | null } | { requirement: Requirement } | { error: string };

function planProcurement(store: QuotationStore, input: IncomingQuote, evidence: SupplierEvidence): ProcurementPlan {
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
  if (evidence.quotationId !== undefined) {
    const q = store.get(evidence.quotationId);
    if (q) return { id: q.procurementId };
  }
  if (input.requirement) {
    const found = store.procurementFor(input.requirement);
    return found ? { id: found.id } : { requirement: input.requirement };
  }
  return { id: null };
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

/** The original of a duplicate message (rules 2 and 3), among these suppliers' messages ("any": all). */
function findDuplicate(
  store: QuotationStore,
  suppliers: number[] | "any",
  text: string,
  turn: { sessionId: string; turnId: string } | undefined,
  now: Date,
): ReceiveOutcome | undefined {
  const messages = (suppliers === "any" ? store.messages() : suppliers.flatMap((id) => store.messages({ supplierId: id }))).filter((m) => sameText(m.sourceText, text));
  const sameTurn = turn && messages.filter((m) => m.eve.sessionId === turn.sessionId && m.eve.turnId === turn.turnId).at(-1);
  const recent = messages.filter((m) => m.outcome === "extracted" && now.getTime() - Date.parse(m.receivedAt) <= RECENT_DUPLICATE_WINDOW_MS).sort((a, b) => a.id - b.id).at(-1);
  const original = sameTurn || recent;
  if (!original) return undefined;
  return {
    kind: "saved",
    quotation: store.get(original.quotationId)!,
    message: original,
    supplier: store.getSupplier(original.supplierId)!,
    procurementId: original.procurementId,
    action: original.action,
    ...(original.changes && { changes: original.changes }),
    duplicate: sameTurn ? "same_turn" : "recently_saved",
  };
}

/** Step 5, inside one transaction. Identity is resolved again, now with the name the quote gave if none was passed. */
function record(store: QuotationStore, input: IncomingQuote, evidence: SupplierEvidence, result: ExtractionResult, eve: EveOrigin | undefined): ReceiveOutcome {
  const named: SupplierEvidence = { ...evidence, name: evidence.name ?? (result.ok ? result.quotation.supplier.name : undefined) };
  const resolution = resolveSupplier(store, named, input.sourceText);
  if (resolution.kind === "invalid") return { kind: "needs_clarification", reason: "invalid", message: resolution.message, candidates: [] };
  if (resolution.kind === "conflict" || resolution.kind === "ambiguous") {
    return {
      kind: "needs_clarification",
      reason: resolution.kind,
      message: `${resolution.message} The quote was read but not saved; call again with supplierId (or newSupplier) and it is saved without reading it again.`,
      candidates: resolution.candidates,
    };
  }
  const supplier =
    resolution.kind === "existing"
      ? store.addIdentifiers(resolution.supplier.id, newIdentifiers(store, resolution.supplier, resolution.identifiers))
      : store.createSupplier(named.name ?? `Unnamed quote ${new Date().toISOString()}`, resolution.identifiers);

  const plan = planProcurement(store, input, evidence);
  if ("error" in plan) return { kind: "needs_clarification", reason: "invalid", message: plan.error, candidates: [] };
  const procurementId = "requirement" in plan ? (store.procurementFor(plan.requirement) ?? store.createProcurement(plan.requirement)).id : plan.id;

  const source = { sourceText: input.sourceText, supplierId: supplier.id, channel: input.channel, procurementId, eve };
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
  const merged = mergeRevision(target.quotation, result.quotation, result.revision);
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

/** Test helper: forget in-process state (in-flight calls and unsaved extractions). */
export function resetDuplicateGuard() {
  inFlight.clear();
  pendingResults.clear();
}
