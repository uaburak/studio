#!/usr/bin/env node
// Vendors Apple's official device bezels ("Product Bezels", Apple Design Resources) for Studio's
// device frames (plan Faz C1). The PNGs are Apple's and licensed to the owner (Apple Design
// Resources License): they are never committed. This script copies them, unaltered, into the
// gitignored folder the app and the worker read, and measures each one's screen opening:
//
//   apps/desktop/resources/device-frames/<id>.png         the bezels (gitignored)
//   apps/desktop/resources/device-frames/LICENSE-*.rtf    Apple's licence that came with them
//   packages/design-kit/src/device-frames/manifest.json   model, colour, orientation, file, pixel
//                                                         size, SHA-256, screen rect and corner
//                                                         radius (committed)
//
//   node scripts/vendor-device-frames.mjs [--from <extracted folder>] [--out <folder>]
//   node scripts/vendor-device-frames.mjs --check [--out <folder>]
//
// --from defaults to ~/Library/Application Support/Studio/bezel-downloads/extracted (the folder
// the downloaded "Bezel-iPhone-…" / "Bezel-iPad-…" archives were extracted to: */PNG/**/*.png).
// --check only verifies that every file of the committed manifest is in the folder with its
// SHA-256 (exit 1 otherwise); nothing is written. Studio works without the folder: the device
// frame tools then say "Cihaz çerçeveleri yüklü değil".
//
// Needs Node ≥ 24 (it runs the design-kit's TypeScript measuring code with type stripping).
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { measureBezel } from "../packages/design-kit/src/device-frames/measure.ts";
import { decodePngRgba } from "../packages/design-kit/src/render/rgba-png.ts";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MANIFEST = join(repo, "packages", "design-kit", "src", "device-frames", "manifest.json");

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? resolve(process.argv[i + 1]) : fallback;
}

const out = arg("--out", join(repo, "apps", "desktop", "resources", "device-frames"));
const from = arg(
  "--from",
  join(homedir(), "Library", "Application Support", "Studio", "bezel-downloads", "extracted"),
);

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function check() {
  if (!existsSync(MANIFEST)) {
    console.error(`[device-frames] manifest missing: ${relative(repo, MANIFEST)}`);
    return 1;
  }
  const manifest = JSON.parse(readFileSync(MANIFEST, "utf8"));
  const problems = [];
  for (const f of manifest.frames) {
    const file = join(out, f.file);
    if (!existsSync(file)) problems.push(`missing ${f.file}`);
    else if (sha256(readFileSync(file)) !== f.sha256) problems.push(`changed ${f.file}`);
  }
  if (problems.length) {
    console.error(
      `[device-frames] ${problems.length}/${manifest.frames.length} frame(s) not in ${relative(repo, out) || out}:\n  ${problems.slice(0, 12).join("\n  ")}\n` +
        "Run `node scripts/vendor-device-frames.mjs --from <extracted Product Bezels folder>`.",
    );
    return 1;
  }
  console.log(
    `[device-frames] ok: ${manifest.frames.length} frames in ${relative(repo, out) || out}`,
  );
  return 0;
}

function walk(dir) {
  const files = [];
  for (const name of readdirSync(dir)) {
    if (name.startsWith(".")) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) files.push(...walk(p));
    else files.push(p);
  }
  return files;
}

/** "iPhone 18 Pro Max - Glacier - Portrait.png" → model, colour, orientation. */
export function parseBezelName(file) {
  const m = /^(.+?) - (.+?) - (Portrait|Landscape)\.png$/i.exec(basename(file));
  if (!m) return null;
  const [, model, colour, orientation] = m;
  const family = /^iphone/i.test(model) ? "iphone" : /^ipad/i.test(model) ? "ipad" : null;
  if (!family) return null;
  const slug = (s) =>
    s
      .toLowerCase()
      .replace(/"/g, "in")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "");
  const id = `${slug(model)}-${slug(colour)}-${orientation.toLowerCase()}`;
  return { id, family, model, colour, orientation: orientation.toLowerCase() };
}

function vendor() {
  if (!existsSync(from)) {
    console.error(
      `[device-frames] source folder not found: ${from}\nDownload "Product Bezels" from developer.apple.com/design/resources, extract the archives and pass --from <folder>.`,
    );
    return 1;
  }
  const files = walk(from).filter((f) => /\.png$/i.test(f) && /[/\\]PNG[/\\]/.test(f));
  const licences = walk(from).filter((f) => /License\.rtf$/i.test(f));
  if (!files.length) {
    console.error(`[device-frames] no */PNG/*.png bezels under ${from}`);
    return 1;
  }
  mkdirSync(out, { recursive: true });
  const frames = [];
  for (const file of files) {
    const name = parseBezelName(file);
    if (!name) {
      console.warn(`[device-frames] skipped (name not understood): ${relative(from, file)}`);
      continue;
    }
    const bytes = readFileSync(file);
    const image = decodePngRgba(new Uint8Array(bytes));
    const m = measureBezel(image.data, image.width, image.height);
    copyFileSync(file, join(out, `${name.id}.png`));
    frames.push({
      ...name,
      file: `${name.id}.png`,
      source: relative(from, file),
      width: image.width,
      height: image.height,
      bytes: bytes.length,
      sha256: sha256(bytes),
      // Wecra's image key of the file (SHA-1 of its bytes): a bezel in a Wecra document is
      // recognised by it, whatever its layer is called.
      sha1: createHash("sha1").update(bytes).digest("hex"),
      ...m,
    });
    console.log(
      `[device-frames] ${name.id}: ${image.width}×${image.height}, screen ${m.screen.x},${m.screen.y} ${m.screen.width}×${m.screen.height} r${m.screenRadius}`,
    );
  }
  const order = (f) => `${f.family}|${f.model}|${f.colour}|${f.orientation}`;
  frames.sort((a, b) => order(a).localeCompare(order(b)));
  for (const lic of licences) {
    const pack = basename(dirname(lic)).replace(/^Bezel-/, "");
    copyFileSync(lic, join(out, `LICENSE-${pack.replace(/[^A-Za-z0-9-]+/g, "")}.rtf`));
  }
  const manifest = {
    version: 1,
    source: "Apple Design Resources — Product Bezels (developer.apple.com/design/resources)",
    license:
      "Apple Design Resources License: for mock-ups of software for Apple platforms; the bezels are used unaltered (scaled only) and never committed to git.",
    frames,
  };
  writeFileSync(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(
    `[device-frames] ${frames.length} frames → ${relative(repo, out)}; manifest → ${relative(repo, MANIFEST)}`,
  );
  return 0;
}

process.exit(process.argv.includes("--check") ? check() : vendor());
