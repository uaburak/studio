/**
 * Word timings for captions (A5): what whisper heard, aligned onto the words of the script
 * (Needleman–Wunsch over normalised tokens), so captions show the script's own spelling and
 * punctuation at the time each word is really spoken. Words whisper missed get times
 * interpolated between their aligned neighbours.
 */
import type { ReelWord } from "@studio/contract";

const FOLD: Record<string, string> = {
  ç: "c",
  ğ: "g",
  ı: "i",
  ö: "o",
  ş: "s",
  ü: "u",
  â: "a",
  î: "i",
  û: "u",
};

export function normToken(word: string): string {
  return word
    .toLocaleLowerCase("tr")
    .replace(/[çğıöşüâîû]/g, (c) => FOLD[c] ?? c)
    .normalize("NFKD")
    .replace(/[^a-z0-9]/g, "");
}

function similar(a: string, b: string): number {
  if (!a || !b) return -2;
  if (a === b) return 3;
  if (a.length >= 3 && b.length >= 3 && (a.startsWith(b) || b.startsWith(a))) return 1;
  // Levenshtein ratio.
  const m = a.length;
  const n = b.length;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(
        (prev[j] ?? 0) + 1,
        (cur[j - 1] ?? 0) + 1,
        (prev[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    prev = cur;
  }
  const ratio = 1 - (prev[n] ?? 0) / Math.max(m, n);
  return ratio >= 0.6 ? 1 : -2;
}

/**
 * Times for each script word from the heard words. Null when too little matches (another
 * language, a failed transcript): keep the provider's own timings then.
 */
export function alignWordsToScript(
  script: string,
  heard: readonly ReelWord[],
  options: { minMatchShare?: number } = {},
): ReelWord[] | null {
  const tokens = script.trim().split(/\s+/).filter(Boolean).slice(0, 1500);
  const hw = heard.slice(0, 1500);
  const n = tokens.length;
  const m = hw.length;
  if (n === 0 || m === 0) return null;
  const a = tokens.map(normToken);
  const b = hw.map((w) => normToken(w.word));
  const GAP = -1;
  const score: Float64Array[] = Array.from({ length: n + 1 }, () => new Float64Array(m + 1));
  const move: Uint8Array[] = Array.from({ length: n + 1 }, () => new Uint8Array(m + 1));
  for (let i = 1; i <= n; i++) {
    (score[i] as Float64Array)[0] = i * GAP;
    (move[i] as Uint8Array)[0] = 1;
  }
  for (let j = 1; j <= m; j++) {
    (score[0] as Float64Array)[j] = j * GAP;
    (move[0] as Uint8Array)[j] = 2;
  }
  for (let i = 1; i <= n; i++) {
    const row = score[i] as Float64Array;
    const up = score[i - 1] as Float64Array;
    for (let j = 1; j <= m; j++) {
      const diag = (up[j - 1] as number) + similar(a[i - 1] ?? "", b[j - 1] ?? "");
      const del = (up[j] as number) + GAP;
      const ins = (row[j - 1] as number) + GAP;
      if (diag >= del && diag >= ins) {
        row[j] = diag;
        (move[i] as Uint8Array)[j] = 0;
      } else if (del >= ins) {
        row[j] = del;
        (move[i] as Uint8Array)[j] = 1;
      } else {
        row[j] = ins;
        (move[i] as Uint8Array)[j] = 2;
      }
    }
  }
  const matched: (ReelWord | null)[] = new Array(n).fill(null);
  let i = n;
  let j = m;
  let hits = 0;
  while (i > 0 && j > 0) {
    const mv = (move[i] as Uint8Array)[j];
    if (mv === 0) {
      if (similar(a[i - 1] ?? "", b[j - 1] ?? "") > 0) {
        const w = hw[j - 1] as ReelWord;
        matched[i - 1] = { word: tokens[i - 1] as string, startMs: w.startMs, endMs: w.endMs };
        hits++;
      }
      i--;
      j--;
    } else if (mv === 1) {
      i--;
    } else {
      j--;
    }
  }
  if (hits / n < (options.minMatchShare ?? 0.5)) return null;
  // Interpolate the gaps by character weight between aligned neighbours.
  const out: ReelWord[] = [];
  let k = 0;
  while (k < n) {
    const hit = matched[k];
    if (hit) {
      const prevEnd = out.at(-1)?.endMs ?? 0;
      const startMs = Math.max(hit.startMs, prevEnd);
      out.push({ word: hit.word.slice(0, 60), startMs, endMs: Math.max(startMs + 40, hit.endMs) });
      k++;
      continue;
    }
    let e = k;
    while (e < n && !matched[e]) e++;
    const from = out.at(-1)?.endMs ?? Math.max(0, (matched[e]?.startMs ?? 0) - 400 * (e - k));
    const to = matched[e]?.startMs ?? from + 400 * (e - k);
    const span = Math.max((e - k) * 80, to - from);
    const weights = tokens.slice(k, e).map((t) => Math.max(1, t.length));
    const total = weights.reduce((x, y) => x + y, 0);
    let cursor = from;
    for (let q = k; q < e; q++) {
      const dur = ((weights[q - k] ?? 1) / total) * span;
      out.push({
        word: (tokens[q] as string).slice(0, 60),
        startMs: Math.round(cursor),
        endMs: Math.round(cursor + Math.max(40, dur)),
      });
      cursor += dur;
    }
    k = e;
  }
  return out;
}
