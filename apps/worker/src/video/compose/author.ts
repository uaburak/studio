/**
 * The composition author (A5): the model writes the reel itself — CSS, markup and a GSAP
 * timeline on a paused, seekable timeline (HyperFrames-style render contract) — from the
 * approved storyboard, the brand tokens and the real timings (voice, beat grid). Fix passes
 * get the previous composition with the ranked notes and change only what the notes need.
 */
import { z } from "zod";
import type { BrandContext } from "../../generate/brand.ts";
import { ARCHETYPES_BLOCK, MOTION_CRAFT_GUIDE } from "../craft/guide.ts";
import { CAPTIONS, REEL_FPS, SAFE_ZONE, TEXT_FLOOR_PX } from "../craft/numbers.ts";
import { formatNote, type ReelNote } from "./checks.ts";
import type { BrandVars } from "./page.ts";
import type { CompositionFinding, ModelComposition } from "./sanitize.ts";
import type { ReelTiming } from "./timing.ts";

export const ModelCompositionSchema = z.object({
  css: z.string().max(60_000),
  markup: z.string().min(1).max(120_000),
  timeline: z.string().min(1).max(60_000),
  notes: z.string().max(2000).default(""),
});

export const COMPOSITION_JSON_SCHEMA = {
  type: "object",
  required: ["css", "markup", "timeline", "notes"],
  properties: {
    css: { type: "string", description: "Stylesheet for the markup (no @import, no animation)." },
    markup: {
      type: "string",
      description:
        'HTML inside #stage: one <section class="scene" data-scene="N"> per scene (+ data-scene="cta").',
    },
    timeline: {
      type: "string",
      description: "Body of function (tl, gsap, R) { … } that builds the paused timeline.",
    },
    notes: { type: "string", description: "One or two lines: the creative calls you made." },
  },
} as const;

export const RENDER_CONTRACT = `# Render contract (the engine renders frame by frame by seeking a paused GSAP timeline)

You write three strings: "css", "markup" and "timeline".

STAGE: 1080×1920 px, ${REEL_FPS} fps. The page already links /brand/brand.css (the brand's colour variables, fonts and type classes) and sets html/body to the brand background.

MARKUP (inside <div id="stage">):
- One <section class="scene" data-scene="0">…</section> per storyboard scene, numbered from 0, plus <section class="scene" data-scene="cta"> for the closing card when there is a cta. Each section is absolutely positioned over the full stage.
- The ENGINE shows each scene only inside its window (from R.scene(i).start − 0.5 s to R.scene(i).end + 0.5 s; override with data-pre / data-post seconds on the section) and stacks later scenes on top. Never tween visibility/display/autoAlpha on a .scene; animate its opacity, transform, clip-path or its children.
- Texts from the reel data carry data-bind and are filled by the engine (the owner edits them later): data-bind="hook" (scene 0's main line), "scene.N.headline", "scene.N.subhead", "scene.N.eyebrow", "cta", "brand.name". Write the same text inside them. Empty values are hidden.
- Text that is pure decoration (giant background letters) carries data-decor.
- Images only from ASSETS (<img src="/brand/…"> or "/media/…"), or inline <svg> shapes. No <script>, <style>, <link>, <video>, <audio>, <iframe>, <canvas>, forms, event handler attributes, external URLs.

CSS:
- Use the brand variables (BRAND below) for every colour and font: var(--color-…), var(--font-…). Explicit px sizes. No @import, no url() except listed asset paths. CSS animations and transitions are disabled by the engine.
- Animate transforms (x, y, scale, rotation), opacity, clip-path, filter and colours — not left/top/width/height (except a deliberate morph).

TIMELINE: the body of \`function (tl, gsap, R) { … }\`, run once after fonts load.
- Add every tween to tl: tl.to / tl.from / tl.fromTo / tl.set, positioned with absolute times from R: R.scene(i).start, .end, .dur (seconds), R.cta (null without a closing card), R.duration. Never hard-code a scene's time: the owner can change scene lengths later.
- Helpers: R.words(sel|el) splits an element's text into word spans (.w, returned as an array); R.chars(sel|el) into letters; R.fit(sel|el, { max, min, maxWidth, maxLines }) sets the largest font-size that fits (min ≥ ${TEXT_FLOOR_PX}); R.spring(damping 0.7–0.85) is an ease function; R.hold(words) is the reading hold in seconds; R.beats (beat times, may be empty), R.beatNear(t); R.$(sel) / R.$$(sel); R.random(seed) a seeded PRNG; R.ease.enter / .move / .exit; R.safe {x0,x1,y0,y1,railY,railX}; R.captions {on, top, bottom} (keep scene text out of that band when on); R.text (hook, cta, scenes[i].headline…); R.brand (name, logo, logoOnDark, colour/font CSS values).
- Call R.words / R.chars / R.fit at the start of the function, before tweening those elements.
- Deterministic: no Date, performance, Math.random, timers, requestAnimationFrame, fetch or any network, storage, workers, eval, callbacks (onComplete, onUpdate, tl.call), repeat: -1 or yoyo loops. Everything visible is a function of timeline time.
- Frame 0 shows the hook already landed: give the hook line its final state at t = 0 (or tl.set it there) and put the opening motion around it.
- Every scene's elements must be settled and readable inside its window; exits finish by the scene's end (+ data-post).

SAFE ZONE: every word inside x ${SAFE_ZONE.x0}–${SAFE_ZONE.x1}, y ${SAFE_ZONE.y0}–${SAFE_ZONE.y1}; below y ${SAFE_ZONE.railY} keep words left of x ${SAFE_ZONE.railX}. Captions (when on) own y ${CAPTIONS.bottomY - CAPTIONS.bandPx}–${CAPTIONS.bottomY}.`;

