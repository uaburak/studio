// Brand fonts for Wecra's text engine (E9), with Wecra's real engine (headless) and its Inter:
// WOFF (zlib per table) and WOFF2 (Google's decoder) files become the sfnt the engine reads; the
// main process (designer-fonts.ts, here with its own sfnt reader) reads each file's faces from the
// file itself — every named instance of a variable font — and joins latin + latin-ext subset files,
// so a brand whose fonts are web-font subsets draws Turkish letters in its own font; an installed
// family wins over the brand's file only when the brand says so (`system`); a text whose font is
// missing keeps the canvas as a draft but makes no version ("Eksik font: …").
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { deflateSync } from "node:zlib";
import type { WNode } from "@shared/agents/web/convert";
import type { ContentVersion } from "@studio/contract";
import type { CanvasFacts } from "@studio/design-kit/canvas";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { compress } from "woff2-encoder";
import { EditorController } from "@/editor/controller";
import { type DocumentSource, memoryDocumentSource } from "@/editor/documentSource";
import { pageFrames } from "@/editor/exporting";
import { EMPTY_DOCUMENT } from "@/editor/fixtures";
import { Engine } from "@/engine/Engine";
import { EngineStore } from "@/engine/EngineStore";
import { BUNDLED_FACES, type FontFaceInfo, fonts } from "@/engine/fonts";
import { DesignerFonts } from "../../src/main/designer-fonts.ts";
import { buildCmap, cmapMap, readTables, writeSfnt } from "../../src/main/sfnt.ts";
import { woff2ToSfnt as mainWoff2ToSfnt } from "../../src/main/woff2.ts";
import {
  BundleImages,
  encodeBundle,
} from "../../src/renderer/features/post-editor/wecra/bundle.ts";
import { slideFacts } from "../../src/renderer/features/post-editor/wecra/facts.ts";
import {
  fontFileFormat,
  toSfnt,
  woff2ToSfnt,
  woffToSfnt,
} from "../../src/renderer/features/post-editor/wecra/font-files.ts";
import {
  brandRoles,
  precedence,
  roleFaces,
  studioFontSource,
} from "../../src/renderer/features/post-editor/wecra/fonts.ts";
import {
  finishSlide,
  importSlides,
  slideSpec,
} from "../../src/renderer/features/post-editor/wecra/import.ts";
import {
  canvasMissingFonts,
  missingFamilies,
} from "../../src/renderer/features/post-editor/wecra/missing-fonts.ts";
import { WecraPostSession } from "../../src/renderer/features/post-editor/wecra/session.ts";
import { memoryDrafts } from "../../src/renderer/lib/bridge.ts";

// PNG encoding needs an OffscreenCanvas (the browser's): the engine's pixels, as raw bytes here.
vi.mock("@/editor/exporting", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/editor/exporting")>();
  return {
    ...original,
    encodePixels: async (p: { width: number; height: number }) =>
      new TextEncoder().encode(`png ${p.width}x${p.height}`),
  };
});

const INTER = new Uint8Array(
  readFileSync(
    resolve(
      import.meta.dirname,
      "../../src/renderer/vendor/wecra-editor/src/renderer/src/engine/fonts/InterVariable.ttf",
    ),
  ),
);

/** The sfnt's tables: tag → bytes. */
function sfntTables(bytes: Uint8Array): Map<string, Uint8Array> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Map<string, Uint8Array>();
  const n = view.getUint16(4);
  for (let i = 0; i < n; i++) {
    const at = 12 + i * 16;
    const tag = String.fromCharCode(...bytes.subarray(at, at + 4));
    const offset = view.getUint32(at + 8);
    const length = view.getUint32(at + 12);
    out.set(tag, bytes.subarray(offset, offset + length));
  }
  return out;
}

