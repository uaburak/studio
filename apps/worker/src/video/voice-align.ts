/**
 * Real word timings for a synthesised voice-over (A5). macOS `say` gives no alignment (its
 * timings are estimated per sentence); when whisper.cpp and a model are installed, the voice
 * is transcribed with the language set explicitly (`-l tr` for Turkish, never auto-detect) and
 * the heard words are aligned onto the script, so captions land word by word on the voice.
 * Local only: never sent to a paid transcriber.
 */
import type { ReelWord } from "@studio/contract";
import { alignWordsToScript } from "./align.ts";
import type { FfmpegRunner } from "./ffmpeg.ts";
import {
  type ClipTranscriber,
  createDefaultClipTranscriber,
  resolveWhisperBin,
  resolveWhisperModel,
} from "./transcribe.ts";

export interface RefineVoiceInput {
  ffmpeg: FfmpegRunner;
  audioPath: string;
  script: string;
  words: readonly ReelWord[];
  /** TTS provider name (`mac-say:Yelda`, `elevenlabs`, …). */
  provider: string | null;
  language: string;
  whisperBin?: string | undefined;
  env?: NodeJS.ProcessEnv;
  transcriber?: ClipTranscriber;
  signal?: AbortSignal;
}

/** Providers whose word timings are estimated (worth aligning). */
export function hasEstimatedTimings(provider: string | null): boolean {
  return Boolean(provider?.startsWith("mac-say"));
}

export async function refineVoiceWords(
  input: RefineVoiceInput,
): Promise<{ words: ReelWord[]; aligned: boolean; note?: string }> {
  const keep = { words: [...input.words], aligned: false };
  if (!hasEstimatedTimings(input.provider) || !input.script.trim()) return keep;
  const env = input.env ?? process.env;
  const bin = input.whisperBin ?? resolveWhisperBin(env);
  const model = resolveWhisperModel(env);
  if (!input.transcriber && (!bin || !model)) return keep;
  const transcribe =
    input.transcriber ??
    createDefaultClipTranscriber({
      ffmpeg: input.ffmpeg,
      whisperBin: bin,
      whisperModel: model,
      // Local alignment only: no paid fallback.
      geminiApiKey: undefined,
      env,
    });
  try {
    const res = await transcribe({
      path: input.audioPath,
      mimeType: "audio/mp4",
      language: input.language,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    if (res.provider !== "whisper-cli" || res.words.length === 0) return keep;
    const aligned = alignWordsToScript(input.script, res.words);
    if (!aligned) {
      return {
        ...keep,
        note: "Seslendirmenin kelime zamanları whisper ile hizalanamadı; altyazı zamanları tahmini.",
      };
    }
    return { words: aligned, aligned: true };
  } catch (error) {
    input.signal?.throwIfAborted();
    return {
      ...keep,
      note: `Altyazı hizalaması yapılamadı: ${(error as Error).message.slice(0, 160)}`,
    };
  }
}
