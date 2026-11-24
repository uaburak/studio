/**
 * Beat grid of a music track (A5), in TypeScript on decoded PCM (no aubio, no Python):
 * spectral-flux onset envelope → tempo by autocorrelation with a log-normal prior around
 * 120 BPM → beats by dynamic programming (Ellis 2007: onsets on beat, steady spacing) →
 * the entry point at the track's strongest bar. A track without a steady beat gets no grid.
 */

export interface BeatAnalysis {
  /** Null when the track has no steady beat. */
  bpm: number | null;
  /** Beat times in track seconds. */
  beats: number[];
  /** Mean onset strength on the beats / mean onset strength (≥ ~1.3: a steady beat). */
  confidence: number;
  durationSec: number;
  /** Where the reel should enter the track: the start of its strongest bar. */
  entrySec: number;
}

const FRAME = 1024;
const HOP = 512;

/** In-place radix-2 FFT (n a power of two). */
function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j] as number, re[i] as number];
      [im[i], im[j]] = [im[j] as number, im[i] as number];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k;
        const b = a + len / 2;
        const br = (re[b] as number) * cr - (im[b] as number) * ci;
        const bi = (re[b] as number) * ci + (im[b] as number) * cr;
        re[b] = (re[a] as number) - br;
        im[b] = (im[a] as number) - bi;
        re[a] = (re[a] as number) + br;
        im[a] = (im[a] as number) + bi;
        const nr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = nr;
      }
    }
  }
}

/** Spectral-flux onset envelope (one value per hop) and the RMS per hop. */
export function onsetEnvelope(
  samples: Float32Array,
  sampleRate: number,
): { env: Float64Array; rms: Float64Array; hopSec: number } {
  const frames = Math.max(0, Math.floor((samples.length - FRAME) / HOP) + 1);
  const env = new Float64Array(frames);
  const rms = new Float64Array(frames);
  const window = new Float64Array(FRAME);
  for (let i = 0; i < FRAME; i++) window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FRAME - 1));
  const re = new Float64Array(FRAME);
  const im = new Float64Array(FRAME);
  let prev = new Float64Array(FRAME / 2 + 1);
  let cur = new Float64Array(FRAME / 2 + 1);
  for (let f = 0; f < frames; f++) {
    const off = f * HOP;
    let energy = 0;
    for (let i = 0; i < FRAME; i++) {
      const s = samples[off + i] ?? 0;
      energy += s * s;
      re[i] = s * (window[i] as number);
      im[i] = 0;
    }
    rms[f] = Math.sqrt(energy / FRAME);
    fft(re, im);
    let flux = 0;
    for (let k = 0; k <= FRAME / 2; k++) {
      const mag = Math.log1p(10 * Math.hypot(re[k] as number, im[k] as number));
      cur[k] = mag;
      if (f > 0) flux += Math.max(0, mag - (prev[k] as number));
    }
    env[f] = flux;
    [prev, cur] = [cur, prev];
  }
  // Local-mean removal (~0.3 s) and half-wave rectification.
  const half = Math.max(1, Math.round((0.15 * sampleRate) / HOP));
  const out = new Float64Array(frames);
  let sum = 0;
  let count = 0;
  for (let i = 0; i < Math.min(frames, half); i++) {
    sum += env[i] as number;
    count++;
  }
  for (let i = 0; i < frames; i++) {
    const add = i + half;
    if (add < frames) {
      sum += env[add] as number;
      count++;
    }
    const drop = i - half - 1;
    if (drop >= 0) {
      sum -= env[drop] as number;
      count--;
    }
    out[i] = Math.max(0, (env[i] as number) - sum / Math.max(1, count));
  }
  let mean = 0;
  for (const v of out) mean += v;
  mean /= Math.max(1, frames);
  let sd = 0;
  for (const v of out) sd += (v - mean) ** 2;
  sd = Math.sqrt(sd / Math.max(1, frames)) || 1;
  for (let i = 0; i < frames; i++) out[i] = (out[i] as number) / sd;
  return { env: out, rms, hopSec: HOP / sampleRate };
}

/** Tempo period in hops: autocorrelation weighted by a log-normal prior at 120 BPM. */
export function estimatePeriod(env: Float64Array, hopSec: number): number | null {
  const minLag = Math.max(2, Math.floor(60 / 200 / hopSec));
  const maxLag = Math.ceil(60 / 55 / hopSec);
  if (env.length < maxLag * 4) return null;
  let bestLag = -1;
  let bestScore = 0;
  const ac = new Float64Array(maxLag + 2);
  for (let lag = minLag - 1; lag <= maxLag + 1; lag++) {
    let s = 0;
    for (let i = 0; i + lag < env.length; i++) s += (env[i] as number) * (env[i + lag] as number);
    ac[lag] = s / (env.length - lag);
  }
  for (let lag = minLag; lag <= maxLag; lag++) {
    const bpm = 60 / (lag * hopSec);
    const prior = Math.exp(-0.5 * (Math.log2(bpm / 120) / 0.9) ** 2);
    const score = (ac[lag] as number) * prior;
    if (score > bestScore) {
      bestScore = score;
      bestLag = lag;
    }
  }
  if (bestLag < 0) return null;
  // Parabolic refinement.
  const a = ac[bestLag - 1] as number;
  const b = ac[bestLag] as number;
  const c = ac[bestLag + 1] as number;
  const denom = a - 2 * b + c;
  const shift = denom !== 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / denom)) : 0;
  return bestLag + shift;
}

