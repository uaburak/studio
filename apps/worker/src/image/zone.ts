/**
 * The post's layout a picture has to fit (`ImageGeneratePayload.zone`, docs/URETIM-RESIM.md
 * "Bölge şablonu"): the box the product (or group of products) fills and the bands the text and
 * logo layers cover. The picture is generated to fit; it is never scaled, shifted or cropped
 * afterwards to move the product into place.
 *
 * - **Aimed box** (`aimBox`): what the prompt and the guide ask for is the product's box with its
 *   top lowered by a safety margin (and its base line a touch lower): the model draws the product
 *   a little bigger and higher than asked (6 posts, 2026-12-06: 5–10 % of the frame too high).
 * - **Prompt** (`zoneCompositionRule`): the aimed layout in a photographer's relative words
 *   (camera distance, breathing room above, how far the base stands above the bottom edge, "about
 *   a third"), then the same as hard numbers in one "MEASURED LIMITS" line (the words alone were
 *   not kept). It replaces `HEADROOM_RULE`.
 * - **Layout guide** (`renderZoneGuide`): a flat-coloured PNG of the layout in the target aspect
 *   ratio (the aimed box, a ceiling line on top, a ground line under it), sent as the LAST
 *   reference and named in the prompt as a schema only. Can be turned off with
 *   `STUDIO_IMAGE_ZONE_GUIDE=0` (its effect could not be proven without paid calls).
 * - **Fit check** (`zoneFitFindings`): the product's measured box (Apple Vision's foreground mask,
 *   else the vision model) against the REAL `zone.product`: reaching into an overlay band, spilling
 *   out of the box, too small, shifted sideways, base floating above the box's bottom. A product
 *   too high / too big carries its numbers (`adjust`) so the next try's correction is concrete.
 * - **Band check** (`bandFindings`): an overlay band that came out blank (white space, one flat
 *   colour) is a fault; the scene must continue there.
 */
import type { ImageOverlayKind, ImageZone, ImageZoneBox } from "@studio/contract";
import sharp from "sharp";
import type { VisionModelCaller } from "./vision-model.ts";
import { modelPicture } from "./vision-model.ts";

/** A normalized box, top-left origin (as Apple Vision reports it). */
export interface NormBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ZoneFinding {
  code: "placement" | "blank_band";
  /** Turkish, for the owner and the attempt report. */
  note: string;
  /** English, for the corrective prompt. */
  fix: string;
  /**
   * How far off (0…1; a headline-band intrusion up to SEVERITY_MAX); the closest try wins when
   * none fits.
   */
  severity: number;
  /**
   * Vertical drift (share of the frame height): > 0 the product stands too HIGH, < 0 too low.
   * The next try's correction compares it across tries (attempts.ts `correctiveInstructions`).
   */
  vertical?: number;
  /** Too high / too big: the measured product against the aimed box, for a numeric correction. */
  adjust?: PlacementAdjust;
}

/**
 * What a product that came out too high or too big measured, against the box the prompt aimed
 * at (`aimBox`). Shares of the frame height, from the top edge.
 */
export interface PlacementAdjust {
  /** The product's measured top and base. */
  top: number;
  base: number;
  /** The aimed top (nothing of the product above it) and the aimed base line. */
  ceiling: number;
  baseLine: number;
  /** The aimed height (the most the product may be) and the least it must still be. */
  maxHeight: number;
  minHeight: number;
  /** The aimed width (share of the frame's width), when the product's proportions are known. */
  maxWidth?: number;
  /** It reached up into this overlay band (the headline's or the logos'). */
  intoBand?: "headline" | "logo";
}

// --- tolerances (shares of the frame) -------------------------------------------------------------

/** The product may reach this far into an overlay band (shadow edges, a leaf tip). */
export const OVERLAY_INTRUSION = 0.015;
/**
 * Reaching into the headline band is the owner's worst placement fault (the text would sit on the
 * product): its severity grows this fast with the depth (5 % → 1.0, 2 % → 0.4), up to
 * SEVERITY_MAX, so a try 5 % into the text loses to one 2 % in with its base 6 % high
 * (PERLHUMUS, 2026-12-06: the 5 % try had been chosen). Other findings stay at most 1.
 */
export const TEXT_INTRUSION_WEIGHT = 20;
export const SEVERITY_MAX = 2;
/** The product may spill this far out of its box on any side (not into an overlay). */
export const BOX_OVERFLOW = 0.04;
/**
 * Above its box the product may use the designed gap under the headline band (post-layout.ts
 * `zone.gapTop`, 120 px of 1350 ≈ 0.089) as long as this much air stays between its top and the
 * band: ~40 px on a 1350 px post still reads as clear space under the text (the text fade runs
 * further down anyway). Reaching INTO the band stays a fault (OVERLAY_INTRUSION).
 */
export const TEXT_AIR_MIN = 0.03;
/** The product's box must fill at least this share of the zone box (height or width). */
export const FILL_MIN = 0.8;
/** The product's centre may be this far off the box's centre, left to right. */
export const CENTER_SHIFT = 0.06;
/** The product's base may float this far above the box's bottom. */
export const BASE_LIFT = 0.05;
/** The picture's width / height may differ this much (relative) from the target aspect ratio. */
export const ASPECT_SLACK = 0.02;

/** An overlay band is "blank" when at least this share of it is one colour (±BAND_COLOR_TOL). */
export const BAND_FLAT_SHARE = 0.95;
/** A light band (mean luminance ≥ BAND_LIGHT_LUMA) is already blank at this share. */
export const BAND_WHITE_SHARE = 0.85;
export const BAND_LIGHT_LUMA = 235;
/** Two pixels are "the same colour" when no channel differs by more than this. */
export const BAND_COLOR_TOL = 4;
/** Bands thinner than this share of the frame are not checked. */
const BAND_MIN_HEIGHT = 0.02;

// --- the layout -------------------------------------------------------------------------------------

/** "3:4" → 0.75 (width / height); null when it does not parse. */
export function aspectValue(aspectRatio: string): number | null {
  const m = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(aspectRatio.trim());
  if (!m?.[1] || !m[2]) return null;
  const w = Number.parseFloat(m[1]);
  const h = Number.parseFloat(m[2]);
  return w > 0 && h > 0 ? w / h : null;
}

function boxOf(b: ImageZoneBox): { top: number; bottom: number; left: number; right: number } {
  return { top: b.top, bottom: b.bottom, left: b.left ?? 0, right: b.right ?? 1 };
}

const midOf = (b: ImageZoneBox) => (b.top + b.bottom) / 2;

/** The overlay band nearest above the product's box (its bottom edge bounds the product's top). */
function bandAboveOf(zone: ImageZone) {
  const productMid = midOf(zone.product);
  return (zone.overlays ?? [])
    .filter((o) => midOf(o.box) < productMid)
    .sort((a, b) => b.box.bottom - a.box.bottom)[0];
}

