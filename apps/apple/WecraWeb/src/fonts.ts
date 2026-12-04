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
//   - the Google Fonts catalog and its files, as the Mac's main process has them (Wecra's
//     googleFonts.ts, with its pure parts `@shared/fonts/google`): the catalog of
//     `fonts.google.com/metadata/fonts`, a family's METADATA.pb → `pickFile` → its TTF from the
//     google/fonts repository (Google's download list when the repository has no folder for it),
//     the picker's previews from css2. The page can't read those hosts itself (no CORS, and the
//     web view keeps nothing between launches), so it asks the app: `/fonts-net/<host>/<path>`,
//     fetched and kept on disk by WecraFontNet.swift (offline afterwards, as on the Mac). Same
//     catalog, same face ids (`g:…`), same bytes: a post set in a Google family on the Mac draws
//     in it on the phone;
//   - nothing else: a text in a family none has is "missing" (drawn in Inter), and, as on the
//     Mac, no version is made from it (missing-fonts.ts, the save's facts).
//
// The brand's face ids are `b:<sha1 of the bytes, 16 hex>#<collection index>` (the Mac's stand-in ids).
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
import {
  CATALOG_URL,
  DOWNLOAD_LIST,
  type FamilyFiles,
  familyDir,
  googleStyleName,
  isSfnt,
  LICENSE_DIRS,
  metadataUrl,
  PREVIEW_CSS,
  parseCatalog,
  parseGoogleFaceId,
  parseMetadataPb,
  pickFile,
  repoFileUrl,
} from "@shared/fonts/google";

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

// ---- Google Fonts (through the app: WecraFontNet.swift) ---------------------------------------

const GOOGLE_TIMEOUT_MS = 30_000;
const CATALOG_RETRY_MS = 60_000;

/** A Google address as the page asks the app for it (`/fonts-net/<host>/<path>?…`). */
export function viaApp(url: string): string {
  const u = new URL(url);
  return `/fonts-net/${u.host}${u.pathname}${u.search}`;
}

async function google(url: string): Promise<Response> {
  const signal =
    typeof AbortSignal !== "undefined" && "timeout" in AbortSignal
      ? AbortSignal.timeout(GOOGLE_TIMEOUT_MS)
      : undefined;
  return fetch(viaApp(url), { signal });
}

let catalog: DesignerFontIndex["google"] | null = null;
let catalogLoad: Promise<DesignerFontIndex["google"]> | null = null;
let catalogRetry = false;

async function fetchCatalog(): Promise<DesignerFontIndex["google"]> {
  const res = await google(CATALOG_URL);
  if (!res.ok) throw new Error(`google fonts: catalog ${res.status}`);
  const families = parseCatalog(await res.text());
  if (!families.length) throw new Error("google fonts: empty catalog");
  return families as DesignerFontIndex["google"];
}

const changed = () => {
  for (const l of listeners) l();
};

/** The catalog (kept by the app; offline with none kept: empty, asked again a minute later). */
function googleCatalog(): Promise<DesignerFontIndex["google"]> {
  if (catalog) return Promise.resolve(catalog);
  catalogLoad ??= fetchCatalog().then(
    (families) => (catalog = families),
    () => {
      catalogLoad = null;
      if (!catalogRetry) {
        catalogRetry = true;
        setTimeout(() => {
          catalogRetry = false;
          void fetchCatalog().then((families) => {
            if (catalog) return;
            catalog = families;
            changed();
          }, () => {});
        }, CATALOG_RETRY_MS);
      }
      return [];
    },
  );
  return catalogLoad;
}

const familyFilesMemo = new Map<string, Promise<FamilyFiles | null>>();
const googleReads = new Map<string, Promise<Uint8Array>>();

