/**
 * Plain-text versions of the six supplier replies in the hackathon brief.
 *
 * - Kaveri, Om and Sharma: the brief quotes the message, so the text is the brief's words.
 *   Om's handwritten note and Sharma's voice note are given here already as text (no OCR or
 *   transcription in this phase).
 * - Nilgiri, Arya and Pinnacle: the brief describes the message rather than quoting it.
 *   These texts restate only the facts the brief gives, with no extra terms. Nilgiri's
 *   P.S. line is quoted in the brief and kept exactly.
 *
 * Pinnacle's unanswered "can you deliver in 5 days?" is Meena's own message, not part of the
 * quote, so it is not here.
 */
export interface ChallengeQuoteText {
  supplierName: string;
  channel: "whatsapp" | "email" | "pdf" | "photo" | "voice_note" | "formal_quotation";
  text: string;
}

export const challengeQuoteTexts: ChallengeQuoteText[] = [
  {
    supplierName: "Kaveri Packwell",
    channel: "whatsapp",
    text: "Namaste ji, 3 ply box 10x8x4 ka rate ₹14/pc + GST 18%. Delivery 4-5 din. Minimum order 1000 pcs.",
  },
  {
    supplierName: "Nilgiri Boxes",
    channel: "email",
    text: [
      "Dear Madam,",
      "",
      "Thank you for your enquiry for corrugated boxes.",
      "",
      "We are pleased to quote ₹13.50 per piece, including GST.",
      "",
      "We can dispatch in 3 days.",
      "",
      "Warm regards,",
      "Nilgiri Boxes",
      "",
      "P.S. Freight extra at actuals, approx ₹900 to your location.",
    ].join("\n"),
  },
  {
    supplierName: "Arya Corrugators",
    channel: "pdf",
    text: [
      "ARYA CORRUGATORS - QUOTATION",
      "Rate: ₹42 per kg",
      "Box weight: about 0.32 kg",
      "GST: 18% extra",
      "Freight: Free delivery within city limits",
      "Payment: 50% advance, balance on delivery",
    ].join("\n"),
  },
  {
    supplierName: "Om Cartons",
    channel: "photo",
    text: "500 box — ₹6,500 all incl.\nDelivery — depends on stock",
  },
  {
    supplierName: "Sharma Traders",
    channel: "voice_note",
    text: "Bhaiya rate 12 rupaye hai, lekin agar 5-ply chahiye toh 19. Cash payment pe 2% aur kam kar denge.",
  },
  {
    supplierName: "Pinnacle Pack Solutions",
    channel: "formal_quotation",
    text: [
      "PINNACLE PACK SOLUTIONS - QUOTATION",
      "Rate: ₹15 per piece + GST",
      "Includes: one-colour logo printing",
      "Delivery: 7 days",
      "Validity: This quote is valid for 3 days",
      "Payment terms: 30-day credit for registered businesses",
    ].join("\n"),
  },
];
