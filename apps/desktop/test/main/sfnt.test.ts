// Font files read from their own tables and subset files joined (sfnt.ts): what the brand's font
// files become for Wecra's text engine (designer-fonts.ts).
import { describe, expect, it } from "vitest";
import {
  basicLatinCoverage,
  cmapMap,
  mergeSubsets,
  readTables,
  sfntFaces,
  sfntFlavor,
} from "../../src/main/sfnt.ts";
import { buildFont } from "./font-builder.ts";

const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);
const table = (bytes: Uint8Array, tag: string) => {
  const t = readTables(bytes).get(tag);
  if (!t) throw new Error(`no ${tag}`);
  return bytes.subarray(t.offset, t.offset + t.length);
};

/** Glyph `gid`'s bytes (long loca). */
function glyph(bytes: Uint8Array, gid: number): Uint8Array {
  const loca = view(table(bytes, "loca"));
  return table(bytes, "glyf").subarray(loca.getUint32(gid * 4), loca.getUint32(gid * 4 + 4));
}

/** "latin": A (box) and ı; "latin-ext": ğ as a composite of g + breve, ş. */
const latin = () =>
  buildFont({
    family: "Marka Sans",
    style: "Bold",
    weight: 700,
    glyphs: [
      { cp: 0x41, advance: 600, box: [0, 0, 600, 700] },
      { cp: 0x67, advance: 520, box: [20, -200, 500, 500] },
      { cp: 0x131, advance: 260, box: [40, 0, 220, 500] },
    ],
  });
const latinExt = () =>
  buildFont({
    family: "Marka Sans",
    style: "Bold",
    weight: 700,
    glyphs: [
      { advance: 520, box: [20, -200, 500, 500] }, // 1: g (component)
      { advance: 0, box: [100, 600, 400, 700] }, // 2: breve (component)
      {
        cp: 0x11f,
        advance: 520,
        components: [
          { gid: 1, dx: 0, dy: 0 },
          { gid: 2, dx: 10, dy: 20 },
        ],
      },
      { cp: 0x15f, advance: 480, box: [30, -150, 450, 500] },
      { cp: 0x41, advance: 999, box: [0, 0, 10, 10] }, // A again: the base's stays
    ],
  });

describe("sfnt faces (the brand's font files, from their own tables)", () => {
  it("reads family, style, weight and slant from name / OS/2", () => {
    const bytes = buildFont({
      family: "Marka Sans",
      style: "Semi Bold Italic",
      weight: 600,
      italic: true,
      glyphs: [{ cp: 0x41, advance: 600 }],
    });
    expect(sfntFlavor(bytes)).toBe("ttf");
    expect(sfntFaces(bytes)).toEqual([
      {
        family: "Marka Sans",
        style: "Semi Bold Italic",
        postscriptName: "MarkaSans-SemiBoldItalic",
        weight: 600,
        italic: true,
        stretch: 5,
        collectionIndex: 0,
      },
    ]);
    expect(sfntFlavor(new TextEncoder().encode("wOF2xxxxxxxxxxxx"))).toBeNull();
  });

  it("lists every named instance of a variable font with its weight", () => {
    const bytes = buildFont({
      family: "Marka Var",
      style: "Regular",
      glyphs: [{ cp: 0x41, advance: 600 }],
      variable: {
        sharedPeak: 0x4000,
        instances: [
          { name: "Light", wght: 300 },
          { name: "Regular", wght: 400 },
          { name: "Bold", wght: 700 },
        ],
      },
    });
    expect(sfntFaces(bytes).map((f) => [f.style, f.weight, f.variable])).toEqual([
      ["Light", 300, true],
      ["Regular", 400, true],
      ["Bold", 700, true],
    ]);
  });
});

