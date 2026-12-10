/**
 * The image prompt of a product picture (docs/URETIM-RESIM.md §8): the request, the optional
 * style, and the products' exact descriptions word for word, under one rule — the model changes
 * only framing, environment, ambience, light and quality, never the product.
 */
import type { BrandProduct, ImageZone } from "@studio/contract";
import { formatProductDescription, type ReferenceDescription } from "./product-description.ts";
import { zoneCompositionRule } from "./zone.ts";

export type ProductPromptMode = "scene" | "upgrade";

export interface PromptProduct {
  product: Pick<BrandProduct, "name" | "category" | "description">;
  descriptions: readonly ReferenceDescription[];
}

/**
 * The style for this picture: the request's own (`""` = none at all), else the brand's preset.
 */
export function resolveStyle(requestStyle: string | undefined, brandPreset: string | undefined) {
  if (requestStyle !== undefined) return requestStyle.trim();
  return (brandPreset ?? "").trim();
}

export const PRODUCT_RULE =
  "THE PRODUCT IS FIXED. Reproduce every product exactly as in its reference photos and the exact description below: the same label text (every word, letter, Turkish character, number, symbol, line break and their order), the same logo, colours, patterns, materials and textures, the same container shape and proportions, the same cap / closure, the same transparency and fill level. Do not add, remove, redraw, translate, restyle, simplify or 'improve' anything on the product. No extra text, labels, stickers or products.";

export const ALLOWED_CHANGES =
  "YOU MAY CHANGE ONLY: the framing (camera position and angle, crop, distance), the environment / setting, the ambience, the light, and the overall photographic quality.";

const UPGRADE_SCENE =
  "A professional e-commerce packshot of the same product: clean seamless pure white studio background (#FFFFFF), professional studio lighting (soft key light, gentle fill, subtle natural contact shadow), the product centred and upright, the same viewing angle as its reference photo, tack-sharp focus edge to edge, high resolution, perfect fine details, true-to-life colours, no props.";

const MAX_PROMPT_CHARS = 14_000;

/**
 * No headline, logo or graphic in the picture: the design engine adds the title, subtitle and the
 * brand / partner logos from the brand kit afterwards (docs/URETIM-RESIM.md "Ürün postu hattı").
 */
export const NO_OVERLAY_RULE =
  "DO NOT ADD ANY TEXT OR GRAPHICS to the picture: no headline, caption, slogan, price, letters, numbers, logo, badge, icon, watermark, frame or border anywhere outside the product's own label. The headline, subheadline and logos are added later by the designer.";

/**
 * Calm space for the headline block the designer puts on top. Relative words, never
 * percentages: the image model does not keep "30 %" (2026-11-30, Harvest More).
 */
export const HEADROOM_RULE =
  "Composition: medium-wide shot with the camera pulled back; the product sits in the LOWER HALF of the frame. Above it there is a large, empty, calm area of very soft, bright, heavily out-of-focus background (sky, greenhouse light, blurred foliage; no sharp objects), at least as tall as the product itself, reserved for a headline overlay. The product still dominates the lower half and its label stays sharp and readable.";

/** The redraw is a photograph taken in the scene, never a paste (strategy A). */
export const NOT_A_COMPOSITE =
  "Create a photorealistic commercial product photograph, shot in camera on location, not a composite.";

export const NO_PASTE_RULE =
  "Do NOT paste or cut out the reference photo. Re-photograph the real product physically inside the scene: it must share the scene's light direction, colour temperature, perspective and lens.";

export const CAMERA_RULE =
  "Camera: full-frame, 85mm lens, f/2.8, eye level with the label, the product tack sharp, background shallow depth of field. Natural colour grade, realistic, not CGI, not illustration.";

export const NOTHING_ELSE_RULE =
  "No people, no hands, no other products, no text, letters, logos or watermarks anywhere in the scene except on the product.";

