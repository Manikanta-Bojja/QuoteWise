/**
 * Side-by-side comparison of suppliers for one requirement. Deterministic: no LLM.
 *
 * This is not a recommendation. It sorts suppliers into groups that can fairly be compared:
 * - complete_confirmed: every cost line confirmed.
 * - complete_estimated: every cost line known, some only estimated.
 * - incomplete: at least one cost line unknown; the known total is a floor, not a price.
 * - failed: extraction failed; nothing is known.
 * Within a group, rows are ordered by known cost per needed box.
 */
import type { ClarificationQuestion } from "./clarify";
import type { CostItem, LandedCostResult } from "./landed-cost";
import type { Quotation, Requirement } from "./schema";

export type CostGroup = "complete_confirmed" | "complete_estimated" | "incomplete" | "failed";

export interface SupplierRow {
  supplier: string;
  group: CostGroup;
  billedQuantity: number | null;
  surplusUnits: number | null;
  confirmedInr: number | null;
  estimatedInr: number | null;
  /** confirmed + estimated. For an incomplete row, the true cost is at least this. */
  knownInr: number | null;
  unknownItems: CostItem[];
  estimatedItems: CostItem[];
  costPerNeededBoxInr: number | null;
  /** Problems that stop this quote meeting the need as it stands (spec, deadline, price). */
  blockers: string[];
  /** Non-price terms worth weighing: credit, advance, discounts, validity, inclusions. */
  terms: string[];
  conflicts: number;
  openQuestions: number;
  failure?: string;
}

export interface Comparison {
  requirement: Requirement;
  rows: SupplierRow[];
  notes: string[];
}

export type ComparisonEntry =
  | { quotation: Quotation; cost: LandedCostResult; questions: ClarificationQuestion[] }
  | { supplier: string; failure: string };

const GROUP_ORDER: CostGroup[] = ["complete_confirmed", "complete_estimated", "incomplete", "failed"];
const TERM_FLAGS = new Set(["ADVANCE_REQUIRED", "CREDIT_OFFERED", "CONDITIONAL_DISCOUNT", "SHORT_VALIDITY", "MOQ_ABOVE_REQUIREMENT"]);

export function compareSuppliers(entries: ComparisonEntry[], requirement: Requirement): Comparison {
  const rows = entries.map(toRow).sort((a, b) => {
    const g = GROUP_ORDER.indexOf(a.group) - GROUP_ORDER.indexOf(b.group);
    if (g !== 0) return g;
    return (a.costPerNeededBoxInr ?? Number.POSITIVE_INFINITY) - (b.costPerNeededBoxInr ?? Number.POSITIVE_INFINITY);
  });

  const notes = [
    "Not a recommendation: rows are grouped by how complete their costs are, then ordered by known cost per needed box.",
    "An incomplete row's total leaves out its unknown costs, so it is a minimum and cannot be ranked against complete rows.",
    "Estimated amounts rest on approximate or interpreted wording; see each supplier's questions.",
  ];
  const cheapestFloor = rows.find((r) => r.group === "incomplete");
  const cheapestComplete = rows.find((r) => r.group === "complete_confirmed" || r.group === "complete_estimated");
  if (
    cheapestFloor?.costPerNeededBoxInr != null &&
    cheapestComplete?.costPerNeededBoxInr != null &&
    cheapestFloor.costPerNeededBoxInr < cheapestComplete.costPerNeededBoxInr
  ) {
    notes.push(
      `${cheapestFloor.supplier} looks cheaper (from ₹${cheapestFloor.costPerNeededBoxInr}/box), but ${cheapestFloor.unknownItems.join(" and ")} ${cheapestFloor.unknownItems.length > 1 ? "are" : "is"} unknown.`,
    );
  }
  return { requirement, rows, notes };
}

function toRow(entry: ComparisonEntry): SupplierRow {
  if ("failure" in entry) {
    return {
      supplier: entry.supplier,
      group: "failed",
      billedQuantity: null,
      surplusUnits: null,
      confirmedInr: null,
      estimatedInr: null,
      knownInr: null,
      unknownItems: ["goods", "gst", "freight"],
      estimatedItems: [],
      costPerNeededBoxInr: null,
      blockers: [`Extraction failed: ${entry.failure}`],
      terms: [],
      conflicts: 0,
      openQuestions: 0,
      failure: entry.failure,
    };
  }
  const { quotation, cost, questions } = entry;
  const t = cost.totals;
  const group: CostGroup = !t.isComplete ? "incomplete" : t.status === "confirmed" ? "complete_confirmed" : "complete_estimated";
  const terms = [
    ...cost.flags.filter((f) => TERM_FLAGS.has(f.code)).map((f) => f.message),
    ...quotation.inclusions.map((i) => `Includes ${i}`),
    ...quotation.otherOffers.map((o) => `Other offer (not costed): ${o.wording}${o.condition ? ` [only if: ${o.condition}]` : ""}`),
  ];
  return {
    supplier: cost.supplier,
    group,
    billedQuantity: cost.billedQuantity,
    surplusUnits: cost.surplusUnits,
    confirmedInr: t.confirmedInr,
    estimatedInr: t.estimatedInr,
    knownInr: t.knownInr,
    unknownItems: t.unknownItems,
    estimatedItems: t.estimatedItems,
    costPerNeededBoxInr: cost.costPerNeededBoxInr,
    blockers: cost.flags.filter((f) => f.severity === "blocker").map((f) => f.message),
    terms,
    conflicts: quotation.conflicts.length,
    openQuestions: questions.length,
  };
}
