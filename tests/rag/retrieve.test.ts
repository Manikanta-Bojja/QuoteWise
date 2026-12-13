import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  clearIndexCache,
  defaultKnowledgeDir,
  hashedEmbedder,
  loadKnowledgeDir,
  retrieveKnowledge,
} from "../../agent/lib/rag";

const knowledgeDir = defaultKnowledgeDir();

afterEach(() => {
  clearIndexCache();
});

function topDoc(query: string) {
  return retrieveKnowledge(query, { embedder: hashedEmbedder, knowledgeDir, topK: 3 });
}

describe("curated knowledge base", () => {
  it("covers the required procurement topics with http sources", () => {
    const docs = loadKnowledgeDir(knowledgeDir);
    const ids = docs.map((d) => d.id);
    expect(ids).toEqual(expect.arrayContaining([
      "corrugated-board-construction",
      "corrugated-dimensions-gsm-strength",
      "gst-for-quotations",
      "freight-and-delivery-terms",
      "moq-payment-validity",
      "supplier-evaluation",
    ]));
    for (const doc of docs) {
      expect(doc.sourceUrl).toMatch(/^https?:\/\//);
      expect(doc.sourceName.length).toBeGreaterThan(3);
      expect(doc.body.length).toBeGreaterThan(200);
    }
  });

  it("does not treat SOURCES.md as a retrievable document", () => {
    const docs = loadKnowledgeDir(knowledgeDir);
    expect(docs.some((d) => d.fileName.toUpperCase() === "SOURCES.MD")).toBe(false);
    const bib = readFileSync(join(knowledgeDir, "SOURCES.md"), "utf8");
    expect(bib).toContain("https://www.fefco.org/technical-information");
    expect(bib).toContain("https://www.cbic.gov.in/entities/gst");
  });
});

describe("semantic retrieval with sources", () => {
  it("returns 3-ply vs 5-ply from the corrugated construction note", async () => {
    const result = await topDoc("What is the difference between 3-ply and 5-ply corrugated boxes?");
    expect(result.hits.length).toBeGreaterThan(0);
    expect(result.hits[0]!.documentId).toBe("corrugated-board-construction");
    expect(result.hits[0]!.excerpt.toLowerCase()).toMatch(/3-ply|single-wall|double-wall|5-ply/);
    expect(result.sources[0]!.sourceUrl).toMatch(/^https:\/\//);
  });

  it("returns GSM / dimensions from the strength note", async () => {
    const result = await topDoc("What does GSM grammage mean, and what are inner box dimensions vs bursting strength?");
    expect(result.hits[0]!.documentId).toBe("corrugated-dimensions-gsm-strength");
    expect(result.hits.some((h) => /grams per square|internal dimensions|grammage|ISO 536/i.test(h.excerpt))).toBe(true);
  });

  it("returns GST inclusive vs extra with the CGST citation", async () => {
    const result = await topDoc("Is GST extra or inclusive on a supplier quotation?");
    expect(result.hits[0]!.documentId).toBe("gst-for-quotations");
    expect(result.sources[0]!.sourceName).toMatch(/CGST/i);
    expect(result.hits[0]!.excerpt).toMatch(/GST extra|inclusive|HSN/i);
  });

  it("returns freight EXW vs door delivery", async () => {
    const result = await topDoc("ex-works versus door delivery and freight extra");
    expect(result.hits[0]!.documentId).toBe("freight-and-delivery-terms");
    expect(result.hits[0]!.excerpt).toMatch(/EXW|freight extra|door delivery/i);
  });

  it("returns MOQ and validity terms", async () => {
    const result = await topDoc("MOQ is 1000 but I only need 500 boxes; is the quote still valid after 7 days?");
    const ids = result.hits.map((h) => h.documentId);
    expect(ids).toContain("moq-payment-validity");
    expect(result.hits.some((h) => /MOQ|validity/i.test(h.excerpt))).toBe(true);
  });

  it("returns supplier GSTIN checks", async () => {
    const result = await retrieveKnowledge("Udyam GeM vendor assessment and GSTIN identity check", {
      embedder: hashedEmbedder,
      knowledgeDir,
      topK: 4,
    });
    expect(result.hits.map((h) => h.documentId)).toContain("supplier-evaluation");
    expect(result.hits.some((h) => /GSTIN|Search Taxpayer|gst\.gov\.in/i.test(`${h.excerpt} ${h.sourceUrl}`))).toBe(true);
  });

  it("attaches source metadata on every hit", async () => {
    const result = await topDoc("bursting strength versus ECT edge crush");
    expect(result.hits.length).toBeGreaterThan(0);
    for (const hit of result.hits) {
      expect(hit.sourceUrl).toMatch(/^https?:\/\//);
      expect(hit.sourceName.length).toBeGreaterThan(0);
      expect(hit.excerpt.length).toBeGreaterThan(20);
      expect(hit.chunkId).toContain(hit.documentId);
    }
  });

  it("does not invent hits for an empty query", async () => {
    const result = await retrieveKnowledge("   ", { embedder: hashedEmbedder });
    expect(result.hits).toEqual([]);
    expect(result.note).toMatch(/empty/i);
  });

  it("can filter by topic", async () => {
    const result = await retrieveKnowledge("rate extra inclusive", {
      embedder: hashedEmbedder,
      topics: ["GST"],
      topK: 4,
    });
    expect(result.hits.length).toBeGreaterThan(0);
    expect(result.hits.every((h) => h.topics.map((t) => t.toLowerCase()).includes("gst"))).toBe(true);
  });
});

describe("module boundary", () => {
  it("does not import quotation extraction, schema, landed cost or comparison", () => {
    const ragDir = join(dirname(fileURLToPath(import.meta.url)), "../../agent/lib/rag");
    const files = ["index.ts", "retrieve.ts", "documents.ts", "chunk.ts", "embeddings.ts", "store.ts", "types.ts"];
    for (const name of files) {
      const src = readFileSync(join(ragDir, name), "utf8");
      expect(src).not.toMatch(/lib\/quote/);
    }
    const tool = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "../../agent/tools/lookup_procurement_knowledge.ts"),
      "utf8",
    );
    expect(tool).not.toMatch(/lib\/quote/);
  });
});
