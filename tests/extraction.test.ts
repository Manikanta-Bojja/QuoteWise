/**
 * Extraction mechanics with a SCRIPTED model (no network, no API key): raw text kept, validation
 * applied, failures reported. These say nothing about real-model accuracy; see tests/live/.
 */
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import { type ExtractionResult, extractQuotation } from "../agent/lib/quote/extract";
import { calculateLandedCost } from "../agent/lib/quote/landed-cost";
import { challengeQuoteTexts } from "./fixtures/challenge-quote-texts";
import { challengeQuotes, meenaRequirement } from "./fixtures/challenge-quotes";
import { faithfulReply, scriptedModel } from "./fixtures/scripted-replies";

const textFor = (name: string) => challengeQuoteTexts.find((t) => t.supplierName === name)!;
const fixtureFor = (name: string) => challengeQuotes.find((q) => q.supplier.name === name)!;

async function run(name: string, reply: string): Promise<ExtractionResult> {
  const t = textFor(name);
  return extractQuotation(t.text, { model: scriptedModel(reply), supplierName: t.supplierName, channel: t.channel });
}

function assertOk(r: ExtractionResult): asserts r is Extract<ExtractionResult, { ok: true }> {
  if (!r.ok) throw new Error(`extraction failed: ${JSON.stringify(r, null, 2)}`);
}

describe("scripted faithful replies, all six suppliers", () => {
  for (const { supplierName } of challengeQuoteTexts) {
    it(`${supplierName}: passes validation unchanged, keeps raw text, same landed cost as the fixture`, async () => {
      const r = await run(supplierName, faithfulReply(supplierName));
      assertOk(r);
      expect(r.issues).toEqual([]);
      expect(r.quotation.rawText).toBe(textFor(supplierName).text);
      expect(r.quotation.conflicts).toEqual([]);
      const got = calculateLandedCost(r.quotation, meenaRequirement);
      const want = calculateLandedCost({ ...fixtureFor(supplierName), openQuestions: [] }, meenaRequirement);
      expect(got.lines).toEqual(want.lines);
      expect(got.totals).toEqual(want.totals);
    });
  }

  it("adds the hedged and conditional wording the model did not list", async () => {
    const om = await run("Om Cartons", faithfulReply("Om Cartons"));
    assertOk(om);
    expect(om.quotation.ambiguities).toEqual([
      expect.objectContaining({ field: "gst/freight", kind: "vague", wording: "500 box — ₹6,500 all incl." }),
      expect.objectContaining({ field: "delivery", kind: "vague", wording: "Delivery — depends on stock" }),
    ]);

    const nilgiri = await run("Nilgiri Boxes", faithfulReply("Nilgiri Boxes"));
    assertOk(nilgiri);
    expect(nilgiri.quotation.ambiguities).toEqual([
      expect.objectContaining({ field: "freight", kind: "approximate" }),
    ]);

    const kaveri = await run("Kaveri Packwell", faithfulReply("Kaveri Packwell"));
    assertOk(kaveri);
    expect(kaveri.quotation.ambiguities).toEqual([]);
  });
});

describe("failures are visible", () => {
  it("empty text fails before calling the model", async () => {
    const model = scriptedModel("{}");
    const r = await extractQuotation("   ", { model });
    expect(r).toMatchObject({ ok: false, stage: "empty_input" });
    expect(model.doGenerateCalls).toHaveLength(0);
  });

  it("non-JSON reply → unparseable_output with the model's text", async () => {
    const r = await extractQuotation("Rate ₹14/pc", { model: scriptedModel("Sorry, I can't read this.") });
    expect(r).toMatchObject({ ok: false, stage: "unparseable_output", modelOutput: "Sorry, I can't read this." });
  });

  it("a bad or absent key makes only that fact unknown, and is reported", async () => {
    const bad = JSON.parse(faithfulReply("Kaveri Packwell"));
    bad.gst = "maybe";
    delete bad.moq_status;
    const r = await extractQuotation(textFor("Kaveri Packwell").text, { model: scriptedModel(JSON.stringify(bad)), supplierName: "Kaveri Packwell" });
    assertOk(r);
    expect(r.quotation.gst.status).toBe("unknown");
    expect(r.quotation.moq.status).toBe("unknown");
    expect(r.quotation.pricing).toMatchObject({ amountInr: { status: "confirmed", value: 14 }, basis: { status: "confirmed", value: "per_piece" } });
    expect(r.issues.filter((i) => i.code === "MODEL_FORMAT_FIXED").map((i) => i.path)).toEqual(["moq_status", "gst"]);
  });

  it("a reply that is not the flat object at all → schema_validation", async () => {
    const r = await extractQuotation(textFor("Kaveri Packwell").text, { model: scriptedModel('["rate", 14]') });
    expect(r).toMatchObject({ ok: false, stage: "schema_validation" });
  });

  it("model call error → model_call with the reason", async () => {
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        throw new Error("Unauthorized: missing GOOGLE_GENERATIVE_AI_API_KEY");
      },
    });
    const r = await extractQuotation("Rate ₹14/pc", { model });
    expect(r).toMatchObject({ ok: false, stage: "model_call" });
    if (!r.ok) expect(r.message).toContain("Unauthorized");
  });

  it("sends the raw text and the hints to the model", async () => {
    const model = scriptedModel(faithfulReply("Kaveri Packwell"));
    const t = textFor("Kaveri Packwell");
    await extractQuotation(t.text, { model, supplierName: t.supplierName, channel: t.channel });
    const sent = JSON.stringify(model.doGenerateCalls[0]!.prompt);
    expect(sent).toContain("Minimum order 1000 pcs");
    expect(sent).toContain("Supplier name: Kaveri Packwell");
  });

  it("a supplier name the model made up is reported when no name was given", async () => {
    const r = await extractQuotation(textFor("Om Cartons").text, { model: scriptedModel(faithfulReply("Om Cartons")) });
    assertOk(r);
    expect(r.issues).toEqual([expect.objectContaining({ code: "SUPPLIER_NAME_NOT_IN_TEXT" })]);
  });
});
