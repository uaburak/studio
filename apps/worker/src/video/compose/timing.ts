/**
 * When everything happens in a composed reel (A5): scene windows (from the spec's durations,
 * anchored to the voice for narration, snapped to the music's beat grid for motion reels),
 * the closing card window and the caption groups. Computed in Node and handed to the page as
 * `R.scenes` / `R.cta` / captions, so the model's timeline never hard-codes a scene time.
 */
import type { ReelSpec, ReelWord } from "@studio/contract";
import { CAPTIONS, countWords, snapToBeat, toFrameSec } from "../craft/numbers.ts";
import { CTA_MS } from "../recipes.ts";

export interface TimeWindow {
  start: number;
  end: number;
  dur: number;
}

export interface SceneWindow extends TimeWindow {
  index: number;
}

export interface CaptionWordTiming {
  text: string;
  start: number;
  end: number;
}

export interface CaptionGroup {
  start: number;
  end: number;
  words: CaptionWordTiming[];
}

export interface ReelTiming {
  /** Seconds. */
  duration: number;
  scenes: SceneWindow[];
  cta: TimeWindow | null;
  /** Beat times in reel seconds (empty without music or without a steady beat). */
  beats: number[];
  bpm: number | null;
  captions: CaptionGroup[];
}

const win = (start: number, end: number): TimeWindow => ({
  start: toFrameSec(start),
  end: toFrameSec(end),
  dur: toFrameSec(end) - toFrameSec(start),
});

/** Scene windows and the closing card of a spec (seconds). */
export function sceneWindows(spec: ReelSpec): { scenes: SceneWindow[]; cta: TimeWindow | null } {
  const total = spec.durationMs / 1000;
  const ctaSec = spec.cta.trim() ? CTA_MS / 1000 : 0;
  const ctaStart = Math.max(0, total - ctaSec);
  const durations = spec.scenes.map((s) => s.durationMs / 1000);
  const sum = durations.reduce((a, b) => a + b, 0);
  // Motion reels: durations add up to the content part already; narration: scale to it.
  const scale = sum > 0 && spec.recipe !== "motion_graphics" ? ctaStart / sum : 1;
  let cursor = 0;
  const scenes = durations.map((d, index) => {
    const start = cursor;
    cursor += d * scale;
    const end = index === durations.length - 1 ? Math.max(cursor, ctaStart) : cursor;
    return { index, ...win(start, Math.min(end, total)) };
  });
  return { scenes, cta: ctaSec > 0 ? win(ctaStart, total) : null };
}

/**
 * Narration: scene `i` starts on the word that begins its voice line (text lands on the word
 * that says it). Lines are matched by word position, not text, so a repeated word cannot
 * take the wrong time. Returns scene durations in ms filling `[0, contentEndMs]`.
 */
export function anchorScenesToVoice(input: {
  voiceLines: readonly string[];
  words: readonly ReelWord[];
  contentEndMs: number;
  /** Lead before the anchor word (the scene's entrance lands on the word). */
  leadMs?: number;
}): number[] | null {
  const { voiceLines, words } = input;
  const n = voiceLines.length;
  if (n === 0 || words.length === 0) return null;
  const counts = voiceLines.map((l) => countWords(l));
  const totalLineWords = counts.reduce((a, b) => a + b, 0);
  if (totalLineWords === 0) return null;
  const lead = input.leadMs ?? 150;
  const starts: number[] = [0];
  let cum = 0;
  for (let i = 1; i < n; i++) {
    cum += counts[i - 1] ?? 0;
    const idx = Math.min(words.length - 1, Math.round((cum / totalLineWords) * words.length));
    const anchor = Math.max(0, (words[idx]?.startMs ?? 0) - lead);
    starts.push(Math.max(anchor, (starts[i - 1] ?? 0) + 800));
  }
  const end = Math.max(input.contentEndMs, (starts.at(-1) ?? 0) + 800);
  return starts.map((s, i) => Math.round((starts[i + 1] ?? end) - s));
}

/**
 * Motion reels with music: move every cut onto the nearest beat (within `maxDistSec`), keeping
 * each scene at least 0.8 s. Durations in ms.
 */
