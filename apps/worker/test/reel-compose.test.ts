import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ReelSpec, type ReelSpecInput, readReelVersionInfo } from "@studio/contract";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { loadAgentSettings } from "../src/agent.ts";
import {
  buildMixArgs,
  LOUDNESS_TARGET,
  mixReelAudio,
  parseLoudnormJson,
  readingFrom,
} from "../src/video/audio-mix.ts";
import { countByPriority, runAutomatedChecks } from "../src/video/compose/checks.ts";
import { MAX_FIX_PASSES } from "../src/video/compose/engine.ts";
import { reviewNotes, reviewSheetPlans } from "../src/video/compose/review.ts";
import { sanitizeComposition } from "../src/video/compose/sanitize.ts";
import { reelTiming, snapDurationsToBeats } from "../src/video/compose/timing.ts";
import type { FfmpegRunner } from "../src/video/ffmpeg.ts";
import { generateAndRenderReel, type ReelEngineTestSeams } from "../src/video/render-reel.ts";
import {
  clearElevenLabsVoiceCache,
  ELEVENLABS_NO_TURKISH_VOICE,
  MAC_TURKISH_VOICE_MISSING,
  MacSayTtsProvider,
} from "../src/video/tts.ts";
import { createFakeApi, fakeBrand } from "./fake-api.ts";
import {
  composition,
  type FakeSessionLog,
  fakeCompositionSessions,
  motionStoryboard,
  P0_NOTE,
  reelContent,
  scriptedDeps,
  scriptedModel,
  twoToneJpeg,
} from "./reel-fixtures.ts";

const motionSpec = (scenes: { headline: string; durationMs: number }[], cta = "İncele") =>
  ReelSpec.parse({
    recipe: "motion_graphics",
    hook: scenes[0]?.headline ?? "",
    cta,
    scenes,
    durationMs: scenes.reduce((a, s) => a + s.durationMs, 0),
  });

/** The stderr tail `loudnorm=print_format=json` prints. */
function loudnormStderr(values: Record<string, string>): string {
  return `[Parsed_loudnorm_0 @ 0x1]\n${JSON.stringify(values, null, 2)}\n`;
}

const MEASURED = {
  input_i: "-18.40",
  input_tp: "-2.10",
  input_lra: "6.20",
  input_thresh: "-28.90",
  output_i: "-14.02",
  output_tp: "-1.50",
  output_lra: "5.80",
  output_thresh: "-24.50",
  normalization_type: "linear",
  target_offset: "0.12",
};

/** Fake ffmpeg for the mix: answers measuring passes with `measure`, records every call. */
function mixFfmpeg(calls: string[][], measure: Record<string, string>): FfmpegRunner {
  return async (args) => {
    calls.push([...args]);
    const af = args[args.indexOf("-af") + 1] ?? "";
    return {
      stdout: new Uint8Array(),
      stderr: af.includes("loudnorm") ? loudnormStderr(measure) : "",
    };
  };
}

/** Fake ffmpeg for whole reels: probes answer, piped frames are read, audio outputs are stubs. */
function reelFfmpeg(calls: string[][]): FfmpegRunner {
  return async (args, opts) => {
    calls.push([...args]);
    const out = args.at(-1) ?? "";
    if (/\.(m4a|wav)$/.test(out) && args.includes("-i")) writeFileSync(out, "AUDIO");
    if (args.length === 3 && args[1] === "-i") {
      return {
        stdout: new Uint8Array(),
        stderr: "Duration: 00:00:04.00, start: 0\n  Stream #0:0: Audio: aac, 48000 Hz",
      };
    }
    if (opts?.stdin && typeof opts.stdin === "object" && Symbol.asyncIterator in opts.stdin) {
      for await (const _frame of opts.stdin as AsyncIterable<Uint8Array>) {
        // read like ffmpeg reading the pipe
      }
    }
    return { stdout: new Uint8Array(), stderr: "" };
  };
}

