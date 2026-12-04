// Where Wecra's text engine gets its fonts in Studio (Wecra's FontSource), as in Wecra itself plus
// the brand's files:
//
//   - Wecra's own source (engine/fonts.ts `defaultFontSource`): its bundled Inter and the desktop
//     app's font index, `window.designer.fonts` — Studio's main process runs Wecra's main-process
//     font service (src/main/designer-fonts.ts): the fonts installed on this Mac listed from their
//     files (variable fonts with every named instance, downloaded system fonts too, refreshed when a
//     font is installed or removed), and the whole Google Fonts catalog, a family's file downloaded
//     on first use — the Noto families the engine draws missing characters with among them;
//   - the brand's font files, as Wecra's uploaded fonts: their bytes (WOFF / WOFF2 decoded to the
//     sfnt they wrap: font-files.ts) go to the main process (`studio.fonts.brand`), which reads each
//     file's faces from its own `name` / `OS/2` / `fvar` tables — family, style, weight, a variable
//     font's named instances — and joins subset files of one face (`latin` + `latin-ext`) into one
//     font first, so Turkish ğ ş ı İ draw in the brand's font too.
//
// A role's family in the kit is the name documents use (brand.css declares the files under it):
// when the files' own family is another, their faces are listed under both names.
//
// A text whose family is none of these draws in Inter and Wecra's Design panel says "Missing
// fonts", as in Wecra (the post can't become a version then: missing-fonts.ts).
//
// Which wins when the Mac has the brand's family installed too — as brand.css decides for the
// worker's render (design-kit `fontFaces` / `fontStack`): a role marked `system` (the brand says
// "the installed font") uses the installed family, its files only stand in on a Mac without it;
// any other role's files are the family (brand.css declares them under the family's own name, and
// an @font-face beats a local font of the same name), so the installed faces of it are left out.
// The Google catalog's family of the same name is left out either way (Wecra's `mergeFaces`).

import { resolveFontFile } from "@studio/design-kit/brand";
import {
  defaultFontSource,
  desktopFonts,
  type FontFaceInfo,
  type FontSource,
  fonts,
  type GoogleFamilyEntry,
  mergeFaces,
} from "@/engine/fonts";
import type { BrandFontsResult } from "../../../../shared/fonts.ts";
import type { RenderKit } from "../model/brand-kit.ts";
import { assetContentUrl } from "../model/brand-kit.ts";
import { toSfnt } from "./font-files.ts";

type Kit = Pick<RenderKit, "tokens" | "files">;

/** The font files the engine can take (WOFF / WOFF2 are decoded first). */
const FONT_FILE = /\.(ttf|otf|woff2?)$/i;

/** A font role of the kit and its files (asset ids, in the kit's order). */
export interface BrandRole {
  family: string;
  /** The installed family wins (its files only stand in). */
  system: boolean;
  assets: string[];
}

/** The kit's font roles with the asset ids of their font files. */
export function brandRoles(kit: Kit): BrandRole[] {
  return Object.values(kit.tokens.font).map((role) => ({
    family: role.family,
    system: role.system === true,
    assets: [
      ...new Set(
        (role.files ?? []).flatMap((file) => {
          const path = resolveFontFile(file, role).path;
          const id = kit.files[path];
          return id && FONT_FILE.test(path) ? [id] : [];
        }),
      ),
    ],
  }));
}

const STYLE_NAMES: [number, string][] = [
  [100, "Thin"],
  [200, "Extra Light"],
  [300, "Light"],
  [400, "Regular"],
  [500, "Medium"],
  [600, "Semi Bold"],
  [700, "Bold"],
  [800, "Extra Bold"],
  [900, "Black"],
];

/** Wecra's style name of a weight and slant ("Semi Bold Italic"). */
export function styleName(weight: number, italic: boolean): string {
  const base = STYLE_NAMES.reduce((best, s) =>
    Math.abs(s[0] - weight) < Math.abs(best[0] - weight) ? s : best,
  )[1];
  if (!italic) return base;
  return base === "Regular" ? "Italic" : `${base} Italic`;
}

const norm = (s: string) => s.replace(/[\s_-]/g, "").toLowerCase();
const lower = (f: { family: string }) => f.family.toLowerCase();

/**
 * A face of a file whose own family isn't the role's, under the role's family: its style named
 * from what the file's family adds ("Gilroy ExtraBold" Regular → "Gilroy" ExtraBold), else its
 * own; two such faces with one style name and other weights get Wecra's weight names.
 */
function aliasFaces(family: string, own: readonly FontFaceInfo[]): FontFaceInfo[] {
  const out: FontFaceInfo[] = [];
  const prefix = `${family.toLowerCase()} `;
  for (const f of own) {
    if (lower(f) === family.toLowerCase()) continue;
    let style = f.style;
    if (lower(f).startsWith(prefix)) {
      const extra = f.family.slice(prefix.length).trim();
      style = /^regular$/i.test(f.style)
        ? extra
        : /^italic$/i.test(f.style)
          ? `${extra} Italic`
          : `${extra} ${f.style}`;
    }
    const clash = out.find(
      (o) => norm(o.style) === norm(style) && (o.weight !== f.weight || o.italic !== f.italic),
    );
    if (clash) style = styleName(f.weight, f.italic);
    out.push({ ...f, family, style });
  }
  return out;
}

