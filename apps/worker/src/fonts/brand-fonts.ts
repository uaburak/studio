/**
 * Brand fonts used BY NAME (system fonts), on every worker the same (bulut worker'ı, 2026-12-04).
 *
 * A brand's font comes either as a file (`tokens.font.<role>.files` + `tokens.fileAssets`: brand
 * assets, served to Chromium under `/brand/fonts/…` on the Mac and in the cloud alike) or by
 * family name: a font installed on the owner's Mac (`system: true`, kit `source: "system"`, the
 * neutral default's Helvetica Neue). Chromium on the Mac finds those through CoreText; the cloud
 * container has none of them and used to draw such text with DejaVu Sans.
 *
 * So a family used by name travels as files of the brand:
 * - the Mac worker copies the installed family's files (user-installed fonts only; Apple's own
 *   fonts in /System stay on the Mac: their licence covers Apple hardware only) into the brand's
 *   media once, as `generated` font assets named `sistem-fontu--<family>--<file>` (mirror.ts);
 * - a font file the owner added to the kit under the same family counts too (the kit's
 *   "installed font + its file as the fallback" pair);
 * - the cloud worker installs those files into a fontconfig folder before it renders
 *   (cloud-fonts.ts), so Chromium finds the family by the same name, with the same CSS.
 */

import type { StudioApi } from "../api.ts";
import type { BrandContext, KitForDesign } from "../generate/brand.ts";

/** File name prefix of a mirrored system font in the brand's media. */
export const SYSTEM_FONT_ASSET_PREFIX = "sistem-fontu--";

/** Largest font file mirrored / installed (the API takes 5 MiB per font). */
export const MAX_FONT_FILE_BYTES = 5 * 1024 * 1024;

/** What runs once a brand context is built (loadBrandContext). Never throws. */
export interface BrandFontProvider {
  prepare(input: BrandFontInput): Promise<void>;
}

export interface BrandFontInput {
  api: StudioApi;
  brandId: string;
  context: BrandContext;
  /** The kit, when loadBrandContext read it already (brands without an approved profile). */
  kit: KitForDesign | null;
  signal?: AbortSignal | undefined;
}

/** `Gilroy Semi Bold` → `gilroy-semi-bold` (Turkish letters folded). */
export function systemFontSlug(family: string): string {
  const slug = family
    .replace(/ı/g, "i")
    .replace(/İ/g, "I")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/, "");
  return slug || "font";
}

/** `sistem-fontu--gilroy--Gilroy-Bold.otf`: the family's slug, then the installed file's name. */
export function systemFontAssetName(family: string, fileName: string): string {
  const base = fileName
    .split(/[\\/]/)
    .pop()
    ?.replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+/, "")
    .slice(-80);
  return `${SYSTEM_FONT_ASSET_PREFIX}${systemFontSlug(family)}--${base || "font"}`;
}

/** The prefix all mirrored files of one family share. */
export function systemFontAssetPrefix(family: string): string {
  return `${SYSTEM_FONT_ASSET_PREFIX}${systemFontSlug(family)}--`;
}

/**
 * Upload type of a font file: `.ttc` / `.otc` collections go as `font/ttf` / `font/otf` (the API
 * keeps the bytes as they are; fontconfig reads every face of a collection). Null: not a font.
 */
export function fontMimeFor(fileName: string): string | null {
  const ext = /\.([a-z0-9]+)$/i.exec(fileName)?.[1]?.toLowerCase();
  switch (ext) {
    case "ttf":
    case "ttc":
      return "font/ttf";
    case "otf":
    case "otc":
      return "font/otf";
    case "woff":
      return "font/woff";
    case "woff2":
      return "font/woff2";
    default:
      return null;
  }
}

/** Extension for a downloaded font, from its content type / first bytes. */
export function fontExtensionFor(contentType: string, bytes: Uint8Array): string {
  const magic = String.fromCharCode(...bytes.subarray(0, 4));
  if (magic === "ttcf") return ".ttc";
  if (magic === "wOF2") return ".woff2";
  if (magic === "wOFF") return ".woff";
  if (magic === "OTTO") return ".otf";
  const type = contentType.split(";")[0]?.trim().toLowerCase();
  if (type === "font/otf") return ".otf";
  if (type === "font/woff2") return ".woff2";
  if (type === "font/woff") return ".woff";
  return ".ttf";
}

/** Case- and space-insensitive family key. */
export function familyKey(family: string): string {
  return family.trim().replace(/\s+/g, " ").toLowerCase();
}

/** Run every provider in order (each one never throws). */
export function combineBrandFontProviders(
  ...providers: (BrandFontProvider | null | undefined)[]
): BrandFontProvider | undefined {
  const list = providers.filter((p): p is BrandFontProvider => Boolean(p));
  if (list.length === 0) return undefined;
  if (list.length === 1) return list[0];
  return {
    async prepare(input) {
      for (const p of list) await p.prepare(input);
    },
  };
}
