// Font files (sfnt: TrueType / OpenType) read and written from their bytes, for the brand's font
// files in Wecra's text engine (designer-fonts.ts):
//
//   - `sfntFaces`: the faces a file holds as its own tables say — typographic family and subfamily
//     (`name` 16 / 17, else 1 / 2), weight and slant (`OS/2`), a variable font's named instances
//     (`fvar`). The vendored Wecra font service parses brand files the same way (its `parseFile`);
//     this reader groups subset files and stands in when that service isn't vendored;
//   - `mergeSubsets`: subset files of one face — Google Fonts / Fontsource's `latin` and `latin-ext`
//     files, which a browser joins through `unicode-range` — as one font. Wecra's engine binds one
//     file to a family and style, so without this Turkish ğ ş ı İ (latin-ext) drew in a fallback
//     family. The first file is the base (its tables stay as they are); each other file's glyphs for
//     the characters the base lacks are appended (with the glyphs their composites use), with their
//     metrics and, in a variable font, their variations (`gvar`). TrueType outlines (`glyf`) only;
//     CFF files are left as they are. The appended glyphs have no kerning or other layout features
//     of their own (the base's `GSUB` / `GPOS` cover its glyphs): precomposed letters need none.
//
// Pure functions over Uint8Array (no Node APIs): the engine tests run them on Wecra's Inter.

const tagAt = (b: Uint8Array, o: number) =>
  String.fromCharCode(b[o] ?? 0, b[o + 1] ?? 0, b[o + 2] ?? 0, b[o + 3] ?? 0);

export type SfntFlavor = "ttf" | "otf" | "ttc";

/** A font file's kind by its first four bytes (null: not an sfnt). */
export function sfntFlavor(bytes: Uint8Array): SfntFlavor | null {
  if (bytes.length < 12) return null;
  const t = tagAt(bytes, 0);
  if (t === "\0\x01\0\0" || t === "true") return "ttf";
  if (t === "OTTO") return "otf";
  if (t === "ttcf") return "ttc";
  return null;
}

interface TableRecord {
  tag: string;
  checksum: number;
  offset: number;
  length: number;
}

/** The table directory at `dir` (0 for a single font). */
export function readTables(bytes: Uint8Array, dir = 0): Map<string, TableRecord> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Map<string, TableRecord>();
  if (dir + 12 > bytes.length) return out;
  const count = view.getUint16(dir + 4);
  for (let i = 0; i < count; i++) {
    const at = dir + 12 + i * 16;
    if (at + 16 > bytes.length) break;
    const rec = {
      tag: tagAt(bytes, at),
      checksum: view.getUint32(at + 4),
      offset: view.getUint32(at + 8),
      length: view.getUint32(at + 12),
    };
    if (rec.offset + rec.length <= bytes.length) out.set(rec.tag, rec);
  }
  return out;
}

const tableBytes = (bytes: Uint8Array, rec: TableRecord | undefined) =>
  rec ? bytes.subarray(rec.offset, rec.offset + rec.length) : null;

const dv = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);

/** `name` strings by name id: Windows English first, then Unicode, then Mac Roman English. */
export function nameStrings(name: Uint8Array): Map<number, string> {
  const out = new Map<number, string>();
  const rank = new Map<number, number>();
  if (name.length < 6) return out;
  const v = dv(name);
  const count = v.getUint16(2);
  const strings = v.getUint16(4);
  for (let i = 0; i < count; i++) {
    const r = 6 + i * 12;
    if (r + 12 > name.length) break;
    const platform = v.getUint16(r);
    const encoding = v.getUint16(r + 2);
    const language = v.getUint16(r + 4);
    const id = v.getUint16(r + 6);
    const length = v.getUint16(r + 8);
    const start = strings + v.getUint16(r + 10);
    if (start + length > name.length) continue;
    const raw = name.subarray(start, start + length);
    let score = -1;
    let text = "";
    const utf16 = () => {
      let s = "";
      for (let k = 0; k + 1 < raw.length; k += 2)
        s += String.fromCharCode(((raw[k] ?? 0) << 8) | (raw[k + 1] ?? 0));
      return s;
    };
    if (platform === 3 && (encoding === 1 || encoding === 10) && length % 2 === 0) {
      score = language === 0x409 ? 3 : 1;
      text = utf16();
    } else if (platform === 0 && length % 2 === 0) {
      score = 2;
      text = utf16();
    } else if (platform === 1 && encoding === 0 && language === 0) {
      score = 0;
      text = String.fromCharCode(...raw);
    }
    if (score >= 0 && text && score > (rank.get(id) ?? -1)) {
      out.set(id, text);
      rank.set(id, score);
    }
  }
  return out;
}

