/**
 * Planning first (A5): a storyboard — scenes, beats, text, visuals, transitions, duration,
 * sound — written at high effort, checked against the brief and the craft numbers, revised
 * once when it fails, and only then turned into a composition. It maps onto the editable reel
 * data (hook, scenes, cta, narration), so the Reels editors keep working unchanged.
 */
import type { ReelRecipe, ReelScene, ReelSpec } from "@studio/contract";
import { z } from "zod";
import type { BrandContext } from "../../generate/brand.ts";
import { ARCHETYPE_GUIDE, SCENE_ARCHETYPES, TRANSITION_KINDS } from "../craft/archetypes.ts";
import { ARCHETYPES_BLOCK, bannedTellsIn, MOTION_CRAFT_GUIDE } from "../craft/guide.ts";
import { countWords, PACING, readingHoldSec, TRANSITION_RULES } from "../craft/numbers.ts";
import { normalizeSpec } from "../recipes.ts";

export const StoryboardSceneSchema = z.object({
  archetype: z.enum(SCENE_ARCHETYPES),
  durationSec: z.number().min(0.8).max(20),
  eyebrow: z.string().max(80).default(""),
  headline: z.string().min(1).max(160),
  subhead: z.string().max(240).default(""),
  voiceLine: z.string().max(600).default(""),
  visual: z.string().min(1).max(800),
  image: z.string().max(300).nullable().default(null),
  heroMove: z.string().max(400).default(""),
  textEntrance: z.string().max(200).default(""),
  transitionOut: z.enum(TRANSITION_KINDS),
  transitionCause: z.string().max(300).default(""),
});
export type StoryboardScene = z.infer<typeof StoryboardSceneSchema>;

export const StoryboardSchema = z.object({
  idea: z.string().min(1).max(400),
  device: z.string().max(200).default(""),
  look: z.object({
    ground: z.string().max(300).default(""),
    type: z.string().max(300).default(""),
    accent: z.string().max(300).default(""),
    medium: z.string().max(400).default(""),
  }),
  banned: z.array(z.string().max(200)).max(12).default([]),
  hook: z.string().min(1).max(140),
  scenes: z.array(StoryboardSceneSchema).min(1).max(6),
  cta: z.string().max(100).default(""),
  ctaVisual: z.string().max(400).default(""),
  narrationScript: z.string().max(2000).default(""),
  captionStyle: z.enum(["bold", "clean", "box"]).default("bold"),
  music: z
    .object({
      use: z.boolean().default(true),
      mood: z.string().max(200).default(""),
      tempo: z.enum(["slow", "medium", "fast"]).default("medium"),
    })
    .default({ use: true, mood: "", tempo: "medium" }),
  caption: z.string().max(4000).default(""),
  durationSec: z.number().min(3).max(90),
});
export type Storyboard = z.infer<typeof StoryboardSchema>;

const str = (description: string) => ({ type: "string", description });

export const STORYBOARD_JSON_SCHEMA = {
  type: "object",
  required: [
    "idea",
    "device",
    "look",
    "banned",
    "hook",
    "scenes",
    "cta",
    "ctaVisual",
    "narrationScript",
    "captionStyle",
    "music",
    "caption",
    "durationSec",
  ],
  properties: {
    idea: str("The one thing the viewer remembers, in their words (one sentence)."),
    device: str(
      "The story device (a moment in someone's day, the result first, before/after, a number lands…).",
    ),
    look: {
      type: "object",
      required: ["ground", "type", "accent", "medium"],
      properties: {
        ground: str("Grounds per world, as brand colour variables / photos, with numbers."),
        type: str("Display/body roles, sizes in px, weights, tracking."),
        accent: str("Where the accent may appear (one word per shot, the payoff, the end card)."),
        medium: str(
          "The medium the look is made of and how it moves (paper cut, ink printed, photo, product UI…).",
        ),
      },
    },
    banned: {
      type: "array",
      items: { type: "string" },
      description: "Extra defaults this film must not become.",
    },
    hook: str(
      "The hook line on screen at frame 0 (Turkish, ≤ 8 words). Same text as scene 1's headline.",
    ),
    scenes: {
      type: "array",
      minItems: 2,
      maxItems: 6,
      items: {
        type: "object",
        required: [
          "archetype",
          "durationSec",
          "eyebrow",
          "headline",
          "subhead",
          "voiceLine",
          "visual",
          "image",
          "heroMove",
          "textEntrance",
          "transitionOut",
          "transitionCause",
        ],
        properties: {
          archetype: { type: "string", enum: [...SCENE_ARCHETYPES] },
          durationSec: { type: "number", description: "Scene length in seconds (1.2–5)." },
          eyebrow: str("Optional small label (Turkish; usually empty)."),
          headline: str("The scene's main line on screen (Turkish, ≤ 7 words)."),
          subhead: str("Optional second line (Turkish, ≤ 14 words; often empty)."),
          voiceLine: str(
            "Narration: the exact words spoken during this scene (narration reels only, else empty).",
          ),
          visual: str(
            "What is on screen: the world, the objects, the composition, which asset, sizes in px.",
          ),
          image: {
            type: ["string", "null"],
            description: "An image path from ASSETS used in this scene, or null.",
          },
          heroMove: str("The one hero move with its ease and seconds."),
          textEntrance: str("How the headline arrives (vary across scenes)."),
          transitionOut: { type: "string", enum: [...TRANSITION_KINDS] },
          transitionCause: str("What on screen causes the transition into the next scene."),
        },
      },
    },
    cta: str("Closing line / call to action on the end card (Turkish, ≤ 6 words; may be empty)."),
    ctaVisual: str("How the end card is built (the mark carried in, typed or wiped)."),
    narrationScript: str(
      "Narration reels: the whole voice-over = the voiceLines joined (Turkish, ~2.3 words/s). Else empty.",
    ),
    captionStyle: { type: "string", enum: ["bold", "clean", "box"] },
    music: {
      type: "object",
      required: ["use", "mood", "tempo"],
      properties: {
        use: { type: "boolean" },
        mood: str("The bed's feel (not its subject), e.g. 'warm acoustic pulse, hopeful'."),
        tempo: { type: "string", enum: ["slow", "medium", "fast"] },
      },
    },
    caption: str("The post caption (VOICE rules, hashtags at the end)."),
    durationSec: { type: "number", description: "Total seconds including the closing card." },
  },
} as const;