/** The overlay band nearest below the product's box (the base line sits just above it). */
function bandBelowOf(zone: ImageZone) {
  const productMid = midOf(zone.product);
  return (zone.overlays ?? [])
    .filter((o) => midOf(o.box) >= productMid)
    .sort((a, b) => a.box.top - b.box.top)[0];
}

/**
 * The aimed box's top sits this far (share of the frame height) below the real box's top, at most
 * AIM_TOP_SHARE of the box's height. Six real posts (2026-12-06, 14 tries) came out 5–10 % of the
 * frame above the box's top every time, with the box itself described: the model draws the product
 * a little bigger and higher than asked. So the prompt and the guide ask for a smaller, lower
 * product; the check still measures against the real box, so an overshoot of that size fits.
 */
export const AIM_TOP_MARGIN = 0.06;
export const AIM_TOP_SHARE = 0.12;
/**
 * A tall, narrow product (one product, reference width / height under TALL_ASPECT: a 25 kg sack
 * standing up) gets a bigger margin: PERLHUMUS (2026-12-06) came out with its top at ~0.19–0.27
 * for a box from 0.32, i.e. 5 % into the headline band, with the 0.06 margin. At most
 * AIM_TOP_SHARE_TALL of the box's height, so the aimed height stays above the fill check's least
 * size (FILL_MIN + 0.05 of the box).
 */
export const TALL_ASPECT = 0.7;
export const AIM_TOP_MARGIN_TALL = 0.09;
export const AIM_TOP_SHARE_TALL = 0.15;
/** The aimed base line sits up to this far below the box's bottom (bases came out too high). */
export const AIM_BASE_DROP = 0.015;
/** Gap between products standing side by side, as a share of one product's width. */
export const GROUP_GAP = 0.12;
/** The stated width limit allows this much for a three-quarter view (wider than the photo). */
export const WIDTH_SLACK = 1.1;

/**
 * What stands in the box, when known: the product's own proportions (its reference cut-out's
 * width / height), how many products stand side by side, and the picture's aspect ratio. With
 * these the aimed box takes the product's real shape (`aimBox`); without them it is the box.
 */
export interface ZoneSubject {
  productAspect?: number | null | undefined;
  count?: number | undefined;
  aspectRatio?: string | undefined;
}

/** Width / height of the whole group (side by side, with gaps); null when not known. */
export function groupAspect(subject: ZoneSubject): number | null {
  const a = subject.productAspect;
  if (!a || !Number.isFinite(a) || a <= 0) return null;
  const n = Math.max(1, subject.count ?? 1);
  return a * (n + GROUP_GAP * (n - 1));
}

export interface AimedBox {
  top: number;
  bottom: number;
  left: number;
  right: number;
  /**
   * The group (or a wide product) is limited by the box's WIDTH: at the box's width it is
   * shorter than the box, so the aimed top is lower (the spare room stays above it).
   */
  widthLimited?: boolean;
}

/**
 * The box the prompt and the layout guide ask for: the real box with its top lowered (a safety
 * margin for the model's overshoot) and its base line a touch lower (never into the band below).
 * When the product's proportions are known (`subject`) the box takes its shape: as wide as the
 * product is at that height (a tall sack gets a narrow box, and a bigger top margin), or, when
 * the group is too wide for the box at that height, as tall as the group is at the box's width,
 * its base on the same line. The fit check stays on the real box (`zoneFitFindings`).
 */
export function aimBox(zone: ImageZone, subject: ZoneSubject = {}): AimedBox {
  const p = boxOf(zone.product);
  const h = p.bottom - p.top;
  const below = bandBelowOf(zone);
  const room = (below ? below.box.top : 1) - p.bottom;
  const drop = Math.max(0, Math.min(AIM_BASE_DROP, room * 0.4));
  const count = Math.max(1, subject.count ?? 1);
  const aspect = groupAspect(subject);
  const tall = count === 1 && aspect !== null && aspect < TALL_ASPECT;
  const margin = tall
    ? Math.min(AIM_TOP_MARGIN_TALL, h * AIM_TOP_SHARE_TALL)
    : Math.min(AIM_TOP_MARGIN, h * AIM_TOP_SHARE);
  const out: AimedBox = {
    top: p.top + margin,
    bottom: p.bottom + drop,
    left: p.left,
    right: p.right,
  };
  const frame = subject.aspectRatio ? aspectValue(subject.aspectRatio) : null;
  if (aspect === null || !frame) return out;
  const aimH = out.bottom - out.top;
  const boxW = p.right - p.left;
  // Width (share of the frame's width) the product has at the aimed height.
  const needW = (aimH * aspect) / frame;
  if (needW > boxW) {
    // Too wide at that height: the box's width decides, the height follows, the base stays.
    out.top = out.bottom - (boxW * frame) / aspect;
    out.widthLimited = true;
    return out;
  }
  const w = Math.min(boxW, needW * WIDTH_SLACK);
  const cx = (p.left + p.right) / 2;
  out.left = cx - w / 2;
  out.right = cx + w / 2;
  return out;
}

/** How far the product's top may rise above its box (into the gap under the headline band). */
export function topOverflowTolerance(zone: ImageZone): number {
  const above = bandAboveOf(zone);
  if (!above) return BOX_OVERFLOW;
  return Math.max(BOX_OVERFLOW, zone.product.top - above.box.bottom - TEXT_AIR_MIN);
}

const FRACTIONS: [number, string][] = [
  [1 / 10, "a tenth"],
  [1 / 8, "an eighth"],
  [1 / 6, "a sixth"],
  [1 / 5, "a fifth"],
  [1 / 4, "a quarter"],
  [1 / 3, "a third"],
  [2 / 5, "two fifths"],
  [1 / 2, "half"],
  [3 / 5, "three fifths"],
  [2 / 3, "two thirds"],
  [3 / 4, "three quarters"],
  [4 / 5, "four fifths"],
  [9 / 10, "nine tenths"],
];

/** 0.32 → "about a third"; words, never a percentage (the image model does not keep those). */
export function shareWords(share: number): string {
  if (share < 0.04) return "only a sliver";
  if (share > 0.95) return "all";
  let best = FRACTIONS[0] as [number, string];
  for (const f of FRACTIONS) {
    if (Math.abs(f[0] - share) < Math.abs(best[0] - share)) best = f;
  }
  const diff = share - best[0];
  const hedge =
    Math.abs(diff) < 0.02 ? "about" : diff > 0 ? "a little more than" : "a little under";
  return `${hedge} ${best[1]}`;
}

/** The camera distance for a product this tall in the frame. */
export function cameraDistance(productHeight: number): string {
  if (productHeight >= 0.75) return "a close shot, the camera near the product";
  if (productHeight >= 0.5) return "a medium shot";
  if (productHeight >= 0.3) return "a medium-wide shot with the camera pulled back";
  return "a wide shot with the camera well back";
}

