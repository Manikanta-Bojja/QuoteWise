/**
 * Which supplier business sent a message. A display name is never an identity: two businesses
 * can share one, and a name alone never merges a message into an existing supplier.
 *
 * Evidence, strongest first:
 * 1. GSTIN (checksum-checked). Given by the caller, or found exactly once in the quote text.
 * 2. A verified phone number or email address (from the channel or the buyer; not read from
 *    the quote text, where anyone can write anything).
 * 3. A verified business address, together with the supplier's name.
 * 4. An explicit reference: a supplier id or quotation id from an earlier result, which the buyer
 *    or the conversation established; or the buyer's confirmation that it is a new supplier.
 *
 * Outcomes:
 * - existing: one supplier, and no evidence points elsewhere.
 * - new: nothing matches and no same-named supplier could be it. A supplier with no
 *   identifier at all is "provisional": known by name only.
 * - ambiguous: same-named supplier(s) that the evidence neither confirms nor rules out. Nothing
 *   is merged, created or overwritten; the buyer must say which (or that it is a new supplier).
 * - conflict: the evidence points at different suppliers (a GSTIN on one, a phone on another).
 * - invalid: a malformed GSTIN, or a reference to a supplier / quotation that does not exist.
 *
 * Read-only: resolution never writes. Saving the new supplier, or the identifiers an existing one
 * did not have yet, happens with the message, in one transaction.
 */
import type { QuotationStore, Supplier, SupplierIdentifiers } from "./quotations";
import { supplierKey } from "./quotations";

export interface SupplierEvidence {
  /** Explicit reference to an existing supplier. */
  supplierId?: number;
  /** Explicit reference to an existing quotation (this message revises it). */
  quotationId?: number;
  /** The buyer confirmed this is a different business from any same-named supplier. */
  newSupplier?: boolean;
  name?: string;
  gstin?: string;
  phone?: string;
  email?: string;
  address?: string;
}

export type MatchedBy = "gstin" | "phone" | "email" | "address" | "supplier_id" | "quotation_id";

export interface SupplierCandidate {
  supplierId: number;
  name: string;
  gstin: string | null;
  contacts: string[];
  address: string | null;
  provisional: boolean;
  /** Its latest effective quotation, to help the buyer recognise it. */
  latestQuotationId: number | null;
}

export type SupplierResolution =
  | { kind: "existing"; supplier: Supplier; matchedBy: MatchedBy; identifiers: SupplierIdentifiers; gstinFromText: boolean }
  | { kind: "new"; name?: string; identifiers: SupplierIdentifiers; gstinFromText: boolean }
  | { kind: "ambiguous"; candidates: SupplierCandidate[]; identifiers: SupplierIdentifiers; message: string; gstinFromText: boolean }
  | { kind: "conflict"; candidates: SupplierCandidate[]; message: string }
  | { kind: "invalid"; message: string };

const GSTIN = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";

/** A GSTIN in canonical form if it is well-formed with a valid check character; else undefined. */
export function normalizeGstin(value: string): string | undefined {
  const g = value.replace(/[\s-]/g, "").toUpperCase();
  if (!GSTIN.test(g)) return undefined;
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const product = ALPHABET.indexOf(g[i]!) * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(product / 36) + (product % 36);
  }
  return ALPHABET[(36 - (sum % 36)) % 36] === g[14] ? g : undefined;
}

/** The one valid GSTIN written in a quote, if there is exactly one (several: none is chosen). */
export function gstinInText(text: string): string | undefined {
  const found = new Set<string>();
  for (const m of text.toUpperCase().matchAll(/\b\d{2}[A-Z]{5}\d{4}[A-Z][0-9A-Z]{3}\b/g)) {
    const g = normalizeGstin(m[0]);
    if (g) found.add(g);
  }
  return found.size === 1 ? [...found][0] : undefined;
}