export interface StoryboardContext {
  brand: BrandContext;
  recipe: ReelRecipe;
  targetSec: number;
  /** Image paths the composition may use (`/brand/…`, `/media/…`) with a note each. */
  assets: { path: string; note: string }[];
}

export function storyboardSystem(ctx: StoryboardContext): string {
  const b = ctx.brand;
  const recipeLine =
    ctx.recipe === "narration"
      ? `This is a NARRATED reel: write narrationScript (natural, fluent Turkish, about ${Math.round(ctx.targetSec * 2.3)} words, ~2.3 words a second) and give every scene the voiceLine spoken over it; the voice is the clock and captions are burned in by the engine. On-screen text never repeats the spoken sentence word for word.`
      : `This is a MOTION reel without a voice: large type and the brand's pictures carry the words, over a music bed. narrationScript and voiceLine stay empty. Total about ${ctx.targetSec} s including the 1.8 s closing card.`;
  return `You are the director and Turkish copywriter of Studio, a social media studio. You plan one vertical 1080×1920 reel for the brand below as a storyboard: the film in words, with a number wherever you would write an adjective. You do not write code here.

BRAND: ${b.brand.name} (language ${b.brand.defaultLanguage})
VOICE: ${b.voice.slice(0, 4000)}
DESIGN RULES: ${b.designRules.slice(0, 6000)}
ALLOWED NUMBERS (FACTS.allowedNumbers; use no other number): ${JSON.stringify(b.allowedNumbers)}

${recipeLine}

How to plan:
- Find the one thing to remember and one concrete example that travels from the hook to the payoff. Every claim traces to the brief or the brand facts; invent nothing.
- Scene 1 is the hook (archetype "hook"): its headline is on screen at frame 0. The question or the change lands in the first beat. Then 1–4 more scenes, each a different archetype job, each causing the next.
- Each scene: one hero move, one thing to notice, a different headline entrance from the others, and a transitionOut with a cause on screen. Use ${TRANSITION_RULES.minKinds}–${TRANSITION_RULES.maxKinds} kinds of transition across the film; at most a third hard cuts.
- Scene lengths ${PACING.sceneMinSec}–${PACING.sceneMaxSec} s; a line must be readable for 0.5 s + 0.3 s per word after it lands, so long lines need long scenes — or cut words.
- Text: Turkish, sentence case, plain and specific, no trailing periods on headlines, ≤ 7 words per headline. No "keşfedin", "devrim", "sınırları zorla" clichés.
- The end card (cta) is separate from the scenes: the mark lands once with weight and the call to action holds.
- Pictures: use only the ASSETS listed (product and brand photos) — never invent a picture.
- Look: a medium with numbers, taken from the brand (its colours and type) and the subject; never the banned defaults.

${MOTION_CRAFT_GUIDE}
${ARCHETYPES_BLOCK}`;
}

