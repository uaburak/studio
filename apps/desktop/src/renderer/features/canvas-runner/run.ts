// The canvas runner's jobs (S1): a canvas version's Wecra document read or edited without a
// post window — the Mac app's hidden page runs them (page.ts), the chat agent asks for them
// (`canvas_outline`, `canvas_edit`), the iPhone through the chat.
//
// `canvas.apply`: the post's current version must be the one the operations were written against
// (else nothing changes: the agent reads again); its bundle opens in Wecra's engine with the
// brand's fonts, the operations run as Wecra's own MCP write tools (operations.ts), the frames
// must still fit the post (frames.ts), and the document becomes a new `ai_edit` version exactly as
// the canvas saves one (save.ts: renders, facts, pictures as assets, the bundle, checks). Hand
// edits made on the canvas are in that document, so they stay.
//
// `canvas.read`: the version's slides as an outline (`@studio/design-kit/canvas canvasOutline`
// over facts read from the live document — for versions saved before the facts), and Wecra's
// `get_design_context` for named layers.
//
// `canvas.create` (Faz 2): a blank Wecra document — one white frame per slide, "Kare 1" … side by
// side as an imported post has them — optionally designed at once with Wecra's operations (the
// Wecra engine's first pass; `"frame:N"` names the N-th frame), stored as the post's version the
// same way (renders, facts, the bundle, checks). "Boş tuvalden yeni post" is one with no
// operations.
import {
  type ApiClient,
  type CanvasApplyOutput,
  CanvasApplyPayload,
  type CanvasCreateOutput,
  CanvasCreatePayload,
  CanvasReadPayload,
  type Content,
  type ContentVersion,
  type Job,
  MAX_CANVAS_OPERATIONS,
  resolveCanvasFrameRefs,
} from "@studio/contract";
import { canvasOutline } from "@studio/design-kit/canvas";
import { runTool, type ToolEnv } from "@/editor/agents/mcpTools";
import type { EditorController } from "@/editor/controller";
import { pageFrames } from "@/editor/exporting";
import { EMPTY_DOCUMENT } from "@/editor/fixtures";
import type { Message } from "@/engine/codec";
import type { WecraFilesBridge } from "../../../shared/wecra-files.ts";
import { BundleImages, loadBundle } from "../post-editor/wecra/bundle.ts";
import { slideFacts } from "../post-editor/wecra/facts.ts";
import { canvasFrames, frameBlocker, postFormat } from "../post-editor/wecra/frames.ts";
import { documentHash } from "../post-editor/wecra/hash.ts";
import {
  captureDocument,
  createCanvasVersion,
  SLIDE_EXPORT,
  slideFrames,
  type VersionApi,
} from "../post-editor/wecra/save.ts";
import type { DecodeImage } from "../wecra-import/pixel-diff.ts";
import { foldPostLayers } from "./fold-layers.ts";
import type { ImportDeps } from "./import.ts";
import { applyOperations, headlessToolEnv } from "./operations.ts";
import { matchPostTheme } from "./post-theme.ts";

export type RunnerApi = VersionApi & {
  contents: Pick<ApiClient["contents"], "get"> & {
    versions: Pick<ApiClient["contents"]["versions"], "get" | "create">;
  };
  /** A design session's generation job (is it still running?); absent in older tests. */
  jobs?: Pick<ApiClient["jobs"], "get">;
  /** The brand's kit (the product post template's theme match: colours, logos); absent in tests. */
  brandKits?: Pick<ApiClient["brandKits"], "get">;
};

export interface OpenedEditor {
  ed: EditorController;
  close(): void;
}

