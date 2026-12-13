import { defineTool } from "eve/tools";
import { z } from "zod";
import { channelSchema, requirementSchema } from "../lib/quote/schema";

export default defineTool({
  description: [
    "Extract ONE supplier message (a new quotation or a revision of one) and SAVE it.",
    "Pass the message exactly as received, one supplier per call. Never call it to compare saved quotes (use compare_suppliers).",
    "IDENTITY: a name alone never identifies a supplier. For a supplier already seen in this conversation pass its supplierId",
    "(or the quotationId the message revises). A phone, email or address identifies a supplier only with contactsConfirmedByBuyer:",
    "true, which you may set ONLY when the buyer typed or confirmed those details themself; never for details read from the quote.",
    "A business address counts only together with the supplier name. Pass supplierGstin only when it is the supplier's; the",
    "buyer's own GSTIN goes in buyerGstin. If the result says needsClarification, nothing was applied (the message is kept in",
    "history): ask the buyer the question in `message` (show candidates) and call again with the SAME text plus the answer",
    "(supplierId, newSupplier, supplierGstin / buyerGstin, procurementId / newProcurement, or revisionMode). It is not read again.",
    "PROCUREMENT: pass the procurementId from earlier results for the same buying need. A requirement alone creates a",
    "procurement only if none has that requirement; otherwise the buyer is asked, because the same requirement can be a different order.",
    "COMPLETE REVISED QUOTE: if it does not say whether it replaces the earlier one, the buyer is asked (reason",
    "replacement_unclear, omittedTerms); answer with revisionMode 'replace' (drop omitted terms) or 'merge' (keep them).",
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
    supplierPhone: z.string().optional().describe("Phone number of the sender; unverified unless contactsConfirmedByBuyer"),
    supplierEmail: z.string().optional().describe("Email address of the sender; unverified unless contactsConfirmedByBuyer"),
    supplierAddress: z.string().optional().describe("Business address; unverified unless contactsConfirmedByBuyer; used only with the name"),
    contactsConfirmedByBuyer: z
      .boolean()
      .optional()
      .describe("True ONLY if the buyer typed or confirmed this phone / email / address themself. Never for details taken from the quote"),
    buyerGstin: z.string().optional().describe("The buyer's own GSTIN (never a supplier's), e.g. when the quote shows it"),
    newProcurement: z.boolean().optional().describe("Only when the buyer said this is a separate order, even though the requirement matches an existing procurement"),
    revisionMode: z.enum(["replace", "merge"]).optional().describe("The buyer's answer for a complete revised quote: replace the earlier quotation, or merge into it"),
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
          newProcurement: input.newProcurement,
          revisionMode: input.revisionMode,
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
            buyerGstin: input.buyerGstin,
            // The tool cannot know the channel's own sender details; only the buyer's confirmation verifies.
            ...(input.contactsConfirmedByBuyer && { verifiedBy: "buyer" as const }),
          },
        },
        { abortSignal: ctx.abortSignal, onModelEvent: log.record, eve },
      );
    } catch (error) {
      log.notSaved(error);
      throw error;
    }
    if (outcome.kind === "needs_clarification") {
      log.unresolved(outcome.reason, outcome.messageId);
      return {
        saved: false as const,
        needsClarification: true as const,
        reason: outcome.reason,
        message: outcome.message,
        candidates: outcome.candidates,
        messageId: outcome.messageId,
        ...(outcome.procurementCandidates && { procurementCandidates: outcome.procurementCandidates }),
        ...(outcome.quotation && { quotationId: outcome.quotation.id, supplierId: outcome.supplier?.id, procurementId: outcome.procurementId ?? null, omittedTerms: outcome.omittedTerms }),
      };
    }

    const { quotation, message, supplier, procurementId, action, changes, duplicate } = outcome;
    // Costs are always recalculated: for this call's requirement, else the procurement's.
    const need = requirement ?? (procurementId === null ? undefined : await withQuotationStore((s) => s.getProcurement(procurementId)?.requirement));
    const where = { action, messageId: message.id, supplierId: supplier.id, procurementId };
    const messageOutcome = { id: quotation.id, status: message.outcome === "failed" ? ("failed" as const) : ("extracted" as const), ...(message.failure && { failure: message.failure }) };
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
