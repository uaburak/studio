/**
 * The engine-neutral render → judge → fix loop and the version choice.
 *
 *   first version → judge → revise (with the judge's notes) → judge → [fix while lint errors or
 *   P0 notes remain] → keep the best.
 *
 * "Best": lint is the hard gate for real errors (slides that could not be made, then lint
 * errors); among those, the judge decides (fewer P0, fewer failed criteria, fewer P1); a tie
 * keeps the newer version. When the judge could not run, the lint order alone decides (the
 * behaviour before the judge).
 */
import { type Judgement, judgeCounts } from "./judge.ts";

export interface LoopStats {
  /** Slides that could not be made (render / sanitise / run failures). */
  hardFailures: number;
  /** Lint errors (and other hard checks such as caption numbers). */
  errors: number;
}

export interface Scored {
  stats: LoopStats;
  judgement: Judgement | null;
}

/** Whether `next` (newer) should replace `prev`. */
export function isBetter(next: Scored, prev: Scored): boolean {
  if (next.stats.hardFailures !== prev.stats.hardFailures)
    return next.stats.hardFailures < prev.stats.hardFailures;
  if (next.stats.errors !== prev.stats.errors) return next.stats.errors < prev.stats.errors;
  if (next.judgement && prev.judgement) {
    const a = judgeCounts(next.judgement);
    const b = judgeCounts(prev.judgement);
    if (a.p0 !== b.p0) return a.p0 < b.p0;
    if (a.failed !== b.failed) return a.failed < b.failed;
    if (a.p1 !== b.p1) return a.p1 < b.p1;
  }
  return true;
}

export type PassKind = "revise" | "fix";

export interface CraftLoopOptions<V> {
  first: V;
  stats(version: V): LoopStats;
  /** The independent judge (null when it cannot run or is switched off). */
  judge(version: V): Promise<Judgement | null>;
  /** A new version from the best one so far, with the judge's notes on it. */
  revise(base: V, judgement: Judgement | null, pass: number, kind: PassKind): Promise<V>;
  /** Revise passes in total (the first is the critique pass, the rest fix passes). */
  passes: number;
  /**
   * Run the first (critique) pass even when the judge found no P0/P1 note and lint is clean
   * (default false: a clean, well-judged first version is kept; without a judgement the pass
   * always runs, as before the judge).
   */
  alwaysRevise?: boolean;
}

export interface CraftLoopResult<V> {
  final: V;
  finalJudgement: Judgement | null;
  versions: V[];
  /** The judge's view of each version (same order as `versions`). */
  judgements: (Judgement | null)[];
}

/** Whether pass `pass` should run on `best`. */
export function needsPass(
  pass: number,
  best: Scored,
  alwaysRevise: boolean,
): { run: boolean; kind: PassKind } {
  const { hardFailures, errors } = best.stats;
  const counts = best.judgement ? judgeCounts(best.judgement) : null;
  if (pass === 1) {
    const run =
      alwaysRevise ||
      hardFailures > 0 ||
      errors > 0 ||
      counts === null ||
      counts.p0 + counts.p1 > 0;
    return { run, kind: "revise" };
  }
  return { run: hardFailures > 0 || errors > 0 || (counts?.p0 ?? 0) > 0, kind: "fix" };
}

export async function runCraftLoop<V>(options: CraftLoopOptions<V>): Promise<CraftLoopResult<V>> {
  const judgeOf = async (v: V) =>
    options.stats(v).hardFailures > 0 ? null : await options.judge(v);
  const versions: V[] = [options.first];
  const judgements: (Judgement | null)[] = [await judgeOf(options.first)];
  let best = 0;
  const scored = (i: number): Scored => ({
    stats: options.stats(versions[i] as V),
    judgement: judgements[i] ?? null,
  });
  for (let pass = 1; pass <= options.passes; pass++) {
    const { run, kind } = needsPass(pass, scored(best), options.alwaysRevise ?? false);
    if (!run) break;
    const next = await options.revise(versions[best] as V, judgements[best] ?? null, pass, kind);
    versions.push(next);
    judgements.push(await judgeOf(next));
    const i = versions.length - 1;
    if (isBetter(scored(i), scored(best))) best = i;
  }
  return {
    final: versions[best] as V,
    finalJudgement: judgements[best] ?? null,
    versions,
    judgements,
  };
}
