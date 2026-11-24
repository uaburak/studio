/**
 * Automated checks of a composed reel (A5), measured before anyone looks at it: the numbers
 * the craft guide asks for, read back from the seeked page. Each finding is a note in the
 * review format `t · where · problem → change`, ranked P0 (breaks the read), P1 (weakens the
 * film), P2 (polish).
 */
import sharp from "sharp";
import {
  CAPTIONS,
  PACING,
  readingHoldSec,
  SAFE_ZONE,
  TEXT_FLOOR_PX,
  TRANSITION_RULES,
} from "../craft/numbers.ts";
import type { BuildResult, ProbeSample, ProbeText, TweenStats } from "./session.ts";
import type { ReelTiming } from "./timing.ts";

export type NotePriority = "P0" | "P1" | "P2";

export interface ReelNote {
  priority: NotePriority;
  /** Seconds. */
  t: number;
  where: string;
  problem: string;
  change: string;
  /** Machine code (`line_unread`, …) or `review`. */
  code: string;
  source: "check" | "review";
}

/** Probe step of the checks (seconds). */
export const PROBE_STEP_SEC = 0.1;

export function probeTimes(durationSec: number, step = PROBE_STEP_SEC): number[] {
  const out: number[] = [];
  const n = Math.floor(durationSec / step);
  for (let i = 0; i <= n; i++) out.push(Math.min(durationSec - 1 / 60, i * step));
  return out;
}

export interface CheckInput {
  timing: ReelTiming;
  build: BuildResult;
  samples: readonly ProbeSample[];
  stats: TweenStats | null;
  /** Frame 0 (JPEG) for the empty-thumbnail check. */
  frame0?: Uint8Array | null;
  report: { blocked: string[]; missing: string[]; errors: string[] };
  transitions: readonly string[];
}

const READABLE = 0.8;

function sceneAt(timing: ReelTiming, t: number): string {
  if (timing.cta && t >= timing.cta.start) return "closing card";
  const s = timing.scenes.find((x) => t >= x.start && t < x.end);
  return s ? `scene ${s.index}` : "film";
}

function quote(text: string): string {
  const t = text.replace(/\s+/g, " ").trim();
  return `"${t.length > 60 ? `${t.slice(0, 57)}…` : t}"`;
}

interface TextTrack {
  first: ProbeText;
  /** Readable sample indices. */
  readable: number[];
  everVisible: boolean;
}

function outsideArea(b: { x: number; y: number; w: number; h: number }): {
  px: number;
  share: number;
} {
  const x0 = Math.max(b.x, SAFE_ZONE.x0);
  const x1 = Math.min(b.x + b.w, SAFE_ZONE.x1);
  const y0 = Math.max(b.y, SAFE_ZONE.y0);
  const y1 = Math.min(b.y + b.h, SAFE_ZONE.y1);
  const inside = Math.max(0, x1 - x0) * Math.max(0, y1 - y0);
  const area = Math.max(1, b.w * b.h);
  const px = Math.max(
    SAFE_ZONE.x0 - b.x,
    b.x + b.w - SAFE_ZONE.x1,
    SAFE_ZONE.y0 - b.y,
    b.y + b.h - SAFE_ZONE.y1,
    0,
  );
  return { px, share: 1 - inside / area };
}

function overlap(
  a: { x: number; y: number; w: number; h: number },
  b: { x: number; y: number; w: number; h: number },
): number {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? (w * h) / Math.max(1, a.w * a.h) : 0;
}

async function frameIsFlat(jpeg: Uint8Array): Promise<boolean> {
  try {
    const stats = await sharp(jpeg).stats();
    const sd = stats.channels.slice(0, 3).reduce((a, c) => a + c.stdev, 0) / 3;
    return sd < 4;
  } catch {
    return false;
  }
}

