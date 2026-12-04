// Fonts for Wecra's text engine on the iPhone. The Mac's page gets them from its main process
// (`window.designer.fonts`: the installed fonts and the Google catalog; `window.studio.fonts.brand`:
// the brand's font files read from their own tables). The phone has no installed fonts to offer
// and no main process, so this page answers both bridges itself:
//
//   - the brand's font files (the brand kit's roles, files in the brand's media in the cloud): read
//     by the desktop's own code (post-editor/wecra/fonts.ts `loadBrandFonts`: `/api/assets/{id}/
//     content`, WOFF / WOFF2 decoded by font-files.ts), their faces from their own tables with the
//     same reader the Mac uses (main/sfnt.ts — pure functions), subset files of one face joined
//     into one font (`mergeSubsets`), kept in memory by face id;
//   - Wecra's bundled Inter (its own source: `defaultFontSource.read`);
//   - nothing else: a text in a family neither has is "missing" (drawn in Inter), and, as on the
//     Mac, no version is made from it (missing-fonts.ts, the save's facts).
//
// The face ids are `b:<sha1 of the bytes, 16 hex>#<collection index>` (the Mac's stand-in ids).
import type {
  BrandFontFileInput,
  BrandFontsResult,
  DesignerFontFace,
  DesignerFontIndex,
} from "../../../desktop/src/shared/fonts.ts";
import {
  basicLatinCoverage,
  mergeSubsets,
  type SfntFace,
  sfntFaces,
  sfntFlavor,
} from "../../../desktop/src/main/sfnt.ts";

const MAX_BRAND_FONT_BYTES = 50 * 1024 * 1024;
const MAX_BRAND_FONT_FILES = 64;

async function sha1Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-1", bytes as BufferSource);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Same face, other characters: subset files share the family and every style. */
const identity = (faces: readonly SfntFace[]) =>
  [
    faces[0]?.family.toLowerCase() ?? "",
    ...faces.map((f) => `${f.style.toLowerCase()}/${f.weight}/${f.italic ? 1 : 0}`).sort(),
  ].join("|");

interface Stored {
  key: string;
  sha: string;
  bytes: Uint8Array;
  faces: SfntFace[];
}

/** Face id → the font file's bytes. */
const files = new Map<string, Uint8Array>();
const listeners = new Set<() => void>();

/** What the brand's files hold (the Mac's DesignerFonts.brand, in memory). */
export async function readBrandFonts(input: readonly BrandFontFileInput[]): Promise<BrandFontsResult> {
  const result: BrandFontsResult = { faces: {}, merged: [], notes: [] };
  const stored: Stored[] = [];
  for (const file of input.slice(0, MAX_BRAND_FONT_FILES)) {
    const bytes = file.bytes;
    if (!sfntFlavor(bytes) || bytes.length > MAX_BRAND_FONT_BYTES) {
      result.notes.push(`${file.key}: font dosyası değil ya da çok büyük.`);
      result.faces[file.key] = [];
      continue;
    }
    stored.push({
      key: file.key,
      sha: (await sha1Hex(bytes)).slice(0, 16),
      bytes,
      faces: sfntFaces(bytes),
    });
  }
  const groups = new Map<string, Stored[]>();
  for (const s of stored) {
    const sig = s.faces.length ? identity(s.faces) : `file:${s.sha}`;
    groups.set(sig, [...(groups.get(sig) ?? []), s]);
  }
  for (const group of groups.values()) {
    const unique = [...new Map(group.map((s) => [s.sha, s])).values()];
    let final: { sha: string; bytes: Uint8Array; members: Stored[] }[] = unique.map((s) => ({
      sha: s.sha,
      bytes: s.bytes,
      members: group.filter((g) => g.sha === s.sha),
    }));
    if (unique.length > 1) {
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
        const sha = (
          await sha1Hex(new TextEncoder().encode(ordered.map((s) => s.sha).join("+")))
        ).slice(0, 16);
        final = [{ sha: `merged-${sha}`, bytes: merged.bytes, members: group }];
        result.merged.push({ keys: group.map((g) => g.key), family, added: merged.added });
      } else if (typeof merged === "string") {
        result.notes.push(
          `${family}: alt küme dosyaları birleştirilemedi (${merged}); yalnızca biri kullanılıyor.`,
        );
      }
    }
    for (const f of final) {
      const faces: DesignerFontFace[] = sfntFaces(f.bytes).map((face) => ({
        id: `b:${f.sha}#${face.collectionIndex}`,
        family: face.family,
        style: face.style,
        postscriptName: face.postscriptName,
        weight: face.weight,
        italic: face.italic,
        stretch: face.stretch,
        source: "user" as const,
        collectionIndex: face.collectionIndex,
        ...(face.variable ? { variable: true } : {}),
      }));
      for (const face of faces) files.set(face.id, f.bytes);
      for (const s of f.members) result.faces[s.key] = faces;
    }
  }
  return result;
}

/** Wecra's desktop font index: nothing installed on the phone, no Google catalog. */
async function list(): Promise<DesignerFontIndex> {
  return { version: 1, faces: [], google: [] };
}

async function read(id: string): Promise<Uint8Array> {
  const bytes = files.get(id);
  if (!bytes) throw new Error(`fonts: no face ${id}`);
  return bytes;
}

/** Installs `window.designer.fonts` and `window.studio.fonts` (before Wecra's modules run). */
export function installPhoneFonts(): void {
  const w = window as unknown as {
    designer?: Record<string, unknown>;
    studio?: Record<string, unknown>;
  };
  w.designer = {
    ...(w.designer ?? {}),
    fonts: {
      list,
      read,
      preview: async () => {
        throw new Error("fonts: önizleme yok");
      },
      onChanged(listener: () => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  };
  w.studio = { ...(w.studio ?? {}), fonts: { brand: readBrandFonts } };
}

/** How many brand faces are held (tests). */
export const heldFaces = () => files.size;
