import { defineTool } from "eve/tools";
import { z } from "zod";
import { channelSchema, requirementSchema } from "../lib/quote/schema";

export default defineTool({
  description: [
    "Extract ONE new supplier quotation from its plain text and SAVE it to the quotation database.",
    "Pass the supplier's message exactly as received, one supplier per call. Call it once per new",
    "quote; never to compare quotes that are already saved (use compare_suppliers for that).",
    "Returns quotationId, supplier, status and saved. On status 'extracted': the structured",
    "quotation (each fact confirmed, estimated or unknown, with the supplier's words), `unknown`",
    "(what the quote does not say), offers, `corrections` the checks made, and questions to ask.",
    "On status 'failed': the failed attempt is still saved; tell the user what failed, never guess.",
    "Pass the requirement when known to also get the landed cost and every clarification question.",
  ].join(" "),
  inputSchema: z.object({
    text: z.string().min(1).describe("The supplier's message, unchanged"),
    supplierName: z.string().min(1).optional().describe("Supplier name if known from context"),
    channel: channelSchema.optional().describe("Where the quote came from, if known"),
    requirement: requirementSchema.optional().describe("The buyer's requirement, if already stated"),
  }),
  async execute({ text, supplierName, channel, requirement }, ctx) {
    const { withQuotationStore } = await import("../lib/store");
    const { extractAndSave, savedExtractionView } = await import("../lib/saved-analysis");
    const { extractionRequestLog } = await import("../lib/extraction-log");
    const { QUOTEWISE_MODEL_ID } = await import("../lib/model");
    // Request-level log of this extraction's model calls (.quotewise/logs/, local only).
    const log = extractionRequestLog({
      model: QUOTEWISE_MODEL_ID,
      sourceText: text,
      supplierName,
      eve: { sessionId: ctx.session?.id, turnId: ctx.session?.turn?.id, callId: ctx.callId },
    });
    return withQuotationStore(async (store) => {
      try {
        const record = await extractAndSave(store, { sourceText: text, supplierName, channel }, { abortSignal: ctx.abortSignal, onModelEvent: log.record });
        log.saved(record);
        return savedExtractionView(record, requirement);
      } catch (error) {
        log.notSaved(error);
        throw error;
      }
    });
  },
});
