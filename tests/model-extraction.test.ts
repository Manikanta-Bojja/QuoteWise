/**
 * The flat model-facing schema, its mapping into the domain schema, and rate-limit retries.
 * All SCRIPTED (mock model, no network). They test our code, not real-model accuracy.
 */
import { APICallError } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { extractQuotation } from "../agent/lib/quote/extract";
import { mapModelOutput } from "../agent/lib/quote/map-model-output";
import { type ModelQuote, modelQuoteSchema } from "../agent/lib/quote/model-schema";
import { withRetry } from "../agent/lib/quote/retry";
import { challengeQuoteTexts } from "./fixtures/challenge-quote-texts";
import { challengeQuotes } from "./fixtures/challenge-quotes";
import { faithfulFields, scriptedModel, toModelQuote } from "./fixtures/scripted-replies";

/** A flat reply where nothing is stated, to edit per test. */
function blank(patch: Partial<ModelQuote> = {}): ModelQuote {
  const m: Record<string, unknown> = { supplier: "", inclusions: [], other_offers: [], unclear: [], conflicts: [], payment: "", size: "", price_condition: "" };
  for (const f of ["price", "weight", "ply", "size", "qty", "moq", "gst", "freight", "delivery", "payment", "validity"]) {
    m[`${f}_status`] = "missing";
    m[`${f}_src`] = "";
    m[`${f}_note`] = "";
  }
  Object.assign(m, { price_basis: "missing", gst: "missing", freight: "missing", delivery: "missing" });
  for (const k of ["price", "price_qty", "weight", "ply", "qty", "moq", "gst_rate", "freight_amount", "days_min", "days_max", "advance_pct", "credit_days", "cash_discount_pct", "validity"]) m[k] = null;
  return modelQuoteSchema.parse({ ...m, ...patch });
}

const extract = (text: string, reply: ModelQuote | string) =>
  extractQuotation(text, { model: scriptedModel(typeof reply === "string" ? reply : JSON.stringify(reply)), supplierName: "Test Supplier" });

async function ok(p: ReturnType<typeof extract>) {
  const r = await p;
  if (!r.ok) throw new Error(`${r.stage}: ${r.message} ${JSON.stringify(r.validationIssues ?? [])}`);
  return r;
}

describe("flat model-facing schema", () => {
  const json = z.toJSONSchema(modelQuoteSchema) as { properties: Record<string, Record<string, unknown>> };
  const props = Object.entries(json.properties);

  it("is one level deep: only the two note lists, the offer list and the withdrawn list hold (flat) objects", () => {
    const nested = props.filter(([, p]) => p.type === "object" || (p.type === "array" && (p.items as { type?: string }).type === "object"));
    expect(nested.map(([k]) => k).sort()).toEqual(["conflicts", "other_offers", "unclear", "withdrawn"]);
    const offer = (json.properties.other_offers!.items as { properties: Record<string, { type?: unknown }> }).properties;
    for (const [k, v] of Object.entries(offer)) expect(JSON.stringify(v.type), k).not.toContain("object");
  });

  it("has no numeric limits, formats, defaults or object unions", () => {
    const text = JSON.stringify(json);
    for (const banned of ["minimum", "maximum", "exclusiveMinimum", "format", "default", "anyOf", "oneOf", "discriminator"]) {
      expect(text, banned).not.toContain(`"${banned}"`);
    }
    // The only "union" is a nullable number, for explicit missing values.
    const typeLists = props.filter(([, p]) => Array.isArray(p.type)).map(([, p]) => JSON.stringify(p.type));
    expect(typeLists.length).toBeGreaterThan(0);
    for (const t of typeLists) expect(t).toBe('["number","null"]');
  });

  it("every fact has value, status, source and note", () => {
    for (const f of ["price", "weight", "ply", "size", "qty", "moq", "gst", "freight", "delivery", "payment", "validity"]) {
      for (const k of ["_status", "_src", "_note"]) expect(json.properties, f + k).toHaveProperty(f + k);
    }
  });

  it("is far smaller than the domain schema it replaces", async () => {
    const { quotationFieldsSchema } = await import("../agent/lib/quote/schema");
    const flat = JSON.stringify(json).length;
    const domain = JSON.stringify(z.toJSONSchema(quotationFieldsSchema, { io: "input" })).length;
    expect(flat).toBeLessThan(domain);
  });
});

