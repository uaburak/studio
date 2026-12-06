import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type BrandProduct,
  ImageGeneratePayload,
  ImageZone,
  type ImageZoneInput,
  type Job,
} from "@studio/contract";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { loadAgentSettings } from "../src/agent.ts";
import { ClaudeGate } from "../src/claude/gate.ts";
import {
  correctiveInstructions,
  evaluateAttempt,
  finalReport,
  nextStep,
  pickBest,
  UNMEASURED_PLACEMENT_PENALTY,
  verticalDrift,
  withZoneNote,
} from "../src/image/attempts.ts";
import { createImageGenerateHandler, type ImageGenerateDeps } from "../src/image/handler.ts";
import {
  buildProductImagePrompt,
  HEADROOM_RULE,
  NO_OVERLAY_RULE,
} from "../src/image/product-prompt.ts";
import { CHECK_ASPECTS } from "../src/image/verify.ts";
import type { VisionModelCaller } from "../src/image/vision-model.ts";
import {
  aimBox,
  BAND_FLAT_SHARE,
  BAND_WHITE_SHARE,
  bandFindings,
  bandIsBlank,
  bottomPartWords,
  GUIDE_COLORS,
  parseLocatedBox,
  readBand,
  readLocatedBox,
  renderZoneGuide,
  shareWords,
  topOverflowTolerance,
  zoneCompositionRule,
  zoneFitFindings,
  zoneFitWarnings,
  zoneGuideEnabled,
  zoneTopFindings,
} from "../src/image/zone.ts";
import { silentLogger } from "../src/log.ts";
import type { JobContext } from "../src/registry.ts";
import type { RenderCapable } from "../src/render/handler.ts";
import { createFakeApi, type FakeApiState, fakeBrand, NOW } from "./fake-api.ts";
import { type FakeVisionOptions, fakeVision, line } from "./fake-vision.ts";

/*
 * The post's layout a picture is generated to fit (`ImageGeneratePayload.zone`, zone.ts): the
 * composition paragraph, the layout guide, the fit check and its tolerances, the blank-band
 * check and its thresholds, and the retries in the handler. No paid call: Gemini is a fake.
 */

/** The owner's example: 1080×1440, two-line headline on top, product y 460–1248, logos below. */
const POST_ZONE: ImageZone = ImageZone.parse({
  product: { top: 460 / 1440, bottom: 1248 / 1440, left: 0.2, right: 0.8 },
  overlays: [
    { kind: "text", box: { top: 0.04, bottom: 0.28 } },
    { kind: "logo", box: { top: 0.89, bottom: 0.98 } },
  ],
} satisfies ImageZoneInput);

/** No headline: the product starts higher, only the logo band. */
const NO_TEXT_ZONE: ImageZone = ImageZone.parse({
  product: { top: 0.12, bottom: 0.86, left: 0.15, right: 0.85 },
  overlays: [{ kind: "logo", box: { top: 0.89, bottom: 0.98 } }],
} satisfies ImageZoneInput);

// --- the prompt -----------------------------------------------------------------------------------

