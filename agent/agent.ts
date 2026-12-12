import { defineAgent } from "eve";
import { QUOTEWISE_CONTEXT_WINDOW_TOKENS, quotewiseModel } from "./lib/model";

// Google Gemini API, called directly (see lib/model.ts). `reasoning` is left at the provider
// default: Gemma models do not take Gemini's thinking settings.
export default defineAgent({
  model: quotewiseModel,
  modelContextWindowTokens: QUOTEWISE_CONTEXT_WINDOW_TOKENS,
});
