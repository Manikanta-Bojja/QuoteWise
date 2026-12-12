import { defineTool } from "eve/tools";
import { z } from "zod";
import { analyseStructured } from "../lib/quote/analyse";
import { quotationSchema, requirementSchema } from "../lib/quote/schema";

export default defineTool({
  description: [
    "Compare several suppliers' quotations for the buyer's requirement. Pass the quotations returned",
    "by extract_quotation, unchanged. Returns, per supplier, the landed cost (confirmed, estimated and",
    "unknown parts), the questions to ask that supplier, and a comparison grouped by how complete each",
    "cost is. Incomplete totals are minimums; never present them as the full price or rank them against",
    "complete ones. This is not a recommendation: explain the groups, then let the buyer decide.",
  ].join(" "),
  inputSchema: z.object({
    quotations: z.array(quotationSchema).min(1),
    requirement: requirementSchema,
  }),
  execute({ quotations, requirement }) {
    return analyseStructured(quotations, requirement);
  },
});