/** A WOFF 1.0 file of an sfnt (each table zlib-compressed when that is smaller). */
function toWoff(sfnt: Uint8Array): Uint8Array {
  const view = new DataView(sfnt.buffer, sfnt.byteOffset, sfnt.byteLength);
  const n = view.getUint16(4);
  const entries = [...sfntTables(sfnt)].map(([tag, data], i) => {
    const z = new Uint8Array(deflateSync(data));
    const at = 12 + i * 16;
    return {
      tag,
      checksum: view.getUint32(at + 4),
      orig: data,
      stored: z.byteLength < data.byteLength ? z : data,
    };
  });
  let size = 44 + n * 20;
  const offsets = entries.map((e) => {
    const o = size;
    size += (e.stored.byteLength + 3) & ~3;
    return o;
  });
  const out = new Uint8Array(size);
  const o = new DataView(out.buffer);
  out.set(new TextEncoder().encode("wOFF"), 0);
  o.setUint32(4, view.getUint32(0));
  o.setUint32(8, size);
  o.setUint16(12, n);
  entries.forEach((e, i) => {
    const at = 44 + i * 20;
    out.set(new TextEncoder().encode(e.tag), at);
    o.setUint32(at + 4, offsets[i] as number);
    o.setUint32(at + 8, e.stored.byteLength);
    o.setUint32(at + 12, e.orig.byteLength);
    o.setUint32(at + 16, e.checksum);
    out.set(e.stored, offsets[i] as number);
  });
  return out;
}

const INTER_ITALIC = new Uint8Array(
  readFileSync(
    resolve(
      import.meta.dirname,
      "../../src/renderer/vendor/wecra-editor/src/renderer/src/engine/fonts/InterVariable-Italic.ttf",
    ),
  ),
);

/** A brand kit: one role `family` whose files are `files` (path → asset id). */
function kit(
  files: Record<string, string>,
  o: { system?: boolean; family?: string; extra?: Record<string, unknown> } = {},
) {
  return {
    files,
    tokens: {
      font: {
        display: {
          family: o.family ?? "Brand Sans",
          ...(o.system ? { system: true } : {}),
          files: Object.keys(files),
        },
        ...(o.extra ?? {}),
      },
    },
  } as never;
}

/**
 * The main process's side (`studio.fonts.brand`, `window.designer.fonts`): Studio's font service
 * with its own sfnt reader (Wecra's main isn't loaded in the engine tests), no installed fonts.
 */
function useMain(installed: string[] = []) {
  const main = new DesignerFonts({
    wecra: Promise.resolve(null),
    brandDir: mkdtempSync(join(tmpdir(), "wecra-brand-fonts-")),
    appkit: {
      list: async () => ({
        families: installed.map((family) => ({
          family,
          styles: [
            { name: "Regular", postscriptName: `${family}-Regular`, weight: 400, italic: false },
          ],
        })),
        scannedAt: "2026-11-24T00:00:00.000Z",
        source: "appkit" as const,
      }),
      read: async () => INTER,
    },
  });
  vi.stubGlobal("studio", { fonts: { brand: (files: never) => main.brand(files) } });
  vi.stubGlobal("designer", {
    fonts: {
      list: () => main.list(),
      read: (id: string) => main.read(id),
      preview: async () => new Uint8Array(),
      onChanged: () => () => {},
    },
  });
  return main;
}

/** Asset id → bytes, as the API's `/api/assets/{id}/content`. */
function serve(assets: Record<string, Uint8Array>) {
  vi.stubGlobal("fetch", async (url: string) => {
    const id = /^\/api\/assets\/([^/]+)\/content$/.exec(url)?.[1];
    const bytes = id ? assets[decodeURIComponent(id)] : undefined;
    return bytes ? new Response(bytes as BodyInit) : new Response(null, { status: 404 });
  });
}

/** Inter with only the characters `keep` takes in its cmap (all its glyphs stay): a "subset". */
function subset(font: Uint8Array, keep: (cp: number) => boolean): Uint8Array {
  const tables = new Map<string, Uint8Array>();
  for (const [tag, r] of readTables(font))
    tables.set(tag, font.slice(r.offset, r.offset + r.length));
  tables.set("cmap", buildCmap(new Map([...cmapMap(font)].filter(([cp]) => keep(cp))), null));
  return writeSfnt(new DataView(font.buffer, font.byteOffset).getUint32(0), tables);
}
const LATIN = (cp: number) => cp <= 0xff || cp === 0x131;
const LATIN_EXT = (cp: number) => cp >= 0x100 && cp <= 0x24f && cp !== 0x131;