describe("zone: composition prompt", () => {
  it("speaks in relative words, never percentages", () => {
    expect(shareWords(0.33)).toBe("about a third");
    expect(shareWords(0.547)).toBe("a little more than half");
    expect(shareWords(0.13)).toBe("about an eighth");
    expect(shareWords(0.02)).toBe("only a sliver");
  });

  it("describes the owner's example layout like a photographer, with the guide named", () => {
    const rule = zoneCompositionRule({ zone: POST_ZONE, aspectRatio: "3:4", guideImage: 3 });
    expect(rule).toContain("aspect ratio 3:4");
    expect(rule).toContain("NOT be cropped, scaled or moved afterwards");
    // The words describe the AIMED box (aimBox): its top 6 % of the frame lower, its base a
    // touch lower (top 0.379, bottom 0.876 instead of 0.319 / 0.867).
    expect(rule).toContain("Camera: a medium-wide shot");
    expect(rule).toContain("fills about half of the frame's height");
    expect(rule).toContain("breathing room of a little under two fifths");
    expect(rule).toContain(
      "base (where it touches the ground) stands LOW in the frame, only about an eighth of the frame's height above the bottom edge (just above the bottom eighth of the frame), right above the area for the logos",
    );
    expect(rule).toContain("will carry the headline text later");
    expect(rule).toContain("will carry the logos later");
    expect(rule).toContain("The SAME photograph continues there");
    expect(rule).toContain("never blank");
    expect(rule).toContain("Image 3 is a LAYOUT GUIDE, not a photo");
    expect(rule).toContain("must NOT appear in the photo");
    // Numbers only in the one MEASURED LIMITS line (the aimed box as hard limits).
    const limits = rule.split("\n").filter((l) => l.includes("MEASURED LIMITS"));
    expect(limits).toEqual([
      "- MEASURED LIMITS (the result is measured against these): the product's total height, cap / handle / closure / top edge of the bag included, is at most 50% of the frame's height; its highest point is at least 38% of the frame's height below the top edge; its base is 12% of the frame's height above the bottom edge. When unsure, make the product a little smaller and lower, never bigger or higher.",
    ]);
    expect(
      rule
        .split("\n")
        .filter((l) => !l.includes("MEASURED LIMITS"))
        .join("\n"),
    ).not.toMatch(/\d+\s*%/);
    // Light or dark is the request's: the rule never forces a bright sky.
    expect(rule).not.toMatch(/bright/i);
    expect(rule).toContain("light or dark tone the scene request asks for");
  });

  it("puts the base line first, keeps the surface low, bounds the top by the headline band", () => {
    // The first real try's layout (1 L bottle, 3:4): three tries, the product too high each time.
    const zone = ImageZone.parse({
      product: { top: 0.4257, bottom: 0.8667, left: 0.0556, right: 0.9444 },
      overlays: [
        { kind: "text", box: { top: 0.0458, bottom: 0.3424 } },
        { kind: "logo", box: { top: 0.909, bottom: 0.9542 } },
      ],
    });
    const rule = zoneCompositionRule({ zone, aspectRatio: "3:4", guideImage: 2 });
    const lines = rule.split("\n");
    // The base line is the first instruction after the header.
    expect(lines[1]).toMatch(/^- MOST IMPORTANT — the base line: the product's base/);
    expect(lines[1]).toContain("tend to place the product too high");
    expect(lines[2]).toContain("directly on the ground or on a LOW, flat surface");
    expect(lines[2]).toContain("Never on a tall crate, box, stool, table, pedestal, plinth");
    // The top ends below the headline band with a gap; the camera is level and close enough.
    expect(rule).toContain(
      "its top (cap, closure, highest leaf) ends that far down from the top edge, clearly below the area for the headline text with a gap of about an eighth of the frame's height between them; no part of the product reaches higher",
    );
    expect(rule).toContain("level with the product's middle (not looking down on it)");
    expect(rule).toContain("neither smaller (camera too far) nor larger (spilling out");
    // The ground under it continues into the logo band; no plinth or table suggested there.
    expect(rule).toContain("runs on down into this band");
    expect(rule).not.toMatch(/plinth, soil|stone, plinth/);
    // The guide's ceiling and ground line are named; the magenta box is the size itself.
    expect(rule).toContain("the white line along its bottom edge is the GROUND LINE");
    expect(rule).toContain(
      "the yellow line along its top edge is the CEILING: no part of the product (cap, handle, top edge) reaches above it",
    );
    expect(rule).toContain("the magenta box is exactly the space the product fills");
    // The aimed box (top 0.479 instead of 0.426) in numbers.
    expect(rule).toContain("is at most 40% of the frame's height");
    expect(rule).toContain("at least 48% of the frame's height below the top edge");
    // The bands still carry the same scene (this part worked on the real try).
    expect(rule).toContain("The SAME photograph continues there");
    expect(rule).toContain("never blank");
    expect(bottomPartWords(0.2)).toBe("just above the bottom fifth of the frame");
    expect(bottomPartWords(0.6)).toBe("");
  });

  it("the scale hint names a low surface when a zone is given", () => {
    const base = {
      request: "Serada",
      mode: "scene" as const,
      products: [{ product, descriptions: [] }],
      style: "",
      aspectRatio: "3:4",
    };
    const withZone = buildProductImagePrompt({
      ...base,
      extras: { packaging: "bottle", netQuantity: "1 L", zone: POST_ZONE },
    });
    expect(withZone).toContain("standing on the soil, the grass or a flat stone slab");
    expect(withZone).not.toContain("standing on a bench, a table");
    const without = buildProductImagePrompt({
      ...base,
      extras: { packaging: "bottle", netQuantity: "1 L" },
    });
    expect(without).toContain("standing on a bench, a table");
  });

  it("a post without a headline: no top band, no empty sky asked for", () => {
    const rule = zoneCompositionRule({ zone: NO_TEXT_ZONE, aspectRatio: "3:4" });
    expect(rule).not.toContain("headline text later");
    expect(rule).toContain("This post has no headline");
    expect(rule).toContain("breathing room of about a sixth");
    expect(rule).not.toContain("LAYOUT GUIDE");
  });

  it("a group of products fills the box together", () => {
    const rule = zoneCompositionRule({ zone: POST_ZONE, aspectRatio: "3:4", productCount: 2 });
    expect(rule).toContain("The products stand side by side as one group");
    expect(rule).toContain("the product group");
  });

  const product = { name: "Nitro-Plus 9+B", category: "Gübre", description: "Sıvı gübre" };

  it("replaces the headroom rule in the product prompt and lists the guide last", () => {
    const prompt = buildProductImagePrompt({
      request: "Serada akşam, koyu ve sıcak tonlar",
      mode: "scene",
      products: [{ product, descriptions: [] }],
      style: "",
      aspectRatio: "3:4",
      extras: {
        forDesign: true,
        references: ["product", "closeup", "guide"],
        zone: POST_ZONE,
      },
    });
    expect(prompt).not.toContain(HEADROOM_RULE);
    expect(prompt).toContain("COMPOSITION — this photo is used exactly as generated");
    expect(prompt).toContain("- Image 1: the product");
    expect(prompt).toContain("- Image 2: a close-up of the same label");
    expect(prompt).toContain("- Image 3: a LAYOUT GUIDE");
    expect(prompt).toContain("Image 3 is a LAYOUT GUIDE");
    expect(prompt).toContain(NO_OVERLAY_RULE);
    // The request's own tone stays in the scene.
    expect(prompt).toContain("Serada akşam, koyu ve sıcak tonlar");
  });

  it("without a zone the prompt is unchanged (headroom rule for posts)", () => {
    const prompt = buildProductImagePrompt({
      request: "Serada",
      mode: "scene",
      products: [{ product, descriptions: [] }],
      style: "",
      aspectRatio: "4:5",
      extras: { forDesign: true, references: ["product"] },
    });
    expect(prompt).toContain(HEADROOM_RULE);
    expect(prompt).not.toContain("COMPOSITION —");
    expect(prompt).not.toContain("LAYOUT GUIDE");
  });

  it("a white packshot upgrade ignores the zone", () => {
    const prompt = buildProductImagePrompt({
      request: "",
      mode: "upgrade",
      products: [{ product, descriptions: [] }],
      style: "",
      aspectRatio: "1:1",
      extras: { zone: POST_ZONE },
    });
    expect(prompt).not.toContain("COMPOSITION —");
  });
});

// --- the layout guide -------------------------------------------------------------------------------

async function pixel(png: Uint8Array, x: number, y: number): Promise<number[]> {
  const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
  const i = (y * info.width + x) * info.channels;
  return [data[i] ?? -1, data[i + 1] ?? -1, data[i + 2] ?? -1];
}

describe("zone: layout guide", () => {
  it("is drawn in the target aspect ratio with flat, distinct colours", async () => {
    const guide = await renderZoneGuide(POST_ZONE, "3:4");
    expect([guide.width, guide.height]).toEqual([768, 1024]);
    const meta = await sharp(guide.bytes).metadata();
    expect([meta.format, meta.width, meta.height]).toEqual(["png", 768, 1024]);
    expect(await pixel(guide.bytes, 384, 600)).toEqual([...GUIDE_COLORS.product]);
    expect(await pixel(guide.bytes, 384, 150)).toEqual([...GUIDE_COLORS.text]);
    expect(await pixel(guide.bytes, 384, 960)).toEqual([...GUIDE_COLORS.logo]);
    // Beside the product (scene) and between the bands.
    expect(await pixel(guide.bytes, 40, 600)).toEqual([...GUIDE_COLORS.scene]);
    expect(await pixel(guide.bytes, 384, 10)).toEqual([...GUIDE_COLORS.scene]);
  });

  it("draws the aimed box with a ceiling on top and a ground line under it", async () => {
    // Real box: x 154–614, y 327–888 on 768×1024; aimed box (aimBox): y 389–897.
    const aim = aimBox(POST_ZONE);
    expect(aim.top).toBeCloseTo(POST_ZONE.product.top + 0.06, 6);
    expect(aim.bottom).toBeCloseTo(0.876, 3);
    const guide = await renderZoneGuide(POST_ZONE, "3:4");
    expect(await pixel(guide.bytes, 384, 897)).toEqual([...GUIDE_COLORS.ground]);
    expect(await pixel(guide.bytes, 125, 897)).toEqual([...GUIDE_COLORS.ground]);
    expect(await pixel(guide.bytes, 40, 897)).toEqual([...GUIDE_COLORS.scene]);
    expect(await pixel(guide.bytes, 384, 389)).toEqual([...GUIDE_COLORS.ceiling]);
    expect(await pixel(guide.bytes, 125, 389)).toEqual([...GUIDE_COLORS.ceiling]);
    // The real box's top part is not drawn: the product is asked to stay under the ceiling.
    expect(await pixel(guide.bytes, 384, 340)).toEqual([...GUIDE_COLORS.scene]);
    expect(await pixel(guide.bytes, 160, 600)).toEqual([...GUIDE_COLORS.product]);
  });

  it("follows wide ratios too", async () => {
    const guide = await renderZoneGuide(POST_ZONE, "16:9");
    expect([guide.width, guide.height]).toEqual([1024, 576]);
  });

  it("is on unless STUDIO_IMAGE_ZONE_GUIDE turns it off", () => {
    expect(zoneGuideEnabled({})).toBe(true);
    expect(zoneGuideEnabled({ STUDIO_IMAGE_ZONE_GUIDE: "1" })).toBe(true);
    for (const off of ["0", "false", "OFF", "no"]) {
      expect(zoneGuideEnabled({ STUDIO_IMAGE_ZONE_GUIDE: off })).toBe(false);
    }
  });
});

// --- the fit check ----------------------------------------------------------------------------------

/** A measured box from the zone's own terms. */
function box(top: number, bottom: number, left: number, right: number) {
  return { x: left, y: top, width: right - left, height: bottom - top };
}

const FRAME = { width: 1536, height: 2048, aspectRatio: "3:4" };

describe("zone: fit check and tolerances", () => {
  const z = POST_ZONE.product;

  it("passes a product that fills its box (a jerrycan narrower than the box)", () => {
    expect(zoneFitFindings(POST_ZONE, box(z.top, z.bottom, 0.3, 0.7), FRAME)).toEqual([]);
    // Within the tolerances: 3 % out of the box at the top and 2 % at the bottom, 5 % off centre.
    expect(
      zoneFitFindings(POST_ZONE, box(0.29, z.bottom + 0.02, 0.33, 0.77), FRAME).map((f) => f.note),
    ).toEqual([]);
    // 5 % above its box is too much, even short of the headline band.
    expect(
      zoneFitFindings(POST_ZONE, box(0.27, z.bottom, 0.3, 0.7), FRAME).map((f) => f.note),
    ).toEqual(["ürün kutusunun üstünden %5 yukarı taşıyor"]);
    // A band right on the box: 1 % into it is tolerated (a leaf tip, a cap's edge), 2 % is not.
    const tight = ImageZone.parse({
      product: { top: 0.3, bottom: 0.86 },
      overlays: [{ kind: "text", box: { top: 0, bottom: 0.3 } }],
    });
    expect(zoneFitFindings(tight, box(0.29, 0.86, 0.3, 0.7), FRAME)).toEqual([]);
    expect(zoneFitFindings(tight, box(0.28, 0.86, 0.3, 0.7), FRAME)[0]?.note).toContain(
      "metin bandına giriyor",
    );
  });

  it("a product reaching into the headline band fails with a concrete fix", () => {
    const findings = zoneFitFindings(POST_ZONE, box(0.2, z.bottom, 0.3, 0.7), FRAME);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.code).toBe("placement");
    expect(findings[0]?.note).toBe(
      "ürün üstteki metin bandına giriyor (kadraj yüksekliğinin %8 kadarı)",
    );
    expect(findings[0]?.fix).toContain("about 8% of the frame height");
    // In numbers, against the aimed box: how much smaller, how tall at most, the ceiling.
    expect(findings[0]?.fix).toContain(
      "Make the whole product about 26% smaller: its total height, cap / handle / top edge included, at most 50% of the frame height (it was 67%)",
    );
    expect(findings[0]?.fix).toContain("Keep its base on the ground line 12% of the frame height");
    expect(findings[0]?.fix).toContain(
      "Its highest point must stay at least 38% of the frame height below the top edge (it was 20%)",
    );
    expect(findings[0]?.adjust?.intoBand).toBe("headline");
  });

  it("a product standing in the logo band fails", () => {
    const findings = zoneFitFindings(POST_ZONE, box(0.4, 0.95, 0.3, 0.7), FRAME);
    expect(findings.map((f) => f.note)).toContain(
      "ürün alttaki logo bandına giriyor (kadraj yüksekliğinin %6 kadarı)",
    );
    expect(findings.find((f) => f.note.includes("logo"))?.fix).toContain("Raise the product");
  });

  it("too small, shifted, floating, wrong ratio", () => {
    const small = zoneFitFindings(POST_ZONE, box(0.6, z.bottom, 0.42, 0.58), FRAME);
    expect(small.map((f) => f.note)).toEqual([
      "ürün kutusunu doldurmuyor (kutunun yalnızca %49 kadarı)",
    ]);
    expect(small[0]?.fix).toContain("Move the camera closer");

    const shifted = zoneFitFindings(POST_ZONE, box(z.top, z.bottom, 0.4, 0.8), FRAME);
    expect(shifted.map((f) => f.note)).toEqual([
      "ürün sağa kaymış (kadraj genişliğinin %10 kadarı)",
    ]);

    const floating = zoneFitFindings(POST_ZONE, box(0.3, 0.79, 0.3, 0.7), FRAME);
    expect(floating.map((f) => f.note)).toEqual([
      "ürünün tabanı kutunun altından %8 yukarıda kalmış",
    ]);

    const ratio = zoneFitFindings(POST_ZONE, box(z.top, z.bottom, 0.3, 0.7), {
      width: 1536,
      height: 1920,
      aspectRatio: "3:4",
    });
    expect(ratio[0]?.note).toContain("oranı hedef kareyle aynı değil");
  });

  it("the closest try wins when none fits (severity in the penalty)", () => {
    const far = evaluateAttempt({
      strategy: "full",
      checkReport: null,
      zone: zoneFitFindings(POST_ZONE, box(0.1, z.bottom, 0.3, 0.7), FRAME),
    });
    const near = evaluateAttempt({
      strategy: "full",
      checkReport: null,
      zone: zoneFitFindings(POST_ZONE, box(0.25, z.bottom, 0.3, 0.7), FRAME),
    });
    expect(far.passed).toBe(false);
    expect(far.verifiable).toBe(true);
    expect(near.penalty).toBeLessThan(far.penalty);
    expect(pickBest([far, near])).toBe(1);
    const correction = correctiveInstructions(1, far.problems);
    expect(correction).toContain("CORRECTION — try 2");
    expect(correction).toContain("reaching up into the headline area");
    expect(correction).toContain("ürün üstteki metin bandına giriyor");
  });

  it("an unmeasured try is uncertain: a measured small miss wins, a large one loses", () => {
    const unmeasured = evaluateAttempt({
      strategy: "full",
      checkReport: null,
      zoneUncertain: true,
    });
    expect(unmeasured.placementUncertain).toBe(true);
    expect(unmeasured.penalty).toBe(UNMEASURED_PLACEMENT_PENALTY);
    const small = evaluateAttempt({
      strategy: "full",
      checkReport: null,
      // 2 % into the headline band.
      zone: zoneFitFindings(POST_ZONE, box(0.26, z.bottom, 0.3, 0.7), FRAME),
    });
    const large = evaluateAttempt({
      strategy: "full",
      checkReport: null,
      zone: zoneFitFindings(POST_ZONE, box(0.12, z.bottom, 0.3, 0.7), FRAME),
    });
    // Both fail on another problem (a label), so none passed: the choice is by penalty.
    const label = { code: "label" as const, note: "etiket farklı" };
    const withLabel = (e: typeof small) => ({
      ...e,
      passed: false,
      penalty: e.penalty + 5,
      problems: [...e.problems, label],
    });
    expect(pickBest([withLabel(unmeasured), withLabel(small)])).toBe(1);
    expect(pickBest([withLabel(unmeasured), withLabel(large)])).toBe(0);
  });

  it("the correction names the drift across tries and pushes harder when it repeats", () => {
    const first = evaluateAttempt({
      strategy: "full",
      checkReport: null,
      zone: zoneFitFindings(POST_ZONE, box(0.24, 0.76, 0.4, 0.6), FRAME),
    });
    expect(verticalDrift(first.problems)).toBeCloseTo(0.1067, 3);
    const once = correctiveInstructions(1, first.problems, [first.problems]);
    expect(once.split("\n")[1]).toBe(
      "- PLACEMENT FIRST: the product came out about 11% of the frame height too HIGH and too BIG, reaching up into the headline area at the top (never allowed). Make the whole product about 5% smaller: its total height, cap / handle / top edge included, at most 50% of the frame height (it was 52%); pull the camera back rather than raising it. Lower it by about 12% of the frame height so its base stands on the ground line 12% of the frame height above the bottom edge. Its highest point must stay at least 38% of the frame height below the top edge (it was 24%). Stand it directly on the ground or a low flat surface (nothing under it), camera level with it. Only the camera distance and the framing change: the product itself (label text, shape, colours) stays exactly as in the reference. (Found: ürün üstteki metin bandına giriyor (kadraj yüksekliğinin %4 kadarı); ürünün tabanı kutunun altından %11 yukarıda kalmış)",
    );
    // The findings the numbered line covers add no second, vaguer line.
    expect(once.split("\n")).toHaveLength(2);
    const second = evaluateAttempt({
      strategy: "full",
      checkReport: null,
      zone: zoneFitFindings(POST_ZONE, box(0.25, 0.78, 0.4, 0.6), FRAME),
    });
    const twice = correctiveInstructions(2, second.problems, [first.problems, second.problems]);
    expect(twice).toContain("CORRECTION — try 3");
    expect(twice.split("\n")[1]).toContain(
      "in each of the last 2 tries the product came out too HIGH and too BIG, reaching up into the headline area at the top (never allowed) (about 11%, 9% of the frame height)",
    );
    // A bigger move than the last miss (models under-correct): the lift ×1.5, at most +3 %.
    expect(twice).toContain("Lower it by about 13% of the frame height");
    expect(twice).toContain("no crate, box, table, stool, plinth or pedestal under it");
    // A try that drifted the other way breaks the run.
    const low = evaluateAttempt({
      strategy: "full",
      checkReport: null,
      zone: zoneFitFindings(POST_ZONE, box(0.4, 0.95, 0.3, 0.7), FRAME),
    });
    const flipped = correctiveInstructions(3, low.problems, [
      first.problems,
      second.problems,
      low.problems,
    ]);
    expect(flipped.split("\n")[1]).toMatch(
      /^- PLACEMENT FIRST: the product stood about \d+% of the frame height too LOW/,
    );
    // No drift (a label only): no placement line.
    expect(correctiveInstructions(1, [{ code: "label", note: "x" }])).not.toContain("PLACEMENT");
  });

  it("reads the vision model's box (fractions or percent)", () => {
    expect(parseLocatedBox({ found: true, top: 0.3, bottom: 0.9, left: 0.2, right: 0.8 })).toEqual({
      x: 0.2,
      y: 0.3,
      width: 0.6000000000000001,
      height: 0.6000000000000001,
    });
    expect(parseLocatedBox({ found: true, top: 30, bottom: 90, left: 20, right: 80 })?.y).toBe(0.3);
    expect(parseLocatedBox({ found: false, top: 0, bottom: 1, left: 0, right: 1 })).toBeNull();
    expect(parseLocatedBox({ found: true, top: 0.5, bottom: 0.5, left: 0, right: 1 })).toBeNull();
  });

  it("reads Gemini's box_2d on 0–1000 and the other usual shapes", () => {
    const expected = { x: 0.4, y: 0.3, width: 0.2, height: 0.45 };
    const close = (b: ReturnType<typeof parseLocatedBox>) => {
      expect(b).not.toBeNull();
      for (const k of ["x", "y", "width", "height"] as const) {
        expect(b?.[k]).toBeCloseTo(expected[k], 3);
      }
    };
    // Gemini's own format.
    close(parseLocatedBox({ found: true, box_2d: [300, 400, 750, 600] }));
    // The regression of the first real try: 0–1000 values in the old named fields were read as
    // percent (3, 7.5 → clamped to 1 → no height → "no product box").
    close(parseLocatedBox({ found: true, top: 300, bottom: 750, left: 400, right: 600 }));
    // Fractions and percent in box_2d, found missing or a string.
    close(parseLocatedBox({ box_2d: [0.3, 0.4, 0.75, 0.6] }));
    close(parseLocatedBox({ found: "true", box_2d: [30, 40, 75, 60] }));
    // A list of detections, a bare array, other key names, swapped edges.
    close(parseLocatedBox([{ box_2d: [300, 400, 750, 600], label: "bottle" }]));
    close(parseLocatedBox([300, 400, 750, 600]));
    close(parseLocatedBox({ bbox: { ymin: 300, xmin: 400, ymax: 750, xmax: 600 } }));
    close(parseLocatedBox({ box: { x: 0.4, y: 0.3, width: 0.2, height: 0.45 } }));
    close(parseLocatedBox({ found: true, box_2d: [750, 600, 300, 400] }));
    // Text answers: JSON in a code block, or with words around it.
    close(parseLocatedBox('```json\n{"found": true, "box_2d": [300, 400, 750, 600]}\n```'));
    close(parseLocatedBox('Here it is: {"box_2d": [300, 400, 750, 600]} done'));
    // Pixels of the picture the model saw (1152×1536).
    close(parseLocatedBox({ box_2d: [461, 461, 1152, 691] }, { width: 1152, height: 1536 }));
  });

  it("says why there is no box (for the log), with the raw answer", () => {
    expect(readLocatedBox(null)).toMatchObject({ box: null, failure: "model boş yanıt verdi" });
    expect(readLocatedBox("not json at all")).toMatchObject({
      box: null,
      failure: "yanıt JSON olarak ayrıştırılamadı",
      raw: "not json at all",
    });
    expect(readLocatedBox({ found: false, box_2d: [0, 0, 0, 0] }).failure).toBe(
      "model ürünü bulamadığını söyledi (found=false)",
    );
    expect(readLocatedBox({ found: true, label: "bottle" }).failure).toBe("yanıtta kutu alanı yok");
    expect(readLocatedBox({ box_2d: ["a", "b", "c", "d"] }).failure).toBe(
      "kutu değerleri sayı değil",
    );
    expect(readLocatedBox({ box_2d: [461, 461, 1152, 691] }).failure).toContain(
      "ölçek anlaşılamadı",
    );
    expect(readLocatedBox({ box_2d: [500, 400, 500, 600] }).failure).toBe(
      "kutunun yüksekliği ya da genişliği yok",
    );
    const long = readLocatedBox({ found: false, note: "x".repeat(400) });
    expect(long.raw?.length).toBeLessThanOrEqual(200);
  });

  it("Vision's top edge alone: a cap in the headline band counts, the crate below does not", () => {
    const z = POST_ZONE.product;
    // Bottle + tall crate: the box reaches into the headline band at the top and into the logo
    // band at the bottom, wider than the bottle.
    const crate = box(0.24, 0.95, 0.15, 0.85);
    const top = zoneTopFindings(POST_ZONE, crate);
    expect(top.map((f) => f.note)).toEqual([
      "ürün üstteki metin bandına giriyor (kadraj yüksekliğinin %4 kadarı) (Apple Vision'ın üst kenarından ölçüldü)",
    ]);
    expect(top[0]?.vertical).toBeCloseTo(0.04, 5);
    // Its top in place: nothing to say (the bottom and the sides are not judged).
    expect(zoneTopFindings(POST_ZONE, box(z.top, 0.97, 0.1, 0.9))).toEqual([]);
  });
});

