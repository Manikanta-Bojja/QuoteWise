/**
 * Which supplier business sent a message. A display name is never an identity: two businesses
 * can share one, and a name alone never merges a message into an existing supplier.
 *
 * Evidence, strongest first:
 * 1. The supplier's GSTIN (checksum-checked). Given by the caller, or found in the quote text
 *    when it is certain to be the supplier's and not the buyer's (see `textGstin`).
 * 2. A VERIFIED phone number or email address: verified by the channel (the platform's own sender
 *    details, passed by trusted code) or confirmed by the buyer. A contact that is only read from
 *    the quote, or passed without verification, is kept for reference and never matched on.
 * 3. A VERIFIED business address TOGETHER WITH the same supplier name; both stored and given
 *    address must be verified. An address alone, or with another name, never identifies anyone.
 * 4. An explicit reference: a supplier id or quotation id from an earlier result, which the buyer
 *    or the conversation established; or the buyer's confirmation that it is a new supplier.
 *
 * Outcomes:
 * - existing: one supplier, and no evidence points elsewhere.
 * - new: nothing matches and no saved supplier could be it. A supplier with no verified
 *   identifier is "provisional": known by name only.
 * - ambiguous: saved supplier(s) the evidence neither confirms nor rules out (same name; or an
 *   unverified contact or an address that matches). Nothing is merged; the buyer must say which.
 * - gstin_unclear: the quote shows a GSTIN without saying whose it is (the supplier's or the buyer's).
 * - conflict: the evidence points at different suppliers (a GSTIN on one, a phone on another).
 * - invalid: a malformed GSTIN, the buyer's own GSTIN given as the supplier's, or a reference to a
 *   supplier / quotation that does not exist.
 *
 * Read-only: resolution never writes. Saving the new supplier, or the identifiers an existing one
 * did not have yet, happens with the message, in one transaction.
 */
import { isVerified, type QuotationStore, type Supplier, type SupplierIdentifiers, type Verification } from "./quotations";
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
  /**
   * Who vouches for the phone, email and address given: `channel` (trusted code: the platform's
   * sender details) or `buyer` (the buyer confirmed them). Absent: unverified, never matched on.
   */
  verifiedBy?: "channel" | "buyer";
  /** The buyer's own GSTIN (never a supplier's), e.g. to settle a GSTIN the quote shows. */
  buyerGstin?: string;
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
  | { kind: "gstin_unclear"; gstins: string[]; message: string }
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

export type GstinLabel = "supplier" | "buyer" | "none";