const OVERLAY_WORDS: Record<ImageOverlayKind, string> = {
  text: "the headline text",
  logo: "the logos",
};

/**
 * Colours of the layout guide (flat, far from any scene colour): the scene, the product's (aimed)
 * box, the bands, the ground line under the box (where the product's base stands) and the ceiling
 * along its top (nothing of the product above it).
 */
export const GUIDE_COLORS = {
  scene: [128, 128, 128],
  product: [255, 0, 255],
  text: [0, 90, 255],
  logo: [255, 140, 0],
  ground: [255, 255, 255],
  ceiling: [255, 230, 0],
} as const;

/** "a fifth" → "fifth": the bottom part of the frame the base stands just above. */
const BOTTOM_PARTS: [number, string][] = [
  [1 / 10, "tenth"],
  [1 / 8, "eighth"],
  [1 / 6, "sixth"],
  [1 / 5, "fifth"],
  [1 / 4, "quarter"],
  [1 / 3, "third"],
];

/** 0.13 → "just above the bottom eighth of the frame"; "" when the base is not low (≥ 0.4). */
export function bottomPartWords(share: number): string {
  if (share < 0.04 || share >= 0.4) return "";
  let best = BOTTOM_PARTS[0] as [number, string];
  for (const f of BOTTOM_PARTS) {
    if (Math.abs(f[0] - share) < Math.abs(best[0] - share)) best = f;
  }
  return `just above the bottom ${best[1]} of the frame`;
}

/**
 * The composition paragraph for a zone (scene mode; replaces `HEADROOM_RULE`). `guideImage` is
 * the 1-based number of the layout guide among the attached pictures (absent: no guide sent).
 *
 * The first real try (2026-12-06, a 1 L bottle, 3 paid tries) put the product too high every
 * time: on a tall wooden crate, its cap in the headline band, its base well above its place. So
 * the BASE LINE is the first and strongest instruction, the surface is low and level with it,
 * the top is bounded by the headline band, and the camera is level with the product.
 */
export function zoneCompositionRule(input: {
  zone: ImageZone;
  aspectRatio: string;
  productCount?: number;
  guideImage?: number | undefined;
  /** One product's width / height in its reference photo (cut-out), when measured. */
  productAspect?: number | null | undefined;
}): string {
  const count = input.productCount ?? 1;
  // Everything the model is told is the AIMED box (smaller, lower, in the product's own shape
  // when known: `aimBox`); the check measures against the real one.
  const shaped = count > 0 && groupAspect({ productAspect: input.productAspect }) !== null;
  const p = aimBox(
    input.zone,
    shaped ? { productAspect: input.productAspect, count, aspectRatio: input.aspectRatio } : {},
  );
  const h = p.bottom - p.top;
  const w = p.right - p.left;
  const cx = (p.left + p.right) / 2;
  const group = count > 1;
  // What fills the box: the product, the group of products, or (no product) the main subject.
  const subject = group ? "the product group" : count === 0 ? "the main subject" : "the product";
  const Subject = subject.charAt(0).toUpperCase() + subject.slice(1);
  const overlays = input.zone.overlays ?? [];
  const productMid = midOf(input.zone.product);
  const bandAbove = bandAboveOf(input.zone);
  const bandBelow = bandBelowOf(input.zone);
  const baseGap = 1 - p.bottom;
  const part = bottomPartWords(baseGap);
  const topGap = bandAbove ? p.top - bandAbove.box.bottom : 0;
  const lines: string[] = [
    `COMPOSITION — this photo is used exactly as generated in a post layout (aspect ratio ${input.aspectRatio}); it will NOT be cropped, scaled or moved afterwards, so frame it right in camera:`,
    baseGap >= 0.04
      ? `- MOST IMPORTANT — the base line: ${subject}'s base (where it touches the ground) stands LOW in the frame, only ${shareWords(baseGap)} of the frame's height above the bottom edge${part ? ` (${part})` : ""}${bandBelow ? `, right above the area for ${OVERLAY_WORDS[bandBelow.kind]}` : ""}. Image models tend to place the product too high: put its base down on this line, never higher.`
      : `- MOST IMPORTANT — the base line: ${subject}'s base is near the bottom edge of the frame.`,
    `- ${Subject} stands directly on the ground or on a LOW, flat surface (soil, grass, a flat stone slab, a low board) whose top is level with that base line. Never on a tall crate, box, stool, table, pedestal, plinth, stack or raised shelf: anything under ${subject} lifts it up in the frame.`,
    p.top >= 0.04
      ? `- Above ${subject} there is breathing room of ${shareWords(p.top)} of the frame's height: its top (cap, closure, highest leaf) ends that far down from the top edge${bandAbove ? `, clearly below the area for ${OVERLAY_WORDS[bandAbove.kind]}${topGap >= 0.04 ? ` with a gap of ${shareWords(topGap)} of the frame's height between them` : " with a little air between them"}` : ""}; no part of ${subject} reaches higher.`
      : `- ${Subject} reaches almost to the top edge of the frame.`,
    `- Camera: ${cameraDistance(h)}, level with ${subject}'s middle (not looking down on it), just close enough that ${subject} fills ${shareWords(h)} of the frame's height from the base line up${w < 0.9 ? ` and at most ${shareWords(w)} of its width` : ""}: neither smaller (camera too far) nor larger (spilling out of its place).`,
    // The same layout as hard numbers: the words above were not kept on their own (6 posts,
    // 2026-12-06: the product 5–10 % of the frame too high every time). Measured on the result.
    `- MEASURED LIMITS (the result is measured against these): ${subject}'s total height, ${group ? "every cap, handle and top edge" : "cap / handle / closure / top edge of the bag"} included, is at most ${pn(h)}% of the frame's height${shaped ? `; its total width is at most ${pn(w)}% of the frame's width` : ""}; its highest point is at least ${pn(p.top)}% of the frame's height below the top edge; its base is ${pn(baseGap)}% of the frame's height above the bottom edge${group ? " (the base of EVERY product in the group)" : ""}. When unsure, make ${subject} a little smaller and lower, never bigger or higher.`,
    // A big or tall pack (a 25 kg sack) was drawn "at true scale" ever bigger, into the headline
    // band (PERLHUMUS, 2026-12-06): the permission to look modest is said out loud.
    ...(count > 0
      ? [
          `- ${Subject} does NOT have to dominate or fill the frame: the scene stays visible around it, and it may look modest in this scene. Between a little too small and reaching above its place, always choose a little too small.`,
        ]
      : []),
    ...(group
      ? [
          `- The products stand side by side as one group, on the same base line: EVERY product's base stands on that one ground line, none set further back, higher up or on a raised surface; the group together fills the place described here.${p.widthLimited ? " The group is limited by the width: side by side it is shorter than its place is tall." : ""} Any spare room in that place stays ABOVE the group, as scene: never centre the group vertically, its base always on the line.`,
        ]
      : []),
    Math.abs(cx - 0.5) <= 0.05
      ? "- Left to right it is centred."
      : `- Left to right it sits in the ${cx < 0.5 ? "left" : "right"} part of the frame, its centre ${shareWords(cx)} of the width from the left edge.`,
  ];
  for (const o of overlays) {
    const b = boxOf(o.box);
    const above = (b.top + b.bottom) / 2 < productMid;
    const where =
      b.top <= 0.01
        ? `The top ${shareWords(b.bottom - b.top)} of the frame`
        : b.bottom >= 0.99
          ? `The bottom ${shareWords(b.bottom - b.top)} of the frame`
          : `A band of ${shareWords(b.bottom - b.top)} of the frame ${above ? "above" : "below"} ${subject}`;
    const continues = above
      ? "the scene's own background (sky, greenhouse, plants, field), softly out of focus by depth of field"
      : `the ground ${subject} stands on (soil, grass, a flat stone slab) runs on down into this band, softly out of focus; that is right: only the base of ${subject} itself sits on the base line, the ground under it continues below`;
    lines.push(
      `- ${where} will carry ${OVERLAY_WORDS[o.kind]} later. The SAME photograph continues there: ${continues}. Keep it calm and low-contrast so ${OVERLAY_WORDS[o.kind]} stay readable: no part of ${subject} and no sharp, busy or high-contrast object reaches into it.`,
    );
  }
  if (overlays.length > 0) {
    lines.push(
      "- Those areas are never blank: no empty white space, no flat single-colour area, no gradient card, no frame and no second picture; the same real scene simply continues, calmer. Keep whatever light or dark tone the scene request asks for there.",
    );
  }
  if (!overlays.some((o) => o.kind === "text")) {
    lines.push(
      `- This post has no headline: do not leave an empty sky area above ${subject}; frame it as described.`,
    );
  }
  if (input.guideImage !== undefined) {
    const bands = [
      overlays.some((o) => o.kind === "text") ? "the blue band marks where the text goes" : "",
      overlays.some((o) => o.kind === "logo") ? "the orange band marks where the logos go" : "",
    ].filter(Boolean);
    lines.push(
      `- Image ${input.guideImage} is a LAYOUT GUIDE, not a photo: the magenta box is exactly the space ${subject} fills, as tall and as wide as it may be; the yellow line along its top edge is the CEILING: no part of ${subject} (cap, handle, top edge) reaches above it; the white line along its bottom edge is the GROUND LINE: ${subject}'s base stands exactly on it and the ground is level with it${bands.length > 0 ? `; ${bands.join(", ")}` : ""}; grey is the rest of the scene. Match the position and size of ${subject} to the magenta box, between the two lines. The guide's flat colours, lines, boxes and straight edges must NOT appear in the photo: the scene continues naturally through every band.`,
    );
  }
  return lines.join("\n");
}