/** Dynamic-programming beat tracker (onsets on beats, spacing near `period`). */
export function trackBeats(env: Float64Array, period: number, tightness = 100): number[] {
  const n = env.length;
  if (n === 0 || !(period > 1)) return [];
  const score = new Float64Array(n);
  const back = new Int32Array(n).fill(-1);
  const lo = Math.round(period / 2);
  const hi = Math.round(2 * period);
  for (let t = 0; t < n; t++) {
    let best = Number.NEGATIVE_INFINITY;
    let arg = -1;
    for (let tau = t - hi; tau <= t - lo; tau++) {
      if (tau < 0) continue;
      const pen = Math.log((t - tau) / period);
      const v = (score[tau] as number) - tightness * pen * pen;
      if (v > best) {
        best = v;
        arg = tau;
      }
    }
    score[t] = (env[t] as number) + (arg >= 0 ? Math.max(0, best) : 0);
    back[t] = arg >= 0 && best > 0 ? arg : -1;
  }
  // End on the best score of the last period.
  let end = n - 1;
  let endScore = Number.NEGATIVE_INFINITY;
  for (let t = Math.max(0, n - Math.ceil(period)); t < n; t++) {
    if ((score[t] as number) > endScore) {
      endScore = score[t] as number;
      end = t;
    }
  }
  const beats: number[] = [];
  for (let t = end; t >= 0; t = back[t] as number) {
    beats.push(t);
    if ((back[t] as number) < 0) break;
  }
  return beats.reverse();
}

/** Beat grid and entry point of decoded mono PCM. */
export function analyzeBeats(
  samples: Float32Array,
  sampleRate: number,
  options: { needSec?: number } = {},
): BeatAnalysis {
  const durationSec = samples.length / sampleRate;
  const { env, rms, hopSec } = onsetEnvelope(samples, sampleRate);
  const centre = FRAME / 2 / sampleRate;
  const none = (): BeatAnalysis => ({
    bpm: null,
    beats: [],
    confidence: 0,
    durationSec,
    entrySec: loudEntry(rms, hopSec, durationSec, options.needSec ?? 0),
  });
  const period = estimatePeriod(env, hopSec);
  if (!period) return none();
  const frames = trackBeats(env, period);
  if (frames.length < 8) return none();
  let onBeats = 0;
  for (const f of frames) onBeats += Math.max(env[f] ?? 0, env[f - 1] ?? 0, env[f + 1] ?? 0);
  onBeats /= frames.length;
  let mean = 0;
  for (const v of env) mean += v;
  mean /= Math.max(1, env.length);
  const confidence = mean > 0 ? onBeats / mean : 0;
  if (confidence < 1.3) return { ...none(), confidence };
  const bpm = Math.round((60 / (period * hopSec)) * 10) / 10;
  const beats = frames.map((f) => Math.round((f * hopSec + centre) * 1000) / 1000);
  return {
    bpm,
    beats,
    confidence: Math.round(confidence * 100) / 100,
    durationSec,
    entrySec: barEntry(beats, rms, hopSec, durationSec, options.needSec ?? 0),
  };
}

function meanRms(rms: Float64Array, hopSec: number, from: number, to: number): number {
  const a = Math.max(0, Math.floor(from / hopSec));
  const b = Math.min(rms.length, Math.ceil(to / hopSec));
  let s = 0;
  for (let i = a; i < b; i++) s += rms[i] as number;
  return b > a ? s / (b - a) : 0;
}

/** The first bar (4 beats) at ≥ 70% of the loudest bar's level that leaves `needSec` of music. */
function barEntry(
  beats: readonly number[],
  rms: Float64Array,
  hopSec: number,
  durationSec: number,
  needSec: number,
): number {
  const bars: { start: number; level: number }[] = [];
  for (let i = 0; i + 4 < beats.length; i += 4) {
    const start = beats[i] as number;
    bars.push({ start, level: meanRms(rms, hopSec, start, beats[i + 4] as number) });
  }
  if (bars.length === 0) return 0;
  const max = Math.max(...bars.map((b) => b.level));
  const strong = bars.filter((b) => b.level >= 0.7 * max);
  const fits = strong.find((b) => durationSec - b.start >= needSec);
  return Math.round(((fits ?? strong[0] ?? bars[0])?.start ?? 0) * 1000) / 1000;
}

/** No beat grid: skip a quiet intro (first second at ≥ 50% of the loudest second). */
function loudEntry(
  rms: Float64Array,
  hopSec: number,
  durationSec: number,
  needSec: number,
): number {
  const seconds = Math.floor(durationSec);
  const levels: number[] = [];
  for (let s = 0; s < seconds; s++) levels.push(meanRms(rms, hopSec, s, s + 1));
  const max = Math.max(0, ...levels);
  for (let s = 0; s < levels.length; s++) {
    if ((levels[s] ?? 0) >= 0.5 * max && durationSec - s >= needSec) return s;
  }
  return 0;
}

/** Beat times from track time into reel time, starting at the entry point. */
export function reelBeats(analysis: BeatAnalysis, entrySec: number, durationSec: number): number[] {
  const out: number[] = [];
  if (!analysis.bpm || analysis.beats.length === 0) return out;
  const loop = analysis.durationSec;
  // Looping tracks repeat their grid.
  for (
    let offset = 0;
    offset < durationSec + entrySec + loop && out.length < 2000;
    offset += loop
  ) {
    for (const b of analysis.beats) {
      const t = b + offset - entrySec;
      if (t < 0) continue;
      if (t > durationSec) return out;
      out.push(Math.round(t * 1000) / 1000);
    }
    if (loop <= 0) break;
  }
  return out;
}
