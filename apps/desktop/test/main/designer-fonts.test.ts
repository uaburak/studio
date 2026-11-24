// Wecra's font service in Studio's main process (designer-fonts.ts): `window.designer.fonts` for
// the post editor and the canvas runner, and the brand's font files read from their own tables
// with subset files joined.
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  brandFilesArg,
  DesignerFonts,
  loadWecraFonts,
  textArg,
  type WecraFontModules,
} from "../../src/main/designer-fonts.ts";
import { isPostScriptNameArg } from "../../src/main/fonts.ts";
import { cmapMap } from "../../src/main/sfnt.ts";
import type { DesignerFontFace } from "../../src/shared/fonts.ts";
import { buildFont } from "./font-builder.ts";

const tmp = mkdtempSync(join(tmpdir(), "designer-fonts-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

// Wecra's main process reads Electron's userData (its caches); here a temporary folder.
vi.mock("electron", () => ({
  app: { getPath: () => join(tmp, "userData") },
  webContents: { getAllWebContents: () => [] },
  net: { fetch: () => Promise.reject(new Error("offline")) },
}));

const appkit = {
  list: async () => ({
    families: [
      {
        family: "Avenir Next",
        styles: [
          { name: "Demi Bold", postscriptName: "AvenirNext-DemiBold", weight: 600, italic: false },
        ],
      },
    ],
    scannedAt: "2026-11-24T00:00:00.000Z",
    source: "appkit" as const,
  }),
  read: async (ps: string) => (ps === "AvenirNext-DemiBold" ? new Uint8Array([1, 2, 3]) : null),
};

const face = (id: string, family: string): DesignerFontFace => ({
  id,
  family,
  style: "Regular",
  weight: 400,
  italic: false,
  source: "system",
  collectionIndex: 0,
});

/** A Wecra service stand-in (what Studio calls of it). */
function fakeWecra(): WecraFontModules & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    fonts: {
      fontIndex: async () => {
        calls.push("index");
        return {
          version: 3,
          faces: [face("abc", "Helvetica Neue")],
          google: [
            {
              family: "Poppins",
              category: "Sans Serif",
              popularity: 5,
              axes: [],
              styles: [{ style: "Regular", weight: 400, italic: false, id: "g:Poppins:400" }],
            },
          ],
        };
      },
      readFont: async (id) => {
        calls.push(`read ${id}`);
        return new Uint8Array([7]);
      },
      warmFontIndex: () => calls.push("warm"),
      watchFonts: (changed) => {
        calls.push("watch");
        changed(4);
        return () => calls.push("unwatch");
      },
      parseFile: async () => {
        throw new Error("not used here");
      },
    },
    google: {
      googlePreview: async (family, text) => {
        calls.push(`preview ${family} ${text}`);
        return new Uint8Array([8]);
      },
    },
  };
}

const latin = () =>
  buildFont({
    family: "Marka Sans",
    style: "Bold",
    weight: 700,
    glyphs: [
      { cp: 0x41, advance: 600 },
      { cp: 0x131, advance: 260 },
    ],
  });
const latinExt = () =>
  buildFont({
    family: "Marka Sans",
    style: "Bold",
    weight: 700,
    glyphs: [
      { cp: 0x11f, advance: 520 },
      { cp: 0x15f, advance: 480 },
    ],
  });
const regular = () =>
  buildFont({ family: "Marka Sans", style: "Regular", glyphs: [{ cp: 0x41, advance: 580 }] });