/** One face of a font file, as its tables describe it. */
export interface SfntFace {
  family: string;
  style: string;
  postscriptName: string;
  weight: number;
  italic: boolean;
  /** 1–9 (`OS/2` usWidthClass). */
  stretch: number;
  /** Index in a collection (0 for a single font). */
  collectionIndex: number;
  /** A variable font: the face is one of its named instances. */
  variable?: boolean;
}

/** The faces of a font file (a variable font: one per named instance). */
export function sfntFaces(bytes: Uint8Array): SfntFace[] {
  const flavor = sfntFlavor(bytes);
  if (!flavor) return [];
  const view = dv(bytes);
  const dirs =
    flavor === "ttc"
      ? Array.from({ length: Math.min(view.getUint32(8), 64) }, (_, i) =>
          12 + i * 4 + 4 <= bytes.length ? view.getUint32(12 + i * 4) : -1,
        ).filter((d) => d >= 0)
      : [0];
  const faces: SfntFace[] = [];
  dirs.forEach((dir, collectionIndex) => {
    if (!sfntFlavor(bytes.subarray(dir))) return;
    const tables = readTables(bytes, dir);
    const name = tableBytes(bytes, tables.get("name"));
    if (!name) return;
    const names = nameStrings(name);
    const family = names.get(16) ?? names.get(1);
    const style = names.get(17) ?? names.get(2) ?? "Regular";
    if (!family || family.startsWith(".")) return;
    let weight = 400;
    let stretch = 5;
    let italic = /italic|oblique/i.test(style);
    const os2 = tableBytes(bytes, tables.get("OS/2"));
    if (os2 && os2.length >= 8) {
      weight = dv(os2).getUint16(4) || 400;
      stretch = dv(os2).getUint16(6) || 5;
      if (os2.length >= 64) italic ||= (dv(os2).getUint16(62) & 0x201) !== 0;
    }
    const postscriptName = names.get(6) ?? "";
    const fvar = tableBytes(bytes, tables.get("fvar"));
    const instances: SfntFace[] = [];
    if (fvar && fvar.length >= 16) {
      const f = dv(fvar);
      const axesOffset = f.getUint16(4);
      const axisCount = f.getUint16(8);
      const axisSize = f.getUint16(10);
      const instanceCount = f.getUint16(12);
      const instanceSize = f.getUint16(14);
      let wght = -1;
      let ital = -1;
      for (let a = 0; a < axisCount; a++) {
        const at = axesOffset + a * axisSize;
        if (at + 4 > fvar.length) break;
        const t = tagAt(fvar, at);
        if (t === "wght") wght = a;
        if (t === "ital") ital = a;
      }
      for (let i = 0; i < instanceCount; i++) {
        const at = axesOffset + axisCount * axisSize + i * instanceSize;
        if (at + 4 + axisCount * 4 > fvar.length) break;
        const sub = names.get(f.getUint16(at));
        if (!sub) continue;
        const coord = (axis: number) => f.getInt32(at + 4 + axis * 4) / 65536;
        instances.push({
          family,
          style: sub,
          postscriptName,
          weight: wght >= 0 ? Math.round(coord(wght)) : weight,
          italic: ital >= 0 ? coord(ital) > 0.5 : italic || /italic|oblique/i.test(sub),
          stretch,
          collectionIndex,
          variable: true,
        });
      }
    }
    if (instances.length) faces.push(...instances);
    else
      faces.push({
        family,
        style,
        postscriptName,
        weight,
        italic,
        stretch,
        collectionIndex,
        ...(fvar ? { variable: true } : {}),
      });
  });
  return faces;
}