// --- the band check ---------------------------------------------------------------------------------

/** A 1080×1440 picture whose top quarter is `top` and the rest busy noise. */
async function pictureWithTop(top: Buffer): Promise<Uint8Array> {
  const noise = await sharp({
    create: {
      width: 1080,
      height: 1440,
      channels: 3,
      background: "#556B2F",
      noise: { type: "gaussian", mean: 110, sigma: 40 },
    },
  })
    .png()
    .toBuffer();
  return new Uint8Array(
    await sharp(noise)
      .composite([{ input: top, left: 0, top: 0 }])
      .png()
      .toBuffer(),
  );
}

/** A vertical gradient band 1080×360 from `a` to `b` (RGB). */
async function gradient(a: number[], b: number[], noiseAmp = 0): Promise<Buffer> {
  const w = 1080;
  const h = 360;
  const data = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const t = y / (h - 1);
      for (let c = 0; c < 3; c++) {
        const jitter = noiseAmp ? Math.round((Math.random() * 2 - 1) * noiseAmp) : 0;
        data[(y * w + x) * 3 + c] = Math.max(
          0,
          Math.min(255, Math.round((a[c] ?? 0) + ((b[c] ?? 0) - (a[c] ?? 0)) * t) + jitter),
        );
      }
    }
  }
  return sharp(data, { raw: { width: w, height: h, channels: 3 } })
    .png()
    .toBuffer();
}

