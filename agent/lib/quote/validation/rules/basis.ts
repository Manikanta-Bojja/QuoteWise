/**
 * Price basis: per piece, per kg or a lump sum must be in the supplier's words around the cited
 * price. It is never assumed (a bare "rate 9" says nothing about the unit).
 * - per piece: a per-unit cue ("/pc", "per box", "each", "nag").
 * - per kg: "kg", "kilo".
 * - lump sum: a "total" cue, or the quantity the total covers written beside it.
 * Looked for in the cited clause first, then in its sentence.
 * - only the model's basis is there → kept.
 * - only another basis is there → corrected to it (the figure is unchanged).
 * - none, or more than one ("per pc or per kg") → unknown: not costed until the supplier says.
 */
import { LEXICON } from "../lexicon";
import { clauseTokens, hasCue, numbersIn } from "../text";
import { type AnyFact, type FactRule, getPath, isPricePath, unknownBecause } from "../types";

type Basis = "per_piece" | "per_kg" | "lump_sum";
const DESCRIBE: Record<Basis, string> = { per_piece: "per piece", per_kg: "per kg", lump_sum: "a lump sum" };

function basesIn(tokens: string[], quantity: number | undefined): Basis[] {
  const found: Basis[] = [];
  if (hasCue(tokens, LEXICON.perPiece)) found.push("per_piece");
  if (hasCue(tokens, LEXICON.perKg)) found.push("per_kg");
  const quantityWritten = quantity !== undefined && numbersIn(tokens.join(" ")).includes(quantity);
  if (hasCue(tokens, LEXICON.lumpSum) || (quantityWritten && found.length === 0)) found.push("lump_sum");
  return found;
}

export const basis: FactRule = {
  id: "basis",
  appliesTo: (path) => isPricePath(path, "basis"),
  check({ path, fact, source, where, quotation }) {
    const parent = path.slice(0, -".basis".length);
    const qty = getPath(quotation, `${parent}.forQuantity`) as AnyFact | undefined;
    const quantity = qty && qty.status !== "unknown" ? (qty.value as number) : undefined;
    const current = fact.value as Basis;

    let found = basesIn(clauseTokens(source, where), quantity);
    if (found.length === 0 && where) found = basesIn(where.segment.tokens, quantity);

    if (found.length === 1 && found[0] === current) return {};
    if (found.length === 1) {
      const to = found[0]!;
      return {
        fact: { ...fact, value: to },
        issues: [
          {
            code: "CONTRADICTS_TEXT",
            path,
            message: `Read as ${DESCRIBE[current]}, but "${fact.source}" says ${DESCRIBE[to]}; corrected`,
            discarded: current,
          },
        ],
      };
    }
    const why =
      found.length === 0
        ? `"${fact.source}" does not say per piece, per kg or for how many`
        : `"${fact.source}" could be ${found.map((b) => DESCRIBE[b]).join(" or ")}`;
    return {
      fact: unknownBecause(`Not stated whether the price is per piece, per kg or for the whole order (${why})`),
      issues: [{ code: "BASIS_NOT_STATED", path, message: `Read as ${DESCRIBE[current]}, but ${why}; basis unknown`, discarded: fact }],
    };
  },
};
