/**
 * The knowledge notes ship inside the built server as private Nitro server assets.
 * These tests stay offline (hashed embeddings) and do not run a build; the deployment
 * smoke test in BUILD_LOG.md exercises a real `.output` copied away from the checkout.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  BUNDLED_KNOWLEDGE_SOURCE,
  clearIndexCache,
  defaultKnowledgeDir,
  hashedEmbedder,
  inNitroRuntime,
  KNOWLEDGE_ASSET_BASE,
  KNOWLEDGE_ASSET_PREFIX,
  type KnowledgeAssetStorage,
  knowledgeSource,
  loadBundledKnowledge,
  loadKnowledge,
  loadKnowledgeDir,
  retrieveKnowledge,
} from "../../agent/lib/rag";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SIX = [
  "corrugated-board-construction",
  "corrugated-dimensions-gsm-strength",
  "freight-and-delivery-terms",
  "gst-for-quotations",
  "moq-payment-validity",
  "supplier-evaluation",
];

/**
 * Nitro's server-asset storage as `useStorage("assets:server")` presents it: keys are the
 * file paths under `assets/` with `/` turned into `:`, values are the file text.
 */
function assetStorageFrom(assetsDir: string, extra: Record<string, unknown> = {}): KnowledgeAssetStorage {
  const items = new Map<string, unknown>();
  for (const name of readdirSync(join(assetsDir, "knowledge"))) {
    items.set(`knowledge:${name}`, readFileSync(join(assetsDir, "knowledge", name), "utf8"));
  }
  for (const [k, v] of Object.entries(extra)) items.set(k, v);
  return {
    async getKeys(base?: string) {
      return [...items.keys()].filter((k) => !base || k.startsWith(`${base}:`));
    },
    async getItem(key: string) {
      return items.get(key) ?? null;
    },
  };
}

afterEach(() => {
  clearIndexCache();
  delete (globalThis as { __nitro__?: unknown }).__nitro__;
});

describe("knowledge notes as Nitro server assets", () => {
  it("live in assets/knowledge/, Nitro's private server-assets folder, and not in public/", () => {
    expect(defaultKnowledgeDir()).toBe(join(projectRoot, "assets", "knowledge"));
    const files = readdirSync(defaultKnowledgeDir()).sort();
    expect(files).toEqual(["SOURCES.md", ...SIX.map((id) => `${id}.md`)].sort());
    // eve serves only public/ over HTTP; the notes must never be there.
    expect(existsSync(join(projectRoot, "public", "knowledge"))).toBe(false);
    // The old root folder is gone, so nothing can silently read it.
    expect(existsSync(join(projectRoot, "knowledge"))).toBe(false);
  });

  it("uses the asset base and key prefix Nitro bundles assets/knowledge/ under", () => {
    expect(KNOWLEDGE_ASSET_BASE).toBe("assets:server");
    expect(KNOWLEDGE_ASSET_PREFIX).toBe("knowledge");
    expect(BUNDLED_KNOWLEDGE_SOURCE).toBe("nitro:assets:server:knowledge");
  });

  it("loads the same six documents, metadata and bodies from server assets as from disk", async () => {
    const fromDisk = loadKnowledgeDir(defaultKnowledgeDir());
    const fromAssets = await loadBundledKnowledge(assetStorageFrom(join(projectRoot, "assets")));
    expect(fromAssets.map((d) => d.id)).toEqual(SIX);
    expect(fromAssets).toEqual(fromDisk);
    for (const doc of fromAssets) {
      expect(doc.sourceUrl).toMatch(/^https?:\/\//);
      expect(doc.title.length).toBeGreaterThan(5);
      expect(doc.topics.length).toBeGreaterThan(0);
    }
  });

  it("skips SOURCES.md, nested keys and other asset folders; decodes byte values", async () => {
    const assetsDir = join(projectRoot, "assets");
    const gst = readFileSync(join(assetsDir, "knowledge", "gst-for-quotations.md"), "utf8");
    const storage = assetStorageFrom(assetsDir, {
      "knowledge:drafts:unpublished.md": gst.replace("id: gst-for-quotations", "id: draft"),
      "other:note.md": gst.replace("id: gst-for-quotations", "id: other"),
      "knowledge:gst-for-quotations.md": new TextEncoder().encode(gst),
    });
    const docs = await loadBundledKnowledge(storage);
    expect(docs.map((d) => d.id)).toEqual(SIX);
  });

  it("fails clearly when the bundle holds no notes", async () => {
    const empty: KnowledgeAssetStorage = { getKeys: async () => [], getItem: async () => null };
    await expect(loadBundledKnowledge(empty)).rejects.toThrow(/No knowledge markdown in the bundled server assets/);
  });
});

describe("choosing where to read the notes", () => {
  it("outside Nitro (tests, tsx scripts) reads assets/knowledge/ by module path, not process.cwd()", async () => {
    expect(inNitroRuntime()).toBe(false);
    const before = process.cwd();
    process.chdir(dirname(projectRoot));
    try {
      const { source, docs } = await loadKnowledge();
      expect(source).toBe(defaultKnowledgeDir());
      expect(docs.map((d) => d.id)).toEqual(SIX);
      const result = await retrieveKnowledge("GST extra or inclusive on a quotation", { embedder: hashedEmbedder, topK: 2 });
      expect(result.hits[0]!.documentId).toBe("gst-for-quotations");
    } finally {
      process.chdir(before);
    }
  });

  it("an explicit knowledgeDir always wins (fixture folders in tests)", async () => {
    const fixtures = join(projectRoot, "tests", "rag", "fixtures");
    (globalThis as { __nitro__?: unknown }).__nitro__ = {};
    expect(knowledgeSource(fixtures)).toBe(fixtures);
    const { source, docs } = await loadKnowledge(fixtures);
    expect(source).toBe(fixtures);
    expect(docs.length).toBeGreaterThan(0);
  });

  it("inside a Nitro server it reads the bundled assets, and caches the index under that source", () => {
    (globalThis as { __nitro__?: unknown }).__nitro__ = {};
    expect(inNitroRuntime()).toBe(true);
    expect(knowledgeSource()).toBe(BUNDLED_KNOWLEDGE_SOURCE);
  });

  it("keeps hashed embeddings as the default embedder", async () => {
    const previous = process.env.QUOTEWISE_RAG_EMBEDDINGS;
    delete process.env.QUOTEWISE_RAG_EMBEDDINGS;
    try {
      const result = await retrieveKnowledge("3-ply corrugated", { topK: 1 });
      expect(result.embedder).toBe("hashed-v1");
    } finally {
      if (previous !== undefined) process.env.QUOTEWISE_RAG_EMBEDDINGS = previous;
    }
  });
});