// --- the six real posts of 2026-12-06 ---------------------------------------------------------------

/**
 * A post layout as `postImageZone` builds it on 1080×1350: the product box 120 px (0.0889) under
 * the text block, 61 px (0.0452) above the logo strip.
 */
function postZone(top: number, bottom: number): ImageZone {
  return ImageZone.parse({
    product: { top, bottom, left: 0.0556, right: 0.9444 },
    overlays: [
      { kind: "text", box: { top: 0.0444, bottom: top - 120 / 1350 } },
      { kind: "logo", box: { top: bottom + 61 / 1350, bottom: 0.9556 } },
    ],
  });
}

describe("zone: the product came out above its box (6 real posts, 14 tries)", () => {
  // Cellerate 1 L bottle: box 0.3194–0.8667, three tries 8 %, 10 %, 7 % above it.
  const cellerate = postZone(0.3194, 0.8667);
  const narrow = (top: number, bottom: number) => box(top, bottom, 0.4, 0.6);

  it("the aimed box absorbs the measured overshoot: drawn to the aim but 8 % higher still fits", () => {
    const aim = aimBox(cellerate);
    expect(aim.top).toBeCloseTo(0.3794, 4);
    // The model's typical miss: the top 8 % of the frame above what it was asked for.
    expect(zoneFitFindings(cellerate, narrow(aim.top - 0.08, 0.8667))).toEqual([]);
    // Asked for the real box (the old prompt), the same miss failed.
    expect(zoneFitFindings(cellerate, narrow(0.3194 - 0.08, 0.8667)).map((f) => f.note)).toEqual([
      "ürün kutusunun üstünden %8 yukarı taşıyor",
    ]);
  });

  it("the gap under the headline may be used while 3 % of air stays; into the band never", () => {
    // Gap 0.0889: up to 0.0589 above the box passes (Maxtech's / Stoller's 5 % top).
    expect(zoneFitFindings(cellerate, narrow(0.3194 - 0.05, 0.8667))).toEqual([]);
    expect(zoneFitFindings(cellerate, narrow(0.3194 - 0.07, 0.8667)).map((f) => f.note)).toEqual([
      "ürün kutusunun üstünden %7 yukarı taşıyor",
    ]);
    // Perlhumus: 9 % into the text band (and its base 9 % high): both faults.
    const perl = zoneFitFindings(cellerate, narrow(0.3194 - 0.0889 - 0.09, 0.8667 - 0.09));
    expect(perl.map((f) => f.note)).toEqual([
      "ürün üstteki metin bandına giriyor (kadraj yüksekliğinin %9 kadarı)",
      "ürünün tabanı kutunun altından %9 yukarıda kalmış",
    ]);
    // Without a headline band only the plain 4 % holds.
    expect(zoneFitFindings(NO_TEXT_ZONE, box(0.07, 0.86, 0.4, 0.6)).map((f) => f.note)).toEqual([
      "ürün kutusunun üstünden %5 yukarı taşıyor",
    ]);
  });

  it("a product too big with its base on the line is told to shrink, not to move down", () => {
    const tried = evaluateAttempt({
      strategy: "full",
      checkReport: null,
      zone: zoneFitFindings(cellerate, narrow(0.3194 - 0.08, 0.8667)),
    });
    const fix = correctiveInstructions(1, tried.problems, [tried.problems]);
    expect(fix).toContain("too HIGH and too BIG");
    expect(fix).toContain(
      "Make the whole product about 20% smaller: its total height, cap / handle / top edge included, at most 50% of the frame height (it was 63%)",
    );
    expect(fix).toContain("Keep its base on the ground line 12% of the frame height");
    expect(fix).not.toContain("Lower it by");
    // The same miss again: a bigger shrink is asked (×1.5), still above the least size.
    const again = evaluateAttempt({
      strategy: "full",
      checkReport: null,
      zone: zoneFitFindings(cellerate, narrow(0.3194 - 0.1, 0.8667)),
    });
    const fix2 = correctiveInstructions(2, again.problems, [tried.problems, again.problems]);
    expect(fix2).toContain("in each of the last 2 tries the product came out too HIGH and too BIG");
    expect(fix2).toContain("change it CLEARLY more this time");
    expect(fix2).toContain("Make the whole product about 28% smaller");
    // 0.547 × (0.8 + 0.05) of the box at least: never asked below the fill check.
    expect(fix2).toContain("at most 47% of the frame height (it was 65%)");
  });

  it("a product standing too high (Stoller: top 5 % over, base 7 % up) is told to go lower", () => {
    const stoller = postZone(0.4257, 0.8667);
    const findings = zoneFitFindings(stoller, narrow(0.4257 - 0.05, 0.8667 - 0.07));
    expect(findings.map((f) => f.note)).toEqual([
      "ürünün tabanı kutunun altından %7 yukarıda kalmış",
    ]);
    const fix = correctiveInstructions(
      1,
      evaluateAttempt({ strategy: "full", checkReport: null, zone: findings }).problems,
    );
    expect(fix).toContain(
      "Lower it by about 9% of the frame height so its base stands on the ground line 12% of the frame height above the bottom edge",
    );
  });
});

