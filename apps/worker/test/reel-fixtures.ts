// Shared pieces of the Reels composition engine tests (A5): a scripted model behind the Claude
// gate (storyboard → composition → review, answered by label), a valid storyboard and
// composition, and a fake locked page for runs without Chromium.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Content } from "@studio/contract";
import sharp from "sharp";
import { type AgentDeps, loadAgentSettings } from "../src/agent.ts";
import { ClaudeGate } from "../src/claude/gate.ts";
import type { ClaudeCallOptions } from "../src/claude/runner.ts";
import { silentLogger } from "../src/log.ts";
import type {
  BuildResult,
  CompositionSession,
  CompositionSessionFactory,
  ProbeSample,
} from "../src/video/compose/session.ts";
import type { Storyboard } from "../src/video/compose/storyboard.ts";
import { NOW } from "./fake-api.ts";

export function reelContent(id = "cnt_compose"): Content {
  return {
    id,
    brandId: "brand_1",
    type: "reel",
    title: "Bor ve çinko dengesi",
    brief: "Tarlada doğru besleme anlatımı.",
    status: "draft",
    targetPlatforms: ["instagram"],
    caption: "",
    currentVersion: null,
    approval: null,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

/** A storyboard that passes `checkStoryboard` for a ~12 s motion reel (no revise round). */
export function motionStoryboard(): Storyboard {
  return {
    idea: "Bor, çiçeklenmede meyve tutumunu belirler",
    device: "sonuç önce",
    look: {
      ground: "koyu yeşil zemin, krem metin",
      type: "başlıklar 96 px, kalın",
      accent: "vurgu yalnızca son kartta",
      medium: "düz renk alanlar ve ürün fotoğrafı",
    },
    banned: [],
    hook: "Toprağın dili bor",
    scenes: [
      {
        archetype: "hook",
        durationSec: 3.4,
        eyebrow: "",
        headline: "Toprağın dili bor",
        subhead: "",
        voiceLine: "",
        visual: "krem başlık koyu yeşil zeminde, 96 px",
        image: null,
        heroMove: "başlık 0.6 sn'de yerine oturur",
        textEntrance: "kelime kelime",
        transitionOut: "whip",
        transitionCause: "başlık sola savrulur",
      },
      {
        archetype: "problem",
        durationSec: 3.4,
        eyebrow: "",
        headline: "Çiçek dökülürse verim düşer",
        subhead: "",
        voiceLine: "",
        visual: "dökülen çiçek çizimi, 600 px",
        image: null,
        heroMove: "çiçek aşağı düşer",
        textEntrance: "maske açılır",
        transitionOut: "colour_flood",
        transitionCause: "yeşil renk ekranı doldurur",
      },
      {
        archetype: "reveal",
        durationSec: 3.4,
        eyebrow: "",
        headline: "Doğru zamanda bor verin",
        subhead: "",
        voiceLine: "",
        visual: "dolu başak, 700 px",
        image: null,
        heroMove: "başak büyür",
        textEntrance: "aşağıdan gelir",
        transitionOut: "iris",
        transitionCause: "daire kapanır",
      },
    ],
    cta: "Bayinize sorun",
    ctaVisual: "logo ortada",
    narrationScript: "",
    captionStyle: "bold",
    music: { use: false, mood: "", tempo: "medium" },
    caption: "Bor neden önemli?",
    durationSec: 12,
  };
}

/** A narrated version of the storyboard (voice lines, a script, a music bed). */
export function narrationStoryboard(): Storyboard {
  const sb = motionStoryboard();
  const lines = [
    "Toprağın dili bordur.",
    "Çiçek dökülürse verim düşer.",
    "Doğru zamanda bor verin.",
  ];
  return {
    ...sb,
    scenes: sb.scenes.map((s, i) => ({ ...s, durationSec: 1.8, voiceLine: lines[i] ?? "" })),
    narrationScript: lines.join(" "),
    music: { use: true, mood: "sıcak umutlu", tempo: "medium" },
    durationSec: 7,
  };
}

/** A composition that builds on the locked page: one section per scene and the closing card. */
export function composition(variant = 0): {
  css: string;
  markup: string;
  timeline: string;
  notes: string;
} {
  const scene = (i: number, bind: string) =>
    `<section class="scene" data-scene="${i}"><div class="band"></div><h1 class="hl" data-bind="${bind}">.</h1></section>`;
  return {
    css: [
      `.scene { background: #1F3D2B; }`,
      `.band { position: absolute; left: 0; top: 1180px; width: 1080px; height: 240px; background: #D9C27A; transform-origin: 0 50%; }`,
      `.hl { position: absolute; left: 120px; top: ${variant ? 620 : 600}px; width: 840px; margin: 0; font-size: 96px; line-height: 1.1; font-weight: 800; color: #F4EEDC; }`,
    ].join("\n"),
    markup: [
      scene(0, "hook"),
      scene(1, "scene.1.headline"),
      scene(2, "scene.2.headline"),
      `<section class="scene" data-scene="cta"><h1 class="hl" data-bind="cta">.</h1></section>`,
    ].join(""),
    timeline: [
      `tl.set(".hl", { opacity: 1 }, 0);`,
      `tl.fromTo('[data-scene="0"] .band', { scaleX: 0.4 }, { scaleX: 1, duration: 0.8, ease: "power3.out" }, 0);`,
      `tl.fromTo('[data-scene="1"] .hl', { x: -120 }, { x: 0, duration: 0.5, ease: "expo.out" }, R.scene(1).start);`,
      `tl.fromTo('[data-scene="2"] .band', { scaleX: 0 }, { scaleX: 1, duration: 0.6, ease: "power2.inOut" }, R.scene(2).start);`,
      `if (R.cta !== null) tl.fromTo('[data-scene="cta"] .hl', { scale: 0.92 }, { scale: 1, duration: 0.5, ease: "back.out(1.4)" }, R.cta.start);`,
    ].join("\n"),
    notes: variant ? "Moved the headlines down after the review." : "First pass.",
  };
}

export interface ModelCall {
  label: string;
  role: "storyboard" | "storyboard-fix" | "author" | "review" | "other";
  pass: number;
  text: string;
  images: number;
}

export interface ScriptedModel {
  calls: ModelCall[];
  runner: (req: ClaudeCallOptions) => Promise<unknown>;
}

/**
 * Answers each call by its label: `…-storyboard`, `…-storyboard-fix`, `…-compose-N`,
 * `…-review-N`. `review(n)` is the review of evaluation n; throwing makes the call fail.
 */
export function scriptedModel(script: {
  storyboard: () => unknown;
  composition?: (pass: number) => unknown;
  review: (n: number) => unknown;
}): ScriptedModel {
  const calls: ModelCall[] = [];
  return {
    calls,
    runner: async (req) => {
      const text = req.content
        .map((b) => (b.type === "text" ? b.text : ""))
        .filter(Boolean)
        .join("\n");
      const images = req.content.filter((b) => b.type === "image").length;
      const compose = /-compose-(\d+)$/.exec(req.label);
      const review = /-review-(\d+)$/.exec(req.label);
      const role: ModelCall["role"] = req.label.endsWith("-storyboard")
        ? "storyboard"
        : req.label.endsWith("-storyboard-fix")
          ? "storyboard-fix"
          : compose
            ? "author"
            : review
              ? "review"
              : "other";
      const pass = Number(compose?.[1] ?? review?.[1] ?? 0);
      calls.push({ label: req.label, role, pass, text, images });
      if (role === "storyboard" || role === "storyboard-fix") return script.storyboard();
      if (role === "author") return (script.composition ?? composition)(pass);
      if (role === "review") return script.review(pass);
      throw new Error(`unexpected model call ${req.label}`);
    },
  };
}

export function scriptedDeps(api: AgentDeps["api"], model: ScriptedModel): AgentDeps {
  return {
    api,
    gate: new ClaudeGate({
      runner: async (req) => ({
        output: await model.runner(req),
        text: "",
        model: "claude-opus",
        cliVersion: "2.1.292",
        usage: {
          inputTokens: 1,
          outputTokens: 1,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          costUsd: 0,
          durationMs: 1,
          durationApiMs: 1,
          wallMs: 1,
        },
        rateLimit: undefined,
      }),
    }),
    settings: loadAgentSettings({}),
    logger: silentLogger,
    health: () => ({ state: "ok", message: "ok", checkedAt: NOW }),
    stateDir: mkdtempSync(path.join(tmpdir(), "reel-compose-")),
  };
}

/** A reviewer note in the schema the reviewer answers with. */
export const P0_NOTE = {
  priority: "P0",
  t: 0.4,
  where: "scene 1 · headline",
  problem: "the headline sits on the band and cannot be read",
  change: "move the headline up 120 px; keep the band",
};

/** 108×192 JPEG with two tones (not a flat first frame). */
export async function twoToneJpeg(): Promise<Uint8Array> {
  const half = await sharp({
    create: { width: 108, height: 96, channels: 3, background: { r: 240, g: 230, b: 200 } },
  })
    .png()
    .toBuffer();
  return new Uint8Array(
    await sharp({
      create: { width: 108, height: 192, channels: 3, background: { r: 30, g: 60, b: 40 } },
    })
      .composite([{ input: half, left: 0, top: 0 }])
      .jpeg({ quality: 80 })
      .toBuffer(),
  );
}

export interface FakeSessionLog {
  opened: number;
  closed: number;
  html: string[];
  framesStreamed: number;
}

/**
 * A locked page stand-in: builds, measures one in-frame picture at every probe time (no text,
 * so the measured checks raise no P0) and returns the same two-tone frame for every shot.
 */
export function fakeCompositionSessions(
  log: FakeSessionLog,
  frame: Uint8Array,
  build: Partial<BuildResult> = {},
): CompositionSessionFactory {
  return async (req) => {
    log.opened++;
    log.html.push(req.html);
    const session: CompositionSession = {
      build: async () => ({
        ok: true,
        error: null,
        timelineSec: 0,
        elements: 12,
        stray: 0,
        warnings: [],
        fitIssues: [],
        captionOverflow: [],
        captionSizes: [],
        ...build,
      }),
      probe: async (times): Promise<ProbeSample[]> =>
        times.map((t, i) => ({
          t,
          texts: [],
          captions: [],
          images: [{ x: 200, y: 500, w: 680, h: 680, op: 1 }],
          sig: `s${i}`,
        })),
      stats: async () => ({
        tweens: 8,
        eases: { "power3.out": 3, "expo.out": 3, "power2.inOut": 2 },
        fadeSlideUp: 0,
        entrances: 4,
        maxDur: 0.8,
      }),
      shot: async () => frame,
      frames: async function* ({ durationSec }) {
        const n = Math.max(1, Math.round(durationSec));
        for (let i = 0; i < n; i++) {
          log.framesStreamed++;
          yield frame;
        }
      },
      report: () => ({ blocked: [], missing: [], errors: [] }),
      close: async () => {
        log.closed++;
      },
    };
    return session;
  };
}
