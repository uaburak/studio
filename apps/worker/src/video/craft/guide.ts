/**
 * The motion craft guide the storyboard writer, the composition author and the reviewer all
 * read (A5). Model-facing, so English like the other generation prompts; every number comes
 * from `numbers.ts` so the checks measure exactly what the guide asks for.
 */
import {
  ARCHETYPE_GUIDE,
  CTA_GUIDE,
  SCENE_ARCHETYPES,
  TRANSITION_GUIDE,
  TRANSITION_KINDS,
} from "./archetypes.ts";
import {
  CAPTIONS,
  MOTION,
  PACING,
  READ_HOLD,
  REEL_FPS,
  SAFE_ZONE,
  TEXT_FLOOR_PX,
  TRANSITION_RULES,
} from "./numbers.ts";

export interface BannedDefault {
  id: string;
  /** Model-facing description. */
  text: string;
  /** Turkish, for notes. */
  label: string;
  /** Words that give it away in a plan or in CSS (lower case). */
  tells: readonly string[];
}

/** Where generated video lands when nothing else is decided: banned unless the brand uses it. */
export const BANNED_DEFAULTS: readonly BannedDefault[] = [
  {
    id: "dark_void",
    text: "a black or dark navy void as the ground with small elements floating in its middle",
    label: "koyu boşlukta yüzen küçük öğeler",
    tells: ["dark void", "black background with floating", "karanlık boşluk"],
  },
  {
    id: "glow_particles",
    text: "glow, bloom, neon, lens flares, glowing orbs and rings, floating particles as decoration",
    label: "parlama / neon / parçacık süsü",
    tells: [
      "glow",
      "bloom",
      "neon",
      "lens flare",
      "particle",
      "orb",
      "parçacık",
      "parlama",
      "ışıltı",
    ],
  },
  {
    id: "purple_gradient",
    text: "purple or blue gradients and mesh gradients",
    label: "mor / mavi degrade, mesh degrade",
    tells: ["purple gradient", "mesh gradient", "mor degrade", "mavi-mor"],
  },
  {
    id: "glass_cards",
    text: "glass cards (backdrop blur panels, frosted rectangles)",
    label: "cam kartlar",
    tells: ["glass", "glassmorphism", "frosted", "backdrop-filter", "cam kart", "buzlu cam"],
  },
  {
    id: "fade_slide_up",
    text: "every element fading in and sliding up the same way; every scene entering the same way",
    label: "her şey solarak yukarı kayıyor",
    tells: ["fade up", "fade-in and slide up", "slide up", "solup yukarı"],
  },
  {
    id: "three_cards",
    text: "three cards in a row, KPI grids, a title over a dimmed screenshot",
    label: "yan yana üç kart / KPI ızgarası",
    tells: ["three cards", "3 cards", "kpi grid", "üç kart"],
  },
  {
    id: "docked_logo",
    text: "the logo docked small in a corner for the whole film",
    label: "köşeye sabitlenmiş logo",
    tells: ["logo in the corner", "corner logo", "köşede logo", "watermark"],
  },
  {
    id: "cream_serif",
    text: "a cream paper ground with a serif display, italic accent words, '01 / 02' labels, monospace caps labels and pill chips",
    label: "krem kâğıt + serif + mono etiket kalıbı",
    tells: ["cream paper", "pill chip", "monospace caps", "krem kağıt"],
  },
  {
    id: "moving_while_read",
    text: "text that keeps moving, drifting, breathing or scaling while it is read",
    label: "okunurken kayan / nefes alan metin",
    tells: ["floating loop", "breathing", "pulse", "yoyo", "drift"],
  },
  {
    id: "hud_decor",
    text: "corner brackets, frame borders, HUD readouts and corner labels as decoration",
    label: "köşe parantezi / HUD süsü",
    tells: ["corner bracket", "hud", "frame border"],
  },
];

/** Plan/CSS text that names a banned default (ids). */
export function bannedTellsIn(text: string): string[] {
  const t = text.toLocaleLowerCase("tr");
  return BANNED_DEFAULTS.filter((b) => b.tells.some((tell) => t.includes(tell))).map((b) => b.id);
}

const list = (xs: readonly string[]) => xs.map((x) => `- ${x}`).join("\n");

