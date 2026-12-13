/**
 * Certainty: a value cannot be `confirmed` when the supplier hedged it.
 * - approximate wording in the sentence ("approx", "lagbhag", "at actuals") → estimated/approximate.
 * - vague wording in the sentence ("depends", "dekh lenge"; "all incl." for GST and freight only)
 *   → estimated/interpretation.
 * - a conditional clause around the cited words ("agar", "only for", "within city")
 *   → estimated/interpretation, with the condition in the note. An already-estimated fact whose
 *   note does not mention the condition gets it added, so a conditional offer never reads as
 *   unconditional.
 */
import { INCLUSIVE_WORDING, LEXICON } from "../lexicon";
import { findCue, normalize, tokenize } from "../text";
import { downgrade, type FactRule, isOfferPath, isPricePath } from "../types";

const VAGUE_EXCEPT_INCLUSIVE = LEXICON.vague.filter((cue) => !INCLUSIVE_WORDING.some((w) => w.join(" ") === cue.join(" ")));
const WHAT_A_PRICE_COVERS = new Set(["gst", "freight"]);

export const certainty: FactRule = {
  id: "certainty",
  // A basis or a lump-sum quantity is a reading of the unit, not a figure that can be hedged.
  appliesTo: (path) => !isPricePath(path, "basis") && !isPricePath(path, "forQuantity"),
  check({ path, fact, source, where }) {
    // An offer's condition is recorded on the offer itself, so it does not hedge its figure.
    const conditionApplies = !isOfferPath(path);
    if (fact.status === "estimated") {
      const conditional = conditionApplies ? where?.clauses.find((c) => c.conditional) : undefined;
      const cue = conditional && findCue(conditional.tokens, LEXICON.conditional);
      if (!conditional || !cue || normalize(fact.note).includes(cue)) return {};
      return {
        fact: { ...fact, note: `${fact.note}; conditional: "${conditional.text}"` },
        issues: [{ code: "CONDITIONAL_TERMS", path, message: `Applies only under a condition: "${conditional.text}"` }],
      };
    }
    if (fact.status !== "confirmed") return {};
    const sentence = where?.segment.tokens ?? tokenize(source);

    const approx = findCue(sentence, LEXICON.approximate);
    if (approx) {
      return {
        fact: downgrade(fact, "approximate", `Supplier wrote "${approx}"`),
        issues: [{ code: "HEDGED_WORDING", path, message: `Marked confirmed, but the supplier wrote "${approx}"` }],
      };
    }
    const vague =
      findCue(sentence, VAGUE_EXCEPT_INCLUSIVE) ??
      (WHAT_A_PRICE_COVERS.has(path) ? findCue(sentence, INCLUSIVE_WORDING) : undefined);
    if (vague) {
      return {
        fact: downgrade(fact, "interpretation", `Supplier wrote "${vague}"`),
        issues: [{ code: "HEDGED_WORDING", path, message: `Marked confirmed, but the supplier wrote "${vague}"` }],
      };
    }
    const conditional = conditionApplies ? where?.clauses.find((c) => c.conditional) : undefined;
    if (conditional) {
      return {
        fact: downgrade(fact, "interpretation", `Conditional: "${conditional.text}"`),
        issues: [{ code: "CONDITIONAL_TERMS", path, message: `Applies only under a condition: "${conditional.text}"` }],
      };
    }
    return {};
  },
};
