// The Wecra engine's design loop on the canvas runner (`canvas.session`, contract job.ts): the
// design agent works on a post's Wecra document the way Wecra's own agent works on an open file —
// one tool call at a time, reading back what it made — while this page holds the document.
//
// - `open`: a blank Wecra document (one white frame per slide, "Kare 1" … as `canvas.create` makes
//   it) with the brand's fonts, kept here as a session (its pictures, Wecra's tool environment).
//   At most `MAX_SESSIONS` at once — a full canvas is a wait, not a failure: the open job waits
//   for a place (`OPEN_WAIT_MS` at most, progress all along, its cancel ends the wait) without
//   holding the page's turn; one idle for its `idleMs` (the worker loop's budget; default
//   `SESSION_IDLE_MS`) ends by itself;
// - `tools`: Wecra's tools, instructions and skills (tool-surface.ts);
// - `call`: one tool on the session's document — Wecra's own `runTool` (the code Wecra's agents
//   run), with Studio's rules: pictures by `assetId` (operations.ts), `"frame:N"` for the N-th
//   slide frame, new layers inside a slide (never loose on the page), the slide frames
//   themselves fixed (`set_slide_count` adds or removes slides), only the engine commands that
//   shape layers; a screenshot waits for the fonts and full pictures; Studio's `check_design`;
// - `check`: the review (review.ts) and, on request, each slide's render;
// - `commit`: the document becomes the post's version exactly as `canvas.create` stores one
//   (renders, facts, the bundle, checks) — the post must still be at the version the session
//   started from;
// - `close`: the session ends without a version.
//
// The worker reaches these through the hub (a `canvas.session` job) or, after `open`, directly
// through the Mac app's main process (main/canvas/session-server.ts): the same handler.

import type { ToolResult } from "@shared/agents/tools";
import {
  CANVAS_EDIT_TOOLS,
  CANVAS_SESSION_MAX_IDLE_MS,
  type CanvasEditTool,
  type CanvasReviewProblem,
  type CanvasSessionCallOutput,
  type CanvasSessionCheckOutput,
  type CanvasSessionCommitOutput,
  type CanvasSessionOpenOutput,
  CanvasSessionPayload,
  type CanvasSessionToolsOutput,
  type Content,
  type Job,
  type Platform,
  resolveCanvasFrameRefs,
} from "@studio/contract";
import { runTool, type ToolEnv } from "@/editor/agents/mcpTools";
import { pageFrames } from "@/editor/exporting";
import { EMPTY_DOCUMENT } from "@/editor/fixtures";
import { BundleImages } from "../post-editor/wecra/bundle.ts";
import { canvasFrames, frameBlocker, postFormat } from "../post-editor/wecra/frames.ts";
import { captureDocument, createCanvasVersion, slideFrames } from "../post-editor/wecra/save.ts";
import { DEVICE_FRAME_TOOL, placeDeviceFrame } from "./device-frame.ts";
import { headlessToolEnv, resolveImages } from "./operations.ts";
import { reviewSession } from "./review.ts";
import {
  blankFrames,
  CanvasJobError,
  type CanvasRunnerDeps,
  check,
  FRAME_GAP,
  LOCKED,
  type OpenedEditor,
  picturesReady,
  requirePictures,
  servePictures,
} from "./run.ts";
import {
  getSkill,
  isSessionTool,
  SESSION_ENGINE_COMMANDS,
  sessionToolSurface,
  wecraAppVersion,
} from "./tool-surface.ts";

/**
 * A session nobody called for this long ends (the worker's loop is long over). The worker names
 * its loop's own budget when it opens one (`idleMs`: the model may think for minutes between two
 * calls); this is the default, `CANVAS_SESSION_MAX_IDLE_MS` the cap.
 */
export const SESSION_IDLE_MS = 30 * 60_000;
/** Sessions open at once (each holds a Wecra document and its pictures). */
export const MAX_SESSIONS = 3;
/**
 * How long an `open` waits for a place while the canvas is full (the worker's own budget for it,
 * apps/worker wecra/session.ts `CANVAS_OPEN_WAIT_MS`); then it fails as before ("şu an N tasarım
 * sürüyor", the worker's `isCanvasBusy`) and the generation is retried later.
 */
export const OPEN_WAIT_MS = 15 * 60_000;
/** While it waits: the abandoned designs are looked for again and progress is said this often. */
export const OPEN_WAIT_POLL_MS = 15_000;
/** A screenshot or a render waits this long for the full pictures. */
const PICTURES_WAIT_MS = 15_000;