export interface CanvasRunnerDeps {
  api: RunnerApi;
  /** An asset's bytes (the bundle, its pictures, a picture to place). */
  fetchAsset(assetId: string): Promise<Uint8Array>;
  /** The brand's fonts for Wecra's text engine (before a document opens). */
  prepareFonts(brandId: string): Promise<void>;
  /** Wecra's editor on a document (a drawing engine in the page; headless in the tests). */
  openEditor(document: Message, images: BundleImages, fileName: string): Promise<OpenedEditor>;
  /** Fonts and pictures the document asked for are in (before facts and renders are read). */
  settle(ed: EditorController): Promise<void>;
  progress?(value: number, message: string): void;
  signal?: AbortSignal;
  /** `canvas.import`: the Wecra files on this Mac (the main process's; import.ts). */
  wecraFiles?: WecraFilesBridge;
  /** `canvas.import`: a picture decoded at a size (the pixel difference; import.ts). */
  decodeImage?: DecodeImage;
  /**
   * A long job (`canvas.import`, post by post) lets the jobs waiting behind it run — a design
   * session's calls above all — then gets the page back. Fonts may have changed meanwhile: the
   * job prepares its brand's again after. Absent (tests, older page): nothing to wait for.
   * `pause`: the job waits for it with the turn handed on (a `canvas.session` open waiting for a
   * place on a full canvas), then queues for the turn again.
   */
  yieldTurn?(pause?: Promise<unknown>): Promise<void>;
}

/** A job that cannot be done as asked (said to the agent as it is). */
export class CanvasJobError extends Error {
  override name = "CanvasJobError";
}

export const LOCKED = new Set(["publishing", "published"]);
const MAX_DESIGN_CHARS = 60_000;

export function check(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new CanvasJobError("İptal edildi.");
}

/**
 * The document's pictures for the engine, from the document's own images (the bundle's, and those
 * the operations placed), at full size, as the engine asks for them (REQUEST_IMAGE) — Wecra's way
 * for an engine with no editor window (its version history, presentation, viewer). The post
 * editor's window answers through Wecra's ImageService (EditorApp attaches it and releases its
 * uploads after the first paint); this page never paints, so without this the engine had only
 * the paint's ThumbHash and the export, after waiting, drew that blur in place of the picture.
 */
export function servePictures(ed: EditorController): void {
  const store = ed.images.store;
  ed.engine.setImageSource((hash) => (store ? store.get(hash) : Promise.resolve(null)));
}

/** How long the slides' pictures may take to load and decode before the export goes on. */
const PICTURES_TIMEOUT_MS = 20_000;

/** How long a version's export waits for its pictures before the job gives up (never a blurred render). */
export const SAVE_PICTURES_TIMEOUT_MS = 60_000;

export const PICTURES_NOT_LOADED =
  "Görseller zamanında yüklenmedi; bulanık render kaydedilmedi, sürüm oluşmadı. İşi yeniden dene.";

/**
 * Before a version is made: every slide's pictures are drawn in full. When they are not in time the
 * job fails rather than export (Wecra's export would draw the pictures' ThumbHash blur instead).
 */
export async function requirePictures(
  ed: EditorController,
  timeoutMs = SAVE_PICTURES_TIMEOUT_MS,
): Promise<void> {
  if (!(await picturesReady(ed, timeoutMs))) throw new CanvasJobError(PICTURES_NOT_LOADED);
}

/**
 * Every slide can be drawn with its pictures (the full images in the engine, not their
 * placeholders): the engine is asked what each slide's export lacks (which requests it) and the
 * loads are awaited, so the capture's synchronous export draws the pictures.
 */
export async function picturesReady(
  ed: EditorController,
  timeoutMs = PICTURES_TIMEOUT_MS,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    ed.engine.pump();
    const waiting = slideFrames(ed).filter(
      (s) => ed.engine.exportInfo([s.guid], SLIDE_EXPORT)?.ready === false,
    );
    if (!waiting.length) return true;
    if (ed.engine.destroyed || Date.now() >= deadline) return false;
    await Promise.all([ed.images.settled(), ed.engine.imagesSettled()]);
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
}

