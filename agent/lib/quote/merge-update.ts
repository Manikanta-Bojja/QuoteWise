/**
 * A supplier's revision message, merged into its current (effective) quotation.
 *
 * The revision is extracted on its own, so everything it does not mention comes back unknown.
 * Unknown in a revision means "not addressed", never "removed". The rules:
 * - A fact the revision states (confirmed or estimated) replaces the old one, with the
 *   revision's own words as its evidence. Restating the same value keeps the original evidence,
 *   except that an estimate the revision now confirms becomes confirmed.
 * - A fact the revision does not mention keeps its value, status and original evidence.
 * - A fact the revision withdraws or makes unclear becomes unknown, with a note quoting the
 *   supplier's words. It never stays active. "Unclear" is either a checked `revision.withdrawn`
 *   entry, or the revision's own conflict or vague/conditional wording about that fact while
 *   not stating a value for it ("freight dekh lenge").
 * - The price is one unit: a revision that states the figure or its basis replaces the whole
 *   price (figure, basis, weight, lump-sum quantity, condition). An old basis is never attached
 *   to a new figure, so "Revised rate ₹15" with no unit leaves the unit unknown.
 * - A revision that replaces the earlier quotation as a whole (`revision.replaces`) carries
 *   nothing over: the new extraction is the quotation.
 * - Lists: alternative offers, inclusions and open questions are kept and the revision's added.
 *   Ambiguities and conflicts are kept unless the revision changes or withdraws their field
 *   (then they are answered or moot); the revision's own are added.
 * Unknown never becomes confirmed except by the revision's own words.
 */
import type { RevisionSignals } from "./extract";
import type { WithdrawableField } from "./model-schema";
import type { Quotation } from "./schema";

/** The facts a revision can change, each merged as one unit. */
const UNITS = ["pricing", "spec.ply", "spec.dimensions", "quotedQuantity", "gst", "freight", "moq", "delivery", "paymentTerms", "validityDays"] as const;
type Unit = (typeof UNITS)[number];

const WITHDRAWN_UNIT: Record<Exclude<WithdrawableField, "offers">, Unit> = {
  price: "pricing",
  gst: "gst",
  freight: "freight",
  moq: "moq",
  delivery: "delivery",
  payment: "paymentTerms",
  validity: "validityDays",
  ply: "spec.ply",
  size: "spec.dimensions",
  qty: "quotedQuantity",
};

export interface MergedRevision {
  quotation: Quotation;
  action: "updated" | "replaced" | "unchanged";
  /** Units the revision changed (new value, or an estimate now confirmed). */
  changed: string[];
  /** Units the revision withdrew or made unclear (now unknown), plus "otherOffers" if withdrawn. */
  withdrawn: string[];
}

type AnyFact = { status: "confirmed" | "estimated" | "unknown"; value?: unknown; source?: string; note?: string };

export function mergeRevision(current: Quotation, revision: Quotation, signals: RevisionSignals = { withdrawn: [] }): MergedRevision {
  const { rawText: _old, ...base } = structuredClone(current);
  const { rawText: _new, ...incoming } = structuredClone(revision);

  if (signals.replaces) {
    const quotation = { ...incoming, supplier: base.supplier } as Quotation;
    return { quotation, action: "replaced", changed: UNITS.filter((u) => stated(read(incoming, u))), withdrawn: [] };
  }

  const merged = base as Quotation;
  const changed: string[] = [];
  const withdrawn: string[] = [];
  const withdrawnUnits = new Map<Unit, string>();
  let offersWithdrawn: string | undefined;
  for (const w of signals.withdrawn) {
    if (w.field === "offers") offersWithdrawn = w.words;
    else withdrawnUnits.set(WITHDRAWN_UNIT[w.field], w.words);
  }
  // The revision's own conflicts and unclear wording make that fact unclear too.
  for (const c of incoming.conflicts) {
    const unit = unitOfField(c.field);
    if (unit && !withdrawnUnits.has(unit)) withdrawnUnits.set(unit, c.statements.join(" / "));
  }
  for (const a of incoming.ambiguities) {
    const unit = unitOfField(a.field);
    if (unit && !withdrawnUnits.has(unit)) withdrawnUnits.set(unit, a.wording);
  }

  for (const unit of UNITS) {
    const before = read(merged, unit);
    const after = read(incoming, unit);
    if (stated(after)) {
      if (!sameValue(before, after)) {
        write(merged, unit, after);
        changed.push(unit);
      } else if (factOf(before).status === "estimated" && factOf(after).status === "confirmed") {
        write(merged, unit, after);
        changed.push(unit);
      }
      continue;
    }
    const words = withdrawnUnits.get(unit);
    if (words !== undefined && stated(before)) {
      write(merged, unit, unit === "pricing" ? withdrawnPrice(words) : { status: "unknown", note: withdrawnNote(words) });
      withdrawn.push(unit);
    }
  }

  // Lists.
  const touched = new Set<string>([...changed, ...withdrawn]);
  if (offersWithdrawn !== undefined && merged.otherOffers.length) {
    merged.otherOffers = [];
    withdrawn.push("otherOffers");
  }
  merged.otherOffers = appendNew(merged.otherOffers, incoming.otherOffers, (o) => o.wording);
  merged.inclusions = appendNew(merged.inclusions, incoming.inclusions, (s) => s);
  merged.openQuestions = appendNew(merged.openQuestions, incoming.openQuestions, (s) => s);
  merged.ambiguities = appendNew(
    merged.ambiguities.filter((a) => !touched.has(unitOfField(a.field) ?? "")),
    incoming.ambiguities,
    (a) => `${a.field}|${a.wording}`,
  );
  merged.conflicts = appendNew(
    merged.conflicts.filter((c) => !touched.has(unitOfField(c.field) ?? "")),
    incoming.conflicts,
    (c) => `${c.field}|${c.statements.join("|")}`,
  );
  const lists = (q: Quotation) => JSON.stringify([q.otherOffers, q.inclusions, q.openQuestions, q.ambiguities, q.conflicts]);
  const listsChanged = lists(merged) !== lists(current);

  const action = changed.length || withdrawn.length || listsChanged ? "updated" : "unchanged";
  return { quotation: merged, action, changed, withdrawn };
}