const EDIT_TOOLS = new Set<string>(CANVAS_EDIT_TOOLS);
const READ_TOOLS = new Set([
  "get_selection",
  "get_metadata",
  "get_design_context",
  "get_screenshot",
  "get_variable_defs",
  "describe_schema",
  "get_skill",
]);

interface Session {
  id: string;
  content: Pick<Content, "id" | "brandId" | "type" | "title" | "targetPlatforms">;
  baseVersion: number | null;
  size: { width: number; height: number };
  min: number;
  max: number;
  platforms: Platform[];
  generateJobId: string | undefined;
  /** How long it waits for its next call (see SESSION_IDLE_MS). */
  idleMs: number;
  editor: OpenedEditor;
  images: BundleImages;
  env: ToolEnv & { dispose(): void };
  timer: ReturnType<typeof setTimeout> | undefined;
  /** Calls run one after another (the model may send several at once). */
  queue: Promise<unknown>;
}

const sessions = new Map<string, Session>();
/** Opens waiting for a place: woken when a session ends. */
const placeWaiters = new Set<() => void>();

/** Sessions open now (tests, the page's own bookkeeping). */
export function openSessions(): number {
  return sessions.size;
}

function endSession(s: Session): void {
  clearTimeout(s.timer);
  sessions.delete(s.id);
  try {
    s.env.dispose();
  } finally {
    s.editor.close();
    for (const wake of [...placeWaiters]) wake();
  }
}

/** Every session ends (the page is going, tests). */
export function closeAllSessions(): void {
  for (const s of [...sessions.values()]) endSession(s);
}

function touch(s: Session): void {
  clearTimeout(s.timer);
  s.timer = setTimeout(() => {
    if (sessions.get(s.id) === s) endSession(s);
  }, s.idleMs);
}

function sessionOf(id: string): Session {
  const s = sessions.get(id);
  if (!s)
    throw new CanvasJobError(
      "Tuval oturumu bulunamadı (bitti ya da Mac uygulaması yeniden başladı); tasarım yeniden başlatılmalı.",
    );
  return s;
}

const refused = (text: string): CanvasSessionCallOutput => ({
  ok: false,
  content: [{ type: "text", text }],
  touched: [],
});

/** Every id an argument object names (nodeId, nodeIds, parentId; nested updates / nodes). */
function idsOf(args: Record<string, unknown>, keys: readonly string[]): string[] {
  const out: string[] = [];
  for (const k of keys) {
    const v = args[k];
    if (typeof v === "string") out.push(v);
    else if (Array.isArray(v)) for (const x of v) if (typeof x === "string") out.push(x);
  }
  return out;
}

/**
 * Why a call may not run here (null: it may): Studio's rules on top of Wecra's (see the top). The
 * slide frames are the post's slides: only their content and look change.
 */
export function sessionGuard(
  tool: string,
  args: Record<string, unknown>,
  frames: readonly string[],
  page: string,
): string | null {
  const frame = new Set(frames);
  const onFrames = (keys: readonly string[]) => idsOf(args, keys).filter((id) => frame.has(id));
  switch (tool) {
    case "delete_nodes":
    case "duplicate_nodes":
    case "reparent_nodes":
    case "pathfinder":
      if (onFrames(["nodeIds", "nodeId"]).length)
        return `${tool}: a slide frame can't be ${tool === "delete_nodes" ? "deleted" : tool === "duplicate_nodes" ? "duplicated" : "moved or combined"} — the slide frames are the post's slides (set_slide_count adds or removes slides). Work on their layers.`;
      if ((tool === "duplicate_nodes" || tool === "reparent_nodes") && args.parentId === page)
        return `${tool}: layers go inside a slide frame (parentId: a slide frame or a layer in it), never loose on the page.`;
      return null;
    case "create_nodes":
      if (typeof args.parentId !== "string" || !args.parentId || args.parentId === page)
        return 'create_nodes: give parentId — a slide frame ("frame:1", or its id) or a layer inside one. Layers loose on the page are not part of the post.';
      return null;
    case "place_image":
      if (
        (typeof args.nodeId !== "string" || !args.nodeId) &&
        (typeof args.parentId !== "string" || !args.parentId || args.parentId === page)
      )
        return "place_image: give nodeId (the layer to fill) or parentId (a slide frame or a layer in it) with x / y.";
      return null;
    case "run_command": {
      if (typeof args.command === "string")
        return "run_command: editor commands aren't available here; use engineCommand (one of the shape and layer commands listed in the tool's description).";
      const name = typeof args.engineCommand === "string" ? args.engineCommand.toUpperCase() : "";
      if (!SESSION_ENGINE_COMMANDS.has(name))
        return `run_command: ${name || "(no engineCommand)"} isn't available here. Available: ${[...SESSION_ENGINE_COMMANDS].join(", ")}.`;
      if (onFrames(["nodeIds", "nodeId"]).length)
        return "run_command: not on a slide frame itself (the post's slides stay as they are); give the layers inside it.";
      return null;
    }
    default:
      return null;
  }
}

