/**
 * The post's layout a picture has to fit (`ImageGeneratePayload.zone`, docs/URETIM-RESIM.md
 * "Bölge şablonu"): the box the product (or group of products) fills and the bands the text and
 * logo layers cover. The picture is generated to fit; it is never scaled, shifted or cropped
 * afterwards to move the product into place.
 *
 * - **Prompt** (`zoneCompositionRule`): the layout in a photographer's relative words (camera
 *   distance, breathing room above, how far the base stands above the bottom edge, "about a
 *   third"); Nano Banana does not keep percentages. It replaces `HEADROOM_RULE`.
 * - **Layout guide** (`renderZoneGuide`): a flat-coloured PNG of the layout in the target aspect
 *   ratio, sent as the LAST reference and named in the prompt as a schema only. Can be turned off
 *   with `STUDIO_IMAGE_ZONE_GUIDE=0` (its effect could not be proven without paid calls).
 * - **Fit check** (`zoneFitFindings`): the product's measured box (Apple Vision's foreground mask,
 *   else the vision model) against `zone.product`: reaching into an overlay band, spilling out of
 *   the box, too small, shifted sideways, base floating above the box's bottom.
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
  /** How far off (0…1, share of the frame); the closest try wins when none fits. */
  severity: number;
}

// --- tolerances (shares of the frame) -------------------------------------------------------------

/** The product may reach this far into an overlay band (shadow edges, a leaf tip). */
export const OVERLAY_INTRUSION = 0.015;
/** The product may spill this far out of its box on any side (not into an overlay). */
export const BOX_OVERFLOW = 0.04;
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

/** Colours of the layout guide (flat, far from any scene colour). */
export const GUIDE_COLORS = {
  scene: [128, 128, 128],
  product: [255, 0, 255],
  text: [0, 90, 255],
  logo: [255, 140, 0],
} as const;

/**
 * The composition paragraph for a zone (scene mode; replaces `HEADROOM_RULE`). `guideImage` is
 * the 1-based number of the layout guide among the attached pictures (absent: no guide sent).
 */
export function zoneCompositionRule(input: {
  zone: ImageZone;
  aspectRatio: string;
  productCount?: number;
  guideImage?: number | undefined;
}): string {
  const p = boxOf(input.zone.product);
  const h = p.bottom - p.top;
  const w = p.right - p.left;
  const cx = (p.left + p.right) / 2;
  const count = input.productCount ?? 1;
  const group = count > 1;
  // What fills the box: the product, the group of products, or (no product) the main subject.
  const subject = group ? "the product group" : count === 0 ? "the main subject" : "the product";
  const Subject = subject.charAt(0).toUpperCase() + subject.slice(1);
  const lines: string[] = [
    `COMPOSITION — this photo is used exactly as generated in a post layout (aspect ratio ${input.aspectRatio}); it will NOT be cropped, scaled or moved afterwards, so frame it right in camera:`,
    `- Camera: ${cameraDistance(h)}. ${group ? "The products stand side by side as one group; together they fill" : `${Subject} fills`} ${shareWords(h)} of the frame's height${w < 0.9 ? ` and at most ${shareWords(w)} of its width` : ""}: neither smaller nor larger.`,
    p.top >= 0.04
      ? `- Above ${subject} there is breathing room of ${shareWords(p.top)} of the frame's height (its top is that far down from the top edge).`
      : `- ${Subject} reaches almost to the top edge of the frame.`,
    1 - p.bottom >= 0.04
      ? `- ${Subject}'s base stands ${shareWords(1 - p.bottom)} of the frame's height above the bottom edge; below it the ground or surface it stands on continues.`
      : `- ${Subject}'s base is near the bottom edge of the frame.`,
    Math.abs(cx - 0.5) <= 0.05
      ? "- Left to right it is centred."
      : `- Left to right it sits in the ${cx < 0.5 ? "left" : "right"} part of the frame, its centre ${shareWords(cx)} of the width from the left edge.`,
  ];
  const overlays = input.zone.overlays ?? [];
  const productMid = (p.top + p.bottom) / 2;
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
      : `the ground or surface ${subject} stands on (stone, plinth, soil, table) runs on down into this band, softly out of focus; that is right: only the base of ${subject} itself sits at the bottom of its place, the surface under it continues below`;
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
      `- Image ${input.guideImage} is a LAYOUT GUIDE, not a photo: the magenta box marks where ${subject} goes and how big it is${bands.length > 0 ? `; ${bands.join(", ")}` : ""}; grey is the rest of the scene. Match the position and size of ${subject} to the magenta box. The guide's flat colours, boxes and straight edges must NOT appear in the photo: the scene continues naturally through every band.`,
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
  paint(zone.product, GUIDE_COLORS.product);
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
): ZoneFinding[] {
  const out: ZoneFinding[] = frame ? frameAspectFindings(frame) : [];
  const z = boxOf(zone.product);
  const top = measured.y;
  const bottom = measured.y + measured.height;
  const left = measured.x;
  const right = measured.x + measured.width;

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
    out.push({
      code: "placement",
      note: `ürün ${above ? "üstteki" : "alttaki"} ${what} bandına giriyor (kadraj yüksekliğinin ${pct(iy)} kadarı)`,
      fix: above
        ? `The product reaches up into the ${o.kind === "text" ? "headline" : "logo"} area at the top (by about ${pn(iy)}% of the frame height). Pull the camera back and/or lower the product so its top stays clearly below that area; keep the scene continuing calmly above it.`
        : `The product reaches down into the ${o.kind === "text" ? "text" : "logo"} area at the bottom (by about ${pn(iy)}% of the frame height). Raise the product (its base higher in the frame) or pull the camera back so the ground continues below it, calm, under the ${o.kind === "text" ? "text" : "logos"}.`,
      severity: Math.min(1, iy * 4),
    });
  }

  // 2. Out of its own box (beyond the tolerance), side by side.
  const spill = {
    top: z.top - top,
    bottom: bottom - z.bottom,
    left: z.left - left,
    right: right - z.right,
  };
  if (!into.above && spill.top > BOX_OVERFLOW) {
    out.push({
      code: "placement",
      note: `ürün kutusunun üstünden ${pct(spill.top)} yukarı taşıyor`,
      fix: `The product is too high / too big: its top is about ${pn(spill.top)}% of the frame above where it should be. Pull the camera back or lower the product.`,
      severity: Math.min(1, spill.top * 3),
    });
  }
  if (!into.below && spill.bottom > BOX_OVERFLOW) {
    out.push({
      code: "placement",
      note: `ürün kutusunun altından ${pct(spill.bottom)} aşağı taşıyor`,
      fix: `The product stands too low: its base is about ${pn(spill.bottom)}% of the frame below where it should be. Raise it in the frame so the ground continues below it.`,
      severity: Math.min(1, spill.bottom * 3),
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
      fix: `The product stands too high: its base is about ${pn(lift)}% of the frame above where it should stand. Lower the product (or tilt the camera up) so its base sits lower in the frame.`,
      severity: Math.min(1, lift * 3),
    });
  }
  return out;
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