/** The post, its version and the version's Wecra document. */
async function openVersion(
  deps: CanvasRunnerDeps,
  contentId: string,
  wanted: number | undefined,
): Promise<{
  content: Content;
  version: ContentVersion;
  editor: OpenedEditor;
  sourceVersion: number | null;
  images: BundleImages;
  missing: number;
  /** Folded layers' ids → their frame's id. */
  folded: Map<string, string>;
}> {
  const { api } = deps;
  const content = await api.contents.get(contentId);
  const current = content.currentVersion?.version ?? null;
  const number = wanted ?? current;
  if (number === null) throw new CanvasJobError(`“${content.title}” postunun henüz tasarımı yok.`);
  const version = await api.contents.versions.get(contentId, number);
  if (version.editorDocument?.kind !== "wecra")
    throw new CanvasJobError(
      `v${version.version} tuvalde kaydedilmiş bir sürüm değil (Wecra belgesi yok). HTML postlarını revise_post ile düzelt.`,
    );
  deps.progress?.(0.1, "Tuval belgesi açılıyor");
  const bundle = await loadBundle(await deps.fetchAsset(version.editorDocument.assetId), (id) =>
    deps.fetchAsset(id),
  );
  check(deps.signal);
  await deps.prepareFonts(content.brandId);
  const editor = await deps.openEditor(bundle.message, bundle.images, content.title);
  servePictures(editor.ed);
  // An older product post: its Picture / Fade layers become its frame's fills (fold-layers.ts).
  const folded = await foldPostLayers(editor.ed).catch(() => new Map<string, string>());
  return {
    content,
    version,
    editor,
    folded,
    sourceVersion: bundle.meta.sourceVersion ?? null,
    images: bundle.images,
    missing: bundle.missing?.length ?? 0,
  };
}

/** `canvas.apply` (see the top). */
export async function applyCanvasJob(job: Job, deps: CanvasRunnerDeps): Promise<CanvasApplyOutput> {
  const payload = CanvasApplyPayload.parse(job.payload);
  const contentId = job.contentId;
  if (!contentId) throw new CanvasJobError("canvas.apply işi için contentId gerekli.");
  const head = await deps.api.contents.get(contentId);
  if (LOCKED.has(head.status))
    throw new CanvasJobError(`“${head.title}” yayında ya da yayınlanıyor; değiştirilemez.`);
  const current = head.currentVersion?.version ?? null;
  if (current !== payload.version)
    throw new CanvasJobError(
      `Post değişti: güncel sürüm v${current ?? "-"}, işlemler v${payload.version} için yazıldı. Hiçbir şey değişmedi; canvas_outline ile güncel sürümü okuyup yeniden dene.`,
    );
  check(deps.signal);
  const opened = await openVersion(deps, contentId, payload.version);
  const { content, version, editor } = opened;
  const { ed } = editor;
  try {
    // A picture of the document that is no longer in the media would be saved empty.
    if (opened.missing)
      throw new CanvasJobError(
        `Belgedeki ${opened.missing} görsel medyada bulunamadı; sürüm oluşmadı. Postu tuvalde açıp görselleri yeniden yerleştir.`,
      );
    await deps.settle(ed);
    const before = await documentHash(ed.engine.encodeDocumentKiwi());
    deps.progress?.(0.3, "Wecra işlemleri uygulanıyor");
    // An operation written for the old Picture layer (a picture approved since) goes to the frame.
    const operations = payload.operations.map((op) => {
      const to = typeof op.args.nodeId === "string" ? opened.folded.get(op.args.nodeId) : undefined;
      return to ? { ...op, args: { ...op.args, nodeId: to } } : op;
    });
    const results = await applyOperations(ed, operations, { fetchAsset: deps.fetchAsset });
    check(deps.signal);
    const failed = results.filter((r) => !r.ok);
    if (failed.length === results.length)
      throw new CanvasJobError(
        `Hiçbir işlem uygulanamadı; sürüm oluşmadı. ${failed.map((r) => r.summary).join(" | ")}`.slice(
          0,
          4_000,
        ),
      );
    // A product post template's picture: its theme follows the picture (post-theme.ts).
    await deps.settle(ed);
    const kits = deps.api.brandKits;
    const themed = await matchPostTheme(ed, operations, results, {
      fetchAsset: deps.fetchAsset,
      decodeImage: deps.decodeImage,
      ...(kits ? { loadKit: () => kits.get(content.brandId) } : {}),
    }).catch(() => null);
    if (themed && results.length < MAX_CANVAS_OPERATIONS) results.push(themed);
    const after = await documentHash(ed.engine.encodeDocumentKiwi());
    if (after === before)
      throw new CanvasJobError(
        `İşlemler belgeyi değiştirmedi; sürüm oluşmadı. ${results.map((r) => r.summary).join(" | ")}`.slice(
          0,
          4_000,
        ),
      );
    const first = version.slides[0];
    const blocker = frameBlocker(
      content.type,
      canvasFrames(ed),
      postFormat(content.type, first ? { width: first.width, height: first.height } : null),
    );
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
      images: opened.images,
      sourceVersion: opened.sourceVersion,
      origin: "ai_edit",
      note: payload.note?.trim() || "AI tuvalde düzenledi.",
      jobId: job.id,
    });
    const checkJob = await created.check;
    deps.progress?.(1, "Tamamlandı");
    return {
      contentId,
      version: created.version.version,
      baseVersion: version.version,
      results,
      slides: capture.slides.length,
      checkJobId: checkJob?.id ?? null,
    };
  } finally {
    editor.close();
  }
}

