import { ImageZone } from "@studio/contract";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import {
  correctiveInstructions,
  evaluateAttempt,
  finalReport,
  minorLabelNote,
  minorLabelPair,
  pickBest,
} from "../src/image/attempts.ts";
import {
  colorFindings,
  compareGeometry,
  lightNormalizedDistance,
  measureCutout,
  measureCutoutRegion,
  regionWithin,
} from "../src/image/geometry.ts";
import { buildProductImagePrompt } from "../src/image/product-prompt.ts";
import { CHECK_ASPECTS } from "../src/image/verify.ts";
import {
  aimBox,
  GUIDE_COLORS,
  readLocatedBox,
  renderZoneGuide,
  zoneCompositionRule,
  zoneFitFindings,
} from "../src/image/zone.ts";

/*
 * The three faults left after the second round of real posts (2026-12-06): a tall 25 kg sack
 * reaching into the headline band, two jerrycans standing above their base line (and an embossed
 * "Stoller USA" failing the label), a white bottle in a deliberately dark scene failing the colour
 * check. The real layouts and readings, no paid call.
 */

function box(top: number, bottom: number, left: number, right: number) {
  return { x: left, y: top, width: right - left, height: bottom - top };
}

function allOk(overrides: Record<string, string> = {}) {
  return {
    passed: Object.keys(overrides).length === 0,
    items: CHECK_ASPECTS.map((aspect) => ({
      aspect,
      ok: overrides[aspect] === undefined,
      note: overrides[aspect] ?? "",
    })),
    summary: "",
  };
}

// --- 1. PERLHUMUS 25 kg sack ------------------------------------------------------------------------

/** PERLHUMUS's layout on 1080×1350 (4:5): text band 0.1042–0.2361, logos 0.909–0.9542. */
const PERL = ImageZone.parse({
  product: { top: 0.3194, bottom: 0.8667, left: 0.0556, right: 0.9444 },
  overlays: [
    { kind: "text", box: { top: 0.1042, bottom: 0.2361 } },
    { kind: "logo", box: { top: 0.909, bottom: 0.9542 } },
  ],
});
/** A 25 kg sack standing up: narrow and tall in its reference photo. */
const SACK = { productAspect: 0.6, count: 1, aspectRatio: "4:5" };

describe("PERLHUMUS: a tall sack reached into the headline band", () => {
  it("a tall product gets a lower top and a box as narrow as the product", () => {
    const plain = aimBox(PERL);
    expect(plain.top).toBeCloseTo(0.3794, 4);
    const aim = aimBox(PERL, SACK);
    // Top margin 0.09, at most 15 % of the box's 0.547: 0.082.
    expect(aim.top).toBeCloseTo(0.3194 + 0.5473 * 0.15, 4);
    expect(aim.bottom).toBeCloseTo(0.8817, 4);
    // At its aimed height (0.48) a 0.6 sack is 0.36 of the frame's width (+10 %).
    expect(aim.right - aim.left).toBeCloseTo(((0.8817 - aim.top) * 0.6 * 1.1) / 0.8, 4);
    expect((aim.left + aim.right) / 2).toBeCloseTo(0.5, 6);
    // Still above the fill check's least size (85 % of the box).
    expect(aim.bottom - aim.top).toBeGreaterThan(0.5473 * 0.85);
  });

  it("the prompt gives the width limit and allows a modest product", () => {
    const rule = zoneCompositionRule({
      zone: PERL,
      aspectRatio: "4:5",
      guideImage: 3,
      productAspect: 0.6,
    });
    expect(rule).toContain(
      "is at most 48% of the frame's height; its total width is at most 40% of the frame's width; its highest point is at least 40% of the frame's height below the top edge",
    );
    expect(rule).toContain("The product does NOT have to dominate or fill the frame");
    expect(rule).toContain("always choose a little too small");
    // Without the product's proportions nothing changes (no width limit).
    expect(zoneCompositionRule({ zone: PERL, aspectRatio: "4:5" })).not.toContain("total width");
  });

  it("the guide draws the narrow aimed box", async () => {
    const guide = await renderZoneGuide(PERL, "4:5", 1024, { productAspect: 0.6 });
    const { data, info } = await sharp(guide.bytes).raw().toBuffer({ resolveWithObject: true });
    const at = (x: number, y: number) => {
      const i = (Math.round(y * info.height) * info.width + Math.round(x * info.width)) * 3;
      return [data[i], data[i + 1], data[i + 2]];
    };
    expect(at(0.5, 0.6)).toEqual([...GUIDE_COLORS.product]);
    // Beside the sack (inside the real box, outside the sack's width): scene.
    expect(at(0.2, 0.6)).toEqual([...GUIDE_COLORS.scene]);
  });

  it("5 % into the headline loses to 2 % in with the base 6 % high (the real three tries)", () => {
    const sack = (top: number, bottom: number) => box(top, bottom, 0.33, 0.67);
    // Try 1: its top 5 % into the text band (0.2361 − 0.05).
    const t1 = zoneFitFindings(PERL, sack(0.1861, 0.8667), undefined, SACK);
    expect(t1.map((f) => f.note)).toEqual([
      "ürün üstteki metin bandına giriyor (kadraj yüksekliğinin %5 kadarı)",
    ]);
    expect(t1[0]?.severity).toBeCloseTo(1, 6);
    // The fix gives the width limit too.
    expect(t1[0]?.fix).toContain("and its width at most 40% of the frame width");
    // Try 2: 2 % into the band, its base 6 % above the box's bottom.
    const t2 = zoneFitFindings(PERL, sack(0.2161, 0.8067), undefined, SACK);
    expect(t2.map((f) => f.note)).toEqual([
      "ürün üstteki metin bandına giriyor (kadraj yüksekliğinin %2 kadarı)",
      "ürünün tabanı kutunun altından %6 yukarıda kalmış",
    ]);
    // Try 3: 7 % above its box (not in the band) and its label broken.
    const t3 = zoneFitFindings(PERL, sack(0.2494, 0.8667), undefined, SACK);
    expect(t3.map((f) => f.note)).toEqual(["ürün kutusunun üstünden %7 yukarı taşıyor"]);
    const e = [t1, t2, t3].map((zone, i) =>
      evaluateAttempt({
        strategy: "full",
        checkReport:
          i === 2
            ? allOk({ "Etiket yazısı": "beklenen 'PERLHUMUS', görselde 'PERLHUMSU'" })
            : allOk(),
        zone,
      }),
    );
    expect(e[0]?.penalty).toBeGreaterThan(e[1]?.penalty ?? 0);
    expect(pickBest(e)).toBe(1);
  });

  it("a placement correction keeps the product as it is", () => {
    const t1 = zoneFitFindings(PERL, box(0.1861, 0.8667, 0.33, 0.67), undefined, SACK);
    const problems = evaluateAttempt({ strategy: "full", checkReport: null, zone: t1 }).problems;
    const fix = correctiveInstructions(1, problems, [problems]);
    expect(fix).toContain("reaching up into the headline area at the top (never allowed)");
    expect(fix).toContain("the product itself (label text, shape, colours) stays exactly");
  });
});