const TOP_BAND = ImageZone.parse({
  product: { top: 0.3, bottom: 0.86 },
  overlays: [{ kind: "text", box: { top: 0, bottom: 0.25 } }],
});

describe("zone: blank band check (thresholds)", () => {
  it(`rejects white space and one flat colour (≥ ${BAND_FLAT_SHARE * 100} % one colour; light ≥ ${BAND_WHITE_SHARE * 100} %)`, async () => {
    const white = await pictureWithTop(await gradient([255, 255, 255], [255, 255, 255]));
    const whiteNoisy = await pictureWithTop(await gradient([250, 250, 250], [250, 250, 250], 2));
    const beige = await pictureWithTop(await gradient([214, 196, 160], [214, 196, 160], 1));
    for (const picture of [white, whiteNoisy, beige]) {
      const findings = await bandFindings(picture, TOP_BAND);
      expect(findings.map((f) => f.code)).toEqual(["blank_band"]);
    }
    expect((await bandFindings(white, TOP_BAND))[0]?.note).toContain(
      "üstteki metin bandı bembeyaz boş çıkmış",
    );
    expect((await bandFindings(beige, TOP_BAND))[0]?.note).toContain("düz tek renk");
  });

  it("keeps a calm, light, blurred sky and soft foliage (legitimate quiet scene)", async () => {
    // A pale overcast-to-light-blue sky: only ~16 levels from top to bottom.
    const paleSky = await pictureWithTop(await gradient([232, 240, 248], [248, 251, 254]));
    // A clear blue sky gradient.
    const blueSky = await pictureWithTop(await gradient([150, 190, 235], [215, 232, 248]));
    // Greenhouse foliage, heavily blurred by depth of field: soft light and dark leaf blobs
    // (coarse noise enlarged smoothly, then blurred).
    const foliage = await pictureWithTop(
      await sharp(
        await sharp({
          create: {
            width: 24,
            height: 8,
            channels: 3,
            background: "#4F7A3A",
            noise: { type: "gaussian", mean: 110, sigma: 35 },
          },
        })
          .png()
          .toBuffer(),
      )
        .resize(1080, 360, { kernel: "cubic" })
        .blur(20)
        .png()
        .toBuffer(),
    );
    for (const picture of [paleSky, blueSky, foliage]) {
      const reading = await readBand(
        picture,
        TOP_BAND.overlays[0]?.box ?? { top: 0, bottom: 0.25, left: 0, right: 1 },
      );
      expect(reading).not.toBeNull();
      expect(bandIsBlank(reading as NonNullable<typeof reading>)).toBe(false);
      expect(await bandFindings(picture, TOP_BAND)).toEqual([]);
    }
  });
});

// --- the report ---------------------------------------------------------------------------------

describe("zone: report", () => {
  it("writes the deviation of the chosen try and how it was measured", () => {
    const misfit = zoneFitFindings(POST_ZONE, box(0.2, POST_ZONE.product.bottom, 0.3, 0.7), FRAME);
    const evaluation = evaluateAttempt({
      strategy: "full",
      checkReport: { passed: true, items: [], summary: "" },
      zone: misfit,
    });
    const report = finalReport({
      chosenReport: {
        passed: false,
        items: [{ aspect: "Renkler", ok: false, note: "kapak gri" }],
        summary: "",
      },
      records: [{ attempt: 1, strategy: "full", evaluation }],
      chosen: 0,
    });
    expect(report?.items.map((i) => i.aspect)).toContain("yerleşim hatası");
    expect(withZoneNote(report, { findings: misfit, measuredBy: "vision" })).toBe(report);

    const ok = withZoneNote(
      { passed: true, items: [], summary: "Kontrol temiz." },
      { findings: [], measuredBy: "vision" },
    );
    expect(ok?.items).toEqual([
      { aspect: "Yerleşim", ok: true, note: "Ürün bölgesine oturdu (ölçüm: Apple Vision)." },
    ]);
    const blind = withZoneNote(
      { passed: true, items: [], summary: "Kontrol temiz." },
      { findings: [], measuredBy: null },
    );
    expect(blind?.summary).toContain("Ürünün yeri ölçülemedi");
  });
});

// --- the handler -------------------------------------------------------------------------------------

/** Busy noise: every band of it has texture (the band check passes). */
async function scenePicture(width = 1536, height = 2048): Promise<Uint8Array> {
  return new Uint8Array(
    await sharp({
      create: {
        width,
        height,
        channels: 3,
        background: "#556B2F",
        noise: { type: "gaussian", mean: 120, sigma: 40 },
      },
    })
      .png()
      .toBuffer(),
  );
}

function product(): BrandProduct {
  return {
    id: "prod_nitro",
    brandId: "brand_1",
    name: "Nitro-Plus 9+B",
    slug: "nitro-plus",
    description: "Sıvı gübre",
    category: "Gübre",
    tags: [],
    notes: "",
    imageAssetIds: ["asset_cover"],
    labelText: "",
    labelSource: null,
    labelReadAt: null,
    labelColors: [],
    packaging: "jerrycan",
    photoKind: "unknown",
    netQuantity: "20 L",
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function seedAsset(state: FakeApiState, id: string, bytes: Uint8Array) {
  state.assets.set(id, { bytes, contentType: "image/png" });
  state.assetRecords.push({
    id,
    brandId: "brand_1",
    kind: "image",
    source: "upload",
    objectKey: `brands/brand_1/${id}`,
    mimeType: "image/png",
    bytes: bytes.byteLength,
    sha256: "0".repeat(64),
    width: 800,
    height: 1000,
    durationMs: null,
    originalFilename: `${id}.png`,
    createdAt: NOW,
  });
}

const DESCRIBED = {
  view: "ön",
  labelLines: ["NITRO-PLUS 9+B", "Bor %11"],
  brand: "MTM Agro",
  logo: "",
  colors: [],
  patterns: "",
  materials: "plastik",
  shape: "bidon",
  proportions: "",
  closure: "beyaz kapak",
  transparency: "opak",
  otherDetails: "",
  packaging: "jerrycan",
  netQuantity: "20 L",
  aiGenerated: false,
};

const LABEL_BOX = { x: 0.3, y: 0.4, width: 0.4, height: 0.05 };
const LABEL_OCR = [
  line("NITRO-PLUS 9+B", { ...LABEL_BOX, y: 0.3 }),
  line("Bor %11", { ...LABEL_BOX, y: 0.4 }),
];

function allOk() {
  return {
    items: CHECK_ASPECTS.map((aspect) => ({ aspect, ok: true, note: "" })),
    summary: "",
  };
}

/** The vision model: describes, checks (all fine), and locates the product when asked. */
function fakeModel(located: unknown[] = []) {
  const labels: string[] = [];
  let locates = 0;
  const productVision =
    (kind: "describe" | "verify"): VisionModelCaller =>
    async (req) => {
      labels.push(req.label);
      if (kind === "describe") return { output: DESCRIBED, model: "fake" };
      if (req.label === "locate product box") {
        const out = located[Math.min(locates, located.length - 1)];
        locates++;
        if (out instanceof Error) throw out;
        return { output: out, model: "fake" };
      }
      return { output: allOk(), model: "fake" };
    };
  return { labels, productVision };
}

function geminiImage(picture: Uint8Array) {
  const prompts: string[] = [];
  const images: string[][] = [];
  const fetchFn: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as {
      contents: { parts: { text?: string; inlineData?: { data?: string } }[] }[];
      generationConfig: { imageConfig: { aspectRatio: string; imageSize: string } };
    };
    prompts.push(body.contents[0]?.parts[0]?.text ?? "");
    images.push(
      (body.contents[0]?.parts ?? []).flatMap((p) =>
        p.inlineData?.data ? [p.inlineData.data] : [],
      ),
    );
    configs.push(body.generationConfig.imageConfig);
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  inlineData: {
                    mimeType: "image/png",
                    data: Buffer.from(picture).toString("base64"),
                  },
                },
              ],
            },
          },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  const configs: { aspectRatio: string; imageSize: string }[] = [];
  return { prompts, images, configs, fetchFn };
}

