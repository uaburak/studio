// R1: the Reels composition engine end to end, on the real locked Chromium page and the real
// ffmpeg, with a scripted model: storyboard → composition → build + measured checks → contact
// sheet review with a P0 note → a fix pass → clean review → frame render → voice and music
// mixed (ducked, two-pass loudnorm) → encoded MP4 with the delivered loudness measured.
// Skipped (with the reason in its name) where Chromium or ffmpeg is missing.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { readReelVersionInfo } from "@studio/contract";
import { describe, expect, inject, it } from "vitest";
import { measureLoudness } from "../src/video/audio-mix.ts";
import {
  type BuildResult,
  type CompositionSessionFactory,
  createChromiumCompositionSession,
} from "../src/video/compose/session.ts";
import {
  buildToolEnv,
  createNodeFfmpegRunner,
  type FfmpegRunner,
  resolveFfmpegBin,
} from "../src/video/ffmpeg.ts";
import { generateAndRenderReel } from "../src/video/render-reel.ts";
import { estimateWordTimestamps } from "../src/video/tts.ts";
import { createFakeApi, fakeBrand } from "./fake-api.ts";
import {
  narrationStoryboard,
  P0_NOTE,
  reelContent,
  scriptedDeps,
  scriptedModel,
} from "./reel-fixtures.ts";

const chromiumOk = inject("chromiumAvailable");
const ffmpegBin = resolveFfmpegBin();
const skipRender = process.env.STUDIO_SKIP_RENDER === "1";
const missing = [
  skipRender ? "STUDIO_SKIP_RENDER=1" : "",
  chromiumOk ? "" : "no Chromium",
  ffmpegBin ? "" : "no ffmpeg",
]
  .filter(Boolean)
  .join(", ");