describe("mapping into the domain schema", () => {
  for (const q of challengeQuotes) {
    const name = q.supplier.name;
    it(`${name}: flat → domain gives back the fixture exactly`, () => {
      const want = faithfulFields(name);
      const { fields, issues } = mapModelOutput(toModelQuote(want), { supplierName: name, channel: want.supplier.channel });
      expect(issues).toEqual([]);
      expect(fields).toEqual(want);
    });
  }

  it("keeps the raw text and runs validation after mapping", async () => {
    const t = challengeQuoteTexts[0]!;
    const r = await ok(extractQuotation(t.text, { model: scriptedModel(JSON.stringify(toModelQuote(faithfulFields(t.supplierName)))), supplierName: t.supplierName }));
    expect(r.quotation.rawText).toBe(t.text);
    expect(r.issues).toEqual([]);
  });
});

describe("missing values are never filled", () => {
  it("nothing stated → every fact unknown, no zeros", async () => {
    const r = await ok(extract("Hello ji, rate baad mein bhejte hain.", blank()));
    const q = r.quotation;
    for (const f of [q.gst, q.freight, q.moq, q.delivery, q.paymentTerms, q.validityDays, q.quotedQuantity, q.spec.ply, q.spec.dimensions]) {
      expect(f).toEqual({ status: "unknown" });
    }
    expect(q.pricing).toEqual({ amountInr: { status: "unknown" }, basis: { status: "unknown" }, weightPerBoxKg: { status: "unknown" }, forQuantity: { status: "unknown" } });
    expect(r.issues).toEqual([]);
  });

  it("a value marked missing is dropped, not used", async () => {
    const r = await ok(extract("Rate ₹14/pc. Minimum order 1000 pcs.", blank({ moq: 1000, moq_status: "missing" })));
    expect(r.quotation.moq.status).toBe("unknown");
    expect(r.issues.map((i) => i.code)).toContain("MODEL_VALUE_WITHOUT_STATUS");
  });

  it("'stated' with no value → unknown, reported", async () => {
    const r = await ok(extract("Delivery jaldi.", blank({ delivery: "delivery", delivery_status: "stated", delivery_src: "Delivery jaldi" })));
    expect(r.quotation.delivery.status).toBe("unknown");
    expect(r.issues.map((i) => `${i.code}@${i.path}`)).toContain("MODEL_VALUE_MISSING@delivery");
  });

  it("0 used for a missing count is rejected, never confirmed", async () => {
    const r = await ok(extract("Rate ₹14/pc.", blank({ moq: 0, moq_status: "stated", moq_src: "Rate ₹14/pc" })));
    expect(r.quotation.moq.status).toBe("unknown");
    expect(r.issues.map((i) => i.code)).toContain("MODEL_VALUE_OUT_OF_RANGE");
  });

  it("a lump sum without its quantity → figure kept, quantity and basis unknown (not costable)", async () => {
    const r = await ok(extract("₹6,500 all incl.", blank({ price_basis: "lump_sum", price: 6500, price_status: "stated", price_src: "₹6,500" })));
    expect(r.quotation.pricing).toMatchObject({ amountInr: { status: "confirmed", value: 6500 }, forQuantity: { status: "unknown" }, basis: { status: "unknown" } });
    expect(r.issues.map((i) => `${i.code}@${i.path}`)).toEqual(["MODEL_VALUE_MISSING@pricing.forQuantity", "BASIS_NOT_STATED@pricing.basis"]);
  });

  it("half a box size → unknown", async () => {
    const r = await ok(extract("Box 10x8 size.", blank({ size: "10x8", size_status: "stated", size_src: "10x8" })));
    expect(r.quotation.spec.dimensions.status).toBe("unknown");
    expect(r.issues.map((i) => i.code)).toContain("MODEL_VALUE_OUT_OF_RANGE");
  });

  it("a size with spaces and a unit is read", async () => {
    const r = await ok(extract("Box 10 x 8 x 4 inch.", blank({ size: "10 x 8 x 4 inch", size_status: "stated", size_src: "10 x 8 x 4 inch" })));
    expect(r.quotation.spec.dimensions).toMatchObject({ status: "confirmed", value: { lengthIn: 10, widthIn: 8, heightIn: 4 } });
  });
});

