/**
 * Reels engine (P6). One job = one MP4:
 *   media (clip / audio / hero) → transcript (footage) → plan (AI, or a given/edited spec)
 *   → voice-over (narration) → composition HTML → Chromium frames streamed into ffmpeg
 *   (Reels flags, 15/15 checks) → cover JPEG from the encoded video → upload MP4 + cover
 *   (+ voice) → content version with the `ReelSpec`.
 *
 * `content.generate` (type reel) plans with Claude/Gemini; `content.render` with a `reel`
 * patch re-renders an existing spec without any AI call.
 */
import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type Content,
  type ContentVersion,
  clampReelDurationMs,
  maxReelDurationMs,
  type Platform,
  type ReelGenerateOptions,
  type ReelRecipe,
  ReelSpec,
  type ReelSpecPatch,
  reelDurationIssues,
} from "@studio/contract";
import {
  type AssetResolver,
  CHROMIUM_ARGS,
  combineResolvers,
  Renderer,
  VIRTUAL_ORIGIN,
} from "@studio/design-kit/render";
import { type Browser, chromium } from "playwright-core";
import sharp from "sharp";
import type { AgentDeps } from "../agent.ts";
import { geminiUsageSink } from "../ai/usage-recorder.ts";
import type { StudioApi } from "../api.ts";
import {
  callStructuredAi,
  DESIGN_GEMINI_ALIAS,
  getGeminiApiKey,
  hasGeminiApiKey,
  resolveStructuredRoute,
} from "../gemini/json-call.ts";
import { type BrandContext, loadBrandContext } from "../generate/brand.ts";
import { loudnessIssues, loudnessLabel, measureLoudness, mixReelAudio } from "./audio-mix.ts";
import { reelEffort } from "./compose/ai.ts";
import {
  type ComposeContext,
  composeEngineEnabled,
  composeNewReel,
  composeSupports,
  compositionFits,
  type PreparedMusic,
  type PreparedVoice,
  prepareTrack,
  renderComposition,
  resolveStoredMusic,
  StoryboardError,
} from "./compose/engine.ts";
import {
  type CompositionSessionFactory,
  createChromiumCompositionSession,
} from "./compose/session.ts";
import { anchorScenesToVoice } from "./compose/timing.ts";
import {
  buildToolEnv,
  createNodeFfmpegRunner,
  encodeReel,
  extractFrameJpeg,
  FFMPEG_MISSING_MESSAGE,
  type FfmpegRunner,
  probeMedia,
  resolveFfmpegBin,
} from "./ffmpeg.ts";
import { libraryCandidate } from "./music.ts";
import type { MusicSeams } from "./music-library.ts";
import {
  type BuiltComposition,
  buildFallbackPlan,
  buildFootageEditHtml,
  buildMotionGraphicsHtml,
  buildNarrationHtml,
  buildReelVersionSlideHtml,
  CTA_MS,
  extractReelVersionAssets,
  inferReelRecipe,
  normalizeSpec,
  planToSpec,
  REEL_PLAN_JSON_SCHEMA,
  type ReelPlan,
  ReelPlanSchema,
} from "./recipes.ts";
import {
  type ClipTranscriber,
  createDefaultClipTranscriber,
  type TranscriptionResult,
  type TranscriptWord,
} from "./transcribe.ts";
import { type SayCommandRunner, selectTtsProvider, type TtsProvider } from "./tts.ts";
import { hasEstimatedTimings, refineVoiceWords } from "./voice-align.ts";

// --- frame capture ----------------------------------------------------------------------

export interface ReelFrameCaptureRequest {
  html: string;
  width: number;
  height: number;
  fps: number;
  durationMs: number;
  transparent: boolean;
  resolver: AssetResolver;
  signal: AbortSignal;
  onFrameProgress?: (frame: number, totalFrames: number) => void;
}

/** Frames (JPEG, or PNG with alpha when `transparent`) in order, produced lazily. */
export type ReelFrameCapturer = (request: ReelFrameCaptureRequest) => AsyncIterable<Uint8Array>;

/** Serves `/api/assets/<id>/content` and `/media/<id>[.<ext>]` from the API (cached per pass). */
export function createApiAssetPathResolver(api: StudioApi, signal?: AbortSignal): AssetResolver {
  const cache = new Map<string, Promise<{ body: Uint8Array; contentType: string } | null>>();
  const fetchAsset = (assetId: string) => {
    let p = cache.get(assetId);
    if (!p) {
      p = api
        .downloadAsset(assetId, { maxBytes: 55 * 1024 * 1024, ...(signal ? { signal } : {}) })
        .then(({ bytes, contentType }) => ({ body: bytes, contentType }))
        .catch(() => null);
      cache.set(assetId, p);
    }
    return p;
  };
  return {
    async resolve(urlPath) {
      const apiMatch = /^\/api\/assets\/([^/]+)\/content$/.exec(urlPath);
      if (apiMatch?.[1]) return fetchAsset(decodeURIComponent(apiMatch[1]));
      if (urlPath.startsWith("/media/")) {
        const name = decodeURIComponent(urlPath.slice("/media/".length));
        const bareId = name.replace(/\.[a-z0-9]+$/i, "");
        if (bareId) return fetchAsset(bareId);
      }
      return null;
    },
  };
}

export function createPlaywrightReelFrameCapturer(
  getBrowser?: () => Promise<Browser>,
): ReelFrameCapturer {
  return async function* capture(req) {
    let owned: Browser | null = null;
    let browser: Browser;
    if (getBrowser) {
      browser = await getBrowser();
    } else {
      owned = await chromium.launch({
        headless: true,
        args: [...CHROMIUM_ARGS],
        env: buildToolEnv(),
      });
      browser = owned;
    }
    const context = await browser.newContext({
      viewport: { width: req.width, height: req.height },
      deviceScaleFactor: 1,
      javaScriptEnabled: true,
      colorScheme: "light",
      locale: "tr-TR",
      timezoneId: "Europe/Istanbul",
      serviceWorkers: "block",
      acceptDownloads: false,
    });
    try {
      await context.route("**/*", async (route) => {
        let url: URL;
        try {
          url = new URL(route.request().url());
        } catch {
          return route.abort("blockedbyclient");
        }
        if (url.origin !== VIRTUAL_ORIGIN) return route.abort("blockedbyclient");
        if (url.pathname === "/__studio/reel.html") {
          return route.fulfill({
            status: 200,
            body: req.html,
            headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
          });
        }
        const resolved = await req.resolver.resolve(url.pathname);
        if (!resolved) return route.fulfill({ status: 404, body: "not found" });
        return route.fulfill({
          status: 200,
          body: Buffer.from(
            resolved.body.buffer,
            resolved.body.byteOffset,
            resolved.body.byteLength,
          ),
          headers: { "content-type": resolved.contentType, "cache-control": "no-store" },
        });
      });
      const page = await context.newPage();
      await page.goto(`${VIRTUAL_ORIGIN}/__studio/reel.html`, {
        waitUntil: "load",
        timeout: 30_000,
      });
      await page.evaluate(
        "(async () => { await document.fonts.ready; await Promise.all(Array.from(document.images).map((img) => (img.complete ? null : img.decode().catch(() => null)))); })()",
      );
      // Fit text once fonts are in (the composition fitted with fallback metrics at load).
      await page.evaluate("window.__refit && window.__refit()");
      const total = Math.max(1, Math.round((req.durationMs / 1000) * req.fps));
      const clip = { x: 0, y: 0, width: req.width, height: req.height };
      for (let f = 0; f < total; f++) {
        req.signal.throwIfAborted();
        await page.evaluate((s) => {
          (window as unknown as { __seek?: (n: number) => void }).__seek?.(s);
        }, f / req.fps);
        const shot = req.transparent
          ? await page.screenshot({ type: "png", omitBackground: true, clip, caret: "hide" })
          : await page.screenshot({ type: "jpeg", quality: 90, clip, caret: "hide" });
        yield new Uint8Array(shot.buffer, shot.byteOffset, shot.byteLength);
        if (f % 15 === 0 || f === total - 1) req.onFrameProgress?.(f + 1, total);
      }
    } finally {
      await context.close().catch(() => undefined);
      if (owned) await owned.close().catch(() => undefined);
    }
  };
}