describe.skipIf(Boolean(missing))(
  `Reels composition engine end to end (real Chromium + ffmpeg)${missing ? ` — skipped: ${missing}` : ""}`,
  () => {
    it("storyboard → composition → checks → review → fix → render → ducked, normalised mix", async () => {
      const bin = ffmpegBin as string;
      const real = createNodeFfmpegRunner(bin, buildToolEnv(process.env));
      const ffmpegCalls: string[][] = [];
      const ffmpeg: FfmpegRunner = (args, opts) => {
        ffmpegCalls.push([...args]);
        return real(args, opts);
      };

      // The real locked page, counted: every build and every close.
      const builds: BuildResult[] = [];
      let closed = 0;
      const chromium = createChromiumCompositionSession();
      const sessions: CompositionSessionFactory = async (req) => {
        const session = await chromium(req);
        return {
          ...session,
          build: async () => {
            const b = await session.build();
            builds.push(b);
            return b;
          },
          probe: (t) => session.probe(t),
          stats: () => session.stats(),
          shot: (t) => session.shot(t),
          frames: (i) => session.frames(i),
          report: () => session.report(),
          close: async () => {
            closed++;
            await session.close();
          },
        };
      };

      const { api, state } = createFakeApi({ brands: [fakeBrand()] });
      const content = reelContent("cnt_e2e");
      state.contents.set(content.id, content);
      const model = scriptedModel({
        storyboard: narrationStoryboard,
        review: (n) => ({ notes: n === 0 ? [P0_NOTE] : [], bannedSeen: [] }),
      });
      const deps = scriptedDeps(api, model);

      // A music bed in the library: a 110 Hz tone pulsing at 120 bpm (beats every 0.5 s).
      const musicDir = path.join(deps.stateDir, "music");
      mkdirSync(musicDir, { recursive: true });
      const bed = path.join(musicDir, "sicak-umutlu-muzik.m4a");
      await real([
        "-hide_banner",
        "-v",
        "error",
        "-y",
        "-f",
        "lavfi",
        "-i",
        "aevalsrc=0.5*sin(2*PI*110*t)*exp(-12*mod(t\\,0.5)):s=44100:d=16",
        "-c:a",
        "aac",
        "-b:a",
        "128k",
        bed,
      ]);

      const out = await generateAndRenderReel({
        deps,
        seams: {
          ffmpeg,
          compositionSessions: sessions,
          ttsProvider: {
            name: "test-voice",
            synthesize: async ({ text, workDir }) => {
              // The voice: a real (synthetic) take; words spread over its length.
              const audioPath = path.join(workDir, "voice.m4a");
              await real([
                "-hide_banner",
                "-v",
                "error",
                "-y",
                "-f",
                "lavfi",
                "-i",
                "aevalsrc=0.4*sin(2*PI*220*t)*(0.55+0.45*sin(2*PI*3*t)):s=44100:d=4.5",
                "-c:a",
                "aac",
                "-b:a",
                "96k",
                audioPath,
              ]);
              return {
                audioPath,
                durationMs: 4500,
                words: estimateWordTimestamps(text, 4500),
                provider: "test-voice",
              };
            },
          },
        },
        jobId: "job_e2e",
        brandId: "brand_1",
        content,
        title: content.title,
        brief: content.brief,
        options: { recipe: "narration" },
        signal: new AbortController().signal,
        progress: () => {},
      });

      // The model: storyboard, composition, review (P0) → fix → clean review.
      expect(model.calls.map((c) => `${c.role}:${c.pass}`)).toEqual([
        "storyboard:0",
        "author:0",
        "review:0",
        "author:1",
        "review:1",
      ]);
      const firstReview = model.calls[2];
      expect(firstReview?.images).toBeGreaterThanOrEqual(3);
      expect(model.calls[3]?.text).toContain(P0_NOTE.problem);

      // The page built each time (two evaluations, then the render) and every page closed.
      expect(builds).toHaveLength(3);
      expect(builds.every((b) => b.ok)).toBe(true);
      expect(builds[0]?.timelineSec).toBeGreaterThan(0);
      expect(closed).toBe(3);

      // Sound: the mix ducked the bed under the voice, then two loudnorm passes.
      const joined = ffmpegCalls.map((a) => a.join(" "));
      const mix = joined.find((a) => a.includes("sidechaincompress"));
      expect(mix).toContain("amix=inputs=2");
      expect(mix).toContain(bed);
      const second = joined.find((a) => a.includes("measured_I="));
      expect(second).toContain("linear=true");
      expect(second).toContain("mix-norm.wav");
      // The delivered file is measured too (final loudness).
      expect(joined.some((a) => /reel\.mp4 -vn -af loudnorm=/.test(a))).toBe(true);

      // The stored reel: AI composition with the music it was cut to, an MP4 with sound.
      expect(out.provider).toBe("claude");
      const stored = state.versionCreates.at(-1);
      const info = readReelVersionInfo(stored?.slides[0]?.html ?? "");
      expect(info.spec?.recipe).toBe("narration");
      expect(info.spec?.composition?.engine).toBe("gsap");
      expect(info.spec?.composition?.music?.name).toBe("sicak-umutlu-muzik.m4a");
      expect(info.spec?.words.length).toBeGreaterThan(5);
      expect(stored?.note).toContain("Kompozisyon: AI (2 aday, 1 düzeltme)");
      const mp4 = state.assets.get(out.videoAssetId)?.bytes ?? new Uint8Array();
      const ascii = new TextDecoder("latin1").decode(mp4);
      expect(ascii.slice(4, 8)).toBe("ftyp");
      expect(ascii).toContain("avc1");
      expect(ascii).toContain("mp4a");
      expect(out.frames).toBe(Math.round((out.durationMs / 1000) * 30));
      const sound = out.warnings.find((w) => w.startsWith("Ses: "));
      expect(sound).toMatch(/LUFS, tepe .* dBTP, müzik “sicak-umutlu-muzik\.m4a”\./);

      // Measured here again: the delivered loudness is near −14 LUFS, peaks ≤ −1 dBTP.
      const file = path.join(mkdtempSync(path.join(tmpdir(), "reel-e2e-out-")), "reel.mp4");
      writeFileSync(file, mp4);
      const delivered = await measureLoudness(real, file);
      expect(delivered).not.toBeNull();
      expect(Math.abs((delivered?.i ?? 0) + 14)).toBeLessThan(1.5);
      expect(delivered?.tp ?? 0).toBeLessThanOrEqual(-0.9);
    }, 240_000);
  },
);