// ---- cmap -----------------------------------------------------------------------------------

/** The characters a font maps (code point → glyph id), from its best Unicode subtable. */
export function cmapMap(bytes: Uint8Array, dir = 0): Map<number, number> {
  const out = new Map<number, number>();
  const cmap = tableBytes(bytes, readTables(bytes, dir).get("cmap"));
  if (!cmap || cmap.length < 4) return out;
  const v = dv(cmap);
  const count = v.getUint16(2);
  const subtables: { platform: number; encoding: number; offset: number }[] = [];
  for (let i = 0; i < count; i++) {
    const r = 4 + i * 8;
    if (r + 8 > cmap.length) break;
    subtables.push({
      platform: v.getUint16(r),
      encoding: v.getUint16(r + 2),
      offset: v.getUint32(r + 4),
    });
  }
  // Full repertoire first (format 12), then the BMP ones.
  const rank = (s: { platform: number; encoding: number }) =>
    s.platform === 3 && s.encoding === 10
      ? 0
      : s.platform === 0 && (s.encoding === 4 || s.encoding === 6)
        ? 1
        : s.platform === 3 && s.encoding === 1
          ? 2
          : s.platform === 0 && s.encoding <= 3
            ? 3
            : 9;
  for (const s of subtables.sort((a, b) => rank(a) - rank(b))) {
    if (rank(s) === 9 || s.offset + 4 > cmap.length) continue;
    const format = v.getUint16(s.offset);
    if (format === 12 && s.offset + 16 <= cmap.length) {
      const groups = v.getUint32(s.offset + 12);
      for (let g = 0; g < groups; g++) {
        const at = s.offset + 16 + g * 12;
        if (at + 12 > cmap.length) break;
        const start = v.getUint32(at);
        const end = Math.min(v.getUint32(at + 4), start + 0x10000);
        const gid = v.getUint32(at + 8);
        for (let cp = start; cp <= end; cp++) if (!out.has(cp)) out.set(cp, gid + cp - start);
      }
      return out;
    }
    if (format === 4) {
      const segX2 = v.getUint16(s.offset + 6);
      const ends = s.offset + 14;
      const starts = ends + segX2 + 2;
      const deltas = starts + segX2;
      const ranges = deltas + segX2;
      if (ranges + segX2 > cmap.length) continue;
      for (let i = 0; i < segX2 / 2; i++) {
        const end = v.getUint16(ends + i * 2);
        const start = v.getUint16(starts + i * 2);
        const delta = v.getInt16(deltas + i * 2);
        const rangeAt = ranges + i * 2;
        const range = v.getUint16(rangeAt);
        for (let cp = start; cp <= end && cp !== 0xffff; cp++) {
          let gid: number;
          if (range === 0) gid = (cp + delta) & 0xffff;
          else {
            const at = rangeAt + range + (cp - start) * 2;
            if (at + 2 > cmap.length) continue;
            gid = v.getUint16(at);
            if (gid !== 0) gid = (gid + delta) & 0xffff;
          }
          if (gid !== 0 && !out.has(cp)) out.set(cp, gid);
        }
      }
      return out;
    }
  }
  return out;
}

// ---- writing ---------------------------------------------------------------------------------

function checksum(b: Uint8Array): number {
  let sum = 0;
  const v = dv(b);
  const full = b.length & ~3;
  for (let i = 0; i < full; i += 4) sum = (sum + v.getUint32(i)) >>> 0;
  if (full < b.length) {
    let last = 0;
    for (let i = full; i < b.length; i++) last |= (b[i] ?? 0) << (24 - (i - full) * 8);
    sum = (sum + (last >>> 0)) >>> 0;
  }
  return sum;
}

