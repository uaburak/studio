/// <reference types="vite/client" />
// Wecra's font service in Studio's main process — what `window.designer.fonts` answers in the post
// editor and the hidden canvas runner, so Wecra's text engine gets the same fonts and the same
// bytes as in Wecra itself:
//
//   - the installed fonts, from Wecra's own main-process service, vendored with the editor
//     (scripts/vendor-wecra.mjs: src/main/fonts.ts, googleFonts.ts): every font folder scanned by
//     file — downloaded system fonts (/System/Library/AssetsV2) too —, each file's faces read from
//     its `name` / `OS/2` / `fvar` tables (a variable font: its named instances), a collection's
//     face sliced out when read, the folders watched (`designer-fonts:changed`);
//   - the Google Fonts catalog (Wecra's googleFonts.ts): every family listed, a face's file
//     downloaded by this process on first use and kept (offline afterwards) — the Noto fallback
//     families the engine draws missing characters with come from there;
//   - the brand's font files (`brand`): kept by content hash in userData/fonts/brand, their faces
//     read from their own tables (Wecra's `parseFile`, as Wecra's uploaded fonts), subset files of
//     one face (latin + latin-ext) joined into one font first (sfnt.ts `mergeSubsets`).
//
// Without the vendored service (a copy vendored before it was added) the installed fonts come
// from AppKit (fonts.ts) and the brand's files are read with sfnt.ts: no Google Fonts then.
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  BrandFontFileInput,
  BrandFontsResult,
  DesignerFontFace,
  DesignerFontIndex,
  InstalledFonts,
} from "../shared/fonts.ts";
import { basicLatinCoverage, mergeSubsets, type SfntFace, sfntFaces, sfntFlavor } from "./sfnt.ts";

/** The vendored service's functions Studio calls (Wecra's src/main/fonts.ts). */
export interface WecraMainFonts {
  fontIndex(): Promise<DesignerFontIndex>;
  readFont(id: string): Promise<Uint8Array>;
  warmFontIndex(): void;
  watchFonts(changed: (version: number) => void): () => void;
  parseFile(path: string, source: "system" | "user"): Promise<DesignerFontFace[]>;
}

/** … and of its googleFonts.ts. */
export interface WecraGoogleFonts {
  googlePreview(family: string, text: string): Promise<Uint8Array>;
}

export interface WecraFontModules {
  fonts: WecraMainFonts;
  google: WecraGoogleFonts;
}

const VENDORED_FONTS = "../renderer/vendor/wecra-editor/src/main/fonts.ts";
const VENDORED_GOOGLE = "../renderer/vendor/wecra-editor/src/main/googleFonts.ts";
// Empty when the copy has no main-process service (the build then bundles nothing for it).
const vendored = import.meta.glob([
  "../renderer/vendor/wecra-editor/src/main/fonts.ts",
  "../renderer/vendor/wecra-editor/src/main/googleFonts.ts",
]);

/** Wecra's vendored font service, or null when this copy doesn't have it. */
export async function loadWecraFonts(): Promise<WecraFontModules | null> {
  const fonts = vendored[VENDORED_FONTS];
  const google = vendored[VENDORED_GOOGLE];
  if (!fonts || !google) return null;
  const [f, g] = await Promise.all([fonts(), google()]);
  return { fonts: f as WecraMainFonts, google: g as WecraGoogleFonts };
}

/** The installed fonts through AppKit (fonts.ts), when Wecra's service isn't vendored. */
export interface AppKitFonts {
  list(): Promise<InstalledFonts>;
  read(postscriptName: string): Promise<Uint8Array | null>;
}

export interface DesignerFontsDeps {
  /** Wecra's service (null: the AppKit stand-in). */
  wecra: Promise<WecraFontModules | null>;
  /** Where the brand's files are kept (userData/fonts/brand). */
  brandDir: string;
  appkit: AppKitFonts;
  log?: (message: string) => void;
}

/** A brand file larger than this is no font (Wecra's limit for uploaded fonts). */
export const MAX_BRAND_FONT_BYTES = 50 * 1024 * 1024;
/** Files one brand call takes. */
export const MAX_BRAND_FONT_FILES = 64;

