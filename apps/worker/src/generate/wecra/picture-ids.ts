/**
 * The pictures a Wecra operation places (`image: {assetId}` in create_nodes / update_nodes,
 * `place_image {assetId}`) must be real asset ids of the brief's pictures. A model that names a
 * logo by its token name (`partner-agro-renkli-light`) or file path (`logos/x.svg`) made Wecra
 * answer "Varlık okunamadı (404)" and refuse the whole operation (2026-11-30, Partner Agro: every
 * variant ended as a white canvas with a few headlines). Here a logo's name or path becomes its
 * asset id; an id that is none of the brief's pictures is dropped from that one layer (the layer
 * stays, without the picture) and reported, so the rest of the design is still applied.
 *
 * Two more rules (2026-11-30, Harvest More): the "AI görsel" area stays empty until the AI scene
 * picture is approved — a fix pass that filled it with the product's catalogue photo (place_image
 * FILL) left the post without its scene and kept the picture job from being queued; and a logo is
 * always placed whole (scaleMode FIT on a RECTANGLE), never cropped by FILL.
 */
import type { BrandContext } from "../brand.ts";
import { AI_PICTURE_LAYER, type WecraPicture } from "./prompt.ts";

export interface PictureIdIndex {
  /** Allowed asset ids. */
  ids: ReadonlySet<string>;
  /** Lower-cased alias (logo name, `/brand/…` path, file path, file name) -> asset id. */
  aliases: ReadonlyMap<string, string>;
  /** The logos' asset ids (always FIT). */
  logos: ReadonlySet<string>;
}

const base = (p: string) => p.split("/").pop() ?? p;
const stem = (p: string) => base(p).replace(/\.[a-z0-9]+$/i, "");
const AI_LAYER = AI_PICTURE_LAYER.toLocaleLowerCase("tr");

/** The brief's pictures plus every name the brand's logos and images go by. */
export function pictureIdIndex(
  pictures: readonly WecraPicture[],
  brand?: Pick<BrandContext, "logos" | "images" | "fileAssets"> | null,
): PictureIdIndex {
  const ids = new Set(pictures.map((p) => p.assetId));
  const logos = new Set(pictures.filter((p) => p.kind === "logo").map((p) => p.assetId));
  const aliases = new Map<string, string>();
  const add = (alias: string | null | undefined, id: string) => {
    const key = alias?.trim().toLowerCase();
    if (key && !aliases.has(key)) aliases.set(key, id);
  };
  for (const p of pictures) add(p.label, p.assetId);
  const files = brand?.fileAssets ?? {};
  const named = [...(brand?.logos ?? []), ...(brand?.images ?? [])];
  for (const entry of named) {
    const file = entry.path.replace(/^\/brand\//, "");
    const id = files[file];
    if (!id || !ids.has(id)) continue;
    for (const alias of [entry.name, entry.path, file, base(file), stem(file)]) add(alias, id);
  }
  return { ids, aliases, logos };
}

const IMAGE_TOOLS = new Set(["create_nodes", "update_nodes", "place_image"]);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

const isAiLayerName = (name: unknown) =>
  typeof name === "string" && name.trim().toLocaleLowerCase("tr") === AI_LAYER;

/**
 * One operation's picture ids made real (see the top). `aiLayerIds`: the canvas ids of the "AI
 * görsel" areas (from the outline), which never get a picture. `drop`: a `place_image` that must
 * not run; `problems`: what was changed, for the next pass and the log.
 */
export function resolveOperationPictures(
  tool: string,
  args: Record<string, unknown>,
  index: PictureIdIndex,
  aiLayerIds: ReadonlySet<string> = new Set(),
): { args: Record<string, unknown>; drop: boolean; problems: string[] } {
  if (tool === "delete_nodes" && Array.isArray(args.nodeIds) && aiLayerIds.size > 0) {
    const kept = args.nodeIds.filter((id) => !(typeof id === "string" && aiLayerIds.has(id)));
    if (kept.length === args.nodeIds.length) return { args, drop: false, problems: [] };
    const problems = [
      `delete_nodes: the "${AI_PICTURE_LAYER}" area is kept (the AI scene picture fills it after approval).`,
    ];
    return { args: { ...args, nodeIds: kept }, drop: kept.length === 0, problems };
  }
  if (!IMAGE_TOOLS.has(tool)) return { args, drop: false, problems: [] };
  const problems: string[] = [];
  const resolve = (raw: string): string | null => {
    if (index.ids.has(raw)) return raw;
    return index.aliases.get(raw.trim().toLowerCase()) ?? null;
  };
  const keepAiEmpty = `the "${AI_PICTURE_LAYER}" area stays empty: the AI scene picture fills it after approval`;
  const visit = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(visit);
    if (!isRecord(value)) return value;
    const aiLayer =
      isAiLayerName(value.name) ||
      (typeof value.nodeId === "string" && aiLayerIds.has(value.nodeId));
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) {
      if (key === "image" && isRecord(v) && typeof v.assetId === "string") {
        if (aiLayer) {
          problems.push(`${tool}: ${keepAiEmpty}; the picture was not placed.`);
          continue;
        }
        const id = resolve(v.assetId);
        if (!id) {
          problems.push(
            `${tool}: "${v.assetId.slice(0, 80)}" is not a picture of the brief (use one of the listed assetIds); the layer was kept without it.`,
          );
          continue;
        }
        if (index.logos.has(id)) {
          // A logo is placed whole: a RECTANGLE with FIT (FILL crops it).
          out.image = { ...v, assetId: id, scaleMode: "FIT" };
          if (out.type === undefined && value.type === undefined) out.type = "RECTANGLE";
        } else out.image = { ...v, assetId: id };
        continue;
      }
      if (key === "fills" && aiLayer && Array.isArray(v) && v.some(isImagePaint)) {
        problems.push(`${tool}: ${keepAiEmpty}; the image fill was not applied.`);
        continue;
      }
      out[key] = visit(v);
    }
    return out;
  };
  if (tool === "place_image") {
    const target = typeof args.nodeId === "string" ? args.nodeId : "";
    if (aiLayerIds.has(target)) {
      problems.push(`place_image: ${keepAiEmpty}; not placed.`);
      return { args, drop: true, problems };
    }
    if (typeof args.assetId === "string") {
      const id = resolve(args.assetId);
      if (!id) {
        problems.push(
          `place_image: "${args.assetId.slice(0, 80)}" is not a picture of the brief (use one of the listed assetIds); not placed.`,
        );
        return { args, drop: true, problems };
      }
      return {
        args: { ...args, assetId: id, ...(index.logos.has(id) ? { scaleMode: "FIT" } : {}) },
        drop: false,
        problems,
      };
    }
    return { args, drop: false, problems };
  }
  return { args: visit(args) as Record<string, unknown>, drop: false, problems };
}

function isImagePaint(paint: unknown): boolean {
  return isRecord(paint) && (paint.type === "IMAGE" || typeof paint.imageRef === "string");
}

/** A list of operations made real; dropped ones left out. */
export function resolvePictureIds<T extends { tool: string; args: Record<string, unknown> }>(
  operations: readonly T[],
  index: PictureIdIndex,
  aiLayerIds: ReadonlySet<string> = new Set(),
): { operations: T[]; problems: string[] } {
  const out: T[] = [];
  const problems: string[] = [];
  for (const op of operations) {
    const r = resolveOperationPictures(op.tool, op.args ?? {}, index, aiLayerIds);
    problems.push(...r.problems);
    if (!r.drop) out.push({ ...op, args: r.args });
  }
  return { operations: out, problems };
}