/** Words just before a GSTIN that say whose it is. The nearest cue wins. */
const BUYER_CUE = /\b(your|yours|buyer'?s?|bill(?:ed|ing)?\s+to|ship(?:ped|ping)?\s+to|consignee|customer|client|party|aap(?:k[aei])?|apk[aei]|tumhar[aei])\b/g;
const SUPPLIER_CUE = /\b(our|ours|my|seller|supplier|vendor|firm|company|hamar[aei]|humar[aei]|mera|meri|apna|from)\b/g;
const CUE_WINDOW = 40;

/** Every valid GSTIN in a quote, once each, with whose it says it is ("none": not said). */
export function gstinsInText(text: string): { gstin: string; label: GstinLabel }[] {
  const out = new Map<string, GstinLabel>();
  const upper = text.toUpperCase();
  const lower = text.toLowerCase();
  for (const m of upper.matchAll(/\b\d{2}[A-Z]{5}\d{4}[A-Z][0-9A-Z]{3}\b/g)) {
    const g = normalizeGstin(m[0]);
    if (!g) continue;
    const before = lower.slice(Math.max(0, m.index! - CUE_WINDOW), m.index!);
    const last = (re: RegExp) => Math.max(-1, ...[...before.matchAll(re)].map((c) => c.index!));
    const [b, sp] = [last(BUYER_CUE), last(SUPPLIER_CUE)];
    const label: GstinLabel = b < 0 && sp < 0 ? "none" : b > sp ? "buyer" : "supplier";
    const prev = out.get(g);
    // The same GSTIN written twice with different labels: unclear.
    out.set(g, prev === undefined || prev === label ? label : "none");
  }
  return [...out].map(([gstin, label]) => ({ gstin, label }));
}

/** The one valid GSTIN written in a quote, if there is exactly one (several: none is chosen). */
export function gstinInText(text: string): string | undefined {
  const found = gstinsInText(text);
  return found.length === 1 ? found[0]!.gstin : undefined;
}

/**
 * The supplier's GSTIN from the quote text, only when certain. A GSTIN that is the buyer's (on
 * record, given now, or labelled "your GSTIN", "bill to" …) is never taken. An unlabelled one is
 * the supplier's only if a saved supplier already has it, or the buyer's own GSTIN is on record
 * (so this one, being different, is not the buyer's). Otherwise: unclear, and the buyer is asked.
 */
export function textGstin(store: QuotationStore, text: string, buyer: Set<string>): { gstin?: string } | { unclear: string[] } {
  const all = gstinsInText(text).filter((g) => !buyer.has(g.gstin) && g.label !== "buyer");
  if (all.length === 0) return {};
  const labelled = all.filter((g) => g.label === "supplier");
  if (labelled.length === 1) return { gstin: labelled[0]!.gstin };
  if (all.length === 1) {
    const g = all[0]!.gstin;
    if (store.supplierByGstin(g) || buyer.size > 0) return { gstin: g };
  }
  return { unclear: all.map((g) => g.gstin) };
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

/** The buyer's GSTINs: on record, plus one given with this message. */
export function buyerGstinSet(store: QuotationStore, given?: string): Set<string> {
  const set = new Set(store.buyerGstins());
  const g = given?.trim() ? normalizeGstin(given) : undefined;
  if (g) set.add(g);
  return set;
}

/** Resolve who sent a message. `quoteText` is searched for the supplier's GSTIN when none is given. */
export function resolveSupplier(store: QuotationStore, evidence: SupplierEvidence, quoteText = ""): SupplierResolution {
  // Normalise and check the evidence.
  if (evidence.buyerGstin?.trim() && !normalizeGstin(evidence.buyerGstin)) {
    return { kind: "invalid", message: `"${evidence.buyerGstin}" is not a valid GSTIN (format or check character). Check the buyer's GSTIN with the buyer.` };
  }
  const buyer = buyerGstinSet(store, evidence.buyerGstin);
  let gstin: string | undefined;
  let gstinFromText = false;
  if (evidence.gstin?.trim()) {
    gstin = normalizeGstin(evidence.gstin);
    if (!gstin) return { kind: "invalid", message: `"${evidence.gstin}" is not a valid GSTIN (format or check character). Check it with the buyer.` };
    if (buyer.has(gstin)) return { kind: "invalid", message: `${gstin} is the buyer's own GSTIN, not the supplier's. Ask the buyer for the supplier's GSTIN, or leave it out.` };
    if (gstinsInText(quoteText).some((g) => g.gstin === gstin && g.label === "buyer")) {
      return { kind: "gstin_unclear", gstins: [gstin], message: `The quote calls ${gstin} the buyer's GSTIN, but it was given as the supplier's. Ask the buyer whose GSTIN it is.` };
    }
  } else {
    const found = textGstin(store, quoteText, buyer);
    if ("unclear" in found) {
      const list = found.unclear.join(", ");
      return {
        kind: "gstin_unclear",
        gstins: found.unclear,
        message: `The quote shows GSTIN ${list} without saying whose it is: the supplier's or the buyer's own. Ask the buyer. If it is the supplier's, call again with supplierGstin; if it is the buyer's, call again with buyerGstin.`,
      };
    }
    gstin = found.gstin;
    gstinFromText = gstin !== undefined;
  }
  const verifiedBy: Verification = evidence.verifiedBy ?? "unconfirmed_input";
  const contacts: NonNullable<SupplierIdentifiers["contacts"]> = [];
  if (evidence.phone?.trim()) {
    const key = phoneKey(evidence.phone);
    if (!key) return { kind: "invalid", message: `"${evidence.phone}" is not a phone number.` };
    contacts.push({ kind: "phone", value: evidence.phone.trim(), key, verifiedBy });
  }
  if (evidence.email?.trim()) {
    const key = emailKey(evidence.email);
    if (!key) return { kind: "invalid", message: `"${evidence.email}" is not an email address.` };
    contacts.push({ kind: "email", value: evidence.email.trim(), key, verifiedBy });
  }
  const aKey = evidence.address?.trim() ? addressKey(evidence.address) : undefined;
  const identifiers: SupplierIdentifiers = {
    ...(gstin && { gstin }),
    ...(aKey && { address: { value: evidence.address!.trim(), key: aKey, verifiedBy } }),
    ...(contacts.length && { contacts }),
  };
  const name = evidence.name?.trim() || undefined;

  // Suppliers that the GSTIN or a VERIFIED contact points to. Unverified ones are only hints.
  const pointed = new Map<number, { supplier: Supplier; by: MatchedBy }>();
  const hints = new Map<number, { supplier: Supplier; why: string }>();
  const byGstin = gstin ? store.supplierByGstin(gstin) : undefined;
  if (byGstin) pointed.set(byGstin.id, { supplier: byGstin, by: "gstin" });
  for (const c of contacts) {
    if (isVerified(c.verifiedBy)) {
      const s = store.supplierByContact(c.kind, c.key);
      if (s && !pointed.has(s.id)) pointed.set(s.id, { supplier: s, by: c.kind });
    } else {
      for (const s of store.suppliersWithContact(c.kind, c.key)) hints.set(s.id, { supplier: s, why: `the ${c.kind} given (not verified) is saved for it` });
    }
  }
  for (const s of aKey ? store.suppliersAtAddress(aKey) : []) {
    if (!hints.has(s.id)) hints.set(s.id, { supplier: s, why: "it has the same address (an address alone, or unverified, does not identify a supplier)" });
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

  // 1 and 2. GSTIN, verified phone or email.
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

  // 3. A verified address TOGETHER WITH the same name; the saved address must be verified too.
  const named = name ? store.suppliersNamed(name) : [];
  const address = identifiers.address;
  if (address && isVerified(address.verifiedBy)) {
    const atAddress = named.filter((s) => s.address && isVerified(s.addressVerifiedBy) && addressKey(s.address) === address.key && !identifierClash(s, identifiers));
    if (atAddress.length === 1) return { kind: "existing", supplier: atAddress[0]!, matchedBy: "address", identifiers, gstinFromText };
  }

  // Name only, or only unverified hints: saved suppliers that nothing rules out could be this one. Never merged.
  const possible = new Map<number, { supplier: Supplier; why: string }>();
  for (const s of named) if (!identifierClash(s, identifiers)) possible.set(s.id, { supplier: s, why: "it has the same name" });
  for (const [id, h] of hints) if (!possible.has(id) && !identifierClash(h.supplier, identifiers)) possible.set(id, h);
  if (possible.size === 0) return { kind: "new", name, identifiers, gstinFromText };
  const list = [...possible.values()];
  const message =
    list.length === 1
      ? `Supplier ${list[0]!.supplier.id} ("${list[0]!.supplier.name}") could have sent this: ${list[0]!.why}. Ask the buyer whether this message is from that business or from a different one.`
      : `${list.length} saved suppliers could have sent this (${list.map((p) => `supplier ${p.supplier.id}: ${p.why}`).join("; ")}). Ask the buyer which one, or whether it is a different business.`;
  return { kind: "ambiguous", candidates: list.map((p) => candidate(store, p.supplier)), identifiers, message, gstinFromText };
}

/** What makes `s` a different business from the given identifiers (a different GSTIN or address), if anything. */
function identifierClash(s: Supplier, ids: SupplierIdentifiers): string | undefined {
  if (ids.gstin && s.gstin && s.gstin !== ids.gstin) return `a different GSTIN (${s.gstin})`;
  // Addresses rule a supplier out only when both are verified.
  if (ids.address && isVerified(ids.address.verifiedBy) && s.address && isVerified(s.addressVerifiedBy) && addressKey(s.address) !== ids.address.key) {
    return `a different verified address (${s.address})`;
  }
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
    contacts: s.contacts.map((c) => (isVerified(c.verifiedBy) ? c.value : `${c.value} (unverified)`)),
    address: s.address,
    provisional: s.provisional,
    latestQuotationId: latest?.id ?? null,
  };
}

/** Identifiers to store on an existing supplier: only those it does not have yet. */
export function newIdentifiers(store: QuotationStore, supplier: Supplier, ids: SupplierIdentifiers): SupplierIdentifiers {
  const out: SupplierIdentifiers = {};
  if (ids.gstin && !supplier.gstin && !store.supplierByGstin(ids.gstin)) out.gstin = ids.gstin;
  // A first address; or the same address, now verified (an upgrade). A different one is never written over.
  if (ids.address && (!supplier.address || (addressKey(supplier.address) === ids.address.key && isVerified(ids.address.verifiedBy)))) out.address = ids.address;
  // A verified contact has one owner; an unverified one is only a note on this supplier.
  const contacts = (ids.contacts ?? []).filter((c) => !isVerified(c.verifiedBy) || !store.supplierByContact(c.kind, c.key) || store.supplierByContact(c.kind, c.key)!.id === supplier.id);
  if (contacts.length) out.contacts = contacts;
  return out;
}

export { supplierKey };
