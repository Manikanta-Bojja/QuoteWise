/**
 * The one model QuoteWise uses, for agent conversations and quotation extraction alike:
 * Gemma 4 26B A4B through Google's Gemini API (Google AI Studio), called directly with the
 * AI SDK Google provider. No AI Gateway, no fallback model.
 *
 * The key is read from GOOGLE_GENERATIVE_AI_API_KEY (set it in .env.local) at request time,
 * never here.
 */
import { google } from "@ai-sdk/google";

export const QUOTEWISE_MODEL_ID = "gemma-4-26b-a4b-it";

/** Gemma 4 26B A4B context window (256K tokens), for eve's compaction. */
export const QUOTEWISE_CONTEXT_WINDOW_TOKENS = 256_000;

export const quotewiseModel = google(QUOTEWISE_MODEL_ID);