/** `canvas.read` (see the top). */
export async function readCanvasJob(
  job: Job,
  deps: CanvasRunnerDeps,
): Promise<Record<string, unknown>> {
  const payload = CanvasReadPayload.parse(job.payload);
  const contentId = job.contentId;
  if (!contentId) throw new CanvasJobError("canvas.read işi için contentId gerekli.");
  const opened = await openVersion(deps, contentId, payload.version);
  const { ed } = opened.editor;
  try {
    await deps.settle(ed);
    check(deps.signal);
    const slides = slideFrames(ed).map((s, i) => {
      const facts = slideFacts(ed, s.guid);
      return facts
        ? canvasOutline(facts, i + 1)
        : {
            slide: i + 1,
            frameId: s.guid,
            name: s.name,
            width: s.width,
            height: s.height,
            layers: [],
          };
    });
    let design: string | undefined;
    if (payload.nodeIds?.length) {
      const env = headlessToolEnv(ed);
      try {
        const r = await runTool(env, "get_design_context", { nodeIds: payload.nodeIds, depth: 4 });
        design = r.content
          .filter((c) => c.type === "text")
          .map((c) => (c as { text: string }).text)
          .join("\n")
          .slice(0, MAX_DESIGN_CHARS);
      } finally {
        env.dispose();
      }
    }
    return {
      contentId,
      version: opened.version.version,
      slides,
      ...(design !== undefined ? { design } : {}),
      ...(opened.missing ? { missingImages: opened.missing } : {}),
    };
  } finally {
    opened.editor.close();
  }
}

/** Space between slides on the canvas (as an imported post has them). */
export const FRAME_GAP = 120;

/** The blank slide frames on the editor's page (outside the undo history: where it starts). */
export async function blankFrames(
  ed: EditorController,
  count: number,
  size: { width: number; height: number },
): Promise<string[]> {
  const env: ToolEnv = { ed, write: (_label, fn) => ed.engine.ignoringUndo(fn) };
  // The last slide first: the first is on top in Layers ("Kare 1" first, as the post reads).
  const nodes = Array.from({ length: count }, (_, i) => ({
    type: "FRAME",
    name: `Kare ${i + 1}`,
    x: i * (size.width + FRAME_GAP),
    y: 0,
    width: size.width,
    height: size.height,
    fills: "#FFFFFF",
    clipsContent: true,
  })).reverse();
  const result = await runTool(env, "create_nodes", { parentId: ed.store.page, nodes });
  if (result.isError) {
    const text = result.content
      .filter((c): c is { type: "text"; text: string } => c.type === "text")
      .map((c) => c.text)
      .join(" ");
    throw new CanvasJobError(`Boş kareler oluşturulamadı: ${text.slice(0, 300)}`);
  }
  return pageFrames(ed).map((f) => f.ref);
}

