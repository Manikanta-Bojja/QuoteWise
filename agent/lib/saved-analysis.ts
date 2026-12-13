/**
 * Joins the database to the existing pipeline, without either knowing the other:
 * - `extractAndSave`: run the existing extraction once and store the outcome (success or failure).
 * - `analyseSaved`: rerun landed cost, questions and comparison on stored quotations. No model
 *   is called: extraction is not part of it, so stored quotations can be re-costed for a new
 *   requirement, or after an update, as often as needed.
 */
import { type Analysis, assess, compareAnalyses, type SupplierAnalysis } from "./quote/analyse";
import { type ExtractOptions, extractQuotation } from "./quote/extract";
import type { Quotation, Requirement } from "./quote/schema";
import { factPaths, getPath } from "./quote/validation/types";
import type { QuotationStore, QuoteSource, StoredQuotation } from "./store";

/**
 * Extract once and save the outcome. A failed attempt is saved too. When the sender is not
 * known and extraction failed (so no name could be read), it is saved under a dated label that
 * says so: never an invented supplier name, and never a second model call.
 */
export async function extractAndSave(store: QuotationStore, source: QuoteSource, options: ExtractOptions = {}): Promise<StoredQuotation> {
  const result = await extractQuotation(source.sourceText, { ...options, supplierName: source.supplierName, channel: source.channel });
  const supplierName = source.supplierName ?? (result.ok ? undefined : unnamedQuoteLabel());
  return store.save({ ...source, supplierName }, result);
}

/** Label for a quote whose sender is unknown. Unique, so unnamed quotes never merge. */
const unnamedQuoteLabel = (at = new Date()) => `Unnamed quote ${at.toISOString()}`;

export interface SavedAnalysis extends Analysis {
  /** Which stored quotation each `suppliers` entry came from, in the same order. */
  quotationIds: number[];
  /** Which supplier each entry is, in the same order. */
  supplierIds: number[];
}

export function analyseSaved(records: StoredQuotation[], requirement: Requirement): SavedAnalysis {
  const label = supplierLabels(records);
  const suppliers: SupplierAnalysis[] = records.map((r) => {
    if (r.status !== "extracted") return { ok: false, supplier: label(r), failure: { ok: false, rawText: r.sourceText, ...r.failure } };
    // Same-named suppliers are labelled apart everywhere, including the cost rows built from the quotation.
    const quotation = label(r) === r.supplier.name ? r.quotation : { ...r.quotation, supplier: { ...r.quotation.supplier, name: label(r) } };
    return { ok: true, supplier: label(r), quotation, issues: r.issues, ...assess(quotation, requirement) };
  });
  return { suppliers, comparison: compareAnalyses(suppliers, requirement), quotationIds: records.map((r) => r.id), supplierIds: records.map((r) => r.supplier.id) };
}

/** Display names; two different suppliers with the same name are told apart by their supplier id. */
function supplierLabels(records: StoredQuotation[]): (r: StoredQuotation) => string {
  const idsByName = new Map<string, Set<number>>();
  for (const r of records) idsByName.set(r.supplier.name, (idsByName.get(r.supplier.name) ?? new Set()).add(r.supplier.id));
  return (r) => ((idsByName.get(r.supplier.name)?.size ?? 0) > 1 ? `${r.supplier.name} (supplier ${r.supplier.id})` : r.supplier.name);
}

export interface CurrentFilter {
  /** Only this procurement. Default: every procurement (each supplier's latest effective quotation). */
  procurementId?: number;
  supplierIds?: number[];
}

/**
 * What to compare: each supplier's EFFECTIVE quotation (its current one, revisions applied),
 * never superseded rows or old messages. A supplier with no effective quotation yet (only failed
 * attempts) is included with its latest failed attempt, so the buyer sees it could not be read.
 */
