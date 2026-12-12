/**
 * Two-way readings: GST included or extra, freight included or extra, dispatch or delivery.
 *
 * For each, the supplier's words around the cited source are matched against both cue sets:
 * - only the other reading's cues → the model misread it; corrected to what the text says.
 * - both readings' cues → the quote contradicts itself; the value becomes unknown.
 * - neither → the reading is the model's interpretation; a confirmed value is downgraded.
 */
import type { CueSet } from "../lexicon";
import { LEXICON } from "../lexicon";
import { clauseTokens, findCue, hasCue } from "../text";
import { downgrade, type FactRule, type KnownFact, unknownBecause } from "../types";

interface ReadingSpec<A extends string, B extends string> {
  id: string;
  path: string;
  label: string;
  a: { name: A; cues: CueSet; describe: string };
  b: { name: B; cues: CueSet; describe: string };
  /** Which reading the fact's value takes. */
  current(value: unknown): A | B;
  /** The value rewritten to the other reading, using only what the text says. */
  rewrite(value: unknown, to: A | B, tokens: string[]): unknown;
}

function readingRule<A extends string, B extends string>(spec: ReadingSpec<A, B>): FactRule {
  return {
    id: spec.id,
    appliesTo: (path) => path === spec.path,
    check({ path, fact, source, where }) {
      let tokens = clauseTokens(source, where);
      let saysA = hasCue(tokens, spec.a.cues);
      let saysB = hasCue(tokens, spec.b.cues);
      if (!saysA && !saysB && where) {
        tokens = where.segment.tokens; // widen to the sentence
        saysA = hasCue(tokens, spec.a.cues);
        saysB = hasCue(tokens, spec.b.cues);
      }
      const current = spec.current(fact.value);

      if (saysA && saysB) {
        return {
          fact: unknownBecause(`The wording says both ${spec.a.describe} and ${spec.b.describe}`),
          issues: [
            {
              code: "CONFLICTING_STATEMENTS",
              path,
              message: `"${fact.source}" and its sentence say both ${spec.a.describe} and ${spec.b.describe}`,
              discarded: fact,
            },
          ],
        };
      }
      const textSays = saysA ? spec.a : saysB ? spec.b : undefined;
      if (textSays && textSays.name !== current) {
        const corrected: KnownFact = { ...fact, value: spec.rewrite(fact.value, textSays.name, tokens) };
        return {
          fact: corrected,
          issues: [
            {
              code: "CONTRADICTS_TEXT",
              path,
              message: `Read as ${current === spec.a.name ? spec.a.describe : spec.b.describe}, but the supplier wrote "${findCue(tokens, textSays.cues)}" (${textSays.describe}); corrected`,
              discarded: fact.value,
            },
          ],
        };
      }
      if (!textSays && fact.status === "confirmed") {
        return {
          fact: downgrade(fact, "interpretation", `No wording states ${spec.label} outright`),
          issues: [
            {
              code: "UNSUPPORTED_READING",
              path,
              message: `Nothing in "${fact.source}" states ${spec.label}; downgraded to estimated`,
            },
          ],
        };
      }
      return {};
    },
  };
}

type Obj = Record<string, unknown>;
const asObj = (v: unknown) => (v ?? {}) as Obj;

/** "GST 18%" in the clause → 18. */
function percentIn(tokens: string[]): number | undefined {
  const i = tokens.indexOf("%");
  return i > 0 && /^\d/.test(tokens[i - 1]!) ? Number(tokens[i - 1]) : undefined;
}

export const gstReading = readingRule({
  id: "gst-reading",
  path: "gst",
  label: "whether GST is included",
  a: { name: "inclusive", cues: LEXICON.gstIncluded, describe: "GST included" },
  b: { name: "exclusive", cues: LEXICON.gstExtra, describe: "GST extra" },
  current: (v) => (asObj(v).mode === "inclusive" ? "inclusive" : "exclusive"),
  rewrite: (_v, to, tokens) => {
    const rate = percentIn(tokens);
    return to === "inclusive" ? { mode: "inclusive" } : rate === undefined ? { mode: "exclusive" } : { mode: "exclusive", ratePercent: rate };
  },
});

export const freightReading = readingRule({
  id: "freight-reading",
  path: "freight",
  label: "whether delivery is included",
  a: { name: "included", cues: LEXICON.freightIncluded, describe: "delivery included" },
  b: { name: "extra", cues: LEXICON.freightExtra, describe: "freight extra" },
  current: (v) => (asObj(v).mode === "included" ? "included" : "extra"),
  // An amount is never invented: "freight extra" alone leaves the amount unstated.
  rewrite: (_v, to) => ({ mode: to }),
});

export const deliveryReading = readingRule({
  id: "delivery-reading",
  path: "delivery",
  label: "dispatch or delivery",
  a: { name: "dispatch", cues: LEXICON.dispatch, describe: "dispatch (leaves the supplier)" },
  b: { name: "delivery", cues: LEXICON.delivery, describe: "delivery (reaches the buyer)" },
  current: (v) => (asObj(v).kind === "dispatch" ? "dispatch" : "delivery"),
  rewrite: (v, to) => ({ ...asObj(v), kind: to }),
});