// --- 2. Stoller N-HIB + K-HIB ------------------------------------------------------------------------

/** Stoller's layout: box 0.4257–0.8667, 120 px gap to the text, 61 px to the logos (1080×1350). */
const STOLLER = ImageZone.parse({
  product: { top: 0.4257, bottom: 0.8667, left: 0.0556, right: 0.9444 },
  overlays: [
    { kind: "text", box: { top: 0.0444, bottom: 0.4257 - 120 / 1350 } },
    { kind: "logo", box: { top: 0.8667 + 61 / 1350, bottom: 0.9556 } },
  ],
});

describe("Stoller: two jerrycans standing above their base line", () => {
  it("the group's joint box covers every product (one product's box read its base 7 % high)", () => {
    // The model answered one box per product: the first alone (the jerrycan further back).
    const back = [426, 120, 797, 480];
    const front = [440, 520, 866, 880];
    const joint = readLocatedBox([{ box_2d: back }, { box_2d: front }]);
    expect(joint.box?.y).toBeCloseTo(0.426, 3);
    expect((joint.box?.y ?? 0) + (joint.box?.height ?? 0)).toBeCloseTo(0.866, 3);
    expect(joint.box?.x).toBeCloseTo(0.12, 3);
    expect((joint.box?.x ?? 0) + (joint.box?.width ?? 0)).toBeCloseTo(0.88, 3);
    // Or the group box with each product's own box: the joint box again.
    const listed = readLocatedBox({
      found: true,
      box_2d: back,
      products: [
        { name: "Stoller N-HIB", box_2d: back },
        { name: "Stoller K-HIB", box_2d: front },
      ],
    });
    expect(listed.box).toEqual(joint.box);
    // One product's box alone: "base 7 % high"; the group's: it fits.
    expect(zoneFitFindings(STOLLER, box(0.426, 0.797, 0.12, 0.48)).map((f) => f.note)).toContain(
      "ürünün tabanı kutunun altından %7 yukarıda kalmış",
    );
    expect(zoneFitFindings(STOLLER, joint.box ?? box(0, 1, 0, 1))).toEqual([]);
  });

  it("the prompt puts every product's base on one line, the spare room above the group", () => {
    const rule = zoneCompositionRule({
      zone: STOLLER,
      aspectRatio: "4:5",
      productCount: 2,
      productAspect: 0.7,
    });
    expect(rule).toContain("EVERY product's base stands on that one ground line");
    expect(rule).toContain("Any spare room in that place stays ABOVE the group");
    expect(rule).toContain("never centre the group vertically");
    expect(rule).toContain("(the base of EVERY product in the group)");
    // Two 0.7 jerrycans side by side fit the box's width at the aimed height (not limited).
    expect(rule).not.toContain("limited by the width");
  });

  it("a group too wide for its box at that height: the aimed height follows the width", () => {
    const narrowBox = ImageZone.parse({
      product: { top: 0.4257, bottom: 0.8667, left: 0.2, right: 0.8 },
      overlays: STOLLER.overlays,
    });
    const subject = { productAspect: 0.75, count: 2, aspectRatio: "4:5" };
    const aim = aimBox(narrowBox, subject);
    expect(aim.widthLimited).toBe(true);
    // 0.6 of the width × 0.8 / (0.75 × 2.12) = 0.302 of the height, base on the same line.
    expect(aim.bottom).toBeCloseTo(0.8817, 4);
    expect(aim.bottom - aim.top).toBeCloseTo((0.6 * 0.8) / (0.75 * 2.12), 4);
    const rule = zoneCompositionRule({
      zone: narrowBox,
      aspectRatio: "4:5",
      productCount: 2,
      productAspect: 0.75,
    });
    expect(rule).toContain("limited by the width");
    // A group drawn that short with its base on the line fits (the width fills the box).
    expect(
      zoneFitFindings(narrowBox, box(aim.top, 0.8667, 0.21, 0.79), undefined, subject),
    ).toEqual([]);
  });

  it("with a zone, a scene element never hides the base", () => {
    const prompt = buildProductImagePrompt({
      request: "Tarlada",
      mode: "scene",
      products: [
        { product: { name: "Stoller N-HIB", category: "", description: "" }, descriptions: [] },
        { product: { name: "Stoller K-HIB", category: "", description: "" }, descriptions: [] },
      ],
      style: "",
      aspectRatio: "4:5",
      extras: { packaging: "jerrycan", zone: STOLLER, productAspect: 0.7 },
    });
    expect(prompt).toContain(
      "the bottom edge of the product stays visible where it meets the ground",
    );
    expect(prompt).not.toContain("slightly overlaps its base");
    expect(prompt).toContain("EVERY product's base stands on that one ground line");
  });

  const names = ["Stoller N-HIB", "Stoller K-HIB", "Stoller"];

  it("an embossed 'Stoller USA' read as 'Stoller' is a warning, not a label fault", () => {
    // The real note: OCR's line plus the model's.
    const note =
      "'Stoller USA' yazısı 'Stoller' olmuş; sağdaki bidonda 'Stoller USA' kabartması 'Stoller' olmuş";
    expect(minorLabelNote(note, names)).toBe(true);
    const e = evaluateAttempt({
      strategy: "full",
      checkReport: allOk({ "Etiket yazısı": note }),
      names,
    });
    expect(e).toMatchObject({ passed: true, problems: [], forgiven: ["Etiket yazısı"] });
    const report = finalReport({
      chosenReport: allOk({ "Etiket yazısı": note }),
      records: [{ attempt: 1, strategy: "full", evaluation: e }],
      chosen: 0,
    });
    const item = report?.items.find((i) => i.aspect === "Etiket yazısı");
    expect(item?.ok).toBe(true);
    expect(item?.note).toContain("kabartma");
  });

  it("the name, the brand and the type line stay faults", () => {
    expect(minorLabelPair("Stoller USA", "Stoller", names)).toBe(true);
    expect(minorLabelPair("Stoller N-HIB", "Stoller", names)).toBe(false);
    expect(minorLabelPair("Stoller N-HIB", "Stoller N-HIR", names)).toBe(false);
    expect(minorLabelPair("Stoller", "Stoler", names)).toBe(false);
    expect(minorLabelPair("ORGANİK GÜBRE", "ORGANİK", names)).toBe(false);
    expect(minorLabelPair("Bor %11", "Bor %1", names)).toBe(false);
    expect(minorLabelPair("Stoller USA", "Stoller", [])).toBe(false);
    // A clause that is not minor keeps the whole note a fault.
    expect(
      minorLabelNote(
        "sağdaki bidonda 'Stoller USA' kabartması 'Stoller' olmuş; beklenen 'N-HIB', görselde 'N-H1B'",
        names,
      ),
    ).toBe(false);
    const e = evaluateAttempt({
      strategy: "full",
      checkReport: allOk({ "Etiket yazısı": "beklenen 'Stoller N-HIB', görselde 'Stoller'" }),
      names,
    });
    expect(e.problems.map((p) => p.code)).toEqual(["label"]);
  });
});