const dummyRenderer: RenderCapable = {
  async render() {
    throw new Error("no render in these tests");
  },
  async renderAndLint() {
    throw new Error("unused");
  },
};

/**
 * Deps with a fake Vision whose foreground mask finds `generatedBoxes` on the generated pictures
 * in turn (the reference keeps `referenceBox`); `vision: false` means no Apple Vision at all.
 */
function deps(
  api: ImageGenerateDeps["api"],
  fetchFn: typeof fetch,
  options: {
    generatedBoxes?: { x: number; y: number; width: number; height: number }[];
    vision?: boolean;
    env?: Record<string, string>;
    productVision?: ImageGenerateDeps["productVision"];
  },
): ImageGenerateDeps {
  const referenceBox = { x: 0.25, y: 0.2, width: 0.5, height: 0.6 };
  const visionOptions: FakeVisionOptions = {
    productBox: referenceBox,
    ocr: { reference: LABEL_OCR, generated: LABEL_OCR },
  };
  const vision = fakeVision(visionOptions);
  const mask = vision.foregroundMask.bind(vision);
  let n = 0;
  vision.foregroundMask = async (file, out, opts) => {
    const boxes = options.generatedBoxes ?? [];
    visionOptions.productBox = path.basename(file).startsWith("geometry-generated")
      ? (boxes[Math.min(n++, boxes.length - 1)] ?? referenceBox)
      : referenceBox;
    return mask(file, out, opts);
  };
  if (options.vision === false) vision.available = async () => false;
  return {
    api,
    gate: new ClaudeGate({
      runner: async () => {
        throw new Error("no Claude in these tests");
      },
    }),
    settings: loadAgentSettings({ GEMINI_API_KEY: "test-key", ...(options.env ?? {}) }),
    logger: silentLogger,
    health: () => ({ state: "ok", message: "ok", checkedAt: NOW }),
    stateDir: mkdtempSync(path.join(tmpdir(), "worker-zone-")),
    renderer: () => dummyRenderer,
    imageFetch: fetchFn,
    vision,
    productVision: options.productVision ?? fakeModel().productVision,
  };
}

function jobCtx(id: string, payload: Record<string, unknown>): JobContext {
  return {
    jobId: id,
    job: {
      id,
      type: "image.generate" as Job["type"],
      status: "running",
      brandId: "brand_1",
      payload,
      createdAt: NOW,
      updatedAt: NOW,
    },
    attempt: 1,
    workerId: "mac",
    signal: new AbortController().signal,
    progress: () => {},
    log: () => {},
  };
}

function runImage(d: ImageGenerateDeps, id: string, payload: Record<string, unknown>) {
  return createImageGenerateHandler(d).run(
    ImageGeneratePayload.parse(payload),
    jobCtx(id, payload),
  ) as Promise<Record<string, unknown>>;
}

const APPROVAL = {
  kind: "product_image",
  conversationId: "conv_1",
  contentId: "cnt_1",
  slotId: "ai-image",
  productId: "prod_nitro",
};

/**
 * The product's box on a 1536×2048 (3:4, 2K) picture with the reference's pixel ratio
 * (400×600 → width/height 0.667): `top`…`bottom`, centred.
 */
function productBox(top: number, bottom: number) {
  const height = bottom - top;
  const width = (0.667 * height * 2048) / 1536;
  return { x: 0.5 - width / 2, y: top, width, height };
}

/** A box as the vision model answers it. */
function located(b: { x: number; y: number; width: number; height: number }) {
  return { found: true, top: b.y, bottom: b.y + b.height, left: b.x, right: b.x + b.width };
}

const ZONE_PAYLOAD = {
  product: { top: 460 / 1440, bottom: 1248 / 1440, left: 0.2, right: 0.8 },
  overlays: [
    { kind: "text", box: { top: 0.04, bottom: 0.28 } },
    { kind: "logo", box: { top: 0.89, bottom: 0.98 } },
  ],
};