// --- the layout guide -------------------------------------------------------------------------------

/** "0", "false", "off", "no" (any case) turn the layout guide off. */
export function zoneGuideEnabled(env: NodeJS.ProcessEnv | Record<string, string | undefined>) {
  const v = env.STUDIO_IMAGE_ZONE_GUIDE?.trim().toLowerCase();
  return !(v === "0" || v === "false" || v === "off" || v === "no");
}

/**
 * The layout guide: a PNG in the target aspect ratio (long edge `longEdge`), grey scene, blue
 * text bands, orange logo bands, the magenta product box drawn last (on top).
 */
export async function renderZoneGuide(
  zone: ImageZone,
  aspectRatio: string,
  longEdge = 1024,
  subject: Omit<ZoneSubject, "aspectRatio"> = {},
): Promise<{ bytes: Uint8Array; mimeType: "image/png"; width: number; height: number }> {
  const aspect = aspectValue(aspectRatio) ?? 1;
  const width = aspect >= 1 ? longEdge : Math.round(longEdge * aspect);
  const height = aspect >= 1 ? Math.round(longEdge / aspect) : longEdge;
  const data = Buffer.alloc(width * height * 3);
  const paint = (b: ImageZoneBox, color: readonly number[]) => {
    const box = boxOf(b);
    const x0 = Math.max(0, Math.round(box.left * width));
    const x1 = Math.min(width, Math.round(box.right * width));
    const y0 = Math.max(0, Math.round(box.top * height));
    const y1 = Math.min(height, Math.round(box.bottom * height));
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const i = (y * width + x) * 3;
        data[i] = color[0] ?? 0;
        data[i + 1] = color[1] ?? 0;
        data[i + 2] = color[2] ?? 0;
      }
    }
  };
  paint({ top: 0, bottom: 1, left: 0, right: 1 }, GUIDE_COLORS.scene);
  for (const o of zone.overlays ?? []) paint(o.box, GUIDE_COLORS[o.kind]);
  // The AIMED box (smaller and lower than the real one, `aimBox`): the model fills what it is
  // shown and overshoots it a little; the real box is never drawn. In the product's own shape
  // when its proportions are known (the same box the prompt's numbers describe).
  const p = aimBox(zone, { ...subject, aspectRatio });
  paint(p, GUIDE_COLORS.product);
  // The ceiling and the ground line: bold lines a little wider than the box, along its top edge
  // (nothing of the product above it) and its bottom edge (where the base stands).
  const thick = Math.max(3, Math.round(height * 0.008)) / height;
  const wide = { left: Math.max(0, p.left - 0.05), right: Math.min(1, p.right + 0.05) };
  paint({ top: p.top - thick, bottom: p.top + thick, ...wide }, GUIDE_COLORS.ceiling);
  paint({ top: p.bottom - thick, bottom: p.bottom + thick, ...wide }, GUIDE_COLORS.ground);
  const png = await sharp(data, { raw: { width, height, channels: 3 } })
    .png()
    .toBuffer();
  return {
    bytes: new Uint8Array(png.buffer, png.byteOffset, png.byteLength),
    mimeType: "image/png",
    width,
    height,
  };
}

// --- the fit check ----------------------------------------------------------------------------------

function pn(share: number): number {
  return Math.max(1, Math.round(share * 100));
}

function pct(share: number): string {
  return `%${pn(share)}`;
}

/** The picture's own ratio against the target (needs no measuring of the product). */
export function frameAspectFindings(frame: {
  width: number;
  height: number;
  aspectRatio: string;
}): ZoneFinding[] {
  const target = aspectValue(frame.aspectRatio);
  const actual = frame.width / Math.max(1, frame.height);
  if (!target || Math.abs(actual - target) / target <= ASPECT_SLACK) return [];
  return [
    {
      code: "placement",
      note: `görselin oranı hedef kareyle aynı değil (${frame.width}×${frame.height}, beklenen ${frame.aspectRatio})`,
      fix: `The picture must have the aspect ratio ${frame.aspectRatio} exactly.`,
      severity: 1,
    },
  ];
}

