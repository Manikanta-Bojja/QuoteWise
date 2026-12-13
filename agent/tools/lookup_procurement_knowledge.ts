import { defineTool } from "eve/tools";
import { z } from "zod";
import { retrieveKnowledge } from "../lib/rag";

const hitSchema = z.object({
  score: z.number(),
  excerpt: z.string(),
  heading: z.string(),
  chunkId: z.string(),
  documentId: z.string(),
  title: z.string(),
  sourceName: z.string(),
  sourceUrl: z.string(),
  retrieved: z.string(),
  topics: z.array(z.string()),
});

const sourceSchema = z.object({
  documentId: z.string(),
  title: z.string(),
  sourceName: z.string(),
  sourceUrl: z.string(),
  retrieved: z.string(),
});

export default defineTool({
  description: [
    "Look up trusted procurement reference notes: corrugated 3-ply/5-ply, GSM, dimensions,",
    "GST on quotations, freight/delivery wording, MOQ, advance, credit, quote validity, and",
    "supplier checks. Call this for definitions and buying practice, not for arithmetic on a",
    "supplier's numbers. Returns excerpts plus source name and URL. If hits are empty, say so",
    "and do not invent a fact.",
  ].join(" "),
  inputSchema: z.object({
    query: z.string().min(1).describe("The buyer's question in English or Hinglish"),
    topK: z.number().int().min(1).max(8).optional().describe("How many passages to return (default 4)"),
    topics: z
      .array(z.string())
      .optional()
      .describe("Optional topic filter, e.g. gst, corrugated, freight, MOQ"),
  }),
  outputSchema: z.object({
    query: z.string(),
    embedder: z.string(),
    hits: z.array(hitSchema),
    sources: z.array(sourceSchema),
    note: z.string().optional(),
  }),
  async execute({ query, topK, topics }) {
    return retrieveKnowledge(query, { topK, topics });
  },
});