describe("invented numbers and readings (flat replies, then validation)", () => {
  it("a price not in the cited words → unknown", async () => {
    const r = await ok(extract("Rate ₹14/pc + GST 18%.", blank({ price_basis: "per_piece", price: 13, price_status: "stated", price_src: "₹14/pc" })));
    expect(r.quotation.pricing).toMatchObject({ amountInr: { status: "unknown" } });
    expect(r.issues.map((i) => i.code)).toContain("NUMBER_NOT_IN_SOURCE");
  });

  it("an invented GST rate is dropped, 'GST extra' kept", async () => {
    const r = await ok(extract("₹15 per piece + GST.", blank({ gst: "extra", gst_rate: 18, gst_status: "stated", gst_src: "+ GST" })));
    expect(r.quotation.gst).toEqual({ status: "confirmed", value: { mode: "exclusive" }, source: "+ GST" });
  });

  it("GST read as included when the text says extra → corrected", async () => {
    const r = await ok(extract("Rate ₹14/pc + GST 18%.", blank({ gst: "included", gst_status: "stated", gst_src: "+ GST 18%" })));
    expect(r.quotation.gst).toMatchObject({ value: { mode: "exclusive", ratePercent: 18 } });
  });

  it("GST read as extra when the text says included → corrected", async () => {
    const r = await ok(extract("₹13.50 per box including GST.", blank({ gst: "extra", gst_status: "stated", gst_src: "including GST" })));
    expect(r.quotation.gst).toMatchObject({ value: { mode: "inclusive" } });
  });

  it("Hinglish conditional price taken as the main price → unknown", async () => {
    const text = "Rate 14 rupaye per piece. Agar 1000 lo toh 12 rupaye per piece.";
    const r = await ok(extract(text, blank({ price_basis: "per_piece", price: 12, price_status: "stated", price_src: "Agar 1000 lo toh 12 rupaye per piece" })));
    expect(r.quotation.pricing).toMatchObject({ amountInr: { status: "unknown" } });
    expect(r.issues.map((i) => i.code)).toContain("FROM_CONDITIONAL_OFFER");
  });

  it("Hinglish conditional kept as an other offer, main price confirmed", async () => {
    const text = "Rate 14 rupaye per piece. Agar 1000 lo toh 12 rupaye per piece.";
    const r = await ok(
      extract(
        text,
        blank({
          price_basis: "per_piece", price: 14, price_status: "stated", price_src: "Rate 14 rupaye per piece",
          other_offers: [{ words: "Agar 1000 lo toh 12 rupaye per piece", condition: "Agar 1000 lo", price: 12, price_basis: "per_piece", price_qty: null }],
        }),
      ),
    );
    expect(r.quotation.pricing).toMatchObject({ amountInr: { status: "confirmed", value: 14 }, basis: { status: "confirmed", value: "per_piece" } });
    expect(r.quotation.otherOffers).toEqual([
      {
        wording: "Agar 1000 lo toh 12 rupaye per piece",
        condition: "Agar 1000 lo",
        price: {
          amountInr: { status: "confirmed", value: 12, source: "Agar 1000 lo toh 12 rupaye per piece" },
          basis: { status: "confirmed", value: "per_piece", source: "Agar 1000 lo toh 12 rupaye per piece" },
          weightPerBoxKg: { status: "unknown" },
          forQuantity: { status: "unknown" },
        },
      },
    ]);
  });

  it("a contradiction the model resolved by choosing → unknown + conflict", async () => {
    const r = await ok(extract("Rate ₹14/pc including GST.\nGST 18% extra.", blank({ gst: "included", gst_status: "stated", gst_src: "including GST" })));
    expect(r.quotation.gst.status).toBe("unknown");
    expect(r.quotation.conflicts.map((c) => c.field)).toEqual(["gst"]);
  });

  it("a contradiction the model reported is kept", async () => {
    const text = "Rate ₹14 per piece.\nFinal rate ₹15 per piece.";
    const r = await ok(
      extract(text, blank({ conflicts: [{ field: "price", statements: ["Rate ₹14 per piece", "Final rate ₹15 per piece"], question: "Which rate applies?" }] })),
    );
    expect(r.quotation.conflicts).toContainEqual(expect.objectContaining({ field: "price", question: "Which rate applies?" }));
  });

  it("a one-sided conflict is dropped at mapping", () => {
    const { fields, issues } = mapModelOutput(blank({ conflicts: [{ field: "gst", statements: ["GST extra"], question: "?" }] }));
    expect(fields.conflicts).toEqual([]);
    expect(issues.map((i) => i.code)).toEqual(["MODEL_VALUE_MISSING"]);
  });
});

