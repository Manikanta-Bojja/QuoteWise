import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { KnowledgeDocument } from "./types";

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;

export function defaultKnowledgeDir(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "../../../knowledge");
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

/** Load curated `*.md` files. `SOURCES.md` is bibliography only and is skipped. */
export function loadKnowledgeDir(dir: string = defaultKnowledgeDir()): KnowledgeDocument[] {
  const names = readdirSync(dir)
    .filter((n) => n.endsWith(".md") && n.toUpperCase() !== "SOURCES.MD")
    .sort();
  if (names.length === 0) throw new Error(`No knowledge markdown in ${dir}`);
  return names.map((name) => parseMarkdownDocument(readFileSync(join(dir, name), "utf8"), name));
}