/** Indian numbers: the last 10 digits (drops +91, 0 and spacing). Others: all digits. */
export function phoneKey(value: string): string | undefined {
  const digits = value.replace(/\D/g, "");
  if (digits.length < 7) return undefined;
  return digits.length >= 10 ? digits.slice(-10) : digits;
}

export function emailKey(value: string): string | undefined {
  const e = value.trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? e : undefined;
}

export function addressKey(value: string): string | undefined {
  const a = value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return a || undefined;
}

/** Resolve who sent a message. `quoteText` is searched for a GSTIN when none is given. */
export function resolveSupplier(store: QuotationStore, evidence: SupplierEvidence, quoteText = ""): SupplierResolution {
  // Normalise and check the evidence.
  let gstin: string | undefined;
  let gstinFromText = false;
  if (evidence.gstin?.trim()) {
    gstin = normalizeGstin(evidence.gstin);
    if (!gstin) return { kind: "invalid", message: `"${evidence.gstin}" is not a valid GSTIN (format or check character). Check it with the buyer.` };
  } else {
    gstin = gstinInText(quoteText);
    gstinFromText = gstin !== undefined;
  }
  const contacts: NonNullable<SupplierIdentifiers["contacts"]> = [];
  if (evidence.phone?.trim()) {
    const key = phoneKey(evidence.phone);
    if (!key) return { kind: "invalid", message: `"${evidence.phone}" is not a phone number.` };
    contacts.push({ kind: "phone", value: evidence.phone.trim(), key });
  }
  if (evidence.email?.trim()) {
    const key = emailKey(evidence.email);
    if (!key) return { kind: "invalid", message: `"${evidence.email}" is not an email address.` };
    contacts.push({ kind: "email", value: evidence.email.trim(), key });
  }
  const aKey = evidence.address?.trim() ? addressKey(evidence.address) : undefined;
  const identifiers: SupplierIdentifiers = {
    ...(gstin && { gstin }),
    ...(aKey && { address: { value: evidence.address!.trim(), key: aKey } }),
    ...(contacts.length && { contacts }),
  };
  const name = evidence.name?.trim() || undefined;

  // Suppliers the identifiers point to.
  const pointed = new Map<number, { supplier: Supplier; by: MatchedBy }>();
  const byGstin = gstin ? store.supplierByGstin(gstin) : undefined;
  if (byGstin) pointed.set(byGstin.id, { supplier: byGstin, by: "gstin" });
  for (const c of contacts) {
    const s = store.supplierByContact(c.kind, c.key);
    if (s && !pointed.has(s.id)) pointed.set(s.id, { supplier: s, by: c.kind });
  }

  // 4. Explicit references.
  let referenced: { supplier: Supplier; by: MatchedBy } | undefined;
  if (evidence.quotationId !== undefined) {
    const q = store.get(evidence.quotationId);
    if (!q) return { kind: "invalid", message: `There is no saved quotation ${evidence.quotationId}.` };
    referenced = { supplier: store.getSupplier(q.supplier.id)!, by: "quotation_id" };
  }
  if (evidence.supplierId !== undefined) {
    const s = store.getSupplier(evidence.supplierId);
    if (!s) return { kind: "invalid", message: `There is no supplier ${evidence.supplierId}.` };
    if (referenced && referenced.supplier.id !== s.id) {
      return conflict(store, [referenced.supplier, s], `Quotation ${evidence.quotationId} belongs to supplier ${referenced.supplier.id}, not supplier ${s.id}.`);
    }
    referenced ??= { supplier: s, by: "supplier_id" };
  }
  if (referenced) {
    const other = [...pointed.values()].find((p) => p.supplier.id !== referenced!.supplier.id);
    if (other) return conflict(store, [referenced.supplier, other.supplier], `The ${other.by} given belongs to supplier ${other.supplier.id}, not supplier ${referenced.supplier.id}.`);
    const clash = identifierClash(referenced.supplier, identifiers);
    if (clash) return conflict(store, [referenced.supplier], `Supplier ${referenced.supplier.id} has ${clash}.`);
    return { kind: "existing", supplier: referenced.supplier, matchedBy: referenced.by, identifiers, gstinFromText };
  }

  if (evidence.newSupplier) {
    const owner = [...pointed.values()][0];
    if (owner) return conflict(store, [owner.supplier], `The ${owner.by} given already belongs to supplier ${owner.supplier.id}; it is not a new supplier.`);
    return { kind: "new", name, identifiers, gstinFromText };
  }

  // 1 and 2. GSTIN, phone, email.
  if (pointed.size > 1) {
    const [a, b] = [...pointed.values()];
    return conflict(store, [...pointed.values()].map((p) => p.supplier), `The ${a!.by} points to supplier ${a!.supplier.id} but the ${b!.by} to supplier ${b!.supplier.id}.`);
  }
  if (pointed.size === 1) {
    const { supplier, by } = [...pointed.values()][0]!;
    const clash = identifierClash(supplier, identifiers);
    if (clash) return conflict(store, [supplier], `The ${by} matches supplier ${supplier.id}, but it has ${clash}.`);
    return { kind: "existing", supplier, matchedBy: by, identifiers, gstinFromText };
  }

  // 3. Verified address, with the name.
  const named = name ? store.suppliersNamed(name) : [];
  if (aKey) {
    const atAddress = named.filter((s) => s.address && addressKey(s.address) === aKey && !identifierClash(s, identifiers));
    if (atAddress.length === 1) return { kind: "existing", supplier: atAddress[0]!, matchedBy: "address", identifiers, gstinFromText };
  }

  // Name only: same-named suppliers that nothing rules out could be this one. Never merged.
  const possible = named.filter((s) => !identifierClash(s, identifiers));
  if (possible.length === 0) return { kind: "new", name, identifiers, gstinFromText };
  const message =
    possible.length === 1
      ? `A supplier named "${possible[0]!.name}" is already saved (supplier ${possible[0]!.id}). Ask the buyer whether this message is from that business or from a different one with the same name.`
      : `${possible.length} saved suppliers are named "${name}". Ask the buyer which one sent this message, or whether it is a different business.`;
  return { kind: "ambiguous", candidates: possible.map((s) => candidate(store, s)), identifiers, message, gstinFromText };
}

