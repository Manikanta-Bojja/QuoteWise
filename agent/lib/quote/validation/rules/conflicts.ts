/**
 * Conflicts across the whole quote: two unconditional statements that cannot both hold.
 * Neither is chosen. The field becomes unknown and both statements are kept for the buyer
 * to ask about. Conditional clauses ("agar 1000 lo toh 13") are alternatives, not conflicts.
 *
 * Checked: GST included vs extra, freight included vs extra, two different per-box prices,
 * two different delivery times.
 */
import type { Conflict } from "../../schema";
import { type CueSet, LEXICON } from "../lexicon";
import { type Clause, hasCue, normalize, type TextContext } from "../text";
import { getPath, type QuoteRule, setPath, unknownBecause, type ValidationIssue } from "../types";

type Issue = Omit<ValidationIssue, "rule">;

const CURRENCY_AFTER = new Set(["rupaye", "rupay", "rupees", "rupee", "rs", "inr"]);
const CURRENCY_BEFORE = new Set(["₹", "rs", "inr"]);

function unconditional(ctx: TextContext): Clause[] {
  return ctx.segments.flatMap((s) => s.clauses).filter((c) => !c.conditional);
}

/** Rupee amounts in a clause: "₹9", "rs 9", "9 rupaye". */
function rupeeAmounts(tokens: string[]): number[] {
  const out: number[] = [];
  tokens.forEach((t, i) => {
    if (!/^[\d.]/.test(t)) return;
    if (CURRENCY_BEFORE.has(tokens[i - 1] ?? "") || CURRENCY_AFTER.has(tokens[i + 1] ?? "")) out.push(Number(t));
  });
  return out;
}

function distinct<T>(items: T[], key: (t: T) => string): T[] {
  const seen = new Map<string, T>();
  for (const item of items) if (!seen.has(key(item))) seen.set(key(item), item);
  return [...seen.values()];
}

export const conflicts: QuoteRule = {
  id: "conflicts",
  check(quotation, ctx) {
    const clauses = unconditional(ctx);
    const issues: Issue[] = [];
    const found: Conflict[] = [];

    const record = (field: string, path: string | undefined, statements: string[], question: string) => {
      if (statements.length < 2) return; // one clause saying both is handled by the fact rules
      found.push({ field, statements, question });
      if (path) {
        const before = getPath(quotation, path);
        if (before && (before as { status: string }).status !== "unknown") {
          setPath(quotation, path, unknownBecause(`The quote contradicts itself: ${statements.map((s) => `"${s}"`).join(" vs ")}`));
          issues.push({
            code: "CONFLICTING_STATEMENTS",
            path,
            message: `Conflicting statements: ${statements.map((s) => `"${s}"`).join(" vs ")}`,
            discarded: before,
          });
        }
      }
    };

    const twoWay = (field: string, path: string, a: CueSet, b: CueSet, question: string) => {
      const saysA = clauses.filter((c) => hasCue(c.tokens, a));
      const saysB = clauses.filter((c) => hasCue(c.tokens, b));
      if (saysA.length > 0 && saysB.length > 0) {
        record(field, path, distinct([...saysA, ...saysB], (c) => c.text).map((c) => c.text), question);
      }
    };

    twoWay("gst", "gst", LEXICON.gstIncluded, LEXICON.gstExtra,
      "Your quote mentions GST both as included and as extra. Which is correct for this order?");
    twoWay("freight", "freight", LEXICON.freightIncluded, LEXICON.freightExtra,
      "Your quote mentions delivery both as included and as extra. Which is correct for my order?");

    // A declared alternative is not a second rate: its own condition must be in the quote, and the
    // clause must be part of the offer's words.
    const offerWords = quotation.otherOffers
      .filter((o) => o.condition && ctx.norm.includes(normalize(o.condition)) && ctx.norm.includes(normalize(o.wording)))
      .map((o) => normalize(o.wording));
    const isOffer = (text: string) => offerWords.some((w) => w.includes(text) || text.includes(w));

    // Per-box prices: clauses about a rate per piece, not freight and not per kg.
    const priceClauses = clauses.filter(
      (c) =>
        !isOffer(c.text) &&
        (hasCue(c.tokens, LEXICON.perPiece) || c.tokens.includes("rate")) &&
        !hasCue(c.tokens, LEXICON.perKg) &&
        !hasCue(c.tokens, LEXICON.freightExtra) &&
        !hasCue(c.tokens, LEXICON.freightIncluded),
    );
    const prices = distinct(
      priceClauses.flatMap((c) => rupeeAmounts(c.tokens).map((amount) => ({ amount, clause: c }))),
      (p) => String(p.amount),
    );
    if (prices.length > 1) {
      record(
        "price",
        "pricing.amountInr",
        prices.map((p) => p.clause.text),
        `Your quote gives more than one rate (${prices.map((p) => `₹${p.amount}`).join(", ")}). Which rate applies to my order?`,
      );
    }

    // Delivery times: unconditional clauses about delivery in days, not dispatch.
    const deliveryClauses = clauses.filter(
      (c) => hasCue(c.tokens, LEXICON.delivery) && hasCue(c.tokens, LEXICON.days) && !hasCue(c.tokens, LEXICON.dispatch),
    );
    const times = distinct(
      deliveryClauses.map((c) => ({ key: c.tokens.filter((t) => /^\d/.test(t)).join("-"), clause: c })).filter((t) => t.key),
      (t) => t.key,
    );
    if (times.length > 1) {
      record("delivery", "delivery", times.map((t) => t.clause.text),
        "Your quote gives more than one delivery time. Which one should I plan for?");
    }

    return { issues, conflicts: found };
  },
};

