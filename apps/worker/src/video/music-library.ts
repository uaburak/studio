/**
 * The worker's side of the cloud music library (contract music.ts):
 *
 * - `music.analyze`: a new track's length and BPM, measured with the reels' own beat code
 *   (ffmpeg decode → `analyzeBeats`), stored with `PUT /api/worker/music/tracks/{id}/analysis`;
 * - `music.generate` (and a reel whose library has nothing, while generation is on): a track
 *   from ElevenLabs Music — budget reserved first (`AiPolicy`, the brand's cap included), spend
 *   recorded after — uploaded as the brand's media, measured, and added to the library.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ApiError,
  ELEVENLABS_MUSIC_PRICING_CHECKED_AT,
  elevenLabsMusicCostUsd,
  type MusicTrack as LibraryTrack,
  MusicAnalyzePayload,
  MusicGeneratePayload,
  type MusicTempo,
  parseMoods,
} from "@studio/contract";
import type { AgentDeps } from "../agent.ts";
import { defineHandler, type JobContext } from "../registry.ts";
import {
  buildToolEnv,
  createNodeFfmpegRunner,
  type FfmpegRunner,
  resolveFfmpegBin,
} from "./ffmpeg.ts";
import { cachedTrackFile, libraryCandidate, measureTrack, type TrackMeasurement } from "./music.ts";
import {
  ELEVENLABS_MUSIC_MODEL,
  type GeneratedMusic,
  generateElevenLabsMusic,
  MusicGenerationError,
} from "./music-generate.ts";

/** Test seams of the music work (the reels' `ReelEngineTestSeams` carries the same fields). */
export interface MusicSeams {
  ffmpeg?: FfmpegRunner;
  /** ElevenLabs Music requests (tests: a local fake server's fetch). */
  musicFetch?: typeof globalThis.fetch;
  /** Tests: the fake server instead of https://api.elevenlabs.io. */
  elevenLabsBaseUrl?: string;
}

export interface MusicJobDeps extends AgentDeps {
  reelSeams?: MusicSeams;
}

/** The ElevenLabs key (`.env` / the environment), or undefined. */
export function elevenLabsKey(deps: Pick<AgentDeps, "settings">): string | undefined {
  const key =
    deps.settings.parentEnv.ELEVENLABS_API_KEY?.trim() || deps.settings.elevenLabsApiKey?.trim();
  return key || undefined;
}

export const NO_ELEVENLABS_KEY =
  "Müzik üretilemiyor: bu worker'da ElevenLabs anahtarı (ELEVENLABS_API_KEY) tanımlı değil.";

/** ffmpeg when this worker has it (null: measuring is skipped, not failed). */
export function ffmpegOrNull(deps: MusicJobDeps): FfmpegRunner | null {
  if (deps.reelSeams?.ffmpeg) return deps.reelSeams.ffmpeg;
  const bin = resolveFfmpegBin({
    ...deps.settings.parentEnv,
    ...(deps.settings.ffmpegBin ? { STUDIO_FFMPEG_BIN: deps.settings.ffmpegBin } : {}),
  });
  return bin ? createNodeFfmpegRunner(bin, buildToolEnv(deps.settings.parentEnv)) : null;
}

/** Measure a file on disk; null when ffmpeg is missing or the file cannot be decoded. */
async function measureOrNull(
  deps: MusicJobDeps,
  file: string,
  signal: AbortSignal,
  given?: FfmpegRunner | null,
): Promise<TrackMeasurement | null> {
  const ffmpeg = given ?? ffmpegOrNull(deps);
  if (!ffmpeg) return null;
  try {
    return await measureTrack(ffmpeg, file, signal);
  } catch (error) {
    signal.throwIfAborted();
    deps.logger.warn(`music: measuring failed: ${(error as Error).message}`);
    return null;
  }
}

function slug(text: string): string {
  return (
    text
      .toLocaleLowerCase("tr")
      .replace(/[çğıöşü]/g, (c) => ({ ç: "c", ğ: "g", ı: "i", ö: "o", ş: "s", ü: "u" })[c] ?? c)
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "muzik"
  );
}