// --- 3. Algrow NT in a dark scene --------------------------------------------------------------------

/** The white bottle's reference: one main colour #EAF0F4. */
const WHITE_BOTTLE = { aspect: 0.4, colors: [{ hex: "#EAF0F4", share: 0.8 }] };

function measure(hex: string) {
  return { aspect: 0.4, colors: [{ hex, share: 0.7 }] };
}

describe("Algrow NT: a white bottle in a dark scene", () => {
  it("the same white in less light is no colour change (#697687, #4E5B64)", () => {
    expect(lightNormalizedDistance("#EAF0F4", "#697687")).toBeLessThan(40);
    expect(lightNormalizedDistance("#EAF0F4", "#4E5B64")).toBeLessThan(40);
    expect(colorFindings(WHITE_BOTTLE, measure("#697687"))).toEqual([]);
    expect(colorFindings(WHITE_BOTTLE, measure("#4E5B64"))).toEqual([]);
    expect(
      compareGeometry(WHITE_BOTTLE, {
        box: box(0.4, 0.86, 0.4, 0.6),
        frameWidth: 1080,
        frameHeight: 1350,
        instanceAreas: [],
        measure: measure("#697687"),
      }),
    ).toEqual([]);
  });

  it("a real change of colour still fails: orange-brown, yellow, blue", () => {
    for (const hex of ["#6A3A05", "#E8D21A", "#2A5DB0"]) {
      const findings = colorFindings(WHITE_BOTTLE, measure(hex));
      expect(findings.map((f) => f.code)).toEqual(["color"]);
    }
    expect(colorFindings(WHITE_BOTTLE, measure("#6A3A05"))[0]?.note).toBe(
      "ürünün ana rengi değişmiş (görselde #6A3A05, referansta #EAF0F4)",
    );
  });

  it("the label's orange band in less light matches the reference's orange", () => {
    const withBand = {
      aspect: 0.4,
      colors: [
        { hex: "#EAF0F4", share: 0.6 },
        { hex: "#E07A10", share: 0.2 },
      ],
    };
    expect(colorFindings(withBand, measure("#6A3A05"))).toEqual([]);
  });

  it("the colour is sampled within the product's own box, not the soil under it", async () => {
    // Vision's cut-out: a white bottle (top 40 %) on a wide brown soil patch (bottom 60 %).
    const w = 200;
    const h = 300;
    const data = Buffer.alloc(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const bottle = y < 120 && x >= 70 && x < 130;
        const soil = y >= 120;
        const [r, g, b] = bottle ? [0x6a, 0x77, 0x88] : [0x6a, 0x3a, 0x05];
        data[i] = r;
        data[i + 1] = g;
        data[i + 2] = b;
        data[i + 3] = bottle || soil ? 255 : 0;
      }
    }
    const png = new Uint8Array(
      await sharp(data, { raw: { width: w, height: h, channels: 4 } })
        .png()
        .toBuffer(),
    );
    const whole = await measureCutout(png);
    expect(colorFindings(WHITE_BOTTLE, whole).map((f) => f.code)).toEqual(["color"]);
    // Vision's box 0.3–0.9 tall, the product's own box its top 0.3–0.54, x 0.45–0.55.
    const visionBox = box(0.3, 0.9, 0.35, 0.65);
    const own = box(0.3, 0.54, 0.455, 0.545);
    const region = regionWithin(visionBox, own);
    expect(region?.y).toBeCloseTo(0, 6);
    expect(region?.height).toBeCloseTo(0.4, 6);
    const inside = await measureCutoutRegion(png, region ?? box(0, 1, 0, 1));
    expect(colorFindings(WHITE_BOTTLE, inside)).toEqual([]);
    expect(regionWithin(visionBox, box(0, 0.2, 0, 0.2))).toBeNull();
  });

  it("'Algrow' read as 'Algrow NT' (the product's own name) is not a label fault", () => {
    const names = ["Algrow NT", "Stoller"];
    const note = "beklenen 'Algrow', görselde 'Algrow NT'";
    expect(minorLabelNote(note, names)).toBe(true);
    expect(
      evaluateAttempt({
        strategy: "full",
        checkReport: allOk({ "Etiket yazısı": note }),
        names,
      }).passed,
    ).toBe(true);
    // The other way round (the name lost a word) or a foreign word added: a fault.
    expect(minorLabelNote("beklenen 'Algrow NT', görselde 'Algrow'", names)).toBe(false);
    expect(minorLabelNote("beklenen 'Algrow', görselde 'Algrow XL'", names)).toBe(false);
    expect(minorLabelNote("ürün adı 'ALGROW' yerine 'ALGRAW' olmuş", names)).toBe(false);
  });
});