/** "Physical integration (very important): …" — how the product sits in the scene, by packaging. */
export function physicalIntegration(
  packaging: string | undefined,
  name: string,
  /**
   * A zone's layout: the base is measured on the ground line, so a scene element may touch the
   * base but never hide its bottom edge (a leaf over the base reads as a base standing higher).
   */
  baseVisible = false,
): string {
  const it = `the ${name ? `"${name}" ` : ""}product`;
  const body =
    packaging === "bag" || packaging === "pouch"
      ? "its weight slightly settles its base onto the surface with a soft natural crease at the bottom; its body bulges gently with the contents and its sides curve away from the camera; the label panel has subtle realistic wrinkles and shading that follows the curvature; glossy foil shows soft specular highlights and faint reflections of the surroundings"
      : packaging === "bottle" ||
          packaging === "jerrycan" ||
          packaging === "bucket" ||
          packaging === "can"
        ? "its base rests firmly on the surface; the plastic or metal shows soft specular highlights from the scene's light and faint reflections of the surroundings; the label follows the container's curvature with gentle shading, the cap catches the same light"
        : "it rests firmly on the surface; its surfaces take the scene's light with natural shading and soft highlights";
  const overlap = baseVisible
    ? "A scene element (a leaf, a stone) may touch its base at one side, so it sits inside the scene, but the bottom edge of the product stays visible where it meets the ground."
    : "A scene element (a leaf, a fruit, a stone) slightly overlaps its base on one side, so it sits inside the scene, not on top of it.";
  return `Physical integration (very important): ${it} stands on a real surface in the scene; ${body}; a real contact shadow and a soft ambient-occlusion shadow under and behind it; its edges have the same softness and grain as the rest of the photo. ${overlap}`;
}

/** Latin labels (no Turkish letters) must not get a dotted capital I. */
export function languageRule(lines: readonly string[]): string {
  const turkish = lines.some((l) => /[çğışöüÇĞİŞÖÜ]/.test(l));
  return turkish
    ? "Language: keep the Turkish letters exactly as written (ç, ğ, ı, İ, ö, ş, ü)."
    : "Language: all label text is in plain Latin letters: write I without a dot.";
}

/**
 * "LABEL: REPRODUCE EXACTLY" — the label's MAIN lines one by one, the language rule and the
 * critical values (lines with digits, the product's name).
 */
