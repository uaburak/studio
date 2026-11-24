/**
 * Reference images for the design calls ("show the model what good looks like"):
 *
 * 1. The brand's own posts: the brand kit's sample posts (the owner's real published posts),
 *    then Studio posts the owner approved, scheduled or published (their current render).
 * 2. A curated set per archetype, from folders the owner fills by hand (never downloaded):
 *    `<state dir>/references/<archetype>/*.png|jpg|jpeg|webp` (the Mac app's worker folder:
 *    `~/Library/Application Support/Studio/worker/references/…`), `STUDIO_REFERENCES_DIR`, and
 *    the repo's `agent/references/<archetype>/` (development). Empty or missing folders are fine.
 *
 * References show the level and the grammar (scale, proportion, hierarchy, texture), never
 * content to copy: the prompts say so next to each image.
 */
import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ApiError } from "@studio/contract";
import type { StudioApi } from "../../api.ts";
import type { ClaudeContentBlock } from "../../claude/runner.ts";
import { prepareModelImage } from "../../media.ts";
import { asData } from "../../prompt-data.ts";

export interface ReferenceImage {
  kind: "brand-sample" | "brand-post" | "curated";
  /** Short label for the prompt ("Markanın yayınlanmış postu: …"). */
  label: string;
  /** Asset id or file path (traceability). */
  source: string;
  bytes: Uint8Array;
}

/** Most brand posts attached to a design call. */
export const MAX_BRAND_REFERENCES = 3;
/** Most curated references per archetype. */
export const MAX_CURATED_REFERENCES = 2;
const MAX_FILE_BYTES = 12 * 1024 * 1024;
const IMAGE_FILE = /\.(png|jpe?g|webp)$/i;
const POST_STATUSES = ["published", "scheduled", "approved"] as const;