describe("image.generate with a zone", () => {
  it("sends the guide last, retries a product in the headline band with a concrete note, keeps the fitting try", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    state.products.push(product());
    const scene = await scenePicture();
    seedAsset(state, "asset_cover", scene);
    const gemini = geminiImage(scene);
    const z = ZONE_PAYLOAD.product;
    // Vision's box does not fit on try 1, so the model is asked: it confirms (the product
    // itself reaches into the headline band). Try 2 fits by Vision: no model call.
    const model = fakeModel([located(productBox(0.2, z.bottom))]);
    const d = deps(api, gemini.fetchFn, {
      generatedBoxes: [productBox(0.2, z.bottom), productBox(z.top, z.bottom)],
      productVision: model.productVision,
    });
    const result = await runImage(d, "job_zone_a", {
      prompt: "Serada sabah, taş zemin",
      aspectRatio: "3:4",
      imageSize: "2K",
      productIds: ["prod_nitro"],
      approval: APPROVAL,
      zone: ZONE_PAYLOAD,
    });
    expect(gemini.prompts).toHaveLength(2);
    expect(model.labels.filter((l) => l === "locate product box")).toHaveLength(1);
    expect(gemini.configs[0]).toEqual({ aspectRatio: "3:4", imageSize: "2K" });
    // Image 1 the product photo, Image 2 the layout guide (last), in the target ratio.
    expect(gemini.images[0]).toHaveLength(2);
    const guide = await sharp(Buffer.from(gemini.images[0]?.[1] ?? "", "base64")).metadata();
    expect([guide.width, guide.height]).toEqual([768, 1024]);
    expect(gemini.prompts[0]).toContain("- Image 2: a LAYOUT GUIDE");
    expect(gemini.prompts[0]).toContain("Image 2 is a LAYOUT GUIDE");
    expect(gemini.prompts[0]).not.toContain(HEADROOM_RULE);
    expect(gemini.prompts[1]).toContain("CORRECTION — try 2");
    expect(gemini.prompts[1]).toContain("reaching up into the headline area");
    expect(gemini.prompts[1]).toContain("ürün üstteki metin bandına giriyor");
    expect(result).toMatchObject({ checkReport: { passed: true }, width: 1536, height: 2048 });
    const report = state.approvalCreates[0]?.checkReport;
    expect(report?.attempts?.map((a) => [a.attempt, a.passed, a.outcome])).toEqual([
      [1, false, "retried"],
      [2, true, "chosen"],
    ]);
    expect(report?.summary).toContain("Deneme 1: yerleşim hatası → yeniden üretildi");
    expect(report?.items).toContainEqual({
      aspect: "Yerleşim",
      ok: true,
      note: "Ürün bölgesine oturdu (ölçüm: Apple Vision).",
    });
  });

  it("never fits: stops at the tries, keeps the closest and writes the deviation", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    state.products.push(product());
    const scene = await scenePicture();
    seedAsset(state, "asset_cover", scene);
    const gemini = geminiImage(scene);
    const z = ZONE_PAYLOAD.product;
    const boxes = [
      productBox(0.1, z.bottom),
      productBox(0.24, z.bottom),
      productBox(0.15, z.bottom),
    ];
    const d = deps(api, gemini.fetchFn, {
      generatedBoxes: boxes,
      productVision: fakeModel(boxes.map(located)).productVision,
    });
    await runImage(d, "job_zone_b", {
      prompt: "Serada",
      aspectRatio: "3:4",
      productIds: ["prod_nitro"],
      approval: APPROVAL,
      zone: ZONE_PAYLOAD,
      maxAttempts: 3,
    });
    expect(gemini.prompts).toHaveLength(3);
    const report = state.approvalCreates[0]?.checkReport;
    expect(report?.needsReview).toBe(true);
    expect(report?.attempts?.map((a) => a.outcome)).toEqual(["retried", "chosen", "discarded"]);
    expect(report?.items?.find((i) => i.aspect === "yerleşim hatası")?.note).toBe(
      "ürün üstteki metin bandına giriyor (kadraj yüksekliğinin %4 kadarı)",
    );
  });

  it("the stone under the product runs into the logo band: Vision's box is not the product's, the model's decides (no retry)", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    state.products.push(product());
    const scene = await scenePicture();
    seedAsset(state, "asset_cover", scene);
    const gemini = geminiImage(scene);
    const z = ZONE_PAYLOAD.product;
    // Vision: product + the stone it stands on, down to 0.97 and wider than the product.
    // (Its ratio stays within the shape check's ±20 %, so only the placement is in question.)
    const withStone = { x: 0.19, y: z.top, width: 0.62, height: 0.97 - z.top };
    expect(zoneFitFindings(ImageZone.parse(ZONE_PAYLOAD), withStone).length).toBeGreaterThan(0);
    // The model: the product alone, its base on the box's bottom.
    const model = fakeModel([located(productBox(z.top, z.bottom))]);
    const d = deps(api, gemini.fetchFn, {
      generatedBoxes: [withStone],
      productVision: model.productVision,
    });
    const result = await runImage(d, "job_zone_stone", {
      prompt: "Taş kaide üstünde, serada",
      aspectRatio: "3:4",
      productIds: ["prod_nitro"],
      approval: APPROVAL,
      zone: ZONE_PAYLOAD,
    });
    expect(gemini.prompts).toHaveLength(1);
    expect(model.labels.filter((l) => l === "locate product box")).toHaveLength(1);
    // The prompt says the surface continues down into the logo band.
    expect(gemini.prompts[0]).toContain("runs on down into this band");
    expect(result).toMatchObject({ checkReport: { passed: true } });
    expect(state.approvalCreates[0]?.checkReport?.items).toContainEqual({
      aspect: "Yerleşim",
      ok: true,
      note: "Ürün bölgesine oturdu (ölçüm: yapay zekâ).",
    });
  });

  it("Vision does not fit and the model call fails: placement not measured, no fault, no retry", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    state.products.push(product());
    const scene = await scenePicture();
    seedAsset(state, "asset_cover", scene);
    const gemini = geminiImage(scene);
    const z = ZONE_PAYLOAD.product;
    const d = deps(api, gemini.fetchFn, {
      generatedBoxes: [{ x: 0.19, y: z.top, width: 0.62, height: 0.97 - z.top }],
      productVision: fakeModel([new Error("model down")]).productVision,
    });
    const result = await runImage(d, "job_zone_nomodel", {
      prompt: "Serada",
      aspectRatio: "3:4",
      productIds: ["prod_nitro"],
      approval: APPROVAL,
      zone: ZONE_PAYLOAD,
    });
    expect(gemini.prompts).toHaveLength(1);
    expect(result).toMatchObject({ checkReport: { passed: true } });
    const report = state.approvalCreates[0]?.checkReport;
    // Vision's top edge is in place: only the bottom and sides are unknown.
    expect(report?.summary).toContain(
      "Ürünün kendi kutusu okunamadı: yalnızca üst kenarı (Apple Vision) denetlendi",
    );
    expect(report?.items?.some((i) => i.aspect === "yerleşim hatası")).toBe(false);
  });

  it("a bottle on a tall crate: the shape check uses the model's box of the bottle alone (no false ratio alarm)", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    state.products.push(product());
    const scene = await scenePicture();
    seedAsset(state, "asset_cover", scene);
    const gemini = geminiImage(scene);
    const z = ZONE_PAYLOAD.product;
    // Vision: bottle + crate, far wider than the bottle (ratio ≈ 0.95 against 0.67), into the
    // logo band. Before: "şekil/oran hatası" → a paid retry.
    const crate = { x: 0.1, y: z.top, width: 0.8, height: 0.95 - z.top };
    const model = fakeModel([
      // Gemini's own format on 0–1000.
      (() => {
        const b = productBox(z.top, z.bottom);
        return {
          found: true,
          box_2d: [b.y, b.x, b.y + b.height, b.x + b.width].map((v) => Math.round(v * 1000)),
        };
      })(),
    ]);
    const d = deps(api, gemini.fetchFn, {
      generatedBoxes: [crate],
      productVision: model.productVision,
    });
    const result = await runImage(d, "job_zone_crate", {
      prompt: "Serada",
      aspectRatio: "3:4",
      productIds: ["prod_nitro"],
      approval: APPROVAL,
      zone: ZONE_PAYLOAD,
    });
    expect(gemini.prompts).toHaveLength(1);
    expect(result).toMatchObject({ checkReport: { passed: true } });
    const report = state.approvalCreates[0]?.checkReport;
    expect(report?.items?.some((i) => i.aspect === "şekil/oran hatası")).toBe(false);
    expect(report?.items).toContainEqual({
      aspect: "Yerleşim",
      ok: true,
      note: "Ürün bölgesine oturdu (ölçüm: yapay zekâ).",
    });
  });

  it("no product box from the model: the ratio is not judged, Vision's top edge is, and the log says why", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    state.products.push(product());
    const scene = await scenePicture();
    seedAsset(state, "asset_cover", scene);
    const gemini = geminiImage(scene);
    const z = ZONE_PAYLOAD.product;
    // Try 1: the cap 4 % into the headline band (the crate below makes the box wide and long).
    // Try 2: the top in place.
    const boxes = [
      { x: 0.1, y: 0.24, width: 0.8, height: 0.95 - 0.24 },
      { x: 0.1, y: z.top, width: 0.8, height: 0.95 - z.top },
    ];
    const logs: string[] = [];
    const d = deps(api, gemini.fetchFn, {
      generatedBoxes: boxes,
      productVision: fakeModel([{ found: false, box_2d: [0, 0, 0, 0] }]).productVision,
    });
    d.logger = { ...silentLogger, info: (m: string) => logs.push(m) };
    await runImage(d, "job_zone_nobox", {
      prompt: "Serada",
      aspectRatio: "3:4",
      productIds: ["prod_nitro"],
      approval: APPROVAL,
      zone: ZONE_PAYLOAD,
      maxAttempts: 2,
    });
    expect(gemini.prompts).toHaveLength(2);
    expect(
      logs.some((l) =>
        l.includes("product box not read: model ürünü bulamadığını söyledi (found=false)"),
      ),
    ).toBe(true);
    expect(logs.some((l) => l.includes("placement judged on Vision's top edge only"))).toBe(true);
    // The retry names the drift first.
    expect(gemini.prompts[1]).toContain(
      "PLACEMENT FIRST: the product came out about 4% of the frame height too HIGH",
    );
    const report = state.approvalCreates[0]?.checkReport;
    expect(report?.attempts?.map((a) => [a.attempt, a.passed, a.outcome])).toEqual([
      [1, false, "retried"],
      [2, true, "chosen"],
    ]);
    expect(report?.attempts?.[0]?.problems).toEqual([
      "yerleşim hatası: ürün üstteki metin bandına giriyor (kadraj yüksekliğinin %4 kadarı) (Apple Vision'ın üst kenarından ölçüldü)",
    ]);
    expect(report?.summary).toContain("Ürünün oranı ölçülemedi");
  });

  it("without Apple Vision asks the vision model for the product's box", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    state.products.push(product());
    const scene = await scenePicture();
    seedAsset(state, "asset_cover", scene);
    const gemini = geminiImage(scene);
    const model = fakeModel([
      { found: true, top: 0.15, bottom: 0.86, left: 0.3, right: 0.7 },
      { found: true, top: 0.33, bottom: 0.86, left: 0.3, right: 0.7 },
    ]);
    const d = deps(api, gemini.fetchFn, { vision: false, productVision: model.productVision });
    await runImage(d, "job_zone_c", {
      prompt: "Serada",
      aspectRatio: "3:4",
      productIds: ["prod_nitro"],
      approval: APPROVAL,
      zone: ZONE_PAYLOAD,
    });
    expect(model.labels.filter((l) => l === "locate product box")).toHaveLength(2);
    expect(gemini.prompts).toHaveLength(2);
    expect(gemini.prompts[1]).toContain("reaching up into the headline area");
    expect(state.approvalCreates[0]?.checkReport?.items).toContainEqual({
      aspect: "Yerleşim",
      ok: true,
      note: "Ürün bölgesine oturdu (ölçüm: yapay zekâ).",
    });
  });

  it("a blank headline band is a fault and is tried again", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    state.products.push(product());
    const scene = await scenePicture();
    seedAsset(state, "asset_cover", scene);
    // Its top 30 % is white space.
    const blank = new Uint8Array(
      await sharp(scene)
        .composite([
          {
            input: await sharp({
              create: { width: 1536, height: 614, channels: 3, background: "#FFFFFF" },
            })
              .png()
              .toBuffer(),
            left: 0,
            top: 0,
          },
        ])
        .png()
        .toBuffer(),
    );
    const gemini = geminiImage(blank);
    const z = ZONE_PAYLOAD.product;
    const d = deps(api, gemini.fetchFn, { generatedBoxes: [productBox(z.top, z.bottom)] });
    await runImage(d, "job_zone_d", {
      prompt: "Serada",
      aspectRatio: "3:4",
      productIds: ["prod_nitro"],
      approval: APPROVAL,
      zone: ZONE_PAYLOAD,
      maxAttempts: 2,
    });
    expect(gemini.prompts).toHaveLength(2);
    expect(gemini.prompts[1]).toContain("came out as a blank / flat colour area");
    expect(state.approvalCreates[0]?.checkReport?.summary).toContain("boş/düz bant");
  });

  it("STUDIO_IMAGE_ZONE_GUIDE=0 sends no guide (the composition words stay)", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    state.products.push(product());
    const scene = await scenePicture();
    seedAsset(state, "asset_cover", scene);
    const gemini = geminiImage(scene);
    const z = ZONE_PAYLOAD.product;
    const d = deps(api, gemini.fetchFn, {
      generatedBoxes: [productBox(z.top, z.bottom)],
      env: { STUDIO_IMAGE_ZONE_GUIDE: "0" },
    });
    await runImage(d, "job_zone_e", {
      prompt: "Serada",
      aspectRatio: "3:4",
      productIds: ["prod_nitro"],
      approval: APPROVAL,
      zone: ZONE_PAYLOAD,
    });
    expect(gemini.images[0]).toHaveLength(1);
    expect(gemini.prompts[0]).toContain("COMPOSITION —");
    expect(gemini.prompts[0]).not.toContain("LAYOUT GUIDE");
  });

  it("keeps the 10-picture limit: the guide replaces the last reference and is Image 10", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    const scene = await scenePicture(64, 64);
    const ids = Array.from({ length: 10 }, (_, i) => `asset_ref_${i}`);
    for (const id of ids) seedAsset(state, id, scene);
    const gemini = geminiImage(await scenePicture(768, 1024));
    const d = deps(api, gemini.fetchFn, {});
    await runImage(d, "job_zone_f", {
      prompt: "Buğday tarlası, gün batımı",
      aspectRatio: "3:4",
      referenceAssetIds: ids,
      zone: ZONE_PAYLOAD,
    });
    expect(gemini.images[0]).toHaveLength(10);
    const last = await sharp(Buffer.from(gemini.images[0]?.[9] ?? "", "base64")).metadata();
    expect([last.width, last.height]).toEqual([768, 1024]);
    expect(gemini.prompts[0]).toContain("Buğday tarlası, gün batımı");
    expect(gemini.prompts[0]).toContain("Image 10 is a LAYOUT GUIDE");
    expect(gemini.prompts[0]).toContain("the main subject");
  });
});