/** An sfnt of `tables` (sorted by tag), each 4-byte aligned, `head`'s checksum adjustment set. */
export function writeSfnt(flavor: number, tables: Map<string, Uint8Array>): Uint8Array {
  const tags = [...tables.keys()].sort();
  const n = tags.length;
  let pow = 1;
  while (pow * 2 <= n) pow *= 2;
  let size = 12 + n * 16;
  const offsets = tags.map((tag) => {
    const o = size;
    size += ((tables.get(tag) as Uint8Array).length + 3) & ~3;
    return o;
  });
  const out = new Uint8Array(size);
  const v = dv(out);
  v.setUint32(0, flavor);
  v.setUint16(4, n);
  v.setUint16(6, pow * 16);
  v.setUint16(8, Math.log2(pow));
  v.setUint16(10, n * 16 - pow * 16);
  let headAt = -1;
  tags.forEach((tag, i) => {
    const data = tables.get(tag) as Uint8Array;
    if (tag === "head" && data.length >= 12) {
      data.set([0, 0, 0, 0], 8);
      headAt = offsets[i] as number;
    }
    const rec = 12 + i * 16;
    for (let k = 0; k < 4; k++) out[rec + k] = tag.charCodeAt(k);
    v.setUint32(rec + 4, checksum(data));
    v.setUint32(rec + 8, offsets[i] as number);
    v.setUint32(rec + 12, data.length);
    out.set(data, offsets[i] as number);
  });
  if (headAt >= 0) v.setUint32(headAt + 8, (0xb1b0afba - checksum(out)) >>> 0);
  return out;
}

/** cmap with a format 4 (BMP, Windows Unicode) and a format 12 (all, Windows full) subtable. */
export function buildCmap(map: Map<number, number>, variations: Uint8Array | null): Uint8Array {
  const cps = [...map.keys()].sort((a, b) => a - b);
  // format 12: runs of consecutive code points and glyph ids
  const groups: [number, number, number][] = [];
  for (const cp of cps) {
    const gid = map.get(cp) as number;
    const last = groups[groups.length - 1];
    if (last && cp === last[1] + 1 && gid === last[2] + (cp - last[0])) last[1] = cp;
    else groups.push([cp, cp, gid]);
  }
  const f12 = new Uint8Array(16 + groups.length * 12);
  const v12 = dv(f12);
  v12.setUint16(0, 12);
  v12.setUint32(4, f12.length);
  v12.setUint32(12, groups.length);
  groups.forEach(([s, e, g], i) => {
    v12.setUint32(16 + i * 12, s);
    v12.setUint32(20 + i * 12, e);
    v12.setUint32(24 + i * 12, g);
  });
  // format 4: segments of the BMP with a constant (glyph - code point) delta
  const segs: [number, number, number][] = [];
  for (const cp of cps) {
    if (cp >= 0xffff) break;
    const delta = ((map.get(cp) as number) - cp) & 0xffff;
    const last = segs[segs.length - 1];
    if (last && cp === last[1] + 1 && delta === last[2]) last[1] = cp;
    else segs.push([cp, cp, delta]);
  }
  segs.push([0xffff, 0xffff, 1]);
  const segX2 = segs.length * 2;
  const f4len = 16 + segs.length * 8;
  const parts: { platform: number; encoding: number; data: Uint8Array }[] = [];
  if (f4len <= 0xffff) {
    const f4 = new Uint8Array(f4len);
    const v4 = dv(f4);
    let pow = 1;
    while (pow * 2 <= segs.length) pow *= 2;
    v4.setUint16(0, 4);
    v4.setUint16(2, f4len);
    v4.setUint16(6, segX2);
    v4.setUint16(8, pow * 2);
    v4.setUint16(10, Math.log2(pow));
    v4.setUint16(12, segX2 - pow * 2);
    segs.forEach(([s, e, d], i) => {
      v4.setUint16(14 + i * 2, e);
      v4.setUint16(16 + segX2 + i * 2, s);
      v4.setUint16(16 + segX2 * 2 + i * 2, d);
      // idRangeOffset 0
    });
    parts.push({ platform: 3, encoding: 1, data: f4 });
  }
  parts.push({ platform: 3, encoding: 10, data: f12 });
  if (variations) parts.unshift({ platform: 0, encoding: 5, data: variations });
  const head = 4 + parts.length * 8;
  const total = parts.reduce((n, p) => n + ((p.data.length + 3) & ~3), head);
  const out = new Uint8Array(total);
  const v = dv(out);
  v.setUint16(2, parts.length);
  let at = head;
  parts.forEach((p, i) => {
    v.setUint16(4 + i * 8, p.platform);
    v.setUint16(6 + i * 8, p.encoding);
    v.setUint32(8 + i * 8, at);
    out.set(p.data, at);
    at += (p.data.length + 3) & ~3;
  });
  return out;
}

