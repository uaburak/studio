// How long a post takes from "Düzenle" to a canvas that takes edits, stage by stage, as
// `performance.mark` / `performance.measure` entries (`studio:open:<stage>`, each from the stage
// before it; `studio:open:total` from the click). Development prints one line per open in the
// console; a build stays silent (the entries are there for a profiler or a benchmark to read:
// scripts/bench-editor-open.mjs).
//
//   start      "Düzenle" (posts/store.ts `open`)
//   detail     the post and its version are in (post-detail.tsx)
//   workspace  the editor's code is loaded and its workspace mounted (workspace.tsx, lazy)
//   open       the brand's kit is known: the session starts opening the version
//   draft      this Mac's draft of the post was read
//   bundle     the version's Wecra document (`.wecra`) was fetched
//   images     its pictures were fetched (before the canvas shows when they are awaited)
//   document   the document is ready for the editor (or the HTML import is queued)
//   engine     Wecra's engine is up on it (EditorApp's onReady)
//   import     an HTML version's slides were imported (import path only)
//   styles     the brand's styles were readied (brand-styles.ts)
//   ready      the canvas takes edits
//   images-in  every picture is on the canvas (after `ready` when they come in later)
//
// One open is measured at a time: another "Düzenle" starts over.

export type OpenStage =
  | "detail"
  | "workspace"
  | "open"
  | "draft"
  | "bundle"
  | "images"
  | "document"
  | "engine"
  | "import"
  | "styles"
  | "ready"
  | "images-in";

export const OPEN_TIMING_PREFIX = "studio:open:";

/** The stages of one open, in ms from "Düzenle". */
export interface OpenTiming {
  contentId: string;
  outcome: "ready" | "error" | "fallback";
  total: number;
  stages: { stage: OpenStage; at: number; ms: number }[];
}

interface Run {
  contentId: string;
  started: number;
  last: number;
  stages: { stage: OpenStage; at: number; ms: number }[];
  done: OpenTiming | null;
}

let run: Run | null = null;

const perf = (): Performance | null =>
  typeof performance !== "undefined" &&
  typeof performance.mark === "function" &&
  typeof performance.measure === "function"
    ? performance
    : null;

const name = (stage: string) => `${OPEN_TIMING_PREFIX}${stage}`;

function clearEntries(p: Performance): void {
  for (const entry of [...p.getEntriesByType("mark"), ...p.getEntriesByType("measure")]) {
    if (!entry.name.startsWith(OPEN_TIMING_PREFIX)) continue;
    if (entry.entryType === "mark") p.clearMarks(entry.name);
    else p.clearMeasures(entry.name);
  }
}

/** "Düzenle" was pressed on `contentId`: a new measurement (the previous one is dropped). */
export function beginEditorOpen(contentId: string): void {
  const p = perf();
  if (!p) return;
  clearEntries(p);
  const now = p.now();
  p.mark(name("start"));
  run = { contentId, started: now, last: now, stages: [], done: null };
}

/** A stage of the open in progress was reached (ignored when none is measured). */
export function markEditorOpen(stage: OpenStage): void {
  const p = perf();
  const r = run;
  if (!p || !r) return;
  // After `ready` only the pictures arriving count.
  if (r.done && stage !== "images-in") return;
  if (r.stages.some((s) => s.stage === stage)) return;
  const now = p.now();
  const from = r.done ? "start" : (r.stages.at(-1)?.stage ?? "start");
  p.mark(name(stage));
  try {
    p.measure(name(stage), name(from), name(stage));
  } catch {
    // a mark cleared meanwhile
  }
  r.stages.push({ stage, at: now - r.started, ms: now - (r.done ? r.started : r.last) });
  r.last = now;
  if (r.done && stage === "images-in") {
    r.done = { ...r.done, stages: [...r.stages] };
    log(r.done);
  }
}

/** The canvas takes edits (or the open ended otherwise): the total, and a line in development. */
export function endEditorOpen(outcome: OpenTiming["outcome"] = "ready"): OpenTiming | null {
  const p = perf();
  const r = run;
  if (!p || !r || r.done) return null;
  markEditorOpen("ready");
  try {
    p.measure(name("total"), name("start"), name("ready"));
  } catch {
    // a mark cleared meanwhile
  }
  const total = r.stages.at(-1)?.at ?? 0;
  r.done = { contentId: r.contentId, outcome, total, stages: [...r.stages] };
  log(r.done);
  return r.done;
}

/** The last open measured (tests, the benchmark). */
export function lastEditorOpen(): OpenTiming | null {
  return run?.done ?? null;
}

const ms = (v: number) => `${Math.round(v)}`;

/** One line: `düzenle→tuval 1234 ms (ready) · detail 12 · workspace 340 · …`. */
export function describeOpenTiming(t: OpenTiming): string {
  const parts = t.stages.map((s) =>
    s.stage === "images-in" ? `images-in @${ms(s.at)}` : `${s.stage} ${ms(s.ms)}`,
  );
  return `düzenle→tuval ${ms(t.total)} ms (${t.outcome}) · ${parts.join(" · ")}`;
}

/** Development only (the build is silent; tests too). */
function log(t: OpenTiming): void {
  if (!import.meta.env.DEV || import.meta.env.MODE === "test") return;
  console.info(`[açılış] ${describeOpenTiming(t)}`);
}