// --- tolerated top overflow: a warning in the report, never a fault ------------------------------

describe("zone: a top in the gap under the headline is reported as a warning", () => {
  // A real post (2026-12-06): box top 0.4257, the headline band 0.0458–0.3424 (gap 0.0833).
  const REAL_ZONE_INPUT = {
    product: { top: 0.4257, bottom: 0.8667, left: 0.0556, right: 0.9444 },
    overlays: [
      { kind: "text", box: { top: 0.0458, bottom: 0.3424 } },
      { kind: "logo", box: { top: 0.9119, bottom: 0.9556 } },
    ],
  } satisfies ImageZoneInput;
  const REAL_ZONE = ImageZone.parse(REAL_ZONE_INPUT);
  // The product's top 5 % of the frame above its box: 3 % of air left under the text.
  const over = box(0.4257 - 0.05, 0.8667, 0.4, 0.6);
  const NOTE =
    "ürün kutusunun üstünden %5 taşıyor; metinle arasında yeterli boşluk var (kadraj yüksekliğinin %3 kadarı)";

  it("passes the fit check and says so as a warning, with the numbers", () => {
    expect(topOverflowTolerance(REAL_ZONE)).toBeCloseTo(0.0533, 4);
    expect(zoneFitFindings(REAL_ZONE, over)).toEqual([]);
    expect(zoneFitWarnings(REAL_ZONE, over)).toEqual([NOTE]);
    // Within the plain 4 %, beyond the tolerance (a fault already), or with no band: no warning.
    expect(zoneFitWarnings(REAL_ZONE, box(0.4257 - 0.03, 0.8667, 0.4, 0.6))).toEqual([]);
    expect(zoneFitWarnings(REAL_ZONE, box(0.4257 - 0.07, 0.8667, 0.4, 0.6))).toEqual([]);
    expect(zoneFitWarnings(NO_TEXT_ZONE, box(0.07, 0.86, 0.4, 0.6))).toEqual([]);
  });

  it("keeps the verdict, the penalty and the retry decision; the report shows the warning", () => {
    const label = { aspect: "Etiket yazısı", ok: true, note: "" };
    const clean = { passed: true, items: [label], summary: "Kontrol temiz: ürün birebir aynı." };
    const evaluation = evaluateAttempt({
      strategy: "full",
      checkReport: clean,
      zone: zoneFitFindings(REAL_ZONE, over),
    });
    expect(evaluation).toMatchObject({ passed: true, penalty: 0, problems: [] });
    expect(nextStep(evaluation, 1, 3)).toBe("accept");
    // Beside a try that fits exactly, the scoring knows nothing of the warning.
    const exact = evaluateAttempt({
      strategy: "full",
      checkReport: clean,
      zone: zoneFitFindings(REAL_ZONE, box(0.4257, 0.8667, 0.4, 0.6)),
    });
    expect(evaluation.penalty).toBe(exact.penalty);
    expect(pickBest([evaluation, exact])).toBe(0);

    const report = withZoneNote(
      finalReport({
        chosenReport: clean,
        records: [{ attempt: 1, strategy: "full", evaluation }],
        chosen: 0,
      }),
      { findings: [], measuredBy: "vision", warnings: zoneFitWarnings(REAL_ZONE, over) },
    );
    expect(report?.passed).toBe(true);
    expect(report?.needsReview).toBeUndefined();
    expect(report?.items).toEqual([
      label,
      {
        aspect: "Yerleşim",
        ok: true,
        note: `Ürün bölgesine oturdu (ölçüm: Apple Vision). Uyarı: ${NOTE}.`,
      },
    ]);
    expect(report?.summary).toBe(`Kontrol temiz: ürün birebir aynı. Yerleşim uyarısı: ${NOTE}.`);
  });

  it("is added to the other report lines too (measured on Vision's top edge only)", () => {
    const report = withZoneNote(
      { passed: true, items: [], summary: "Kontrol temiz." },
      { findings: [], measuredBy: "vision_top", warnings: [NOTE] },
    );
    expect(report?.items).toEqual([]);
    expect(report?.summary).toMatch(/^Kontrol temiz\. Ürünün kendi kutusu okunamadı/);
    expect(report?.summary).toContain(`Yerleşim uyarısı: ${NOTE}.`);
    // Not measured: nothing to warn about.
    const blind = withZoneNote(
      { passed: true, items: [], summary: "Kontrol temiz." },
      { findings: [], measuredBy: null, warnings: [NOTE] },
    );
    expect(blind?.summary).not.toContain("Yerleşim uyarısı");
  });

  it("image.generate: one try, no retry, the stored report carries the warning", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    state.products.push(product());
    const scene = await scenePicture();
    seedAsset(state, "asset_cover", scene);
    const gemini = geminiImage(scene);
    const d = deps(api, gemini.fetchFn, {
      generatedBoxes: [productBox(0.4257 - 0.05, 0.8667)],
    });
    const result = await runImage(d, "job_zone_warn", {
      prompt: "Tarlada, sabah",
      aspectRatio: "3:4",
      productIds: ["prod_nitro"],
      approval: APPROVAL,
      zone: REAL_ZONE_INPUT,
      maxAttempts: 3,
    });
    expect(gemini.prompts).toHaveLength(1);
    expect(result).toMatchObject({ checkReport: { passed: true } });
    const report = state.approvalCreates[0]?.checkReport;
    expect(report?.needsReview).toBeUndefined();
    expect(report?.items).toContainEqual({
      aspect: "Yerleşim",
      ok: true,
      note: `Ürün bölgesine oturdu (ölçüm: Apple Vision). Uyarı: ${NOTE}.`,
    });
    expect(report?.summary).toContain(`Yerleşim uyarısı: ${NOTE}.`);
  });
});
