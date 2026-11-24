/**
 * Reel sound finishing (A5): voice-over and music bed mixed with the music ducked under the
 * voice (sidechain compression keyed by the voice), then loudness-normalised with ffmpeg's
 * `loudnorm` in two passes to −14 LUFS integrated, true peak ≤ −1 dBTP (target −1.5 for the AAC
 * encode's headroom). Every level is measured and returned for the log and the version note;
 * nobody listens, so the numbers are the check.
 */
import path from "node:path";
import type { FfmpegRunner } from "./ffmpeg.ts";

export const LOUDNESS_TARGET = { i: -14, tp: -1.5, lra: 11, maxTp: -1 } as const;

/** Music level under a voice before ducking, and with no voice. */
export const MUSIC_GAIN = { underVoice: 0.32, alone: 1 } as const;

export interface LoudnessReading {
  /** Integrated loudness (LUFS). */
  i: number;
  /** True peak (dBTP). */
  tp: number;
  lra: number;
  thresh: number;
  offset: number;
}

/** The JSON block `loudnorm=print_format=json` prints at the end of stderr. */
export function parseLoudnormJson(stderr: string): Record<string, string> | null {
  const start = stderr.lastIndexOf("{");
  const end = stderr.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const obj = JSON.parse(stderr.slice(start, end + 1)) as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(obj)) out[k] = String(v);
    return out;
  } catch {
    return null;
  }
}

function num(v: string | undefined): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : Number.NEGATIVE_INFINITY;
}

export function readingFrom(
  json: Record<string, string>,
  prefix: "input" | "output",
): LoudnessReading {
  return {
    i: num(json[`${prefix}_i`]),
    tp: num(json[`${prefix}_tp`]),
    lra: num(json[`${prefix}_lra`]),
    thresh: num(json[`${prefix}_thresh`]),
    offset: num(json.target_offset),
  };
}

/** Measure a file's loudness (first loudnorm pass). Null when ffmpeg printed no reading. */
export async function measureLoudness(
  ffmpeg: FfmpegRunner,
  file: string,
  signal?: AbortSignal,
): Promise<LoudnessReading | null> {
  const res = await ffmpeg(
    [
      "-hide_banner",
      "-nostats",
      "-i",
      file,
      "-vn",
      "-af",
      `loudnorm=I=${LOUDNESS_TARGET.i}:TP=${LOUDNESS_TARGET.tp}:LRA=${LOUDNESS_TARGET.lra}:print_format=json`,
      "-f",
      "null",
      "-",
    ],
    signal ? { signal } : {},
  );
  const json = parseLoudnormJson(res.stderr);
  return json ? readingFrom(json, "input") : null;
}

export interface MixInput {
  ffmpeg: FfmpegRunner;
  workDir: string;
  durationSec: number;
  voice?: { path: string } | null;
  music?: { path: string; startSec: number } | null;
  signal?: AbortSignal;
}

export interface MixResult {
  /** 48 kHz stereo WAV, normalised (or the plain mix when it could not be measured). */
  path: string;
  before: LoudnessReading | null;
  after: LoudnessReading | null;
  normalized: boolean;
  ducked: boolean;
}

const NORM = "aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo";