export function storyboardPrompt(input: {
  ctx: StoryboardContext;
  title: string;
  brief: string;
  instruction?: string;
}): string {
  const assets = input.ctx.assets.length
    ? input.ctx.assets.map((a) => `- ${a.path}${a.note ? ` — ${a.note}` : ""}`).join("\n")
    : "- (none: a typographic film in the brand's colours)";
  return [
    `Title: ${input.title}`,
    `Brief: ${input.brief || input.title}`,
    input.instruction ? `Extra direction: ${input.instruction}` : "",
    `Target length: about ${input.ctx.targetSec} s.`,
    `ASSETS:\n${assets}`,
    "Return the storyboard as JSON matching the schema exactly.",
  ]
    .filter(Boolean)
    .join("\n");
}

export interface StoryboardIssue {
  scene: number | null;
  message: string;
}

const NUMBER = /\d+(?:[.,]\d+)?/g;

/** Deterministic checks of a storyboard against the brief's constraints and the craft numbers. */
export function checkStoryboard(
  sb: Storyboard,
  input: {
    recipe: ReelRecipe;
    targetSec: number;
    allowedNumbers: readonly string[];
    assets: readonly string[];
  },
): StoryboardIssue[] {
  const issues: StoryboardIssue[] = [];
  const scenes = sb.scenes;
  if (scenes.length < 2)
    issues.push({ scene: null, message: "Plan at least 2 scenes before the end card." });
  if (scenes[0] && scenes[0].archetype !== "hook") {
    issues.push({
      scene: 0,
      message: 'Scene 1 must be the "hook" archetype (frame 0 is the thumbnail).',
    });
  }
  if (countWords(sb.hook) > 8)
    issues.push({ scene: 0, message: "The hook has more than 8 words: cut words." });
  scenes.forEach((s, i) => {
    const g = ARCHETYPE_GUIDE[s.archetype];
    const words = countWords(s.headline);
    if (words > Math.max(7, g.maxWords)) {
      issues.push({
        scene: i,
        message: `Scene ${i + 1}: the headline has ${words} words (≤ ${Math.max(7, g.maxWords)}); cut words, never shrink type.`,
      });
    }
    if (countWords(s.subhead) > 14)
      issues.push({ scene: i, message: `Scene ${i + 1}: the subhead has more than 14 words.` });
    if (input.recipe === "motion_graphics") {
      const need = readingHoldSec(words) + readingHoldSec(countWords(s.subhead)) * 0.6 + 0.45;
      if (s.durationSec + 1e-6 < need) {
        issues.push({
          scene: i,
          message: `Scene ${i + 1}: ${s.durationSec}s is too short to read its words (needs ~${need.toFixed(1)}s: 0.5s + 0.3s a word plus the entrance). Lengthen it or cut words.`,
        });
      }
      if (s.durationSec > PACING.sceneMaxSec + 0.01) {
        issues.push({
          scene: i,
          message: `Scene ${i + 1}: ${s.durationSec}s is long for vertical pacing (≤ ${PACING.sceneMaxSec}s; something new every 2–4s).`,
        });
      }
    }
    if (input.recipe === "narration" && !s.voiceLine.trim()) {
      issues.push({ scene: i, message: `Scene ${i + 1}: voiceLine is empty in a narrated reel.` });
    }
    if (s.image && !input.assets.includes(s.image)) {
      issues.push({
        scene: i,
        message: `Scene ${i + 1}: image "${s.image}" is not in ASSETS (use a listed path or null).`,
      });
    }
    if (s.transitionOut !== "hard_cut" && !s.transitionCause.trim()) {
      issues.push({
        scene: i,
        message: `Scene ${i + 1}: the ${s.transitionOut} transition has no cause on screen.`,
      });
    }
  });
  const seams = scenes.map((s) => s.transitionOut);
  const kinds = new Set(seams);
  if (seams.length >= 3 && kinds.size < Math.min(TRANSITION_RULES.minKinds, seams.length)) {
    issues.push({
      scene: null,
      message: `Only ${kinds.size} kind(s) of transition across ${seams.length} seams: use ${TRANSITION_RULES.minKinds}–${TRANSITION_RULES.maxKinds} kinds.`,
    });
  }
  const hard = seams.filter((k) => k === "hard_cut").length;
  if (seams.length >= 3 && hard / seams.length > TRANSITION_RULES.maxHardCutShare + 1e-6) {
    issues.push({
      scene: null,
      message: `${hard} of ${seams.length} seams are hard cuts (at most a third).`,
    });
  }
  const archetypes = scenes.map((s) => s.archetype);
  if (new Set(archetypes).size < Math.min(archetypes.length, 3) && archetypes.length >= 3) {
    issues.push({
      scene: null,
      message: "Scenes repeat the same archetype: give each scene its own job.",
    });
  }
  if (input.recipe === "motion_graphics") {
    const total = scenes.reduce((a, s) => a + s.durationSec, 0) + (sb.cta.trim() ? 1.8 : 0);
    if (total < input.targetSec * 0.6 || total > input.targetSec * 1.5) {
      issues.push({
        scene: null,
        message: `The scenes add up to ${total.toFixed(1)}s; the target is about ${input.targetSec}s.`,
      });
    }
  }
  if (input.recipe === "narration") {
    const words = countWords(sb.narrationScript);
    if (words < 6) issues.push({ scene: null, message: "narrationScript is empty or too short." });
    const target = input.targetSec * 2.3;
    if (words > target * 1.6)
      issues.push({
        scene: null,
        message: `narrationScript has ${words} words; about ${Math.round(target)} fit the target length.`,
      });
  }
  const allowed = new Set(input.allowedNumbers.map((n) => n.replace(",", ".")));
  const texts = [
    sb.hook,
    sb.cta,
    ...scenes.flatMap((s) => [s.headline, s.subhead, s.eyebrow, s.voiceLine]),
    sb.narrationScript,
  ];
  const bad = new Set<string>();
  for (const t of texts)
    for (const m of t.match(NUMBER) ?? []) if (!allowed.has(m.replace(",", "."))) bad.add(m);
  if (bad.size) {
    issues.push({
      scene: null,
      message: `Numbers not in FACTS.allowedNumbers: ${[...bad].join(", ")} — remove them or rephrase.`,
    });
  }
  const tells = bannedTellsIn(
    [
      sb.look.ground,
      sb.look.medium,
      sb.look.type,
      ...scenes.map((s) => `${s.visual} ${s.heroMove}`),
    ].join("\n"),
  );
  if (tells.length) {
    issues.push({
      scene: null,
      message: `The plan names banned defaults (${tells.join(", ")}): replace them with something from the brand or the subject.`,
    });
  }
  return issues;
}