/** The format 14 subtable (variation sequences) of a cmap, as it is (null: none). */
function variationSubtable(cmap: Uint8Array): Uint8Array | null {
  const v = dv(cmap);
  const count = v.getUint16(2);
  for (let i = 0; i < count; i++) {
    const r = 4 + i * 8;
    if (r + 8 > cmap.length) break;
    const offset = v.getUint32(r + 4);
    if (v.getUint16(r) === 0 && v.getUint16(r + 2) === 5 && offset + 10 <= cmap.length) {
      const length = v.getUint32(offset + 2);
      if (offset + length <= cmap.length) return cmap.subarray(offset, offset + length);
    }
  }
  return null;
}

// ---- merging --------------------------------------------------------------------------------

interface GlyfFont {
  bytes: Uint8Array;
  tables: Map<string, TableRecord>;
  numGlyphs: number;
  unitsPerEm: number;
  glyph(gid: number): Uint8Array;
  metric(gid: number): [number, number];
  cmap: Map<number, number>;
  axes: string[];
  gvar: { shared: Uint8Array[]; axisCount: number; data(gid: number): Uint8Array } | null;
}

function openGlyf(bytes: Uint8Array): GlyfFont | string {
  if (sfntFlavor(bytes) !== "ttf") return "TrueType değil";
  const tables = readTables(bytes);
  const head = tableBytes(bytes, tables.get("head"));
  const maxp = tableBytes(bytes, tables.get("maxp"));
  const hhea = tableBytes(bytes, tables.get("hhea"));
  const hmtx = tableBytes(bytes, tables.get("hmtx"));
  const loca = tableBytes(bytes, tables.get("loca"));
  const glyf = tableBytes(bytes, tables.get("glyf"));
  if (!head || !maxp || !hhea || !hmtx || !loca || !glyf || head.length < 54 || hhea.length < 36)
    return "glyf tabloları eksik";
  const numGlyphs = dv(maxp).getUint16(4);
  const longLoca = dv(head).getInt16(50) === 1;
  const offset = (g: number) =>
    longLoca ? dv(loca).getUint32(g * 4) : dv(loca).getUint16(g * 2) * 2;
  if (loca.length < (numGlyphs + 1) * (longLoca ? 4 : 2)) return "loca bozuk";
  const hMetrics = dv(hhea).getUint16(34);
  const fvar = tableBytes(bytes, tables.get("fvar"));
  const axes: string[] = [];
  if (fvar && fvar.length >= 16) {
    const f = dv(fvar);
    for (let a = 0; a < f.getUint16(8); a++)
      axes.push(tagAt(fvar, f.getUint16(4) + a * f.getUint16(10)));
  }
  let gvar: GlyfFont["gvar"] = null;
  const g = tableBytes(bytes, tables.get("gvar"));
  if (g && g.length >= 20) {
    const v = dv(g);
    const axisCount = v.getUint16(4);
    const sharedCount = v.getUint16(6);
    const sharedAt = v.getUint32(8);
    const glyphCount = v.getUint16(12);
    const long = (v.getUint16(14) & 1) === 1;
    const dataAt = v.getUint32(16);
    const off = (i: number) => (long ? v.getUint32(20 + i * 4) : v.getUint16(20 + i * 2) * 2);
    const shared = Array.from({ length: sharedCount }, (_, i) =>
      g.subarray(sharedAt + i * axisCount * 2, sharedAt + (i + 1) * axisCount * 2),
    );
    gvar = {
      shared,
      axisCount,
      data: (gid) =>
        gid < glyphCount ? g.subarray(dataAt + off(gid), dataAt + off(gid + 1)) : new Uint8Array(0),
    };
  }
  return {
    bytes,
    tables,
    numGlyphs,
    unitsPerEm: dv(head).getUint16(18),
    glyph: (gid) =>
      gid < numGlyphs ? glyf.subarray(offset(gid), offset(gid + 1)) : new Uint8Array(),
    metric: (gid) => {
      const m = Math.min(gid, hMetrics - 1);
      const advance = dv(hmtx).getUint16(m * 4);
      const lsb =
        gid < hMetrics
          ? dv(hmtx).getInt16(gid * 4 + 2)
          : dv(hmtx).getInt16(hMetrics * 4 + (gid - hMetrics) * 2);
      return [advance, lsb];
    },
    cmap: cmapMap(bytes),
    axes,
    gvar,
  };
}