/** The craft rules: eases, springs, holds, transitions, beat grid, 9:16 layout, captions. */
export const MOTION_CRAFT_GUIDE = `# Motion craft for 9:16 social reels (${REEL_FPS} fps, 1080×1920)

## Eases by role (never the same ease and length on everything)
- Arrival: a long-tailed ease-out (${MOTION.eases.enter.join(" or ")}); landing takes longer than leaving.
- Camera move, colour flood, wipe: eases both ways (${MOTION.eases.move.join(", ")}).
- Exit, zoom-through: accelerates (${MOTION.eases.exit.join(", ")}). Mirror eases across a seam (power3.in out → power3.out in) so speeds match.
- Linear ("none") only for rotation, progress and constant speed that is the point.
- "power2.out, 0.5 s on everything" is the flat default that makes a film look generated.

## Springs
- Named by damping ratio: 1.0 never bounces, ${MOTION.springDamping[0]}–${MOTION.springDamping[1]} reads premium (use this), 0.4–0.6 playful, under 0.3 cartoon.
- Position and scale may spring; opacity and colour never bounce. Use R.spring(${MOTION.springDamping[0]}…${MOTION.springDamping[1]}).

## Durations, exits, overlap, stagger
- A fast move takes ${MOTION.fastMoveSec[0]}–${MOTION.fastMoveSec[1]} s. One move is one tween.
- Exits are ${MOTION.exitShorterBy[0] * 100}–${MOTION.exitShorterBy[1] * 100}% shorter than their entrances, one smooth motion (never slide, stop, then leave).
- Overlap: the next element starts when the previous is ${MOTION.overlap[0] * 100}–${MOTION.overlap[1] * 100}% done (fully sequential looks robotic, all at once looks cheap).
- Stagger: letters one frame apart, words ${MOTION.staggerWordSec[0] * 1000}–${MOTION.staggerWordSec[1] * 1000} ms, list items ${MOTION.staggerListSec[0] * 1000}–${MOTION.staggerListSec[1] * 1000} ms.
- One hero move per shot; secondary moves travel 50–70% as far, start 100–200 ms after it, everything else holds still.

## Titles and holds
- A landed title is dead still; the motion moves on to the next element, the camera or the world behind it.
- Vary title entrances within the film (never fade + slide-up for each): per word blur(6px)→0 with opacity in 0.13 s, 0.067 s apart, no translate · per word light grey → ink 0.07–0.1 s apart · the whole line blurring in 8→0 px in 0.13–0.2 s · per letter for a name, 0.1 s apart, opacity 0.3→1 · a mask reveal (clip-path inset) · one word rolling like a slot machine (~0.1 s a roll).
- Reading hold: a line holds ${READ_HOLD.baseSec} s + ${READ_HOLD.perWordSec} s per word after it has landed; a one- or two-word chapter line may hold ${READ_HOLD.chapterSec} s; the film's last line at least ${READ_HOLD.lastLineSec} s. Then exit with a blur-out and fade of 0.13–0.25 s, word by word, or with the scene's move.
- Title size: 4–9% of the frame height (77–173 px); quiet lines 2.5–4% (48–77 px). Hero words may fill the whole safe width. One highlighted word in the accent colour, and it carries meaning.
- Nothing meant to be read under ${TEXT_FLOOR_PX} px. Too many words: cut words, never shrink below the floor. About 5 words per line for a claim.
- Fit long lines by measuring (R.fit), never by guessing character widths.

## Rhythm and pacing (vertical is faster than landscape)
- Shots of 1–2 s with motion inside them; something new every ${PACING.newBeatSec[0]}–${PACING.newBeatSec[1]} s; never more than ${PACING.deadStretchSec} s with nothing changing on screen.
- Contrast speeds: fast process, then a hold of ${MOTION.prePayoffHoldSec[0]}–${MOTION.prePayoffHoldSec[1]} s before the payoff, which plays at normal speed. The payoff before the swipe.
- With music, cut on the beat (R.beats / R.beatNear) and change the layout on the bar (every 4 beats). With a voice-over the voice is the clock: text lands on the word that says it.

## Transitions with a cause
- Use ${TRANSITION_RULES.minKinds}–${TRANSITION_RULES.maxKinds} kinds of transition in one film, each caused by something on screen (an object grows into the next world, a line becomes a wipe, a dot becomes an iris).
- At most a third of the seams are hard cuts; worlds never crossfade into each other.
${TRANSITION_KINDS.map((k) => `- ${k}: ${TRANSITION_GUIDE[k]}`).join("\n")}

## 9:16 layout
- Platform UI covers the edges. Every word and the product stay inside the clear area x ${SAFE_ZONE.x0}–${SAFE_ZONE.x1}, y ${SAFE_ZONE.y0}–${SAFE_ZONE.y1}; below y ${SAFE_ZONE.railY} keep words left of x ${SAFE_ZONE.railX} (the action rail). Outside it only texture or decoration.
- Frame 0 is the thumbnail and the hook: the bold line, the result or the product is already on screen at t = 0. Never black, never a logo.
- Many viewers watch muted: the picture carries the hook; speech is captioned.
- One subject, stacked vertically; the hero of a shot fills at least 40% of the frame's height or width. A small object in the middle of an empty frame is never a shot.
- Several worlds (grounds, scales) joined through objects on screen, one palette and type system across them; never one dark canvas with small things floating in it.
- The brand mark lands once with weight, on the closing card; before that the brand shows only through its colours, type and pictures.

## Captions (engine-owned)
- Spoken words are captioned by the engine: ${CAPTIONS.minWords}–${CAPTIONS.maxWords} words a group, word-by-word highlight, measured to fit ${CAPTIONS.maxWidthPx} px, bottom edge at y ${CAPTIONS.bottomY}. When captions are on, keep scene text out of the caption band (y ${CAPTIONS.bottomY - CAPTIONS.bandPx}–${CAPTIONS.bottomY}).

## Banned by default (unless the brand's own material uses it)
${list(BANNED_DEFAULTS.map((b) => b.text))}
`;

/** Archetype and closing-card guidance as one block (storyboard and author prompts). */
export const ARCHETYPES_BLOCK = `# Scene archetypes
${SCENE_ARCHETYPES.map((a) => {
  const g = ARCHETYPE_GUIDE[a];
  return `## ${a} (${g.seconds[0]}–${g.seconds[1]} s, headline ≤ ${g.maxWords} words)
- Job: ${g.job}
- Layout: ${g.layout}
- Move: ${g.move}`;
}).join("\n")}
## cta (closing card, the reel data's "cta"; fixed window at the end)
- Job: ${CTA_GUIDE.job}
- Layout: ${CTA_GUIDE.layout}
- Move: ${CTA_GUIDE.move}
`;
