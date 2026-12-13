import { defineTool } from "eve/tools";
import { z } from "zod";
import { requirementSchema } from "../lib/quote/schema";

export default defineTool({
  description: [
    "Compare SAVED supplier quotations for the buyer's requirement. Reads each supplier's latest",
    "saved quotation from the database (or only the suppliers named), recalculates the landed",
    "cost (confirmed, estimated and unknown parts), the questions to ask each supplier, and a",
    "comparison grouped by how complete each cost is. Never calls the extraction model: do not",
    "re-extract quotes to compare them. Needs the requirement (at least the quantity); ask the",
    "buyer if it is missing. Incomplete totals are minimums; never rank them against complete ones.",
  ].join(" "),
  inputSchema: z.object({
    requirement: requirementSchema,
    suppliers: z.array(z.string().min(1)).optional().describe("Only these suppliers (names as saved). Default: every saved supplier"),
  }),
  async execute({ requirement, suppliers }) {
    const { withQuotationStore } = await import("../lib/store");
    const { analyseSaved, comparisonView } = await import("../lib/saved-analysis");
    return withQuotationStore((store) => {
      const notFound: string[] = [];
      const records = suppliers
        ? suppliers.flatMap((name) => {
            const found = store.list({ supplier: name, latestPerSupplier: true });
            if (found.length === 0) notFound.push(name);
            return found;
          })
        : store.list({ latestPerSupplier: true });
      const unique = records.filter((r, i) => records.findIndex((x) => x.id === r.id) === i); // a name given twice
      if (unique.length === 0) {
        return { compared: 0, notFound, message: "No saved quotations to compare. Extract the supplier quotes first." };
      }
      return { compared: unique.length, notFound, ...comparisonView(analyseSaved(unique, requirement)) };
    });
  },
});