export function snapDurationsToBeats(
  durationsMs: readonly number[],
  beats: readonly number[],
  maxDistSec = 0.3,
): number[] {
  if (beats.length === 0 || durationsMs.length < 2) return [...durationsMs];
  const ends: number[] = [];
  let cursor = 0;
  for (const d of durationsMs) {
    cursor += d / 1000;
    ends.push(cursor);
  }
  const snapped: number[] = [];
  let prev = 0;
  for (const end of ends) {
    // The last scene's end runs into the closing card: keep it on the beat too.
    const s = snapToBeat(end, beats, maxDistSec);
    const value = s - prev >= 0.8 ? s : end;
    snapped.push(Math.round((value - prev) * 1000));
    prev = value;
  }
  return snapped.map((d) => Math.min(20_000, Math.max(800, d)));
}

const SENTENCE_END = /[.!?…]["”»)]*$/;
const CLAUSE_END = /[,;:—–]["”»)]*$/;

/**
 * Caption groups from word timings: 2–5 words (`maxWords` by energy), broken at sentence ends,
 * pauses of 150 ms or more and the word limit; one group on screen at a time, the first not
 * before 0.15 s, every group killed hard at its end.
 */
export function captionGroups(
  words: readonly ReelWord[],
  options: { maxWords?: number; durationSec?: number } = {},
): CaptionGroup[] {
  const maxWords = Math.min(CAPTIONS.maxWords, Math.max(CAPTIONS.minWords, options.maxWords ?? 4));
  const raw: ReelWord[][] = [];
  let cur: ReelWord[] = [];
  const flush = () => {
    if (cur.length) raw.push(cur);
    cur = [];
  };
  for (const w of words) {
    if (!w.word.trim()) continue;
    const prev = cur.at(-1);
    if (prev && w.startMs - prev.endMs >= CAPTIONS.pauseBreakMs) flush();
    cur.push(w);
    if (
      cur.length >= maxWords ||
      SENTENCE_END.test(w.word) ||
      (CLAUSE_END.test(w.word) && cur.length >= CAPTIONS.minWords)
    ) {
      flush();
    }
  }
  flush();
  // A lone word joins its neighbour when the pause allows (groups of 2–5 words).
  const merged: ReelWord[][] = [];
  for (const g of raw) {
    const prev = merged.at(-1);
    const prevLast = prev?.at(-1);
    const first = g[0];
    if (
      g.length === 1 &&
      prev &&
      prevLast &&
      first &&
      prev.length < CAPTIONS.maxWords &&
      first.startMs - prevLast.endMs < 400 &&
      !SENTENCE_END.test(prevLast.word)
    ) {
      prev.push(...g);
      continue;
    }
    if (prev && prev.length === 1 && prevLast && first && g.length < CAPTIONS.maxWords) {
      if (first.startMs - prevLast.endMs < 400 && !SENTENCE_END.test(prevLast.word)) {
        merged[merged.length - 1] = [...prev, ...g];
        continue;
      }
    }
    merged.push([...g]);
  }
  const limit = options.durationSec ?? Number.POSITIVE_INFINITY;
  const groups: CaptionGroup[] = merged.map((g) => ({
    start: Math.max(CAPTIONS.firstStartSec, (g[0]?.startMs ?? 0) / 1000 - 0.05),
    end: Math.min(limit, (g.at(-1)?.endMs ?? 0) / 1000 + 0.1),
    words: g.map((w) => ({ text: w.word, start: w.startMs / 1000, end: w.endMs / 1000 })),
  }));
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i];
    const next = groups[i + 1];
    if (!g) continue;
    if (next) {
      // No flicker between close groups; never two on screen.
      if (next.start - g.end < 0.3) g.end = next.start;
      if (g.end > next.start) g.end = next.start;
    }
    g.start = toFrameSec(g.start);
    g.end = Math.max(g.start + 0.2, toFrameSec(g.end));
  }
  return groups.filter((g) => g.start < limit);
}

/** Everything the page needs to know about time. */
export function reelTiming(
  spec: ReelSpec,
  options: { beats?: readonly number[]; bpm?: number | null; captionMaxWords?: number } = {},
): ReelTiming {
  const duration = spec.durationMs / 1000;
  const { scenes, cta } = sceneWindows(spec);
  const captions =
    spec.captions && spec.words.length > 0
      ? captionGroups(spec.words, {
          durationSec: duration,
          ...(options.captionMaxWords ? { maxWords: options.captionMaxWords } : {}),
        })
      : [];
  return {
    duration,
    scenes,
    cta,
    beats: (options.beats ?? []).filter((b) => b >= 0 && b <= duration).map((b) => toFrameSec(b)),
    bpm: options.bpm ?? null,
    captions,
  };
}
