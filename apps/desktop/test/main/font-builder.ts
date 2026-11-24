// Small TrueType fonts for the tests (sfnt.ts, designer-fonts.ts): a few glyphs (boxes, and
// composites of them), a cmap, the `name` / `OS/2` / `fvar` the faces are read from and, for a
// variable font, a `gvar` whose data the merge only moves.
import { buildCmap, writeSfnt } from "../../src/main/sfnt.ts";

export interface TestGlyph {
  /** The character it is for (none: a component only). */
  cp?: number;
  advance: number;
  /** A box [x0, y0, x1, y1] (simple glyph) … */
  box?: [number, number, number, number];
  /** … or components (glyph ids in this font) with offsets. */
  components?: { gid: number; dx: number; dy: number }[];
  /** gvar data of this glyph (arbitrary bytes after a one-tuple header using shared tuple 0). */
  deltas?: number[];
}

export interface TestFont {
  family: string;
  style: string;
  weight?: number;
  italic?: boolean;
  unitsPerEm?: number;
  /** Glyph 0 (.notdef) is added first. */
  glyphs: TestGlyph[];
  /** Variable: a wght axis, named instances, gvar with this shared tuple peak (F2DOT14 raw). */
  variable?: { instances: { name: string; wght: number }[]; sharedPeak: number };
}

const be16 = (n: number) => [(n >> 8) & 0xff, n & 0xff];
const be32 = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];

function nameTable(records: [number, string][]): Uint8Array {
  const strings: number[] = [];
  const recs: number[] = [];
  for (const [id, text] of records) {
    const bytes = [...text].flatMap((c) => be16(c.charCodeAt(0)));
    recs.push(
      ...be16(3),
      ...be16(1),
      ...be16(0x409),
      ...be16(id),
      ...be16(bytes.length),
      ...be16(strings.length),
    );
    strings.push(...bytes);
  }
  return new Uint8Array([
    ...be16(0),
    ...be16(records.length),
    ...be16(6 + recs.length),
    ...recs,
    ...strings,
  ]);
}

function simpleGlyph([x0, y0, x1, y1]: [number, number, number, number]): number[] {
  const pts: [number, number][] = [
    [x0, y0],
    [x0, y1],
    [x1, y1],
    [x1, y0],
  ];
  const xs: number[] = [];
  const ys: number[] = [];
  let px = 0;
  let py = 0;
  for (const [x, y] of pts) {
    xs.push(...be16((x - px) & 0xffff));
    ys.push(...be16((y - py) & 0xffff));
    px = x;
    py = y;
  }
  return [
    ...be16(1),
    ...be16(x0 & 0xffff),
    ...be16(y0 & 0xffff),
    ...be16(x1 & 0xffff),
    ...be16(y1 & 0xffff),
    ...be16(3),
    ...be16(0),
    1,
    1,
    1,
    1,
    ...xs,
    ...ys,
  ];
}

function compositeGlyph(parts: { gid: number; dx: number; dy: number }[]): number[] {
  const out = [...be16(0xffff), ...be16(0), ...be16(0), ...be16(1000), ...be16(1000)];
  parts.forEach((p, i) => {
    const flags = 0x0001 | 0x0002 | (i < parts.length - 1 ? 0x0020 : 0);
    out.push(...be16(flags), ...be16(p.gid), ...be16(p.dx & 0xffff), ...be16(p.dy & 0xffff));
  });
  return out;
}