/** `agent/references` above `from` (at most 8 levels), or null. */
export function findRepoReferencesDir(
  from = path.dirname(fileURLToPath(import.meta.url)),
): string | null {
  let dir = from;
  for (let i = 0; i < 8; i++) {
    const candidate = path.join(dir, "agent", "references");
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/** The curated reference folders, the owner's first. */
export function curatedReferenceDirs(input: {
  stateDir: string;
  env?: NodeJS.ProcessEnv | undefined;
  repoDir?: string | null | undefined;
}): string[] {
  const dirs = [
    path.join(input.stateDir, "references"),
    input.env?.STUDIO_REFERENCES_DIR?.trim() || null,
    input.repoDir === undefined ? findRepoReferencesDir() : input.repoDir,
  ].filter((d): d is string => Boolean(d));
  return [...new Set(dirs)];
}

/** Up to `max` curated images for an archetype (file name order); missing folders are fine. */
export async function loadCuratedReferences(
  dirs: readonly string[],
  archetype: string,
  max = MAX_CURATED_REFERENCES,
): Promise<ReferenceImage[]> {
  if (!/^[a-z0-9-]+$/.test(archetype)) return [];
  const out: ReferenceImage[] = [];
  for (const dir of dirs) {
    const folder = path.join(dir, archetype);
    let names: string[];
    try {
      names = (await readdir(folder)).filter((n) => IMAGE_FILE.test(n) && !n.startsWith("."));
    } catch {
      continue;
    }
    for (const name of names.sort()) {
      if (out.length >= max) return out;
      const file = path.join(folder, name);
      try {
        const info = await stat(file);
        if (!info.isFile() || info.size > MAX_FILE_BYTES) continue;
        out.push({
          kind: "curated",
          label: `Curated reference for the ${archetype} archetype (${name})`,
          source: file,
          bytes: new Uint8Array(await readFile(file)),
        });
      } catch {
        // unreadable file: skip
      }
    }
  }
  return out;
}

/**
 * The brand's own best posts: the kit's sample posts first (the owner's real posts), then Studio
 * posts the owner published, scheduled or approved (newest first, their current render). Posts in
 * `exclude` (the post being designed, its variants) are skipped. Never throws but for aborts.
 */
export async function loadBrandReferences(input: {
  api: StudioApi;
  brandId: string;
  exclude?: readonly string[];
  max?: number;
  maxBytes: number;
  signal: AbortSignal;
  log?: (line: string) => void;
}): Promise<ReferenceImage[]> {
  const max = input.max ?? MAX_BRAND_REFERENCES;
  const out: ReferenceImage[] = [];
  const { api, signal } = input;
  const download = async (assetId: string): Promise<Uint8Array | null> => {
    try {
      return (await api.downloadAsset(assetId, { maxBytes: input.maxBytes, signal })).bytes;
    } catch (error) {
      signal.throwIfAborted();
      input.log?.(`reference ${assetId} could not be read: ${(error as Error).message}`);
      return null;
    }
  };
  try {
    const kit = await api.client.brandKits.get(input.brandId, { signal });
    for (const sample of kit.samples.slice(0, max)) {
      if (out.length >= Math.min(2, max)) break;
      const bytes = await download(sample.assetId);
      if (!bytes) continue;
      const caption = sample.caption?.trim();
      out.push({
        kind: "brand-sample",
        label: `The brand's own published post (brand kit sample)${caption ? `, caption: "${caption.slice(0, 160)}"` : ""}`,
        source: sample.assetId,
        bytes,
      });
    }
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof ApiError && error.status === 404))
      input.log?.(`brand kit references unavailable: ${(error as Error).message}`);
  }
  const exclude = new Set(input.exclude ?? []);
  for (const status of POST_STATUSES) {
    if (out.length >= max) break;
    let items: Awaited<ReturnType<StudioApi["client"]["contents"]["list"]>>["items"];
    try {
      items = (
        await api.client.contents.list(
          { brandId: input.brandId, status, limit: 20 },
          { signal },
        )
      ).items;
    } catch (error) {
      signal.throwIfAborted();
      input.log?.(`brand posts for references unavailable: ${(error as Error).message}`);
      break;
    }
    const sorted = [...items]
      .filter((c) => !exclude.has(c.id) && c.currentVersion && c.type !== "reel")
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    for (const c of sorted) {
      if (out.length >= max) break;
      try {
        const v = await api.client.contents.versions.get(
          c.id,
          (c.currentVersion as { version: number }).version,
          { signal },
        );
        const assetId = v.slides[0]?.renderedAssetId;
        if (!assetId) continue;
        const bytes = await download(assetId);
        if (!bytes) continue;
        out.push({
          kind: "brand-post",
          label: `The brand's own ${status === "published" ? "published" : status === "scheduled" ? "scheduled" : "approved"} Studio post "${c.title.slice(0, 80)}"`,
          source: assetId,
          bytes,
        });
      } catch (error) {
        signal.throwIfAborted();
        input.log?.(`reference post ${c.id} skipped: ${(error as Error).message}`);
      }
    }
  }
  return out;
}

/** The references as prompt blocks (label + image), with what they are for. */
export async function referenceBlocks(
  refs: readonly ReferenceImage[],
  maxEdge: number,
): Promise<{ blocks: ClaudeContentBlock[]; names: string[] }> {
  const blocks: ClaudeContentBlock[] = [];
  const names: string[] = [];
  for (const [i, r] of refs.entries()) {
    const img = await prepareModelImage(r.bytes, { maxEdge, quality: 80 });
    if (!img) continue;
    const name = `reference-${i + 1}`;
    names.push(`${name} (${r.kind})`);
    blocks.push({
      type: "text",
      text: `${name}: ${asData(r.label)}. ${
        r.kind === "curated"
          ? "Take its grammar (scale, proportion, hierarchy, texture) as the quality bar; never its content, copy or brand."
          : "It shows this brand's level and feel: match or beat its quality and keep its identity; never copy its layout or copy."
      }`,
    });
    blocks.push({ type: "image", mediaType: img.mediaType, data: img.data });
  }
  return { blocks, names };
}
