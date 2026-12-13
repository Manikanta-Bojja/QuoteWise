/**
 * Whole pipeline on the six challenge quotes with SCRIPTED model replies:
 * extraction → validation → landed cost → questions → comparison.
 * Proves the parts fit together and the comparison is honest about unknowns. Not a test of
 * real-model extraction.
 */
import { describe, expect, it } from "vitest";
import { analyseQuotes, analyseStructured, type SupplierAnalysis } from "../agent/lib/quote/analyse";
import { toFields } from "../agent/lib/quote/clarify";
import { challengeQuoteTexts } from "./fixtures/challenge-quote-texts";
import { challengeQuotes, meenaRequirement } from "./fixtures/challenge-quotes";
import { faithfulReply, scriptedModel } from "./fixtures/scripted-replies";

const inputs = challengeQuoteTexts.map((t) => ({
  text: t.text,
  supplierName: t.supplierName,
  channel: t.channel,
  openQuestions: t.supplierName === "Pinnacle Pack Solutions" ? ["Can you deliver in 5 days?"] : [],
}));

const analyse = () =>
  analyseQuotes(inputs, meenaRequirement, { modelFor: (input) => scriptedModel(faithfulReply(input.supplierName!)) });

function ok(s: SupplierAnalysis | undefined) {
  if (!s?.ok) throw new Error("expected a successful analysis");
  return s;
}

describe("comparison", () => {
  it("groups by how complete the cost is, never ranks a floor against a full cost", async () => {
    const { comparison } = await analyse();
    expect(comparison.rows.map((r) => [r.supplier, r.group])).toEqual([
      ["Om Cartons", "complete_estimated"],
      ["Nilgiri Boxes", "complete_estimated"],
      ["Arya Corrugators", "complete_estimated"],
      ["Pinnacle Pack Solutions", "incomplete"],
      ["Kaveri Packwell", "incomplete"],
      // ₹12 is stated but not what it is for: no cost at all, so it is not ranked as cheap.
      ["Sharma Traders", "incomplete"],
    ]);
    expect(comparison.notes.join(" ")).toContain("Not a recommendation");
    expect(comparison.notes.join(" ")).not.toContain("Sharma Traders looks cheaper");
  });

  it("keeps known, estimated and unknown costs apart", async () => {
    const rows = Object.fromEntries((await analyse()).comparison.rows.map((r) => [r.supplier, r]));
    expect(rows["Kaveri Packwell"]).toMatchObject({ confirmedInr: 16520, estimatedInr: 0, knownInr: 16520, unknownItems: ["freight"], surplusUnits: 500 });
    expect(rows["Nilgiri Boxes"]).toMatchObject({ confirmedInr: 6750, estimatedInr: 900, knownInr: 7650, unknownItems: [] });
    expect(rows["Arya Corrugators"]).toMatchObject({ confirmedInr: 0, estimatedInr: 7929.6, unknownItems: [] });
    expect(rows["Om Cartons"]).toMatchObject({ confirmedInr: 6500, estimatedInr: 0, estimatedItems: ["gst", "freight"] });
    expect(rows["Sharma Traders"]).toMatchObject({ confirmedInr: 0, estimatedInr: 0, knownInr: 0, unknownItems: ["goods", "gst", "freight"] });
    expect(rows["Pinnacle Pack Solutions"]).toMatchObject({ confirmedInr: 7500, unknownItems: ["gst", "freight"] });
  });

  it("a failed extraction stays in the comparison as failed, the rest still compare", async () => {
    const analysis = await analyseQuotes(inputs, meenaRequirement, {
      modelFor: (input) => scriptedModel(input.supplierName === "Om Cartons" ? "not json" : faithfulReply(input.supplierName!)),
    });
    const om = analysis.comparison.rows.find((r) => r.supplier === "Om Cartons")!;
    expect(om).toMatchObject({ group: "failed", knownInr: null });
    expect(om.failure).toContain("unparseable_output");
    expect(analysis.comparison.rows.at(-1)!.supplier).toBe("Om Cartons");
    expect(analysis.suppliers.filter((s) => s.ok)).toHaveLength(5);
  });

  it("structured quotations give the same comparison as the pipeline", async () => {
    const fromText = await analyse();
    const fromFixtures = analyseStructured(challengeQuotes, meenaRequirement);
    const strip = (a: typeof fromText) => a.comparison.rows.map(({ supplier, group, knownInr, unknownItems }) => ({ supplier, group, knownInr, unknownItems }));
    expect(strip(fromFixtures)).toEqual(strip(fromText));
  });
});

describe("clarification questions", () => {
  it("every supplier has questions, cost-affecting ones first", async () => {
    const { suppliers } = await analyse();
    for (const s of suppliers.map(ok)) {
      expect(s.questions.length, s.supplier).toBeGreaterThan(0);
      const firstNonCost = s.questions.findIndex((q) => !q.affectsCost);
      if (firstNonCost >= 0) expect(s.questions.slice(firstNonCost).some((q) => q.affectsCost)).toBe(false);
    }
  });

  it("Om: one question about 'all incl.' replaces generic GST and freight questions", async () => {
    const om = ok((await analyse()).suppliers.find((s) => s.supplier === "Om Cartons"));
    const gstFreight = om.questions.filter((q) => q.fields.includes("gst") || q.fields.includes("freight"));
    expect(gstFreight).toHaveLength(1);
    expect(gstFreight[0]).toMatchObject({ reason: "vague", fields: ["gst", "freight"] });
    expect(om.questions.some((q) => q.wording?.[0] === "Delivery — depends on stock")).toBe(true);
  });

  it("Kaveri: asks about MOQ and freight, nothing about GST", async () => {
    const k = ok((await analyse()).suppliers.find((s) => s.supplier === "Kaveri Packwell"));
    const fields = k.questions.flatMap((q) => q.fields);
    expect(fields).toContain("moq");
    expect(fields).toContain("freight");
    expect(fields).not.toContain("gst");
  });

  it("Pinnacle: the buyer's unanswered question is carried, GST rate is asked", async () => {
    const p = ok((await analyse()).suppliers.find((s) => s.supplier === "Pinnacle Pack Solutions"));
    const qs = p.questions.map((q) => q.question);
    expect(qs).toContain("Can you deliver in 5 days?");
    expect(qs).toContain("Which GST rate applies to this quote?");
  });

  it("a conflict is asked first", async () => {
    const { suppliers } = analyseStructured(
      [{ ...challengeQuotes[0]!, conflicts: [{ field: "gst", statements: ["a", "b"], question: "Which GST?" }] }],
      meenaRequirement,
    );
    expect(ok(suppliers[0]).questions[0]).toMatchObject({ reason: "conflict", question: "Which GST?" });
  });

  it("maps free-text field names", () => {
    expect(toFields("gst/freight")).toEqual(["gst", "freight"]);
    expect(toFields("paymentTerms")).toEqual(["payment"]);
    expect(toFields("weight")).toEqual(["price"]);
    expect(toFields("colour")).toEqual(["other"]);
  });
});