/** Filter graph of the mix pass (exported for tests). */
export function buildMixArgs(
  input: Omit<MixInput, "ffmpeg" | "signal">,
  outPath: string,
): string[] {
  const d = Math.max(0.5, input.durationSec);
  const ds = d.toFixed(3);
  const args = ["-hide_banner", "-v", "error", "-y"];
  let idx = 0;
  let voiceIdx = -1;
  let musicIdx = -1;
  if (input.voice) {
    args.push("-i", input.voice.path);
    voiceIdx = idx++;
  }
  if (input.music) {
    args.push("-stream_loop", "-1");
    if (input.music.startSec > 0) args.push("-ss", input.music.startSec.toFixed(3));
    args.push("-i", input.music.path);
    musicIdx = idx++;
  }
  const filters: string[] = [];
  const fadeOut = Math.min(1.2, d / 4);
  if (musicIdx >= 0) {
    const gain = voiceIdx >= 0 ? MUSIC_GAIN.underVoice : MUSIC_GAIN.alone;
    filters.push(
      `[${musicIdx}:a]${NORM},atrim=0:${ds},asetpts=N/SR/TB,afade=t=in:st=0:d=0.15,afade=t=out:st=${(d - fadeOut).toFixed(3)}:d=${fadeOut.toFixed(3)},volume=${gain}[m]`,
    );
  }
  if (voiceIdx >= 0) filters.push(`[${voiceIdx}:a]${NORM},apad=whole_dur=${ds}[v]`);
  if (voiceIdx >= 0 && musicIdx >= 0) {
    filters.push(
      "[v]asplit=2[v1][vk]",
      // The voice keys the compressor: the bed drops ~10–12 dB while words are spoken.
      "[m][vk]sidechaincompress=threshold=0.025:ratio=8:attack=20:release=400:makeup=1[md]",
      `[v1][md]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,atrim=0:${ds}[out]`,
    );
  } else if (voiceIdx >= 0) {
    filters.push(`[v]atrim=0:${ds}[out]`);
  } else {
    filters.push("[m]anull[out]");
  }
  args.push(
    "-filter_complex",
    filters.join(";"),
    "-map",
    "[out]",
    "-t",
    ds,
    "-ar",
    "48000",
    "-ac",
    "2",
    "-c:a",
    "pcm_f32le",
    outPath,
  );
  return args;
}

/** Mix, measure, normalise (second pass with the measured values), measure again. */
export async function mixReelAudio(input: MixInput): Promise<MixResult | null> {
  if (!input.voice && !input.music) return null;
  const opts = input.signal ? { signal: input.signal } : {};
  const mix = path.join(input.workDir, "mix.wav");
  await input.ffmpeg(buildMixArgs(input, mix), opts);
  const before = await measureLoudness(input.ffmpeg, mix, input.signal).catch(() => null);
  const ducked = Boolean(input.voice && input.music);
  if (!before || !Number.isFinite(before.i) || before.i < -70) {
    return { path: mix, before, after: null, normalized: false, ducked };
  }
  const out = path.join(input.workDir, "mix-norm.wav");
  const res = await input.ffmpeg(
    [
      "-hide_banner",
      "-nostats",
      "-y",
      "-i",
      mix,
      "-af",
      `${[
        `loudnorm=I=${LOUDNESS_TARGET.i}:TP=${LOUDNESS_TARGET.tp}:LRA=${LOUDNESS_TARGET.lra}`,
        `measured_I=${before.i}:measured_TP=${before.tp}:measured_LRA=${before.lra}`,
        `measured_thresh=${before.thresh}:offset=${before.offset}:linear=true:print_format=json`,
      ].join(":")},aresample=48000`,
      "-ar",
      "48000",
      "-ac",
      "2",
      "-c:a",
      "pcm_f32le",
      out,
    ],
    opts,
  );
  const json = parseLoudnormJson(res.stderr);
  return {
    path: out,
    before,
    after: json ? readingFrom(json, "output") : null,
    normalized: true,
    ducked,
  };
}

/** "-14,1 LUFS, tepe -1,6 dBTP" */
export function loudnessLabel(r: LoudnessReading): string {
  const f = (n: number) => n.toFixed(1).replace(".", ",");
  return `${f(r.i)} LUFS, tepe ${f(r.tp)} dBTP`;
}

/** Turkish problems of a final reading (empty: within target). */
export function loudnessIssues(r: LoudnessReading): string[] {
  const out: string[] = [];
  if (Math.abs(r.i - LOUDNESS_TARGET.i) > 1.5)
    out.push(`ses yüksekliği ${loudnessLabel(r)} (hedef −14 LUFS)`);
  if (r.tp > LOUDNESS_TARGET.maxTp + 0.05)
    out.push(`tepe seviyesi ${r.tp.toFixed(1)} dBTP (en fazla −1)`);
  return out;
}
