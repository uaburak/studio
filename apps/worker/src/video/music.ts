/**
 * Music beds for reels (A5). Studio never downloads music from anywhere; the tracks come from
 *
 *   1. the cloud music library (contract music.ts): tracks the owner or a brand admin uploaded
 *      (or generated with ElevenLabs Music) in Medya → Müzik, general or the brand's own, with
 *      their moods, tempo, measured BPM and length (`GET /api/worker/music/tracks`). The file is
 *      a media asset, downloaded once and kept by SHA-256 in `<state>/cache/music/files/`;
 *   2. the Mac's music folder, `<Studio state dir>/music/` (mp3, m4a, aac, wav, aif/aiff,
 *      flac), optionally described in `<state>/music/library.json` (older setups; still read):
 *        { "tracks": { "sabah.mp3": { "mood": ["sıcak", "akustik"], "tempo": "medium",
 *                                     "bpm": 96, "title": "Sabah", "license": "…" } } }
 *   3. or the brand's media as an audio upload whose file name says music
 *      ("müzik", "muzik", "music", "bgm", "soundtrack", "jingle"; older setups; still read).
 *
 * A track is chosen by the storyboard's mood and tempo (tags, file name, measured BPM) and,
 * among equals, by the reel's id (deterministic, varied across reels). Its beat grid and entry
 * bar are measured once and cached by SHA-256 in `<state>/cache/music/`.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { MusicTrack as LibraryTrack } from "@studio/contract";
import type { StudioApi } from "../api.ts";
import { analyzeBeats, type BeatAnalysis } from "./beats.ts";
import { type FfmpegRunner, probeMedia } from "./ffmpeg.ts";

export const MUSIC_EXTENSIONS = new Set([".mp3", ".m4a", ".aac", ".wav", ".aif", ".aiff", ".flac"]);
const MUSIC_NAME = /m[üu]zik|music|bgm|soundtrack|jingle|fon m/i;

export interface MusicTrack {
  source: "library" | "asset";
  /** Title (cloud library), file name (Mac folder) or the upload's original name. */
  name: string;
  /** Absolute path (Mac folder tracks). */
  path?: string;
  assetId?: string;
  /** The cloud music library track (absent: the Mac folder or a named upload). */
  trackId?: string;
  /** Cloud library: null = general, else the brand's own. */
  trackBrandId?: string | null;
  mimeType?: string;
  sha256: string | null;
  tags: string[];
  tempo: "slow" | "medium" | "fast" | null;
  bpm: number | null;
  durationMs: number | null;
}

export function musicLibraryDir(stateDir: string): string {
  return path.join(stateDir, "music");
}

interface LibraryEntry {
  mood?: string[] | string;
  tags?: string[];
  tempo?: string;
  bpm?: number;
  title?: string;
}

async function readLibraryJson(dir: string): Promise<Record<string, LibraryEntry>> {
  try {
    const raw = JSON.parse(await readFile(path.join(dir, "library.json"), "utf8")) as unknown;
    if (!raw || typeof raw !== "object") return {};
    const obj = raw as { tracks?: unknown };
    const tracks = obj.tracks && typeof obj.tracks === "object" ? obj.tracks : raw;
    return tracks as Record<string, LibraryEntry>;
  } catch {
    return {};
  }
}

const words = (text: string) =>
  text
    .toLocaleLowerCase("tr")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length >= 3);

function tempoOf(value: unknown): MusicTrack["tempo"] {
  return value === "slow" || value === "medium" || value === "fast" ? value : null;
}

