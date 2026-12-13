import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { KnowledgeDocument } from "./types";

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;

/**
 * Where the notes live in the source tree: `assets/knowledge/` at the project root.
 *
 * `assets/` is Nitro's default server-assets directory (`{ baseName: "server", dir: <rootDir>/assets }`).
 * eve sets `rootDir` to the project root and exposes no other `serverAssets` setting. So `eve build`
 * inlines these files into the server bundle as PRIVATE server assets: readable by server code
 * through `useStorage("assets:server")`, never served over HTTP (eve builds with `publicAssets: []`;
 * only a `public/` folder would be served).
 */
export function defaultKnowledgeDir(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "../../../assets/knowledge");
}

/** The server-asset storage mount and key prefix the notes are bundled under. */
export const KNOWLEDGE_ASSET_BASE = "assets:server";
export const KNOWLEDGE_ASSET_PREFIX = "knowledge";
/** A label for the bundled notes, also used as the index cache key. */
export const BUNDLED_KNOWLEDGE_SOURCE = `nitro:${KNOWLEDGE_ASSET_BASE}:${KNOWLEDGE_ASSET_PREFIX}`;

/** The part of Nitro's storage the loader needs (unstorage's `getKeys` / `getItem`). */
export interface KnowledgeAssetStorage {
  getKeys(base?: string): Promise<string[]>;
  getItem(key: string): Promise<unknown>;
}

/** True inside a running Nitro server: `eve start`, `eve dev`, or a built `.output/server/index.mjs`. */
export function inNitroRuntime(): boolean {
  return typeof (globalThis as { __nitro__?: unknown }).__nitro__ === "object";
}

/** Nitro's server-asset storage. Only works inside a Nitro server build, where `nitro/storage` resolves. */
export async function nitroKnowledgeStorage(): Promise<KnowledgeAssetStorage> {
  const { useStorage } = await import("nitro/storage");
  return useStorage(KNOWLEDGE_ASSET_BASE);
}

function scalar(value: string): string {
  return value.trim().replace(/^["']|["']$/g, "");
}

function parseFrontmatter(block: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of block.split(/\r?\n/)) {
    const cut = line.indexOf(":");
    if (cut < 1) continue;
    out[line.slice(0, cut).trim()] = scalar(line.slice(cut + 1));
  }
  return out;
}

export function parseMarkdownDocument(raw: string, fileName: string): KnowledgeDocument {
  const match = raw.match(FRONTMATTER);
  if (!match) {
    throw new Error(`${fileName}: missing YAML frontmatter with source fields`);
  }
  const meta = parseFrontmatter(match[1]!);
  const required = ["id", "title", "topics", "source_name", "source_url"] as const;
  for (const key of required) {
    if (!meta[key]) throw new Error(`${fileName}: frontmatter missing ${key}`);
  }
  if (!/^https?:\/\//i.test(meta.source_url!)) {
    throw new Error(`${fileName}: source_url must be an http(s) URL`);
  }
  const body = raw.slice(match[0].length).trim();
  if (!body) throw new Error(`${fileName}: document body is empty`);
  return {
    id: meta.id!,
    title: meta.title!,
    topics: meta.topics!.split(/,\s*/).filter(Boolean),
    sourceName: meta.source_name!,
    sourceUrl: meta.source_url!,
    retrieved: meta.retrieved ?? "",
    fileName,
    body,
  };
}

/** The note files to index: `*.md` except `SOURCES.md` (bibliography only), in name order. */
function knowledgeFileNames(names: string[]): string[] {
  return names.filter((n) => n.endsWith(".md") && n.toUpperCase() !== "SOURCES.MD").sort();
}

/** Load curated `*.md` files from a folder. `SOURCES.md` is bibliography only and is skipped. */
export function loadKnowledgeDir(dir: string = defaultKnowledgeDir()): KnowledgeDocument[] {
  const names = knowledgeFileNames(readdirSync(dir));
  if (names.length === 0) throw new Error(`No knowledge markdown in ${dir}`);
  return names.map((name) => parseMarkdownDocument(readFileSync(join(dir, name), "utf8"), name));
}

/**
 * Load the notes bundled as Nitro server assets (keys `knowledge:<file>.md` under `assets:server`).
 * The same files, parsing and order as `loadKnowledgeDir`; top-level files only, as there.
 */
export async function loadBundledKnowledge(storage: KnowledgeAssetStorage): Promise<KnowledgeDocument[]> {
  const prefix = `${KNOWLEDGE_ASSET_PREFIX}:`;
  const keyOf = new Map<string, string>();
  for (const key of await storage.getKeys(KNOWLEDGE_ASSET_PREFIX)) {
    if (!key.startsWith(prefix)) continue;
    const name = key.slice(prefix.length);
    if (!name.includes(":")) keyOf.set(name, key);
  }
  const names = knowledgeFileNames([...keyOf.keys()]);
  if (names.length === 0) throw new Error(`No knowledge markdown in the bundled server assets (${BUNDLED_KNOWLEDGE_SOURCE})`);
  const docs: KnowledgeDocument[] = [];
  for (const name of names) {
    const raw = await storage.getItem(keyOf.get(name)!);
    const text = typeof raw === "string" ? raw : raw instanceof Uint8Array ? new TextDecoder().decode(raw) : undefined;
    if (text === undefined) throw new Error(`Bundled knowledge asset ${name} is not text`);
    docs.push(parseMarkdownDocument(text, name));
  }
  return docs;
}

/**
 * The notes, wherever this code runs:
 * - an explicit folder: read from disk;
 * - inside a Nitro server (a built `.output`, `eve start`, `eve dev`): the bundled server assets,
 *   so a deployment needs nothing but `.output`;
 * - elsewhere (tests, `tsx` scripts): `assets/knowledge/`, found relative to this module, never
 *   through `process.cwd()`.
 */
export async function loadKnowledge(dir?: string): Promise<{ source: string; docs: KnowledgeDocument[] }> {
  if (dir !== undefined) return { source: dir, docs: loadKnowledgeDir(dir) };
  if (inNitroRuntime()) return { source: BUNDLED_KNOWLEDGE_SOURCE, docs: await loadBundledKnowledge(await nitroKnowledgeStorage()) };
  const local = defaultKnowledgeDir();
  return { source: local, docs: loadKnowledgeDir(local) };
}

/** Where `loadKnowledge(dir)` reads from, without reading. */
export function knowledgeSource(dir?: string): string {
  return dir ?? (inNitroRuntime() ? BUNDLED_KNOWLEDGE_SOURCE : defaultKnowledgeDir());
}