const sha1 = (b: Uint8Array) => createHash("sha1").update(b).digest("hex");

async function exists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).size > 0;
  } catch {
    return false;
  }
}

/** Written whole or not at all (two windows may keep the same file at once). */
async function writeOnce(path: string, bytes: Uint8Array): Promise<void> {
  if (await exists(path)) return;
  const tmp = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  await writeFile(tmp, bytes);
  await rename(tmp, path);
}

/** Same face, other characters: subset files share the family and every style. */
const identity = (faces: readonly SfntFace[]) =>
  [
    faces[0]?.family.toLowerCase() ?? "",
    ...faces.map((f) => `${f.style.toLowerCase()}/${f.weight}/${f.italic ? 1 : 0}`).sort(),
  ].join("|");

interface StoredFile {
  key: string;
  sha: string;
  path: string;
  bytes: Uint8Array;
  faces: SfntFace[];
}

export class DesignerFonts {
  /** Brand faces' files by face id (read whole: single fonts). */
  private readonly brandFiles = new Map<string, string>();

  constructor(private readonly deps: DesignerFontsDeps) {}

  /** Which service answers (for the logs). */
  async service(): Promise<"wecra" | "appkit"> {
    return (await this.deps.wecra) ? "wecra" : "appkit";
  }

  /** Builds the index ahead of the first editor (Wecra: its cached scan, the catalog). */
  async warm(): Promise<void> {
    const wecra = await this.deps.wecra;
    wecra?.fonts.warmFontIndex();
  }

  async list(): Promise<DesignerFontIndex> {
    const wecra = await this.deps.wecra;
    if (wecra) return { ...(await wecra.fonts.fontIndex()), service: "wecra" };
    const installed = await this.deps.appkit.list();
    const faces: DesignerFontFace[] = installed.families.flatMap((family) =>
      family.styles.map((s) => ({
        id: `ps:${s.postscriptName}`,
        family: family.family,
        style: s.name,
        postscriptName: s.postscriptName,
        weight: s.weight,
        italic: s.italic,
        source: "system" as const,
        collectionIndex: 0,
      })),
    );
    return { version: 1, faces, google: [], service: "appkit" };
  }

  async read(id: string): Promise<Uint8Array> {
    const brand = this.brandFiles.get(id);
    if (brand) return new Uint8Array(await readFile(brand));
    const wecra = await this.deps.wecra;
    if (wecra) return wecra.fonts.readFont(id);
    if (id.startsWith("ps:")) {
      const bytes = await this.deps.appkit.read(id.slice(3));
      if (bytes) return bytes;
    }
    throw new Error(`fonts: no face ${id}`);
  }

  async preview(family: string, text: string): Promise<Uint8Array> {
    const wecra = await this.deps.wecra;
    if (!wecra) throw new Error("fonts: no previews without Wecra's font service");
    return wecra.google.googlePreview(family, text);
  }

  /** Watches the font folders (and the Google catalog): `changed` when the faces differ. */
  async watch(changed: () => void): Promise<() => void> {
    const wecra = await this.deps.wecra;
    return wecra ? wecra.fonts.watchFonts(() => changed()) : () => {};
  }

