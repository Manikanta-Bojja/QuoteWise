import { describe, expect, it } from "vitest";
import tool from "../../agent/tools/lookup_procurement_knowledge";
import { hashedEmbedder, retrieveKnowledge, type RetrievalResult } from "../../agent/lib/rag";

async function runTool(query: string, topK: number): Promise<RetrievalResult> {
  const out = await tool.execute({ query, topK }, {
    abortSignal: new AbortController().signal,
  } as never);
  if (out && typeof out === "object" && Symbol.asyncIterator in out) {
    throw new Error("expected a JSON result, not a stream");
  }
  return out as RetrievalResult;
}

describe("lookup_procurement_knowledge tool", () => {
  it("is a thin Eve wrapper over retrieveKnowledge", async () => {
    const query = "3-ply single wall corrugated";
    const viaLib = await retrieveKnowledge(query, { embedder: hashedEmbedder, topK: 2 });
    const viaTool = await runTool(query, 2);
    expect(viaTool.query).toBe(query);
    expect(viaTool.hits.length).toBeGreaterThan(0);
    expect(viaTool.sources.length).toBeGreaterThan(0);
    expect(viaTool.hits[0]!.sourceUrl).toBe(viaLib.hits[0]!.sourceUrl);
    expect(viaTool.hits[0]!.documentId).toBe(viaLib.hits[0]!.documentId);
    expect(viaTool.hits[0]!.excerpt.length).toBeGreaterThan(20);
  });
});