const TEMPO_TR: Record<MusicTempo, string> = { slow: "yavaş", medium: "orta", fast: "hızlı" };

/** "Sıcak akustik (orta tempo)". */
export function generatedTitle(mood: string, tempo: MusicTempo): string {
  const m = mood.replace(/\s+/g, " ").trim().slice(0, 80);
  const head = m ? m.charAt(0).toLocaleUpperCase("tr") + m.slice(1) : "Üretilen parça";
  return `${head} (${TEMPO_TR[tempo]} tempo)`.slice(0, 120);
}

export interface GenerateTrackInput {
  jobId: string;
  /** null = the general library. */
  trackBrandId: string | null;
  /** The brand whose media holds the file. */
  assetBrandId: string;
  mood: string;
  tempo: MusicTempo;
  durationSec: number;
  title?: string | undefined;
  signal: AbortSignal;
  progress?: (value: number, message: string) => void;
  /** The reel's ffmpeg (else this worker's, if any). */
  ffmpeg?: FfmpegRunner | null;
}

export interface GeneratedTrack {
  track: LibraryTrack;
  /** The MP3 on disk (the caller's work dir; removed by the caller). */
  file: string;
  generated: GeneratedMusic;
}

/**
 * Make a track with ElevenLabs Music and add it to the library. Throws `BudgetExceededError`
 * when the budget or the brand's cap stops it, `MusicGenerationError` when ElevenLabs refuses,
 * an Error with NO_ELEVENLABS_KEY without a key. `workDir` receives the MP3.
 */
export async function generateLibraryTrack(
  deps: MusicJobDeps,
  input: GenerateTrackInput,
  workDir: string,
): Promise<GeneratedTrack> {
  const apiKey = elevenLabsKey(deps);
  if (!apiKey) throw new Error(NO_ELEVENLABS_KEY);
  const model = ELEVENLABS_MUSIC_MODEL;
  const estimate = elevenLabsMusicCostUsd(model, input.durationSec) ?? 0.15;
  // Paid: the month's budget and the job's brand cap ("bütçe dolunca dur", BRAND CAP).
  const release = deps.aiUsage
    ? await deps.aiUsage.reserveBudget(Math.max(0.001, estimate), { jobId: input.jobId })
    : undefined;
  input.progress?.(0.2, "Müzik üretiliyor (ElevenLabs)");
  let generated: GeneratedMusic;
  try {
    generated = await generateElevenLabsMusic({
      apiKey,
      request: { mood: input.mood, tempo: input.tempo, durationSec: input.durationSec },
      model,
      signal: input.signal,
      ...(deps.reelSeams?.musicFetch ? { fetch: deps.reelSeams.musicFetch } : {}),
      ...(deps.reelSeams?.elevenLabsBaseUrl ? { baseUrl: deps.reelSeams.elevenLabsBaseUrl } : {}),
    });
  } finally {
    release?.();
  }
  deps.aiUsage?.elevenLabsMusic(
    { model: generated.model, seconds: generated.durationMs / 1000 },
    { kind: "music", jobId: input.jobId },
  );

  const title = input.title?.trim() || generatedTitle(input.mood, input.tempo);
  const file = path.join(workDir, `${slug(title)}.mp3`);
  await writeFile(file, generated.bytes);
  input.progress?.(0.6, "Parçanın temposu ölçülüyor");
  const measured = await measureOrNull(deps, file, input.signal, input.ffmpeg);
  const durationMs = measured?.durationMs ?? generated.durationMs;

  input.progress?.(0.75, "Parça kütüphaneye ekleniyor");
  const asset = await deps.api.client.assets.upload(
    {
      brandId: input.assetBrandId,
      kind: "audio",
      source: "generated",
      durationMs,
      file: new Blob([generated.bytes.slice()], { type: generated.mimeType }),
      filename: `${slug(title)}.mp3`,
    },
    { signal: input.signal },
  );
  const track = await deps.api.client.workerMusic.create(
    {
      assetId: asset.id,
      brandId: input.trackBrandId,
      title,
      moods: parseMoods(input.mood),
      tempo: input.tempo,
      bpm: measured?.bpm ?? null,
      durationMs,
      license: `ElevenLabs Music ile üretildi (${generated.model}; fiyat ${ELEVENLABS_MUSIC_PRICING_CHECKED_AT} tarihli tablodan).`,
      origin: "generated",
      analyzed: measured !== null,
    },
    { signal: input.signal },
  );
  return { track, file, generated };
}

