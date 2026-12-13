import { defineTool } from "eve/tools";
import { z } from "zod";
import { requirementSchema } from "../lib/quote/schema";

export default defineTool({
  description: [
    "Compare SAVED supplier quotations for the buyer's requirement. Uses each supplier's current (effective) quotation,",
    "with every revision applied: never superseded offers or old messages. Pass procurementId to compare only the quotes",
    "for that buying need. Recalculates the landed cost (confirmed, estimated and unknown parts), the questions to ask",
    "each supplier, and a comparison grouped by how complete each cost is. Never calls the extraction model: do not",
    "re-extract quotes to compare them. Needs the requirement (at least the quantity); ask the buyer if it is missing,",
    "or pass the procurementId to use its requirement. Incomplete totals are minimums; never rank them against complete ones.",
  ].join(" "),
  inputSchema: z.object({
    requirement: requirementSchema.optional().describe("Default: the procurement's requirement"),
    procurementId: z.number().int().positive().optional().describe("Only quotations for this buying need"),
    supplierIds: z.array(z.number().int().positive()).optional().describe("Only these suppliers, by id"),
    suppliers: z.array(z.string().min(1)).optional().describe("Only these suppliers, by name (a name can match several suppliers)"),
  }),
  async execute({ requirement, procurementId, supplierIds, suppliers }) {
    const { withQuotationStore } = await import("../lib/store");
    const { analyseSaved, comparisonView, currentQuotations } = await import("../lib/saved-analysis");
    return withQuotationStore((store) => {
      const procurement = procurementId === undefined ? undefined : store.getProcurement(procurementId);
      if (procurementId !== undefined && !procurement) return { compared: 0, notFound: [], message: `There is no procurement ${procurementId}.` };
      const need = requirement ?? procurement?.requirement;
      if (!need) return { compared: 0, notFound: [], message: "The requirement is needed to compare: ask the buyer for at least the quantity." };
      const notFound: string[] = [];
      let ids = supplierIds;
      if (suppliers) {
        const named = suppliers.flatMap((name) => {
          const found = store.suppliersNamed(name).map((s) => s.id);
          if (found.length === 0) notFound.push(name);
          return found;
        });
        ids = [...(ids ?? []), ...named];
      }
      const records = currentQuotations(store, { procurementId, ...(ids && { supplierIds: ids }) });
      if (records.length === 0) {
        return { compared: 0, notFound, message: "No saved quotations to compare. Extract the supplier quotes first." };
      }
      return { compared: records.length, notFound, ...(procurementId !== undefined && { procurementId }), ...comparisonView(analyseSaved(records, need)) };
    });
  },
});