// --- engine -----------------------------------------------------------------------------

export interface ReelEngineTestSeams extends MusicSeams {
  ffmpeg?: FfmpegRunner;
  frameCapturer?: ReelFrameCapturer;
  ttsProvider?: TtsProvider;
  transcriber?: ClipTranscriber;
  sayExec?: SayCommandRunner;
  /** Locked pages of AI compositions (A5); default: a dedicated headless Chromium each. */
  compositionSessions?: CompositionSessionFactory;
  /** Whisper for voice-over alignment (macOS `say` voices). */
  voiceTranscriber?: ClipTranscriber;
}

type Progress = (value: number, message: string) => void;

export function resolveReelFfmpeg(deps: AgentDeps, seams?: ReelEngineTestSeams): FfmpegRunner {
  if (seams?.ffmpeg) return seams.ffmpeg;
  const bin = resolveFfmpegBin({
    ...deps.settings.parentEnv,
    ...(deps.settings.ffmpegBin ? { STUDIO_FFMPEG_BIN: deps.settings.ffmpegBin } : {}),
  });
  if (!bin) throw new Error(FFMPEG_MISSING_MESSAGE);
  return createNodeFfmpegRunner(bin, buildToolEnv(deps.settings.parentEnv));
}

function slug(text: string): string {
  return (
    text
      .toLocaleLowerCase("tr")
      .replace(/[çğıöşü]/g, (c) => ({ ç: "c", ğ: "g", ı: "i", ö: "o", ş: "s", ü: "u" })[c] ?? c)
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "reel"
  );
}

const MEDIA_MAX_BYTES = 55 * 1024 * 1024;

function extFor(mime: string, fallback: string): string {
  const m = mime.split(";")[0]?.trim().toLowerCase();
  return (
    {
      "video/mp4": ".mp4",
      "video/quicktime": ".mov",
      "audio/mpeg": ".mp3",
      "audio/mp4": ".m4a",
      "audio/x-m4a": ".m4a",
      "audio/aac": ".aac",
      "audio/wav": ".wav",
      "image/jpeg": ".jpg",
      "image/png": ".png",
      "image/webp": ".webp",
    }[m ?? ""] ?? fallback
  );
}

interface EngineContext {
  deps: AgentDeps;
  jobId: string;
  seams: ReelEngineTestSeams | undefined;
  renderer: unknown;
  ffmpeg: FfmpegRunner;
  brand: BrandContext;
  workDir: string;
  signal: AbortSignal;
  progress: Progress;
  /** Notes for the version note / job output (Turkish). */
  warnings: string[];
}

async function downloadTo(
  ctx: EngineContext,
  assetId: string,
  name: string,
  fallbackExt: string,
): Promise<{ path: string; mimeType: string }> {
  const { bytes, contentType } = await ctx.deps.api.downloadAsset(assetId, {
    maxBytes: MEDIA_MAX_BYTES,
    signal: ctx.signal,
  });
  const file = path.join(ctx.workDir, `${name}${extFor(contentType, fallbackExt)}`);
  await writeFile(file, bytes);
  return { path: file, mimeType: contentType };
}

interface ClipInfo {
  path: string;
  mimeType: string;
  durationMs: number;
  hasAudio: boolean;
}

async function loadClip(ctx: EngineContext, assetId: string): Promise<ClipInfo> {
  const file = await downloadTo(ctx, assetId, "clip", ".mp4");
  const probe = await probeMedia(ctx.ffmpeg, file.path, ctx.signal);
  if (!probe.hasVideo || !probe.durationMs) {
    throw new Error("Seçilen çekim okunamadı: dosyada video akışı yok ya da süresi okunamıyor.");
  }
  return { ...file, durationMs: probe.durationMs, hasAudio: probe.hasAudio };
}

async function transcribeClip(
  ctx: EngineContext,
  clip: ClipInfo,
  startMs: number,
  durationMs: number,
): Promise<TranscriptionResult> {
  if (!clip.hasAudio) {
    return {
      language: "tr",
      text: "",
      segments: [],
      words: [],
      provider: "none",
      note: "Çekimde ses yok; altyazılar senaryodan.",
    };
  }
  ctx.progress(0.12, "Çekimdeki konuşma yazıya dökülüyor");
  const transcriber =
    ctx.seams?.transcriber ??
    createDefaultClipTranscriber({
      ffmpeg: ctx.ffmpeg,
      ...(ctx.deps.settings.whisperBin ? { whisperBin: ctx.deps.settings.whisperBin } : {}),
      geminiApiKey: getGeminiApiKey(ctx.deps.settings),
      geminiModelId: ctx.deps.settings.geminiModels["gemini-flash"],
      ...(ctx.deps.geminiFetch ? { fetch: ctx.deps.geminiFetch } : {}),
      env: ctx.deps.settings.parentEnv,
      onGeminiUsage: geminiUsageSink(ctx.deps.aiUsage, {
        kind: "transcribe",
        jobId: ctx.jobId,
      }),
    });
  const result = await transcriber({
    path: clip.path,
    mimeType: clip.mimeType,
    language: ctx.brand.brand.defaultLanguage,
    startMs,
    durationMs,
    signal: ctx.signal,
  });
  if (result.note) ctx.warnings.push(result.note);
  return result;
}

interface CachedElevenLabsTts {
  durationMs: number;
  words: TranscriptWord[];
  provider: string;
  note?: string;
}

function reelTtsCachePaths(
  stateDir: string,
  jobId: string,
  input: { script: string; voice: string | null | undefined; language: string },
): { dir: string; mp3Path: string; metaPath: string } {
  const safeJob = jobId.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 80) || "job";
  const hash = createHash("sha256")
    .update(
      JSON.stringify({
        script: input.script,
        voice: input.voice ?? "",
        language: input.language,
      }),
    )
    .digest("hex")
    .slice(0, 16);
  const dir = path.join(stateDir, "reel-tts");
  const base = `${safeJob}-${hash}`;
  return {
    dir,
    mp3Path: path.join(dir, `${base}.mp3`),
    metaPath: path.join(dir, `${base}.json`),
  };
}