let woff2Inter: Uint8Array;
// WOFF2 compression is CPU-bound: under the whole repo's parallel test run it can take > 10 s.
beforeAll(async () => {
  woff2Inter = await compress(INTER);
}, 60_000);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("WOFF / WOFF2 brand files as sfnt (E9)", () => {
  it("tells the formats apart by their first bytes", () => {
    expect(fontFileFormat(INTER)).toBe("sfnt");
    expect(fontFileFormat(woff2Inter)).toBe("woff2");
    expect(fontFileFormat(toWoff(INTER))).toBe("woff");
    expect(fontFileFormat(new Uint8Array([1, 2]))).toBe("unknown");
  });

  it("writes a WOFF's tables back as the sfnt they were, byte for byte", async () => {
    const woff = toWoff(INTER);
    expect(woff.byteLength).toBeLessThan(INTER.byteLength);
    const sfnt = await woffToSfnt(woff);
    expect(fontFileFormat(sfnt)).toBe("sfnt");
    const before = sfntTables(INTER);
    const after = sfntTables(sfnt);
    expect([...after.keys()]).toEqual([...before.keys()].sort());
    for (const [tag, data] of before) expect(after.get(tag), tag).toEqual(data);
    await expect(woffToSfnt(woff.subarray(0, 60))).rejects.toThrow(/WOFF/);
  });

  it("decodes a WOFF2 (Google's decoder) to an sfnt with the font's tables and glyphs", async () => {
    const sfnt = await woff2ToSfnt(woff2Inter);
    expect(fontFileFormat(sfnt)).toBe("sfnt");
    const before = sfntTables(INTER);
    const after = sfntTables(sfnt);
    for (const tag of ["cmap", "glyf", "head", "hhea", "hmtx", "maxp", "name", "GSUB", "GPOS"])
      expect(after.has(tag), tag).toBe(before.has(tag));
    // maxp.numGlyphs
    const glyphs = (t: Uint8Array | undefined) => (t ? (t[4] ?? 0) * 256 + (t[5] ?? 0) : -1);
    expect(glyphs(after.get("maxp"))).toBe(glyphs(before.get("maxp")));
    expect(await toSfnt(INTER)).toBe(INTER);
  });

  it("in Electron, WOFF2 is decoded by the main process (the page's CSP refuses the decoder's glue)", async () => {
    // The main process's decoder (main/woff2.ts) gives the same sfnt as the in-page one.
    const sfnt = await mainWoff2ToSfnt(woff2Inter);
    expect(fontFileFormat(sfnt)).toBe("sfnt");
    expect([...sfntTables(sfnt).keys()]).toEqual([...sfntTables(INTER).keys()].sort());
    await expect(mainWoff2ToSfnt(INTER)).rejects.toThrow(/WOFF2 değil/);
    // The page asks the main process through `window.studio.fonts.woff2ToSfnt` when it has it.
    const viaMain = vi.fn(async (bytes: Uint8Array) => mainWoff2ToSfnt(bytes));
    vi.stubGlobal("window", { studio: { fonts: { woff2ToSfnt: viaMain } } });
    expect(fontFileFormat(await woff2ToSfnt(woff2Inter))).toBe("sfnt");
    expect(viaMain).toHaveBeenCalledTimes(1);
  });

  it("loads the brand's files as uploaded fonts: faces from the files, under the kit's family too", async () => {
    useMain();
    serve({ "w2-a": woff2Inter, "w1-a": toWoff(INTER_ITALIC) });
    // The kit says nothing of weights: the files do (a variable font: each named instance).
    const k = kit({ "fonts/Brand-Regular.woff2": "w2-a", "fonts/Brand-Italic.woff": "w1-a" });
    expect(brandRoles(k)).toEqual([
      { family: "Brand Sans", system: false, assets: ["w2-a", "w1-a"] },
    ]);
    const source = studioFontSource(k);
    const list = await source.list();
    const brand = (family: string) =>
      list.filter((f) => f.family === family).map((f) => [f.style, f.weight, f.italic]);
    // The files' own family, and the kit's (what documents name).
    expect(brand("Inter Variable")).toContainEqual(["Bold", 700, false]);
    expect(brand("Brand Sans")).toEqual(brand("Inter Variable"));
    expect(brand("Brand Sans")).toEqual(
      expect.arrayContaining([
        ["Thin", 100, false],
        ["Regular", 400, false],
        ["Bold", 700, false],
        ["Black", 900, false],
        ["Bold Italic", 700, true],
      ]),
    );
    expect(list.filter((f) => f.family === "Brand Sans").every((f) => f.source === "user")).toBe(
      true,
    );
    // Wecra's Inter stays (the brand has no family of that name).
    expect(list.some((f) => f.family === "Inter" && f.source === "bundled")).toBe(true);
    const bold = list.find((f) => f.family === "Brand Sans" && f.style === "Bold") as FontFaceInfo;
    expect(fontFileFormat(await source.read(bold))).toBe("sfnt");
  });

  it("lets an installed family win only for a `system` role (as brand.css)", () => {
    const f = (id: string, family: string, style = "Regular"): FontFaceInfo => ({
      id,
      family,
      style,
      weight: 400,
      italic: false,
      source: "system",
      collectionIndex: 0,
    });
    const installed = [f("i1", "Brand Sans"), f("i2", "Other")];
    const brand = {
      faces: { a: [{ ...f("b1", "Brand Sans Pro"), source: "user" as const }] },
      merged: [],
      notes: [],
    };
    const roles = (system: boolean) =>
      roleFaces([{ family: "Brand Sans", system, assets: ["a"] }], brand);
    // The file's own family is "Brand Sans Pro": its face is listed under both names.
    expect(roles(false)[0]?.alias.map((x) => [x.id, x.family, x.style])).toEqual([
      ["b1", "Brand Sans", "Pro"],
    ]);
    // Not system: the brand's files are the family; the installed faces of it are left out.
    expect(precedence(installed, roles(false)).map((x) => `${x.id} ${x.family}`)).toEqual([
      "i2 Other",
      "b1 Brand Sans Pro",
      "b1 Brand Sans",
    ]);
    // System: the installed family; the files only stand in where the Mac lacks the name.
    expect(precedence(installed, roles(true)).map((x) => `${x.id} ${x.family}`)).toEqual([
      "i1 Brand Sans",
      "i2 Other",
      "b1 Brand Sans Pro",
    ]);
    expect(precedence(installed.slice(1), roles(true)).map((x) => `${x.id} ${x.family}`)).toEqual([
      "i2 Other",
      "b1 Brand Sans Pro",
      "b1 Brand Sans",
    ]);
  });
});