describe("A5 Reels composition engine", () => {
  it("sanitizeComposition accepts clean GSAP composition and blocks forbidden constructs", () => {
    const clean = sanitizeComposition({
      css: ".hero { color: var(--brand-ink); font-size: 96px; }",
      markup: '<div class="scene" data-scene="0"><h1 class="hero">Hasat zamanı</h1></div>',
      timeline:
        'tl.fromTo(".hero", { opacity: 0, y: 24 }, { opacity: 1, y: 0, duration: 0.6 }, 0);',
    });
    expect(clean.ok).toBe(true);

    const badJs = sanitizeComposition({
      css: ".hero { color: #fff; }",
      markup: '<div class="hero">Test</div>',
      timeline: 'fetch("https://evil.example/x");',
    });
    expect(badJs.ok).toBe(false);
    expect(badJs.findings.some((f) => f.severity === "error")).toBe(true);

    const badHtml = sanitizeComposition({
      css: "",
      markup: '<script>alert(1)</script><div class="hero">Test</div>',
      timeline: 'tl.to(".hero", { opacity: 1, duration: 0.3 }, 0);',
    });
    expect(badHtml.ok).toBe(false);
  });

  it("runAutomatedChecks detects flat frame 0, safe-zone violations, and missing assets", async () => {
    const spec = motionSpec([
      { headline: "Başlık", durationMs: 3_000 },
      { headline: "İkinci", durationMs: 3_000 },
    ]);
    const timing = reelTiming(spec, { beats: [], bpm: null });
    const flatJpeg = new Uint8Array(
      await sharp({
        create: { width: 108, height: 192, channels: 3, background: { r: 10, g: 10, b: 10 } },
      })
        .jpeg({ quality: 80 })
        .toBuffer(),
    );

    const notes = await runAutomatedChecks({
      timing,
      build: {
        ok: true,
        error: null,
        timelineSec: 6,
        elements: 2,
        stray: 0,
        warnings: [],
        fitIssues: [],
        captionOverflow: [],
        captionSizes: [],
      },
      samples: [
        {
          t: 0,
          texts: [
            {
              id: 1,
              bind: "scene.0.headline",
              text: "Taşan başlık",
              words: 2,
              x: 10,
              y: 20,
              w: 400,
              h: 40,
              op: 1,
              readFrac: 1,
              fontPx: 20,
            },
          ],
          captions: [],
          images: [],
          sig: "s0",
        },
      ],
      stats: null,
      frame0: flatJpeg,
      report: { blocked: [], missing: ["/media/missing.jpg"], errors: [] },
      transitions: ["cut"],
    });

    const codes = new Set(notes.map((n) => n.code));
    expect(codes.has("first_frame_empty")).toBe(true);
    expect(codes.has("outside_safe_zone")).toBe(true);
    expect(codes.has("text_below_floor")).toBe(true);
    expect(codes.has("asset_missing")).toBe(true);
    expect(countByPriority(notes).P0).toBeGreaterThan(0);
  });

  it("reviewSheetPlans creates beats, cuts, and phone sheets and reviewNotes maps priorities", () => {
    const spec = motionSpec(
      [
        { headline: "Sahne 1", durationMs: 3_000 },
        { headline: "Sahne 2", durationMs: 3_000 },
      ],
      "Şimdi incele",
    );
    const timing = reelTiming(spec, { beats: [], bpm: null });
    const plans = reviewSheetPlans(timing);
    expect(plans.map((p) => p.name)).toEqual(["beats", "cuts", "phone"]);
    // The one cut (and the closing card's) at −0.2 s, 0, +0.2 s.
    expect(plans[1]?.frames).toHaveLength(6);

    const parsed = reviewNotes({
      notes: [
        { ...P0_NOTE, priority: "P0" },
        { priority: "P2", t: 3, where: "", problem: "a bit slow", change: "" },
      ],
      bannedSeen: [],
    });
    expect(parsed.map((n) => [n.priority, n.source, n.where])).toEqual([
      ["P0", "review", "scene 1 · headline"],
      ["P2", "review", "film"],
    ]);
  });

  it("audio-mix parses ffmpeg loudnorm JSON and builds sidechain ducking args", () => {
    const json = parseLoudnormJson(loudnormStderr(MEASURED));
    expect(json).not.toBeNull();
    const before = readingFrom(json as Record<string, string>, "input");
    const after = readingFrom(json as Record<string, string>, "output");
    expect(before).toEqual({ i: -18.4, tp: -2.1, lra: 6.2, thresh: -28.9, offset: 0.12 });
    expect(after.i).toBeCloseTo(-14.02, 2);
    expect(after.tp).toBeLessThanOrEqual(-1);
    // "-inf" (silence) is not a number: it reads as −∞, never NaN.
    expect(readingFrom({ input_i: "-inf" }, "input").i).toBe(Number.NEGATIVE_INFINITY);
    expect(parseLoudnormJson("no json here")).toBeNull();

    const args = buildMixArgs(
      {
        workDir: "/tmp/mix",
        durationSec: 10,
        voice: { path: "/tmp/mix/voice.m4a" },
        music: { path: "/tmp/mix/music.mp3", startSec: 2 },
      },
      "/tmp/mix/out.wav",
    ).join(" ");
    expect(args).toContain("-stream_loop -1 -ss 2.000 -i /tmp/mix/music.mp3");
    expect(args).toContain("volume=0.32");
    expect(args).toContain("[m][vk]sidechaincompress");
    expect(args).toContain("amix=inputs=2");
    // Music alone: full level, no ducking.
    const alone = buildMixArgs(
      { workDir: "/tmp/mix", durationSec: 10, music: { path: "/m.mp3", startSec: 0 } },
      "/o.wav",
    ).join(" ");
    expect(alone).toContain("volume=1");
    expect(alone).not.toContain("sidechaincompress");
    expect(alone).not.toContain("-ss");
  });

  it("mixReelAudio normalises in a second loudnorm pass with the measured values (linear)", async () => {
    const calls: string[][] = [];
    const workDir = mkdtempSync(path.join(tmpdir(), "mix-"));
    const res = await mixReelAudio({
      ffmpeg: mixFfmpeg(calls, MEASURED),
      workDir,
      durationSec: 8,
      voice: { path: "/v.m4a" },
      music: { path: "/m.mp3", startSec: 0 },
    });
    // Mix, measure, normalise.
    expect(calls).toHaveLength(3);
    expect(calls[0]?.join(" ")).toContain("sidechaincompress");
    const measure = calls[1]?.join(" ") ?? "";
    expect(measure).toContain(path.join(workDir, "mix.wav"));
    expect(measure).toContain(
      `loudnorm=I=${LOUDNESS_TARGET.i}:TP=${LOUDNESS_TARGET.tp}:LRA=${LOUDNESS_TARGET.lra}:print_format=json`,
    );
    expect(measure).toContain("-f null -");
    const second = calls[2] ?? [];
    const filter = second[second.indexOf("-af") + 1] ?? "";
    expect(filter).toBe(
      [
        "loudnorm=I=-14:TP=-1.5:LRA=11",
        "measured_I=-18.4:measured_TP=-2.1:measured_LRA=6.2",
        "measured_thresh=-28.9:offset=0.12:linear=true:print_format=json,aresample=48000",
      ].join(":"),
    );
    expect(second.at(-1)).toBe(path.join(workDir, "mix-norm.wav"));
    expect(res).toMatchObject({
      path: path.join(workDir, "mix-norm.wav"),
      normalized: true,
      ducked: true,
      before: { i: -18.4, tp: -2.1 },
      after: { i: -14.02, tp: -1.5 },
    });
  });

  it("mixReelAudio leaves silence (below −70 LUFS or unmeasured) alone and skips without audio", async () => {
    for (const i of ["-75.0", "-inf"]) {
      const calls: string[][] = [];
      const workDir = mkdtempSync(path.join(tmpdir(), "mix-"));
      const res = await mixReelAudio({
        ffmpeg: mixFfmpeg(calls, { ...MEASURED, input_i: i }),
        workDir,
        durationSec: 8,
        music: { path: "/m.mp3", startSec: 0 },
      });
      expect(calls).toHaveLength(2);
      expect(calls.some((c) => c.join(" ").includes("measured_I"))).toBe(false);
      expect(res).toMatchObject({
        path: path.join(workDir, "mix.wav"),
        normalized: false,
        after: null,
        ducked: false,
      });
    }
    // No measurement printed at all: the plain mix.
    const calls: string[][] = [];
    const quiet: FfmpegRunner = async (args) => {
      calls.push([...args]);
      return { stdout: new Uint8Array(), stderr: "" };
    };
    const unmeasured = await mixReelAudio({
      ffmpeg: quiet,
      workDir: "/tmp",
      durationSec: 4,
      voice: { path: "/v.m4a" },
    });
    expect(unmeasured).toMatchObject({ before: null, normalized: false, ducked: false });
    expect(calls).toHaveLength(2);
    // Neither voice nor music: nothing to mix, ffmpeg never runs.
    const none: string[][] = [];
    expect(
      await mixReelAudio({ ffmpeg: mixFfmpeg(none, MEASURED), workDir: "/tmp", durationSec: 4 }),
    ).toBeNull();
    expect(none).toEqual([]);
  });

  it("snapDurationsToBeats moves every cut onto the beat grid, within reach, ≥ 0.8 s a scene", () => {
    const beats = [0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5, 5, 5.5, 6, 6.5, 7, 7.5, 8];
    // Cuts at 2.12, 5.0, 7.38 → 2.0, 5.0, 7.5.
    expect(snapDurationsToBeats([2_120, 2_880, 2_380], beats)).toEqual([2_000, 3_000, 2_500]);
    // A cut further than 0.3 s from a beat stays where it is.
    expect(snapDurationsToBeats([2_000, 2_000], [0, 2, 4.5])).toEqual([2_000, 2_000]);
    // Snapping that would leave a scene under 0.8 s keeps the original cut.
    expect(snapDurationsToBeats([2_000, 900], [0, 2, 2.6, 3.2])).toEqual([2_000, 900]);
    // Nothing to snap: no beats, or a single scene.
    expect(snapDurationsToBeats([2_120, 2_880], [])).toEqual([2_120, 2_880]);
    expect(snapDurationsToBeats([2_120], beats)).toEqual([2_120]);
  });

  it("MacSayTtsProvider throws MAC_TURKISH_VOICE_MISSING when no Turkish voice is installed", async () => {
    const tts = new MacSayTtsProvider({
      ffmpeg: async () => ({ stdout: new Uint8Array(), stderr: "" }),
      exec: async (_bin, args) => {
        if (args[0] === "-v" && args[1] === "?") {
          return { stdout: "Samantha            en_US    # Hello\n", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
    });
    const dir = mkdtempSync(path.join(tmpdir(), "studio-tts-"));
    await expect(
      tts.synthesize({ text: "Merhaba dünya", language: "tr-TR", workDir: dir }),
    ).rejects.toThrow(MAC_TURKISH_VOICE_MISSING);
  });
});

describe("A5 voice notes in a narrated reel", () => {
  const narrated: ReelSpecInput = {
    recipe: "narration",
    hook: "Bor",
    narrationScript: "Çiçeklenmede bor eksikliği verimi düşürür.",
    scenes: [{ headline: "Bor", durationMs: 3000 }],
    durationMs: 3000,
  };

  it("an asked non-Turkish say voice reads the Turkish script and the reel says so", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    const content = reelContent("cnt_foreign");
    state.contents.set(content.id, content);
    const said: string[][] = [];
    const calls: string[][] = [];
    const model = scriptedModel({ storyboard: motionStoryboard, review: () => ({ notes: [] }) });
    const out = await generateAndRenderReel({
      deps: scriptedDeps(api, model),
      seams: {
        ffmpeg: reelFfmpeg(calls),
        frameCapturer: async function* () {
          yield new Uint8Array([1]);
        },
        sayExec: async (_bin, args) => {
          said.push([...args]);
          if (args[0] === "-v" && args[1] === "?") {
            return {
              stdout:
                "Samantha            en_US    # Hello\nYelda               tr_TR    # Merhaba\n",
              stderr: "",
            };
          }
          return { stdout: "", stderr: "" };
        },
      },
      jobId: "job_foreign",
      brandId: "brand_1",
      content,
      title: content.title,
      brief: content.brief,
      options: { spec: ReelSpec.parse({ ...narrated, voice: "Samantha" }) },
      signal: new AbortController().signal,
      progress: () => {},
    });
    // The asked voice was used (not swapped), with the note in the job's warnings.
    expect(said.find((a) => a.includes("-o"))?.slice(0, 2)).toEqual(["-v", "Samantha"]);
    expect(out.warnings.some((w) => w.includes("“Samantha” Türkçe bir ses değil (en_US)"))).toBe(
      true,
    );
    expect(model.calls).toEqual([]);
  });

  it("ElevenLabs without a Turkish voice stops the narrated reel with the Turkish error, nothing billed", async () => {
    clearElevenLabsVoiceCache();
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    const content = reelContent("cnt_el");
    state.contents.set(content.id, content);
    const urls: string[] = [];
    const deps = scriptedDeps(
      api,
      scriptedModel({ storyboard: motionStoryboard, review: () => ({ notes: [] }) }),
    );
    deps.settings = loadAgentSettings({ ELEVENLABS_API_KEY: "el_test_key" });
    deps.geminiFetch = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return new Response(
        JSON.stringify({
          voices: [
            { voice_id: "en_1", name: "Rachel", labels: { language: "en", accent: "american" } },
          ],
        }),
        { headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
    const calls: string[][] = [];
    await expect(
      generateAndRenderReel({
        deps,
        seams: { ffmpeg: reelFfmpeg(calls) },
        jobId: "job_el",
        brandId: "brand_1",
        content,
        title: content.title,
        brief: content.brief,
        options: { spec: ReelSpec.parse(narrated) },
        signal: new AbortController().signal,
        progress: () => {},
      }),
    ).rejects.toThrow(ELEVENLABS_NO_TURKISH_VOICE);
    expect(urls).toEqual(["https://api.elevenlabs.io/v1/voices"]);
    expect(state.versionCreates).toEqual([]);
  });
});

// Contact sheets are real images (sharp): under the whole repo's parallel run a loop takes > 5 s.
describe("A5 review loop (fake locked page, scripted model)", { timeout: 60_000 }, () => {
  async function run(script: Parameters<typeof scriptedModel>[0], log?: FakeSessionLog) {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    const content = reelContent();
    state.contents.set(content.id, content);
    const model = scriptedModel(script);
    const sessions: FakeSessionLog = log ?? { opened: 0, closed: 0, html: [], framesStreamed: 0 };
    const calls: string[][] = [];
    const seams: ReelEngineTestSeams = {
      ffmpeg: reelFfmpeg(calls),
      compositionSessions: fakeCompositionSessions(sessions, await twoToneJpeg()),
    };
    const out = await generateAndRenderReel({
      deps: scriptedDeps(api, model),
      seams,
      jobId: "job_loop",
      brandId: "brand_1",
      content,
      title: content.title,
      brief: content.brief,
      options: { recipe: "motion_graphics", music: false },
      signal: new AbortController().signal,
      progress: () => {},
    });
    const stored = state.versionCreates.at(-1);
    const info = readReelVersionInfo(stored?.slides[0]?.html ?? "");
    return { out, model, sessions, stored, info };
  }

  const roles = (calls: { role: string; pass: number }[]) =>
    calls.map((c) => `${c.role}:${c.pass}`);

  it("a P0 review note leads to one fix pass; a clean second review ends the loop", async () => {
    const { out, model, sessions, stored, info } = await run({
      storyboard: motionStoryboard,
      review: (n) => ({ notes: n === 0 ? [P0_NOTE] : [], bannedSeen: [] }),
    });
    expect(roles(model.calls)).toEqual([
      "storyboard:0",
      "author:0",
      "review:0",
      "author:1",
      "review:1",
    ]);
    // The reviewer sees contact sheets, never the author's reasoning.
    const review = model.calls.find((c) => c.role === "review");
    expect(review?.images).toBeGreaterThanOrEqual(3);
    expect(review?.text).toContain("STORYBOARD:");
    expect(review?.text).not.toContain("First pass.");
    // The fix pass gets the review's note, ranked.
    const fix = model.calls.find((c) => c.role === "author" && c.pass === 1);
    expect(fix?.text).toContain(P0_NOTE.problem);
    expect(fix?.text).toContain(P0_NOTE.change);
    // Two evaluations and the render, each on its own page, all closed.
    expect(sessions.opened).toBe(3);
    expect(sessions.closed).toBe(3);
    expect(sessions.framesStreamed).toBeGreaterThan(0);
    expect(out.provider).toBe("claude");
    expect(info.spec?.composition?.engine).toBe("gsap");
    // The fixed (second) candidate won: its headline position is the moved one.
    expect(info.spec?.composition?.css).toContain("top: 620px");
    expect(stored?.note).toContain("Kompozisyon: AI (2 aday, 1 düzeltme)");
    expect(stored?.note).toContain("P0 0");
  });

  it(`stops after ${MAX_FIX_PASSES} fix passes while P0 notes remain and keeps the best candidate`, async () => {
    const { model, info, stored } = await run({
      storyboard: motionStoryboard,
      review: () => ({ notes: [P0_NOTE], bannedSeen: [] }),
    });
    expect(roles(model.calls)).toEqual([
      "storyboard:0",
      "author:0",
      "review:0",
      "author:1",
      "review:1",
      "author:2",
      "review:2",
    ]);
    expect(info.spec?.composition).toBeTruthy();
    expect(stored?.note).toContain(`Kompozisyon: AI (3 aday, ${MAX_FIX_PASSES} düzeltme)`);
    expect(stored?.note).toContain("P0 1");
  });

  it("a failed review falls back to the measured checks, with a note", async () => {
    const { model, out, info } = await run({
      storyboard: motionStoryboard,
      review: () => {
        throw new Error("vision call failed");
      },
    });
    expect(roles(model.calls)).toEqual(["storyboard:0", "author:0", "review:0"]);
    expect(out.warnings).toContain(
      "Kare incelemesi yapılamadı; yalnızca ölçülen kontroller kullanıldı.",
    );
    expect(info.spec?.composition).toBeTruthy();
  });

  it("a refused composition gets one repair call with the sanitiser's findings", async () => {
    const { model, sessions, info } = await run({
      storyboard: motionStoryboard,
      composition: (pass) =>
        pass === 0
          ? { ...composition(), timeline: 'fetch("https://evil.example/x");' }
          : composition(1),
      review: () => ({ notes: [], bannedSeen: [] }),
    });
    expect(roles(model.calls)).toEqual(["storyboard:0", "author:0", "author:1", "review:0"]);
    expect(model.calls[2]?.text).toContain("fetch()");
    // The refused code never reached a page: one evaluation, one render.
    expect(sessions.opened).toBe(2);
    expect(sessions.html.some((h) => h.includes("evil.example"))).toBe(false);
    expect(info.spec?.composition?.timeline).not.toContain("fetch");
  });

  it("a page that never builds leaves the composition null and renders the template", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    const content = reelContent();
    state.contents.set(content.id, content);
    const model = scriptedModel({
      storyboard: motionStoryboard,
      review: () => ({ notes: [], bannedSeen: [] }),
    });
    const log: FakeSessionLog = { opened: 0, closed: 0, html: [], framesStreamed: 0 };
    const html: string[] = [];
    const out = await generateAndRenderReel({
      deps: scriptedDeps(api, model),
      seams: {
        ffmpeg: reelFfmpeg([]),
        frameCapturer: async function* (req) {
          html.push(req.html);
          yield new Uint8Array([1]);
        },
        compositionSessions: fakeCompositionSessions(log, await twoToneJpeg(), {
          ok: false,
          error: "ReferenceError: x is not defined",
        }),
      },
      jobId: "job_broken",
      brandId: "brand_1",
      content,
      title: content.title,
      brief: content.brief,
      options: { recipe: "motion_graphics", music: false },
      signal: new AbortController().signal,
      progress: () => {},
    });
    // A broken build is never reviewed; the template draws the same reel data.
    expect(model.calls.some((c) => c.role === "review")).toBe(false);
    expect(out.warnings).toContain("AI kompozisyonu kurulamadı; Reels şablonla render edildi.");
    const info = readReelVersionInfo(state.versionCreates.at(-1)?.slides[0]?.html ?? "");
    expect(info.spec?.composition ?? null).toBeNull();
    expect(info.spec?.hook).toBe(motionStoryboard().hook);
    expect(html[0]).toContain("window.__seek");
    expect(log.closed).toBe(log.opened);
  });
});

describe("A5 Reels on Gemini (R3)", () => {
  it("without Claude, the storyboard and the simple plan both go to Gemini Pro and the spend names the job", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    const content = reelContent("cnt_gemini");
    state.contents.set(content.id, content);
    const deps = scriptedDeps(
      api,
      scriptedModel({ storyboard: motionStoryboard, review: () => ({ notes: [] }) }),
    );
    deps.settings = loadAgentSettings({ GEMINI_API_KEY: "gem-key-123456" });
    deps.health = () => ({
      state: "unauthenticated",
      message: "Claude oturumu yok",
      checkedAt: new Date().toISOString(),
    });
    const usage: { kind: string; jobId?: string | undefined; model: string }[] = [];
    deps.aiUsage = {
      gemini: (sample: { model: string }, ctx: { kind: string; jobId?: string }) =>
        usage.push({ ...ctx, model: sample.model }),
      assertBudget: () => {},
      reserveBudget: async () => () => {},
    } as unknown as NonNullable<typeof deps.aiUsage>;
    const urls: string[] = [];
    const plan = {
      hook: "Toprağın dili bor",
      scenes: [
        { eyebrow: "", headline: "Toprağın dili bor", subhead: "", durationSec: 3 },
        { eyebrow: "", headline: "Doğru zamanda verin", subhead: "", durationSec: 3 },
      ],
      narrationScript: "",
      overlays: [],
      cta: "Bayinize sorun",
      caption: "Bor neden önemli?",
      durationSec: 8,
    };
    deps.geminiFetch = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      // The first answer (the storyboard) is not one: the engine falls back to the simple plan.
      const output = urls.length === 1 ? { nope: true } : plan;
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: JSON.stringify(output) }] } }],
          usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 500 },
          modelVersion: "gemini-2.5-pro",
        }),
        { status: 200 },
      );
    }) as typeof fetch;
    const out = await generateAndRenderReel({
      deps,
      seams: {
        ffmpeg: reelFfmpeg([]),
        frameCapturer: async function* () {
          yield new Uint8Array([1]);
        },
      },
      jobId: "job_gemini",
      brandId: "brand_1",
      content,
      title: content.title,
      brief: content.brief,
      options: { recipe: "motion_graphics", music: false },
      signal: new AbortController().signal,
      progress: () => {},
    });
    expect(urls.length).toBeGreaterThanOrEqual(2);
    for (const url of urls) {
      expect(url).toContain("gemini-2.5-pro");
      expect(url).not.toContain("flash");
    }
    expect(out.provider).toBe("gemini");
    expect(usage.length).toBeGreaterThanOrEqual(2);
    expect(usage.every((u) => u.kind === "reel" && u.jobId === "job_gemini")).toBe(true);
  });
});
