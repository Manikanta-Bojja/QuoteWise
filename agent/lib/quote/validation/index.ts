/**
 * Validation of a model-extracted quotation against the supplier's original text. No LLM.
 *
 * Rules live in `rules/`, phrases in `lexicon.ts`. Order matters:
 * 1. conflicts (whole text): contradictory statements make a field unknown before anything else.
 * 2. fact rules, per fact (main price and each offer's price included):
 *    provenance → spec → price → basis → GST/freight/delivery readings → certainty.
 *    A rule that makes a fact unknown stops the rest for that fact.
 * 3. offers (whole text): offers and price conditions must be the supplier's words.
 * 4. notes (whole text): ground the model's ambiguities/conflicts and add the ones it missed.
 */
import type { QuotationFields } from "../schema";
import { certainty } from "./rules/certainty";
import { basis } from "./rules/basis";
import { conflicts } from "./rules/conflicts";
import { notes } from "./rules/notes";
import { offers } from "./rules/offers";
import { price } from "./rules/price";
import { provenance } from "./rules/provenance";
import { deliveryReading, freightReading, gstReading } from "./rules/readings";
import { spec } from "./rules/spec";
import { buildContext, locate, normalize } from "./text";
import { type AnyFact, type FactRule, factPaths, getPath, type QuoteRule, setPath, type ValidationIssue } from "./types";

export const FACT_RULES: FactRule[] = [provenance, spec, price, basis, gstReading, freightReading, deliveryReading, certainty];
export const BEFORE: QuoteRule[] = [conflicts];
export const AFTER: QuoteRule[] = [offers, notes];

export interface ValidationResult {
  quotation: QuotationFields;
  issues: ValidationIssue[];
}

export function validateQuotation(draft: QuotationFields, rawText: string): ValidationResult {
  const quotation = structuredClone(draft);
  const ctx = buildContext(rawText);
  const issues: ValidationIssue[] = [];

  const runQuoteRules = (rules: QuoteRule[]) => {
    for (const rule of rules) {
      const out = rule.check(quotation, ctx);
      issues.push(...(out.issues ?? []).map((i) => ({ ...i, rule: rule.id })));
      if (out.ambiguities) quotation.ambiguities.push(...out.ambiguities);
      if (out.conflicts) quotation.conflicts.push(...out.conflicts);
    }
  };

  runQuoteRules(BEFORE);

  for (const path of factPaths(quotation)) {
    let fact = getPath(quotation, path) as AnyFact | undefined;
    if (!fact || fact.status === "unknown") continue;
    const source = normalize(fact.source ?? "");
    const where = source ? locate(source, ctx) : undefined;
    for (const rule of FACT_RULES) {
      if (fact.status === "unknown") break;
      if (!rule.appliesTo(path)) continue;
      const out = rule.check({ path, fact, source, where, ctx, quotation });
      issues.push(...(out.issues ?? []).map((i) => ({ ...i, rule: rule.id })));
      if (out.fact) fact = out.fact;
    }
    setPath(quotation, path, fact);
  }

  runQuoteRules(AFTER);
  return { quotation, issues };
}

export { normalize } from "./text";
export type { ValidationIssue, ValidationIssueCode } from "./types";
