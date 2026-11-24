/**
 * Speech in a footage clip → word timings for burned-in captions (`footage_edit`).
 *
 * 1. whisper.cpp (`whisper-cli`, Homebrew `whisper-cpp`) with a local ggml model: the clip's audio
 *    is converted to 16 kHz WAV and transcribed word by word (`-ml 1 -sow -oj`).
 * 2. Otherwise Gemini (only when `GEMINI_API_KEY` is configured).
 * 3. Otherwise no transcript: the reel still renders, captions come from the plan, and the
 *    job says why (`TranscriptionResult.note`).
 */
import { execFile as nodeExecFile } from "node:child_process";
import { accessSync, constants as fsConstants, readdirSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { callGeminiJson } from "../gemini/json-call.ts";
import { DEFAULT_GEMINI_MODELS } from "../gemini/models.ts";
import type { GeminiUsageSample } from "../gemini/pricing.ts";
import { workerToolsDir } from "../tools/paths.ts";
import { buildToolEnv, extractSpeechWav, type FfmpegRunner, findExecutable } from "./ffmpeg.ts";

const execFileAsync = promisify(nodeExecFile);

export interface TranscriptSegment {
  text: string;
  startMs: number;
  endMs: number;
}

export interface TranscriptWord {
  word: string;
  startMs: number;
  endMs: number;
}

export interface TranscriptionResult {
  language: string;
  text: string;
  segments: TranscriptSegment[];
  words: TranscriptWord[];
  provider: "whisper-cli" | "gemini" | "none";
  /** Turkish, why there is no transcript (provider `none`) or what went wrong. */
  note?: string;
}

export interface TranscribeClipInput {
  /** Media file on disk (any format ffmpeg reads). */
  path: string;
  mimeType: string;
  language?: string;
  /** Part of the clip used by the reel. */
  startMs?: number;
  durationMs?: number;
  signal?: AbortSignal;
}

export type ClipTranscriber = (input: TranscribeClipInput) => Promise<TranscriptionResult>;

function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveWhisperBin(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env.STUDIO_WHISPER_BIN?.trim();
  if (explicit) return isExecutable(explicit) ? explicit : null;
  return findExecutable(["whisper-cli", "whisper-cpp"], env);
}

/** A ggml model: `STUDIO_WHISPER_MODEL`, else the largest of base/small/medium in the usual folders. */
export function resolveWhisperModel(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env.STUDIO_WHISPER_MODEL?.trim();
  if (explicit) {
    try {
      accessSync(explicit, fsConstants.R_OK);
      return explicit;
    } catch {
      return null;
    }
  }
  const home = env.HOME || homedir();
  const dirs = [
    // Studio's own download (Ayarlar → Gelişmiş → Araçlar → whisper.cpp, tools/manager.ts).
    path.join(workerToolsDir(env), "whisper", "models-v1", "models"),
    path.join(home, ".studio", "models"),
    path.join(home, ".cache", "whisper"),
    "/opt/homebrew/share/whisper-cpp",
    "/opt/homebrew/share/whisper-cpp/models",
    "/usr/local/share/whisper-cpp",
    "/usr/local/share/whisper-cpp/models",
  ];
  const preference = ["large-v3-turbo", "medium", "small", "base", "tiny"];
  const found: string[] = [];
  for (const dir of dirs) {
    try {
      for (const name of readdirSync(dir)) {
        if (/^ggml-.*\.bin$/.test(name) && !name.includes(".en.")) found.push(path.join(dir, name));
      }
    } catch {
      // folder missing
    }
  }
  for (const want of preference) {
    const hit = found.find((f) => path.basename(f).startsWith(`ggml-${want}`));
    if (hit) return hit;
  }
  return found[0] ?? null;
}

export const WHISPER_MISSING_NOTE =
  "Klipteki konuşma yazıya dökülemedi: whisper.cpp kurulu değil (isteğe bağlı) ve Gemini anahtarı yok. Ayarlar → Yapay zekâ'dan Gemini anahtarı ekleyebilirsin. Altyazılar senaryodaki metinlerden yazıldı.";

const GeminiTranscriptSchema = z.object({
  language: z.string().default("tr"),
  text: z.string().default(""),
  segments: z
    .array(
      z.object({
        text: z.string(),
        startMs: z.number().nonnegative(),
        endMs: z.number().nonnegative(),
      }),
    )
    .default([]),
});

interface WhisperJson {
  transcription?: {
    text?: string;
    offsets?: { from?: number; to?: number };
  }[];
}

/** whisper.cpp `-ml 1 -sow -oj` output → words (and sentence-ish segments). */
export function parseWhisperJson(
  raw: WhisperJson,
  offsetMs = 0,
): { words: TranscriptWord[]; segments: TranscriptSegment[] } {
  const words: TranscriptWord[] = [];
  for (const seg of raw.transcription ?? []) {
    const text = (seg.text ?? "").trim();
    if (!text || /^\[.*\]$/.test(text) || /^\(.*\)$/.test(text)) continue; // [Müzik], (alkış)
    const start = Math.max(0, Math.round(seg.offsets?.from ?? 0)) + offsetMs;
    const end = Math.max(start + 40, Math.round(seg.offsets?.to ?? 0) + offsetMs);
    for (const [i, part] of text.split(/\s+/).entries()) {
      // One segment is normally one word; split defensively and spread the time.
      const n = text.split(/\s+/).length;
      const s = start + Math.round(((end - start) * i) / n);
      const e = start + Math.round(((end - start) * (i + 1)) / n);
      words.push({ word: part.slice(0, 60), startMs: s, endMs: Math.max(s + 40, e) });
    }
  }
  return { words, segments: wordsToSegments(words) };
}

/** Group words into caption-sized segments (sentence end, pause or ~6 words). */
export function wordsToSegments(words: readonly TranscriptWord[]): TranscriptSegment[] {
  const out: TranscriptSegment[] = [];
  let current: TranscriptWord[] = [];
  const flush = () => {
    if (current.length === 0) return;
    out.push({
      text: current.map((w) => w.word).join(" "),
      startMs: current[0]?.startMs ?? 0,
      endMs: current.at(-1)?.endMs ?? 0,
    });
    current = [];
  };
  for (const w of words) {
    const prev = current.at(-1);
    if (prev && w.startMs - prev.endMs > 600) flush();
    current.push(w);
    if (/[.!?…]$/.test(w.word) || current.length >= 6) flush();
  }
  flush();
  return out;
}

/** Spread a segment's time over its words (Gemini returns segments only). */
export function segmentsToWords(segments: readonly TranscriptSegment[]): TranscriptWord[] {
  const words: TranscriptWord[] = [];
  for (const seg of segments) {
    const parts = seg.text.trim().split(/\s+/).filter(Boolean);
    const span = Math.max(parts.length * 80, seg.endMs - seg.startMs);
    const weights = parts.map((p) => Math.max(1, p.length));
    const total = weights.reduce((a, b) => a + b, 0) || 1;
    let cursor = seg.startMs;
    for (const [i, word] of parts.entries()) {
      const dur = ((weights[i] ?? 1) / total) * span;
      words.push({
        word: word.slice(0, 60),
        startMs: Math.round(cursor),
        endMs: Math.round(cursor + dur),
      });
      cursor += dur;
    }
  }
  return words;
}

export interface DefaultTranscriberOptions {
  ffmpeg: FfmpegRunner;
  whisperBin?: string | null;
  whisperModel?: string | null;
  geminiApiKey?: string | undefined;
  geminiModelId?: string;
  fetch?: typeof globalThis.fetch;
  /** Gemini transcriptions report their tokens here (spend tracking). */
  onGeminiUsage?: ((sample: GeminiUsageSample) => void) | undefined;
  execWhisper?: (
    bin: string,
    args: readonly string[],
    options?: { signal?: AbortSignal },
  ) => Promise<{ stdout: string; stderr: string }>;
  env?: NodeJS.ProcessEnv;
}

/**
 * The language passed to whisper with `-l`: always explicit (never `auto`, which can pick the
 * wrong language on short or noisy clips, and never an English-only `.en` model, which
 * translates). Studio's default is Turkish.
 */
export function whisperLanguage(language: string | undefined): string {
  const code = (language ?? "").trim().toLowerCase().split(/[-_]/)[0] ?? "";
  return /^[a-z]{2,3}$/.test(code) && code !== "auto" ? code : "tr";
}

/** A transcript that is mostly music notes or replacement characters failed. */
export function looksFailed(words: readonly TranscriptWord[]): boolean {
  if (words.length === 0) return false;
  const junk = words.filter((w) => /[♪♫�]|^\W+$/u.test(w.word)).length;
  return junk / words.length > 0.2;
}

/** Silent stretches (`silencedetect=noise=-35dB:d=0.6`), in ms; an open end runs to the file's end. */
export function parseSilences(stderr: string): { startMs: number; endMs: number }[] {
  const out: { startMs: number; endMs: number }[] = [];
  let open: number | null = null;
  for (const line of stderr.split("\n")) {
    const s = /silence_start:\s*(-?[\d.]+)/.exec(line);
    if (s) open = Math.max(0, Math.round(Number(s[1]) * 1000));
    const e = /silence_end:\s*([\d.]+)/.exec(line);
    if (e && open !== null) {
      out.push({ startMs: open, endMs: Math.round(Number(e[1]) * 1000) });
      open = null;
    }
  }
  if (open !== null) out.push({ startMs: open, endMs: Number.POSITIVE_INFINITY });
  return out;
}

async function detectSilences(
  ffmpeg: FfmpegRunner,
  wav: string,
  signal?: AbortSignal,
): Promise<{ startMs: number; endMs: number }[]> {
  const res = await ffmpeg(
    [
      "-hide_banner",
      "-nostats",
      "-i",
      wav,
      "-af",
      "silencedetect=noise=-35dB:d=0.6",
      "-f",
      "null",
      "-",
    ],
    signal ? { signal } : {},
  );
  return parseSilences(res.stderr);
}

/** Words that start inside a silence (whisper's inventions; real speech sits at −16 to −26 dB). */
export function dropWordsInSilence(
  words: readonly TranscriptWord[],
  silences: readonly { startMs: number; endMs: number }[],
): TranscriptWord[] {
  if (silences.length === 0) return [...words];
  return words.filter(
    (w) => !silences.some((s) => w.startMs >= s.startMs + 60 && w.startMs < s.endMs - 60),
  );
}

export function createDefaultClipTranscriber(options: DefaultTranscriberOptions): ClipTranscriber {
  return async (input) => {
    const lang = whisperLanguage(input.language);
    const env = options.env ?? process.env;
    const whisperBin = options.whisperBin ?? resolveWhisperBin(env);
    const whisperModel = options.whisperModel ?? resolveWhisperModel(env);
    let whisperFailure: string | null = null;

    if (whisperBin && whisperModel) {
      const workDir = await mkdtemp(path.join(tmpdir(), "studio-whisper-"));
      try {
        const wav = path.join(workDir, "speech.wav");
        await extractSpeechWav({
          ffmpeg: options.ffmpeg,
          inPath: input.path,
          outPath: wav,
          ...(input.startMs ? { startMs: input.startMs } : {}),
          ...(input.durationMs ? { durationMs: input.durationMs } : {}),
          ...(input.signal ? { signal: input.signal } : {}),
        });
        const outPrefix = path.join(workDir, "out");
        const execFn =
          options.execWhisper ??
          (async (bin, args, opts) => {
            const r = await execFileAsync(bin, [...args], {
              env: buildToolEnv(env),
              maxBuffer: 16 * 1024 * 1024,
              ...(opts?.signal ? { signal: opts.signal } : {}),
            });
            return { stdout: String(r.stdout), stderr: String(r.stderr) };
          });
        await execFn(
          whisperBin,
          [
            "-m",
            whisperModel,
            "-f",
            wav,
            "-l",
            lang,
            "-ml",
            "1",
            "-sow",
            "-oj",
            "-of",
            outPrefix,
            "-np",
          ],
          input.signal ? { signal: input.signal } : undefined,
        );
        const raw = JSON.parse(await readFile(`${outPrefix}.json`, "utf8")) as WhisperJson;
        const parsed = parseWhisperJson(raw);
        if (looksFailed(parsed.words))
          throw new Error("transcript is mostly ♪ / unreadable tokens");
        // Whisper invents words over silence ("Altyazı M.K.", "Thank you."): drop them.
        const silences = await detectSilences(options.ffmpeg, wav, input.signal).catch(() => []);
        const words = dropWordsInSilence(parsed.words, silences);
        const segments = wordsToSegments(words);
        return {
          language: lang,
          text: words.map((w) => w.word).join(" "),
          segments,
          words,
          provider: "whisper-cli",
        };
      } catch (error) {
        input.signal?.throwIfAborted();
        whisperFailure = `whisper.cpp çalışmadı: ${(error as Error).message.slice(0, 200)}`;
      } finally {
        await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }

    if (options.geminiApiKey?.trim()) {
      const workDir = await mkdtemp(path.join(tmpdir(), "studio-gemini-audio-"));
      try {
        const wav = path.join(workDir, "speech.wav");
        await extractSpeechWav({
          ffmpeg: options.ffmpeg,
          inPath: input.path,
          outPath: wav,
          ...(input.startMs ? { startMs: input.startMs } : {}),
          ...(input.durationMs ? { durationMs: input.durationMs } : {}),
          ...(input.signal ? { signal: input.signal } : {}),
        });
        const bytes = new Uint8Array(await readFile(wav));
        const res = await callGeminiJson({
          onUsage: options.onGeminiUsage,
          apiKey: options.geminiApiKey,
          modelId: options.geminiModelId ?? DEFAULT_GEMINI_MODELS["gemini-flash"],
          system:
            "You are a precise Turkish audio/video transcriber. Transcribe spoken speech verbatim into short timestamped segments in milliseconds.",
          content: [
            {
              type: "text",
              text: `Transcribe this clip (expected language: ${lang}). Return JSON: { "language": "${lang}", "text": "...", "segments": [{ "text": "...", "startMs": 0, "endMs": 1800 }] }. If silent, return empty text and segments: [].`,
            },
            { type: "inline", mimeType: "audio/wav", data: bytes },
          ],
          schema: {
            type: "object",
            required: ["language", "text", "segments"],
            properties: {
              language: { type: "string" },
              text: { type: "string" },
              segments: {
                type: "array",
                items: {
                  type: "object",
                  required: ["text", "startMs", "endMs"],
                  properties: {
                    text: { type: "string" },
                    startMs: { type: "number" },
                    endMs: { type: "number" },
                  },
                },
              },
            },
          },
          ...(input.signal ? { signal: input.signal } : {}),
          ...(options.fetch ? { fetch: options.fetch } : {}),
        });
        const parsed = GeminiTranscriptSchema.parse(res.output);
        const maxEnd = input.durationMs ?? Number.POSITIVE_INFINITY;
        const segments = parsed.segments
          .filter((s) => s.endMs > 0 && s.startMs < maxEnd)
          .map((s) => {
            const startMs = Math.max(0, Math.round(s.startMs));
            const endMs = Math.max(startMs + 40, Math.min(maxEnd, Math.round(s.endMs)));
            return { text: s.text, startMs, endMs };
          });
        return {
          language: parsed.language || lang,
          text: parsed.text,
          segments,
          words: segmentsToWords(segments),
          provider: "gemini",
        };
      } finally {
        await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }

    return {
      language: lang,
      text: "",
      segments: [],
      words: [],
      provider: "none",
      note: whisperFailure
        ? `${whisperFailure}. Altyazılar senaryodaki metinlerden yazıldı.`
        : whisperBin && !whisperModel
          ? "Klipteki konuşma yazıya dökülemedi: whisper.cpp kurulu ama model yok · Ayarlar → Gelişmiş → Araçlar → whisper.cpp'den modeli indir. Altyazılar senaryodaki metinlerden yazıldı."
          : WHISPER_MISSING_NOTE,
    };
  };
}
