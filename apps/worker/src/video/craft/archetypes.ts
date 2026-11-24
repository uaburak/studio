/**
 * Scene archetypes for social reels and the transitions that join them (A5). The storyboard
 * names one archetype per scene and one transition per seam; the composition author gets the
 * matching guidance. Each archetype carries its job, a layout that works at 9:16 and a hero
 * move, so scenes differ by design instead of all being "headline fades up".
 */

export const SCENE_ARCHETYPES = [
  "hook",
  "problem",
  "reveal",
  "list",
  "product_hero",
  "before_after",
  "quote",
  "proof",
] as const;
export type SceneArchetype = (typeof SCENE_ARCHETYPES)[number];

export interface ArchetypeGuide {
  /** What the scene must do for the viewer. */
  job: string;
  /** A 9:16 layout that works. */
  layout: string;
  /** One hero move. */
  move: string;
  /** Typical length in seconds. */
  seconds: [number, number];
  /** Words on screen (headline). */
  maxWords: number;
}

export const ARCHETYPE_GUIDE: Record<SceneArchetype, ArchetypeGuide> = {
  hook: {
    job: "Frame 0 is the thumbnail: the bold line, the result or the product is already on screen at t=0 (never black, never a logo). The question or the change lands inside the first beat.",
    layout:
      "One giant line (title 7–9% of the frame height, 135–170 px) stacked vertically inside the safe zone, or the result image cropped full-bleed with the line over a sized scrim. One accent word that carries the meaning.",
    move: "The line is legible on frame 0 (set its landed state at t=0); motion arrives in the world around it: a slow camera push 1.00→1.04 on the ground, or one word swapping like a slot machine at ~0.1 s a roll.",
    seconds: [1.6, 2.8],
    maxWords: 7,
  },
  problem: {
    job: "The old way failing, the pain or the question, shown so a stranger recognises it.",
    layout:
      "Asymmetric: the line anchored top-left of the safe zone, the object of the problem (photo crop, a real number, a struck-through word) large in the lower half.",
    move: "Words arrive per word with blur 6→0 px and opacity in 0.13 s, 0.067 s apart, no translate; one element fails on screen (a strike, a drop, a crack).",
    seconds: [1.8, 3.2],
    maxWords: 7,
  },
  reveal: {
    job: "The answer, the product or the idea named, about 20–30% into the film.",
    layout:
      "The ground changes (colour flood to the accent or to a photo), the name lands centred-low as the hero; everything else leaves.",
    move: "Entered through an object of the previous shot (it grows past the frame and becomes the new ground), the name sets with a spring at damping 0.75–0.8 on scale only.",
    seconds: [1.6, 3],
    maxWords: 5,
  },
  list: {
    job: "2–4 facts or steps, each its own beat (never three identical cards in a row).",
    layout:
      "One item at a time owns the frame (a big numeral or keyword + one short line), or a vertical stack that builds item by item down the safe zone with a shared left edge.",
    move: "Items enter 40–80 ms apart with a mask reveal (clip-path inset) or a slide from the stack edge; the previous item dims to 35% instead of leaving.",
    seconds: [2.4, 4.5],
    maxWords: 9,
  },
  product_hero: {
    job: "The product (or the brand's photo) as the subject: it fills at least 40% of the frame.",
    layout:
      "The product image large and cropped with intent (bleeding off one edge), name and one line in the opposite third; no rounded card, no drop shadow box.",
    move: "A 0.6–0.9 s camera push or a parallax of two planes (image moves 50–70% as far as the type), then everything holds still to read.",
    seconds: [2, 3.6],
    maxWords: 6,
  },
  before_after: {
    job: "The same thing without and with the brand: the change is the message.",
    layout:
      "One frame split by a wipe line that travels (vertical or horizontal), labels in type, not chips; the new side calm, the old side busy.",
    move: "The wipe travels across in 0.5–0.7 s power2.inOut; the 'after' label lands on the wipe's arrival.",
    seconds: [2.4, 4],
    maxWords: 6,
  },
  quote: {
    job: "A real voice: a customer line, an expert sentence or a fact from the brand, attributed.",
    layout:
      "Large type set ragged with generous leading, the attribution small (≥ 32 px) under it; quotation marks as a typographic element, not decoration.",
    move: "Per word from light grey to ink 0.07–0.1 s apart, no position change; the attribution fades in after the last word.",
    seconds: [2.4, 4.5],
    maxWords: 14,
  },
  proof: {
    job: "Evidence: a real number, a result or a step being done, from the brand facts only.",
    layout:
      "One real number huge (fills 60–90% of the safe width) with its unit and a one-line meaning; no KPI grid.",
    move: "The number counts or rolls in 0.5–0.8 s and lands with a short overshoot spring on scale (damping 0.8); the meaning line follows 0.1–0.2 s later.",
    seconds: [2, 3.6],
    maxWords: 8,
  },
};

