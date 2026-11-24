/**
 * The look pass of a composed reel (A5): contact sheets from the seeked page, judged by a
 * fresh-context vision call that never saw the author's reasoning — only the storyboard, the
 * measured findings and the sheets. It answers with ranked notes `t · where · problem →
 * change` (P0/P1/P2), never a score.
 *
 * Sheets (HyperFrames review): each scene just after it starts and at its middle; a strip across
 * every cut (−0.2 s, 0, +0.2 s); the scene middles at phone width (360 px).
 */
import sharp from "sharp";
import { z } from "zod";
import { BANNED_DEFAULTS, MOTION_CRAFT_GUIDE } from "../craft/guide.ts";
import { REEL_H, REEL_W } from "../craft/numbers.ts";
import { formatNote, type ReelNote } from "./checks.ts";
import type { ReelTiming } from "./timing.ts";

export interface SheetFrame {
  t: number;
  label: string;
}

export interface SheetPlan {
  name: "beats" | "cuts" | "phone";
  title: string;
  frames: SheetFrame[];
  columns: number;
  tileWidth: number;
}

const clampT = (t: number, d: number) => Math.min(Math.max(0, t), Math.max(0, d - 1 / 30));

export function reviewSheetPlans(timing: ReelTiming): SheetPlan[] {
  const d = timing.duration;
  const windows = [
    ...timing.scenes.map((s) => ({ ...s, name: `s${s.index + 1}` })),
    ...(timing.cta ? [{ ...timing.cta, index: timing.scenes.length, name: "cta" }] : []),
  ];
  const beats: SheetFrame[] = [];
  const phone: SheetFrame[] = [];
  for (const w of windows) {
    const early = w.index === 0 ? 0 : clampT(w.start + Math.min(0.6, w.dur * 0.35), d);
    const mid = clampT(w.start + w.dur / 2, d);
    beats.push({ t: early, label: `${w.name} t=${early.toFixed(2)}s` });
    beats.push({ t: mid, label: `${w.name} mid t=${mid.toFixed(2)}s` });
    phone.push({ t: mid, label: `${w.name} 360px` });
  }
  const plans: SheetPlan[] = [
    {
      name: "beats",
      title: "Scene starts and middles",
      frames: beats.slice(0, 16),
      columns: 4,
      tileWidth: 270,
    },
  ];
  const cuts = windows.slice(1).map((w) => w.start);
  for (let i = 0; i < cuts.length; i += 4) {
    const frames: SheetFrame[] = [];
    for (const c of cuts.slice(i, i + 4)) {
      for (const off of [-0.2, 0, 0.2]) {
        const t = clampT(c + off, d);
        frames.push({ t, label: `cut ${c.toFixed(2)}s ${off >= 0 ? "+" : ""}${off.toFixed(1)}` });
      }
    }
    plans.push({
      name: "cuts",
      title: `Cuts ${i + 1}–${Math.min(cuts.length, i + 4)} (−0.2 s, 0, +0.2 s)`,
      frames,
      columns: 3,
      tileWidth: 300,
    });
  }
  plans.push({
    name: "phone",
    title: "Phone width (360 px)",
    frames: phone.slice(0, 8),
    columns: 4,
    tileWidth: 360,
  });
  return plans;
}

