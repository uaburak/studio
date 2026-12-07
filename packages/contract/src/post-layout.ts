import { z } from "zod";
import { EntityId } from "./common.ts";
import type { ImageZone } from "./image-zone.ts";

/**
 * The product post's fixed skeleton (docs/URETIM-RESIM.md, "Bölge şablonu"): the owner builds every
 * product post in Figma with the same layers, so Studio builds them by code on the Wecra canvas —
 * the AI only writes the content (texts, which layout, the scene, light / dark).
 *
 * Layers, bottom to top (their names are the contract between the worker, which builds them, and
 * the Mac app's canvas runner, which matches the theme after the picture is placed):
 * 1. `Picture` — the generated picture, the whole frame (FILL, never scaled or shifted);
 * 2. `Fade` — one full-frame vertical gradient: on top towards the theme's colour behind the text
 *    block (its end follows the block's real bottom), on the bottom towards black behind the logos;
 * 3. the texts (`Product name`, `Product type` / `Product names`, `Headline`, `Subline`), centred;
 *    or, without text, the brand's logo on top (`Logo`);
 * 4. `Footer` — the logo strip: the brand's logo on the left, the manufacturer's in the middle, the
 *    partner's on the right (one logo alone is centred), white versions (over the black fade).
 *
 * A brand may store its own values in its kit (`BrandKit.postLayout`, every field optional);
 * whatever it leaves out is the owner's Figma file's value (`DEFAULT_POST_LAYOUT`).
 */

/** The three ways the text block looks. */
export const POST_LAYOUT_KINDS = ["product", "campaign", "textless"] as const;
export const PostLayoutKind = z.enum(POST_LAYOUT_KINDS).meta({ id: "PostLayoutKind" });
export type PostLayoutKind = z.infer<typeof PostLayoutKind>;

/** Light: black text over a white fade; dark: white text over a black fade. */
export const PostTheme = z.enum(["light", "dark"]).meta({ id: "PostTheme" });
export type PostTheme = z.infer<typeof PostTheme>;

export const POST_TEXT_ROLES = [
  "productName",
  "productType",
  "productNames",
  "headline",
  "subline",
] as const;
export const PostTextRole = z.enum(POST_TEXT_ROLES).meta({ id: "PostTextRole" });
export type PostTextRole = z.infer<typeof PostTextRole>;

export const POST_LOGO_SLOTS = ["left", "center", "right"] as const;
export const PostLogoSlotName = z.enum(POST_LOGO_SLOTS).meta({ id: "PostLogoSlotName" });
export type PostLogoSlotName = z.infer<typeof PostLogoSlotName>;

/** The layers' names (the owner's Figma names). */
export const POST_LAYER = {
  picture: "Picture",
  fade: "Fade",
  footer: "Footer",
  topLogo: "Logo",
  text: {
    productName: "Product name",
    productType: "Product type",
    productNames: "Product names",
    headline: "Headline",
    subline: "Subline",
  } satisfies Record<PostTextRole, string>,
  logo: {
    left: "Brand logo",
    center: "Manufacturer logo",
    right: "Partner logo",
  } satisfies Record<PostLogoSlotName, string>,
} as const;

/** The text layers' names. */
export const POST_TEXT_LAYER_NAMES: readonly string[] = Object.values(POST_LAYER.text);

// --- the template ---------------------------------------------------------------------------------