/**
 * The product's measured box (`measured`, normalized) against the zone. The box must be the
 * product's own (its base is its lowest point): the stone or plinth it stands on may run down
 * into the logo band, that is right. Returns the clear misfits
 * with a Turkish note and an English fix for the next try; [] when it fits within the tolerances.
 */
export function zoneFitFindings(
  zone: ImageZone,
  measured: NormBox,
  frame?: { width: number; height: number; aspectRatio: string },
  /** The product's proportions and count (the aimed box's shape, `aimBox`), when known. */
  subject: ZoneSubject = {},
): ZoneFinding[] {
  const out: ZoneFinding[] = frame ? frameAspectFindings(frame) : [];
  const z = boxOf(zone.product);
  const top = measured.y;
  const bottom = measured.y + measured.height;
  const left = measured.x;
  const right = measured.x + measured.width;
  // Too high or too big: how far, in numbers, against the aimed box (for the next try's prompt).
  const shaped =
    groupAspect(subject) !== null && Boolean(subject.aspectRatio ?? frame?.aspectRatio);
  const aim = aimBox(
    zone,
    shaped ? { ...subject, aspectRatio: subject.aspectRatio ?? frame?.aspectRatio } : {},
  );
  const aimH = aim.bottom - aim.top;
  const adjust: PlacementAdjust = {
    top,
    base: bottom,
    ceiling: aim.top,
    baseLine: aim.bottom,
    maxHeight: aimH,
    // A group limited by the width is shorter than the box: its own aimed height is the least.
    minHeight: Math.min((z.bottom - z.top) * (FILL_MIN + 0.05), aim.widthLimited ? aimH : 1),
    ...(shaped ? { maxWidth: aim.right - aim.left } : {}),
  };
  const highFix = highFixText(adjust);

  // 1. Into an overlay band: the worst misfit (the text or the logos would sit on the product).
  const into = { above: false, below: false };
  for (const o of zone.overlays ?? []) {
    const b = boxOf(o.box);
    const ix = Math.min(right, b.right) - Math.max(left, b.left);
    const iy = Math.min(bottom, b.bottom) - Math.max(top, b.top);
    if (ix <= 0 || iy <= OVERLAY_INTRUSION) continue;
    const above = (b.top + b.bottom) / 2 < (z.top + z.bottom) / 2;
    const what = o.kind === "text" ? "metin" : "logo";
    into[above ? "above" : "below"] = true;
    if (above) adjust.intoBand ??= o.kind === "text" ? "headline" : "logo";
    out.push({
      code: "placement",
      note: `ürün ${above ? "üstteki" : "alttaki"} ${what} bandına giriyor (kadraj yüksekliğinin ${pct(iy)} kadarı)`,
      fix: above
        ? `The product reaches up into the ${o.kind === "text" ? "headline" : "logo"} area at the top (by about ${pn(iy)}% of the frame height). ${highFix} Keep the scene continuing calmly above it.`
        : `The product reaches down into the ${o.kind === "text" ? "text" : "logo"} area at the bottom (by about ${pn(iy)}% of the frame height). Raise the product (its base higher in the frame) or pull the camera back so the ground continues below it, calm, under the ${o.kind === "text" ? "text" : "logos"}.`,
      severity:
        o.kind === "text"
          ? Math.min(SEVERITY_MAX, iy * TEXT_INTRUSION_WEIGHT)
          : Math.min(1, iy * 4),
      vertical: above ? iy : -iy,
      ...(above ? { adjust } : {}),
    });
  }

  // 2. Out of its own box (beyond the tolerance), side by side.
  const spill = {
    top: z.top - top,
    bottom: bottom - z.bottom,
    left: z.left - left,
    right: right - z.right,
  };
  if (!into.above && spill.top > topOverflowTolerance(zone)) {
    out.push({
      code: "placement",
      note: `ürün kutusunun üstünden ${pct(spill.top)} yukarı taşıyor`,
      fix: `The product is too high / too big: its top is about ${pn(spill.top)}% of the frame above where it may reach. ${highFix}`,
      severity: Math.min(1, spill.top * 3),
      vertical: spill.top,
      adjust,
    });
  }
  if (!into.below && spill.bottom > BOX_OVERFLOW) {
    out.push({
      code: "placement",
      note: `ürün kutusunun altından ${pct(spill.bottom)} aşağı taşıyor`,
      fix: `The product stands too low: its base is about ${pn(spill.bottom)}% of the frame below where it should be. Raise it in the frame so the ground continues below it.`,
      severity: Math.min(1, spill.bottom * 3),
      vertical: -spill.bottom,
    });
  }
  for (const side of ["left", "right"] as const) {
    if (spill[side] > BOX_OVERFLOW) {
      out.push({
        code: "placement",
        note: `ürün kutusunun ${side === "left" ? "solundan" : "sağından"} ${pct(spill[side])} taşıyor`,
        fix: `The product is too wide or too far to the ${side} (about ${pn(spill[side])}% of the frame beyond its place). ${side === "left" ? "Move it right" : "Move it left"} or pull the camera back.`,
        severity: Math.min(1, spill[side] * 3),
      });
    }
  }

  // 3. Too small: it must fill the box in height or in width.
  const zh = z.bottom - z.top;
  const zw = z.right - z.left;
  const fill = Math.max(measured.height / zh, measured.width / zw);
  if (fill < FILL_MIN) {
    out.push({
      code: "placement",
      note: `ürün kutusunu doldurmuyor (kutunun yalnızca ${pct(fill)} kadarı)`,
      fix: `The product is too small: it fills only about ${pn(fill)}% of its place. Move the camera closer so the product is about ${Math.round((1 / Math.max(fill, 0.05) - 1) * 100)}% bigger, keeping its base at the same height and the whole product in frame.`,
      severity: Math.min(1, FILL_MIN - fill + 0.1),
    });
  }

  // 4. Shifted sideways.
  const shift = (left + right) / 2 - (z.left + z.right) / 2;
  if (Math.abs(shift) > CENTER_SHIFT && !out.some((f) => /solundan|sağından/.test(f.note))) {
    out.push({
      code: "placement",
      note: `ürün ${shift > 0 ? "sağa" : "sola"} kaymış (kadraj genişliğinin ${pct(Math.abs(shift))} kadarı)`,
      fix: `The product is off to the ${shift > 0 ? "right" : "left"} by about ${pn(Math.abs(shift))}% of the frame width: move it ${shift > 0 ? "left" : "right"} to its place.`,
      severity: Math.min(1, Math.abs(shift) * 3),
    });
  }

  // 5. Floating: the base well above the box's bottom (it stands on the ground there).
  const lift = z.bottom - bottom;
  if (lift > BASE_LIFT && fill >= FILL_MIN) {
    out.push({
      code: "placement",
      note: `ürünün tabanı kutunun altından ${pct(lift)} yukarıda kalmış`,
      fix: `The product stands too high: its base is about ${pn(lift)}% of the frame above where it should stand. ${highFix} Stand it directly on the ground or a low flat surface (no crate, box, table or plinth under it), camera level with it.`,
      severity: Math.min(1, lift * 3),
      vertical: lift,
      adjust,
    });
  }
  return out;
}

