import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { chunkDocument, parseMarkdownDocument } from "../../agent/lib/rag";

const raw = `---
id: test-doc
title: Test document
topics: gst, freight
source_name: CGST Act 2017
source_url: https://www.cbic.gov.in/entities/gst
retrieved: 2026-12-13
---

# Title

## Inclusive versus extra

GST extra means the quoted rupee figure is exclusive of tax. GST inclusive means tax is already in the figure.

## Freight

Freight extra means the buyer pays the carrier.
`;

describe("knowledge documents", () => {
  it("requires source URL frontmatter", () => {
    const doc = parseMarkdownDocument(raw, "test.md");
    expect(doc.sourceUrl).toMatch(/^https:\/\//);
    expect(doc.topics).toEqual(["gst", "freight"]);
  });

  it("rejects documents without sources", () => {
    expect(() => parseMarkdownDocument("# no frontmatter", "x.md")).toThrow(/frontmatter/);
  });
});

describe("chunking", () => {
  it("keeps headings on chunks and splits long sections", () => {
    const doc = parseMarkdownDocument(raw, "test.md");
    const chunks = chunkDocument(doc, { maxChars: 80, overlapChars: 20 });
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks.every((c) => c.sourceUrl === doc.sourceUrl)).toBe(true);
    expect(chunks.some((c) => c.heading.includes("Inclusive"))).toBe(true);
    expect(chunks.some((c) => c.text.includes("GST extra"))).toBe(true);
  });

  it("can ingest a sample document from a directory", async () => {
    const dir = join(tmpdir(), `qw-rag-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "sample-packaging.md"), raw, "utf8");
    const { loadKnowledgeDir, chunkDocuments } = await import("../../agent/lib/rag");
    const docs = loadKnowledgeDir(dir);
    expect(docs).toHaveLength(1);
    expect(chunkDocuments(docs).length).toBeGreaterThan(0);
  });
});
