/**
 * Phrases that carry meaning in Indian supplier quotes, in English and Hinglish.
 *
 * A cue is a list of words that must appear in that order, each within 3 tokens of the previous
 * one. "gst extra" therefore matches "GST extra" and "GST: 18% extra" but not "extra GST" (listed
 * separately). A trailing `*` matches a word prefix ("deliver*" → delivery, delivered).
 * Add a phrase here, not a regex in a rule.
 */
export type Cue = string[];
export type CueSet = Cue[];

const cues = (...phrases: string[]): CueSet => phrases.map((p) => p.split(" "));

export const LEXICON = {
  /** GST is part of the price. */
  gstIncluded: cues(
    "including gst", "incl gst", "inclusive gst", "inclusive of gst", "gst included", "gst inclusive", "gst incl",
    "with gst", "gst sahit", "gst ke saath", "gst ke sath", "gst mila", "gst shamil",
  ),
  /** GST is charged on top. */
  gstExtra: cues(
    "+ gst", "plus gst", "gst extra", "extra gst", "gst additional", "additional gst", "excluding gst", "exclusive gst", "excl gst",
    "gst alag", "gst lagega", "gst lagegi", "gst separate", "gst as applicable",
  ),
  /** Delivery is free or in the price. */
  freightIncluded: cues(
    "free delivery", "delivery free", "freight included", "freight free", "including freight",
    "incl freight", "delivery included", "transport included", "transport free", "free shipping",
    "bhada shamil", "delivery muft", "free home delivery",
  ),
  /** Delivery is charged on top. */
  freightExtra: cues(
    "freight extra", "extra freight", "transport extra", "extra transport", "delivery extra", "shipping extra",
    "+ freight", "plus freight", "freight actuals", "freight alag", "transport alag", "bhada alag",
    "kiraya alag", "transport kharcha alag", "bhada lagega", "kiraya lagega", "freight lagega",
  ),
  /** When goods leave the supplier. */
  dispatch: cues("dispatch*", "despatch*", "ship", "shipped", "ships", "bhej*", "ready"),
  /** When goods reach the buyer. */
  delivery: cues("deliver*", "pahunch*", "reach*", "mil jayega", "milega"),
  /** A duration in days. */
  days: cues("day*", "din", "week*", "hafte", "hafta"),
  /** A price per box. */
  perPiece: cues("pc", "pcs", "piece*", "per box", "/ box", "nag", "per unit", "each", "har box"),
  /** A price per kilogram. */
  perKg: cues("kg", "kilo*"),
  /** A price for the whole lot rather than per unit. */
  lumpSum: cues("total", "lump sum", "lumpsum", "for the lot", "whole order", "kul", "sab ka", "poore order"),
  /** A rough figure. */
  approximate: cues(
    "approx*", "about", "around", "roughly", "nearly", "lagbhag", "takreeban", "kareeb", "karib",
    "~", "at actuals", "actuals", "tentative*", "estimated", "upar neeche", "aas paas",
  ),
  /** Wording open to more than one reading, or not a firm commitment. */
  vague: cues(
    "all incl*", "all inclusive", "sab milake", "sab mila ke", "sab included", "depend*",
    "subject to", "dekh lenge", "dekhte hai", "try karenge", "koshish", "asap", "jaldi",
    "as per stock", "stock pe", "stock par",
  ),
  /** Applies only if something holds. */
  conditional: cues(
    "if", "agar", "only for", "only if", "provided", "unless", "within city", "for registered",
    "chahiye toh", "chahiye to", "lene pe", "lene par", "lo toh", "lo to", "above", "on orders",
    "sirf liye", "keval liye", "registered dealer*", "registered business*", "registered customer*",
    "registered shop*", "registered firm*",
  ),
  /** Words that point a sentence at a field, for labelling ambiguities. */
  payment: cues("payment", "advance", "credit", "cash", "udhaar", "udhar", "balance"),
  spec: cues("ply", "size", "gsm", "bf"),
  validity: cues("valid*"),
  moq: cues("minimum", "moq", "kam se kam"),
} satisfies Record<string, CueSet>;

/** "All inclusive" says what a price covers; it does not make the price itself uncertain. */
export const INCLUSIVE_WORDING = cues("all incl*", "all inclusive", "sab milake", "sab mila ke", "sab included");