/** Where a family is in the repository and its files (METADATA.pb). */
function familyFiles(family: string): Promise<FamilyFiles | null> {
  const dir = familyDir(family);
  let p = familyFilesMemo.get(dir);
  if (!p) {
    p = (async () => {
      for (const license of LICENSE_DIRS) {
        const res = await google(metadataUrl(license, dir)).catch(() => null);
        if (!res?.ok) continue;
        const fonts = parseMetadataPb(await res.text());
        if (fonts.length) return { license, dir, fonts };
      }
      return null;
    })();
    familyFilesMemo.set(dir, p);
    void p.then(
      (v) => v ?? familyFilesMemo.delete(dir),
      () => familyFilesMemo.delete(dir),
    );
  }
  return p;
}

/** Google's download list's file for a style (no folder in the repository), as main does. */
async function fromDownloadList(
  family: string,
  weight: number,
  italic: boolean,
  variable: boolean,
): Promise<Uint8Array | null> {
  const res = await google(DOWNLOAD_LIST + encodeURIComponent(family));
  if (!res.ok) return null;
  const text = await res.text();
  const data = JSON.parse(text.slice(text.indexOf("{"))) as {
    manifest?: { fileRefs?: { filename: string; url: string }[] };
  };
  const refs = data.manifest?.fileRefs ?? [];
  const isItalic = (n: string) => /italic/i.test(n.replace(/^static\//, ""));
  let ref = variable
    ? refs.find((r) => r.filename.includes("VariableFont") && isItalic(r.filename) === italic)
    : undefined;
  if (!ref) {
    const want = googleStyleName(weight, italic).replace(/\s/g, "").toLowerCase();
    ref = refs.find(
      (r) =>
        /\.(ttf|otf)$/i.test(r.filename) &&
        r.filename
          .replace(/^.*-/, "")
          .replace(/\.\w+$/, "")
          .toLowerCase() === want,
    );
  }
  if (!ref) return null;
  const file = await google(ref.url);
  if (!file.ok) return null;
  const bytes = new Uint8Array(await file.arrayBuffer());
  return isSfnt(bytes) ? bytes : null;
}

/** A Google face's file (`g:…`): the repository's TTF, else the download list's. */
export function readGoogle(id: string): Promise<Uint8Array> {
  const face = parseGoogleFaceId(id);
  if (!face) return Promise.reject(new Error(`google fonts: bad id ${id}`));
  let p = googleReads.get(id);
  if (!p) {
    p = (async () => {
      const files = await familyFiles(face.family).catch(() => null);
      const file = files ? pickFile(files.fonts, face.weight, face.italic) : null;
      if (files && file) {
        const res = await google(repoFileUrl(files, file.filename)).catch(() => null);
        if (res?.ok) {
          const bytes = new Uint8Array(await res.arrayBuffer());
          if (isSfnt(bytes)) return bytes;
        }
      }
      const alt = await fromDownloadList(face.family, face.weight, face.italic, face.variable).catch(
        () => null,
      );
      if (!alt) {
        throw new Error(`google fonts: no file for ${face.family} ${googleStyleName(face.weight, face.italic)}`);
      }
      return alt;
    })();
    googleReads.set(id, p);
    p.catch(() => googleReads.delete(id));
  }
  return p;
}

/** The picker's row font: css2 subset to `text` (TrueType to the app's plain client name). */
async function googlePreview(family: string, text: string): Promise<Uint8Array> {
  const css = await google(
    `${PREVIEW_CSS}?family=${encodeURIComponent(family)}&text=${encodeURIComponent(text)}`,
  );
  if (!css.ok) throw new Error(`google fonts: preview ${css.status}`);
  const url = /url\((https:[^)]+)\)/.exec(await css.text())?.[1];
  if (!url) throw new Error("google fonts: no preview");
  const res = await google(url);
  if (!res.ok) throw new Error(`google fonts: preview ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (!isSfnt(bytes)) throw new Error("google fonts: preview not a font");
  return bytes;
}

/** Wecra's desktop font index: nothing installed on the phone; the Google catalog. */
async function list(): Promise<DesignerFontIndex> {
  return { version: 1, faces: [], google: await googleCatalog() };
}

async function read(id: string): Promise<Uint8Array> {
  if (id.startsWith("g:")) return readGoogle(id);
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
      preview: googlePreview,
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