describe("invalid output", () => {
  it("not JSON → unparseable_output", async () => {
    const r = await extract("Rate ₹14/pc", "Here is the quote: rate 14");
    expect(r).toMatchObject({ ok: false, stage: "unparseable_output", modelOutput: "Here is the quote: rate 14" });
  });

  it("JSON in the old nested domain shape → schema_validation", async () => {
    const r = await extract("Rate ₹14/pc", JSON.stringify(faithfulFields("Kaveri Packwell")));
    expect(r).toMatchObject({ ok: false, stage: "schema_validation" });
  });

  it("a wrong enum value → that fact not stated, reported (seen live: price_basis \"interpreted\")", async () => {
    const reply = { ...blank({ price: 12, price_status: "interpreted", price_src: "rate 12 rupaye hai" }), price_basis: "interpreted" };
    const r = await ok(extract("rate 12 rupaye hai", JSON.stringify(reply) as never));
    // The figure is kept as the model read it; the invalid basis becomes unknown, never per piece.
    expect(r.quotation.pricing).toMatchObject({ amountInr: { status: "estimated", value: 12 }, basis: { status: "unknown" } });
    expect(r.issues.map((i) => `${i.code}@${i.path}`)).toEqual(["MODEL_FORMAT_FIXED@price_basis"]);
  });

  it("an absent status key → that fact not stated, even with a value", async () => {
    const { size_status: _s, ...rest } = blank({ size: "10x8x4", size_src: "10x8x4" });
    const r = await ok(extract("Box 10x8x4.", JSON.stringify(rest) as never));
    expect(r.quotation.spec.dimensions.status).toBe("unknown");
    expect(r.issues.find((i) => i.path === "size_status")?.message).toContain("absent; treated as not stated");
  });

  it("only one per-part size status (size_l_status) → size not stated", async () => {
    const { size_status: _s, ...rest } = blank({ size: "10x8x4", size_src: "10x8x4" });
    const r = await ok(extract("Box 10x8x4.", JSON.stringify({ ...rest, size_l_status: "stated" }) as never));
    expect(r.quotation.spec.dimensions.status).toBe("unknown");
    expect(r.issues.find((i) => i.path === "size_status")?.message).toContain("per-part values disagree");
  });

  it("an unclear item with an invalid kind keeps its wording as vague (seen live: kind \"missing\")", async () => {
    const reply = { ...blank(), unclear: [{ field: "gst_rate", kind: "missing", words: "+ GST", question: "What is the GST rate?" }] };
    const r = await ok(extract("Rate ₹15 per piece + GST.", JSON.stringify(reply) as never));
    expect(r.quotation.ambiguities).toContainEqual({ field: "gst_rate", kind: "vague", wording: "+ GST", question: "What is the GST rate?" });
    expect(r.issues.map((i) => `${i.code}@${i.path}`)).toEqual(["MODEL_FORMAT_FIXED@unclear"]);
  });

  it("an unclear item without wording is still dropped", async () => {
    const reply = { ...blank(), unclear: [{ field: "gst", kind: "vague", question: "?" }] };
    const r = await ok(extract("Rate ₹14/pc.", JSON.stringify(reply) as never));
    expect(r.quotation.ambiguities).toEqual([]);
    expect(r.issues.find((i) => i.path === "unclear")?.message).toContain("dropped 1 malformed item");
  });

  it("a reply that mostly ignores the format is rejected", async () => {
    const r = await extract("Rate ₹14/pc", JSON.stringify({ rate: 14, gst: "extra" }));
    expect(r).toMatchObject({ ok: false, stage: "schema_validation" });
    if (!r.ok) expect(r.validationIssues![0]!.message).toMatch(/keys absent or invalid/);
  });
});