export function labelReproduceBlock(lines: readonly string[], productName = ""): string {
  const clean = [...new Set(lines.map((l) => l.trim()).filter(Boolean))].slice(0, 16);
  if (clean.length === 0) return "";
  const q = (l: string) => `"${l.replace(/"/g, "'")}"`;
  const critical = clean.filter(
    (l) =>
      /\d/.test(l) ||
      (productName &&
        l.toLocaleLowerCase("tr-TR").includes(productName.toLocaleLowerCase("tr-TR"))),
  );
  return [
    "LABEL: REPRODUCE EXACTLY",
    "The label must match the reference (Image 1, and the close-up when given) in layout and contain exactly this main text, character for character. Do not paraphrase, translate, reorder or invent any word or number. Each item appears once, in the same position as in the reference, crisp and legible. Small print may stay small and soft, but never invent other words.",
    languageRule(clean),
    ...clean.map((l) => `- ${q(l)}`),
    critical.length > 0 ? `Critical values: ${critical.map(q).join(", ")}.` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/** `LABEL TEXT (verbatim): "NITRO-PLUS 9+B" / "Bor %11"` — the label lines quoted one by one. */
export function labelQuoteLine(lines: readonly string[]): string {
  const clean = [...new Set(lines.map((l) => l.trim()).filter(Boolean))].slice(0, 24);
  if (clean.length === 0) return "";
  return `LABEL TEXT — it must read EXACTLY like this, letter for letter, every quoted line as written (same spelling, Turkish characters, numbers, %, symbols, order): ${clean
    .map((l) => `"${l.replace(/"/g, "'")}"`)
    .join(" / ")}`;
}

/** Typical real heights for the packaging ids (BrandProduct.packaging), for the size hint. */
const PACKAGING_WORDS: Record<string, string> = {
  jerrycan: "plastic jerrycan",
  bottle: "bottle",
  bag: "sack / bag",
  box: "box",
  pouch: "pouch",
  bucket: "bucket",
  can: "tin can",
};

/** Rough real height in cm from the net content and the packaging (null: unknown). */
export function typicalHeightCm(
  packaging: string | undefined,
  netQuantity: string | undefined,
): number | null {
  const q = (netQuantity ?? "").toLocaleLowerCase("tr-TR").replace(",", ".");
  const m = /(\d+(?:\.\d+)?)\s*(ml|cc|l|lt|litre|liter|kg|g|gr)\b/.exec(q);
  if (!m?.[1] || !m[2]) return null;
  const value = Number.parseFloat(m[1]);
  const unit = m[2];
  const litres =
    unit === "ml" || unit === "cc"
      ? value / 1000
      : unit === "g" || unit === "gr"
        ? value / 1000
        : value;
  if (!Number.isFinite(litres) || litres <= 0) return null;
  // A container's height grows with the cube root of its volume; calibrated on common packs
  // (1 L bottle ≈ 27 cm, 5 L jerrycan ≈ 32 cm, 20 L jerrycan ≈ 45 cm, 25 kg sack ≈ 75 cm).
  const k = packaging === "bag" ? 25 : packaging === "bottle" ? 27 : packaging === "box" ? 18 : 17;
  return Math.round(k * Math.cbrt(litres));
}

/**
 * The size hint: "SCALE: the product is a 20 L plastic jerrycan, about 45 cm tall — show it at its
 * true real-world size…". "" when nothing is known.
 */
export function scaleHint(input: {
  packaging?: string | undefined;
  netQuantity?: string | undefined;
  /**
   * A zone's layout: the product stands LOW (on the ground or a low flat surface), so the
   * examples name no bench or table (those lifted the product above its place, 2026-12-06).
   */
  lowSurface?: boolean;
}): string {
  const what = input.packaging ? PACKAGING_WORDS[input.packaging] : undefined;
  const qty = input.netQuantity?.trim();
  if (!what && !qty) return "";
  const cm = typicalHeightCm(input.packaging, qty);
  const thing = [qty, what ?? "container"].filter(Boolean).join(" ");
  const standing = input.lowSurface
    ? "standing on the soil, the grass or a flat stone slab on the ground"
    : "standing on a bench, a table, a stone or the soil";
  return `SCALE: the product is a ${thing}${cm ? `, about ${cm} cm tall` : ""}. Show it at its true real-world size relative to the surroundings (e.g. ${standing}, plants and objects around it in natural proportion) — never miniature, never giant, never held as if it were tiny.`;
}

export interface ProductPromptExtras {
  /** The label lines that must read the same (quoted verbatim). */
  labelLines?: readonly string[];
  packaging?: string | undefined;
  netQuantity?: string | undefined;
  /** No text / logo in the picture and calm space on top for the headline (posts: true). */
  forDesign?: boolean;
  /** The corrective part of a retry (attempts.ts). */
  correction?: string;
  /**
   * What the reference pictures are, in order (strategy A): `product` (the clean photo seated on
   * white, 2×), `closeup` (its label 3×), `photo` (other photos of the product), `guide` (the
   * zone's layout guide, always last).
   */
  references?: readonly ReferenceKind[];
  /**
   * The post's layout the picture must fit (zone.ts): replaces the relative headroom rule with a
   * composition paragraph for this layout (scene mode only).
   */
  zone?: ImageZone | undefined;
  /**
   * One product's width / height in its reference photo (zone.ts `aimBox`): the aimed box and
   * the measured limits take the product's own shape (a tall sack gets a narrow box).
   */
  productAspect?: number | undefined;
}

export type ReferenceKind = "product" | "closeup" | "photo" | "guide";

/** "REFERENCES — Image 1: the product…; Image 2: a close-up of the same label…". */
function referencesBlock(refs: readonly ReferenceKind[], what: string): string {
  if (refs.length === 0) {
    return `REFERENCES\nThe attached photos show the exact product (${what}): same shape, proportions, colours, logo and label layout.\n${NO_PASTE_RULE}`;
  }
  const lines = refs.map((r, i) =>
    r === "product"
      ? `- Image ${i + 1}: the product, ${what}. Use it as the exact product: same shape, proportions, colours, logo and label layout.`
      : r === "closeup"
        ? `- Image ${i + 1}: a close-up of the same label, for reading its layout and typography.`
        : r === "guide"
          ? `- Image ${i + 1}: a LAYOUT GUIDE of flat coloured boxes, not a photo and not part of the scene (see COMPOSITION).`
          : `- Image ${i + 1}: another photo of the same product (another side or angle).`,
  );
  return ["REFERENCES", ...lines, NO_PASTE_RULE].join("\n");
}

export function buildProductImagePrompt(input: {
  request: string;
  mode: ProductPromptMode;
  products: readonly PromptProduct[];
  style: string;
  aspectRatio: string;
  extras?: ProductPromptExtras;
}): string {
  const scene =
    input.mode === "upgrade"
      ? [UPGRADE_SCENE, input.request.trim() ? `Owner's notes: ${input.request.trim()}` : ""]
          .filter(Boolean)
          .join("\n")
      : input.request.trim();
  const style = input.style.trim()
    ? `STYLE: ${input.style.trim()} — apply it to the setting, light and colour grading only, never to the product.`
    : "";
  const products = input.products
    .map((p, i) => formatProductDescription(p.product, p.descriptions, i + 1))
    .join("\n\n");
  const extras = input.extras ?? {};
  const design = extras.forDesign === true && input.mode === "scene";
  if (input.mode === "scene") {
    // Strategy A (2026-11-30, the Harvest More post that worked): a photograph taken in the
    // scene, references named one by one, physical integration, camera, relative composition,
    // the main label text to reproduce exactly.
    const first = input.products[0]?.product;
    const name = first?.name ?? "";
    const size = scaleHint({
      packaging: extras.packaging,
      netQuantity: extras.netQuantity,
      lowSurface: Boolean(extras.zone),
    });
    const what = [
      name ? `"${name}"` : "the product",
      extras.packaging && PACKAGING_WORDS[extras.packaging]
        ? `a ${[extras.netQuantity?.trim(), PACKAGING_WORDS[extras.packaging]].filter(Boolean).join(" ")}`
        : "",
    ]
      .filter(Boolean)
      .join(", ");
    const guideAt = (extras.references ?? []).indexOf("guide");
    const zoneRule = extras.zone
      ? zoneCompositionRule({
          zone: extras.zone,
          aspectRatio: input.aspectRatio,
          productCount: Math.max(1, input.products.length),
          guideImage: guideAt >= 0 ? guideAt + 1 : undefined,
          productAspect: extras.productAspect,
        })
      : "";
    const sceneText = [
      extras.correction ?? "",
      NOT_A_COMPOSITE,
      referencesBlock(extras.references ?? [], what),
      PRODUCT_RULE,
      ALLOWED_CHANGES,
      `SCENE\n${scene}`,
      style,
      physicalIntegration(extras.packaging, name, Boolean(extras.zone)),
      size,
      CAMERA_RULE,
      zoneRule
        ? zoneRule
        : design
          ? `${HEADROOM_RULE} (Aspect ratio ${input.aspectRatio}.)`
          : `Composition: the product is the clear hero of the frame, whole and uncropped. (Aspect ratio ${input.aspectRatio}.)`,
      NOTHING_ELSE_RULE,
      design || zoneRule ? NO_OVERLAY_RULE : "",
      labelReproduceBlock(extras.labelLines ?? [], name),
      "EXACT PRODUCT DESCRIPTION (follow it word for word):",
      products,
    ]
      .filter(Boolean)
      .join("\n\n");
    return sceneText.length > MAX_PROMPT_CHARS ? sceneText.slice(0, MAX_PROMPT_CHARS) : sceneText;
  }
  const text = [
    extras.correction ?? "",
    "You are a professional product photographer. Photograph the real product(s) shown in the reference photos.",
    PRODUCT_RULE,
    labelQuoteLine(extras.labelLines ?? []),
    ALLOWED_CHANGES,
    `${input.mode === "upgrade" ? "SHOT" : "SCENE REQUEST"}: ${scene}`,
    scaleHint({ packaging: extras.packaging, netQuantity: extras.netQuantity }),
    style,
    design ? NO_OVERLAY_RULE : "",
    design ? HEADROOM_RULE : "",
    `Aspect ratio: ${input.aspectRatio}. Photorealistic, no illustration.`,
    "EXACT PRODUCT DESCRIPTION (follow it word for word):",
    products,
  ]
    .filter(Boolean)
    .join("\n\n");
  return text.length > MAX_PROMPT_CHARS ? text.slice(0, MAX_PROMPT_CHARS) : text;
}

/** A picture without products: the request plus the style (if any). */
export function withStyle(prompt: string, style: string): string {
  return style.trim()
    ? `${prompt.trim()}\n\nStyle: ${style.trim()} (setting, light and colour grading).`
    : prompt;
}