/** Voice-over file for the spec (reuses `voiceAssetId`, else synthesises and marks it new). */
async function ensureVoice(
  ctx: EngineContext,
  spec: ReelSpec,
): Promise<{ path: string; spec: ReelSpec; newVoice: boolean; provider: string | null }> {
  if (spec.voiceAssetId && spec.words.length > 0) {
    try {
      const file = await downloadTo(ctx, spec.voiceAssetId, "voice", ".m4a");
      return { path: file.path, spec, newVoice: false, provider: null };
    } catch (error) {
      ctx.signal.throwIfAborted();
      ctx.deps.logger.warn(`voice asset unavailable, re-synthesising: ${(error as Error).message}`);
    }
  }
  const script = spec.narrationScript.trim();
  if (!script) throw new Error("Seslendirmeli Reels için seslendirme metni boş.");
  const tts =
    ctx.seams?.ttsProvider ??
    selectTtsProvider({
      elevenLabsApiKey:
        ctx.deps.settings.parentEnv.ELEVENLABS_API_KEY ?? ctx.deps.settings.elevenLabsApiKey,
      elevenLabsVoiceId: ctx.deps.settings.elevenLabsVoiceId,
      ffmpeg: ctx.ffmpeg,
      logger: ctx.deps.logger,
      ...(ctx.deps.geminiFetch ? { fetch: ctx.deps.geminiFetch } : {}),
      ...(ctx.seams?.sayExec ? { sayExec: ctx.seams.sayExec } : {}),
    });
  if (!tts) {
    throw new Error(
      "Seslendirme yapılamıyor: bu Mac'te macOS `say` yok ve ELEVENLABS_API_KEY tanımlı değil.",
    );
  }
  ctx.progress(
    0.34,
    tts.name === "elevenlabs"
      ? "Seslendirme üretiliyor (ElevenLabs)"
      : "Seslendirme üretiliyor (macOS)",
  );

  const cache =
    tts.name === "elevenlabs"
      ? reelTtsCachePaths(ctx.deps.stateDir, ctx.jobId, {
          script,
          voice: spec.voice ?? ctx.deps.settings.elevenLabsVoiceId,
          language: ctx.brand.brand.defaultLanguage,
        })
      : null;

  if (cache) {
    try {
      const [mp3Info, rawMeta] = await Promise.all([
        stat(cache.mp3Path),
        readFile(cache.metaPath, "utf8"),
      ]);
      if (mp3Info.isFile() && mp3Info.size > 0) {
        const meta = JSON.parse(rawMeta) as CachedElevenLabsTts;
        if (meta.note) ctx.warnings.push(meta.note);
        return {
          path: cache.mp3Path,
          spec: {
            ...spec,
            words: meta.words,
            durationMs: meta.durationMs + 700,
            voiceAssetId: null,
          },
          newVoice: true,
          provider: meta.provider,
        };
      }
    } catch {
      // cache miss — synthesise fresh below
    }
  }

  const voiceDir = await mkdtemp(path.join(ctx.workDir, "voice-"));
  // ElevenLabs is paid: the monthly budget applies ("bütçe dolunca dur", S7).
  const releaseBudget =
    tts.name === "elevenlabs" && ctx.deps.aiUsage
      ? await ctx.deps.aiUsage.reserveBudget(Math.max(0.001, (script.length / 1000) * 0.3), {
          jobId: ctx.jobId,
        })
      : undefined;
  let res: Awaited<ReturnType<TtsProvider["synthesize"]>>;
  try {
    res = await tts.synthesize({
      text: script,
      voice: spec.voice,
      language: ctx.brand.brand.defaultLanguage,
      workDir: voiceDir,
      signal: ctx.signal,
    });
  } finally {
    releaseBudget?.();
  }
  // ElevenLabs spend (characters, dated price table) in the same store as Gemini's (U8).
  if (res.billing) {
    ctx.deps.aiUsage?.elevenLabs(res.billing, { kind: "tts", jobId: ctx.jobId });
  }
  if (res.note) ctx.warnings.push(res.note);
  let words = res.words
    .filter((w) => w.word.trim())
    .map((w) => ({
      word: w.word.slice(0, 60),
      startMs: Math.max(0, w.startMs),
      endMs: Math.max(w.startMs + 40, w.endMs),
    }));
  // macOS `say` timings are estimates: whisper (local, `-l tr`) hears the real ones (A5).
  if (hasEstimatedTimings(res.provider)) {
    ctx.progress(0.36, "Altyazılar sese hizalanıyor");
    const refined = await refineVoiceWords({
      ffmpeg: ctx.ffmpeg,
      audioPath: res.audioPath,
      script,
      words,
      provider: res.provider,
      language: ctx.brand.brand.defaultLanguage,
      whisperBin: ctx.deps.settings.whisperBin,
      env: ctx.deps.settings.parentEnv,
      ...(ctx.seams?.voiceTranscriber ? { transcriber: ctx.seams.voiceTranscriber } : {}),
      signal: ctx.signal,
    });
    words = refined.words;
    if (refined.note) ctx.deps.logger.warn(refined.note);
  }
  if (cache) {
    try {
      await mkdir(cache.dir, { recursive: true });
      const tmpMp3 = `${cache.mp3Path}.${randomUUID()}.tmp`;
      const tmpMeta = `${cache.metaPath}.${randomUUID()}.tmp`;
      const meta: CachedElevenLabsTts = {
        durationMs: res.durationMs,
        words,
        provider: res.provider,
        ...(res.note ? { note: res.note } : {}),
      };
      await copyFile(res.audioPath, tmpMp3);
      await rename(tmpMp3, cache.mp3Path);
      await writeFile(tmpMeta, JSON.stringify(meta), "utf8");
      await rename(tmpMeta, cache.metaPath);
    } catch (error) {
      ctx.deps.logger.warn(`reel TTS cache write failed: ${(error as Error).message}`);
    }
  }
  return {
    path: res.audioPath,
    spec: { ...spec, words, durationMs: res.durationMs + 700, voiceAssetId: null },
    newVoice: true,
    provider: res.provider,
  };
}

function compositionFor(ctx: EngineContext, spec: ReelSpec, overClip: boolean): BuiltComposition {
  const hero = spec.heroAssetId
    ? `/media/${encodeURIComponent(spec.heroAssetId)}.jpg`
    : (ctx.brand.images[0]?.path ?? null);
  if (spec.recipe === "narration")
    return buildNarrationHtml({ brand: ctx.brand, spec, heroImagePath: hero });
  if (spec.recipe === "footage_edit") {
    return buildFootageEditHtml({ brand: ctx.brand, spec, overClip, stillImagePath: hero });
  }
  // A converted post's scenes carry their own pictures (N10).
  const sceneImagePaths = spec.scenes.map((s) =>
    s.imageAssetId ? `/media/${encodeURIComponent(s.imageAssetId)}.jpg` : null,
  );
  return buildMotionGraphicsHtml({
    brand: ctx.brand,
    spec,
    heroImagePath: hero,
    ...(sceneImagePaths.some(Boolean) ? { sceneImagePaths } : {}),
  });
}

function defaultCoverMs(spec: ReelSpec): number {
  if (spec.coverAtMs !== null) return spec.coverAtMs;
  if (spec.recipe === "motion_graphics") {
    const first = spec.scenes[0]?.durationMs ?? 2000;
    return Math.max(300, Math.min(first - 150, 1500));
  }
  return Math.min(spec.durationMs - 100, 1200);
}

interface RenderedReel {
  spec: ReelSpec;
  mp4: Uint8Array;
  cover: Uint8Array;
  /** Newly synthesised voice track to upload (narration). */
  voice: Uint8Array | null;
  voiceProvider: string | null;
  transcriptProvider: string | null;
  frameCount: number;
}

/**
 * Render a spec to MP4 + cover. Footage is downloaded and probed (duration clamped to the
 * clip), narration gets its voice-over, then frames stream from Chromium into ffmpeg.
 */