/** The slide frames' ids in reading order. */
const frameIdsOf = (ed: OpenedEditor["ed"]) => pageFrames(ed).map((f) => f.ref);

/** Slide frames that are no longer the post's size or are hidden: said with the result. */
function frameNotes(s: Session): string[] {
  const out: string[] = [];
  for (const [i, f] of canvasFrames(s.editor.ed).entries()) {
    if (!f.visible) out.push(`Slide frame ${i + 1} (${f.guid}) is hidden: show it again.`);
    else if (f.width !== s.size.width || f.height !== s.size.height)
      out.push(
        `Slide frame ${i + 1} (${f.guid}) is now ${f.width}×${f.height}; every slide is ${s.size.width}×${s.size.height}: set its width / height back (update_nodes) and don't let it hug its content.`,
      );
  }
  return out;
}

/**
 * Designs nobody will finish give their place back before a new one opens:
 * - an earlier attempt of the same generation job (the job was retried; its old design is over);
 * - when the canvas is full, a design whose generation job no longer runs (it failed, was handed
 *   back or cancelled while its session waited for calls — its idle time would hold the place for
 *   up to an hour, and every other design would wait behind it).
 */
export async function reclaimSessions(
  generateJobId: string | undefined,
  deps: Pick<CanvasRunnerDeps, "api">,
): Promise<void> {
  if (generateJobId)
    for (const s of [...sessions.values()]) if (s.generateJobId === generateJobId) endSession(s);
  const jobs = deps.api.jobs;
  if (sessions.size < MAX_SESSIONS || !jobs) return;
  for (const s of [...sessions.values()]) {
    if (!s.generateJobId) continue;
    try {
      const job = await jobs.get(s.generateJobId);
      if (job.status !== "running" && sessions.get(s.id) === s) endSession(s);
    } catch (error) {
      if ((error as { status?: number }).status === 404 && sessions.get(s.id) === s) endSession(s);
    }
  }
}

/** Resolves when a session ends, after `ms`, or when `signal` aborts (whichever comes first). */
function placeFreed(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      placeWaiters.delete(done);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    placeWaiters.add(done);
    signal?.addEventListener("abort", done, { once: true });
    if (signal?.aborted) done();
  });
}

/**
 * Waits until the canvas has a place for one more design. A full canvas is not an error: the open
 * job stays running (progress keeps it alive on the hub and in the main process) and hands the
 * page's turn on while it waits, so the open designs' calls go on and end them. The job's cancel
 * (the worker gave up) ends the wait. Only after `OPEN_WAIT_MS` — or on a page that cannot hand its
 * turn on — does it fail as before.
 */
async function waitForPlace(
  payload: Extract<CanvasSessionPayload, { action: "open" }>,
  deps: CanvasRunnerDeps,
): Promise<void> {
  const until = Date.now() + OPEN_WAIT_MS;
  for (;;) {
    await reclaimSessions(payload.generateJobId, deps);
    if (sessions.size < MAX_SESSIONS) return;
    check(deps.signal);
    const left = until - Date.now();
    if (left <= 0 || !deps.yieldTurn)
      throw new CanvasJobError(
        `Mac'teki tuvalde şu an ${sessions.size} tasarım sürüyor; biri bitince yeniden denenecek.`,
      );
    deps.progress?.(
      0.1,
      `Mac'teki tuvalde ${sessions.size} tasarım sürüyor; yer açılması bekleniyor`,
    );
    await deps.yieldTurn(placeFreed(Math.min(OPEN_WAIT_POLL_MS, left), deps.signal));
  }
}