/**
 * What the fit check let pass only thanks to a relaxed tolerance, as warnings for the report
 * (Turkish): a top above the box by more than BOX_OVERFLOW but within `topOverflowTolerance`
 * (the designed gap under the band above, with TEXT_AIR_MIN of air left). Never a fault: the
 * try keeps its verdict, its penalty and the retry decision (attempts.ts never sees these).
 */
export function zoneFitWarnings(zone: ImageZone, measured: NormBox): string[] {
  const spill = boxOf(zone.product).top - measured.y;
  if (spill <= BOX_OVERFLOW || spill > topOverflowTolerance(zone)) return [];
  const above = bandAboveOf(zone);
  // Beyond BOX_OVERFLOW the tolerance exists only under a band (`topOverflowTolerance`).
  if (!above) return [];
  const air = measured.y - above.box.bottom;
  const what = above.kind === "text" ? "metinle" : "logoyla";
  return [
    `ürün kutusunun üstünden ${pct(spill)} taşıyor; ${what} arasında yeterli boşluk var (kadraj yüksekliğinin ${pct(air)} kadarı)`,
  ];
}

/** How much smaller (0…1) a product of this measure must be to fit the aimed height. */
export function shrinkOf(a: PlacementAdjust): number {
  const height = a.base - a.top;
  return height > a.maxHeight ? 1 - a.maxHeight / height : 0;
}

/** How far (share of the frame) the base stands above the aimed base line; ≤ 0 on or below. */
export function liftOf(a: PlacementAdjust): number {
  return a.baseLine - a.base;
}

/** A size change worth naming (3 % of the product), a lift worth naming (2 % of the frame). */
const SHRINK_MIN = 0.03;
const LIFT_MIN = 0.02;

/**
 * The fix of a product that came out too high or too big, in numbers: how much smaller (with
 * the most height it may have, cap included) and how far lower, with the target lines. The
 * vague "pull the camera back or lower it" did not move it (6 posts, 2026-12-06: 8 %, 10 %, 7 %).
 * `shrink` / `lower` override the measured amounts (attempts.ts asks for more when it repeats).
 */
export function highFixText(
  a: PlacementAdjust,
  ask: { shrink?: number; lower?: number } = {},
): string {
  const height = a.base - a.top;
  const shrink = ask.shrink ?? shrinkOf(a);
  const lift = liftOf(a);
  const lower = ask.lower ?? lift;
  // Never below the size the fit check still needs; the stated shrink follows the target.
  const target = Math.max(a.minHeight, Math.min(a.maxHeight, height * (1 - shrink)));
  const shown = height > 0 ? 1 - target / height : 0;
  const parts: string[] = [];
  if (shrink >= SHRINK_MIN && shown >= SHRINK_MIN) {
    const width =
      a.maxWidth !== undefined
        ? ` and its width at most ${pn(a.maxWidth)}% of the frame width`
        : "";
    parts.push(
      `Make the whole product about ${pn(shown)}% smaller: its total height, cap / handle / top edge included, at most ${pn(target)}% of the frame height (it was ${pn(height)}%)${width}; pull the camera back rather than raising it.`,
    );
  }
  if (lift >= LIFT_MIN) {
    parts.push(
      `Lower it by about ${pn(lower)}% of the frame height so its base stands on the ground line ${pn(1 - a.baseLine)}% of the frame height above the bottom edge.`,
    );
  } else {
    parts.push(
      `Keep its base on the ground line ${pn(1 - a.baseLine)}% of the frame height above the bottom edge.`,
    );
  }
  parts.push(
    `Its highest point must stay at least ${pn(a.ceiling)}% of the frame height below the top edge (it was ${pn(a.top)}%).`,
  );
  return parts.join(" ");
}

/**
 * What Apple Vision's box says reliably when it does not fit and the product's own box could not
 * be read: its TOP edge. The surface the product stands on (a crate, a stone) only widens the box
 * downwards and sideways; nothing of it reaches above the product. So a top reaching into the
 * headline band, or above the product's place, is the product's own (the cap). Only those
 * findings (`vertical` > 0) are returned, marked as measured on Vision's top edge.
 */
export function zoneTopFindings(
  zone: ImageZone,
  visionBox: NormBox,
  subject: ZoneSubject = {},
): ZoneFinding[] {
  const z = boxOf(zone.product);
  if (visionBox.y >= z.top) return [];
  const left = Math.max(z.left, visionBox.x);
  const right = Math.min(z.right, visionBox.x + visionBox.width);
  const [l, r] = right - left > 0.01 ? [left, right] : [z.left, z.right];
  // The product's top from Vision; its bottom and sides as if it fitted (unknown, not judged).
  const probe = { x: l, y: visionBox.y, width: r - l, height: z.bottom - visionBox.y };
  return zoneFitFindings(zone, probe, undefined, subject)
    .filter((f) => (f.vertical ?? 0) > 0)
    .map((f) => ({ ...f, note: `${f.note} (Apple Vision'ın üst kenarından ölçüldü)` }));
}

// --- the band check ---------------------------------------------------------------------------------

export interface BandReading {
  /** Share of the band's pixels within BAND_COLOR_TOL of its median colour (0…1). */
  flatShare: number;
  /** Mean luminance (0…255). */
  luma: number;
}

/** How flat a band of the picture is (downscaled first: noise and JPEG grain average out). */
export async function readBand(bytes: Uint8Array, band: ImageZoneBox): Promise<BandReading | null> {
  const img = sharp(bytes, { animated: false }).rotate();
  const meta = await img.metadata();
  const W = meta.autoOrient?.width ?? meta.width ?? 0;
  const H = meta.autoOrient?.height ?? meta.height ?? 0;
  if (!W || !H) return null;
  const b = boxOf(band);
  const left = Math.max(0, Math.round(b.left * W));
  const top = Math.max(0, Math.round(b.top * H));
  const width = Math.min(W - left, Math.round((b.right - b.left) * W));
  const height = Math.min(H - top, Math.round((b.bottom - b.top) * H));
  if (width < 4 || height < 4) return null;
  const { data, info } = await sharp(bytes, { animated: false })
    .rotate()
    .extract({ left, top, width, height })
    .resize(128, 128, { fit: "inside" })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const n = info.width * info.height;
  const ch = info.channels;
  const median = (c: number) => {
    const values = new Uint8Array(n);
    for (let i = 0; i < n; i++) values[i] = data[i * ch + c] ?? 0;
    values.sort();
    return values[n >> 1] ?? 0;
  };
  const m = [median(0), median(1), median(2)];
  let same = 0;
  let luma = 0;
  for (let i = 0; i < n; i++) {
    const r = data[i * ch] ?? 0;
    const g = data[i * ch + 1] ?? 0;
    const bl = data[i * ch + 2] ?? 0;
    luma += 0.2126 * r + 0.7152 * g + 0.0722 * bl;
    if (
      Math.abs(r - (m[0] ?? 0)) <= BAND_COLOR_TOL &&
      Math.abs(g - (m[1] ?? 0)) <= BAND_COLOR_TOL &&
      Math.abs(bl - (m[2] ?? 0)) <= BAND_COLOR_TOL
    ) {
      same++;
    }
  }
  return { flatShare: same / n, luma: luma / n };
}

