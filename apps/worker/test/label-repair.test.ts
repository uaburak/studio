import sharp from "sharp";
import { describe, expect, it } from "vitest";
import type { AttemptEvaluation } from "../src/image/attempts.ts";
import {
  blendRepair,
  buildLabelRepairPrompt,
  buildRepairMask,
  dilateMask,
  labelRepairEnabled,
  pixelRect,
  wantsLabelRepair,
} from "../src/image/label-repair.ts";

/*
 * Label repair (docs/URETIM-RESIM.md "Etiket onarımı"): the mask, the local overlay that keeps
 * every pixel outside the mask, and the prompt. The handler's flow is in product-pipeline.test.ts.
 */

const W = 200;
const H = 250;
const BOX = { x: 0.25, y: 0.2, width: 0.5, height: 0.6 };

/** A PNG with a different colour in every pixel (a flat picture would hide a shifted pixel). */
async function noisyPng(width = W, height = H): Promise<Uint8Array> {
  const data = Buffer.alloc(width * height * 3);
  for (let i = 0; i < width * height; i++) {
    data[i * 3] = (i * 7) % 256;
    data[i * 3 + 1] = (i * 13 + 50) % 256;
    data[i * 3 + 2] = (i * 31 + 100) % 256;
  }
  return new Uint8Array(
    await sharp(data, { raw: { width, height, channels: 3 } })
      .png()
      .toBuffer(),
  );
}

async function flat(width: number, height: number, color: string, jpeg = false) {
  const img = sharp({ create: { width, height, channels: 3, background: color } });
  return new Uint8Array(await (jpeg ? img.jpeg() : img.png()).toBuffer());
}

async function rawOf(bytes: Uint8Array) {
  return sharp(bytes).raw().toBuffer({ resolveWithObject: true });
}

function evaluation(over: Partial<AttemptEvaluation>): AttemptEvaluation {
  return {
    passed: false,
    verifiable: true,
    problems: [{ code: "label", note: "etiket yazısı: 'A' yazısı 'B' olmuş" }],
    penalty: 5.1,
    labelScore: null,
    forgiven: [],
    ...over,
  };
}

describe("label repair: when", () => {
  it("only when every problem is a label one and the check could look", () => {
    expect(wantsLabelRepair(evaluation({}))).toBe(true);
    expect(
      wantsLabelRepair(
        evaluation({
          problems: [
            { code: "label", note: "x" },
            { code: "shape", note: "y" },
          ],
        }),
      ),
    ).toBe(false);
    expect(wantsLabelRepair(evaluation({ problems: [{ code: "placement", note: "x" }] }))).toBe(
      false,
    );
    expect(wantsLabelRepair(evaluation({ passed: true, problems: [] }))).toBe(false);
    expect(wantsLabelRepair(evaluation({ verifiable: false }))).toBe(false);
    expect(wantsLabelRepair(evaluation({ problems: [] }))).toBe(false);
  });

  it("is on unless the setting turns it off", () => {
    expect(labelRepairEnabled({})).toBe(true);
    expect(labelRepairEnabled({ imageLabelRepair: true })).toBe(true);
    expect(labelRepairEnabled({ imageLabelRepair: false })).toBe(false);
  });
});

describe("label repair: mask", () => {
  it("grows a binary mask by the radius (square neighbourhood)", () => {
    const src = new Uint8Array(10 * 10);
    src[5 * 10 + 5] = 255;
    const out = dilateMask(src, 10, 10, 2);
    const white: [number, number][] = [];
    for (let y = 0; y < 10; y++)
      for (let x = 0; x < 10; x++) if (out[y * 10 + x]) white.push([x, y]);
    expect(white).toHaveLength(25);
    expect(Math.min(...white.map((p) => p[0]))).toBe(3);
    expect(Math.max(...white.map((p) => p[1]))).toBe(7);
  });

  it("the box's rectangle grown by ~2 %, the base's size, a soft edge inside the mask", async () => {
    const mask = await buildRepairMask({ width: W, height: H, box: BOX });
    expect(mask.source).toBe("box");
    const meta = await sharp(mask.png).metadata();
    expect([meta.width, meta.height]).toEqual([W, H]);
    const rect = pixelRect(BOX, W, H);
    expect(rect).toEqual({ left: 50, top: 50, width: 100, height: 150 });
    expect(mask.padPx).toBe(4); // 2 % of 150 = 3 → at least 4
    expect(mask.featherPx).toBe(2);
    const { data, info } = await rawOf(mask.png);
    const white = (x: number, y: number) => (data[(y * info.width + x) * info.channels] ?? 0) > 0;
    expect(white(100, 125)).toBe(true);
    expect(white(46, 125)).toBe(true); // 4 px left of the box
    expect(white(45, 125)).toBe(false);
    expect(white(100, 203)).toBe(true); // 4 px under the box (its bottom row is 199)
    expect(white(100, 204)).toBe(false);
    expect(white(0, 0)).toBe(false);
    // The weights: full on the product, 0 outside the mask, softening only within the margin.
    const a = (x: number, y: number) => mask.alpha[y * W + x] ?? -1;
    expect(a(100, 125)).toBe(255);
    expect(a(50, 125)).toBe(255);
    expect(a(45, 125)).toBe(0);
    expect(a(46, 125)).toBeGreaterThan(0);
    expect(a(46, 125)).toBeLessThan(255);
    for (let i = 0; i < W * H; i++) if (!mask.mask[i]) expect(mask.alpha[i]).toBe(0);
  });

  it("follows Vision's silhouette (its alpha placed on its box), not the whole box", async () => {
    // The cut-out (100×150 on the box): only its right half is the product.
    const half = await sharp({
      create: { width: 50, height: 150, channels: 4, background: { r: 0, g: 128, b: 0, alpha: 1 } },
    })
      .png()
      .toBuffer();
    const cutout = new Uint8Array(
      await sharp({
        create: {
          width: 100,
          height: 150,
          channels: 4,
          background: { r: 0, g: 0, b: 0, alpha: 0 },
        },
      })
        .composite([{ input: half, left: 50, top: 0 }])
        .png()
        .toBuffer(),
    );
    const mask = await buildRepairMask({
      width: W,
      height: H,
      box: BOX,
      cutout: { bytes: cutout, box: BOX },
    });
    expect(mask.source).toBe("silhouette");
    const at = (x: number, y: number) => mask.mask[y * W + x] ?? -1;
    expect(at(120, 125)).toBe(255); // the product
    expect(at(96, 125)).toBe(255); // within the margin left of it
    expect(at(60, 125)).toBe(0); // the transparent half of the cut-out
  });

  it("falls back to the box when the silhouette is nearly empty", async () => {
    const empty = new Uint8Array(
      await sharp({
        create: {
          width: 100,
          height: 150,
          channels: 4,
          background: { r: 0, g: 0, b: 0, alpha: 0 },
        },
      })
        .png()
        .toBuffer(),
    );
    const mask = await buildRepairMask({
      width: W,
      height: H,
      box: BOX,
      cutout: { bytes: empty, box: BOX },
    });
    expect(mask.source).toBe("box");
    expect(mask.mask[125 * W + 60]).toBe(255);
  });
});