/** `canvas.create` (see the top). */
export async function createCanvasJob(
  job: Job,
  deps: CanvasRunnerDeps,
): Promise<CanvasCreateOutput> {
  const payload = CanvasCreatePayload.parse(job.payload);
  const contentId = job.contentId;
  if (!contentId) throw new CanvasJobError("canvas.create işi için contentId gerekli.");
  const content = await deps.api.contents.get(contentId);
  if (LOCKED.has(content.status))
    throw new CanvasJobError(`“${content.title}” yayında ya da yayınlanıyor; değiştirilemez.`);
  const current = content.currentVersion?.version ?? null;
  if (current !== (payload.baseVersion ?? null))
    throw new CanvasJobError(
      current === null
        ? `Post değişti: henüz sürümü yok, iş v${payload.baseVersion} için yazıldı. Hiçbir şey değişmedi.`
        : `Post değişti: güncel sürüm v${current}${payload.baseVersion ? `, iş v${payload.baseVersion} için yazıldı` : "; boş tuval yalnızca sürümü olmayan bir posta kurulur"}. Hiçbir şey değişmedi.`,
    );
  const size = { width: payload.width, height: payload.height };
  const blocker0 = frameBlocker(
    content.type,
    Array.from({ length: payload.slides }, (_, i) => ({
      guid: String(i),
      name: `Kare ${i + 1}`,
      visible: true,
      ...size,
    })),
    postFormat(content.type, size),
  );
  if (blocker0) throw new CanvasJobError(`Boş tuval kurulamadı: ${blocker0}`);
  check(deps.signal);
  deps.progress?.(0.1, "Boş tuval hazırlanıyor");
  await deps.prepareFonts(content.brandId);
  const images = new BundleImages();
  const editor = await deps.openEditor(structuredClone(EMPTY_DOCUMENT), images, content.title);
  const { ed } = editor;
  servePictures(ed);
  try {
    const frameIds = await blankFrames(ed, payload.slides, size);
    if (frameIds.length !== payload.slides)
      throw new CanvasJobError(
        `Boş kareler oluşturulamadı (${frameIds.length}/${payload.slides}).`,
      );
    let results: CanvasCreateOutput["results"] = [];
    if (payload.operations.length) {
      deps.progress?.(0.3, "Wecra işlemleri uygulanıyor");
      const operations = payload.operations.map((op) => ({
        tool: op.tool,
        args: resolveCanvasFrameRefs(op.args, frameIds),
      }));
      results = await applyOperations(ed, operations, { fetchAsset: deps.fetchAsset });
      check(deps.signal);
      if (results.every((r) => !r.ok))
        throw new CanvasJobError(
          `Hiçbir işlem uygulanamadı; sürüm oluşmadı. ${results.map((r) => r.summary).join(" | ")}`.slice(
            0,
            4_000,
          ),
        );
    }
    const blocker = frameBlocker(content.type, canvasFrames(ed), postFormat(content.type, size));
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
      images,
      sourceVersion: null,
      origin: payload.origin,
      note:
        payload.note?.trim() ||
        (payload.operations.length ? "Wecra ile tasarlandı." : "Boş tuval."),
      jobId: job.id,
    });
    const checkJob = await created.check;
    deps.progress?.(1, "Tamamlandı");
    return {
      contentId,
      version: created.version.version,
      frameIds: slideFrames(ed).map((s) => s.guid),
      results,
      slides: capture.slides.length,
      checkJobId: checkJob?.id ?? null,
    };
  } finally {
    editor.close();
  }
}

/** One job of the canvas runner. */
export async function runCanvasJob(
  job: Job,
  deps: CanvasRunnerDeps,
): Promise<Record<string, unknown>> {
  switch (job.type) {
    case "canvas.create":
      return { ...(await createCanvasJob(job, deps)) };
    case "canvas.apply":
      return { ...(await applyCanvasJob(job, deps)) };
    case "canvas.read":
      return readCanvasJob(job, deps);
    case "canvas.import": {
      // "Wecra dosyasından aktar" (import.ts): the page's API client has every call it makes.
      const { importCanvasJob } = await import("./import.ts");
      return { ...(await importCanvasJob(job, deps as unknown as ImportDeps)) };
    }
    default:
      throw new CanvasJobError(`Tuval çalıştırıcısı ${job.type} işini yapmaz.`);
  }
}