/** Is this band blank (white space or one flat colour)? */
export function bandIsBlank(reading: BandReading): boolean {
  return (
    reading.flatShare >= BAND_FLAT_SHARE ||
    (reading.luma >= BAND_LIGHT_LUMA && reading.flatShare >= BAND_WHITE_SHARE)
  );
}

/** Every overlay band that came out blank, as findings. */
export async function bandFindings(bytes: Uint8Array, zone: ImageZone): Promise<ZoneFinding[]> {
  const out: ZoneFinding[] = [];
  const productMid = (zone.product.top + zone.product.bottom) / 2;
  for (const o of zone.overlays ?? []) {
    if (o.box.bottom - o.box.top < BAND_MIN_HEIGHT) continue;
    const reading = await readBand(bytes, o.box).catch(() => null);
    if (!reading || !bandIsBlank(reading)) continue;
    const above = (o.box.top + o.box.bottom) / 2 < productMid;
    const white = reading.luma >= BAND_LIGHT_LUMA;
    out.push({
      code: "blank_band",
      note: `${above ? "üstteki" : "alttaki"} ${o.kind === "text" ? "metin" : "logo"} bandı ${white ? "bembeyaz boş" : "düz tek renk"} çıkmış (alanın ${pct(reading.flatShare)} kadarı aynı renk); sahne orada devam etmeli`,
      fix: above
        ? "The area above the product came out as a blank / flat colour area. The SAME photograph must continue there: the scene's real background (sky, greenhouse, plants, field) softly out of focus, calm but real; never empty white space, a flat colour or a separate picture."
        : "The area below the product came out as a blank / flat colour area. The ground or surface the product stands on (stone, soil, table) must continue there, softly out of focus; never empty white space, a flat colour or a separate picture.",
      severity: Math.min(1, reading.flatShare),
    });
  }
  return out;
}

// --- the product's box without Apple Vision -------------------------------------------------------

/*
 * Gemini's vision models are trained to answer boxes as `box_2d: [ymin, xmin, ymax, xmax]` on a
 * 0–1000 scale and slip into that scale even when asked for 0–1 fractions. The old reader took
 * any value above 1.5 for a percentage: a 0–1000 answer (top 300, bottom 750) became 3 and 7.5,
 * both clamped to 1, a box of no height → "no product box", and nothing in the log said why
 * (first real try, 2026-12-06, try 2). Now the prompt asks for Gemini's own format, the reader
 * accepts the usual shapes and scales, and every failure says why (with the raw answer).
 */
const LOCATE_SYSTEM =
  "Bir ürün fotoğrafında ürünün (birden çok ürün varsa ürün grubunun tamamının) sınır kutusunu bul. Kutuyu box_2d olarak ver: [ymin, xmin, ymax, xmax], tamsayı, 0–1000 ölçeğinde (0 = üst/sol kenar, 1000 = alt/sağ kenar). Yalnızca ürünün kendisini (ambalaj, kapak, sap dahil) kapsa; gölgesini, üstünde durduğu kasayı, sandığı, taşı, kaideyi, masayı, zemini ve sahnedeki diğer nesneleri kapsama (ymax ürünün tabanıdır, altındaki yüzey değil). Önündeki bir yaprak ya da taş ürünün tabanını örtüyorsa ymax yine ürünün tabanının durduğu yerdir. Birden çok ürün varsa her ürünün kendi kutusunu da products dizisinde ver (name, box_2d); box_2d hepsini birlikte kapsasın. Ürün görünmüyorsa found=false ver. Yalnızca JSON döndür.";

const LOCATE_SCHEMA = {
  type: "object",
  properties: {
    found: { type: "boolean" },
    box_2d: {
      type: "array",
      items: { type: "number" },
      description: "[ymin, xmin, ymax, xmax], 0–1000",
    },
    products: {
      type: "array",
      description: "several products: each product's own box",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          box_2d: { type: "array", items: { type: "number" } },
        },
        required: ["box_2d"],
      },
    },
  },
  required: ["found", "box_2d"],
};

/** What the vision model's answer gave: the box, or why there is none (Turkish, for the log). */
export interface LocateResult {
  box: NormBox | null;
  /** Why no box: empty answer, not JSON, found=false, no box field, scale, empty box… */
  failure?: string;
  /** The raw answer, shortened (for the log when there is no box). */
  raw?: string;
}

/** The product's box as the vision model sees it (used when Apple Vision's box does not fit). */
export async function locateProductWithModel(
  model: VisionModelCaller,
  bytes: Uint8Array,
  names: readonly string[],
  signal: AbortSignal,
): Promise<LocateResult> {
  const picture = await modelPicture(bytes);
  // The size of the picture the model sees (an answer in pixels refers to it).
  let frame: { width: number; height: number } | undefined;
  if (picture.type === "image") {
    const meta = await sharp(picture.data).metadata();
    if (meta.width && meta.height) frame = { width: meta.width, height: meta.height };
  }
  const res = await model({
    label: "locate product box",
    system: LOCATE_SYSTEM,
    content: [
      {
        type: "text",
        text: `Ürün${names.length > 1 ? "ler" : ""}: ${names.join(", ") || "görseldeki ürün"}.`,
      },
      picture,
    ],
    schema: LOCATE_SCHEMA,
    signal,
  });
  return readLocatedBox(res.output, frame);
}

/** The model's answer as a box (null: not found or nonsense). */
export function parseLocatedBox(
  output: unknown,
  frame?: { width: number; height: number },
): NormBox | null {
  return readLocatedBox(output, frame).box;
}

function shortRaw(output: unknown): string {
  let text: string;
  try {
    text = typeof output === "string" ? output : (JSON.stringify(output) ?? String(output));
  } catch {
    text = String(output);
  }
  text = text.replace(/\s+/g, " ").trim();
  return text.length > 200 ? `${text.slice(0, 199)}…` : text;
}

/** JSON out of a text answer: plain, in a ``` block, or the first {…} / […] in it. */
function jsonOf(text: string): unknown {
  const t = text.trim();
  const tries = [t];
  const fenced = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(t);
  if (fenced?.[1]) tries.push(fenced[1]);
  for (const [open, close] of [
    ["{", "}"],
    ["[", "]"],
  ] as const) {
    const a = t.indexOf(open);
    const b = t.lastIndexOf(close);
    if (a !== -1 && b > a) tries.push(t.slice(a, b + 1));
  }
  for (const candidate of tries) {
    try {
      return JSON.parse(candidate);
    } catch {
      // the next form
    }
  }
  return undefined;
}