// --- the engine ----------------------------------------------------------------------------------

const SIZE = { width: 1080, height: 1350 };

const slideTree = (family: string, chars = "Hasat bitti", weight = 400): WNode => ({
  kind: "box",
  i: 0,
  tag: "main",
  x: 0,
  y: 0,
  w: 1080,
  h: 1350,
  d: "block",
  pos: "relative",
  pad: [0, 0, 0, 0],
  bw: [0, 0, 0, 0],
  mar: [0, 0, 0, 0],
  rad: [0, 0, 0, 0],
  gap: [0, 0],
  sh: [],
  c: { bg: "#f4efe4" },
  children: [
    {
      kind: "text",
      chars,
      x: 80,
      y: 200,
      w: 700,
      h: 60,
      lines: 1,
      ci: 1,
      c: { fg: "#1d2a1b" },
      ts: { font: `${family}, sans-serif`, size: 48, weight, lh: 60, ls: 0, align: "left" },
      children: [],
    },
  ],
});

async function editorOn(source: DocumentSource, sessionID: number) {
  const engine = await Engine.create(null, { sessionID });
  expect(engine.load(await source.load())).toBe(0);
  engine.on("DOCUMENT_CHANGED", (e) =>
    source.onChanges(e.message, { kind: e.kind, label: e.label }),
  );
  return { ed: new EditorController(engine, new EngineStore(engine), source), engine };
}

