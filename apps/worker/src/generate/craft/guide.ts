/**
 * The shared craft guide of static post generation (HTML, SVG, code and, later, the Wecra
 * engine): typography, composition archetypes, colour proportion, texture and depth, images and
 * type over photos, carousel rhythm, the banned defaults and restraint — written for brand posts
 * and carousels on Instagram (1080×1350), mostly in Turkish. Engine-neutral, with a short
 * appendix per engine (`craftGuidance(engine)`). Sources: Anthropic's frontend-design and
 * canvas-design skills and the "prompting for frontend aesthetics" cookbook, HyperFrames' spec /
 * look / review doctrine, adapted to social statics (docs/URETIM-RESIM.md, "Tasarım zekâsı").
 */
import { archetypeLines } from "./archetypes.ts";
import { bannedLines } from "./banned.ts";

export type CraftEngine = "html" | "svg" | "code" | "canvas";

const STANDARD = `## 0. The standard and the order of work
You are judged against the best posts professional designers publish for brands, not against other AI output.
A good post is specific to this brand and this message: someone who knows the brand recognises it before reading.
1. Name the ONE thing a viewer must get in 1.5 seconds while scrolling. Everything else serves it or goes.
2. Commit to the design direction you were given (archetype, palette use, type pairing, key move). Do not drift
   back to a centred stack, a card kit or the brand-component template.
3. Work in this order: grid and margins → type scale → colour proportion → image treatment → details.
4. Judge at feed size first (360 px wide: is the hook readable, does the shape read?), then at full size (craft).
5. Before answering, remove one accessory (see §8).`;

const TYPOGRAPHY = `## 1. Typography
- Pairing: one family is often enough. Two only when they clearly contrast (a display face with a text face, a serif
  with a grotesk); never two similar sans-serifs. Use only the brand's font roles.
- Scale: a display-to-text ratio of at least 3:1 (e.g. 144/44, 168/40). The hero line fills 60–90% of the safe width
  or is deliberately small in vast space — never the timid middle. Running text ≥ 28 px; 24 px absolute floor.
- Weight contrast: pair extreme weights (800–900 display with 300–400 text) rather than 600 next to 500. At most two
  weights per line, three per slide.
- Tracking by size: display ≥ 96 px −1% to −3%; 40–90 px −0.5% to 0; text 0; all-caps labels (rare) +4% to +8%.
- Leading: display 0.88–1.05 (≥ 0.96 for uppercase Turkish, the dots and breves of İ Ö Ü Ğ need room); text 1.3–1.45.
- Line length: headlines 12–28 characters per line, body ≤ 45; break lines by meaning; no widows; balance headline rags.
- Turkish: lang="tr"; uppercase through the language (i→İ, ı→I); never type "I" for "İ"; leave room above capitals for
  İ Ğ Ü Ö and below for Ç Ş; the font must have ğ ş ı İ; no hyphenation; Turkish number style (%10, 1.250, 3,5).
- Type as image: the headline can be the picture — set huge, cropped by the frame edge, stacked word by word,
  outlined, or layered with an object (mark intentional overlap). Treat type as an active element, not a delivery box.
- Hierarchy: at most three levels per slide (hero / support / sign-off). Neighbouring levels differ in at least two of
  size, weight, colour and case.`;

const COMPOSITION = `## 2. Composition archetypes
Name the archetype you are building. Vary it to the content; the same skeleton on every post reads as a template.
${archetypeLines().join("\n")}
Composition numbers: the hero element fills at least 40% of the frame's height or width; asymmetry beats centring
(align to one strong edge or column); bleed images and shapes off the edge on purpose; keep text in the safe area;
one alignment axis per slide; spacing from the brand scale, larger gaps between groups than inside them.`;