function num(v: unknown): number {
  if (typeof v === "number") return Number.isFinite(v) ? v : Number.NaN;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v.trim().replace(/%$/, ""));
    return Number.isFinite(n) ? n : Number.NaN;
  }
  return Number.NaN;
}

const BOX_KEYS = [
  "box_2d",
  "box2d",
  "box",
  "bbox",
  "bounding_box",
  "boundingBox",
  "product_box",
  "productBox",
] as const;

type Edges = { top: number; bottom: number; left: number; right: number };

/** [ymin, xmin, ymax, xmax] (Gemini's order) or named edges, unscaled; null when absent. */
function rawEdges(value: unknown): Edges | null {
  if (Array.isArray(value)) {
    if (value.length !== 4) return null;
    const [ymin, xmin, ymax, xmax] = value.map(num) as [number, number, number, number];
    return { top: ymin, left: xmin, bottom: ymax, right: xmax };
  }
  if (!value || typeof value !== "object") return null;
  const o = value as Record<string, unknown>;
  const has = (k: string) => o[k] !== undefined && o[k] !== null;
  if (has("top") && has("bottom") && has("left") && has("right")) {
    return { top: num(o.top), bottom: num(o.bottom), left: num(o.left), right: num(o.right) };
  }
  for (const [y0, x0, y1, x1] of [
    ["ymin", "xmin", "ymax", "xmax"],
    ["y_min", "x_min", "y_max", "x_max"],
  ] as const) {
    if (has(y0) && has(x0) && has(y1) && has(x1)) {
      return { top: num(o[y0]), left: num(o[x0]), bottom: num(o[y1]), right: num(o[x1]) };
    }
  }
  if (has("x") && has("y") && has("width") && has("height")) {
    const x = num(o.x);
    const y = num(o.y);
    return { top: y, left: x, bottom: y + num(o.height), right: x + num(o.width) };
  }
  return null;
}

/** Is this one detection (an object, not found=false)? */
function isDetection(v: unknown): boolean {
  return (
    Boolean(v) &&
    typeof v === "object" &&
    !Array.isArray(v) &&
    (v as Record<string, unknown>).found !== false
  );
}

/**
 * The model's answer as a box, or why not. Accepts an object or a JSON text (also in a ``` block
 * or with words around it), a list of detections (the first one), `box_2d` / `box` / `bbox` as
 * `[ymin, xmin, ymax, xmax]` or with named edges, `top/bottom/left/right`, `ymin…xmax`,
 * `x/y/width/height`. The scale follows the largest value: ≤ 1.5 fractions, ≤ 100 percent,
 * ≤ 1000 Gemini's 0–1000, above that pixels of `frame` (the picture the model saw). `found` may be
 * missing (a box is enough) or a string; `found: false` is no box.
 */
export function readLocatedBox(
  output: unknown,
  frame?: { width: number; height: number },
): LocateResult {
  const raw = shortRaw(output);
  const fail = (failure: string): LocateResult => ({ box: null, failure, raw });
  let value: unknown = output;
  if (value === null || value === undefined || (typeof value === "string" && !value.trim())) {
    return fail("model boş yanıt verdi");
  }
  if (typeof value === "string") {
    value = jsonOf(value);
    if (value === undefined) return fail("yanıt JSON olarak ayrıştırılamadı");
  }
  // A bare [ymin, xmin, ymax, xmax] stays; a list of detections (one per product) is a group:
  // their joint box (taking only the first one measured one product of two, its base or top
  // off the group's).
  let detections: unknown[] = [value];
  if (Array.isArray(value) && !(value.length === 4 && value.every((v) => !Number.isNaN(num(v))))) {
    const found = value.filter(isDetection);
    detections = found.length > 0 ? found : [value[0]];
  }
  const all: Edges[] = [];
  const add = (e: Edges | null) => {
    if (!e) return;
    all.push({
      top: Math.min(e.top, e.bottom),
      bottom: Math.max(e.top, e.bottom),
      left: Math.min(e.left, e.right),
      right: Math.max(e.left, e.right),
    });
  };
  let refused = false;
  for (const d of detections) {
    if (Array.isArray(d)) {
      add(rawEdges(d));
    } else if (d && typeof d === "object") {
      const o = d as Record<string, unknown>;
      const found = typeof o.found === "string" ? o.found.trim().toLowerCase() : o.found;
      if (found === false || found === "false") {
        refused = true;
        continue;
      }
      let e: Edges | null = null;
      for (const key of BOX_KEYS) {
        e = rawEdges(o[key]);
        if (e) break;
      }
      add(e ?? rawEdges(o));
      // Each product's own box (a group): the joint box covers every one of them.
      if (Array.isArray(o.products)) {
        for (const item of o.products) {
          if (!item || typeof item !== "object") continue;
          add(rawEdges((item as Record<string, unknown>).box_2d));
        }
      }
    }
  }
  if (all.length === 0 && refused) return fail("model ürünü bulamadığını söyledi (found=false)");
  const edges: Edges | null =
    all.length === 0
      ? null
      : all.reduce((u, e) => ({
          top: Math.min(u.top, e.top),
          bottom: Math.max(u.bottom, e.bottom),
          left: Math.min(u.left, e.left),
          right: Math.max(u.right, e.right),
        }));
  if (!edges) return fail("yanıtta kutu alanı yok");
  let { top, bottom, left, right } = edges;
  if ([top, bottom, left, right].some(Number.isNaN)) return fail("kutu değerleri sayı değil");
  if ([top, bottom, left, right].some((v) => v < -0.5)) return fail("kutu değerleri eksi");
  const max = Math.max(top, bottom, left, right);
  if (max <= 1.5) {
    // already fractions
  } else if (max <= 100) {
    [top, bottom, left, right] = [top / 100, bottom / 100, left / 100, right / 100];
  } else if (max <= 1000) {
    [top, bottom, left, right] = [top / 1000, bottom / 1000, left / 1000, right / 1000];
  } else if (frame && frame.width > 0 && frame.height > 0) {
    [top, bottom] = [top / frame.height, bottom / frame.height];
    [left, right] = [left / frame.width, right / frame.width];
  } else {
    return fail(
      `ölçek anlaşılamadı (en büyük değer ${Math.round(max)}; piksel ama kare boyutu yok)`,
    );
  }
  if (top > bottom) [top, bottom] = [bottom, top];
  if (left > right) [left, right] = [right, left];
  const clamp = (v: number) => Math.max(0, Math.min(1, v));
  [top, bottom, left, right] = [clamp(top), clamp(bottom), clamp(left), clamp(right)];
  if (bottom - top < 0.01 || right - left < 0.01) {
    return fail("kutunun yüksekliği ya da genişliği yok");
  }
  return { box: { x: left, y: top, width: right - left, height: bottom - top } };
}