export function buildFont(font: TestFont): Uint8Array {
  const glyphs: TestGlyph[] = [{ advance: 500, box: [50, 0, 450, 700] }, ...font.glyphs];
  const tables = new Map<string, Uint8Array>();
  const glyf: number[] = [];
  const loca: number[] = [];
  for (const g of glyphs) {
    loca.push(...be32(glyf.length));
    const bytes = g.components
      ? compositeGlyph(g.components)
      : simpleGlyph(g.box ?? [0, 0, 100, 100]);
    glyf.push(...bytes);
    while (glyf.length % 4) glyf.push(0);
  }
  loca.push(...be32(glyf.length));
  tables.set("glyf", new Uint8Array(glyf));
  tables.set("loca", new Uint8Array(loca));
  tables.set("hmtx", new Uint8Array(glyphs.flatMap((g) => [...be16(g.advance), ...be16(0)])));
  const head = new Uint8Array(54);
  head.set(be32(0x00010000), 0);
  head.set(be32(0x5f0f3cf5), 12);
  head.set(be16(font.unitsPerEm ?? 1000), 18);
  head.set(be16(1000), 40);
  head.set(be16(1000), 42);
  head.set(be16(1), 50);
  tables.set("head", head);
  const hhea = new Uint8Array(36);
  hhea.set(be32(0x00010000), 0);
  hhea.set(be16(800), 4);
  hhea.set(be16(-200 & 0xffff), 6);
  hhea.set(be16(glyphs.length), 34);
  tables.set("hhea", hhea);
  const maxp = new Uint8Array(32);
  maxp.set(be32(0x00010000), 0);
  maxp.set(be16(glyphs.length), 4);
  maxp.set(be16(4), 6);
  tables.set("maxp", maxp);
  const os2 = new Uint8Array(96);
  os2.set(be16(4), 0);
  os2.set(be16(font.weight ?? 400), 4);
  os2.set(be16(5), 6);
  os2.set(be16(font.italic ? 0x1 : 0x40), 62);
  tables.set("OS/2", os2);
  const post = new Uint8Array(32);
  post.set(be32(0x00030000), 0);
  tables.set("post", post);
  const map = new Map<number, number>();
  glyphs.forEach((g, i) => {
    if (g.cp !== undefined) map.set(g.cp, i);
  });
  tables.set("cmap", buildCmap(map, null));
  const names: [number, string][] = [
    [1, font.family],
    [2, font.style],
    [4, `${font.family} ${font.style}`],
    [6, `${font.family.replace(/\s/g, "")}-${font.style.replace(/\s/g, "")}`],
    [16, font.family],
    [17, font.style],
  ];
  const v = font.variable;
  if (v) {
    v.instances.forEach((inst, i) => {
      names.push([256 + i, inst.name]);
    });
    const fvar = [
      ...be16(1),
      ...be16(0),
      ...be16(16),
      ...be16(2),
      ...be16(1),
      ...be16(20),
      ...be16(v.instances.length),
      ...be16(8),
      ...[..."wght"].map((c) => c.charCodeAt(0)),
      ...be32(100 << 16),
      ...be32(400 << 16),
      ...be32(900 << 16),
      ...be16(0),
      ...be16(255),
      ...v.instances.flatMap((inst, i) => [...be16(256 + i), ...be16(0), ...be32(inst.wght << 16)]),
    ];
    tables.set("fvar", new Uint8Array(fvar));
    // gvar: one shared tuple; each glyph with deltas one tuple pointing at it.
    const data = glyphs.map((g) => {
      if (!g.deltas) return [] as number[];
      const serialized = g.deltas;
      const d = [...be16(1), ...be16(8), ...be16(serialized.length), ...be16(0), ...serialized];
      if (d.length % 2) d.push(0);
      return d;
    });
    const offsetsAt = 20;
    const sharedAt = offsetsAt + (glyphs.length + 1) * 4;
    const dataAt = sharedAt + 2;
    const gvar: number[] = [
      ...be16(1),
      ...be16(0),
      ...be16(1),
      ...be16(1),
      ...be32(sharedAt),
      ...be16(glyphs.length),
      ...be16(1),
      ...be32(dataAt),
    ];
    let o = 0;
    for (const d of data) {
      gvar.push(...be32(o));
      o += d.length;
    }
    gvar.push(...be32(o));
    gvar.push(...be16(v.sharedPeak));
    for (const d of data) gvar.push(...d);
    tables.set("gvar", new Uint8Array(gvar));
  }
  tables.set("name", nameTable(names));
  return writeSfnt(0x00010000, tables);
}