describe("label repair: overlay", () => {
  it("keeps every pixel outside the mask exactly the base's (PNG base); the product is the edit's", async () => {
    const base = await noisyPng();
    const mask = await buildRepairMask({ width: W, height: H, box: BOX });
    // The model answers at another size and changes the whole picture (as it does).
    const edited = await flat(W * 2, H * 2, "#FF0000");
    const out = await blendRepair({
      base,
      baseMimeType: "image/png",
      edited,
      alpha: mask.alpha,
      width: W,
      height: H,
    });
    expect(out.mimeType).toBe("image/png");
    const a = await rawOf(base);
    const b = await rawOf(out.bytes);
    expect([b.info.width, b.info.height, b.info.channels]).toEqual([W, H, 3]);
    let outside = 0;
    let changedOutside = 0;
    for (let i = 0; i < W * H; i++) {
      if (mask.mask[i]) continue;
      outside++;
      for (let c = 0; c < 3; c++) if (a.data[i * 3 + c] !== b.data[i * 3 + c]) changedOutside++;
    }
    expect(outside).toBeGreaterThan(W * H * 0.5);
    expect(changedOutside).toBe(0);
    // On the product (alpha 255): the edit's own pixels.
    const i = 125 * W + 100;
    expect([b.data[i * 3], b.data[i * 3 + 1], b.data[i * 3 + 2]]).toEqual([255, 0, 0]);
    // In the soft edge: between the two.
    const j = 125 * W + 47;
    expect(mask.alpha[j]).toBeGreaterThan(0);
    expect(mask.alpha[j]).toBeLessThan(255);
    expect(b.data[j * 3]).not.toBe(a.data[j * 3]);
  });

  it("keeps the base's format (JPEG base → JPEG)", async () => {
    const base = await flat(W, H, "#1E5631", true);
    const mask = await buildRepairMask({ width: W, height: H, box: BOX });
    const out = await blendRepair({
      base,
      baseMimeType: "image/jpeg",
      edited: await flat(W, H, "#2E6641"),
      alpha: mask.alpha,
      width: W,
      height: H,
    });
    expect(out.mimeType).toBe("image/jpeg");
    expect((await sharp(out.bytes).metadata()).format).toBe("jpeg");
  });

  it("refuses weights that do not fit the base", async () => {
    await expect(
      blendRepair({
        base: await noisyPng(),
        baseMimeType: "image/png",
        edited: await flat(W, H, "#000000"),
        alpha: new Uint8Array(10),
        width: W + 1,
        height: H,
      }),
    ).rejects.toThrow();
  });
});

describe("label repair: prompt", () => {
  it("names the masked area, quotes the main lines, the findings and the references", () => {
    const text = buildLabelRepairPrompt({
      lines: ["NITRO-PLUS 9+B", "Bor %11"],
      problems: [
        { code: "label", note: "etiket yazısı: 'NITRO-PLUS 9+B' yazısı 'NITRO-PIUS 9+B' olmuş" },
      ],
      references: ["product", "closeup"],
    });
    expect(text).toContain("EDIT ONLY THE MASKED AREA");
    expect(text).toContain("WHITE is the product");
    expect(text).toContain('- "NITRO-PLUS 9+B"');
    expect(text).toContain('- "Bor %11"');
    expect(text).toContain("write I without a dot");
    expect(text).toContain("'NITRO-PLUS 9+B' yazısı 'NITRO-PIUS 9+B' olmuş");
    expect(text).toContain("1: the product; 2: a close-up of its label");
    expect(text).toContain("Do not move, resize, rotate or duplicate the product");
    const turkish = buildLabelRepairPrompt({ lines: ["BOL ÇİÇEK"], problems: [], references: [] });
    expect(turkish).toContain("keep the Turkish letters exactly");
    expect(turkish).not.toContain("quality check found");
  });
});
