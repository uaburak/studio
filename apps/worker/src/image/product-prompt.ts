/**
 * The image prompt of a product picture (docs/URETIM-RESIM.md §8): the request, the optional
 * style, and the products' exact descriptions word for word, under one rule — the model changes
 * only framing, environment, ambience, light and quality, never the product.
 */
import type { BrandProduct } from "@studio/contract";
import { formatProductDescription, type ReferenceDescription } from "./product-description.ts";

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

/** Calm space for the headline block the designer puts on top. */
export const HEADROOM_RULE =
  "COMPOSITION: keep the upper ~30% of the frame calm and uncluttered (soft background, sky, out-of-focus greenery or wall, no important objects) as clean space for a headline; place the product in the middle-to-lower part of the frame.";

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
}): string {
  const what = input.packaging ? PACKAGING_WORDS[input.packaging] : undefined;
  const qty = input.netQuantity?.trim();
  if (!what && !qty) return "";
  const cm = typicalHeightCm(input.packaging, qty);
  const thing = [qty, what ?? "container"].filter(Boolean).join(" ");
  return `SCALE: the product is a ${thing}${cm ? `, about ${cm} cm tall` : ""}. Show it at its true real-world size relative to the surroundings (e.g. standing on a bench, a table, a stone or the soil, plants and objects around it in natural proportion) — never miniature, never giant, never held as if it were tiny.`;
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