export function authorSystem(input: { brand: BrandContext; vars: BrandVars }): string {
  const b = input.brand;
  const v = input.vars;
  return `You are a senior motion designer. You write the composition of one vertical social reel as HTML + CSS + a GSAP timeline, following the storyboard you are given, at the craft level of the best hand-made motion films. You never fall back on the generic look.

${RENDER_CONTRACT}

BRAND: ${b.brand.name}
- Colours: background ${v.background}, text ${v.text}, accent ${v.accent}, muted ${v.muted}, surface ${v.surface}. Every brand variable is in brand.css (below).
- Fonts: display ${v.display}, body ${v.body}.
- Logo for light grounds: ${v.logo ?? "none"}; for dark grounds: ${v.logoOnDark ?? "none (a logo on dark needs a light ground behind it)"}.
- brand.css variables: ${b.manifest.variables.slice(0, 80).join(", ")}
- Type classes: ${b.manifest.typeClasses.slice(0, 40).join(", ")}
- Tokens: ${JSON.stringify(b.promptTokens).slice(0, 6000)}
DESIGN RULES: ${b.designRules.slice(0, 5000)}

${MOTION_CRAFT_GUIDE}
${ARCHETYPES_BLOCK}`;
}

function timingBlock(timing: ReelTiming): string {
  return JSON.stringify({
    duration: timing.duration,
    scenes: timing.scenes.map((s) => ({ i: s.index, start: s.start, end: s.end, dur: s.dur })),
    cta: timing.cta,
    bpm: timing.bpm,
    beats: timing.beats.slice(0, 64),
    captions: timing.captions.length
      ? `${timing.captions.length} caption groups between ${timing.captions[0]?.start.toFixed(2)}s and ${timing.captions.at(-1)?.end.toFixed(2)}s (engine-drawn)`
      : "off",
  });
}

export function authorPrompt(input: {
  storyboard: string;
  timing: ReelTiming;
  assets: { path: string; note: string }[];
  recipe: string;
}): string {
  const assets = input.assets.length
    ? input.assets.map((a) => `- ${a.path}${a.note ? ` — ${a.note}` : ""}`).join("\n")
    : "- (none)";
  return [
    `Recipe: ${input.recipe}.`,
    `STORYBOARD (approved; follow its scenes, archetypes, texts, visuals and transitions):\n${input.storyboard}`,
    `TIMING (seconds; read them through R at run time, never copy them as literals):\n${timingBlock(input.timing)}`,
    `ASSETS:\n${assets}`,
    "Write the composition. Return JSON with css, markup, timeline and notes.",
  ].join("\n\n");
}

export function fixPrompt(input: {
  storyboard: string;
  timing: ReelTiming;
  previous: ModelComposition;
  notes: readonly ReelNote[];
  findings: readonly CompositionFinding[];
  pass: number;
}): string {
  const findings = input.findings.filter(
    (f) => f.severity === "error" || f.code !== "markup_removed",
  );
  return [
    `Fix pass ${input.pass}. You wrote the composition below; a reviewer and the engine's measurements found these problems (ranked; P0 breaks the read):`,
    ...input.notes.map((n) => `- ${formatNote(n)}`),
    ...findings.map((f) => `- ${f.severity === "error" ? "P0" : "P1"} · code · ${f.message}`),
    "Fix every P0 and the P1s worth it: text first, then timing, then detail. Change only what the notes need; keep everything that works (the look, the scenes, the bindings). Return the whole composition (css, markup, timeline, notes).",
    `STORYBOARD:\n${input.storyboard}`,
    `TIMING:\n${timingBlock(input.timing)}`,
    `PREVIOUS CSS:\n${input.previous.css}`,
    `PREVIOUS MARKUP:\n${input.previous.markup}`,
    `PREVIOUS TIMELINE:\n${input.previous.timeline}`,
  ].join("\n\n");
}
