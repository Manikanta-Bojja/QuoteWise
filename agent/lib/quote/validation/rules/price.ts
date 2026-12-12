/**
 * Price: a price from a conditional clause is not the main price, and a per-piece or per-kg
 * reading needs the unit in the supplier's words ("rate 12 rupaye" does not say per box).
 */
import { LEXICON } from "../lexicon";
import { clauseTokens, hasCue } from "../text";
import { downgrade, type FactRule, PRICE_PATHS, unknownBecause } from "../types";

export const price: FactRule = {
  id: "price",
  appliesTo: (path) => PRICE_PATHS.includes(path),
  check({ path, fact, source, where }) {
    const conditional = where?.clauses.find((c) => c.conditional);
    if (conditional && path !== "pricing.weightPerBoxKg") {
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
    }

    const tokens = clauseTokens(source, where);
    const unitStated =
      path === "pricing.unitPriceInr"
        ? hasCue(tokens, LEXICON.perPiece)
        : path === "pricing.pricePerKgInr" || path === "pricing.weightPerBoxKg"
          ? hasCue(tokens, LEXICON.perKg)
          : true;
    if (!unitStated && fact.status === "confirmed") {
      const unit = path === "pricing.unitPriceInr" ? "per box" : "per kg";
      return {
        fact: downgrade(fact, "interpretation", `Unit not stated; "${fact.source}" read as ${unit}`),
        issues: [
          { code: "UNSUPPORTED_READING", path, message: `"${fact.source}" does not say ${unit}; downgraded to estimated` },
        ],
      };
    }
    return {};
  },
};