/**
 * The closing card (`cta` in the reel data; its window is the last `CTA_MS` of a motion reel).
 * Not a storyboard scene: the reel data keeps it as `cta`, so the editors show it as "Kapanış".
 */
export const CTA_GUIDE: ArchetypeGuide = {
  job: "The mark lands once, with weight, and the call to action holds still to be read (the film's last line holds ≥ 2 s: start its entrance in the previous scene's last 0.3 s).",
  layout:
    "Built, not a still: the logo (or the brand name set in the display face) is carried in, typed or wiped in; the call to action in large type under it, inside the safe zone. Never the logo docked small in a corner.",
  move: "Carried in from the previous shot's object or wiped in with the accent ground; once landed, dead still until the end.",
  seconds: [1.8, 1.8],
  maxWords: 6,
};

export const TRANSITION_KINDS = [
  "hard_cut",
  "whip",
  "colour_flood",
  "iris",
  "dip_cut",
  "blur_swap",
  "object_becomes_world",
  "morph",
  "zoom_through",
  "carry_across",
  "mask_wipe",
] as const;
export type TransitionKind = (typeof TRANSITION_KINDS)[number];

/** How each transition is built (seconds, eases) — measured on HyperFrames' films. */
export const TRANSITION_GUIDE: Record<TransitionKind, string> = {
  hard_cut:
    "Cut at the fastest frame of a move, with matching direction and speed on both sides. At most a third of the seams.",
  whip: "A horizontal or vertical smear of 0.13–0.3 s (blur 15–20 px along the move); the arriving element lands blurred and sharpens in ~0.13 s.",
  colour_flood:
    "The hero object stays while the whole ground changes colour in ~0.4 s power2.inOut.",
  iris: "clip-path: circle() opens from the point that caused it (a dot, a word, the product) onto the next world in 0.15–0.3 s.",
  dip_cut:
    "The outgoing frame darkens ~40% for 3 frames before a hard cut, so the cut reads as meant.",
  blur_swap:
    "On one stage: out opacity → 0 with ~8 px blur in 0.13–0.2 s; in blur → 0 in 0.13 s; the ground never cuts.",
  object_becomes_world:
    "A shape or image grows past the frame in 0.65 s ease-in-out, its radius shrinking; what was around it blurs ~15 px and fades in 0.3 s; the new content arrives while it still grows.",
  morph:
    "One container widens into the next (e.g. ~110 → ~880 px in 0.2 s power3.out) with a horizontal blur 12 → 0.",
  zoom_through:
    "The camera tracks to an element (0.6 s with blur), then it scales from ~8% to ~250% of the frame in 0.35 s, strong ease-in; its fill becomes the next frame.",
  carry_across:
    "The result shrinks 1 → 0.6 with blur peaking at 6 px mid-move and lands inside the next scene as it builds around it.",
  mask_wipe:
    "The next scene is revealed by a clip-path inset travelling from one edge in 0.4–0.6 s power2.inOut, caused by a line or an edge already on screen.",
};