async function openSession(
  payload: Extract<CanvasSessionPayload, { action: "open" }>,
  job: Job,
  deps: CanvasRunnerDeps,
): Promise<CanvasSessionOpenOutput> {
  const contentId = job.contentId;
  if (!contentId) throw new CanvasJobError("canvas.session işi için contentId gerekli.");
  if (sessions.has(payload.sessionId)) throw new CanvasJobError("Bu tuval oturumu zaten açık.");
  await waitForPlace(payload, deps);
  check(deps.signal);
  if (sessions.has(payload.sessionId)) throw new CanvasJobError("Bu tuval oturumu zaten açık.");
  const content = await deps.api.contents.get(contentId);
  if (LOCKED.has(content.status))
    throw new CanvasJobError(`“${content.title}” yayında ya da yayınlanıyor; değiştirilemez.`);
  const current = content.currentVersion?.version ?? null;
  if (current !== (payload.baseVersion ?? null))
    throw new CanvasJobError(
      `Post değişti: güncel sürüm v${current ?? "-"}, tasarım ${payload.baseVersion ? `v${payload.baseVersion}` : "sürümsüz post"} için başlatıldı. Hiçbir şey değişmedi.`,
    );
  const size = { width: payload.width, height: payload.height };
  const min = payload.minSlides ?? payload.slides;
  const max = Math.max(payload.maxSlides ?? payload.slides, min);
  for (const n of new Set([min, payload.slides, max])) {
    const blocker = frameBlocker(
      content.type,
      Array.from({ length: n }, (_, i) => ({
        guid: String(i),
        name: `Kare ${i + 1}`,
        visible: true,
        ...size,
      })),
      postFormat(content.type, size),
    );
    if (blocker) throw new CanvasJobError(`Boş tuval kurulamadı: ${blocker}`);
  }
  check(deps.signal);
  deps.progress?.(0.2, "Boş tuval hazırlanıyor");
  await deps.prepareFonts(content.brandId);
  const images = new BundleImages();
  const editor = await deps.openEditor(structuredClone(EMPTY_DOCUMENT), images, content.title);
  servePictures(editor.ed);
  let env: (ToolEnv & { dispose(): void }) | null = null;
  try {
    const frameIds = await blankFrames(editor.ed, payload.slides, size);
    if (frameIds.length !== payload.slides)
      throw new CanvasJobError(
        `Boş kareler oluşturulamadı (${frameIds.length}/${payload.slides}).`,
      );
    env = headlessToolEnv(editor.ed);
    const session: Session = {
      id: payload.sessionId,
      content: {
        id: content.id,
        brandId: content.brandId,
        type: content.type,
        title: content.title,
        targetPlatforms: content.targetPlatforms,
      },
      baseVersion: current,
      size,
      min,
      max,
      platforms: payload.platforms?.length ? payload.platforms : content.targetPlatforms,
      generateJobId: payload.generateJobId,
      idleMs: Math.min(payload.idleMs ?? SESSION_IDLE_MS, CANVAS_SESSION_MAX_IDLE_MS),
      editor,
      images,
      env,
      timer: undefined,
      queue: Promise.resolve(),
    };
    sessions.set(session.id, session);
    touch(session);
    const version = wecraAppVersion();
    return {
      sessionId: session.id,
      contentId: content.id,
      frameIds,
      ...(version ? { wecraVersion: version } : {}),
    };
  } catch (e) {
    env?.dispose();
    editor.close();
    throw e;
  }
}

/** `set_slide_count {count}`: blank frames added at the end, or the last ones removed. */
async function setSlideCount(s: Session, args: Record<string, unknown>): Promise<ToolResult> {
  const count = typeof args.count === "number" ? Math.round(args.count) : Number.NaN;
  if (!Number.isFinite(count) || count < s.min || count > s.max)
    return {
      content: [
        {
          type: "text",
          text:
            s.min === s.max
              ? `This post has exactly ${s.min} slide(s).`
              : `count: ${s.min}–${s.max} slides for this post.`,
        },
      ],
      isError: true,
    };
  const ed = s.editor.ed;
  const frames = frameIdsOf(ed);
  if (count > frames.length) {
    const nodes = Array.from({ length: count - frames.length }, (_, k) => {
      const i = frames.length + k;
      return {
        type: "FRAME",
        name: `Kare ${i + 1}`,
        x: i * (s.size.width + FRAME_GAP),
        y: 0,
        width: s.size.width,
        height: s.size.height,
        fills: "#FFFFFF",
        clipsContent: true,
      };
    }).reverse();
    const r = await runTool(s.env, "create_nodes", { parentId: ed.store.page, nodes });
    if (r.isError) return r;
  } else if (count < frames.length) {
    const r = await runTool(s.env, "delete_nodes", { nodeIds: frames.slice(count) });
    if (r.isError) return r;
  }
  const now = frameIdsOf(ed);
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify({
          slides: now.length,
          frames: now.map((id, i) => ({ slide: i + 1, frameId: id, ref: `frame:${i + 1}` })),
        }),
      },
    ],
    touched: now,
  };
}

