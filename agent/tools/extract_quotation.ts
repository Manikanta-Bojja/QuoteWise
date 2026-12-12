import { defineTool } from "eve/tools";
import { z } from "zod";
import { extractQuotation } from "../lib/quote/extract";
import { channelSchema } from "../lib/quote/schema";

export default defineTool({
  description: [
    "Turn one supplier's quotation, pasted as plain text, into a structured quotation.",
    "Pass the supplier's message exactly as received, one supplier per call.",
    "Fields the text does not state come back unknown; approximate or interpreted wording comes back",
    "estimated; vague phrases are listed in ambiguities. `issues` lists anything the checks",
    "corrected. If ok is false, tell the user what failed instead of guessing the quote.",
    "Pass the result's quotation to calculate_landed_cost for any price maths.",
  ].join(" "),
  inputSchema: z.object({
    text: z.string().min(1).describe("The supplier's message, unchanged"),
    supplierName: z.string().min(1).optional().describe("Supplier name if known from context"),
    channel: channelSchema.optional().describe("Where the quote came from, if known"),
  }),
  async execute({ text, supplierName, channel }, ctx) {
    return extractQuotation(text, { supplierName, channel, abortSignal: ctx.abortSignal });
  },
});