describe("JSON format slips (seen from Gemma 4 live)", () => {
  it("'ply': '3' and 'inclusions': '' are fixed and reported", async () => {
    const reply = { ...blank({ ply_status: "stated", ply_src: "3 ply" }), ply: "3", inclusions: "" };
    const r = await ok(extract("Bhai 3 ply box ka rate baad mein.", JSON.stringify(reply) as never));
    expect(r.quotation.spec.ply).toEqual({ status: "confirmed", value: 3, source: "3 ply" });
    expect(r.issues.filter((i) => i.code === "MODEL_FORMAT_FIXED").map((i) => i.path)).toEqual(["ply", "inclusions"]);
  });

  it("a fixed number still has to be in the supplier's words", async () => {
    const reply = { ...blank({ moq_status: "stated", moq_src: "Rate ₹14/pc" }), moq: "500" };
    const r = await ok(extract("Rate ₹14/pc.", JSON.stringify(reply) as never));
    expect(r.quotation.moq.status).toBe("unknown");
    expect(r.issues.map((i) => i.code)).toEqual(["MODEL_FORMAT_FIXED", "NUMBER_NOT_IN_SOURCE"]);
  });

  it("'3 ply' in the ply field is read as 3, reported, and still checked against the source", async () => {
    const reply = { ...blank({ ply_status: "stated", ply_src: "3 ply" }), ply: "3 ply" };
    const r = await ok(extract("3 ply box.", JSON.stringify(reply) as never));
    expect(r.quotation.spec.ply).toEqual({ status: "confirmed", value: 3, source: "3 ply" });
    expect(r.issues.map((i) => `${i.code}@${i.path}`)).toEqual(["MODEL_FORMAT_FIXED@ply"]);
  });

  it("text that is not one number with a fitting unit → not stated, never guessed", async () => {
    for (const ply of ["3 or 5 ply", "missing", "3 kg", "approx 3"]) {
      const reply = { ...blank({ ply_status: "stated", ply_src: "3 ply" }), ply };
      const r = await ok(extract("3 ply box.", JSON.stringify(reply) as never));
      expect(r.quotation.spec.ply.status, ply).toBe("unknown");
      expect(r.issues[0]!.message, ply).toContain("not one number with a fitting unit");
    }
  });

  it("a reply wrapped in a one-element array is unwrapped and reported", async () => {
    const r = await ok(extract("Rate ₹14/pc.", JSON.stringify([blank()]) as never));
    expect(r.issues.map((i) => i.code)).toEqual(["MODEL_FORMAT_FIXED"]);
  });

  it("an array of two replies is rejected", async () => {
    const r = await extract("Rate ₹14/pc.", JSON.stringify([blank(), blank()]));
    expect(r).toMatchObject({ ok: false, stage: "schema_validation" });
  });

  it("extra keys the model invents are dropped and reported", async () => {
    const r = await ok(extract("Rate ₹14/pc.", JSON.stringify({ ...blank(), price_basis_status: "stated", size_l_note: "" }) as never));
    expect(r.issues.map((i) => i.path)).toEqual(["(extra keys)"]);
  });
});

describe("output modes", () => {
  it("json (default) sends no schema; schema mode sends the flat schema", async () => {
    const reply = JSON.stringify(blank());
    const json = scriptedModel(reply);
    await extractQuotation("Rate ₹14/pc", { model: json, supplierName: "T" });
    const schema = scriptedModel(reply);
    await extractQuotation("Rate ₹14/pc", { model: schema, supplierName: "T", outputMode: "schema" });
    const format = (m: typeof json) => m.doGenerateCalls[0]!.responseFormat as { type: string; schema?: unknown };
    expect(format(json)).toMatchObject({ type: "json" });
    expect(format(json).schema).toBeUndefined();
    expect(format(schema).schema).toBeDefined();
    expect(schema.doGenerateCalls[0]!.providerOptions).toMatchObject({ google: { structuredOutputs: true } });
  });
});