const LOCATE_SYSTEM =
  "Bir ürün fotoğrafında ürünün (birden çok ürün varsa ürün grubunun tamamının) sınır kutusunu bul. Kutunun kenarlarını görselin genişliğine/yüksekliğine oranla ver (0 = sol/üst kenar, 1 = sağ/alt kenar). Yalnızca ürünün kendisini (ambalaj, kapak, sap dahil) kapsa; gölgesini, üstünde durduğu taşı, kaideyi, zemini ve sahnedeki diğer nesneleri kapsama (kutunun alt kenarı ürünün tabanıdır). Ürün görünmüyorsa found=false ver. Yalnızca JSON döndür.";

const LOCATE_SCHEMA = {
  type: "object",
  properties: {
    found: { type: "boolean" },
    top: { type: "number" },
    bottom: { type: "number" },
    left: { type: "number" },
    right: { type: "number" },
  },
  required: ["found", "top", "bottom", "left", "right"],
};

/** The product's box as the vision model sees it (used when Apple Vision cannot run). */
export async function locateProductWithModel(
  model: VisionModelCaller,
  bytes: Uint8Array,
  names: readonly string[],
  signal: AbortSignal,
): Promise<NormBox | null> {
  const res = await model({
    label: "locate product box",
    system: LOCATE_SYSTEM,
    content: [
      {
        type: "text",
        text: `Ürün${names.length > 1 ? "ler" : ""}: ${names.join(", ") || "görseldeki ürün"}.`,
      },
      await modelPicture(bytes),
    ],
    schema: LOCATE_SCHEMA,
    signal,
  });
  return parseLocatedBox(res.output);
}

/** The model's answer as a box (null: not found or nonsense). */
export function parseLocatedBox(output: unknown): NormBox | null {
  const o = (output ?? {}) as Record<string, unknown>;
  if (o.found !== true) return null;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : Number.NaN);
  let [top, bottom, left, right] = [n(o.top), n(o.bottom), n(o.left), n(o.right)];
  // Some answers come in percent.
  if ([top, bottom, left, right].some((v) => v > 1.5)) {
    [top, bottom, left, right] = [top / 100, bottom / 100, left / 100, right / 100];
  }
  const clamp = (v: number) => Math.max(0, Math.min(1, v));
  if ([top, bottom, left, right].some(Number.isNaN)) return null;
  [top, bottom, left, right] = [clamp(top), clamp(bottom), clamp(left), clamp(right)];
  if (bottom - top < 0.01 || right - left < 0.01) return null;
  return { x: left, y: top, width: right - left, height: bottom - top };
}
