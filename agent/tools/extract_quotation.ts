import { defineTool } from "eve/tools";
import { z } from "zod";
import { channelSchema, requirementSchema } from "../lib/quote/schema";

export default defineTool({
  description: [
    "Extract ONE supplier message (a new quotation or a revision of one) and SAVE it.",
    "Pass the message exactly as received, one supplier per call. Never call it to compare saved quotes (use compare_suppliers).",
    "IDENTITY: a name alone never identifies a supplier. For a supplier already seen in this conversation pass its supplierId",
    "(or the quotationId the message revises). Pass a GSTIN, or a phone / email / business address only when verified",
    "(from the channel or the buyer). If the result says needsClarification, nothing was saved: ask the buyer which supplier",
    "it is (show the candidates) and call again with supplierId, or newSupplier: true if the buyer says it is a different business.",
    "PROCUREMENT: pass the procurementId from earlier results for the same buying need (or the requirement; the same",
    "requirement reuses its procurement). A new buying need gets its own procurement and never overwrites older quotations.",
    "RESULT: supplierId, procurementId, quotationId, messageId and action: 'created' (new quotation), 'updated' (the supplier's",
    "revision was applied to its existing quotation in place; `update` lists what changed or was withdrawn), 'replaced'",
    "(the message replaced the earlier quotation as a whole), 'unchanged', or 'not_applied' (the message could not be read;",
    "the existing quotation is unchanged, `messageFailure` says why). The quotation shown is the current effective one.",
    "On status 'failed' (a failed first attempt) it is still saved; tell the user what failed, never guess.",
    "If the same message was already handled, nothing is re-extracted: duplicate: true with originalQuotationId; that is final.",
  ].join(" "),
  inputSchema: z.object({
    text: z.string().min(1).describe("The supplier's message, unchanged"),
    supplierName: z.string().min(1).optional().describe("Supplier name as the buyer or the message gives it"),
    supplierId: z.number().int().positive().optional().describe("The saved supplier this message is from, from an earlier result"),
    quotationId: z.number().int().positive().optional().describe("The saved quotation this message revises, from an earlier result"),
    newSupplier: z.boolean().optional().describe("Only when the buyer confirmed it is a different business from a same-named saved supplier"),
    supplierGstin: z.string().optional().describe("The supplier's GSTIN"),
    supplierPhone: z.string().optional().describe("Verified phone number of the sender (e.g. the WhatsApp number)"),
    supplierEmail: z.string().optional().describe("Verified email address of the sender"),
    supplierAddress: z.string().optional().describe("Verified business address"),
    channel: channelSchema.optional().describe("Where the message came from, if known"),
    procurementId: z.number().int().positive().optional().describe("The buying need this belongs to, from an earlier result"),
    requirement: requirementSchema.optional().describe("The buyer's requirement, if already stated"),
  }),
  async execute(input, ctx) {
    const { extractOnce, duplicateNote } = await import("../lib/extract-once");
    const { savedExtractionView } = await import("../lib/saved-analysis");
    const { extractionRequestLog } = await import("../lib/extraction-log");
    const { QUOTEWISE_MODEL_ID } = await import("../lib/model");
    const { withQuotationStore } = await import("../lib/store");
    const { text, supplierName, channel, requirement } = input;
    const eve = { sessionId: ctx.session?.id, turnId: ctx.session?.turn?.id, callId: ctx.callId };
    // Request-level log of this extraction's model calls (.quotewise/logs/, local only).
    const log = extractionRequestLog({ model: QUOTEWISE_MODEL_ID, sourceText: text, supplierName, eve });
    let outcome;
    try {
      // Identity, procurement, duplicates, extraction and the update all live in code: lib/extract-once.ts.
      outcome = await extractOnce(
        {
          sourceText: text,
          channel,
          procurementId: input.procurementId,
          requirement,
          supplier: {
            name: supplierName,
            supplierId: input.supplierId,
            quotationId: input.quotationId,
            newSupplier: input.newSupplier,
            gstin: input.supplierGstin,
            phone: input.supplierPhone,
            email: input.supplierEmail,
            address: input.supplierAddress,
          },
        },
        { abortSignal: ctx.abortSignal, onModelEvent: log.record, eve },
      );
    } catch (error) {
      log.notSaved(error);
      throw error;
    }
    if (outcome.kind === "needs_clarification") {
      log.unresolved(outcome.reason);
      return { saved: false as const, needsClarification: true as const, reason: outcome.reason, message: outcome.message, candidates: outcome.candidates };
    }

    const { quotation, message, supplier, procurementId, action, changes, duplicate } = outcome;
    // Costs are always recalculated: for this call's requirement, else the procurement's.
    const need = requirement ?? (procurementId === null ? undefined : await withQuotationStore((s) => s.getProcurement(procurementId)?.requirement));
    const where = { action, messageId: message.id, supplierId: supplier.id, procurementId };
    const messageOutcome = { id: quotation.id, status: message.outcome, ...(message.failure && { failure: message.failure }) };
    const view = {
      ...savedExtractionView(quotation, need),
      supplierId: supplier.id,
      provisionalSupplier: supplier.provisional,
      procurementId,
      messageId: message.id,
      action,
      ...(changes && (action === "updated" || action === "replaced") && { update: changes }),
      ...(action === "not_applied" && message.failure && { messageFailure: message.failure }),
    };
    if (!duplicate) {
      log.saved(messageOutcome, where);
      return { ...view, duplicate: false as const };
    }
    log.duplicate(messageOutcome, duplicate, where);
    return { ...view, duplicate: true as const, originalQuotationId: quotation.id, originalMessageId: message.id, duplicateReason: duplicate, note: duplicateNote(duplicate, outcome) };
  },
});
