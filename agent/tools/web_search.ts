/**
 * Removes eve's built-in, provider-managed `web_search` tool. QuoteWise works only from the
 * supplier's own words and never needs web search.
 *
 * Why: with the direct Google provider, eve attaches Google Search to every model step. Gemma
 * rejects it ("Combination of function and provider-defined tools is unsupported"; "Google
 * Search requires Gemini 2.0 or newer"), so each step made one rejected call before eve retried
 * it without search. Only this tool is removed; the other default tools and the three
 * QuoteWise tools stay. See docs/concepts/built-in-tools.md ("Disable it").
 */
import { disableTool } from "eve/tools";

export default disableTool();