/** Tracks in `<state>/music/` (nothing there: an empty list). */
export async function listMusicLibrary(stateDir: string): Promise<MusicTrack[]> {
  const dir = musicLibraryDir(stateDir);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const meta = await readLibraryJson(dir);
  const out: MusicTrack[] = [];
  for (const name of names.sort()) {
    if (name.startsWith(".") || !MUSIC_EXTENSIONS.has(path.extname(name).toLowerCase())) continue;
    const file = path.join(dir, name);
    try {
      if (!(await stat(file)).isFile()) continue;
    } catch {
      continue;
    }
    const m = meta[name] ?? {};
    const mood = Array.isArray(m.mood) ? m.mood : typeof m.mood === "string" ? [m.mood] : [];
    out.push({
      source: "library",
      name,
      path: file,
      sha256: null,
      tags: [
        ...new Set(
          [...mood, ...(m.tags ?? []), m.title ?? "", path.parse(name).name].flatMap(words),
        ),
      ],
      tempo: tempoOf(m.tempo),
      bpm: typeof m.bpm === "number" && m.bpm > 30 && m.bpm < 300 ? m.bpm : null,
      durationMs: null,
    });
  }
  return out;
}

/** The brand's audio uploads named as music. */
export async function listBrandMusic(
  api: StudioApi,
  brandId: string,
  signal?: AbortSignal,
): Promise<MusicTrack[]> {
  try {
    const page = await api.client.assets.list(
      { brandId, kind: "audio", source: "upload", limit: 100 },
      signal ? { signal } : undefined,
    );
    return page.items
      .filter((a) => MUSIC_NAME.test(a.originalFilename ?? ""))
      .map((a) => ({
        source: "asset" as const,
        name: a.originalFilename ?? a.id,
        assetId: a.id,
        sha256: a.sha256,
        tags: words(a.originalFilename ?? ""),
        tempo: null,
        bpm: null,
        durationMs: a.durationMs,
      }));
  } catch {
    return [];
  }
}

/** A cloud library track as a candidate (its moods and title are its tags). */
export function libraryCandidate(t: LibraryTrack): MusicTrack {
  return {
    source: "asset",
    name: t.title || t.originalFilename || t.id,
    assetId: t.assetId,
    trackId: t.id,
    trackBrandId: t.brandId,
    mimeType: t.mimeType,
    sha256: t.sha256 || null,
    tags: [...new Set([...t.moods, t.title].flatMap(words))],
    tempo: t.tempo,
    bpm: t.bpm,
    durationMs: t.durationMs,
  };
}

export interface CloudMusic {
  tracks: MusicTrack[];
  generationEnabled: boolean;
  emptyNoticeShown: boolean;
}

/**
 * The cloud music library for a brand's reel: the general tracks and the brand's own. Null when
 * the API cannot answer (an older API, offline): the Mac folder and named uploads still count.
 */
export async function listCloudMusic(
  api: StudioApi,
  brandId: string,
  signal?: AbortSignal,
): Promise<CloudMusic | null> {
  try {
    const lib = await api.client.workerMusic.library({ brandId }, signal ? { signal } : undefined);
    return {
      tracks: lib.items.map(libraryCandidate),
      generationEnabled: lib.generationEnabled,
      emptyNoticeShown: lib.emptyNoticeShown,
    };
  } catch {
    return null;
  }
}

const TEMPO_BPM = { slow: 80, medium: 105, fast: 128 } as const;

function hash32(text: string): number {
  return createHash("sha256").update(text).digest().readUInt32BE(0);
}

/**
 * How much the owner chose a track for this brand: the brand's own library tracks and named
 * uploads 1, the general library 0.5, the Mac folder 0.
 */
function ownerChoice(t: MusicTrack): number {
  if (t.source !== "asset") return 0;
  if (t.trackId && t.trackBrandId === null) return 0.5;
  return 1;
}