function toCallOutput(r: ToolResult, notes: readonly string[] = []): CanvasSessionCallOutput {
  const content: CanvasSessionCallOutput["content"] = [];
  for (const c of r.content) {
    if (c.type === "text") content.push({ type: "text", text: c.text });
    else if (c.type === "image")
      content.push({ type: "image", data: c.data, mimeType: c.mimeType });
    if (content.length >= 19) break;
  }
  if (notes.length) content.push({ type: "text", text: notes.join("\n") });
  return { ok: !r.isError, content, touched: (r.touched ?? []).slice(0, 500) };
}

async function callTool(
  s: Session,
  payload: Extract<CanvasSessionPayload, { action: "call" }>,
  deps: CanvasRunnerDeps,
): Promise<CanvasSessionCallOutput> {
  const ed = s.editor.ed;
  const tool = payload.tool;
  if (!isSessionTool(tool))
    return refused(`${tool} isn't available in this session (tools/list lists the ones that are).`);
  const frames = frameIdsOf(ed);
  const args = resolveCanvasFrameRefs(payload.args, frames);
  if (tool === "get_skill") return toCallOutput(getSkill(args.name));
  if (tool === "set_slide_count") {
    const r = await setSlideCount(s, args);
    await deps.settle(ed);
    return { ...toCallOutput(r), frameIds: frameIdsOf(ed) };
  }
  if (tool === "check_design") {
    await deps.settle(ed);
    await picturesReady(ed, PICTURES_WAIT_MS);
    const review = reviewOf(s, typeof args.slide === "number" ? args.slide : undefined);
    return {
      ok: true,
      content: [{ type: "text", text: JSON.stringify(review) }],
      touched: [],
    };
  }
  if (tool === DEVICE_FRAME_TOOL) {
    // Layers go inside a slide like every create_nodes (the same rule, its own name).
    const why = sessionGuard("create_nodes", args, frames, ed.store.page);
    if (why) return refused(why.replace(/^create_nodes/, DEVICE_FRAME_TOOL));
    const r = await placeDeviceFrame(s.env, args, deps);
    await deps.settle(ed);
    return { ...toCallOutput(r, frameNotes(s)), frameIds: frameIdsOf(ed) };
  }
  const why = sessionGuard(tool, args, frames, ed.store.page);
  if (why) return refused(why);
  let resolved: Record<string, unknown> = args;
  if (EDIT_TOOLS.has(tool)) {
    try {
      resolved = await resolveImages({ tool: tool as CanvasEditTool, args }, deps);
    } catch (e) {
      return refused(e instanceof Error ? e.message : String(e));
    }
  }
  if (tool === "get_screenshot" || tool === "get_design_context" || tool === "get_metadata") {
    await deps.settle(ed);
    if (tool === "get_screenshot") await picturesReady(ed, PICTURES_WAIT_MS);
  }
  const r = await runTool(s.env, tool, resolved);
  if (READ_TOOLS.has(tool)) return toCallOutput(r);
  // A write: the fonts and the layout it asked for are in before the next read.
  await deps.settle(ed);
  return { ...toCallOutput(r, frameNotes(s)), frameIds: frameIdsOf(ed) };
}

function reviewOf(s: Session, slide?: number): CanvasSessionCheckOutput {
  const review = reviewSession(s.editor.ed, {
    type: s.content.type,
    platforms: s.platforms,
    images: s.images,
    ...(slide ? { slide } : {}),
  });
  const problems: CanvasReviewProblem[] = [...review.problems];
  for (const note of frameNotes(s))
    problems.push({ slide: 1, kind: "slide_frame", blocking: true, detail: note.slice(0, 600) });
  const blocker = frameBlocker(
    s.content.type,
    canvasFrames(s.editor.ed),
    postFormat(s.content.type, s.size),
  );
  if (blocker && !frameNotes(s).length)
    problems.push({ slide: 1, kind: "slide_frame", blocking: true, detail: blocker.slice(0, 600) });
  return { slides: review.slides, problems: problems.slice(0, 200) };
}