/** How many facts besides the price a message must state to count as a complete quotation. */
export const COMPLETE_QUOTE_MIN_OTHER_FACTS = 3;

/**
 * Whether a revision is a complete quotation whose intent is unclear: it states the price and at
 * least `COMPLETE_QUOTE_MIN_OTHER_FACTS` other facts, does not say it replaces the earlier quote,
 * and the earlier quote has terms it does not address (`omitted`). Merging would keep those terms
 * active; replacing would drop them. Neither is safe to guess, so the buyer is asked.
 * Nothing omitted: merging and replacing give the same facts, so there is nothing to ask.
 */
export function unclearReplacement(current: Quotation, revision: Quotation, signals: RevisionSignals = { withdrawn: [] }): { omitted: string[] } | undefined {
  if (signals.replaces) return undefined;
  const statedUnits = UNITS.filter((u) => stated(read(revision, u)));
  if (!statedUnits.includes("pricing") || statedUnits.length - 1 < COMPLETE_QUOTE_MIN_OTHER_FACTS) return undefined;
  const addressed = new Set<string>(statedUnits);
  for (const w of signals.withdrawn) addressed.add(w.field === "offers" ? "otherOffers" : WITHDRAWN_UNIT[w.field]);
  for (const f of [...revision.conflicts.map((c) => c.field), ...revision.ambiguities.map((a) => a.field)]) {
    const unit = unitOfField(f);
    if (unit) addressed.add(unit);
  }
  const omitted: string[] = UNITS.filter((u) => !addressed.has(u) && stated(read(current, u)));
  if (current.otherOffers.length && !revision.otherOffers.length && !addressed.has("otherOffers")) omitted.push("otherOffers");
  return omitted.length ? { omitted } : undefined;
}

/** For the agent and the history: which unit an ambiguity's free-text field is about. */
export function unitOfField(field: string): Unit | undefined {
  const f = field.toLowerCase();
  if (/price|rate|amount|basis|bhav|cost/.test(f)) return "pricing";
  if (/gst|tax/.test(f)) return "gst";
  if (/freight|transport|bhada|kiraya|shipping/.test(f)) return "freight";
  if (/moq|minimum/.test(f)) return "moq";
  if (/deliver|dispatch|lead/.test(f)) return "delivery";
  if (/pay|credit|advance/.test(f)) return "paymentTerms";
  if (/valid/.test(f)) return "validityDays";
  if (/ply/.test(f)) return "spec.ply";
  if (/size|dimension/.test(f)) return "spec.dimensions";
  if (/qty|quantity/.test(f)) return "quotedQuantity";
  return undefined;
}

function read(q: Partial<Quotation>, unit: Unit): unknown {
  return unit.split(".").reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], q);
}

function write(q: Quotation, unit: Unit, value: unknown) {
  const keys = unit.split(".");
  const parent = keys.slice(0, -1).reduce<Record<string, unknown>>((o, k) => o[k] as Record<string, unknown>, q as unknown as Record<string, unknown>);
  parent[keys.at(-1)!] = value;
}

/** The fact that says whether a unit was stated: the price's figure or basis; otherwise the fact itself. */
function factOf(v: unknown): AnyFact {
  const p = v as { amountInr?: AnyFact; basis?: AnyFact; status?: string };
  if (p.amountInr && p.basis) return p.amountInr.status !== "unknown" ? p.amountInr : p.basis;
  return v as AnyFact;
}

function stated(v: unknown): boolean {
  const p = v as { amountInr?: AnyFact; basis?: AnyFact };
  if (p?.amountInr && p.basis) return p.amountInr.status !== "unknown" || p.basis.status !== "unknown";
  return (v as AnyFact | undefined)?.status !== undefined && (v as AnyFact).status !== "unknown";
}

/** Same value and status, ignoring the evidence: the revision restates what was known. */
function sameValue(a: unknown, b: unknown): boolean {
  const strip = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(strip);
    if (v && typeof v === "object") {
      return Object.fromEntries(
        Object.entries(v as Record<string, unknown>)
          .filter(([k]) => k !== "source" && k !== "note")
          .map(([k, x]) => [k, strip(x)]),
      );
    }
    return v;
  };
  return JSON.stringify(strip(a)) === JSON.stringify(strip(b));
}

const withdrawnNote = (words: string) => `Withdrawn or made unclear by the supplier's revision: "${words}"`;

function withdrawnPrice(words: string): Quotation["pricing"] {
  const note = withdrawnNote(words);
  return { amountInr: { status: "unknown", note }, basis: { status: "unknown", note }, weightPerBoxKg: { status: "unknown" }, forQuantity: { status: "unknown" } };
}

function appendNew<T>(kept: T[], added: T[], key: (t: T) => string): T[] {
  const seen = new Set(kept.map(key));
  return [...kept, ...added.filter((t) => !seen.has(key(t)))];
}
