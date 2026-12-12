/**
 * Certainty: a value cannot be `confirmed` when the supplier hedged it.
 * - approximate wording in the sentence ("approx", "lagbhag", "at actuals") → estimated/approximate.
 * - vague wording in the sentence ("depends", "dekh lenge"; "all incl." for GST and freight only)
 *   → estimated/interpretation.
 * - a conditional clause around the cited words ("agar", "only for", "within city limits")
 *   → estimated/interpretation, with the condition in the note.
 */
import { INCLUSIVE_WORDING, LEXICON } from "../lexicon";
import { findCue, tokenize } from "../text";
import { downgrade, type FactRule } from "../types";

const VAGUE_EXCEPT_INCLUSIVE = LEXICON.vague.filter((cue) => !INCLUSIVE_WORDING.some((w) => w.join(" ") === cue.join(" ")));
const WHAT_A_PRICE_COVERS = new Set(["gst", "freight"]);

export const certainty: FactRule = {
  id: "certainty",
  appliesTo: () => true,
  check({ path, fact, source, where }) {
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
    const conditional = where?.clauses.find((c) => c.conditional);
    if (conditional) {
      return {
        fact: downgrade(fact, "interpretation", `Conditional: "${conditional.text}"`),
        issues: [{ code: "CONDITIONAL_TERMS", path, message: `Applies only under a condition: "${conditional.text}"` }],
      };
    }
    return {};
  },
};