  /** The brand's font files' faces (see the top). */
  async brand(files: readonly BrandFontFileInput[]): Promise<BrandFontsResult> {
    const result: BrandFontsResult = { faces: {}, merged: [], notes: [] };
    await mkdir(this.deps.brandDir, { recursive: true });
    const stored: StoredFile[] = [];
    for (const file of files.slice(0, MAX_BRAND_FONT_FILES)) {
      const bytes = file.bytes instanceof Uint8Array ? file.bytes : new Uint8Array(file.bytes);
      const flavor = sfntFlavor(bytes);
      if (!flavor || bytes.length > MAX_BRAND_FONT_BYTES) {
        result.notes.push(`${file.key}: font dosyası değil ya da çok büyük.`);
        result.faces[file.key] = [];
        continue;
      }
      const sha = sha1(bytes).slice(0, 16);
      const path = join(this.deps.brandDir, `${sha}.${flavor}`);
      await writeOnce(path, bytes);
      stored.push({ key: file.key, sha, path, bytes, faces: sfntFaces(bytes) });
    }
    // Subset files of one face, in their order.
    const groups = new Map<string, StoredFile[]>();
    for (const s of stored) {
      const sig = s.faces.length ? identity(s.faces) : `file:${s.sha}`;
      groups.set(sig, [...(groups.get(sig) ?? []), s]);
    }
    for (const group of groups.values()) {
      const unique = [...new Map(group.map((s) => [s.sha, s])).values()];
      let final: { path: string; bytes: Uint8Array; files: StoredFile[] }[] = unique.map((s) => ({
        path: s.path,
        bytes: s.bytes,
        files: group.filter((g) => g.sha === s.sha),
      }));
      if (unique.length > 1) {
        // The file with most of Basic Latin is the base; the others add their characters.
        const ordered = [...unique].sort(
          (a, b) => basicLatinCoverage(b.bytes) - basicLatinCoverage(a.bytes),
        );
        const family = unique[0]?.faces[0]?.family ?? "";
        let merged: ReturnType<typeof mergeSubsets>;
        try {
          merged = mergeSubsets(ordered.map((s) => s.bytes));
        } catch (error) {
          merged = (error as Error).message;
        }
        if (merged && typeof merged === "object") {
          const sha = sha1(new TextEncoder().encode(ordered.map((s) => s.sha).join("+"))).slice(
            0,
            16,
          );
          const path = join(this.deps.brandDir, `merged-${sha}.ttf`);
          await writeOnce(path, merged.bytes);
          final = [{ path, bytes: merged.bytes, files: group }];
          result.merged.push({ keys: group.map((g) => g.key), family, added: merged.added });
        } else if (typeof merged === "string") {
          result.notes.push(
            `${family}: alt küme dosyaları birleştirilemedi (${merged}); yalnızca biri kullanılıyor.`,
          );
        }
      }
      for (const f of final) {
        const faces = await this.parse(f.path, f.bytes);
        for (const face of faces) this.brandFiles.set(face.id, f.path);
        for (const s of f.files) result.faces[s.key] = faces;
      }
    }
    return result;
  }

  /** A brand file's faces: Wecra's parser (its uploaded fonts'), else sfnt.ts. */
  private async parse(path: string, bytes: Uint8Array): Promise<DesignerFontFace[]> {
    const wecra = await this.deps.wecra;
    if (wecra) {
      try {
        return await wecra.fonts.parseFile(path, "user");
      } catch (error) {
        this.deps.log?.(`fonts: ${path} unreadable by Wecra's parser: ${(error as Error).message}`);
      }
    }
    const sha = path.replace(/^.*\//, "").replace(/\.\w+$/, "");
    return sfntFaces(bytes).map((f) => ({
      id: `b:${sha}#${f.collectionIndex}`,
      family: f.family,
      style: f.style,
      postscriptName: f.postscriptName,
      weight: f.weight,
      italic: f.italic,
      stretch: f.stretch,
      source: "user" as const,
      collectionIndex: f.collectionIndex,
      ...(f.variable ? { variable: true } : {}),
    }));
  }
}

/** Plain arguments of `designer-fonts:*` (main checks what a page sends). */
export function textArg(value: unknown, max: number): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= max ? value : null;
}

/** `designer-fonts:brand`'s files: at most MAX_BRAND_FONT_FILES `{key, bytes}`. */
export function brandFilesArg(value: unknown): BrandFontFileInput[] {
  if (!Array.isArray(value)) return [];
  const out: BrandFontFileInput[] = [];
  for (const item of value.slice(0, MAX_BRAND_FONT_FILES)) {
    const key = textArg((item as { key?: unknown })?.key, 200);
    const bytes = (item as { bytes?: unknown })?.bytes;
    if (key && bytes instanceof Uint8Array) out.push({ key, bytes });
  }
  return out;
}