/** `music.analyze`: measure a track (length, BPM) and store it; never leaves it `pending`. */
export function createMusicAnalyzeHandler(deps: MusicJobDeps) {
  return defineHandler({
    payload: MusicAnalyzePayload,
    run: async (payload, ctx: JobContext) => {
      const { signal } = ctx;
      let track: LibraryTrack;
      try {
        track = await deps.api.client.workerMusic.get(payload.trackId, { signal });
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) {
          return { trackId: payload.trackId, status: "gone" };
        }
        throw error;
      }
      const fail = async (note: string) => {
        await deps.api.client.workerMusic.putAnalysis(
          track.id,
          { status: "failed", bpm: null, durationMs: track.durationMs, note: note.slice(0, 500) },
          { signal },
        );
        return { trackId: track.id, status: "failed", note };
      };
      const ffmpeg = ffmpegOrNull(deps);
      if (!ffmpeg) {
        return fail("Bu worker'da ffmpeg yok; parçanın temposu ölçülemedi.");
      }
      ctx.progress(0.2, "Parça indiriliyor");
      let file: string;
      try {
        file = (
          await cachedTrackFile({
            api: deps.api,
            stateDir: deps.stateDir,
            track: libraryCandidate(track),
            signal,
          })
        ).path;
      } catch (error) {
        signal.throwIfAborted();
        return fail(`Parça indirilemedi: ${(error as Error).message.slice(0, 200)}`);
      }
      ctx.progress(0.5, "Tempo ve süre ölçülüyor");
      let measured: TrackMeasurement;
      try {
        measured = await measureTrack(ffmpeg, file, signal);
      } catch (error) {
        signal.throwIfAborted();
        return fail(`Ses çözülemedi: ${(error as Error).message.slice(0, 200)}`);
      }
      const stored = await deps.api.client.workerMusic.putAnalysis(
        track.id,
        { status: "done", bpm: measured.bpm, durationMs: measured.durationMs, note: measured.note },
        { signal },
      );
      ctx.progress(1, "Tamamlandı");
      return {
        trackId: stored.id,
        status: "done",
        bpm: stored.bpm,
        durationMs: stored.durationMs,
        tempo: stored.tempo,
      };
    },
  });
}

/** `music.generate`: one ElevenLabs Music track into the library (the owner asked for it). */
export function createMusicGenerateHandler(deps: MusicJobDeps) {
  return defineHandler({
    payload: MusicGeneratePayload,
    run: async (payload, ctx: JobContext) => {
      const workDir = await mkdtemp(path.join(tmpdir(), "studio-music-"));
      try {
        const out = await generateLibraryTrack(
          deps,
          {
            jobId: ctx.jobId,
            trackBrandId: payload.trackBrandId,
            assetBrandId: payload.assetBrandId,
            mood: payload.mood,
            tempo: payload.tempo,
            durationSec: payload.durationSec,
            title: payload.title,
            signal: ctx.signal,
            progress: (v, m) => ctx.progress(v, m),
          },
          workDir,
        ).catch((error: unknown) => {
          if (error instanceof MusicGenerationError) throw new Error(error.message);
          throw error;
        });
        ctx.progress(1, "Tamamlandı");
        return {
          trackId: out.track.id,
          assetId: out.track.assetId,
          title: out.track.title,
          bpm: out.track.bpm,
          durationMs: out.track.durationMs,
          model: out.generated.model,
        };
      } finally {
        await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
      }
    },
  });
}
