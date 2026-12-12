import { defineTool } from "eve/tools";
import { z } from "zod";
import { calculateLandedCost } from "../lib/quote/landed-cost";
import { quotationSchema, requirementSchema } from "../lib/quote/schema";

export default defineTool({
  description: [
    "Work out the landed cost of one supplier quotation for the quantity the buyer needs:",
    "goods, GST and freight, split into confirmed, estimated and unknown amounts, with MOQ,",
    "spec, delivery, payment and validity flags and the questions still to ask the supplier.",
    "Fill each field only from the supplier's own words. If the quote does not say, set",
    'status "unknown". If it is approximate or needs reading ("approx", "about", "all incl."),',
    'set status "estimated" with a note. Never guess a missing value. Use this tool for all',
    "price maths instead of calculating yourself.",
  ].join(" "),
  inputSchema: z.object({
    quotation: quotationSchema,
    requirement: requirementSchema,
  }),
  execute({ quotation, requirement }) {
    return calculateLandedCost(quotation, requirement);
  },
});