describe("Google errors and retries", () => {
  const apiError = (statusCode: number, body: unknown, headers: Record<string, string> = {}) =>
    new APICallError({
      message: "Google error",
      url: "https://generativelanguage.googleapis.com/",
      requestBodyValues: {},
      statusCode,
      responseHeaders: headers,
      responseBody: JSON.stringify(body),
      isRetryable: statusCode === 429 || statusCode >= 500,
    });
  const perMinute = (delay: string) =>
    apiError(429, {
      error: {
        code: 429,
        message: `You exceeded your current quota. Please retry in ${delay}.`,
        status: "RESOURCE_EXHAUSTED",
        details: [
          { "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaId: "GenerateContentInputTokensPerModelPerMinute-FreeTier" }] },
          { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: delay },
        ],
      },
    });
  const perDay = apiError(429, {
    error: {
      code: 429,
      message: "You exceeded your current quota.",
      status: "RESOURCE_EXHAUSTED",
      details: [{ "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier" }] }],
    },
  });
  const tooManyStates = apiError(400, {
    error: { code: 400, message: "The specified schema produces a constraint that has too many states for serving.", status: "INVALID_ARGUMENT" },
  });

  /** A model that fails with the given errors in turn, then answers. */
  function flaky(errors: Error[], reply = JSON.stringify(blank())) {
    let calls = 0;
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        const e = errors[calls++];
        if (e) throw e;
        return (scriptedModel(reply) as unknown as { doGenerate: (o: unknown) => Promise<never> }).doGenerate({});
      },
    });
    return { model, calls: () => calls };
  }
  const waits: number[] = [];
  const retry = { sleep: async (ms: number) => void waits.push(ms) };

  it("per-minute quota: waits Google's retry delay, then succeeds", async () => {
    waits.length = 0;
    const m = flaky([perMinute("37s")]);
    const r = await extractQuotation("Rate ₹14/pc", { model: m.model, supplierName: "T", retry });
    expect(r.ok).toBe(true);
    expect(m.calls()).toBe(2);
    expect(waits).toEqual([37_000]);
  });

  it("Retry-After header wins over the body", async () => {
    waits.length = 0;
    const e = apiError(429, { error: { message: "slow down" } }, { "retry-after": "5" });
    const m = flaky([e]);
    await extractQuotation("Rate ₹14/pc", { model: m.model, supplierName: "T", retry });
    expect(waits).toEqual([5_000]);
  });

  it("transient 503: bounded exponential backoff", async () => {
    waits.length = 0;
    const unavailable = apiError(503, { error: { message: "overloaded" } });
    const m = flaky([unavailable, unavailable, unavailable, unavailable]);
    const r = await extractQuotation("Rate ₹14/pc", { model: m.model, supplierName: "T", retry: { ...retry, maxAttempts: 4 } });
    expect(waits).toEqual([2_000, 4_000, 8_000]);
    expect(m.calls()).toBe(4);
    expect(r).toMatchObject({ ok: false, stage: "model_call" });
    if (!r.ok) expect(r.message).toContain("gave up after 4 attempts");
  });

  it("daily quota: no retry, reported as exhausted", async () => {
    waits.length = 0;
    const m = flaky([perDay]);
    const r = await extractQuotation("Rate ₹14/pc", { model: m.model, supplierName: "T", retry });
    expect(m.calls()).toBe(1);
    expect(waits).toEqual([]);
    expect(r).toMatchObject({ ok: false, stage: "quota_exhausted" });
    if (!r.ok) expect(r.message).toContain("GenerateRequestsPerDayPerProjectPerModel-FreeTier");
  });

  it("a wait longer than the limit is reported, not waited out", async () => {
    waits.length = 0;
    const m = flaky([perMinute("300s")]);
    const r = await extractQuotation("Rate ₹14/pc", { model: m.model, supplierName: "T", retry });
    expect(waits).toEqual([]);
    expect(r).toMatchObject({ ok: false, stage: "rate_limited" });
  });

  it("schema rejected (400): never retried", async () => {
    waits.length = 0;
    const m = flaky([tooManyStates]);
    const r = await extractQuotation("Rate ₹14/pc", { model: m.model, supplierName: "T", retry });
    expect(m.calls()).toBe(1);
    expect(r).toMatchObject({ ok: false, stage: "model_call" });
    if (!r.ok) expect(r.message).toContain("too many states");
  });

  it("a timeout before any response is retried as transient", async () => {
    waits.length = 0;
    const timeout = new APICallError({ message: "Cannot connect to API: Headers Timeout Error", url: "u", requestBodyValues: {}, isRetryable: true });
    const m = flaky([timeout]);
    const r = await extractQuotation("Rate ₹14/pc", { model: m.model, supplierName: "T", retry });
    expect(r.ok).toBe(true);
    expect(waits).toEqual([2_000]);
  });

  it("errors that are not HTTP errors pass through untouched", async () => {
    await expect(withRetry(async () => { throw new Error("boom"); }, retry)).rejects.toThrow("boom");
  });
});
