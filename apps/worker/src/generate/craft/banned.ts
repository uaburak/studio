/**
 * The looks generated design lands on when nothing else is decided (Anthropic's frontend-design
 * clusters, HyperFrames' "BANNED by default", plus social-post specific ones). Banned unless the
 * brief or the brand's own material asks for it — and then only as they use it. The directions
 * call names which ones each direction avoids; the judge names the ones it sees (by id).
 */

export interface BannedDefault {
  id: string;
  /** What it looks like (for prompts). */
  look: string;
}

export const BANNED_DEFAULTS = [
  {
    id: "cream-serif-terracotta",
    look: "a warm cream ground (near #F4F1EA) with a high-contrast serif display and a terracotta / clay accent (near #D97757)",
  },
  {
    id: "dark-void-neon",
    look: "a near-black or navy void with one acid-green, vermilion or neon accent and small elements floating in its middle; glow and bloom",
  },
  {
    id: "centered-stack",
    look: "everything centred: eyebrow, headline, body and a button stacked in the middle of an empty ground",
  },
  {
    id: "saas-cards",
    look: "content chopped into identical rounded cards with one radius everywhere and the same soft grey shadow (rgba(0,0,0,.1)); three cards in a row; KPI grids",
  },
  {
    id: "template-chrome",
    look: "a tracked ALL-CAPS eyebrow above every heading, 'A · B · C' meta strings, 'WORD — fragment' labels, monospace data labels, '→' appended to every call to action",
  },
  {
    id: "fake-numbering",
    look: "01 / 02 / 03 markers on content that is not a real sequence",
  },
  {
    id: "one-word-accent",
    look: "one word of the headline in italic, bold or the accent colour as the only design idea",
  },
  {
    id: "gradient-glass",
    look: "purple or blue gradients, mesh gradient washes, glassmorphism cards, glowing orbs, bokeh, particles, lens flares",
  },
  {
    id: "brand-kit-stamp",
    look: "the same badge + accent band + sign-off row on every post whatever the content (components used as a template, not because the post needs them)",
  },
  {
    id: "boxed-photo-beside-text",
    look: "a photo rectangle beside a text block, both floating with equal margins, when the photo could carry the whole post",
  },
  {
    id: "dimmed-photo-title",
    look: "a title over a uniformly darkened photo (a full-frame 40–60% black overlay)",
  },
  {
    id: "logo-corner-filler",
    look: "a small logo docked in a corner of every slide as filler (unless the brand's rules ask for it)",
  },
  {
    id: "web-page-on-a-post",
    look: "web UI on a post: pill buttons ('Hemen keşfet'), nav-like headers, checkmark feature lists, 'Learn more' links",
  },
  {
    id: "emoji-clipart",
    look: "emoji, clip-art, sparkles or stock icon sets used as decoration",
  },
  {
    id: "wall-of-text",
    look: "paragraphs on a post; more than about 25 words on a content slide or 12 on a cover; many small lines",
  },
  {
    id: "default-type",
    look: "Inter, Roboto, Open Sans, Lato, Poppins or Playfair + DM Sans chosen by default (fine only when they are the brand's fonts), or two similar sans-serifs together",
  },
  {
    id: "hairline-broadsheet",
    look: "dense newspaper columns, hairline rules everywhere and zero radius as a style (unless the brand is editorial)",
  },
  {
    id: "same-layout-every-slide",
    look: "every carousel slide built on the identical layout with only the text changed",
  },
] as const satisfies readonly BannedDefault[];

export type BannedDefaultId = (typeof BANNED_DEFAULTS)[number]["id"];
export const BANNED_IDS = BANNED_DEFAULTS.map((b) => b.id) as BannedDefaultId[];

/** The banned list as prompt lines. */
export function bannedLines(): string[] {
  return BANNED_DEFAULTS.map((b) => `- ${b.id}: ${b.look}`);
}
