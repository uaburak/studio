// A small PNG reader / writer for 8-bit (and 16-bit) non-interlaced PNGs, Node only (zlib).
// Used where sharp is not reachable — the device frame vendoring script
// (scripts/vendor-device-frames.mjs runs this file with Node's own type stripping) — and by the
// tests to make synthetic frames. Erasable TypeScript only: no enums, no parameter properties.
import { deflateSync, inflateSync } from "node:zlib";

export interface RgbaImage {
  width: number;
  height: number;
  /** RGBA, 4 bytes per pixel, rows top to bottom. */
  data: Uint8Array;
}

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function readU32(b: Uint8Array, at: number): number {
  return (
    (b[at] ?? 0) * 0x1000000 +
    (b[at + 1] ?? 0) * 0x10000 +
    (b[at + 2] ?? 0) * 0x100 +
    (b[at + 3] ?? 0)
  );
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** Decodes a PNG to RGBA (grey, grey + alpha, RGB, RGBA; 8 or 16 bits; not interlaced). */
export function decodePngRgba(png: Uint8Array): RgbaImage {
  if (png.length < 8 || SIGNATURE.some((v, i) => png[i] !== v)) throw new Error("not a PNG file");
  let at = 8;
  let width = 0;
  let height = 0;
  let depth = 0;
  let colorType = -1;
  const idat: Uint8Array[] = [];
  while (at + 8 <= png.length) {
    const length = readU32(png, at);
    const type = String.fromCharCode(...png.subarray(at + 4, at + 8));
    const body = png.subarray(at + 8, at + 8 + length);
    if (type === "IHDR") {
      width = readU32(body, 0);
      height = readU32(body, 4);
      depth = body[8] ?? 0;
      colorType = body[9] ?? -1;
      if ((body[12] ?? 0) !== 0) throw new Error("interlaced PNGs are not supported");
    } else if (type === "IDAT") idat.push(body);
    else if (type === "IEND") break;
    at += 12 + length;
  }
  const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[colorType];
  if (!channels || (depth !== 8 && depth !== 16) || !width || !height)
    throw new Error(`unsupported PNG (colour type ${colorType}, ${depth} bit)`);
  const raw = inflateSync(Buffer.concat(idat));
  const bpp = channels * (depth / 8);
  const stride = width * bpp;
  if (raw.length < (stride + 1) * height) throw new Error("truncated PNG data");
  const pixels = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)] ?? 0;
    const src = y * (stride + 1) + 1;
    const row = y * stride;
    for (let x = 0; x < stride; x++) {
      const v = raw[src + x] ?? 0;
      const a = x >= bpp ? (pixels[row + x - bpp] ?? 0) : 0;
      const b = y > 0 ? (pixels[row - stride + x] ?? 0) : 0;
      const c = x >= bpp && y > 0 ? (pixels[row - stride + x - bpp] ?? 0) : 0;
      let out: number;
      if (filter === 0) out = v;
      else if (filter === 1) out = v + a;
      else if (filter === 2) out = v + b;
      else if (filter === 3) out = v + ((a + b) >> 1);
      else if (filter === 4) out = v + paeth(a, b, c);
      else throw new Error(`bad PNG filter ${filter}`);
      pixels[row + x] = out & 0xff;
    }
  }
  const data = new Uint8Array(width * height * 4);
  const step = depth / 8;
  for (let i = 0, p = 0; i < width * height; i++, p += bpp) {
    const s = (k: number) => pixels[p + k * step] ?? 0;
    const o = i * 4;
    if (channels === 1) {
      data[o] = data[o + 1] = data[o + 2] = s(0);
      data[o + 3] = 255;
    } else if (channels === 2) {
      data[o] = data[o + 1] = data[o + 2] = s(0);
      data[o + 3] = s(1);
    } else {
      data[o] = s(0);
      data[o + 1] = s(1);
      data[o + 2] = s(2);
      data[o + 3] = channels === 4 ? s(3) : 255;
    }
  }
  return { width, height, data };
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = (CRC_TABLE[(c ^ b) & 0xff] ?? 0) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + body.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, body.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(body, 8);
  view.setUint32(8 + body.length, crc32(out.subarray(4, 8 + body.length)));
  return out;
}

/** Encodes RGBA pixels as an 8-bit RGBA PNG (no filtering; tests and small files). */
export function encodePngRgba(image: RgbaImage): Uint8Array {
  const { width, height, data } = image;
  const raw = new Uint8Array((width * 4 + 1) * height);
  for (let y = 0; y < height; y++)
    raw.set(data.subarray(y * width * 4, (y + 1) * width * 4), y * (width * 4 + 1) + 1);
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const parts = [
    Uint8Array.from(SIGNATURE),
    chunk("IHDR", ihdr),
    chunk("IDAT", new Uint8Array(deflateSync(raw))),
    chunk("IEND", new Uint8Array(0)),
  ];
  return new Uint8Array(Buffer.concat(parts));
}