async function renderSpec(
  ctx: EngineContext,
  input: {
    spec: ReelSpec;
    platforms: readonly Platform[];
    clip?: ClipInfo | null;
    transcript?: TranscriptionResult | null;
    /** Voice-over already synthesised for this spec (the composition engine). */
    preparedVoice?: PreparedVoice | null;
    /** Music already chosen and measured (undefined: the stored one, if any). */
    preparedMusic?: PreparedMusic | null;
  },
): Promise<RenderedReel> {
  const maxMs = maxReelDurationMs(input.platforms);
  let spec = normalizeSpec(input.spec, maxMs);
  if (spec.composition && !compositionFits(spec)) {
    ctx.warnings.push(
      'Sahne sayısı değiştiği için AI kompozisyonu yerine Reels şablonu kullanıldı. Yeni bir AI kompozisyonu için "Neyi değiştireyim?" ya da yeniden üret.',
    );
    spec = { ...spec, composition: null };
  }
  let preparedVoice = input.preparedVoice ?? null;
  if (spec.composition) {
    const composed = await renderComposedSpec(ctx, spec, maxMs, input);
    if (composed.rendered) return composed.rendered;
    // The template draws the same reel data (and reuses the voice just made).
    spec = { ...composed.spec, composition: null };
    preparedVoice = composed.voice;
  }
  let clip = input.clip ?? null;
  let transcriptProvider: string | null = input.transcript?.provider ?? null;

  if (spec.recipe === "footage_edit") {
    if (!spec.clipAssetId && !clip) {
      ctx.warnings.push("Çekim verilmedi: arka planda marka görseli kullanıldı.");
    }
    if (spec.clipAssetId && !clip) {
      ctx.progress(0.08, "Çekim indiriliyor");
      clip = await loadClip(ctx, spec.clipAssetId);
    }
    if (clip) {
      const available = clip.durationMs - spec.clipStartMs;
      if (available < 3000) {
        throw new Error(
          `Çekim çok kısa: ${spec.clipStartMs ? "seçilen başlangıçtan sonra " : ""}${(Math.max(0, available) / 1000).toFixed(1)} sn kalıyor, Reels en az 3 sn olmalı.`,
        );
      }
      spec = normalizeSpec({ ...spec, durationMs: Math.min(spec.durationMs, available) }, maxMs);
      if (spec.captions && spec.words.length === 0 && !input.transcript) {
        const t = await transcribeClip(ctx, clip, spec.clipStartMs, spec.durationMs);
        transcriptProvider = t.provider;
        spec = normalizeSpec({ ...spec, words: t.words }, maxMs);
      }
    }
  }

  let audio: { path: string } | { fromClip: true } | null = null;
  let music: { path: string; volume: number } | null = null;
  let voice: Uint8Array | null = null;
  let voiceProvider: string | null = null;
  if (spec.recipe === "narration") {
    const v = await narrationVoice(ctx, spec, maxMs, preparedVoice);
    spec = v.spec;
    audio = { path: v.path };
    voice = v.bytes;
    voiceProvider = v.provider;
    if (spec.audioAssetId) {
      ctx.progress(0.36, "Müzik indiriliyor");
      music = {
        path: (await downloadTo(ctx, spec.audioAssetId, "music", ".m4a")).path,
        volume: 0.16,
      };
    }
  } else if (spec.audioAssetId) {
    ctx.progress(0.36, "Ses kanalı indiriliyor");
    audio = { path: (await downloadTo(ctx, spec.audioAssetId, "music", ".m4a")).path };
  } else if (clip?.hasAudio) {
    audio = { fromClip: true };
  }

  const built = compositionFor(ctx, spec, Boolean(clip));
  const resolver = reelResolver(ctx);
  const rendererInst = ctx.renderer instanceof Renderer ? ctx.renderer : undefined;
  const capturer =
    ctx.seams?.frameCapturer ??
    createPlaywrightReelFrameCapturer(rendererInst ? () => rendererInst.browser() : undefined);

  const outPath = path.join(ctx.workDir, "reel.mp4");
  let frameCount = 0;
  ctx.progress(0.4, "Kareler render ediliyor");
  await encodeReel({
    frames: capturer({
      html: built.html,
      width: 1080,
      height: 1920,
      fps: 30,
      durationMs: built.durationMs,
      transparent: built.transparent,
      resolver,
      signal: ctx.signal,
      onFrameProgress: (done, total) => {
        frameCount = done;
        ctx.progress(0.4 + (done / total) * 0.44, `Kareler render ediliyor (${done}/${total})`);
      },
    }),
    frameFormat: built.transparent ? "png" : "jpeg",
    durationMs: built.durationMs,
    outPath,
    clip: clip ? { path: clip.path, startMs: spec.clipStartMs, loop: false } : null,
    audio,
    music,
    ffmpeg: ctx.ffmpeg,
    signal: ctx.signal,
  });
  const files = await finishRender(ctx, spec, outPath);
  return { spec, ...files, voice, voiceProvider, transcriptProvider, frameCount };
}

function reelResolver(ctx: EngineContext) {
  return combineResolvers(ctx.brand.resolver, createApiAssetPathResolver(ctx.deps.api, ctx.signal));
}

/** The voice-over of a narration spec: the prepared one, or synthesised / reused now. */
async function narrationVoice(
  ctx: EngineContext,
  spec: ReelSpec,
  maxMs: number,
  prepared: PreparedVoice | null,
): Promise<{
  spec: ReelSpec;
  path: string;
  bytes: Uint8Array | null;
  provider: string | null;
  newVoice: boolean;
}> {
  if (prepared) {
    return {
      spec,
      path: prepared.path,
      bytes: prepared.newVoice ? new Uint8Array(await readFile(prepared.path)) : null,
      provider: prepared.newVoice ? prepared.provider : null,
      newVoice: prepared.newVoice,
    };
  }
  const v = await ensureVoice(ctx, spec);
  if (v.spec.durationMs > maxMs) {
    ctx.warnings.push(
      `Seslendirme ${(v.spec.durationMs / 1000).toFixed(1)} sn sürdü; video ${(maxMs / 1000).toFixed(0)} sn'de kesildi. Metni kısaltın.`,
    );
  }
  return {
    spec: normalizeSpec(v.spec, maxMs),
    path: v.path,
    bytes: v.newVoice ? new Uint8Array(await readFile(v.path)) : null,
    provider: v.newVoice ? v.provider : null,
    newVoice: v.newVoice,
  };
}

/** The composition engine's view of the job (A5). */
function composeContext(ctx: EngineContext): ComposeContext {
  return {
    deps: ctx.deps,
    brand: ctx.brand,
    ffmpeg: ctx.ffmpeg,
    workDir: ctx.workDir,
    signal: ctx.signal,
    progress: ctx.progress,
    warnings: ctx.warnings,
    sessions: ctx.seams?.compositionSessions ?? createChromiumCompositionSession(),
    resolver: reelResolver(ctx),
    jobId: ctx.jobId,
    musicSeams: ctx.seams,
  };
}

/**
 * Render a spec that carries an AI composition: voice (+ scenes re-anchored to a new voice),
 * music from the library, ducked mix normalised to −14 LUFS, frames from the locked page.
 * `rendered` is null when the composition does not build any more: the caller renders the
 * template from the returned spec and voice.
 */
async function renderComposedSpec(
  ctx: EngineContext,
  start: ReelSpec,
  maxMs: number,
  input: { preparedVoice?: PreparedVoice | null; preparedMusic?: PreparedMusic | null },
): Promise<{ rendered: RenderedReel | null; spec: ReelSpec; voice: PreparedVoice | null }> {
  let spec = start;
  const comp = spec.composition;
  if (!comp) return { rendered: null, spec, voice: input.preparedVoice ?? null };
  let prepared: PreparedVoice | null = input.preparedVoice ?? null;
  const cctx = composeContext(ctx);
  let voicePath: string | null = null;
  let voice: Uint8Array | null = null;
  let voiceProvider: string | null = null;
  if (spec.recipe === "narration") {
    const v = await narrationVoice(ctx, spec, maxMs, input.preparedVoice ?? null);
    spec = v.spec;
    voicePath = v.path;
    voice = v.bytes;
    voiceProvider = v.provider;
    prepared = { path: v.path, provider: v.provider, newVoice: v.newVoice };
    if (v.newVoice && !input.preparedVoice) {
      // A new voice (edited script): the scenes follow its words again.
      const contentEndMs = spec.durationMs - (spec.cta.trim() ? CTA_MS : 0);
      const anchored = anchorScenesToVoice({
        voiceLines: comp.voiceLines,
        words: spec.words,
        contentEndMs,
      });
      if (anchored && anchored.length === spec.scenes.length) {
        spec = {
          ...spec,
          scenes: spec.scenes.map((s, i) => ({
            ...s,
            durationMs: Math.min(20_000, Math.max(800, anchored[i] ?? s.durationMs)),
          })),
        };
      }
    }
  }
  const music =
    input.preparedMusic !== undefined
      ? input.preparedMusic
      : comp.music
        ? await resolveStoredMusic(cctx, comp.music, spec.durationMs / 1000)
        : null;
  if (!music && comp.music) spec = { ...spec, composition: { ...comp, music: null } };

  ctx.progress(0.48, "Ses karıştırılıyor");
  const mix = await mixReelAudio({
    ffmpeg: ctx.ffmpeg,
    workDir: ctx.workDir,
    durationSec: spec.durationMs / 1000,
    voice: voicePath ? { path: voicePath } : null,
    music: music ? { path: music.path, startSec: music.startSec } : null,
    signal: ctx.signal,
  }).catch((error: unknown) => {
    ctx.signal.throwIfAborted();
    ctx.warnings.push(`Ses karıştırılamadı (${(error as Error).message.slice(0, 120)}).`);
    return null;
  });
  if (mix?.before) {
    ctx.deps.logger.info(
      `reel audio: mix ${loudnessLabel(mix.before)}${mix.after ? ` → ${loudnessLabel(mix.after)}` : ""}${mix.ducked ? " (music ducked under the voice)" : ""}`,
    );
  }
  if (!voicePath && !music && spec.durationMs > 15_000) {
    ctx.warnings.push("15 sn'den uzun ve sessiz: müzik kütüphanesine parça ekleyin.");
  }
  let frameCount = 0;
  let frames: Awaited<ReturnType<typeof renderComposition>>;
  try {
    frames = await renderComposition(cctx, spec, music, (done, total) => {
      frameCount = done;
      ctx.progress(0.5 + (done / total) * 0.36, `Kareler render ediliyor (${done}/${total})`);
    });
  } catch (error) {
    ctx.signal.throwIfAborted();
    ctx.deps.logger.warn(`composition render failed: ${(error as Error).message}`);
    ctx.warnings.push(
      `AI kompozisyonu render edilemedi (${(error as Error).message.slice(0, 140)}); Reels şablonu kullanıldı.`,
    );
    return { rendered: null, spec, voice: prepared };
  }

  const outPath = path.join(ctx.workDir, "reel.mp4");
  await encodeReel({
    frames: frames.frames,
    frameFormat: "jpeg",
    durationMs: spec.durationMs,
    outPath,
    clip: null,
    audio: mix ? { path: mix.path } : null,
    music: null,
    ffmpeg: ctx.ffmpeg,
    signal: ctx.signal,
  });
  if (mix) {
    // Measured, not heard: the loudness of the delivered file.
    const final = await measureLoudness(ctx.ffmpeg, outPath, ctx.signal).catch(() => null);
    if (final && Number.isFinite(final.i)) {
      ctx.deps.logger.info(`reel audio delivered: ${loudnessLabel(final)}`);
      ctx.warnings.push(
        `Ses: ${loudnessLabel(final)}${music ? `, müzik “${music.meta.name}”` : ""}.`,
      );
      for (const issue of loudnessIssues(final)) ctx.warnings.push(`Ses ölçümü: ${issue}.`);
    }
  }
  const files = await finishRender(ctx, spec, outPath);
  return {
    rendered: { spec, ...files, voice, voiceProvider, transcriptProvider: null, frameCount },
    spec,
    voice: prepared,
  };
}

