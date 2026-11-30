/**
 * The pictures a Wecra operation places (`image: {assetId}` in create_nodes / update_nodes,
 * `place_image {assetId}`) must be real asset ids of the brief's pictures. A model that names a
 * logo by its token name (`partner-agro-renkli-light`) or file path (`logos/x.svg`) made Wecra
 * answer "Varlık okunamadı (404)" and refuse the whole operation (2026-11-30, Partner Agro: every
 * variant ended as a white canvas with a few headlines). Here a logo's name or path becomes its
 * asset id; an id that is none of the brief's pictures is dropped from that one layer (the layer
 * stays, without the picture) and reported, so the rest of the design is still applied.
 */
import type { BrandContext } from "../brand.ts";
import type { WecraPicture } from "./prompt.ts";

export interface PictureIdIndex {
  /** Allowed asset ids. */
  ids: ReadonlySet<string>;
  /** Lower-cased alias (logo name, `/brand/…` path, file path, file name) -> asset id. */
  aliases: ReadonlyMap<string, string>;
}

const base = (p: string) => p.split("/").pop() ?? p;
const stem = (p: string) => base(p).replace(/\.[a-z0-9]+$/i, "");

/** The brief's pictures plus every name the brand's logos and images go by. */
export function pictureIdIndex(
  pictures: readonly WecraPicture[],
  brand?: Pick<BrandContext, "logos" | "images" | "fileAssets"> | null,
): PictureIdIndex {
  const ids = new Set(pictures.map((p) => p.assetId));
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
  return { ids, aliases };
}

const IMAGE_TOOLS = new Set(["create_nodes", "update_nodes", "place_image"]);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * One operation's picture ids made real (see the top). `drop`: a `place_image` whose picture is
 * unknown (nothing to place); `problems`: what was changed, for the next pass and the log.
 */
export function resolveOperationPictures(
  tool: string,
  args: Record<string, unknown>,
  index: PictureIdIndex,
): { args: Record<string, unknown>; drop: boolean; problems: string[] } {
  if (!IMAGE_TOOLS.has(tool)) return { args, drop: false, problems: [] };
  const problems: string[] = [];
  const resolve = (raw: string): string | null => {
    if (index.ids.has(raw)) return raw;
    return index.aliases.get(raw.trim().toLowerCase()) ?? null;
  };
  const visit = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(visit);
    if (!isRecord(value)) return value;
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) {
      if (key === "image" && isRecord(v) && typeof v.assetId === "string") {
        const id = resolve(v.assetId);
        if (id) out.image = { ...v, assetId: id };
        else
          problems.push(
            `${tool}: "${v.assetId.slice(0, 80)}" is not a picture of the brief (use one of the listed assetIds); the layer was kept without it.`,
          );
        continue;
      }
      out[key] = visit(v);
    }
    return out;
  };
  if (tool === "place_image" && typeof args.assetId === "string") {
    const id = resolve(args.assetId);
    if (!id) {
      problems.push(
        `place_image: "${args.assetId.slice(0, 80)}" is not a picture of the brief (use one of the listed assetIds); not placed.`,
      );
      return { args, drop: true, problems };
    }
    return { args: { ...args, assetId: id }, drop: false, problems };
  }
  return { args: visit(args) as Record<string, unknown>, drop: false, problems };
}

/** A list of operations made real; dropped ones left out. */
export function resolvePictureIds<T extends { tool: string; args: Record<string, unknown> }>(
  operations: readonly T[],
  index: PictureIdIndex,
): { operations: T[]; problems: string[] } {
  const out: T[] = [];
  const problems: string[] = [];
  for (const op of operations) {
    const r = resolveOperationPictures(op.tool, op.args ?? {}, index);
    problems.push(...r.problems);
    if (!r.drop) out.push({ ...op, args: r.args });
  }
  return { operations: out, problems };
}