export async function runAutomatedChecks(input: CheckInput): Promise<ReelNote[]> {
  const notes: ReelNote[] = [];
  const { timing, build, samples } = input;
  const add = (n: Omit<ReelNote, "source">) => notes.push({ ...n, source: "check" });
  const dt = samples.length > 1 ? (samples[1]?.t ?? 0) - (samples[0]?.t ?? 0) : PROBE_STEP_SEC;

  if (!build.ok) {
    add({
      priority: "P0",
      t: 0,
      where: "timeline",
      problem: `the timeline failed: ${build.error ?? "unknown error"}`,
      change: "fix the error; the timeline must run once without throwing",
      code: "timeline_error",
    });
  }
  for (const url of input.report.blocked.slice(0, 3)) {
    add({
      priority: "P0",
      t: 0,
      where: "page",
      problem: `tried to load ${url}, outside the reel's assets`,
      change: "use only the /brand/ and /media/ paths listed in ASSETS",
      code: "network_blocked",
    });
  }
  for (const p of input.report.missing.slice(0, 3)) {
    add({
      priority: "P1",
      t: 0,
      where: "page",
      problem: `asset ${p} does not exist`,
      change: "use a path from ASSETS or remove the element",
      code: "asset_missing",
    });
  }
  for (const e of input.report.errors.slice(0, 2)) {
    add({
      priority: "P1",
      t: 0,
      where: "page",
      problem: `page error: ${e.slice(0, 160)}`,
      change: "fix the code that throws",
      code: "page_error",
    });
  }
  if (build.stray > 0) {
    add({
      priority: "P1",
      t: 0,
      where: "timeline",
      problem: `${build.stray} tween(s) created outside tl never play in the render`,
      change: "build every tween on tl (tl.to / tl.from / tl.fromTo / tl.set)",
      code: "stray_tween",
    });
  }
  for (const w of build.warnings.slice(0, 3)) {
    add({
      priority: "P1",
      t: 0,
      where: "timeline",
      problem: w,
      change: "use R.scene(0…N-1) and R.cta only",
      code: "timeline_warning",
    });
  }
  for (const f of build.fitIssues.slice(0, 3)) {
    add({
      priority: "P1",
      t: 0,
      where: f.bind || quote(f.text),
      problem: `${quote(f.text)} does not fit even at ${f.size}px`,
      change: "give it more width or lines, or a smaller display size; never below 28px",
      code: "fit_failed",
    });
  }
  if (build.timelineSec > timing.duration + 0.1) {
    add({
      priority: "P2",
      t: timing.duration,
      where: "timeline",
      problem: `the timeline runs to ${build.timelineSec.toFixed(2)}s, past the reel's ${timing.duration.toFixed(2)}s (cut)`,
      change: "end every tween by R.duration",
      code: "timeline_too_long",
    });
  }

  // Frame 0 is the thumbnail and the hook.
  const s0 = samples[0];
  const readable0 = s0?.texts.some((x) => x.readFrac >= READABLE) ?? false;
  const images0 = (s0?.images.length ?? 0) > 0;
  const flat = input.frame0 ? await frameIsFlat(input.frame0) : false;
  if (s0 && ((!readable0 && !images0) || flat)) {
    add({
      priority: "P0",
      t: 0,
      where: "frame 0",
      problem: flat
        ? "the first frame is one flat colour (the thumbnail shows nothing)"
        : "nothing readable or pictured on the first frame",
      change:
        "set the hook line's (or the product's) landed state at t=0; move the motion into the world around it",
      code: "first_frame_empty",
    });
  }

  // Per text block: how long it is readable, its size and where it sits.
  const tracks = new Map<number, TextTrack>();
  samples.forEach((s, i) => {
    for (const x of s.texts) {
      let tr = tracks.get(x.id);
      if (!tr) {
        tr = { first: x, readable: [], everVisible: false };
        tracks.set(x.id, tr);
      }
      if (x.op > 0.3) tr.everVisible = true;
      if (x.readFrac >= READABLE) tr.readable.push(i);
    }
  });
  for (const tr of tracks.values()) {
    const x = tr.first;
    if (tr.readable.length === 0) {
      if (x.bind && tr.everVisible) {
        add({
          priority: "P1",
          t: s0 ? (samples.find((s) => s.texts.some((y) => y.id === x.id))?.t ?? 0) : 0,
          where: x.bind,
          problem: `${quote(x.text)} is never fully readable (faded, blurred or off frame)`,
          change: "land it at full opacity, sharp, inside the frame, and hold it",
          code: "line_never_readable",
        });
      }
      continue;
    }
    // Longest run of consecutive readable samples.
    let best: [number, number] = [tr.readable[0] ?? 0, tr.readable[0] ?? 0];
    let runStart = tr.readable[0] ?? 0;
    for (let k = 1; k <= tr.readable.length; k++) {
      const prev = tr.readable[k - 1] ?? 0;
      const cur = tr.readable[k];
      if (cur === prev + 1) continue;
      if (prev - runStart > best[1] - best[0]) best = [runStart, prev];
      if (cur !== undefined) runStart = cur;
    }
    const startT = samples[best[0]]?.t ?? 0;
    const endIdx = best[1];
    const atEnd = endIdx >= samples.length - 2;
    const seconds = (best[1] - best[0] + 1) * dt;
    const need = readingHoldSec(x.words);
    const where = `${sceneAt(timing, startT)} · ${x.bind || quote(x.text)}`;
    if (!atEnd && seconds < need) {
      add({
        priority: seconds < need * 0.7 ? "P0" : "P1",
        t: startT,
        where,
        problem: `${quote(x.text)} (${x.words} words) is readable for ${seconds.toFixed(1)}s; it needs ${need.toFixed(1)}s`,
        change: `land it earlier or exit later so it holds ≥ ${need.toFixed(1)}s (0.5s + 0.3s a word), or cut words`,
        code: "line_unread",
      });
    }
    const mid = samples[Math.round((best[0] + best[1]) / 2)];
    const at = mid?.texts.find((y) => y.id === x.id);
    if (at) {
      if (at.fontPx > 0 && at.fontPx < TEXT_FLOOR_PX) {
        add({
          priority: at.fontPx < 22 ? "P0" : "P1",
          t: mid?.t ?? startT,
          where,
          problem: `${quote(x.text)} is ${Math.round(at.fontPx)}px, under the ${TEXT_FLOOR_PX}px floor`,
          change: `set it at ≥ ${TEXT_FLOOR_PX}px (cut words instead of shrinking)`,
          code: "text_below_floor",
        });
      }
      const out = outsideArea(at);
      if (out.px > 6) {
        add({
          priority: out.share > 0.4 ? "P0" : "P1",
          t: mid?.t ?? startT,
          where,
          problem: `${quote(x.text)} sits ${Math.round(out.px)}px outside the clear area (x ${SAFE_ZONE.x0}–${SAFE_ZONE.x1}, y ${SAFE_ZONE.y0}–${SAFE_ZONE.y1}) where the app's UI covers it`,
          change: "move or re-wrap it inside the clear area",
          code: "outside_safe_zone",
        });
      } else if (at.y + at.h > SAFE_ZONE.railY && at.x + at.w > SAFE_ZONE.railX + 6) {
        add({
          priority: "P2",
          t: mid?.t ?? startT,
          where,
          problem: `${quote(x.text)} reaches x ${Math.round(at.x + at.w)} below y ${SAFE_ZONE.railY} (TikTok's action rail)`,
          change: `keep lines below y ${SAFE_ZONE.railY} left of x ${SAFE_ZONE.railX}`,
          code: "rail_zone",
        });
      }
    }
  }

  // Captions: fit, safe zone, collisions with scene text.
  for (const c of build.captionOverflow.slice(0, 3)) {
    add({
      priority: "P0",
      t: c.start,
      where: `caption ${quote(c.text)}`,
      problem: `does not fit in two lines at ${c.size}px`,
      change: "shorter caption groups (the engine sets them; shorten the narration sentence)",
      code: "caption_overflow",
    });
  }
  const seenCaption = new Set<string>();
  for (const s of samples) {
    for (const c of s.captions) {
      if (seenCaption.has(c.text)) continue;
      const out = outsideArea(c);
      if (out.px > 6) {
        seenCaption.add(c.text);
        add({
          priority: "P0",
          t: s.t,
          where: `caption ${quote(c.text)}`,
          problem: "the caption leaves the clear area",
          change: "shorten the spoken sentence",
          code: "caption_overflow",
        });
        continue;
      }
      const hit = s.texts.find((x) => x.readFrac >= READABLE && overlap(c, x) > 0.15);
      if (hit) {
        seenCaption.add(c.text);
        add({
          priority: "P1",
          t: s.t,
          where: `${sceneAt(timing, s.t)} · ${hit.bind || quote(hit.text)}`,
          problem: `scene text collides with the caption ${quote(c.text)}`,
          change: `keep scene text above y ${CAPTIONS.bottomY - CAPTIONS.bandPx} while captions run`,
          code: "caption_collision",
        });
      }
    }
  }

  // Dead stretches: nothing changes on screen for more than 3 s.
  let runFrom = 0;
  const sigOf = (s: ProbeSample) => `${s.sig}#${s.captions.map((c) => c.text).join("/")}`;
  for (let i = 1; i <= samples.length; i++) {
    const same =
      i < samples.length &&
      sigOf(samples[i] as ProbeSample) === sigOf(samples[i - 1] as ProbeSample);
    if (same) continue;
    const len = (i - runFrom) * dt;
    if (len > PACING.deadStretchSec) {
      const t = samples[runFrom]?.t ?? 0;
      add({
        priority: "P1",
        t,
        where: sceneAt(timing, t),
        problem: `nothing changes on screen for ${len.toFixed(1)}s`,
        change:
          "add the next beat sooner, or keep the camera or the world moving behind the held line",
        code: "dead_stretch",
      });
    }
    runFrom = i;
  }

  // Generated-film tells the tween list shows.
  const st = input.stats;
  if (st && st.entrances >= 4 && st.fadeSlideUp / st.entrances >= 0.6) {
    add({
      priority: "P1",
      t: 0,
      where: "every scene",
      problem: `${st.fadeSlideUp} of ${st.entrances} entrances fade and slide up (a banned default)`,
      change:
        "vary entrances: blur-in per word, mask reveal, grey→ink, per letter, scale spring, slot roll",
      code: "banned_fade_slide_up",
    });
  }
  if (st && st.tweens >= 6) {
    const top = Object.entries(st.eases).sort((a, b) => b[1] - a[1])[0];
    if (top && top[1] / st.tweens >= 0.85) {
      add({
        priority: "P1",
        t: 0,
        where: "timeline",
        problem: `${top[1]} of ${st.tweens} tweens use the same ease (${top[0]})`,
        change: "ease by role: arrivals expo.out/power4.out, moves power2.inOut, exits power3.in",
        code: "flat_eases",
      });
    }
  }
  const seams = Math.max(0, timing.scenes.length - 1 + (timing.cta ? 1 : 0));
  const kinds = new Set(input.transitions.filter(Boolean));
  if (seams >= 3 && kinds.size < TRANSITION_RULES.minKinds) {
    add({
      priority: "P2",
      t: 0,
      where: "seams",
      problem: `only ${kinds.size} kind(s) of transition across ${seams} seams`,
      change: `use ${TRANSITION_RULES.minKinds}–${TRANSITION_RULES.maxKinds} kinds, each caused by something on screen`,
      code: "few_transitions",
    });
  }
  return notes;
}

const ORDER: Record<NotePriority, number> = { P0: 0, P1: 1, P2: 2 };

export function sortNotes(notes: readonly ReelNote[]): ReelNote[] {
  return [...notes].sort((a, b) => ORDER[a.priority] - ORDER[b.priority] || a.t - b.t);
}

export function countByPriority(notes: readonly ReelNote[]): Record<NotePriority, number> {
  const out: Record<NotePriority, number> = { P0: 0, P1: 0, P2: 0 };
  for (const n of notes) out[n.priority]++;
  return out;
}

/** `t=4.2s · where · problem → change` */
export function formatNote(n: ReelNote): string {
  return `${n.priority} t=${n.t.toFixed(1)}s · ${n.where} · ${n.problem} → ${n.change}`;
}