async function checkSession(
  s: Session,
  payload: Extract<CanvasSessionPayload, { action: "check" }>,
  deps: CanvasRunnerDeps,
): Promise<CanvasSessionCheckOutput> {
  const ed = s.editor.ed;
  await deps.settle(ed);
  await picturesReady(ed, PICTURES_WAIT_MS);
  const out = reviewOf(s);
  if (!payload.renders) return out;
  const renders: NonNullable<CanvasSessionCheckOutput["renders"]> = [];
  for (const [i, id] of frameIdsOf(ed).entries()) {
    const r = await runTool(s.env, "get_screenshot", {
      nodeId: id,
      maxSize: payload.renderMaxEdge ?? 1024,
    });
    const image = r.content.find((c) => c.type === "image") as
      | { type: "image"; data: string; mimeType: string }
      | undefined;
    if (image) renders.push({ slide: i + 1, data: image.data, mimeType: image.mimeType });
  }
  return { ...out, renders };
}

async function commitSession(
  s: Session,
  payload: Extract<CanvasSessionPayload, { action: "commit" }>,
  deps: CanvasRunnerDeps,
): Promise<CanvasSessionCommitOutput> {
  const ed = s.editor.ed;
  const content = await deps.api.contents.get(s.content.id);
  if (LOCKED.has(content.status))
    throw new CanvasJobError(`“${content.title}” yayında ya da yayınlanıyor; değiştirilemez.`);
  const current = content.currentVersion?.version ?? null;
  if (current !== s.baseVersion)
    throw new CanvasJobError(
      `Post değişti: tasarım sürerken v${current ?? "-"} oluştu. Tasarım kaydedilmedi.`,
    );
  const blocker = frameBlocker(content.type, canvasFrames(ed), postFormat(content.type, s.size));
  if (blocker) throw new CanvasJobError(`Sürüm oluşmadı: ${blocker}`);
  await deps.settle(ed);
  await requirePictures(ed);
  check(deps.signal);
  deps.progress?.(0.6, "Kareler dışa aktarılıyor");
  const capture = captureDocument(ed);
  const created = await createCanvasVersion({
    api: deps.api,
    content,
    ed,
    capture,
    images: s.images,
    sourceVersion: null,
    origin: payload.origin,
    note: payload.note?.trim() || "Wecra ile tasarlandı.",
    ...(s.generateJobId ? { jobId: s.generateJobId } : {}),
  });
  const checkJob = await created.check;
  const out: CanvasSessionCommitOutput = {
    contentId: content.id,
    version: created.version.version,
    frameIds: slideFrames(ed).map((f) => f.guid),
    slides: capture.slides.length,
    checkJobId: checkJob?.id ?? null,
  };
  if (payload.keepOpen) s.baseVersion = created.version.version;
  else endSession(s);
  return out;
}

/** One `canvas.session` action (see the top). */
export async function runSessionJob(
  job: Job,
  deps: CanvasRunnerDeps,
): Promise<Record<string, unknown>> {
  const payload = CanvasSessionPayload.parse(job.payload);
  if (payload.action === "open") return { ...(await openSession(payload, job, deps)) };
  if (payload.action === "close") {
    const s = sessions.get(payload.sessionId);
    if (s) endSession(s);
    return { closed: Boolean(s) };
  }
  const s = sessionOf(payload.sessionId);
  if (job.contentId && job.contentId !== s.content.id)
    throw new CanvasJobError("Bu tuval oturumu başka bir postun.");
  touch(s);
  // One call at a time on a document, in the order they came.
  const run = async (): Promise<Record<string, unknown>> => {
    if (payload.action === "tools") {
      const surface: CanvasSessionToolsOutput = sessionToolSurface(wecraAppVersion());
      return { ...surface };
    }
    // The brand's fonts (another job may have installed another brand's since).
    await deps.prepareFonts(s.content.brandId);
    check(deps.signal);
    if (payload.action === "call") return { ...(await callTool(s, payload, deps)) };
    if (payload.action === "check") return { ...(await checkSession(s, payload, deps)) };
    return { ...(await commitSession(s, payload, deps)) };
  };
  const next = s.queue.then(run, run);
  s.queue = next.catch(() => undefined);
  try {
    return await next;
  } finally {
    if (sessions.get(s.id) === s) touch(s);
  }
}