/** What makes `s` a different business from the given identifiers (a different GSTIN or address), if anything. */
function identifierClash(s: Supplier, ids: SupplierIdentifiers): string | undefined {
  if (ids.gstin && s.gstin && s.gstin !== ids.gstin) return `a different GSTIN (${s.gstin})`;
  if (ids.address && s.address && addressKey(s.address) !== ids.address.key) return `a different address (${s.address})`;
  return undefined;
}

function conflict(store: QuotationStore, suppliers: Supplier[], message: string): SupplierResolution {
  return { kind: "conflict", candidates: suppliers.map((s) => candidate(store, s)), message: `${message} Nothing was saved; ask the buyer which supplier this is.` };
}

function candidate(store: QuotationStore, s: Supplier): SupplierCandidate {
  const latest = store.list({ supplierId: s.id, effective: true }).at(-1);
  return {
    supplierId: s.id,
    name: s.name,
    gstin: s.gstin,
    contacts: s.contacts.map((c) => c.value),
    address: s.address,
    provisional: s.provisional,
    latestQuotationId: latest?.id ?? null,
  };
}

/** Identifiers to store on an existing supplier: only those it does not have yet. */
export function newIdentifiers(store: QuotationStore, supplier: Supplier, ids: SupplierIdentifiers): SupplierIdentifiers {
  const out: SupplierIdentifiers = {};
  if (ids.gstin && !supplier.gstin && !store.supplierByGstin(ids.gstin)) out.gstin = ids.gstin;
  if (ids.address && !supplier.address) out.address = ids.address;
  const contacts = (ids.contacts ?? []).filter((c) => !store.supplierByContact(c.kind, c.key));
  if (contacts.length) out.contacts = contacts;
  return out;
}

export { supplierKey };
