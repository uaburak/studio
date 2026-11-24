/**
 * Named composition archetypes for social posts and carousel slides (Instagram 1080×1350 first).
 * The design-directions call picks one per direction (by id); the craft guide lists them; the
 * curated reference folder is organised by the same ids (`agent/references/<id>/`). Ids are
 * stable: stored job results and reference folders refer to them.
 */

export interface Archetype {
  id: string;
  name: string;
  /** When it is the right answer. */
  when: string;
  /** The structure, as concrete as a wireframe in words. */
  structure: string;
  /** The ways it goes wrong (the judge looks for these). */
  pitfalls: string;
}

export const ARCHETYPES = [
  {
    id: "editorial-cover",
    name: "Editorial cover",
    when: "Launches, seasonal moments, statements, carousel covers that must stop the scroll.",
    structure:
      "A magazine cover: the headline set very large across the top or bottom third (often bleeding to the margins), one photo or colour field carrying the rest, a small precise secondary line. Type and image share one grid line.",
    pitfalls:
      "Headline too small to read at 360 px; a stack of three type sizes that compete; masthead-style labels that say nothing.",
  },
  {
    id: "oversized-numeral",
    name: "Oversized numeral",
    when: "A verified number from FACTS, a step of a real sequence, a date or countdown.",
    structure:
      "One numeral at 40–70% of the frame height, cropped or tight to the margin, with a short label (≤ 8 words) set small and aligned to the numeral's baseline or cap height.",
    pitfalls:
      "Inventing a number to fill the archetype; the default 'big number + small label + gradient' look; label floating far from the numeral.",
  },
  {
    id: "full-bleed-photo",
    name: "Full-bleed photo with overlaid type",
    when: "A strong photo (the user's, a product in a scene, the AI picture): mood, lifestyle, place.",
    structure:
      "The photo edge to edge; type sits in the photo's calm area (sky, wall, table, shadow) aligned to the safe area; a local gradient scrim from the nearest edge only where contrast needs it.",
    pitfalls:
      "A uniform dark overlay over the whole photo; type over a face or the product label; small text over busy detail.",
  },
  {
    id: "split-screen",
    name: "Split screen",
    when: "Two-part messages: problem / solution, two products, image / statement, this / that.",
    structure:
      "The frame divided into two unequal fields (60/40 or 2/3 + 1/3, vertical or horizontal) with strong contrast between them; one field carries the image or colour, the other the type. The divide can be crossed by one element.",
    pitfalls:
      "A 50/50 split with a photo box and a text box of equal weight (the template split); margins that differ between the halves.",
  },
  {
    id: "typographic-poster",
    name: "Typographic poster",
    when: "No photo; opinion, slogan, announcement, manifesto, a single strong line.",
    structure:
      "Type is the image: one line set huge (fills 70–95% of the safe width), stacked word per line, cropped by the edge or tracked tight; extreme weight or scale contrast with one quiet line.",
    pitfalls:
      "Centred medium-size text on an empty ground; one accent-coloured word as the only idea; awkward breaks that split meaning.",
  },
  {
    id: "quote",
    name: "Quote",
    when: "A real testimonial, an expert's words, the brand's manifesto line.",
    structure:
      "The quote as hero (large, set with hanging punctuation or a big quotation mark as a graphic), attribution small and precise beneath, optionally a portrait or texture field.",
    pitfalls:
      "Invented testimonials; tiny attribution unreadable at feed size; decorative quotation marks larger than the message.",
  },
  {
    id: "data-hero",
    name: "Data hero",
    when: "Facts with numbers that exist in FACTS: comparisons, composition, progress.",
    structure:
      "One precisely drawn chart (bars, a single ring, a scale, a proportion square) with exactly one highlighted value in the accent; labels set directly on the marks; no legend.",
    pitfalls:
      "Decorative fake charts; KPI grids; numbers not in FACTS; gridlines and axes that add nothing.",
  },
  {
    id: "product-hero",
    name: "Product hero",
    when: "Product launch or focus; the brand's own product photo is available.",
    structure:
      "The product as a monument: ≥ 45% of the frame height, on a surface with a real contact shadow and directional light (a soft radial light behind it); minimal type placed to balance the product's mass.",
    pitfalls:
      "A small product floating in the middle; covering or cropping the label; a fake drop shadow under a box; redrawing the pack.",
  },
  {
    id: "collage",
    name: "Collage",
    when: "Playful or youthful brands, events, behind the scenes, several products or moments.",
    structure:
      "Layered cut-outs, photos, paper textures and type overlapping on purpose (marked with data-allow-overlap), slight rotations, one clear reading order.",
    pitfalls:
      "No hierarchy; overlap that hides words; everything rotated; clip-art and emoji.",
  },
  {
    id: "list-steps",
    name: "List / steps",
    when: "Tips, how-to, checklists, ingredients: content that really is a list or a sequence.",
    structure:
      "3–5 items on one strong vertical rhythm: large numerals or drawn icons in one column, short lines in the next; generous, equal steps; one item may be highlighted.",
    pitfalls:
      "01/02/03 markers on content that is not a sequence; icons from mixed styles; long sentences per item.",
  },
  {
    id: "grid-mosaic",
    name: "Grid mosaic",
    when: "Ranges, collections, colours, details, variety at a glance.",
    structure:
      "A modular grid of 4–9 cells (images, colour swatches, details) with tight gutters, and one cell that breaks the grid (larger, or holding the type).",
    pitfalls:
      "Identical rounded cards with shadows (the SaaS kit); too many cells to read at feed size.",
  },
  {
    id: "frame-border",
    name: "Frame / passe-partout",
    when: "Announcements, events, heritage or premium brands, a photo that deserves a mount.",
    structure:
      "A thick brand-coloured frame around a photo or message; type set on the frame itself (top or bottom band), like a print or a stamp.",
    pitfalls:
      "A thin hairline border as decoration; a frame in a colour that is not the brand's.",
  },
  {
    id: "diagonal-dynamic",
    name: "Diagonal dynamic",
    when: "Campaign energy: sales, sport, launches, a single urgent message (use sparingly).",
    structure:
      "One strong diagonal (a tilted band, type set on an angle of 6–15°, an image cut on the diagonal) that leads the eye from the hook to the action.",
    pitfalls:
      "Several angles fighting; tilted small text; looking like a discount flyer when the brand is calm.",
  },
  {
    id: "macro-detail",
    name: "Macro detail",
    when: "Craft, ingredients, material, quality stories, textures of the product's world.",
    structure:
      "An extreme crop of a texture or detail filling the frame, with small, precise, well-spaced type in one corner of the safe area.",
    pitfalls:
      "A crop that does not read as anything; type too small for feed size; a blurry upscaled photo.",
  },
  {
    id: "announcement-ticket",
    name: "Announcement / ticket",
    when: "Events, special days, opening hours, dates, webinars: structured practical information.",
    structure:
      "Like a ticket or a poster: the date or the key fact huge, the rest (place, time, how) in a strict small table; perforation or a tab only if it fits the brand.",
    pitfalls:
      "Every line the same size; a wall of info; decorative ticket stubs on a serious brand.",
  },
  {
    id: "before-after",
    name: "Before / after",
    when: "Real transformations, comparisons of two states that the brand can show truthfully.",
    structure:
      "Two states side by side or stacked, one clear divider, matching framing on both sides, two short labels; the after side gets the accent.",
    pitfalls:
      "Fake results; mismatched crops; labels that need explaining.",
  },
  {
    id: "question-hook",
    name: "Question / hook",
    when: "Carousel covers and engagement posts: a question or bold claim the next slides pay off.",
    structure:
      "The question or claim fills the slide in 2–4 lines at display size; a small swipe cue or a cut-off element continuing onto slide 2.",
    pitfalls:
      "Clickbait the content does not pay; a question in small type; generic 'Biliyor muydunuz?' openings.",
  },
  {
    id: "minimal-whitespace",
    name: "Minimal / deliberate space",
    when: "Premium and calm brands, quiet announcements, a single object or line.",
    structure:
      "One small, precise element (a line, an object, a word) in a vast, deliberate field; the empty space is the composition; alignment is exact.",
    pitfalls:
      "Space that looks accidental (the element is just too small); nothing readable at feed size.",
  },
] as const satisfies readonly Archetype[];

export type ArchetypeId = (typeof ARCHETYPES)[number]["id"];
export const ARCHETYPE_IDS = ARCHETYPES.map((a) => a.id) as ArchetypeId[];

export function isArchetypeId(id: unknown): id is ArchetypeId {
  return typeof id === "string" && (ARCHETYPE_IDS as string[]).includes(id);
}

export function archetypeOf(id: string): Archetype | undefined {
  return ARCHETYPES.find((a) => a.id === id);
}

/** The archetype list as prompt text (one line each). */
export function archetypeLines(): string[] {
  return ARCHETYPES.map((a) => `- ${a.id} (${a.name}): ${a.when} ${a.structure}`);
}
