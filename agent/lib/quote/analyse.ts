/**
 * The whole pipeline for a set of supplier quotes:
 * text → extraction (model) → validation → landed cost → clarification questions → comparison.
 * Only extraction uses a model. Everything after it is deterministic.
 */
import type { LanguageModel } from "ai";
import { type ClarificationQuestion, clarificationQuestions } from "./clarify";
import { type Comparison, type ComparisonEntry, compareSuppliers } from "./compare";
import { type ExtractionResult, extractQuotation, type ModelEvent, type OutputMode } from "./extract";
import { calculateLandedCost, type LandedCostResult } from "./landed-cost";
import type { Quotation, Requirement } from "./schema";
import type { RetryPolicy } from "./retry";
import type { ValidationIssue } from "./validation";

export interface QuoteInput {
  text: string;
  supplierName?: string;
  channel?: Quotation["supplier"]["channel"];
  /** Questions the buyer already asked this supplier, from the conversation, not the quote. */
  openQuestions?: string[];
}

export type SupplierAnalysis =
  | {
      ok: true;
      supplier: string;
      quotation: Quotation;
      issues: ValidationIssue[];
      cost: LandedCostResult;
      questions: ClarificationQuestion[];
    }
  | { ok: false; supplier: string; failure: Extract<ExtractionResult, { ok: false }> };

export interface Analysis {
  suppliers: SupplierAnalysis[];
  comparison: Comparison;
}

export interface AnalyseOptions {
  /** Model per quote; tests and the scripted demo pass one per supplier. Default: the agent's model. */
  modelFor?: (input: QuoteInput, index: number) => LanguageModel | undefined;
  outputMode?: OutputMode;
  retry?: RetryPolicy;
  /** Start, response, error and timeout of every API attempt, as they happen (see `ExtractOptions`). */
  onModelEvent?: (input: QuoteInput, index: number, event: ModelEvent) => void;
  requestTimeoutMs?: number;
  abortSignal?: AbortSignal;
}

/** Cost and questions for one already-structured quotation. */
export function assess(quotation: Quotation, requirement: Requirement) {
  const cost = calculateLandedCost(quotation, requirement);
  return { cost, questions: clarificationQuestions(quotation, cost) };
}

export async function analyseQuotes(inputs: QuoteInput[], requirement: Requirement, options: AnalyseOptions = {}): Promise<Analysis> {
  const suppliers: SupplierAnalysis[] = [];
  // One quote at a time: keeps within per-minute token quotas; never parallel.
  for (const [i, input] of inputs.entries()) {
    const result = await extractQuotation(input.text, {
      model: options.modelFor?.(input, i),
      supplierName: input.supplierName,
      channel: input.channel,
      outputMode: options.outputMode,
      retry: options.retry,
      onModelEvent: options.onModelEvent && ((e) => options.onModelEvent!(input, i, e)),
      requestTimeoutMs: options.requestTimeoutMs,
      abortSignal: options.abortSignal,
    });
    const supplier = input.supplierName ?? (result.ok ? result.quotation.supplier.name : `Quote ${i + 1}`);
    if (!result.ok) {
      suppliers.push({ ok: false, supplier, failure: result });
      continue;
    }
    const quotation: Quotation = {
      ...result.quotation,
      openQuestions: [...result.quotation.openQuestions, ...(input.openQuestions ?? [])],
    };
    suppliers.push({ ok: true, supplier, quotation, issues: result.issues, ...assess(quotation, requirement) });
  }
  return { suppliers, comparison: compareAnalyses(suppliers, requirement) };
}

/** Compare quotations that are already structured (fixtures, or a quotation the caller built). */
export function analyseStructured(quotations: Quotation[], requirement: Requirement): Analysis {
  const suppliers: SupplierAnalysis[] = quotations.map((quotation) => ({
    ok: true,
    supplier: quotation.supplier.name,
    quotation,
    issues: [],
    ...assess(quotation, requirement),
  }));
  return { suppliers, comparison: compareAnalyses(suppliers, requirement) };
}

/** The comparison of analysed suppliers; failed ones become failed rows. */
export function compareAnalyses(suppliers: SupplierAnalysis[], requirement: Requirement): Comparison {
  const entries: ComparisonEntry[] = suppliers.map((s) =>
    s.ok
      ? { quotation: s.quotation, cost: s.cost, questions: s.questions }
      : { supplier: s.supplier, failure: `${s.failure.stage}: ${s.failure.message}` },
  );
  return compareSuppliers(entries, requirement);
}