const COLOUR = `## 3. Colour proportion
- Start from 60/30/10 (ground / secondary surface or ink / accent), then decide. A single saturated brand ground with
  ink (90/10) is often the strongest, most recognisable move.
- The accent marks where the eye goes first: one place per slide (the number, the object, the key word) — or nowhere.
  It is not mandatory, and it is never sprinkled on rules, bullets and borders at once.
- Dark grounds and brand-colour grounds are fine when the brand's palette has them; light paper is not the default.
- Secondary accents from the brand: at most one per slide, never two accents fighting.
- Tints and shades from the brand's tokens (color-mix) instead of new greys; no new hues.
- Contrast: 4.5:1 for text, 3:1 from 48 px (36 px bold); measure it on the darkest/lightest part of a photo.`;

const TEXTURE = `## 4. Texture, light and depth (with a purpose)
- Grain 2–5% over flat colour or photos removes digital flatness; never over small text.
- Gradients as light, not decoration: one soft radial light behind the product, a tone-on-tone falloff of a brand
  colour, a scrim from a photo's edge. No mesh washes unless the brand uses them.
- Shadows: a product gets a tight contact shadow (darker, 0.3–0.5) plus at most one soft ambient one; never the same
  grey box shadow under every element.
- Blend: multiply a cut-out product onto paper, duotone a photo into two brand colours, screen a light leak.
- Masks and clips: put a photo into a shape that means something in the brand's world (an arch, a window, a leaf),
  not a default rounded rectangle.
- Material words become numbers: "premium" = satin paper with 3% grain and a 0.45 contact shadow; "clean" = 6 columns,
  72 px margins, accent on one element.`;

const IMAGES = `## 5. Photos, type over photos, icons
- A strong photo can carry the whole post: full bleed, type in its calm area (sky, wall, table, shadow), contrast measured
  on the real pixels, a local gradient scrim from the nearest edge only where needed. Never a uniform dark overlay.
- Never put type over a face, the product's label or the subject's key detail.
- Product photos: the whole pack, label readable and untouched; scale ≥ 40% of the frame height; give it a ground
  (surface, contact shadow, light). Never redraw or retype a pack or a logo.
- An empty photo slot (picture arrives later): type may sit over it only on a scrim/panel that guarantees contrast on any
  photo; otherwise keep type beside it. Design so a busy photo still works.
- Icons and illustrations may be drawn (simple geometry) when they carry information — steps, features, a map, a
  diagram: one stroke weight, one style, brand colours, sized as a system. Never draw a logo or invent a brand mark.`;

const CAROUSEL = `## 6. Carousels: narrative rhythm
- Slide 1 is a poster: the hook in ≤ 8 words, readable at 360 px, plus a reason to swipe (an open question, a promise,
  a fact from FACTS, an element cut by the right edge that continues on slide 2).
- Slide 2 pays the hook at once. Middle slides: one point each, ≤ 25 words, on the same grid but with varied scale
  (a big number, a list, a quote, an image) so the series breathes. Alternate dense and airy slides.
- Keep the system (margins, type styles, counter and sign-off positions); change one variable per slide (ground,
  scale, image). Continuity devices: a shape or line that crosses slide edges, a colour progression, a running image.
- The last slide: the payoff plus one clear action (save, share, comment a word, visit) — not a logo wall.`;

const BANNED = `## 7. BANNED DEFAULTS
These are where generated design lands when nothing is decided. Do not use them unless the brief or the brand's own
material asks for exactly that look (then only as they use it). If your design shows one, change it before answering.
${bannedLines().join("\n")}`;

const RESTRAINT = `## 8. Restraint
- Spend your boldness in one place: one hero per slide; everything around it quiet and disciplined.
- Remove one accessory before you answer: a badge, a second rule, an eyebrow, a decorative shape, a third colour,
  a sign-off the post does not need. Brand components (badge, band, sign-off, rule) are optional tools, not a template.
- Structure is information: eyebrows, numbering, dividers and borders only when they encode something real.
- Every element must justify itself in one sentence about this post; if it cannot, delete it.
- Copy is design: plain, specific Turkish, active voice, sentence case; each word earns its place.`;

