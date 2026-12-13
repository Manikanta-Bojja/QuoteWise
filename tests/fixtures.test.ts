/**
 * The hand-built fixtures must agree with the suppliers' own words: run through validation
 * against the plain-text quotes, they come out unchanged with no issues and no conflicts.
 */
import { describe, expect, it } from "vitest";
import type { QuotationFields } from "../agent/lib/quote/schema";
import { validateQuotation } from "../agent/lib/quote/validation";
import { factPaths, getPath } from "../agent/lib/quote/validation/types";
import { challengeQuoteTexts } from "./fixtures/challenge-quote-texts";
import { challengeQuotes } from "./fixtures/challenge-quotes";

describe("fixtures match the supplier wording", () => {
  for (const { supplierName, text } of challengeQuoteTexts) {
    it(supplierName, () => {
      const fixture = challengeQuotes.find((q) => q.supplier.name === supplierName)!;
      const { rawText: _r, ...fields } = fixture;
      const { quotation, issues } = validateQuotation(fields as QuotationFields, text);
      expect(issues).toEqual([]);
      expect(quotation.conflicts).toEqual([]);
      for (const path of factPaths(fixture)) expect(getPath(quotation, path), path).toEqual(getPath(fixture, path));
      expect(quotation.otherOffers).toEqual(fixture.otherOffers);
    });
  }

  it("no fixture claims a value the text does not support", () => {
    for (const q of challengeQuotes) {
      for (const path of factPaths(q)) {
        const fact = getPath(q, path) as { status: string; source?: string } | undefined;
        if (fact && fact.status !== "unknown") expect(fact.source, `${q.supplier.name} ${path}`).toBeTruthy();
      }
    }
  });
});