/** The best track for a mood and tempo; ties broken by `seed` (the content id). */
export function chooseTrack(
  tracks: readonly MusicTrack[],
  want: { mood: string; tempo: "slow" | "medium" | "fast"; seed: string; needSec?: number },
): MusicTrack | null {
  if (tracks.length === 0) return null;
  const moodWords = new Set(words(want.mood));
  const target = TEMPO_BPM[want.tempo];
  const scored = tracks.map((t) => {
    let score = 0;
    for (const tag of t.tags) if (moodWords.has(tag)) score += 2;
    if (t.tempo === want.tempo) score += 2;
    if (t.bpm) score += Math.max(0, 2 - Math.abs(Math.log2(t.bpm / target)) * 4);
    score += ownerChoice(t);
    // Long enough not to loop under the reel.
    if (want.needSec && t.durationMs && t.durationMs >= want.needSec * 1000) score += 0.5;
    return { t, score, tie: hash32(`${want.seed}:${t.trackId ?? t.name}`) };
  });
  scored.sort((a, b) => b.score - a.score || a.tie - b.tie);
  return scored[0]?.t ?? null;
}

/** Every candidate once: the cloud library first, then the Mac folder, then named uploads. */
export function mergeCandidates(
  cloud: readonly MusicTrack[],
  local: readonly MusicTrack[],
  named: readonly MusicTrack[],
): MusicTrack[] {
  const seen = new Set(cloud.map((t) => t.assetId).filter(Boolean));
  return [...cloud, ...local, ...named.filter((t) => !t.assetId || !seen.has(t.assetId))];
}

const MIME_EXT: Record<string, string> = {
  "audio/mpeg": ".mp3",
  "audio/mp4": ".m4a",
  "audio/x-m4a": ".m4a",
  "audio/aac": ".aac",
  "audio/wav": ".wav",
};

/** File extension of a track (its mime type, else its name, else `.m4a`). */
export function trackExtension(track: Pick<MusicTrack, "mimeType" | "name">): string {
  const byMime = track.mimeType ? MIME_EXT[track.mimeType.split(";")[0]?.trim() ?? ""] : undefined;
  if (byMime) return byMime;
  const ext = path.extname(track.name).toLowerCase();
  return MUSIC_EXTENSIONS.has(ext) ? ext : ".m4a";
}

export function musicFileCacheDir(stateDir: string): string {
  return path.join(stateDir, "cache", "music", "files");
}

/**
 * The file of a media track, downloaded once and kept by its SHA-256 in
 * `<state>/cache/music/files/` (the cloud worker's disk too, for its lifetime). A cached file is
 * trusted when its size is right; a fresh download is checked against the known hash.
 */
export async function cachedTrackFile(input: {
  api: StudioApi;
  stateDir: string;
  track: Pick<MusicTrack, "assetId" | "sha256" | "mimeType" | "name">;
  signal?: AbortSignal;
  maxBytes?: number;
}): Promise<{ path: string; sha256: string; cached: boolean }> {
  const { track } = input;
  if (!track.assetId) throw new Error("track without a file");
  const dir = musicFileCacheDir(input.stateDir);
  const ext = trackExtension(track);
  const known = track.sha256 && /^[0-9a-f]{64}$/.test(track.sha256) ? track.sha256 : null;
  if (known) {
    const file = path.join(dir, `${known}${ext}`);
    try {
      if ((await stat(file)).size > 0) return { path: file, sha256: known, cached: true };
    } catch {
      // not cached yet
    }
  }
  const { bytes } = await input.api.downloadAsset(track.assetId, {
    maxBytes: input.maxBytes ?? 55 * 1024 * 1024,
    ...(input.signal ? { signal: input.signal } : {}),
  });
  const sha = createHash("sha256").update(bytes).digest("hex");
  if (known && sha !== known) {
    throw new Error(
      `müzik dosyası bozuk indi (SHA-256 ${sha.slice(0, 12)} ≠ ${known.slice(0, 12)})`,
    );
  }
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, `${sha}${ext}`);
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, bytes);
    await rename(tmp, file);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
  return { path: file, sha256: sha, cached: false };
}

export async function sha256File(file: string): Promise<string> {
  return createHash("sha256")
    .update(await readFile(file))
    .digest("hex");
}