/** Cover JPEG from the encoded video, and the MP4 bytes. */
async function finishRender(
  ctx: EngineContext,
  spec: ReelSpec,
  outPath: string,
): Promise<{ mp4: Uint8Array; cover: Uint8Array }> {
  ctx.progress(0.86, "Kapak karesi alınıyor");
  const coverRaw = path.join(ctx.workDir, "cover-raw.jpg");
  await extractFrameJpeg({
    ffmpeg: ctx.ffmpeg,
    videoPath: outPath,
    atMs: defaultCoverMs(spec),
    outPath: coverRaw,
    signal: ctx.signal,
  });
  try {
    const mp4 = new Uint8Array(await readFile(outPath));
    const cover = new Uint8Array(
      await sharp(await readFile(coverRaw))
        .toColorspace("srgb")
        .jpeg({ quality: 90, mozjpeg: true })
        .toBuffer(),
    );
    return { mp4, cover };
  } catch (error) {
    if (ctx.seams?.ffmpeg) {
      // Fake ffmpeg in unit tests writes nothing.
      return {
        mp4: new TextEncoder().encode("FAKE_MP4"),
        cover: new TextEncoder().encode("FAKE_JPEG"),
      };
    }
    throw error;
  }
}

async function withEngine<T>(
  deps: AgentDeps,
  options: {
    jobId: string;
    seams: ReelEngineTestSeams | undefined;
    renderer: unknown;
    brandId: string;
    brandProfileVersion?: number | undefined;
    /** The reel (its caption follows the brand's caption voice, I5). */
    contentId?: string | undefined;
    signal: AbortSignal;
    progress: Progress;
  },
  fn: (ctx: EngineContext) => Promise<T>,
): Promise<T> {
  const ffmpeg = resolveReelFfmpeg(deps, options.seams);
  options.progress(0.04, "Marka profili okunuyor");
  const brand = await loadBrandContext({
    api: deps.api,
    brandId: options.brandId,
    profileVersion: options.brandProfileVersion,
    cacheDir: path.join(deps.stateDir, "cache", "assets"),
    fonts: deps.brandFonts,
    signal: options.signal,
    contentId: options.contentId,
  });
  const workDir = await mkdtemp(path.join(tmpdir(), "studio-reel-"));
  try {
    return await fn({
      deps,
      jobId: options.jobId,
      seams: options.seams,
      renderer: options.renderer,
      ffmpeg,
      brand,
      workDir,
      signal: options.signal,
      progress: options.progress,
      warnings: [],
    });
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Upload MP4, cover (and a new voice track); store the reel version. */
async function storeReel(
  ctx: EngineContext,
  input: {
    content: Content;
    jobId: string;
    rendered: RenderedReel;
    origin: "generated" | "manual_edit" | "ai_edit";
    note: string;
  },
) {
  const { deps, signal } = ctx;
  const init = { signal };
  const r = input.rendered;
  ctx.progress(0.9, "Video ve kapak yükleniyor");
  const base = slug(input.content.title || ctx.brand.brand.name);
  let spec = r.spec;
  if (r.voice) {
    const voiceAsset = await deps.api.client.assets.upload(
      {
        brandId: input.content.brandId,
        kind: "audio",
        source: "generated",
        durationMs: spec.durationMs,
        file: new Blob([r.voice.slice()], { type: "audio/mp4" }),
        filename: `${base}-seslendirme.m4a`,
      },
      init,
    );
    spec = { ...spec, voiceAssetId: voiceAsset.id };
  }
  const video = await deps.api.client.assets.upload(
    {
      brandId: input.content.brandId,
      kind: "video",
      source: "generated",
      width: 1080,
      height: 1920,
      durationMs: spec.durationMs,
      file: new Blob([r.mp4.slice()], { type: "video/mp4" }),
      filename: `${base}.mp4`,
    },
    init,
  );
  const cover = await deps.api.client.assets.upload(
    {
      brandId: input.content.brandId,
      kind: "image",
      source: "generated",
      width: 1080,
      height: 1920,
      file: new Blob([r.cover.slice()], { type: "image/jpeg" }),
      filename: `${base}-kapak.jpg`,
    },
    init,
  );
  ctx.progress(0.96, "Sürüm kaydediliyor");
  const html = buildReelVersionSlideHtml({
    spec,
    videoAssetId: video.id,
    coverAssetId: cover.id,
    language: ctx.brand.brand.defaultLanguage,
  });
  const version = await deps.api.client.contents.versions.create(
    input.content.id,
    {
      origin: input.origin,
      slides: [{ html, width: 1080, height: 1920 }],
      note: input.note.slice(0, 2000),
      jobId: input.jobId,
      renderedAssetIds: [cover.id],
    },
    init,
  );
  if (version.version && input.content.status === "draft" && input.origin === "generated") {
    await deps.api.client.contents
      .transition(input.content.id, "in_review", init)
      .catch(() => undefined);
  }
  return { version, videoAssetId: video.id, coverAssetId: cover.id, spec };
}

function reelNote(
  head: string,
  ctx: EngineContext,
  spec: ReelSpec,
  platforms: readonly Platform[],
  extra: string[] = [],
): string {
  const issues = reelDurationIssues(spec.durationMs, platforms).map((i) => i.message);
  return [
    `${head} (${recipeLabel(spec.recipe)}, ${(spec.durationMs / 1000).toFixed(1)} sn, ${ctx.brand.label}).`,
    ...extra,
    ...ctx.warnings,
    ...issues,
  ]
    .filter(Boolean)
    .join(" ");
}

export function recipeLabel(recipe: ReelRecipe): string {
  return recipe === "motion_graphics"
    ? "hareketli grafik"
    : recipe === "footage_edit"
      ? "çekim kurgusu"
      : "seslendirmeli";
}

// --- planning -----------------------------------------------------------------------------

function plannerSystem(brand: BrandContext, recipe: ReelRecipe, targetSec: number): string {
  const guide =
    recipe === "motion_graphics"
      ? `Hareketli grafik: 3-5 sahne, ilk sahnenin headline'ı kanca ile aynı fikri taşır; her sahne 1,8-3,5 sn; toplam ~${targetSec} sn. narrationScript ve overlays boş.`
      : recipe === "narration"
        ? `Seslendirmeli: narrationScript doğal, akıcı Türkçe; ~${Math.round(targetSec * 2.3)} kelime (saniyede ~2,3 kelime, toplam ~${targetSec} sn). 2-4 sahne headline'ı görsel alanda sırayla görünür. overlays boş.`
        : `Çekim kurgusu: kullanıcının çekimi arka planda oynar. overlays: çekimin süresi içinde (0-${targetSec * 1000} ms) 2-5 kısa metin katmanı (en fazla 9 kelime), konuşma dökümü varsa onunla uyumlu; ilk 2,4 sn kanca içindir, overlays 2400 ms'den sonra başlar. scenes boş olabilir.`;
  return `Sen Studio'nun Reels yönetmeni ve Türkçe metin yazarısın.
Marka: ${brand.brand.name} (dil: ${brand.brand.defaultLanguage}).
Ses tonu (VOICE): ${brand.voice.slice(0, 2000)}
Tasarım kuralları: ${brand.designRules.slice(0, 1200)}
İzinli rakamlar (FACTS.allowedNumbers): ${JSON.stringify(brand.allowedNumbers)}
Kurallar:
- Yalnızca izinli rakamları ve marka gerçeklerini kullan; iddia uydurma.
- 1080x1920 dikey video; ekranda kısa, güçlü, okunur cümleler.
- ${guide}
- durationSec alanına toplam süreyi yaz.`;
}

async function callPlanner(
  deps: AgentDeps,
  input: {
    jobId: string;
    label: string;
    system: string;
    prompt: string;
    requestedModel?: string | undefined;
    requestedEffort?: string | undefined;
    signal: AbortSignal;
  },
): Promise<{ plan: ReelPlan; provider: "claude" | "gemini"; model: string | null }> {
  const route = resolveStructuredRoute({
    requestedModel: input.requestedModel,
    requestedEffort: input.requestedEffort,
    // Planning is the film's foundation: high effort (A5; was `low`).
    defaultEffort: reelEffort(deps, "storyboard"),
    // The design model, like the composition engine and the design engines (was Flash).
    defaultGeminiAlias: DESIGN_GEMINI_ALIAS,
    settings: deps.settings,
    claudeHealth: deps.health(),
    limitChoice: deps.aiPolicy?.limitChoice(),
  });
  const res = await callStructuredAi({
    label: input.label,
    system: input.system,
    content: [{ type: "text", text: input.prompt }],
    schema: REEL_PLAN_JSON_SCHEMA,
    route,
    gate: deps.gate,
    settings: deps.settings,
    timeoutMs: deps.settings.claudeTimeoutMs,
    signal: input.signal,
    ...(deps.geminiFetch ? { geminiFetch: deps.geminiFetch } : {}),
    onGeminiUsage: geminiUsageSink(deps.aiUsage, { kind: "reel", jobId: input.jobId }),
  });
  const parsed = ReelPlanSchema.safeParse(res.output);
  if (!parsed.success) throw new Error("Model geçerli bir Reels planı döndürmedi.");
  return { plan: parsed.data, provider: res.provider, model: res.model };
}

function aiAvailable(deps: AgentDeps): boolean {
  const h = deps.health().state;
  return h === "ok" || h === "limited" || hasGeminiApiKey(deps.settings);
}

// --- jobs ---------------------------------------------------------------------------------

export interface GenerateReelInput {
  deps: AgentDeps;
  renderer?: unknown;
  seams?: ReelEngineTestSeams;
  jobId: string;
  brandId: string;
  content: Content;
  title: string;
  brief: string;
  instructions?: string | null;
  platforms?: readonly Platform[];
  requestedModel?: string | undefined;
  requestedEffort?: string | undefined;
  options?: ReelGenerateOptions;
  /** "Neyi değiştireyim?": revise this version's spec with `instructions`. */
  baseVersion?: number | undefined;
  /** Image named with @alias in the brief (uploaded asset id). */
  heroAssetId?: string | undefined;
  brandProfileVersion?: number | undefined;
  signal: AbortSignal;
  progress: Progress;
}

export interface GenerateReelOutput extends Record<string, unknown> {
  contentId: string;
  version: number;
  versionId: string;
  contentHash: string;
  recipe: ReelRecipe;
  durationMs: number;
  videoAssetId: string;
  coverAssetId: string;
  renderedAssetIds: string[];
  provider: "claude" | "gemini" | "template" | "spec";
  model: string | null;
  warnings: string[];
}

export async function generateAndRenderReel(input: GenerateReelInput): Promise<GenerateReelOutput> {
  const { deps, signal } = input;
  const platforms: readonly Platform[] = input.platforms?.length
    ? input.platforms
    : input.content.targetPlatforms.length
      ? input.content.targetPlatforms
      : ["instagram"];
  const opts = input.options ?? {};

  return withEngine(
    deps,
    {
      jobId: input.jobId,
      seams: input.seams,
      renderer: input.renderer,
      brandId: input.brandId,
      brandProfileVersion: input.brandProfileVersion,
      contentId: input.content.id,
      signal,
      progress: input.progress,
    },
    async (ctx) => {
      const instruction = input.instructions?.trim() ?? "";

      // "Neyi değiştireyim?" on an existing reel.
      if (input.baseVersion !== undefined && instruction) {
        const base = await deps.api.client.contents.versions.get(
          input.content.id,
          input.baseVersion,
          { signal },
        );
        const baseSpec = extractReelVersionAssets(base).spec;
        if (!baseSpec) {
          throw new Error("Bu Reels sürümü düzenlenebilir bilgi taşımıyor; yeniden üretin.");
        }
        if (!aiAvailable(deps)) {
          throw new Error(
            '"Neyi değiştireyim?" için Claude ya da Gemini gerekiyor. Metinleri ve süreleri Reels düzenleyicisinden elle değiştirebilirsiniz.',
          );
        }
        input.progress(0.2, "Değişiklik uygulanıyor");
        const planned = await callPlanner(deps, {
          jobId: input.jobId,
          label: `reel-edit-${input.content.id.slice(-8)}`,
          system: plannerSystem(ctx.brand, baseSpec.recipe, Math.round(baseSpec.durationMs / 1000)),
          prompt: [
            "Mevcut Reels planı (JSON):",
            JSON.stringify(specToPlan(baseSpec)),
            `İstenen değişiklik: ${instruction}`,
            "Yalnızca istenen değişikliği yap; geri kalan her şeyi (sıra, süreler, metinler) koru. Aynı şemada tam planı döndür.",
          ].join("\n"),
          requestedModel: input.requestedModel,
          requestedEffort: input.requestedEffort,
          signal,
        });
        const revised = planToSpec(planned.plan, baseSpec.recipe, {
          clipAssetId: baseSpec.clipAssetId,
          clipStartMs: baseSpec.clipStartMs,
          audioAssetId: baseSpec.audioAssetId,
          heroAssetId: baseSpec.heroAssetId,
          voice: baseSpec.voice,
          captions: baseSpec.captions,
          coverAtMs: baseSpec.coverAtMs,
        });
        const sameScript = revised.narrationScript.trim() === baseSpec.narrationScript.trim();
        // The AI composition stays when the scenes it was written for stay (texts re-bind).
        const keepsComposition =
          Boolean(baseSpec.composition) && revised.scenes.length === baseSpec.scenes.length;
        if (baseSpec.composition && !keepsComposition) {
          ctx.warnings.push(
            "Sahne sayısı değişti: AI kompozisyonu yerine Reels şablonu kullanıldı. Yeni bir kompozisyon için Reels'i yeniden üretin.",
          );
        }
        const next: ReelSpec = {
          ...revised,
          composition: keepsComposition ? (baseSpec.composition ?? null) : null,
          // Footage keeps its transcript; narration keeps its voice when the script is unchanged.
          words: baseSpec.recipe === "footage_edit" || sameScript ? baseSpec.words : [],
          voiceAssetId: sameScript ? baseSpec.voiceAssetId : null,
          durationMs:
            baseSpec.recipe === "footage_edit"
              ? clampReelDurationMs(revised.durationMs || baseSpec.durationMs, platforms)
              : revised.durationMs,
        };
        const rendered = await renderSpec(ctx, { spec: next, platforms });
        const stored = await storeReel(ctx, {
          content: input.content,
          jobId: input.jobId,
          rendered,
          origin: "ai_edit",
          note: reelNote(
            `AI düzenleme (s${base.version} üzerine): ${instruction.slice(0, 300)}`,
            ctx,
            rendered.spec,
            platforms,
          ),
        });
        if (planned.plan.caption && planned.plan.caption !== input.content.caption) {
          await deps.api.client.contents
            .update(
              input.content.id,
              { caption: planned.plan.caption.slice(0, 10_000) },
              { signal },
            )
            .catch(() => undefined);
        }
        input.progress(1, "Tamamlandı");
        return output(
          input.content.id,
          stored,
          rendered,
          planned.provider,
          planned.model,
          ctx.warnings,
          input.baseVersion,
        );
      }

      // A ready spec (tests, chat tool, duplicates): render as is.
      if (opts.spec) {
        const spec = ReelSpec.parse(opts.spec);
        const rendered = await renderSpec(ctx, { spec, platforms });
        const stored = await storeReel(ctx, {
          content: input.content,
          jobId: input.jobId,
          rendered,
          origin: "generated",
          note: reelNote("Reels üretildi", ctx, rendered.spec, platforms),
        });
        input.progress(1, "Tamamlandı");
        return output(input.content.id, stored, rendered, "spec", null, ctx.warnings);
      }

      const clipAssetId = opts.clipAssetId;
      const recipe = inferReelRecipe({
        explicitRecipe: opts.recipe,
        hasVideoClip: Boolean(clipAssetId),
        brief: input.brief,
        instructions: instruction,
      });
      if (recipe === "footage_edit" && !clipAssetId) {
        ctx.warnings.push(
          "Çekim kurgusu için video verilmedi; arka planda marka görseli kullanıldı.",
        );
      }
      let clip: ClipInfo | null = null;
      let transcript: TranscriptionResult | null = null;
      let targetMs = clampReelDurationMs(
        (opts.durationSec ?? (recipe === "narration" ? 15 : 9)) * 1000,
        platforms,
      );
      if (recipe === "footage_edit" && clipAssetId) {
        input.progress(0.08, "Çekim indiriliyor");
        clip = await loadClip(ctx, clipAssetId);
        targetMs = Math.min(
          clampReelDurationMs(
            (opts.durationSec ?? Math.min(clip.durationMs, 30_000) / 1000) * 1000,
            platforms,
          ),
          clip.durationMs,
        );
        transcript = await transcribeClip(ctx, clip, 0, targetMs);
      }

      // A5: the model plans a storyboard and writes the composition itself.
      if (composeEngineEnabled(deps) && composeSupports(recipe) && aiAvailable(deps)) {
        try {
          const composed = await composeNewReel(composeContext(ctx), {
            recipe: recipe as "motion_graphics" | "narration",
            title: input.title,
            brief: input.brief,
            ...(instruction ? { instruction } : {}),
            contentId: input.content.id,
            targetMs:
              opts.durationSec !== undefined
                ? targetMs
                : clampReelDurationMs((recipe === "narration" ? 15 : 12) * 1000, platforms),
            maxMs: maxReelDurationMs(platforms),
            base: {
              audioAssetId: opts.audioAssetId ?? null,
              heroAssetId: opts.heroAssetId ?? input.heroAssetId ?? null,
              voice: opts.voice ?? null,
            },
            musicAllowed: opts.music !== false,
            requestedModel: input.requestedModel,
            requestedEffort: input.requestedEffort,
            ensureVoice: (spec) => ensureVoice(ctx, spec),
          });
          const rendered = await renderSpec(ctx, {
            spec: composed.spec,
            platforms,
            preparedVoice: composed.voice,
            preparedMusic: composed.music,
          });
          const stored = await storeReel(ctx, {
            content: input.content,
            jobId: input.jobId,
            rendered,
            origin: "generated",
            note: reelNote("Reels üretildi", ctx, rendered.spec, platforms, [
              `Hikâye ve kompozisyon: ${composed.provider === "gemini" ? "Gemini" : "Claude"}.`,
              ...composed.summary,
            ]),
          });
          if (composed.caption && !input.content.caption) {
            await deps.api.client.contents
              .update(input.content.id, { caption: composed.caption.slice(0, 10_000) }, { signal })
              .catch(() => undefined);
          }
          input.progress(1, "Tamamlandı");
          return output(
            input.content.id,
            stored,
            rendered,
            composed.provider,
            composed.model,
            ctx.warnings,
          );
        } catch (error) {
          signal.throwIfAborted();
          if (!(error instanceof StoryboardError)) throw error;
          deps.logger.warn(`reel storyboard failed, using the simple plan: ${error.message}`);
          ctx.warnings.push(
            `Hikâye taslağı alınamadı (${error.message.slice(0, 160)}); basit plan ve şablon kullanıldı.`,
          );
        }
      }

      input.progress(0.2, "Reels senaryosu yazılıyor");
      let plan: ReelPlan;
      let provider: GenerateReelOutput["provider"] = "template";
      let model: string | null = null;
      const fallback = () =>
        buildFallbackPlan({
          recipe,
          title: input.title,
          brief: input.brief,
          brandName: ctx.brand.brand.name,
          ...(transcript?.text ? { transcriptText: transcript.text } : {}),
          durationSec: targetMs / 1000,
        });
      if (aiAvailable(deps)) {
        try {
          const planned = await callPlanner(deps, {
            jobId: input.jobId,
            label: `reel-${input.content.id.slice(-8)}`,
            system: plannerSystem(ctx.brand, recipe, Math.round(targetMs / 1000)),
            prompt: [
              `Başlık: ${input.title}`,
              `Tarif: ${recipe}`,
              `Brief: ${input.brief || input.title}`,
              instruction ? `Ek yönerge: ${instruction}` : "",
              clip ? `Çekimin kullanılacak süresi: ${(targetMs / 1000).toFixed(1)} sn` : "",
              transcript?.segments.length
                ? `Çekimdeki konuşma (zaman damgalı): ${JSON.stringify(transcript.segments.slice(0, 60))}`
                : "",
              "JSON şemasına tam uyan Reels planını döndür.",
            ]
              .filter(Boolean)
              .join("\n"),
            requestedModel: input.requestedModel,
            requestedEffort: input.requestedEffort,
            signal,
          });
          plan = planned.plan;
          provider = planned.provider;
          model = planned.model;
        } catch (error) {
          signal.throwIfAborted();
          deps.logger.warn(`reel planning failed, using the template: ${(error as Error).message}`);
          ctx.warnings.push(
            `AI senaryosu alınamadı (${(error as Error).message.slice(0, 160)}); basit şablon kullanıldı.`,
          );
          plan = fallback();
        }
      } else {
        ctx.warnings.push("Claude/Gemini kullanılamadığı için basit şablon senaryo kullanıldı.");
        plan = fallback();
      }

      const spec = planToSpec(plan, recipe, {
        clipAssetId: clipAssetId ?? null,
        audioAssetId: opts.audioAssetId ?? null,
        heroAssetId: opts.heroAssetId ?? input.heroAssetId ?? null,
        voice: opts.voice ?? null,
        words: transcript?.words ?? [],
        ...(recipe === "footage_edit" ? { durationMs: targetMs } : {}),
      });
      const rendered = await renderSpec(ctx, { spec, platforms, clip, transcript });
      const stored = await storeReel(ctx, {
        content: input.content,
        jobId: input.jobId,
        rendered,
        origin: "generated",
        note: reelNote(
          "Reels üretildi",
          ctx,
          rendered.spec,
          platforms,
          provider === "template"
            ? []
            : [`Senaryo: ${provider === "gemini" ? "Gemini" : "Claude"}.`],
        ),
      });
      if (plan.caption && !input.content.caption) {
        await deps.api.client.contents
          .update(input.content.id, { caption: plan.caption.slice(0, 10_000) }, { signal })
          .catch(() => undefined);
      }
      input.progress(1, "Tamamlandı");
      return output(input.content.id, stored, rendered, provider, model, ctx.warnings);
    },
  );
}

function specToPlan(spec: ReelSpec): ReelPlan {
  return {
    hook: spec.hook || " ",
    scenes: spec.scenes.map((s) => ({
      eyebrow: s.eyebrow,
      headline: s.headline,
      subhead: s.subhead,
      durationSec: s.durationMs / 1000,
    })),
    narrationScript: spec.narrationScript,
    overlays: spec.overlays.map((o) => ({ startMs: o.startMs, endMs: o.endMs, caption: o.text })),
    cta: spec.cta,
    caption: "",
    durationSec: spec.durationMs / 1000,
  };
}

function output(
  contentId: string,
  stored: Awaited<ReturnType<typeof storeReel>>,
  rendered: RenderedReel,
  provider: GenerateReelOutput["provider"],
  model: string | null,
  warnings: string[],
  baseVersion?: number,
): GenerateReelOutput {
  return {
    contentId,
    ...(baseVersion !== undefined ? { baseVersion, revised: true } : {}),
    version: stored.version.version,
    versionId: stored.version.id,
    contentHash: stored.version.contentHash,
    recipe: stored.spec.recipe,
    durationMs: stored.spec.durationMs,
    videoAssetId: stored.videoAssetId,
    coverAssetId: stored.coverAssetId,
    renderedAssetIds: [stored.coverAssetId],
    frames: rendered.frameCount,
    bytes: rendered.mp4.byteLength,
    voice: rendered.voiceProvider,
    transcript: rendered.transcriptProvider,
    provider,
    model,
    warnings,
  };
}

/** Apply editor changes to a spec (arrays replace; a changed script drops the old voice). */
export function applyReelPatch(spec: ReelSpec, patch: ReelSpecPatch): ReelSpec {
  const next: ReelSpec = {
    ...spec,
    ...(patch.hook !== undefined ? { hook: patch.hook } : {}),
    ...(patch.cta !== undefined ? { cta: patch.cta } : {}),
    ...(patch.scenes !== undefined
      ? {
          // An editor that does not know scene pictures (older apps) keeps them by position.
          scenes: patch.scenes.map((s, i) =>
            s.imageAssetId === undefined && spec.scenes[i]?.imageAssetId
              ? { ...s, imageAssetId: spec.scenes[i]?.imageAssetId ?? null }
              : s,
          ),
        }
      : {}),
    ...(patch.overlays !== undefined ? { overlays: patch.overlays } : {}),
    ...(patch.captions !== undefined ? { captions: patch.captions } : {}),
    ...(patch.durationMs !== undefined ? { durationMs: patch.durationMs } : {}),
    ...(patch.coverAtMs !== undefined ? { coverAtMs: patch.coverAtMs } : {}),
    ...(patch.voice !== undefined ? { voice: patch.voice } : {}),
  };
  // "Müziği kapat": no bed (a library track is resolved by `applyMusicChange`).
  if (patch.music && patch.music.trackId === null) {
    next.audioAssetId = null;
    if (next.composition) next.composition = { ...next.composition, music: null };
  }
  const scriptChanged =
    patch.narrationScript !== undefined &&
    patch.narrationScript.trim() !== spec.narrationScript.trim();
  const voiceChanged = patch.voice !== undefined && patch.voice !== spec.voice;
  if (scriptChanged || voiceChanged) {
    next.narrationScript = patch.narrationScript ?? spec.narrationScript;
    if (spec.recipe === "narration") {
      next.words = [];
      next.voiceAssetId = null;
    }
  }
  return next;
}

/**
 * `content.render` on a reel: re-render the version's spec (with `patch` applied) and store it
 * as a new `manual_edit` version. No AI call.
 */
export async function renderExistingReelVersion(input: {
  deps: AgentDeps;
  renderer?: unknown;
  seams?: ReelEngineTestSeams;
  jobId: string;
  brandId: string;
  content: Content;
  version: ContentVersion;
  patch?: ReelSpecPatch | undefined;
  note?: string | undefined;
  signal: AbortSignal;
  progress: Progress;
}): Promise<Record<string, unknown>> {
  const baseSpec = extractReelVersionAssets(input.version).spec;
  if (!baseSpec) {
    throw new Error(
      'Bu Reels sürümü düzenlenebilir bilgi taşımıyor (eski biçim). "Neyi değiştireyim?" ya da yeniden üret ile yeni bir sürüm oluşturun.',
    );
  }
  const platforms: readonly Platform[] = input.content.targetPlatforms.length
    ? input.content.targetPlatforms
    : ["instagram"];
  const spec = input.patch ? applyReelPatch(baseSpec, input.patch) : baseSpec;
  return withEngine(
    input.deps,
    {
      jobId: input.jobId,
      seams: input.seams,
      renderer: input.renderer,
      brandId: input.brandId,
      contentId: input.content.id,
      signal: input.signal,
      progress: input.progress,
    },
    async (ctx) => {
      let next = spec;
      let preparedMusic: PreparedMusic | null | undefined;
      const trackId = input.patch?.music?.trackId;
      if (trackId) {
        const changed = await applyMusicChange(ctx, spec, trackId, input.content.brandId);
        next = changed.spec;
        preparedMusic = changed.music;
      } else if (input.patch?.music && trackId === null) {
        preparedMusic = null;
      }
      const rendered = await renderSpec(ctx, {
        spec: next,
        platforms,
        ...(preparedMusic !== undefined ? { preparedMusic } : {}),
      });
      const changes = input.patch ? describePatch(input.patch) : "yeniden render";
      const stored = await storeReel(ctx, {
        content: input.content,
        jobId: input.jobId,
        rendered,
        origin: "manual_edit",
        note:
          input.note ??
          reelNote(
            `Reels düzenlendi (s${input.version.version} üzerine: ${changes})`,
            ctx,
            rendered.spec,
            platforms,
          ),
      });
      input.progress(1, "Tamamlandı");
      return {
        contentId: input.content.id,
        baseVersion: input.version.version,
        version: stored.version.version,
        versionId: stored.version.id,
        contentHash: stored.version.contentHash,
        renderedAssetIds: [stored.coverAssetId],
        videoAssetId: stored.videoAssetId,
        coverAssetId: stored.coverAssetId,
        durationMs: stored.spec.durationMs,
        recipe: stored.spec.recipe,
        frames: rendered.frameCount,
        bytes: rendered.mp4.byteLength,
        voice: rendered.voiceProvider,
        warnings: ctx.warnings,
      };
    },
  );
}

function describePatch(patch: ReelSpecPatch): string {
  const parts: string[] = [];
  if (patch.hook !== undefined) parts.push("kanca");
  if (patch.scenes !== undefined) parts.push("sahneler");
  if (patch.overlays !== undefined) parts.push("metin katmanları");
  if (patch.narrationScript !== undefined) parts.push("seslendirme metni");
  if (patch.cta !== undefined) parts.push("kapanış");
  if (patch.durationMs !== undefined) parts.push("süre");
  if (patch.captions !== undefined) parts.push(patch.captions ? "altyazı açık" : "altyazı kapalı");
  if (patch.coverAtMs !== undefined) parts.push("kapak karesi");
  if (patch.voice !== undefined) parts.push("ses");
  if (patch.music !== undefined)
    parts.push(patch.music.trackId === null ? "müzik kapalı" : "müzik değişti");
  return parts.join(", ") || "yeniden render";
}

/**
 * "Müziği değiştir": the library track becomes the reel's bed (`audioAssetId`, and the AI
 * composition's measured `music` with its entry bar). Only a general track or the brand's own
 * (the API checked it when the job was made; checked again here).
 */
async function applyMusicChange(
  ctx: EngineContext,
  spec: ReelSpec,
  trackId: string,
  brandId: string,
): Promise<{ spec: ReelSpec; music: PreparedMusic | undefined }> {
  let track: Awaited<ReturnType<StudioApi["client"]["workerMusic"]["get"]>>;
  try {
    track = await ctx.deps.api.client.workerMusic.get(trackId, { signal: ctx.signal });
  } catch (error) {
    ctx.signal.throwIfAborted();
    throw new Error(
      `Seçilen müzik parçası bulunamadı; kütüphaneden kaldırılmış olabilir (${(error as Error).message.slice(0, 120)}).`,
    );
  }
  if (track.brandId !== null && track.brandId !== brandId) {
    throw new Error("Seçilen müzik parçası başka bir markanın; bu Reels'te kullanılamaz.");
  }
  ctx.progress(0.06, "Müzik hazırlanıyor");
  const next: ReelSpec = { ...spec, audioAssetId: track.assetId };
  if (!next.composition) return { spec: next, music: undefined };
  const music = await prepareTrack(
    composeContext(ctx),
    libraryCandidate(track),
    next.durationMs / 1000,
  );
  ctx.warnings.push(`Müzik değiştirildi: “${track.title}”.`);
  return { spec: { ...next, composition: { ...next.composition, music: music.meta } }, music };
}
