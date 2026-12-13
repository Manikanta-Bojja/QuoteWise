/**
 * Provenance: a value must cite the supplier's words, the words must be in the quote, and every
 * number in the value must be written in those words. Optional numbers that fail (a GST rate on
 * "+ GST", a freight amount on "freight extra") are dropped instead of discarding the whole fact.
 * A lump-sum quantity is usually written beside the total ("200 boxes — ₹2,400"), so it may be
 * found in the sentence of the cited words; the source then becomes that sentence.
 */
import { normalize, numbersIn } from "../text";
import { type FactRule, isPricePath, unknownBecause } from "../types";

const DROPPABLE: Record<string, string[]> = {
  gst: ["ratePercent"],
  freight: ["amountInr"],
  paymentTerms: ["advancePercent", "creditDays", "cashDiscountPercent"],
};

function numbersInValue(value: unknown): number[] {
  if (typeof value === "number") return [value];
  if (Array.isArray(value)) return value.flatMap(numbersInValue);
  if (value && typeof value === "object") return Object.values(value).flatMap(numbersInValue);
  return [];
}

const written = (n: number, available: number[]) => available.some((a) => Math.abs(a - n) < 1e-9);

export const provenance: FactRule = {
  id: "provenance",
  appliesTo: () => true,
  check({ path, fact, ctx, where }) {
    if (!fact.source?.trim()) {
      return {
        fact: unknownBecause("No supplier wording was cited for this value"),
        issues: [{ code: "MISSING_SOURCE", path, message: "No supplier wording cited", discarded: fact }],
      };
    }
    if (!ctx.norm.includes(normalize(fact.source))) {
      return {
        fact: unknownBecause(`Cited wording is not in the quote: "${fact.source}"`),
        issues: [
          { code: "SOURCE_NOT_IN_TEXT", path, message: `Cited "${fact.source}", which is not in the quote`, discarded: fact },
        ],
      };
    }

    const available = numbersIn(fact.source);
    const issues = [];
    let value = fact.value;
    const droppable = DROPPABLE[path] ?? [];
    if (droppable.length > 0 && value && typeof value === "object") {
      const copy = { ...(value as Record<string, unknown>) };
      for (const key of droppable) {
        const n = copy[key];
        if (typeof n === "number" && !written(n, available)) {
          delete copy[key];
          issues.push({
            code: "NUMBER_NOT_IN_SOURCE" as const,
            path,
            message: `${key} ${n} is not in "${fact.source}"; left unstated`,
            discarded: n,
          });
        }
      }
      value = copy;
    }

    const missing = numbersInValue(value).filter((n) => !written(n, available));
    if (missing.length > 0 && isPricePath(path, "forQuantity") && where) {
      const sentence = where.segment.raw;
      if (numbersInValue(value).every((n) => written(n, numbersIn(sentence)))) return { fact: { ...fact, value, source: sentence }, issues };
    }
    if (missing.length > 0) {
      return {
        fact: unknownBecause(`Numbers not in the supplier's words: ${missing.join(", ")}`),
        issues: [
          {
            code: "NUMBER_NOT_IN_SOURCE",
            path,
            message: `${missing.join(", ")} not found in "${fact.source}"`,
            discarded: fact,
          },
        ],
      };
    }
    return issues.length > 0 ? { fact: { ...fact, value }, issues } : {};
  },
};