/** A composite glyph's component glyph ids (rewritten through `remap` when given). */
function components(glyph: Uint8Array, remap?: (gid: number) => number): number[] {
  const out: number[] = [];
  if (glyph.length < 10 || dv(glyph).getInt16(0) >= 0) return out;
  const v = dv(glyph);
  let at = 10;
  for (;;) {
    if (at + 4 > glyph.length) break;
    const flags = v.getUint16(at);
    const gid = v.getUint16(at + 2);
    out.push(gid);
    if (remap) v.setUint16(at + 2, remap(gid));
    at += 4 + (flags & 0x0001 ? 4 : 2);
    if (flags & 0x0008) at += 2;
    else if (flags & 0x0040) at += 4;
    else if (flags & 0x0080) at += 8;
    if (!(flags & 0x0020)) break;
  }
  return out;
}

/** A glyph's variation data with every shared peak tuple written into its header (embedded). */
function embedPeaks(
  data: Uint8Array,
  shared: readonly Uint8Array[],
  axisCount: number,
): Uint8Array {
  if (data.length < 4) return data;
  const v = dv(data);
  const countWord = v.getUint16(0);
  const count = countWord & 0x0fff;
  const dataOffset = v.getUint16(2);
  const headers: Uint8Array[] = [];
  let at = 4;
  for (let i = 0; i < count; i++) {
    if (at + 4 > data.length) return data;
    const size = v.getUint16(at);
    const index = v.getUint16(at + 2);
    let len = 4;
    if (index & 0x8000) len += axisCount * 2;
    if (index & 0x4000) len += axisCount * 4;
    const header = data.subarray(at, at + len);
    if (index & 0x8000) headers.push(header);
    else {
      const peak = shared[index & 0x0fff];
      if (!peak) return data;
      const h = new Uint8Array(len + axisCount * 2);
      dv(h).setUint16(0, size);
      dv(h).setUint16(2, (index & 0x7000) | 0x8000);
      h.set(peak, 4);
      h.set(header.subarray(4), 4 + axisCount * 2);
      headers.push(h);
    }
    at += len;
  }
  const serialized = data.subarray(dataOffset);
  const headerLen = 4 + headers.reduce((n, h) => n + h.length, 0);
  const out = new Uint8Array(headerLen + serialized.length);
  dv(out).setUint16(0, countWord);
  dv(out).setUint16(2, headerLen);
  let o = 4;
  for (const h of headers) {
    out.set(h, o);
    o += h.length;
  }
  out.set(serialized, headerLen);
  return out;
}

/** Tables a merge leaves out: indexed by glyph and not needed to draw (or no longer valid). */
const DROPPED = new Set(["DSIG", "hdmx", "LTSH", "VDMX", "vhea", "vmtx", "VORG", "HVAR", "VVAR"]);