/** A role's faces: the files' own, and those under the role's family (aliasFaces). */
export interface RoleFaces {
  family: string;
  system: boolean;
  own: FontFaceInfo[];
  alias: FontFaceInfo[];
}

/** What main read from the brand's files, by role. */
export function roleFaces(
  roles: readonly BrandRole[],
  brand: BrandFontsResult | null,
): RoleFaces[] {
  return roles.map((role) => {
    const seen = new Set<string>();
    const own: FontFaceInfo[] = [];
    for (const id of role.assets)
      for (const f of brand?.faces[id] ?? []) {
        const key = `${f.id}\n${f.family}\n${norm(f.style)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        own.push({ ...f, source: "user", postscriptName: f.postscriptName ?? "" });
      }
    return { family: role.family, system: role.system, own, alias: aliasFaces(role.family, own) };
  });
}

/**
 * The installed faces and the brand's, by brand.css's rule (see the top): a `system` role's
 * family is the installed one when it is there (its files stand in otherwise); any other role's
 * files are the family, the installed faces of it are left out.
 */
export function precedence(
  installed: readonly FontFaceInfo[],
  roles: readonly RoleFaces[],
): FontFaceInfo[] {
  const have = new Set(installed.map(lower));
  const drop = new Set<string>();
  const add: FontFaceInfo[] = [];
  for (const r of roles) {
    const faces = [...r.own, ...r.alias];
    if (r.system) {
      // The installed family; the files (under names the Mac doesn't have) stand in.
      if (have.has(r.family.toLowerCase())) add.push(...r.own.filter((f) => !have.has(lower(f))));
      else add.push(...faces.filter((f) => !have.has(lower(f))));
      continue;
    }
    for (const f of faces) drop.add(lower(f));
    add.push(...faces);
  }
  const seen = new Set<string>();
  const unique = add.filter((f) => {
    const key = `${f.id}\n${lower(f)}\n${norm(f.style)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return [...installed.filter((f) => !drop.has(lower(f))), ...unique];
}

/** The brand's files read by main, once per set of files in this page (failures asked again). */
const brandLoads = new Map<string, Promise<BrandFontsResult | null>>();

/** The brand's font files' faces (main reads them: `studio.fonts.brand`); null without a bridge. */
export function loadBrandFonts(assets: readonly string[]): Promise<BrandFontsResult | null> {
  const ids = [...new Set(assets)];
  const bridge = typeof window !== "undefined" ? window.studio?.fonts?.brand : undefined;
  if (!bridge || ids.length === 0) return Promise.resolve(null);
  const key = [...ids].sort().join("\n");
  let p = brandLoads.get(key);
  if (!p) {
    p = (async () => {
      const files = await Promise.all(
        ids.map(async (id) => {
          try {
            const res = await fetch(assetContentUrl(id));
            if (!res.ok) return null;
            // WOFF / WOFF2 as the sfnt they wrap (main and the engine read no other).
            return { key: id, bytes: await toSfnt(new Uint8Array(await res.arrayBuffer())) };
          } catch {
            return null;
          }
        }),
      );
      const result = await bridge(files.filter((f) => f !== null));
      for (const note of result.notes) console.warn(`[fonts] ${note}`);
      return result;
    })();
    p.catch(() => brandLoads.delete(key));
    brandLoads.set(key, p);
  }
  return p.catch(() => null);
}

/** Studio's font source for Wecra's engine: Wecra's own, with the brand's files (see the top). */
export function studioFontSource(kit: Kit | null): FontSource {
  const roles = kit ? brandRoles(kit) : [];
  return {
    async list() {
      let installed: FontFaceInfo[] = [];
      let google: GoogleFamilyEntry[] = [];
      // The brand's files are fetched while this Mac's fonts are listed (not one after the other).
      const brandFaces = loadBrandFonts(roles.flatMap((r) => r.assets));
      const desktop = desktopFonts();
      if (desktop) {
        try {
          const index = await desktop.list();
          installed = index.faces;
          google = index.google ?? [];
        } catch {
          // the bundled Inter and the brand's files still work
        }
      }
      const brand = await brandFaces;
      return mergeFaces(precedence(installed, roleFaces(roles, brand)), google);
    },
    // Inter from its bundled file; every other face (installed, Google, the brand's) from main.
    read: (face) => defaultFontSource.read(face),
  };
}

let watching = false;

/** Wecra's font service reads from Studio's source for this brand (before the editor opens). */
export function installStudioFonts(kit: Kit | null): void {
  fonts.setSource(studioFontSource(kit));
  // Wecra listens itself only with its default source: fonts installed or removed, the Google
  // catalog refreshed — the list is read again and the missing names asked again.
  if (!watching) {
    const desktop = desktopFonts();
    if (desktop?.onChanged) {
      watching = true;
      desktop.onChanged(() => fonts.refresh());
    }
  }
}
