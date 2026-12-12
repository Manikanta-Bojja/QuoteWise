/**
 * Text handling shared by the validation rules: normalising, splitting into sentences and
 * clauses, tokenising, and matching lexicon cues. No rule logic lives here.
 */
import { type Cue, type CueSet, LEXICON } from "./lexicon";

/** Lower-case, unify quotes/dashes/spaces, drop thousands separators ("6,500" → "6500"). */
export function normalize(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[‘’`]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, "-")
    .replace(/(\d),(?=\d)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/** Words, numbers and the symbols that carry meaning in quotes (+, ~, ₹, %, /). */
export function tokenize(normalized: string): string[] {
  return normalized.match(/\d+(?:\.\d+)?|\.\d+|[a-z]+|[+~₹%/]/g) ?? [];
}

const WORD_NUMBERS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  fifteen: 15, twenty: 20, thirty: 30, hundred: 100, thousand: 1000,
  ek: 1, teen: 3, paanch: 5, das: 10, bees: 20, tees: 30, sau: 100, hazaar: 1000,
};

/** Numbers written in a phrase: "₹6,500" → 6500, "4-5 din" → 4, 5, "three days" → 3. */
export function numbersIn(text: string): number[] {
  return tokenize(normalize(text)).flatMap((t) => {
    if (/^[\d.]/.test(t)) return [Number.parseFloat(t)];
    return t in WORD_NUMBERS ? [WORD_NUMBERS[t]!] : [];
  });
}

/** A comma/semicolon/"but"/"lekin" separated part of a sentence, in normalized text. */
export interface Clause {
  text: string;
  start: number;
  end: number;
  tokens: string[];
  /** Contains a conditional cue ("agar", "if", "only for", "within city"). */
  conditional: boolean;
}

/** A sentence or line of the original text. */
export interface Segment {
  raw: string;
  norm: string;
  tokens: string[];
  clauses: Clause[];
}

export interface TextContext {
  raw: string;
  norm: string;
  segments: Segment[];
}

const CLAUSE_BREAK = /[,;]|\s(?:but|lekin|magar|however)\s/g;

function clausesOf(norm: string): Clause[] {
  const clauses: Clause[] = [];
  let start = 0;
  const push = (end: number) => {
    const text = norm.slice(start, end).trim();
    if (text) {
      const tokens = tokenize(text);
      clauses.push({ text, start, end, tokens, conditional: hasCue(tokens, LEXICON.conditional) });
    }
  };
  for (const m of norm.matchAll(CLAUSE_BREAK)) {
    push(m.index!);
    start = m.index! + m[0].length;
  }
  push(norm.length);
  return clauses;
}

export function buildContext(raw: string): TextContext {
  const segments = raw
    .split(/\r?\n/)
    .flatMap((line) => line.split(/(?<=[.!?])\s+(?=[A-Z₹0-9])/))
    .map((s) => s.trim())
    .filter(Boolean)
    .map((seg) => {
      const norm = normalize(seg);
      return { raw: seg, norm, tokens: tokenize(norm), clauses: clausesOf(norm) };
    });
  return { raw, norm: normalize(raw), segments };
}

/** Where cited words sit in the text: their sentence and the clauses they overlap. */
export interface Location {
  segment: Segment;
  clauses: Clause[];
}

export function locate(sourceNorm: string, ctx: TextContext): Location | undefined {
  for (const segment of ctx.segments) {
    const at = segment.norm.indexOf(sourceNorm);
    if (at < 0) continue;
    const end = at + sourceNorm.length;
    const clauses = segment.clauses.filter((c) => c.start < end && c.end > at);
    return { segment, clauses };
  }
  return undefined;
}

/** Tokens of the located clauses, or of the cited words alone when they span sentences. */
export function clauseTokens(sourceNorm: string, where: Location | undefined): string[] {
  return where ? where.clauses.flatMap((c) => c.tokens) : tokenize(sourceNorm);
}

/** Cue words must sit within this many tokens of each other ("GST: 18% extra" spans 3). */
const CUE_WINDOW = 3;

function tokenMatches(token: string, word: string): boolean {
  return word.endsWith("*") ? token.startsWith(word.slice(0, -1)) : token === word;
}

/**
 * The cue's words appear in order, each within a few tokens of the previous one.
 * Order matters: "GST included and freight extra" must not read as "freight included".
 */
export function matchesCue(tokens: string[], cue: Cue): boolean {
  const from = (i: number, k: number): boolean => {
    if (k === cue.length) return true;
    for (let j = i; j < Math.min(tokens.length, i + CUE_WINDOW); j++) {
      if (tokenMatches(tokens[j]!, cue[k]!) && from(j + 1, k + 1)) return true;
    }
    return false;
  };
  return cue.length > 0 && tokens.some((t, i) => tokenMatches(t, cue[0]!) && from(i + 1, 1));
}

export function hasCue(tokens: string[], set: CueSet): boolean {
  return set.some((cue) => matchesCue(tokens, cue));
}

/** The first cue of the set found, as the words that matched, for notes and questions. */
export function findCue(tokens: string[], set: CueSet): string | undefined {
  const cue = set.find((c) => matchesCue(tokens, c));
  return cue?.map((w) => w.replace(/\*$/, "")).join(" ");
}