export function storyboardRevisePrompt(sb: Storyboard, issues: readonly StoryboardIssue[]): string {
  return [
    "Your storyboard (JSON):",
    JSON.stringify(sb),
    "It fails these checks:",
    ...issues.map((i) => `- ${i.message}`),
    "Fix every issue; keep what works. Return the whole storyboard in the same schema.",
  ].join("\n");
}

/** Storyboard → the editable reel data (hook, scenes, cta, narration). */
export function storyboardToSpec(
  sb: Storyboard,
  recipe: ReelRecipe,
  base: Partial<ReelSpec> = {},
  maxMs = 90_000,
): ReelSpec {
  const scenes: ReelScene[] = sb.scenes.slice(0, 6).map((s, i) => ({
    eyebrow: s.eyebrow.slice(0, 80),
    headline: (i === 0 && sb.hook.trim() ? sb.hook : s.headline).slice(0, 160),
    subhead: s.subhead.slice(0, 240),
    durationMs: Math.min(20_000, Math.max(800, Math.round(s.durationSec * 1000))),
  }));
  const narration =
    recipe === "narration"
      ? (sb.narrationScript.trim() || sb.scenes.map((s) => s.voiceLine.trim()).join(" ")).slice(
          0,
          2000,
        )
      : "";
  return normalizeSpec(
    {
      v: 1,
      recipe,
      hook: sb.hook.slice(0, 140),
      cta: sb.cta.slice(0, 100),
      scenes,
      overlays: [],
      narrationScript: narration,
      words: [],
      captions: true,
      durationMs: Math.max(3000, Math.round(sb.durationSec * 1000)),
      clipAssetId: null,
      clipStartMs: 0,
      audioAssetId: null,
      heroAssetId: null,
      voice: null,
      voiceAssetId: null,
      coverAtMs: null,
      ...base,
    },
    maxMs,
  );
}

/** A compact storyboard for the author and the reviewer (no caption, no music). */
export function storyboardBrief(sb: Storyboard): string {
  return JSON.stringify({
    idea: sb.idea,
    device: sb.device,
    look: sb.look,
    banned: sb.banned,
    hook: sb.hook,
    scenes: sb.scenes.map((s, i) => ({
      scene: i,
      archetype: s.archetype,
      headline: i === 0 ? sb.hook : s.headline,
      subhead: s.subhead,
      eyebrow: s.eyebrow,
      voiceLine: s.voiceLine,
      visual: s.visual,
      image: s.image,
      heroMove: s.heroMove,
      textEntrance: s.textEntrance,
      transitionOut: s.transitionOut,
      transitionCause: s.transitionCause,
    })),
    cta: sb.cta,
    ctaVisual: sb.ctaVisual,
    captionStyle: sb.captionStyle,
  });
}