describe("designer.fonts (Wecra's font service)", () => {
  it("answers from Wecra's service: its index, files, previews and folder watch", async () => {
    const wecra = fakeWecra();
    const fonts = new DesignerFonts({
      wecra: Promise.resolve(wecra),
      brandDir: join(tmp, "brand-a"),
      appkit,
    });
    expect(await fonts.service()).toBe("wecra");
    await fonts.warm();
    const index = await fonts.list();
    expect(index).toMatchObject({ version: 3, service: "wecra" });
    expect(index.google.map((g) => g.family)).toEqual(["Poppins"]);
    expect(await fonts.read("g:Poppins:400")).toEqual(new Uint8Array([7]));
    expect(await fonts.preview("Poppins", "Poppins")).toEqual(new Uint8Array([8]));
    const changed = vi.fn();
    const stop = await fonts.watch(changed);
    expect(changed).toHaveBeenCalledTimes(1);
    stop();
    expect(wecra.calls).toEqual([
      "warm",
      "index",
      "read g:Poppins:400",
      "preview Poppins Poppins",
      "watch",
      "unwatch",
    ]);
  });

  it("stands in with AppKit's installed fonts when Wecra's service isn't vendored", async () => {
    const fonts = new DesignerFonts({
      wecra: Promise.resolve(null),
      brandDir: join(tmp, "brand-b"),
      appkit,
    });
    expect(await fonts.service()).toBe("appkit");
    const index = await fonts.list();
    expect(index).toMatchObject({ service: "appkit", google: [] });
    expect(index.faces).toEqual([
      {
        id: "ps:AvenirNext-DemiBold",
        family: "Avenir Next",
        style: "Demi Bold",
        postscriptName: "AvenirNext-DemiBold",
        weight: 600,
        italic: false,
        source: "system",
        collectionIndex: 0,
      },
    ]);
    expect(await fonts.read("ps:AvenirNext-DemiBold")).toEqual(new Uint8Array([1, 2, 3]));
    await expect(fonts.read("ps:Yok")).rejects.toThrow(/no face/);
    await expect(fonts.preview("Poppins", "x")).rejects.toThrow();
  });

  it("reads the brand's files from their own tables and joins latin + latin-ext", async () => {
    const dir = join(tmp, "brand-c");
    const fonts = new DesignerFonts({ wecra: Promise.resolve(null), brandDir: dir, appkit });
    const result = await fonts.brand([
      { key: "ext", bytes: latinExt() },
      { key: "lat", bytes: latin() },
      { key: "reg", bytes: regular() },
      { key: "bad", bytes: new TextEncoder().encode("not a font at all") },
    ]);
    // Bold: one font for both subset files (the latin file is the base), its faces for both keys.
    expect(result.merged).toEqual([{ keys: ["ext", "lat"], family: "Marka Sans", added: 2 }]);
    expect(result.faces.ext).toEqual(result.faces.lat);
    expect(result.faces.lat?.map((f) => [f.family, f.style, f.weight, f.source])).toEqual([
      ["Marka Sans", "Bold", 700, "user"],
    ]);
    expect(result.faces.reg?.map((f) => [f.style, f.weight])).toEqual([["Regular", 400]]);
    expect(result.faces.bad).toEqual([]);
    expect(result.notes).toEqual(["bad: font dosyası değil ya da çok büyük."]);
    // Kept by content hash; the joined font readable by its face id, with every character.
    const files = readdirSync(dir).sort();
    expect(files.filter((f) => f.startsWith("merged-"))).toHaveLength(1);
    expect(files).toHaveLength(4);
    const bold = result.faces.lat?.[0] as DesignerFontFace;
    const map = cmapMap(await fonts.read(bold.id));
    for (const cp of [0x41, 0x131, 0x11f, 0x15f]) expect(map.has(cp), cp.toString(16)).toBe(true);
    // The same files again: the same ids (nothing written twice).
    const again = await fonts.brand([
      { key: "lat", bytes: latin() },
      { key: "ext", bytes: latinExt() },
    ]);
    expect(again.faces.lat?.[0]?.id).toBe(bold.id);
    expect(readdirSync(dir)).toHaveLength(4);
  });

  it("checks what a page sends", () => {
    expect(textArg("abc", 3)).toBe("abc");
    expect(textArg("abcd", 3)).toBeNull();
    expect(textArg(3, 3)).toBeNull();
    expect(brandFilesArg([{ key: "a", bytes: new Uint8Array([1]) }, { key: 2 }, null])).toEqual([
      { key: "a", bytes: new Uint8Array([1]) },
    ]);
    expect(brandFilesArg("x")).toEqual([]);
    // Installed fonts' PostScript names are any name a font has (no [A-Za-z0-9 ._-] limit).
    expect(isPostScriptNameArg("Ärger+Grotesk(Bold)")).toBe(true);
    expect(isPostScriptNameArg("a\u0000b")).toBe(false);
    expect(isPostScriptNameArg("")).toBe(false);
  });
});

const VENDORED = resolve(
  import.meta.dirname,
  "../../src/renderer/vendor/wecra-editor/src/main/fonts.ts",
);

describe.skipIf(!existsSync(VENDORED))("with Wecra's vendored font service", () => {
  it("loads it and parses the brand's files with Wecra's own parser", async () => {
    const wecra = await loadWecraFonts();
    expect(wecra).not.toBeNull();
    const fonts = new DesignerFonts({
      wecra: Promise.resolve(wecra),
      brandDir: join(tmp, "brand-d"),
      appkit,
    });
    const variable = buildFont({
      family: "Marka Var",
      style: "Regular",
      glyphs: [{ cp: 0x41, advance: 600 }],
      variable: {
        sharedPeak: 0x4000,
        instances: [
          { name: "Light", wght: 300 },
          { name: "Bold", wght: 700 },
        ],
      },
    });
    const result = await fonts.brand([
      { key: "var", bytes: variable },
      { key: "lat", bytes: latin() },
      { key: "ext", bytes: latinExt() },
    ]);
    // Wecra's ids (sha1 of the path), every named instance, the joined subset files.
    const v = result.faces.var ?? [];
    expect(v.map((f) => [f.family, f.style, f.weight, f.variable])).toEqual([
      ["Marka Var", "Light", 300, true],
      ["Marka Var", "Bold", 700, true],
    ]);
    expect(v[0]?.id).toMatch(/^[0-9a-f]{16}$/);
    expect(result.merged).toHaveLength(1);
    const bold = result.faces.lat?.[0] as DesignerFontFace;
    expect(cmapMap(await fonts.read(bold.id)).has(0x15f)).toBe(true);
  });
});
