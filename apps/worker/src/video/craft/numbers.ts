/**
 * The measured numbers of the Reels motion craft (A5). One source for the prompts
 * (`guide.ts`), the in-page runtime and the automated checks (`compose/checks.ts`), so what
 * the model is told and what the checks measure never drift apart.
 *
 * Sources: HyperFrames' motion / captions / vertical / review references (Apache-2.0,
 * measured on their launch films) and the research notes in docs/URETIM-RESIM.md.
 */

export const REEL_W = 1080;
export const REEL_H = 1920;
export const REEL_FPS = 30;

/**
 * Cross-platform 9:16 clear area (Instagram Reels, TikTok, Shorts all leave it free): words and
 * the product stay inside it. Below `railY` TikTok's action rail narrows it to `railX`.
 */
export const SAFE_ZONE = { x0: 120, x1: 888, y0: 288, y1: 1248, railY: 840, railX: 780 } as const;

/** Text meant to be read: 2.6% of the short side (28 px at 1080). */
export const TEXT_FLOOR_PX = 28;

/** Reading hold: 0.5 s + 0.3 s a word; one- or two-word chapter lines may hold 0.4 s. */
export const READ_HOLD = { baseSec: 0.5, perWordSec: 0.3, chapterSec: 0.4, lastLineSec: 2 };

export function readingHoldSec(words: number, opts: { last?: boolean } = {}): number {
  const n = Math.max(0, Math.round(words));
  if (n === 0) return 0;
  const hold = n <= 2 ? READ_HOLD.chapterSec : READ_HOLD.baseSec + READ_HOLD.perWordSec * n;
  return opts.last ? Math.max(READ_HOLD.lastLineSec, hold) : hold;
}

export function countWords(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

export const MOTION = {
  /** Springs read premium between these damping ratios (1.0 never bounces). */
  springDamping: [0.7, 0.85] as const,
  /** Exits are 40–50% shorter than their entrances (exit = 50–60% of the entrance). */
  exitShorterBy: [0.4, 0.5] as const,
  /** The next element starts when the previous is 30–50% done. */
  overlap: [0.3, 0.5] as const,
  /** Stagger in seconds. */
  staggerWordSec: [0.06, 0.12] as const,
  staggerListSec: [0.04, 0.08] as const,
  staggerLetterSec: 1 / REEL_FPS,
  /** A fast move. */
  fastMoveSec: [0.3, 0.6] as const,
  /** Hold before the payoff. */
  prePayoffHoldSec: [0.3, 0.75] as const,
  eases: {
    enter: ["expo.out", "power4.out"],
    move: ["power2.inOut"],
    exit: ["power3.in"],
    linear: ["none"],
  },
} as const;

export const TRANSITION_RULES = {
  /** Distinct transition kinds in one film. */
  minKinds: 3,
  maxKinds: 5,
  /** At most a third of the seams between beats are hard cuts. */
  maxHardCutShare: 1 / 3,
} as const;

/** Vertical pacing. */
export const PACING = {
  /** Something new every 2–4 s. */
  newBeatSec: [2, 4] as const,
  /** Shortest / longest scene the storyboard may plan. */
  sceneMinSec: 1.2,
  sceneMaxSec: 5,
  /** Over this long with nothing changing on screen is a dead stretch. */
  deadStretchSec: 3,
  /** A film longer than this that tells something gets a music bed. */
  musicFromSec: 15,
} as const;

export const CAPTIONS = {
  minWords: 2,
  maxWords: 5,
  /** Break a group at a pause at least this long. */
  pauseBreakMs: 150,
  baseFontPx: 78,
  minFontPx: 42,
  /** Inside the safe zone's width. */
  maxWidthPx: SAFE_ZONE.x1 - SAFE_ZONE.x0,
  /** Bottom edge of the caption band (the lowest every 9:16 safe area allows). */
  bottomY: SAFE_ZONE.y1,
  /** Height reserved for two caption lines above `bottomY`. */
  bandPx: 220,
  /** A caption at exactly 0 s looks pre-existing. */
  firstStartSec: 0.15,
  /** Every group ends with a hard kill. */
  killSec: 0.12,
} as const;

/** Frames per beat = fps × 60 / BPM. */
export function framesPerBeat(bpm: number, fps = REEL_FPS): number {
  return (fps * 60) / bpm;
}

/**
 * Beat `index` of a grid, rounded to a frame from its index (never by adding a rounded beat
 * repeatedly: at 128 BPM and 30 fps that drifts 2 frames in 32 beats).
 */
export function beatTimeSec(index: number, bpm: number, offsetSec = 0, fps = REEL_FPS): number {
  return Math.round((offsetSec + (index * 60) / bpm) * fps) / fps;
}

/** The beat nearest `t` within `maxDistSec`, else `t` itself. */
export function snapToBeat(t: number, beats: readonly number[], maxDistSec = 0.25): number {
  let best = t;
  let bestDist = maxDistSec;
  for (const b of beats) {
    const d = Math.abs(b - t);
    if (d <= bestDist) {
      best = b;
      bestDist = d;
    }
  }
  return best;
}

/** Round seconds to the frame grid. */
export function toFrameSec(t: number, fps = REEL_FPS): number {
  return Math.round(t * fps) / fps;
}
