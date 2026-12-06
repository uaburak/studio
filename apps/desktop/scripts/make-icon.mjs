#!/usr/bin/env node
// build/icon.svg → build/icon.icns (macOS `iconutil`) + build/icon.png (1024 px) + build/icon.ico
// (Windows: Studio.exe, the installer and the uninstaller). Rasterised with the worker's sharp
// (librsvg); run again after replacing the SVG.
//
//   node scripts/make-icon.mjs          all three from the SVG
//   node scripts/make-icon.mjs --ico    only build/icon.ico, from the existing build/icon.png
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const build = resolve(here, "..", "build");
const require = createRequire(join(here, "..", "..", "worker", "package.json"));
const sharp = require("sharp");

/** Sizes in the .ico (Explorer, the taskbar, the Start menu, the installer). */
export const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];

/**
 * A 32-bit BMP (DIB) icon image from raw RGBA pixels: what every Windows reader and NSIS's
 * makensis take (makensis fails on PNG entries below 256 px).
 */
export function dibFromRgba(size, rgba) {
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0); // BITMAPINFOHEADER
  header.writeInt32LE(size, 4);
  header.writeInt32LE(size * 2, 8); // XOR image + AND mask
  header.writeUInt16LE(1, 12); // planes
  header.writeUInt16LE(32, 14); // bits per pixel
  header.writeUInt32LE(0, 16); // BI_RGB
  const pixels = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    // bottom-up rows, BGRA
    const src = (size - 1 - y) * size * 4;
    for (let x = 0; x < size; x++) {
      const s = src + x * 4;
      const d = (y * size + x) * 4;
      pixels[d] = rgba[s + 2];
      pixels[d + 1] = rgba[s + 1];
      pixels[d + 2] = rgba[s];
      pixels[d + 3] = rgba[s + 3];
    }
  }
  // The AND mask (all 0: the alpha channel decides), rows padded to 4 bytes.
  const mask = Buffer.alloc(Math.ceil(size / 32) * 4 * size);
  return Buffer.concat([header, pixels, mask]);
}

/** A Windows .ico: BMP images below 256 px, PNG at 256 (as Windows' own icons). */
export function icoFromPngs(images) {
  const header = Buffer.alloc(6 + 16 * images.length);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(images.length, 4);
  let offset = header.length;
  images.forEach(({ size, png }, i) => {
    const at = 6 + 16 * i;
    header.writeUInt8(size >= 256 ? 0 : size, at); // width (0 = 256)
    header.writeUInt8(size >= 256 ? 0 : size, at + 1); // height
    header.writeUInt8(0, at + 2); // palette
    header.writeUInt8(0, at + 3); // reserved
    header.writeUInt16LE(1, at + 4); // planes
    header.writeUInt16LE(32, at + 6); // bits per pixel
    header.writeUInt32LE(png.length, at + 8);
    header.writeUInt32LE(offset, at + 12);
    offset += png.length;
  });
  return Buffer.concat([header, ...images.map((i) => i.png)]);
}

async function writeIco(source) {
  const images = [];
  for (const size of ICO_SIZES) {
    const resized = sharp(source).resize(size, size).ensureAlpha();
    const png =
      size >= 256
        ? await resized.png().toBuffer()
        : dibFromRgba(size, await resized.raw().toBuffer());
    images.push({ size, png });
  }
  writeFileSync(join(build, "icon.ico"), icoFromPngs(images));
  console.log(`[make-icon] ${join(build, "icon.ico")}`);
}

if (process.argv.includes("--ico")) {
  await writeIco(readFileSync(join(build, "icon.png")));
  process.exit(0);
}

const svg = readFileSync(join(build, "icon.svg"));
const set = join(tmpdir(), `studio-icon-${process.pid}.iconset`);
rmSync(set, { recursive: true, force: true });
mkdirSync(set);
const sizes = [16, 32, 64, 128, 256, 512, 1024];
for (const size of sizes) {
  const png = await sharp(svg, { density: 300 }).resize(size, size).png().toBuffer();
  const write = (name) => sharp(png).toFile(join(set, name));
  if (size <= 512) await write(`icon_${size}x${size}.png`);
  if (size >= 32) await write(`icon_${size / 2}x${size / 2}@2x.png`);
}
await sharp(svg, { density: 300 }).resize(1024, 1024).png().toFile(join(build, "icon.png"));
execFileSync("/usr/bin/iconutil", ["-c", "icns", set, "-o", join(build, "icon.icns")]);
rmSync(set, { recursive: true, force: true });
console.log(`[make-icon] ${join(build, "icon.icns")}`);
await writeIco(readFileSync(join(build, "icon.png")));