/** Decode mono PCM (float32, 22.05 kHz) of the first `maxSec` seconds. */
export async function decodeMonoPcm(
  ffmpeg: FfmpegRunner,
  file: string,
  options: { maxSec?: number; sampleRate?: number; signal?: AbortSignal } = {},
): Promise<{ samples: Float32Array; sampleRate: number }> {
  const sampleRate = options.sampleRate ?? 22_050;
  const res = await ffmpeg(
    [
      "-hide_banner",
      "-v",
      "error",
      "-i",
      file,
      "-t",
      String(options.maxSec ?? 150),
      "-vn",
      "-ac",
      "1",
      "-ar",
      String(sampleRate),
      "-f",
      "f32le",
      "pipe:1",
    ],
    options.signal ? { signal: options.signal } : {},
  );
  const bytes = res.stdout;
  const n = Math.floor(bytes.byteLength / 4);
  const aligned = new Uint8Array(n * 4);
  aligned.set(bytes.subarray(0, n * 4));
  return { samples: new Float32Array(aligned.buffer), sampleRate };
}

/** A library track's length and tempo, measured (ffmpeg decode + `analyzeBeats`). */
export interface TrackMeasurement {
  durationMs: number | null;
  /** Null when the track has no steady beat. */
  bpm: number | null;
  /** Turkish, when there is something to say ("no steady beat"). */
  note: string | null;
}

export const NO_STEADY_BEAT_NOTE =
  "Düzenli bir vuruş bulunamadı; parça sahneler vuruşa oturtulmadan kullanılır.";

/** Length (ffmpeg's header, else the decoded samples) and BPM of an audio file. */
export async function measureTrack(
  ffmpeg: FfmpegRunner,
  file: string,
  signal?: AbortSignal,
): Promise<TrackMeasurement> {
  const opts = signal ? { signal } : {};
  const probe = await probeMedia(ffmpeg, file, signal).catch(() => null);
  if (probe && !probe.hasAudio && probe.durationMs !== null) {
    throw new Error("dosyada ses akışı yok");
  }
  const pcm = await decodeMonoPcm(ffmpeg, file, opts);
  if (pcm.samples.length === 0) throw new Error("ses çözülemedi (boş)");
  const analysis = analyzeBeats(pcm.samples, pcm.sampleRate);
  const decodedMs = Math.round((pcm.samples.length / pcm.sampleRate) * 1000);
  const bpm = analysis.bpm && analysis.bpm >= 30 && analysis.bpm <= 300 ? analysis.bpm : null;
  return {
    durationMs: probe?.durationMs ?? (decodedMs > 0 ? decodedMs : null),
    bpm,
    note: bpm ? null : NO_STEADY_BEAT_NOTE,
  };
}

/** Beat analysis of a track, cached by content hash. */
export async function analyzeTrack(input: {
  ffmpeg: FfmpegRunner;
  file: string;
  sha256: string;
  cacheDir: string;
  needSec: number;
  signal?: AbortSignal;
}): Promise<BeatAnalysis> {
  // The entry bar depends on how much music the reel needs (5 s buckets).
  const need = Math.ceil(input.needSec / 5) * 5;
  const cacheFile = path.join(input.cacheDir, `${input.sha256}-${need}.json`);
  try {
    const cached = JSON.parse(await readFile(cacheFile, "utf8")) as BeatAnalysis & { v?: number };
    if (cached.v === 1 && Array.isArray(cached.beats)) return cached;
  } catch {
    // not cached yet
  }
  const pcm = await decodeMonoPcm(input.ffmpeg, input.file, {
    ...(input.signal ? { signal: input.signal } : {}),
  });
  const analysis = analyzeBeats(pcm.samples, pcm.sampleRate, { needSec: need });
  try {
    await mkdir(input.cacheDir, { recursive: true });
    await writeFile(cacheFile, JSON.stringify({ v: 1, ...analysis }));
  } catch {
    // cache is optional
  }
  return analysis;
}