function labelSvg(text: string, width: number): Buffer {
  const safe = text.replace(/[^\x20-\x7e]/g, "?").replace(/[<>&"]/g, "");
  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="24"><rect width="${width}" height="24" fill="#000" fill-opacity="0.72"/><text x="6" y="17" font-family="Helvetica, Arial, sans-serif" font-size="14" fill="#fff">${safe}</text></svg>`,
  );
}

/** One contact sheet (JPEG). `shot(t)` returns a full-size 1080×1920 JPEG. */
export async function renderSheet(
  plan: SheetPlan,
  shot: (t: number) => Promise<Uint8Array>,
): Promise<Uint8Array> {
  const tw = plan.tileWidth;
  const th = Math.round((tw * REEL_H) / REEL_W);
  const gap = 8;
  const cols = Math.min(plan.columns, Math.max(1, plan.frames.length));
  const rows = Math.max(1, Math.ceil(plan.frames.length / cols));
  const width = cols * tw + (cols + 1) * gap;
  const height = rows * th + (rows + 1) * gap;
  const layers: { input: Buffer; left: number; top: number }[] = [];
  for (const [i, f] of plan.frames.entries()) {
    const col = i % cols;
    const row = Math.floor(i / cols);
    const left = gap + col * (tw + gap);
    const top = gap + row * (th + gap);
    const tile = await sharp(await shot(f.t))
      .resize(tw, th, { fit: "fill", kernel: plan.name === "phone" ? "lanczos3" : "lanczos2" })
      .toBuffer();
    layers.push({ input: tile, left, top });
    layers.push({ input: labelSvg(f.label, tw), left, top });
  }
  const buf = await sharp({ create: { width, height, channels: 3, background: "#6b6b6b" } })
    .composite(layers)
    .jpeg({ quality: 82, mozjpeg: true })
    .toBuffer();
  return new Uint8Array(buf);
}

export const ReviewSchema = z.object({
  notes: z
    .array(
      z.object({
        priority: z.enum(["P0", "P1", "P2"]),
        t: z.number().min(0).max(1000).default(0),
        where: z.string().max(200).default(""),
        problem: z.string().min(1).max(500),
        change: z.string().max(500).default(""),
      }),
    )
    .max(20)
    .default([]),
  bannedSeen: z.array(z.string().max(120)).max(12).default([]),
});
export type ReviewOutput = z.infer<typeof ReviewSchema>;

export const REVIEW_JSON_SCHEMA = {
  type: "object",
  required: ["notes", "bannedSeen"],
  properties: {
    notes: {
      type: "array",
      maxItems: 14,
      items: {
        type: "object",
        required: ["priority", "t", "where", "problem", "change"],
        properties: {
          priority: { type: "string", enum: ["P0", "P1", "P2"] },
          t: { type: "number", description: "Seconds into the reel." },
          where: { type: "string", description: "Scene and element, e.g. 'scene 2 · headline'." },
          problem: { type: "string" },
          change: { type: "string", description: "The exact change, and what stays." },
        },
      },
    },
    bannedSeen: {
      type: "array",
      items: { type: "string" },
      description: "Generated-film defaults visible in the frames (ids or short names).",
    },
  },
} as const;

export const REVIEW_SYSTEM = `You are a harsh motion director reviewing a vertical 9:16 social reel that someone else made. The viewer sees it once, at full speed, on a phone, often muted. You see contact sheets of seeked frames; you never saw the author's reasoning.

Method:
1. Describe each scene frame to yourself in one sentence as a stranger would, naming every object. An object you would have to explain is a P0.
2. Read the frames in order: does the story read with the words covered? Does each beat cause the next? Compare with the storyboard; what does not match is a note.
3. Name every generated-film default you see (banned list below). A banned default in the hook or the hero shot is a P0; elsewhere a P1.
4. Then go through the sheets once per question: does the subject separate from the ground; framing and contact (crops, text at the edge or under the platform UI, collisions at seams, things floating); timing as a first-time viewer (a read shorter than its words, a pop with no move, a jump at a cut); can every line be read on the 360 px phone sheet.
5. Frame 0 (scene 1's first tile) is the thumbnail: it must show the hook line, the result or the product — never empty, black or a lone logo (P0).

Write each problem as one note: t (seconds), where, problem, the exact change (and what stays). Rank:
- P0 breaks the read or the contract: unreadable, wrong, broken, empty first frame, words outside the clear area, a banned default in the hero shot.
- P1 weakens the film: a dead stretch, a soft payoff, a seam that jumps, every scene entering the same way.
- P2 polish.
Never score the film. At most 12 notes, the most important first. Measured findings are given: confirm or dismiss them by what you see, do not repeat them blindly. If the film is good, say so with few or no notes.

${MOTION_CRAFT_GUIDE}`;

export function reviewIntro(input: {
  storyboard: string;
  timing: ReelTiming;
  checks: readonly ReelNote[];
}): string {
  return [
    `STORYBOARD:\n${input.storyboard}`,
    `LENGTH: ${input.timing.duration.toFixed(2)} s; scenes ${input.timing.scenes.map((s) => `${s.index + 1}: ${s.start.toFixed(2)}–${s.end.toFixed(2)}s`).join(", ")}${input.timing.cta ? `; closing card ${input.timing.cta.start.toFixed(2)}–${input.timing.cta.end.toFixed(2)}s` : ""}; captions ${input.timing.captions.length ? "on (engine-drawn, bottom band)" : "off"}.`,
    input.checks.length
      ? `MEASURED FINDINGS:\n${input.checks.map((n) => `- ${formatNote(n)}`).join("\n")}`
      : "MEASURED FINDINGS: none.",
    `BANNED DEFAULTS: ${BANNED_DEFAULTS.map((b) => b.id).join(", ")}.`,
    "The sheets follow, each after its title.",
  ].join("\n\n");
}

/** Review output → notes. */
export function reviewNotes(out: ReviewOutput): ReelNote[] {
  const notes: ReelNote[] = out.notes.map((n) => ({
    priority: n.priority,
    t: n.t,
    where: n.where || "film",
    problem: n.problem,
    change: n.change,
    code: "review",
    source: "review",
  }));
  return notes;
}
