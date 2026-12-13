/**
 * Offers and price conditions are the supplier's words, or they are not kept.
 * - An alternative offer whose wording is not in the quote is dropped.
 * - A condition (on an offer or on the main price) that is not in the quote is removed.
 */
import { normalize } from "../text";
import type { QuoteRule, ValidationIssue } from "../types";

export const offers: QuoteRule = {
  id: "offers",
  check(quotation, ctx) {
    const issues: Omit<ValidationIssue, "rule">[] = [];
    const inText = (s: string) => ctx.norm.includes(normalize(s));

    const condition = quotation.pricing.condition;
    if (condition && !inText(condition)) {
      delete quotation.pricing.condition;
      issues.push({ code: "CONDITION_NOT_IN_TEXT", path: "pricing.condition", message: `Removed: "${condition}" is not in the quote`, discarded: condition });
    }
    quotation.otherOffers = quotation.otherOffers.filter((o, i) => {
      if (!inText(o.wording)) {
        issues.push({ code: "OFFER_NOT_IN_TEXT", path: `otherOffers.${i}`, message: `Dropped: "${o.wording}" is not in the quote`, discarded: o });
        return false;
      }
      if (o.condition && !inText(o.condition)) {
        issues.push({ code: "CONDITION_NOT_IN_TEXT", path: `otherOffers.${i}.condition`, message: `Removed: "${o.condition}" is not in the quote`, discarded: o.condition });
        delete o.condition;
      }
      return true;
    });
    return { issues };
  },
};
