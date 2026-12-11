/**
 * The real `studio-vision` helper (Apple Vision on this Mac) end to end: label-preserving
 * composites (U9) and media tagging (N12). Gemini stays mocked. Skipped, with the reason, when the
 * helper is not built (`swift build -c release --package-path apps/vision-helper`).
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { loadAgentSettings } from "../src/agent.ts";
import { removeDir } from "../src/image/compose.ts";
import { placeAndVerify, prepareProduct } from "../src/image/label-pipeline.ts";
import { silentLogger } from "../src/log.ts";
import { analyzePicture } from "../src/vision/analyze.ts";
import { createVisionHelper, findVisionHelper } from "../src/vision/helper.ts";
import { createFakeApi } from "./fake-api.ts";

const bin = findVisionHelper({});
const vision = bin ? createVisionHelper({ bin, logger: silentLogger }) : null;
const reason =
  "studio-vision is not built (swift build -c release --package-path apps/vision-helper)";

/** A green bag with a white label (large text) on a busy, non-uniform backdrop. */
async function productPhoto(): Promise<Uint8Array> {
  const blobs: string[] = [];
  let seed = 42;
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  for (let i = 0; i < 40; i++) {
    const r = 10 + Math.round(rnd() * 35);
    blobs.push(
      `<circle cx="${Math.round(rnd() * 900)}" cy="${Math.round(rnd() * 1125)}" r="${r}" fill="rgb(${Math.round(rnd() * 255)},${Math.round(rnd() * 255)},${Math.round(rnd() * 255)})" fill-opacity="0.35"/>`,
    );
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="1125">
    <defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#c7a880"/><stop offset="1" stop-color="#6b4c38"/></linearGradient></defs>
    <rect width="900" height="1125" fill="url(#g)"/>
    ${blobs.join("")}
    <rect x="198" y="202" width="504" height="742" rx="28" fill="#145428"/>
    <rect x="233" y="350" width="434" height="445" fill="#fafaf5"/>
    <text x="450" y="480" font-family="Helvetica, Arial, sans-serif" font-weight="bold" font-size="64" text-anchor="middle" fill="#111">VENTA</text>
    <text x="450" y="580" font-family="Helvetica, Arial, sans-serif" font-weight="bold" font-size="64" text-anchor="middle" fill="#111">GÜBRE</text>
    <text x="450" y="680" font-family="Helvetica, Arial, sans-serif" font-weight="bold" font-size="64" text-anchor="middle" fill="#111">25 KG</text>
  </svg>`;
  return new Uint8Array(await sharp(Buffer.from(svg)).png().toBuffer());
}

/** A soft outdoor scene: sky over a field, empty lower centre. */
async function scenePng(): Promise<Uint8Array> {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1350">
    <defs><linearGradient id="s" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#9cc7f0"/><stop offset="0.55" stop-color="#e8f2fb"/>
      <stop offset="0.56" stop-color="#8a6a3c"/><stop offset="1" stop-color="#5d4526"/></linearGradient></defs>
    <rect width="1080" height="1350" fill="url(#s)"/>
    <circle cx="880" cy="180" r="70" fill="#fff3b0"/>
    <rect x="40" y="620" width="160" height="120" fill="#2f6d2f"/>
  </svg>`;
  return new Uint8Array(await sharp(Buffer.from(svg)).png().toBuffer());
}

describe.skipIf(!vision)(
  `real studio-vision helper${vision ? "" : ` (skipped: ${reason})`}`,
  () => {
    const helper = vision as NonNullable<typeof vision>;

    // The cut-and-paste pipeline is no longer used by any job (2026-11-30: product pictures are
    // always redrawn); its parts stay tested here with the real helper.
    it("U9 pipeline: cuts the product off a busy photo, composites it and reads the same label back", async () => {
      const stateDir = mkdtempSync(path.join(tmpdir(), "worker-real-vision-"));
      const deps = { vision: helper, stateDir, logger: silentLogger };
      const product = await prepareProduct(deps, await productPhoto(), undefined);
      try {
        expect(product.cutout.method).toBe("vision");
        const placed = await placeAndVerify(deps, await scenePng(), product, {});
        expect(placed.labelCheck).toMatchObject({ status: "ok", source: "ocr", missing: [] });
        expect([placed.width, placed.height]).toEqual([1080, 1350]);
        const expected = placed.labelCheck.expected.join(" ");
        expect(expected).toMatch(/VENTA/);
        expect(expected).toMatch(/25 KG/);
      } finally {
        await removeDir(product.workDir);
      }
      // The owner's text with a different number: reported, not passed off as right.
      const owned = await prepareProduct(deps, await productPhoto(), "VENTA\nGÜBRE\n50 KG");
      try {
        const placed = await placeAndVerify(deps, await scenePng(), owned, {});
        expect(placed.labelCheck).toMatchObject({ status: "mismatch", missing: ["50 KG"] });
      } finally {
        await removeDir(owned.workDir);
      }
    }, 180_000);

    it("N12: tags a picture with Turkish labels, its text, colours and a feature print", async () => {
      const analysis = await analyzePicture(
        {
          api: createFakeApi().api,
          logger: silentLogger,
          settings: loadAgentSettings({}),
          stateDir: mkdtempSync(path.join(tmpdir(), "worker-real-tags-")),
          vision: helper,
        },
        await productPhoto(),
      );
      expect(analysis.status).toBe("complete");
      // (librsvg draws Ü / Ç poorly in this fixture, so only the plain lines are checked.)
      expect(analysis.text).toMatch(/VENTA/);
      expect(analysis.text).toMatch(/25 KG/);
      expect(analysis.tags?.length ?? 0).toBeGreaterThan(0);
      expect(analysis.featurePrint?.count).toBe(768);
      expect(analysis.orientation).toBe("portrait");
      expect(analysis.colors?.length ?? 0).toBeGreaterThan(0);
    }, 180_000);

    it("Nesne seçimi: one grey mask per object, the bag first, at the masks' size", async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "worker-real-segment-"));
      const file = path.join(dir, "product.png");
      await sharp(await productPhoto()).toFile(file);
      const found = await helper.instanceMasks(file, { maxSide: 256 });
      expect([found.width, found.height]).toEqual([205, 256]);
      expect(found.objects.length).toBeGreaterThan(0);
      const bag = found.objects[0];
      // The drawn bag: x 198…702 of 900, y 202…944 of 1125.
      expect(bag?.box.x).toBeCloseTo(0.22, 1);
      expect(bag?.box.y).toBeCloseTo(0.18, 1);
      const mask = Buffer.from(bag?.png ?? "", "base64");
      expect(await sharp(mask).metadata()).toMatchObject({
        width: 205,
        height: 256,
        channels: 1,
        hasAlpha: false,
      });
      const { data } = await sharp(mask)
        .extractChannel(0)
        .raw()
        .toBuffer({ resolveWithObject: true });
      expect(data[128 * 205 + 102]).toBe(255);
      expect(data[0]).toBe(0);
    }, 180_000);
  },
);
