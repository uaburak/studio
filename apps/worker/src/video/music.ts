/**
 * Music beds for reels (A5). Studio never downloads music: the owner puts tracks in
 *
 *   1. the Mac's music library, `<Studio state dir>/music/` (mp3, m4a, aac, wav, aif/aiff,
 *      flac), optionally described in `<state>/music/library.json`:
 *        { "tracks": { "sabah.mp3": { "mood": ["sıcak", "akustik"], "tempo": "medium",
 *                                     "bpm": 96, "title": "Sabah", "license": "…" } } }
 *   2. or the brand's media as an audio upload whose file name says music
 *      ("müzik", "muzik", "music", "bgm", "soundtrack", "jingle").
 *
 * A track is chosen by the storyboard's mood and tempo (tags, file name, measured BPM) and,
 * among equals, by the reel's id (deterministic, varied across reels). Its beat grid and entry
 * bar are measured once and cached by SHA-256 in `<state>/cache/music/`.
 */
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { StudioApi } from "../api.ts";
import { analyzeBeats, type BeatAnalysis } from "./beats.ts";
import type { FfmpegRunner } from "./ffmpeg.ts";

export const MUSIC_EXTENSIONS = new Set([".mp3", ".m4a", ".aac", ".wav", ".aif", ".aiff", ".flac"]);
const MUSIC_NAME = /m[üu]zik|music|bgm|soundtrack|jingle|fon m/i;

export interface MusicTrack {
  source: "library" | "asset";
  /** File name (library) or the upload's original name. */
  name: string;
  /** Absolute path (library tracks). */
  path?: string;
  assetId?: string;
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

const TEMPO_BPM = { slow: 80, medium: 105, fast: 128 } as const;

function hash32(text: string): number {
  return createHash("sha256").update(text).digest().readUInt32BE(0);
}

/** The best track for a mood and tempo; ties broken by `seed` (the content id). */
export function chooseTrack(
  tracks: readonly MusicTrack[],
  want: { mood: string; tempo: "slow" | "medium" | "fast"; seed: string },
): MusicTrack | null {
  if (tracks.length === 0) return null;
  const moodWords = new Set(words(want.mood));
  const target = TEMPO_BPM[want.tempo];
  const scored = tracks.map((t) => {
    let score = 0;
    for (const tag of t.tags) if (moodWords.has(tag)) score += 2;
    if (t.tempo === want.tempo) score += 2;
    if (t.bpm) score += Math.max(0, 2 - Math.abs(Math.log2(t.bpm / target)) * 4);
    // Brand uploads are the owner's explicit choice for this brand.
    if (t.source === "asset") score += 1;
    return { t, score, tie: hash32(`${want.seed}:${t.name}`) };
  });
  scored.sort((a, b) => b.score - a.score || a.tie - b.tie);
  return scored[0]?.t ?? null;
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