const APPENDIX: Record<CraftEngine, string> = {
  html: `## Engine notes: HTML/CSS (under the design contract)
- Allowed premium techniques: background-image / mask-image / border-image with url() of the listed /brand/… and
  /media/… files; data:image/svg+xml textures (noise, halftone, patterns); linear, radial and conic gradients from
  tokens (color-mix for tints); filter (blur, grayscale, contrast, saturate, drop-shadow), mix-blend-mode,
  backdrop-filter, clip-path, mask-image; inline SVG geometry inside shape layers for icons, illustrations, patterns
  and charts. Text stays in text layers (no text inside SVG).
- Grain recipe (a shape layer with data-role="decoration", placed above the photo and BELOW the text layers):
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='240' height='240'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.85' numOctaves='2' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)' opacity='.55'/%3E%3C/svg%3E");
  opacity: .05–.09; mix-blend-mode: multiply (light grounds) or screen (dark grounds).
- Type over a photo: a scrim is a shape layer between the photo and the text, e.g.
  background: linear-gradient(to top, color-mix(in srgb, var(--brand-text) 72%, transparent), transparent 60%);
  the type on it then takes the ground colour (var(--brand-background)), so it reads on light and dark brands.
- Intentional overlap (type crossing a photo edge, a word behind a cut-out): put data-allow-overlap on the text
  layer AND on the element it overlaps; contrast is still measured.
- Rich type: spans inside one text layer for weight / size / colour changes (sparingly); text-wrap: balance for
  headlines; font-feature-settings / font-variant-numeric: tabular-nums for numbers.`,
  svg: `## Engine notes: SVG
- Precision is your strength: exact baselines, optical kerning via letter-spacing, paint-order="stroke" for outlined
  type, <textPath> only if the sanitiser keeps it, numbers with font-variant-numeric.
- Depth: <filter> with feTurbulence (grain at 3–6% opacity), feGaussianBlur + feOffset (soft shadows),
  feColorMatrix (duotone a photo); <mask> and <clipPath> for meaningful shapes; radial gradients as light.
- Icons, illustrations, patterns and charts are paths you draw: one stroke weight, rounded or square caps by brand
  character, brand colours.
- Big type is allowed: estimate widths generously (≈ 0.6 em per glyph for a bold sans, more for wide faces), keep the
  hero inside the safe area, and correct from the measured widths in the report.`,
  code: `## Engine notes: Python (studio_brand, Pillow, skia, numpy, OpenCV)
- You can do what markup cannot: real light and shadow, grain, duotone, halftone, generative patterns (seeded),
  masks with soft edges, blend modes via numpy. Use them to serve the direction, not as decoration.
- Smooth edges: draw shapes and masks with skia (antialiased) or at 2× and downscale with LANCZOS; Pillow's
  ImageDraw shapes are aliased at 1×.
- Rich type: compose a headline from several sb.text runs measured with sb.measure (same baseline, one style per
  run); keep every copy run in sb.text so the checks see it; balance line breaks yourself with max_width.
- Grain: sb.noise(img, 0.03–0.05) after the photo/colour, before the text. Light: sb.radial_gradient behind the
  product. Shadows: sb.shadow(layer, blur, colour) under cut-outs.`,
  canvas: `## Engine notes: canvas (Wecra operations)
- Build with frames, auto layout for text stacks, and real image fills; compute geometry before placing; use effects
  (shadows, blurs, blend modes) sparingly and by intent; keep text as text layers.`,
};

/** The craft guide for one engine: the shared guide plus that engine's appendix. */
export function craftGuidance(engine: CraftEngine): string {
  return [
    "<craft_guide>",
    "# Craft guide for brand posts and carousels (Instagram 1080×1350 first)",
    STANDARD,
    TYPOGRAPHY,
    COMPOSITION,
    COLOUR,
    TEXTURE,
    IMAGES,
    CAROUSEL,
    BANNED,
    RESTRAINT,
    APPENDIX[engine],
    "</craft_guide>",
  ].join("\n\n");
}

/** The shared guide without an engine appendix (directions call, judge). */
export function craftCore(): string {
  return [TYPOGRAPHY, COMPOSITION, COLOUR, TEXTURE, IMAGES, CAROUSEL, BANNED, RESTRAINT].join(
    "\n\n",
  );
}