const Px = z.number().min(0).max(4000);
const Hex = z.string().regex(/^#[0-9A-Fa-f]{6}$/, "expected a colour such as #FFFFFF");
const Share = z.number().min(0).max(1);

export const PostTextStyle = z
  .object({
    /** Absent: the brand's display font. */
    fontFamily: z.string().trim().min(1).max(64).optional(),
    /** Wecra / Figma style name: "Bold", "Medium". */
    fontStyle: z.string().trim().min(1).max(40),
    fontSize: z.number().min(12).max(400),
    /** The smallest size a text that does not fit is made (auto shrink). */
    minFontSize: z.number().min(12).max(400),
    /** Line height in % of the size. */
    lineHeight: z.number().min(50).max(300),
    /** Written in capitals (Turkish rules: i → İ). */
    uppercase: z.boolean(),
    maxLines: z.number().int().min(1).max(6),
    /** The most characters the content plan may write. */
    maxChars: z.number().int().min(1).max(300),
  })
  .meta({ id: "PostTextStyle" });
export type PostTextStyle = z.infer<typeof PostTextStyle>;

export const PostTextBlock = z
  .object({
    role: PostTextRole,
    /** Space above it (from the previous text's real bottom). */
    gapBefore: Px,
  })
  .meta({ id: "PostTextBlock" });
export type PostTextBlock = z.infer<typeof PostTextBlock>;

export const PostTextLayout = z
  .object({
    /** The first text's top. */
    top: Px,
    blocks: z.array(PostTextBlock).min(1).max(4),
  })
  .meta({ id: "PostTextLayout" });
export type PostTextLayout = z.infer<typeof PostTextLayout>;

export const PostLogoSlot = z
  .object({
    slot: PostLogoSlotName,
    /** The logo's box (FIT, its own proportions inside). */
    width: Px,
    height: Px,
    /** A kit logo always placed here; absent: the content plan picks one (or none). */
    assetId: EntityId.optional(),
  })
  .meta({ id: "PostLogoSlot" });
export type PostLogoSlot = z.infer<typeof PostLogoSlot>;

export const PostFadeTheme = z
  .object({
    /** The colour behind the text block (the bottom is always black: the logos are white). */
    topColor: Hex,
    topAlpha: Share,
    /** How far below the text block's bottom the top fade ends (px). */
    extend: Px,
    /** The bottom fade's strength at the frame's bottom edge. */
    bottomAlpha: Share,
  })
  .meta({ id: "PostFadeTheme" });
export type PostFadeTheme = z.infer<typeof PostFadeTheme>;

export interface PostLayout {
  width: number;
  height: number;
  /** The text column (every text: x, width, centred). */
  text: { x: number; width: number };
  styles: Record<PostTextRole, PostTextStyle>;
  layouts: { product: PostTextLayout; campaign: PostTextLayout };
  /** The textless layout's logo on top (centred). */
  topLogo: { width: number; height: number; y: number };
  footer: { x: number; y: number; width: number; height: number; slots: PostLogoSlot[] };
  fade: {
    light: PostFadeTheme;
    dark: PostFadeTheme;
    bottomColor: string;
    /** How far above the footer's top the bottom fade starts (px). */
    bottomRise: number;
  };
  textColor: { light: string; dark: string };
  /**
   * The product box: its distance from the layers above / below and from the frame's edges.
   * `seriesTop` is the series line: the box never starts above it, however short the text block
   * is, so every post of the grid has the same product box (same height, same base line).
   */
  zone: { gapTop: number; gapBottom: number; edge: number; side: number; seriesTop: number };
}

/** The owner's Figma file (1080×1440, Matter): every value a brand's template leaves out. */
export const DEFAULT_POST_LAYOUT: PostLayout = {
  width: 1080,
  height: 1440,
  text: { x: 60, width: 960 },
  styles: {
    productName: {
      fontStyle: "Bold",
      fontSize: 92,
      minFontSize: 64,
      lineHeight: 100,
      uppercase: true,
      maxLines: 2,
      maxChars: 28,
    },
    productType: {
      fontStyle: "Medium",
      fontSize: 48,
      minFontSize: 36,
      lineHeight: 120,
      uppercase: false,
      maxLines: 2,
      maxChars: 60,
    },
    productNames: {
      fontStyle: "Medium",
      fontSize: 48,
      minFontSize: 36,
      lineHeight: 120,
      uppercase: false,
      maxLines: 1,
      maxChars: 48,
    },
    headline: {
      fontStyle: "Bold",
      fontSize: 92,
      minFontSize: 64,
      lineHeight: 100,
      uppercase: true,
      maxLines: 2,
      maxChars: 40,
    },
    subline: {
      fontStyle: "Medium",
      fontSize: 48,
      minFontSize: 36,
      lineHeight: 120,
      uppercase: false,
      maxLines: 2,
      maxChars: 80,
    },
  },
  layouts: {
    // Product name y150 (one 92 px line), Product type y282.
    product: {
      top: 150,
      blocks: [
        { role: "productName", gapBefore: 0 },
        { role: "productType", gapBefore: 40 },
      ],
    },
    // Product names y66, Headline y144, Subline y377 under a two-line headline.
    campaign: {
      top: 66,
      blocks: [
        { role: "productNames", gapBefore: 0 },
        { role: "headline", gapBefore: 20 },
        { role: "subline", gapBefore: 49 },
      ],
    },
  },
  topLogo: { width: 317, height: 104, y: 92 },
  footer: {
    x: 59,
    y: 1309,
    width: 961,
    height: 65,
    slots: [
      { slot: "left", width: 195, height: 64 },
      { slot: "center", width: 196, height: 65 },
      { slot: "right", width: 154, height: 65 },
    ],
  },
  fade: {
    // Ends at 0.33 / 0.38 of the frame under the two-line product block (bottom 340).
    dark: { topColor: "#000000", topAlpha: 1, extend: 135, bottomAlpha: 1 },
    light: { topColor: "#FFFFFF", topAlpha: 1, extend: 207, bottomAlpha: 0.9 },
    bottomColor: "#000000",
    // Starts at 0.82 of the frame (128 px above the footer).
    bottomRise: 128,
  },
  textColor: { light: "#000000", dark: "#FFFFFF" },
  // The two-line product layout's product box: y 460–1248.
  // seriesTop: a full text block (two 92 px name lines + two 48 px type lines) ends at y493; +gapTop.
  zone: { gapTop: 120, gapBottom: 61, edge: 60, side: 60, seriesTop: 613 },
};

/** A brand's own values (`BrandKit.postLayout`): any of the defaults, each optional. */
export const PostLayoutTemplate = z
  .object({
    width: z.number().int().min(320).max(4000).optional(),
    height: z.number().int().min(320).max(4000).optional(),
    text: z.object({ x: Px.optional(), width: Px.optional() }).optional(),
    styles: z
      .object({
        productName: PostTextStyle.partial().optional(),
        productType: PostTextStyle.partial().optional(),
        productNames: PostTextStyle.partial().optional(),
        headline: PostTextStyle.partial().optional(),
        subline: PostTextStyle.partial().optional(),
      })
      .optional(),
    layouts: z
      .object({ product: PostTextLayout.optional(), campaign: PostTextLayout.optional() })
      .optional(),
    topLogo: z.object({ width: Px.optional(), height: Px.optional(), y: Px.optional() }).optional(),
    footer: z
      .object({
        x: Px.optional(),
        y: Px.optional(),
        width: Px.optional(),
        height: Px.optional(),
        slots: z.array(PostLogoSlot).max(3).optional(),
      })
      .optional(),
    fade: z
      .object({
        light: PostFadeTheme.partial().optional(),
        dark: PostFadeTheme.partial().optional(),
        bottomColor: Hex.optional(),
        bottomRise: Px.optional(),
      })
      .optional(),
    textColor: z.object({ light: Hex.optional(), dark: Hex.optional() }).optional(),
    zone: z
      .object({
        gapTop: Px.optional(),
        gapBottom: Px.optional(),
        edge: Px.optional(),
        side: Px.optional(),
        seriesTop: Px.optional(),
      })
      .optional(),
  })
  .meta({ id: "PostLayoutTemplate" });
export type PostLayoutTemplate = z.infer<typeof PostLayoutTemplate>;

/** A brand's template over the defaults (absent: the defaults). */
export function resolvePostLayout(template?: PostLayoutTemplate | null): PostLayout {
  const d = DEFAULT_POST_LAYOUT;
  const t = template ?? {};
  const styles = Object.fromEntries(
    POST_TEXT_ROLES.map((r) => [r, { ...d.styles[r], ...defined(t.styles?.[r]) }]),
  ) as PostLayout["styles"];
  for (const s of Object.values(styles)) s.minFontSize = Math.min(s.minFontSize, s.fontSize);
  return {
    width: t.width ?? d.width,
    height: t.height ?? d.height,
    text: { ...d.text, ...defined(t.text) },
    styles,
    layouts: {
      product: t.layouts?.product ?? d.layouts.product,
      campaign: t.layouts?.campaign ?? d.layouts.campaign,
    },
    topLogo: { ...d.topLogo, ...defined(t.topLogo) },
    footer: {
      ...d.footer,
      ...defined({ ...t.footer, slots: undefined }),
      slots: t.footer?.slots ?? d.footer.slots,
    },
    fade: {
      light: { ...d.fade.light, ...defined(t.fade?.light) },
      dark: { ...d.fade.dark, ...defined(t.fade?.dark) },
      bottomColor: t.fade?.bottomColor ?? d.fade.bottomColor,
      bottomRise: t.fade?.bottomRise ?? d.fade.bottomRise,
    },
    textColor: { ...d.textColor, ...defined(t.textColor) },
    zone: { ...d.zone, ...defined(t.zone) },
  };
}

function defined<T extends object>(o: T | undefined): Partial<T> {
  if (!o) return {};
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

// --- the picture's zone ----------------------------------------------------------------------------

/** A layer's box in frame px. */
export interface PostBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** How a logo sits in its box across (down it is always centred). */
export type PostLogoAlign = "left" | "center" | "right";

const px2 = (v: number) => Math.round(v * 100) / 100;

/**
 * A logo of `natural` size inside `box` at its own proportions (FIT: as tall as the box unless the
 * box is too narrow for it), aligned across by `align`, centred down. The template's logo boxes
 * are filled this way on the canvas (the Mac app's create_nodes `image.fitLayer`), so the layer is
 * the logo's own size and nothing of it is cut.
 */
export function fitLogoBox(
  natural: { width: number; height: number },
  box: PostBox,
  align: PostLogoAlign = "center",
): PostBox {
  if (!(natural.width > 0 && natural.height > 0) || !(box.width > 0 && box.height > 0))
    return { ...box };
  const scale = Math.min(box.width / natural.width, box.height / natural.height);
  const width = px2(natural.width * scale);
  const height = px2(natural.height * scale);
  const x =
    align === "left"
      ? box.x
      : align === "right"
        ? box.x + box.width - width
        : box.x + (box.width - width) / 2;
  return { x: px2(x), y: px2(box.y + (box.height - height) / 2), width, height };
}

/** Space kept between two logos of the strip (px). */
export const POST_FOOTER_LOGO_GAP = 24;

/**
 * The footer's logo boxes inside the footer (footer px): each as tall as its slot (the owner's
 * Figma values) and as wide as a third of the strip — the slots' widths were the Figma sample
 * logos'; a wider or narrower logo keeps the height and takes its own width, up to that third —
 * the left one at the left edge, the right one at the right edge, the centre one (or a logo alone)
 * in the middle: three thirds with a gap between them, so two logos never meet whatever their
 * proportions.
 */
export function postFooterLogoBoxes(
  layout: PostLayout,
  logos: Partial<Record<PostLogoSlotName, string>>,
): { slot: PostLogoSlotName; assetId: string; box: PostBox; align: PostLogoAlign }[] {
  const f = layout.footer;
  const used = f.slots.filter((s) => logos[s.slot]);
  const width = Math.max(1, Math.floor((f.width - 2 * POST_FOOTER_LOGO_GAP) / 3));
  return used.map((s) => {
    const align: PostLogoAlign = used.length === 1 ? "center" : s.slot;
    const x = align === "center" ? (f.width - width) / 2 : align === "left" ? 0 : f.width - width;
    const height = Math.min(s.height, f.height);
    return {
      slot: s.slot,
      assetId: logos[s.slot] as string,
      box: { x, y: (f.height - height) / 2, width, height },
      align,
    };
  });
}

/** The textless layout's top logo box (frame px): its height, up to half the frame wide, centred. */
export function postTopLogoBox(layout: PostLayout): PostBox {
  const width = Math.min(
    layout.width,
    Math.max(layout.topLogo.width, Math.round(layout.width / 2)),
  );
  return {
    x: (layout.width - width) / 2,
    y: layout.topLogo.y,
    width,
    height: layout.topLogo.height,
  };
}

export interface MeasuredPostLayers {
  /** The text layers' real boxes (read back from the canvas). */
  texts: readonly PostBox[];
  /** The textless layout's logo on top, when there is one. */
  topLogo?: PostBox | null;
  /** The footer's logos' boxes (empty: no logo strip). */
  footerLogos: readonly PostBox[];
}

const share = (v: number) => Math.round(Math.min(1, Math.max(0, v)) * 10_000) / 10_000;
const bottomOf = (b: PostBox) => b.y + b.height;

/** The bands the layers over the picture cover (top: text or the logo; bottom: the logo strip). */
function bands(measured: MeasuredPostLayers): {
  top: { kind: "text" | "logo"; from: number; to: number } | null;
  bottom: { from: number; to: number } | null;
} {
  const texts = measured.texts.filter((b) => b.height > 0);
  const topBoxes = [...texts, ...(measured.topLogo ? [measured.topLogo] : [])];
  const logos = measured.footerLogos.filter((b) => b.height > 0);
  return {
    top: topBoxes.length
      ? {
          kind: texts.length ? "text" : "logo",
          from: Math.min(...topBoxes.map((b) => b.y)),
          to: Math.max(...topBoxes.map(bottomOf)),
        }
      : null,
    bottom: logos.length
      ? { from: Math.min(...logos.map((b) => b.y)), to: Math.max(...logos.map(bottomOf)) }
      : null,
  };
}

/** The smallest product box (a share of the frame's height) a crowded post still leaves. */
const MIN_PRODUCT_SHARE = 0.25;

/**
 * Where the product goes (`ImageZone`), from the template and the layers' real boxes: below the
 * lowest top layer (text or the top logo) plus `gapTop`, above the logo strip minus `gapBottom`;
 * with nothing on top (or below) it reaches up (down) to `edge` from the frame's edge. The text
 * block and the logo strip are the overlay bands (the scene continues through them).
 */
export function postImageZone(layout: PostLayout, measured: MeasuredPostLayers): ImageZone {
  const { width: W, height: H } = layout;
  const { top, bottom } = bands(measured);
  let from = top ? top.to + layout.zone.gapTop : layout.zone.edge;
  // The series line: a short text block does not make the product box (and the product) taller.
  if (top?.kind === "text") from = Math.max(from, layout.zone.seriesTop);
  const to = bottom ? bottom.from - layout.zone.gapBottom : H - layout.zone.edge;
  if (to - from < H * MIN_PRODUCT_SHARE) from = Math.max(0, to - H * MIN_PRODUCT_SHARE);
  const overlays: ImageZone["overlays"] = [];
  if (top)
    overlays.push({
      kind: top.kind,
      box: { top: share(top.from / H), bottom: share(top.to / H), left: 0, right: 1 },
    });
  if (bottom)
    overlays.push({
      kind: "logo",
      box: { top: share(bottom.from / H), bottom: share(bottom.to / H), left: 0, right: 1 },
    });
  return {
    product: {
      top: share(from / H),
      bottom: share(to / H),
      left: share(layout.zone.side / W),
      right: share(1 - layout.zone.side / W),
    },
    overlays,
  };
}

// --- the fade ----------------------------------------------------------------------------------------

export interface PostGradientStop {
  /** `#RRGGBBAA`. */
  color: string;
  position: number;
}

/** Wecra's vertical linear gradient (top → bottom: position 0 is the frame's top edge). */
export const POST_FADE_TRANSFORM = { m00: 0, m01: 1, m02: 0, m10: -1, m11: 0, m12: 1 } as const;

const alphaHex = (a: number) =>
  Math.round(Math.min(1, Math.max(0, a)) * 255)
    .toString(16)
    .padStart(2, "0")
    .toUpperCase();
const rgba = (hex: string, a: number) => `${hex.toUpperCase()}${alphaHex(a)}`;

/**
 * The `Fade` layer's gradient stops: on top the theme's colour from the frame's edge (opaque) to
 * clear `extend` px under the text block's real bottom; on the bottom clear `bottomRise` px above
 * the logo strip to black at the frame's edge. No text block (and no top logo): no top fade; no
 * logo: no bottom fade; neither: null (no `Fade` layer).
 */
export function postFadeStops(
  layout: PostLayout,
  theme: PostTheme,
  edges: { topBottom: number | null; footerTop: number | null },
): PostGradientStop[] | null {
  const H = layout.height;
  const f = layout.fade[theme];
  const stops: PostGradientStop[] = [];
  if (edges.topBottom !== null) {
    stops.push({ color: rgba(f.topColor, f.topAlpha), position: 0 });
    stops.push({
      color: rgba(f.topColor, 0),
      position: share((edges.topBottom + f.extend) / H),
    });
  }
  if (edges.footerTop !== null) {
    const start = share((edges.footerTop - layout.fade.bottomRise) / H);
    const last = stops.at(-1);
    stops.push({
      color: rgba(layout.fade.bottomColor, 0),
      position: last ? Math.max(start, last.position) : start,
    });
    stops.push({ color: rgba(layout.fade.bottomColor, f.bottomAlpha), position: 1 });
  }
  return stops.length ? stops : null;
}

/** The `Fade` layer's paint (Wecra / Figma paint vocabulary). */
export function postFadePaint(stops: readonly PostGradientStop[]): Record<string, unknown> {
  return {
    type: "GRADIENT_LINEAR",
    stops: stops.map((s) => ({ color: s.color, position: s.position })),
    transform: { ...POST_FADE_TRANSFORM },
  };
}

// --- the theme after the picture --------------------------------------------------------------------

/**
 * Below this mean relative luminance (0–1) of the text band, a planned light post is turned dark
 * (black text would sit on a dark picture); above `LIGHT_FROM` a planned dark one turns light.
 * Between them the plan stands (the fade carries the text).
 */
export const POST_THEME_DARK_BELOW = 0.18;
export const POST_THEME_LIGHT_FROM = 0.45;

/** The theme the picture's text band asks for, or null when the planned one fits. */
export function postThemeFlip(planned: PostTheme, bandLuminance: number): PostTheme | null {
  if (!Number.isFinite(bandLuminance)) return null;
  if (planned === "light" && bandLuminance < POST_THEME_DARK_BELOW) return "dark";
  if (planned === "dark" && bandLuminance >= POST_THEME_LIGHT_FROM) return "light";
  return null;
}

/** The theme a text colour belongs to (dark text: light theme). */
export function postThemeOfTextColor(hex: string | null | undefined): PostTheme | null {
  const m = /^#?([0-9a-f]{6})/i.exec(hex ?? "");
  if (!m?.[1]) return null;
  const n = Number.parseInt(m[1], 16);
  const y = relativeLuminance((n >> 16) & 255, (n >> 8) & 255, n & 255);
  return y < 0.5 ? "light" : "dark";
}

const channel = (c: number) => {
  const s = c / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
};

/** sRGB → relative luminance (0 black … 1 white). */
export function relativeLuminance(r: number, g: number, b: number): number {
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

/**
 * The mean relative luminance of a band of an RGBA picture (`data` width × height, rows top first);
 * `band` in shares of the picture (top / bottom, left / right). NaN for an empty band.
 */
export function bandLuminance(
  data: ArrayLike<number>,
  width: number,
  height: number,
  band: { top: number; bottom: number; left?: number; right?: number },
): number {
  const y0 = Math.max(0, Math.floor(band.top * height));
  const y1 = Math.min(height, Math.ceil(band.bottom * height));
  const x0 = Math.max(0, Math.floor((band.left ?? 0) * width));
  const x1 = Math.min(width, Math.ceil((band.right ?? 1) * width));
  let sum = 0;
  let n = 0;
  for (let y = y0; y < y1; y++)
    for (let x = x0; x < x1; x++) {
      const i = (y * width + x) * 4;
      sum += relativeLuminance(data[i] ?? 0, data[i + 1] ?? 0, data[i + 2] ?? 0);
      n++;
    }
  return n ? sum / n : Number.NaN;
}

/**
 * The fade's stops turned to the other theme: the top fade's colour (every stop before the bottom
 * fade's black ones, i.e. above the middle) becomes the theme's, alpha and positions kept.
 */
export function flipFadeStops<S extends { color: unknown; position: number }>(
  stops: readonly S[],
  theme: PostTheme,
  layout: PostLayout = DEFAULT_POST_LAYOUT,
): S[] {
  const hex = layout.fade[theme].topColor.toUpperCase();
  return stops.map((s) => {
    if (s.position >= 0.5) return s;
    const alpha = colorAlpha(s.color);
    return { ...s, color: rgba(hex, alpha) };
  });
}

/** The alpha of a `#RRGGBB(AA)` or `{r, g, b, a}` colour (1 when it has none). */
function colorAlpha(color: unknown): number {
  if (typeof color === "string") {
    const m = /^#?[0-9a-f]{6}([0-9a-f]{2})?$/i.exec(color.trim());
    return m?.[1] ? Number.parseInt(m[1], 16) / 255 : 1;
  }
  if (color && typeof color === "object" && typeof (color as { a?: unknown }).a === "number")
    return (color as { a: number }).a;
  return 1;
}

// --- the logos' versions -------------------------------------------------------------------------------

/**
 * A logo of the brand as the template picks its versions: the worker builds the list from the
 * brand context (post-template.ts `templateLogos`), the Mac app's theme match from the brand kit
 * (canvas-runner/post-theme.ts) — both pick a version with `logoFor`.
 */
export interface PostLogo {
  assetId: string;
  label: string;
  /** The background it is made for. */
  on: "light" | "dark" | "any";
  width: number | null;
  height: number | null;
  svg: boolean;
  /** Width / height when known (the profile's tokens, the kit asset's analysis, the file). */
  aspect?: number | null;
  /** A JPEG: a raster that always has its own (opaque) background. */
  opaque?: boolean;
}

const VARIANT_WORDS =
  /\b(açık|acik|koyu|beyaz|siyah|negatif|pozitif|renkli|light|dark|white|black|negative|positive|color|colour|mono|logo|logosu|versiyon|version|zemin|için|on|for|bg|profil|profile|kare|square|avatar|favicon|ikon|icon)\b/giu;

/** A logo's label naming a profile picture / app icon version (square, on its own fill). */
const PROFILE_WORDS = /\b(profil|profile|kare|square|avatar|favicon|ikon|icon)\b/iu;

/**
 * A profile picture version of a logo (the label says so, or a raster about as tall as wide):
 * a square with its own background and margins around a small mark — fitted into a wide logo
 * slot it shows as a small filled square (2026-12-06: Partner Agro's "profil (kare)" PNG, 93 %
 * white, came out ~50 px wide in the textless post's 540×104 top slot). Never chosen for the
 * template while the kit has another version of the same logo.
 */
export function isProfileLogo(logo: Pick<PostLogo, "label" | "svg" | "aspect">): boolean {
  if (PROFILE_WORDS.test(logo.label.replace(/[-_.]+/g, " "))) return true;
  const aspect = logo.aspect ?? null;
  return !logo.svg && aspect !== null && aspect > 0.8 && aspect < 1.25;
}

/** A logo's family name without its version words ("Partner Agro (beyaz)" → "partner agro"). */
export function logoFamily(label: string): string {
  return label
    .toLocaleLowerCase("tr")
    .replace(/\([^)]*\)/g, " ")
    .replace(/[-_.,/·•|–—:]+/gu, " ")
    .replace(VARIANT_WORDS, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The version of a logo the template shows on `background` (the same family, by its label): the
 * footer sits on the black fade (white logos), the top logo on the theme's colour. Among the
 * family's versions made for that background (or for any), an SVG before a raster, the asked one
 * before the others; a profile picture version (`isProfileLogo`) only when the family has no other.
 * Without a version for that background: the logo itself (the worker's `logoWarnings` and the Mac
 * app's theme match say so) — or, for a profile picture, the family's other version.
 */
export function logoFor(
  logos: readonly PostLogo[],
  assetId: string,
  background: "light" | "dark",
): string {
  const logo = logos.find((l) => l.assetId === assetId);
  if (!logo) return assetId;
  const family = logoFamily(logo.label);
  const kin = logos.filter((l) => logoFamily(l.label) === family && !isProfileLogo(l));
  const rank = (l: PostLogo) => (l.svg ? 0 : 2) + (l.assetId === assetId ? 0 : 1);
  const best = (list: PostLogo[]) =>
    [...list].sort((a, b) => rank(a) - rank(b) || logos.indexOf(a) - logos.indexOf(b))[0];
  const fitting = best(kin.filter((l) => l.on === background || l.on === "any"));
  if (fitting) return fitting.assetId;
  if (isProfileLogo(logo)) return best(kin)?.assetId ?? assetId;
  return assetId;
}
