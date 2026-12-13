/**
 * Price amount: a figure from a conditional clause is not the main price, unless the quote
 * records that condition on the price itself (`pricing.condition`). An offer's figure belongs to
 * its offer, whose condition is kept separately, so offers are not checked for conditions here.
 * Whether the figure is per piece, per kg or a lump sum is the `basis` rule's job.
 */
import { normalize } from "../text";
import { type FactRule, isOfferPath, isPricePath, unknownBecause } from "../types";

export const price: FactRule = {
  id: "price",
  appliesTo: (path) => isPricePath(path, "amountInr") && !isOfferPath(path),
  check({ path, fact, where, quotation }) {
    const conditional = where?.clauses.find((c) => c.conditional);
    if (!conditional) return {};
    const declared = quotation.pricing.condition;
    if (declared && (normalize(declared).includes(conditional.text) || conditional.text.includes(normalize(declared)))) return {};
    return {
      fact: unknownBecause(`Price applies only to a conditional offer: "${conditional.text}"`),
      issues: [
        {
          code: "FROM_CONDITIONAL_OFFER",
          path,
          message: `Price taken from a conditional offer ("${conditional.text}"), not the main quote`,
          discarded: fact,
        },
      ],
    };
  },
};