export function currentQuotations(store: QuotationStore, filter: CurrentFilter = {}): StoredQuotation[] {
  const scope = filter.procurementId === undefined ? {} : { procurementId: filter.procurementId };
  const bySupplier = new Map<number, StoredQuotation>();
  for (const r of store.list(scope)) {
    if (filter.supplierIds && !filter.supplierIds.includes(r.supplier.id)) continue;
    const kept = bySupplier.get(r.supplier.id);
    const better = !kept || (r.status === "extracted" ? kept.status !== "extracted" || r.id > kept.id : kept.status === "failed" && r.id > kept.id);
    if (better) bySupplier.set(r.supplier.id, r);
  }
  const effective = new Set(store.list({ ...scope, effective: true }).map((r) => r.id));
  return [...bySupplier.values()].filter((r) => r.status === "failed" || effective.has(r.id)).sort((a, b) => a.id - b.id);
}

/** Compare each supplier's current (effective) quotation. */
export function compareLatestSaved(store: QuotationStore, requirement: Requirement, filter: CurrentFilter = {}): SavedAnalysis {
  return analyseSaved(currentQuotations(store, filter), requirement);
}

/**
 * What the agent is told after a quote was extracted and saved: the quotation id to refer to it
 * by, and the structured quotation with every fact's status, the supplier's words and notes,
 * the offers, ambiguities and conflicts. `unknown` lists what the quote does not say.
 * With a requirement, the landed cost and the full clarification questions are added.
 */
export type SavedExtractionView =
  | {
      saved: true;
      quotationId: number;
      supplier: string;
      status: "extracted";
      quotation: Omit<Quotation, "rawText">;
      unknown: string[];
      offers: number;
      /** What the checks changed in the model's answer, as messages. */
      corrections: string[];
      /** The supplier's own questions to answer: from ambiguities and conflicts, or, with a requirement, all of them. */
      questions: string[];
      cost?: ReturnType<typeof assess>["cost"];
    }
  | { saved: true; quotationId: number; supplier: string; status: "failed"; failure: { stage: string; message: string } };

export function savedExtractionView(r: StoredQuotation, requirement?: Requirement): SavedExtractionView {
  if (r.status === "failed") {
    return { saved: true, quotationId: r.id, supplier: r.supplier.name, status: "failed", failure: { stage: r.failure.stage, message: r.failure.message } };
  }
  const { rawText: _raw, ...quotation } = r.quotation;
  const assessed = requirement ? assess(r.quotation, requirement) : undefined;
  return {
    saved: true,
    quotationId: r.id,
    supplier: r.supplier.name,
    status: "extracted",
    quotation,
    unknown: unknownFacts(r.quotation),
    offers: r.quotation.otherOffers.length,
    corrections: r.issues.map((i) => `${i.path}: ${i.message}`),
    questions: assessed
      ? assessed.questions.map((q) => q.question)
      : [...r.quotation.ambiguities.map((a) => a.question), ...r.quotation.conflicts.map((c) => c.question)],
    ...(assessed && { cost: assessed.cost }),
  };
}

/** What the quote does not say, leaving out price parts its unit does not use (weight unless per kg, quantity unless a lump sum). */
function unknownFacts(q: Quotation): string[] {
  const basis = q.pricing.basis.status === "unknown" ? undefined : q.pricing.basis.value;
  return factPaths({ otherOffers: [] }).filter((path) => {
    if (path === "pricing.weightPerBoxKg" && basis !== "per_kg") return false;
    if (path === "pricing.forQuantity" && basis !== "lump_sum") return false;
    return (getPath(q, path) as { status: string }).status === "unknown";
  });
}

/** What the agent is told after comparing saved quotations: no quotation bodies, which it already saw. */
export function comparisonView(a: SavedAnalysis) {
  return {
    requirement: a.comparison.requirement,
    rows: a.comparison.rows,
    notes: a.comparison.notes,
    suppliers: a.suppliers.map((s, i) =>
      s.ok
        ? { quotationId: a.quotationIds[i]!, supplierId: a.supplierIds[i]!, supplier: s.supplier, status: "extracted" as const, cost: s.cost, questions: s.questions.map((q) => q.question) }
        : { quotationId: a.quotationIds[i]!, supplierId: a.supplierIds[i]!, supplier: s.supplier, status: "failed" as const, failure: `${s.failure.stage}: ${s.failure.message}` },
    ),
  };
}