/** A canvas version whose one slide has a text in `family`. */
async function textBundle(family: string): Promise<Uint8Array> {
  const images = new BundleImages();
  const source = memoryDocumentSource(structuredClone(EMPTY_DOCUMENT), { sessionID: 41, images });
  const { ed, engine } = await editorOn(source, 41);
  const { spec, fonts: families } = slideSpec(slideTree(family), () => null, 0);
  await importSlides(ed, [
    { index: 0, ...SIZE, spec: finishSlide(spec, 0, SIZE), fonts: families, missing: [] },
  ]);
  return encodeBundle(engine.encodeDocumentKiwi(), images, []);
}

const facts = (ed: EditorController) =>
  slideFacts(ed, pageFrames(ed)[0]?.ref as string) as CanvasFacts;

/** An editor on a slide of `tree`, its fonts in; the text's id. */
async function textEditor(sessionID: number, tree: WNode) {
  const source = memoryDocumentSource(structuredClone(EMPTY_DOCUMENT), {
    sessionID,
    images: new BundleImages(),
  });
  const { ed, engine } = await editorOn(source, sessionID);
  const { spec, fonts: families } = slideSpec(tree, () => null, 0);
  await importSlides(ed, [
    { index: 0, ...SIZE, spec: finishSlide(spec, 0, SIZE), fonts: families, missing: [] },
  ]);
  for (let i = 0; i < 4; i++) {
    await fonts.settled();
    engine.pump();
  }
  const text = facts(ed).nodes.find((n) => n.type === "text")?.id as string;
  return { ed, engine, text };
}

