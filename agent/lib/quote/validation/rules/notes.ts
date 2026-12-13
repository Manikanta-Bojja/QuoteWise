/**
 * Ambiguities and conflicts as notes for the buyer.
 * - The model's ambiguities and conflicts are kept only if their wording is in the quote.
 * - Every sentence with approximate or vague wording, or a conditional clause, is added as an
 *   ambiguity with a question, even when the model listed nothing.
 */
import type { Ambiguity, Conflict } from "../../schema";
import { INCLUSIVE_WORDING, LEXICON } from "../lexicon";
import { findCue, hasCue, normalize, type Segment } from "../text";
import type { QuoteRule, ValidationIssue } from "../types";

type Issue = Omit<ValidationIssue, "rule">;

/** Which field a sentence is about. Checked in this order. */
const FIELD_CUES: [string, (s: Segment) => boolean][] = [
  ["gst/freight", (s) => hasCue(s.tokens, INCLUSIVE_WORDING)],
  ["gst", (s) => s.tokens.includes("gst")],
  ["freight", (s) => hasCue(s.tokens, LEXICON.freightIncluded) || hasCue(s.tokens, LEXICON.freightExtra) || s.tokens.some((t) => ["freight", "transport", "bhada", "kiraya"].includes(t))],
  ["payment", (s) => hasCue(s.tokens, LEXICON.payment)],
  ["spec", (s) => hasCue(s.tokens, LEXICON.spec)],
  ["validity", (s) => hasCue(s.tokens, LEXICON.validity)],
  ["moq", (s) => hasCue(s.tokens, LEXICON.moq)],
  ["delivery", (s) => hasCue(s.tokens, LEXICON.delivery) || hasCue(s.tokens, LEXICON.dispatch) || s.tokens.includes("stock")],
  ["price", (s) => hasCue(s.tokens, LEXICON.perPiece) || hasCue(s.tokens, LEXICON.perKg) || s.tokens.includes("rate") || s.tokens.includes("₹")],
];

export function fieldOf(segment: Segment): string {
  return FIELD_CUES.find(([, test]) => test(segment))?.[0] ?? "other";
}

function ambiguityFor(segment: Segment): Ambiguity | undefined {
  const field = fieldOf(segment);
  const approx = findCue(segment.tokens, LEXICON.approximate);
  if (approx) {
    return { field, kind: "approximate", wording: segment.raw, question: `You wrote "${segment.raw}". What is the exact figure?` };
  }
  if (hasCue(segment.tokens, INCLUSIVE_WORDING)) {
    return {
      field,
      kind: "vague",
      wording: segment.raw,
      question: `You wrote "${segment.raw}". Does that include GST and delivery to my location?`,
    };
  }
  if (findCue(segment.tokens, LEXICON.vague)) {
    return { field, kind: "vague", wording: segment.raw, question: `You wrote "${segment.raw}". Can you give me a firm answer?` };
  }
  if (segment.clauses.some((c) => c.conditional)) {
    return {
      field,
      kind: "conditional",
      wording: segment.raw,
      question: `You wrote "${segment.raw}". Does this condition apply to my order, and what is the rate if it doesn't?`,
    };
  }
  return undefined;
}

export const notes: QuoteRule = {
  id: "notes",
  check(quotation, ctx) {
    const issues: Issue[] = [];
    const inText = (s: string) => ctx.norm.includes(normalize(s));

    const ambiguities = quotation.ambiguities.filter((a, i) => {
      if (inText(a.wording)) return true;
      issues.push({ code: "AMBIGUITY_NOT_IN_TEXT", path: `ambiguities.${i}`, message: `Dropped: "${a.wording}" is not in the quote`, discarded: a });
      return false;
    });
    for (const segment of ctx.segments) {
      const found = ambiguityFor(segment);
      if (!found) continue;
      const covering = ambiguities.filter((a) => {
        const w = normalize(a.wording);
        return segment.norm.includes(w) || w.includes(segment.norm);
      });
      if (covering.length === 0) ambiguities.push(found);
      // A condition the model called "vague" ("within city") is kept as a condition; the
      // model's own question is kept.
      for (const a of covering) {
        if (found.kind === "conditional" && a.kind === "vague" && segment.clauses.some((c) => c.conditional && normalize(c.text).includes(normalize(a.wording)))) {
          a.kind = "conditional";
        }
      }
    }

    const conflicts: Conflict[] = quotation.conflicts.filter((c, i) => {
      if (c.statements.every(inText)) return true;
      issues.push({ code: "CONFLICT_NOT_IN_TEXT", path: `conflicts.${i}`, message: "Dropped: a quoted statement is not in the quote", discarded: c });
      return false;
    });

    quotation.ambiguities = ambiguities;
    quotation.conflicts = conflicts;
    return { issues };
  },
};