describe("subset files joined into one font (latin + latin-ext)", () => {
  it("appends the other file's characters, its composites' parts and their metrics", () => {
    const base = latin();
    const ext = latinExt();
    expect(basicLatinCoverage(base)).toBe(2);
    expect(basicLatinCoverage(ext)).toBe(1);
    const merged = mergeSubsets([base, ext]);
    if (!merged || typeof merged === "string") throw new Error(String(merged));
    expect(merged.added).toBe(2);
    const map = cmapMap(merged.bytes);
    // The base's glyphs keep their ids; ğ and ş come after them.
    expect(map.get(0x41)).toBe(1);
    expect(map.get(0x67)).toBe(2);
    expect(map.get(0x131)).toBe(3);
    const gBreve = map.get(0x11f) as number;
    const sCedilla = map.get(0x15f) as number;
    expect(gBreve).toBeGreaterThanOrEqual(4);
    expect(sCedilla).toBeGreaterThan(gBreve);
    // The composite points at its own (copied) components, which are in the font.
    const comp = glyph(merged.bytes, gBreve);
    expect(view(comp).getInt16(0)).toBe(-1);
    const first = view(comp).getUint16(12);
    const second = view(comp).getUint16(12 + 8);
    expect(glyph(merged.bytes, first)).toEqual(glyph(ext, 1));
    expect(glyph(merged.bytes, second)).toEqual(glyph(ext, 2));
    // Metrics: one advance per glyph, the donor's for its glyphs.
    const maxp = view(table(merged.bytes, "maxp"));
    const numGlyphs = maxp.getUint16(4);
    expect(numGlyphs).toBe(4 + 4);
    expect(view(table(merged.bytes, "hhea")).getUint16(34)).toBe(numGlyphs);
    const hmtx = view(table(merged.bytes, "hmtx"));
    expect(hmtx.getUint16(1 * 4)).toBe(600);
    expect(hmtx.getUint16(sCedilla * 4)).toBe(480);
    expect(hmtx.getUint16(gBreve * 4)).toBe(520);
    // Still the face it was.
    expect(sfntFaces(merged.bytes).map((f) => [f.family, f.style, f.weight])).toEqual([
      ["Marka Sans", "Bold", 700],
    ]);
    // A valid sfnt: head's checksum adjustment balances the file.
    let sum = 0;
    const v = view(merged.bytes);
    for (let i = 0; i + 4 <= merged.bytes.length; i += 4) sum = (sum + v.getUint32(i)) >>> 0;
    expect(sum).toBe(0xb1b0afba);
  });

  it("carries a variable font's glyph variations, the donor's shared peaks embedded", () => {
    const variable = { sharedPeak: 0x4000, instances: [{ name: "Regular", wght: 400 }] };
    const base = buildFont({
      family: "Marka Var",
      style: "Regular",
      glyphs: [{ cp: 0x41, advance: 600, deltas: [1, 2, 3, 4] }],
      variable: { ...variable, sharedPeak: 0xc000 },
    });
    const ext = buildFont({
      family: "Marka Var",
      style: "Regular",
      glyphs: [{ cp: 0x15f, advance: 480, deltas: [9, 8, 7, 6, 5, 4] }],
      variable,
    });
    const merged = mergeSubsets([base, ext]);
    if (!merged || typeof merged === "string") throw new Error(String(merged));
    const gvar = table(merged.bytes, "gvar");
    const g = view(gvar);
    expect(g.getUint16(12)).toBe(3);
    expect(g.getUint16(14) & 1).toBe(1);
    const sharedAt = g.getUint32(8);
    expect(g.getInt16(sharedAt)).toBe(-0x4000); // the base's shared tuple
    const dataAt = g.getUint32(16);
    const data = (gid: number) =>
      gvar.subarray(dataAt + g.getUint32(20 + gid * 4), dataAt + g.getUint32(24 + gid * 4));
    // The base's glyph as it was (shared tuple 0).
    expect([...data(1)]).toEqual([0, 1, 0, 8, 0, 4, 0, 0, 1, 2, 3, 4]);
    // The appended glyph: its peak (the donor's shared tuple, 1.0) embedded, data after it.
    const sGid = cmapMap(merged.bytes).get(0x15f) as number;
    const d = data(sGid);
    const dv = view(d);
    expect(dv.getUint16(0)).toBe(1);
    expect(dv.getUint16(2)).toBe(10);
    expect(dv.getUint16(4)).toBe(6);
    expect(dv.getUint16(6)).toBe(0x8000);
    expect(dv.getInt16(8)).toBe(0x4000);
    expect([...d.subarray(10)]).toEqual([9, 8, 7, 6, 5, 4]);
    // No HVAR (advances come from the outlines' phantom points).
    expect(readTables(merged.bytes).has("HVAR")).toBe(false);
  });

  it("says why files can't be joined, and nothing when there is nothing to add", () => {
    expect(mergeSubsets([latin()])).toBeNull();
    expect(mergeSubsets([latin(), latin()])).toBeNull();
    const otf = latin();
    otf.set([0x4f, 0x54, 0x54, 0x4f], 0);
    expect(mergeSubsets([otf, latinExt()])).toBe("TrueType değil");
    const other = buildFont({
      family: "Marka Sans",
      style: "Bold",
      unitsPerEm: 2048,
      glyphs: [{ cp: 0x15f, advance: 480 }],
    });
    expect(mergeSubsets([latin(), other])).toMatch(/unitsPerEm/);
  });
});