describe("the engine with the brand's web fonts (E9)", () => {
  it("draws a text in the brand's WOFF2 family (not the fallback)", async () => {
    useMain();
    serve({ "w2-b": woff2Inter });
    fonts.setSource(studioFontSource(kit({ "fonts/Brand-Regular.woff2": "w2-b" })));
    const { ed, engine, text } = await textEditor(42, slideTree("Brand Sans", "Hasat bitti", 700));
    const f = facts(ed);
    expect(f.nodes.find((n) => n.type === "text")?.text?.family).toBe("Brand Sans");
    expect(f.fonts.find((x) => x.family === "Brand Sans")?.missing).toBe(false);
    expect(missingFamilies([f])).toEqual([]);
    expect(canvasMissingFonts(ed)).toEqual([]);
    expect(engine.textLayout(text)?.missingFont).toBe(false);
  });

  it("draws Turkish letters of latin + latin-ext subset files in the brand's font", async () => {
    // Letters of the latin-ext file before spaces: the appended glyphs have no kerning pairs of
    // their own (the base's GPOS covers its glyphs), so a pair with one isn't kerned.
    const TEXT = "Ağ ır işçi Ş Ç ğ İ ölçü ş";
    const layout = async (
      assets: Record<string, Uint8Array>,
      files: Record<string, string>,
      session: number,
    ) => {
      useMain();
      serve(assets);
      fonts.setSource(studioFontSource(kit(files)));
      const { engine, text } = await textEditor(session, slideTree("Brand Sans", TEXT, 700));
      const l = engine.textLayout(text);
      if (!l) throw new Error("no layout");
      return l;
    };
    const lat = subset(INTER, LATIN);
    const latExt = subset(INTER, LATIN_EXT);
    expect(cmapMap(lat).has(0x11f)).toBe(false);
    // The whole font: what the merged subsets must draw like (Bold: the variable font's instance).
    const whole = await layout({ whole: INTER }, { "fonts/Inter.ttf": "whole" }, 44);
    const merged = await layout(
      { "lat-c": lat, "ext-c": latExt },
      { "fonts/Inter-latin-700.ttf": "lat-c", "fonts/Inter-latin-ext-700.ttf": "ext-c" },
      45,
    );
    expect(merged.missingFont).toBe(false);
    expect(merged.glyphs).toHaveLength(whole.glyphs.length);
    const numGlyphs = new DataView(INTER.buffer, INTER.byteOffset).getUint16(
      (readTables(INTER).get("maxp")?.offset ?? 0) + 4,
    );
    const ext = (c: string | undefined) => !!c?.trim() && !LATIN(c.codePointAt(0) ?? 0);
    merged.glyphs.forEach((g, i) => {
      const w = whole.glyphs[i] as (typeof whole.glyphs)[number];
      const ch = TEXT[g.firstCharacter] ?? "";
      const next = TEXT[g.firstCharacter + 1];
      // Every letter has a glyph of the brand's font (none from a fallback, none missing) …
      expect(g.glyphID, ch).toBeGreaterThan(0);
      if (ch.trim() && !LATIN(ch.codePointAt(0) ?? 0))
        expect(g.glyphID, ch).toBeGreaterThanOrEqual(numGlyphs);
      // … advancing as in the whole font (its Bold instance: the variations came along), but
      // for a kerned pair with an appended glyph.
      if (ext(next) || (ext(ch) && next !== " " && next !== undefined)) return;
      expect(Math.abs(g.advance - w.advance), ch).toBeLessThan(0.001);
    });
    // Only the latin file: the latin-ext letters aren't in the brand's font.
    const latinOnly = await layout({ "lat-d": lat }, { "fonts/Inter-latin-700.ttf": "lat-d" }, 46);
    const gi = latinOnly.glyphs.find((g) => TEXT[g.firstCharacter] === "ğ");
    expect(gi?.glyphID ?? 0).toBe(0);
  });

  it("keeps a canvas whose font is missing as a draft and makes no version", async () => {
    fonts.setSource({ list: async () => BUNDLED_FACES, read: async () => INTER });
    const bundle = await textBundle("Inter");
    const calls: string[] = [];
    const drafts = memoryDrafts();
    const session = new WecraPostSession({
      api: {
        assets: {
          upload: async () => {
            calls.push("upload");
            return { id: `a${calls.length}` } as never;
          },
          contentUrl: (id: string) => `/api/assets/${id}/content`,
        },
        jobs: { create: async () => ({}) as never },
        contents: {
          versions: {
            create: async () => {
              calls.push("version");
              return { id: "v3", version: 3 } as never;
            },
            get: async () => {
              throw new Error("no");
            },
          },
        },
      } as never,
      content: () => ({ id: "p1", brandId: "b1", type: "post", title: "Post" }),
      kit: () => ({ css: "", files: {} }),
      refresh: async () => {},
      drafts,
      draftMs: 0,
      fetchAsset: async () => bundle,
    });
    const v2 = {
      id: "v2",
      contentId: "p1",
      version: 2,
      origin: "manual_edit",
      contentHash: "0".repeat(64),
      slides: [{ html: "<main data-artboard></main>", ...SIZE, renderedAssetId: "r2" }],
      editorDocument: { kind: "wecra", assetId: "doc-2", format: 2 },
    } as unknown as ContentVersion;
    await session.open(v2);
    const { ed, engine } = await editorOn(session.source as DocumentSource, 43);
    await session.attach(ed);
    await fonts.settled();
    engine.pump();
    const text = facts(ed).nodes.find((n) => n.type === "text")?.id as string;
    engine.setProps([text], {
      fontName: { family: "Yok Sans", style: "Regular", postscript: "" },
    } as never);
    await fonts.settled();
    engine.pump();
    expect(canvasMissingFonts(ed)).toEqual(["Yok Sans"]);
    expect(session.getState().dirty).toBe(true);

    expect(await session.save()).toBe(false);
    expect(session.getState().saveError).toBe(
      "Eksik font: Yok Sans. Mac'e yükleyin ya da marka kitine ekleyin.",
    );
    expect(calls).toEqual([]);
    // The draft keeps the canvas as it is.
    expect(drafts.items.get("p1")).toMatchObject({ baseVersion: 2 });

    // With a font Wecra has, the version is made.
    engine.setProps([text], {
      fontName: { family: "Inter", style: "Bold", postscript: "" },
    } as never);
    await fonts.settled();
    engine.pump();
    expect(await session.save()).toBe(true);
    expect(calls).toContain("version");
  });
});