export interface MergedFont {
  bytes: Uint8Array;
  /** Characters the other files added to the first. */
  added: number;
}

/**
 * The subset files of one face as one font (see the top): `files[0]` is the base. Null when
 * there is nothing to add; a string when the files can't be merged (why, in Turkish).
 */
export function mergeSubsets(files: readonly Uint8Array[]): MergedFont | string | null {
  const [first, ...rest] = files;
  if (!first || rest.length === 0) return null;
  const base = openGlyf(first);
  if (typeof base === "string") return base;
  const donors: GlyfFont[] = [];
  for (const file of rest) {
    const d = openGlyf(file);
    if (typeof d === "string") return d;
    if (d.unitsPerEm !== base.unitsPerEm) return "birim kare (unitsPerEm) farklı";
    if (d.axes.join() !== base.axes.join()) return "değişken eksenleri farklı";
    if (!!d.gvar !== !!base.gvar) return "biri değişken, biri değil";
    if (d.gvar && base.gvar && d.gvar.axisCount !== base.gvar.axisCount)
      return "değişken eksenleri farklı";
    donors.push(d);
  }

  const glyphs: Uint8Array[] = [];
  const metrics: [number, number][] = [];
  const variations: Uint8Array[] = [];
  for (let g = 0; g < base.numGlyphs; g++) {
    glyphs.push(base.glyph(g));
    metrics.push(base.metric(g));
    if (base.gvar) variations.push(base.gvar.data(g));
  }
  const cmap = new Map(base.cmap);
  let added = 0;
  for (const d of donors) {
    const mapped = new Map<number, number>();
    const copy = (gid: number, depth = 0): number => {
      const known = mapped.get(gid);
      if (known !== undefined) return known;
      if (depth > 16 || gid >= d.numGlyphs) return 0;
      const id = glyphs.length;
      mapped.set(gid, id);
      const glyph = new Uint8Array(d.glyph(gid));
      glyphs.push(glyph);
      metrics.push(d.metric(gid));
      if (d.gvar && base.gvar)
        variations.push(embedPeaks(d.gvar.data(gid), d.gvar.shared, d.gvar.axisCount));
      // Its components first, then their ids written in (the glyph's own bytes are a copy).
      const parts = components(glyph);
      const ids = new Map(parts.map((c) => [c, copy(c, depth + 1)]));
      components(glyph, (c) => ids.get(c) ?? 0);
      return id;
    };
    for (const [cp, gid] of d.cmap) {
      if (cmap.has(cp) || gid === 0) continue;
      cmap.set(cp, copy(gid));
      added++;
    }
  }
  if (added === 0) return null;
  if (glyphs.length > 0xffff) return "glif sayısı çok büyük";

  const t = (tag: string) => tableBytes(base.bytes, base.tables.get(tag));
  const out = new Map<string, Uint8Array>();
  for (const [tag, rec] of base.tables) {
    if (DROPPED.has(tag)) continue;
    out.set(tag, new Uint8Array(tableBytes(base.bytes, rec) as Uint8Array));
  }
  // glyf + long loca
  const glyfLen = glyphs.reduce((n, g) => n + ((g.length + 3) & ~3), 0);
  const glyf = new Uint8Array(glyfLen);
  const loca = new Uint8Array((glyphs.length + 1) * 4);
  let at = 0;
  glyphs.forEach((g, i) => {
    dv(loca).setUint32(i * 4, at);
    glyf.set(g, at);
    at += (g.length + 3) & ~3;
  });
  dv(loca).setUint32(glyphs.length * 4, at);
  out.set("glyf", glyf);
  out.set("loca", loca);
  // hmtx: every glyph its own advance
  const hmtx = new Uint8Array(glyphs.length * 4);
  let advanceMax = 0;
  let minLsb = 0x7fff;
  metrics.forEach(([a, l], i) => {
    dv(hmtx).setUint16(i * 4, a);
    dv(hmtx).setInt16(i * 4 + 2, l);
    advanceMax = Math.max(advanceMax, a);
    minLsb = Math.min(minLsb, l);
  });
  out.set("hmtx", hmtx);
  const hhea = out.get("hhea") as Uint8Array;
  dv(hhea).setUint16(10, Math.max(dv(hhea).getUint16(10), advanceMax));
  dv(hhea).setInt16(12, Math.min(dv(hhea).getInt16(12), minLsb));
  dv(hhea).setUint16(34, glyphs.length);
  // head: long loca, the bounding box of every glyph
  const head = out.get("head") as Uint8Array;
  dv(head).setInt16(50, 1);
  for (const d of donors) {
    const h = tableBytes(d.bytes, d.tables.get("head")) as Uint8Array;
    dv(head).setInt16(36, Math.min(dv(head).getInt16(36), dv(h).getInt16(36)));
    dv(head).setInt16(38, Math.min(dv(head).getInt16(38), dv(h).getInt16(38)));
    dv(head).setInt16(40, Math.max(dv(head).getInt16(40), dv(h).getInt16(40)));
    dv(head).setInt16(42, Math.max(dv(head).getInt16(42), dv(h).getInt16(42)));
  }
  // maxp: the glyph count, and the largest limits of the files
  const maxp = out.get("maxp") as Uint8Array;
  dv(maxp).setUint16(4, glyphs.length);
  if (maxp.length >= 32)
    for (const d of donors) {
      const m = tableBytes(d.bytes, d.tables.get("maxp"));
      if (!m || m.length < 32) continue;
      for (let o = 6; o < 32; o += 2)
        dv(maxp).setUint16(o, Math.max(dv(maxp).getUint16(o), dv(m).getUint16(o)));
    }
  // post: no glyph names (format 3)
  const post = t("post");
  if (post && post.length >= 32) {
    const p = new Uint8Array(post.subarray(0, 32));
    dv(p).setUint32(0, 0x00030000);
    out.set("post", p);
  }
  const baseCmap = t("cmap");
  out.set("cmap", buildCmap(cmap, baseCmap ? variationSubtable(baseCmap) : null));
  // gvar: the base's shared tuples; the appended glyphs' peaks embedded (embedPeaks)
  if (base.gvar) {
    const g = t("gvar") as Uint8Array;
    const sharedLen = base.gvar.shared.length * base.gvar.axisCount * 2;
    const padded = variations.map((x) => (x.length & 1 ? new Uint8Array([...x, 0]) : x));
    const offsetsAt = 20;
    const sharedAt = offsetsAt + (glyphs.length + 1) * 4;
    const dataAt = sharedAt + sharedLen;
    const total = dataAt + padded.reduce((n, x) => n + x.length, 0);
    const gv = new Uint8Array(total);
    const v = dv(gv);
    gv.set(g.subarray(0, 8), 0);
    v.setUint32(8, sharedAt);
    v.setUint16(12, glyphs.length);
    v.setUint16(14, (dv(g).getUint16(14) & ~1) | 1);
    v.setUint32(16, dataAt);
    const axisCount = base.gvar.axisCount;
    base.gvar.shared.forEach((s, i) => {
      gv.set(s, sharedAt + i * axisCount * 2);
    });
    let o = 0;
    padded.forEach((x, i) => {
      v.setUint32(offsetsAt + i * 4, o);
      gv.set(x, dataAt + o);
      o += x.length;
    });
    v.setUint32(offsetsAt + glyphs.length * 4, o);
    out.set("gvar", gv);
  }
  return { bytes: writeSfnt(dv(first).getUint32(0), out), added };
}

/** How many of Basic Latin's printable characters a font maps (the base of a merge has most). */
export function basicLatinCoverage(bytes: Uint8Array): number {
  const map = cmapMap(bytes);
  let n = 0;
  for (let cp = 0x20; cp <= 0x7e; cp++) if (map.has(cp)) n++;
  return n;
}
