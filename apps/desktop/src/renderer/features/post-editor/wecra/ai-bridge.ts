// The post editor's AI image tools (Wecra's `designer.ai`, docs/URETIM-RESIM.md "Düzenleyicinin
// yapay zekâ araçları"): every AI image tool of Wecra's runs as a Studio job on the Mac's worker
// (Gemini, `gemini-nano-banana-3`), paid from the owner's budget like every image —
// "Katmanlara ayır" (`split-layers`) as `image.layers`, all the others as `image.edit` with a
// `mode` (`EDITOR_AI_MODES`: Alanı düzelt, Sil, Arka planı kaldır, Ayır, Çözünürlüğü artır,
// Genişlet, İstemle düzenle, Görsel üret). `supportsImage` says yes to each, so Wecra sends its
// local-model tools (Arka planı kaldır, Çözünürlüğü artır, Ayır, Sil) here too.
//
// Wecra reads `globalThis.designer?.ai ?? globalThis.__designerAi` (Studio's preload gives
// `designer` its fonts only), so the bridge is `__designerAi`: one object for the window, which
// works while a post editor is open (`setEditorAiContext`: the post's brand and id) and answers a
// readable error otherwise.
//
// One run (`image`):
//   1. the picture (and the lasso's mask) go up as temporary files of the brand
//      (contract `isTemporaryAsset`: never in Medya, gone for good when deleted);
//   2. the job is created (`POST /api/jobs`: 409 when the budget is used up — said in Turkish);
//   3. it is followed every `pollMs` (its progress as `status`) for at most `timeoutMs`;
//   4. its pictures are read (Katmanlara ayır: bottom to top, by `index`) and sent as `image`
//      events, then `usage` and `done`; the job's own files are deleted at once — Wecra keeps the
//      pictures in the post's document, and the post's save stores each once ("Bir görsel = tek
//      dosya"). The job deletes its inputs itself; on cancel, timeout or a failure before the job
//      the bridge does.
// `cancel` cancels the job and answers `done {cancelled}` at once.
//
// "Nesne seçimi" (`segmentObjects`, Wecra's Alan seç › Nesne seçimi): the picture goes up as a
// temporary file and a free `image.segment` job finds its objects with Apple Vision on the Mac
// (studio-vision `instance-masks`); the job's output carries one mask PNG per object, handed to
// Wecra as they are (gray, white = the object). No price, no budget, nothing stored: the job
// deletes its input; the bridge does when it never got that far.
//
// Errors come as Turkish sentences with codes Wecra shows as they are ("no-provider",
// "unsupported": not its own English run codes). Text runs, local models and image routes answer
// harmless empties.

import type { AiApi, AiSegmentRequest, AiSegmentResult } from "@shared/ai/api";
import type {
  AiImageRequest,
  AiModelId,
  AiModelState,
  AiRunEvent,
  AiRunEventMsg,
  AiRunRequest,
  AiSettings,
  ImageRouteInfo,
} from "@shared/ai/types";
import {
  DEFAULT_IMAGE_MODEL,
  estimateImageEditUsd,
  estimateImageLayersUsd,
  IMAGE_ASPECT_RATIOS,
  type ImageEditMode,
  ImageEditOutput,
  type ImageEditPayloadInput,
  ImageLayersOutput,
  type ImageLayersPayloadInput,
  ImageSegmentOutput,
  type ImageSegmentPayloadInput,
  type Job,
  MAX_IMAGE_EDIT_REFERENCES,
  nearestImageAspect,
} from "@studio/contract";
import {
  aiPriceLabel,
  cancelJob,
  deleteFiles,
  followJob,
  IMAGE_JOB_BUDGET,
  IMAGE_JOB_POLL_MS,
  IMAGE_JOB_TIMEOUT,
  type ImageJobApi,
  imageJobErrorMessage,
  jobOutputFiles,
  uploadTemporaryImage,
} from "../../../lib/studio-image-job.ts";

type ImageAction = AiImageRequest["action"];

/** Wecra's actions that run in Studio, and the job type of each. */
const STUDIO_JOBS = {
  "edit-area": "image.edit",
  "erase-object": "image.edit",
  "remove-background": "image.edit",
  "isolate-object": "image.edit",
  "boost-resolution": "image.edit",
  "expand-image": "image.edit",
  "edit-image": "image.edit",
  "make-image": "image.edit",
  "harmonize-image": "image.edit",
  "split-layers": "image.layers",
} as const satisfies Record<ImageAction, Job["type"]>;
type StudioAction = keyof typeof STUDIO_JOBS;
type EditAction = Exclude<StudioAction, "split-layers">;

/**
 * `image.edit`'s mode per Wecra action. "Ayır" (`isolate-object`) sends the lasso's crop as a
 * Remove background (Wecra keeps only the answer's alpha inside its lasso, then erases the object
 * from the background with a second `erase-object` run).
 */
export const EDITOR_AI_MODES: Record<EditAction, ImageEditMode> = {
  "edit-area": "area",
  "erase-object": "erase",
  "remove-background": "remove-background",
  "isolate-object": "remove-background",
  "boost-resolution": "upscale",
  "expand-image": "expand",
  "edit-image": "edit",
  "make-image": "generate",
  "harmonize-image": "harmonize",
};

const isStudioAction = (action: string): action is StudioAction => action in STUDIO_JOBS;

export const EDITOR_AI_UNSUPPORTED = "Bu araç Studio'da henüz yok.";
export const EDITOR_AI_NO_POST =
  "Yapay zekâ görsel araçları yalnızca bir markanın postu düzenleyicide açıkken çalışır.";
export const EDITOR_AI_TEXT_UNSUPPORTED = "Yapay zekâ metin eylemleri Studio'da henüz yok.";
export const EDITOR_AI_TIMEOUT = IMAGE_JOB_TIMEOUT;
export const EDITOR_AI_BUDGET = IMAGE_JOB_BUDGET;

/** A run's longest wait: one picture 10–17 s (5 min), Katmanlara ayır 50–70 s (7 min). */
export const EDITOR_AI_TIMEOUT_MS: Record<StudioAction, number> = {
  "edit-area": 300_000,
  "erase-object": 300_000,
  "remove-background": 300_000,
  "isolate-object": 300_000,
  "boost-resolution": 300_000,
  "expand-image": 300_000,
  "edit-image": 300_000,
  "make-image": 300_000,
  "harmonize-image": 300_000,
  "split-layers": 420_000,
};
export const EDITOR_AI_POLL_MS = IMAGE_JOB_POLL_MS;

/** "Nesne seçimi": Vision answers in well under a second; a queue or a first run waits longer. */
export const EDITOR_SEGMENT_TIMEOUT_MS = 60_000;
export const EDITOR_SEGMENT_FAILED = "Görseldeki nesneler bulunamadı.";

/** Who answers (Wecra's ledger): the worker's Gemini API. */
const PROVIDER_ID = "gemini-images";

/** The bridge's harmless settings: on, no credit stop (Studio's budget applies on the API). */
export const EDITOR_AI_SETTINGS: AiSettings = {
  enabled: true,
  text: null,
  image: null,
  actions: {},
  monthlyCredits: 4250,
  stopAtLimit: false,
  indexForSearch: false,
  imageKeys: { openai: false, gemini: false },
};

/** The open post the tools work for. */
export interface EditorAiContext {
  api: ImageJobApi;
  brandId: string;
  /** The post (the job carries it, so the chat's steps show "Düzeltme" / "Katmanlar"). */
  contentId?: string | null;
}

export interface EditorAiBridgeOptions {
  /** A file's bytes (default: `fetch(api.assets.contentUrl(id))`). */
  fetchBytes?: (api: EditorAiContext["api"], assetId: string) => Promise<Uint8Array>;
  pollMs?: number;
  timeoutMs?: Partial<Record<StudioAction, number>>;
  /** "Nesne seçimi"'s longest wait (default `EDITOR_SEGMENT_TIMEOUT_MS`). */
  segmentTimeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** "≈ 0,045 $", "≈ 0,14 $": a run's estimate, Turkish decimals. */
export const editorAiPrice = aiPriceLabel;

/**
 * A run's estimate in USD (1K: the size of most pictures in a post; an upscale 2K, its usual
 * answer). "Ayır" is two runs: the cut-out and the background's erase.
 */
export function editorAiUsd(action: ImageAction): number | null {
  const m = DEFAULT_IMAGE_MODEL;
  if (!isStudioAction(action)) return null;
  if (action === "split-layers") return estimateImageLayersUsd(m, "1K");
  if (action === "isolate-object") {
    return (
      estimateImageEditUsd(m, "1K", undefined, 0, "remove-background") +
      estimateImageEditUsd(m, "1K", undefined, 0, "erase")
    );
  }
  const mode = EDITOR_AI_MODES[action];
  return estimateImageEditUsd(m, mode === "upscale" ? "2K" : "1K", undefined, 0, mode);
}

/** A run's price beside Wecra's button ("≈ 0,045 $"). */
export function editorAiPriceLabel(action: ImageAction): string | null {
  const usd = editorAiUsd(action);
  return usd === null ? null : editorAiPrice(usd);
}

/** Wecra's long side (px) from which a new picture is asked at 2K. */
const MAKE_2K_FROM_EDGE = 1448;
/** Boost: Wecra's planned size above this long side asks 4K (NB3 ×2 of a 2K picture). */
const UPSCALE_4K_ABOVE_EDGE = 2048;

/** The aspect ratio Wecra asked when the model takes it, else the one nearest its size. */
function aspectOf(request: AiImageRequest): (typeof IMAGE_ASPECT_RATIOS)[number] {
  const asked = request.aspectRatio?.trim();
  const known = IMAGE_ASPECT_RATIOS.find((r) => r === asked);
  if (known) return known;
  return request.size ? nearestImageAspect(request.size.width, request.size.height) : "1:1";
}

/** A failed request as the editor says it (Turkish; the budget's 409 plainly). */
export const editorAiErrorMessage = imageJobErrorMessage;

function fromBase64(data: string): Uint8Array {
  const raw = atob(data.replace(/^data:[^,]*,/, ""));
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

const defaultFetchBytes = async (api: EditorAiContext["api"], assetId: string) => {
  const res = await fetch(api.assets.contentUrl(assetId));
  if (!res.ok) throw new Error(`Sonuç görseli okunamadı (${res.status}).`);
  return new Uint8Array(await res.arrayBuffer());
};

interface Run {
  ctx: EditorAiContext;
  /** The temporary files this run uploaded. */
  inputs: string[];
  jobId: string | null;
  cancelled: boolean;
  finished: boolean;
}

interface Picture {
  assetId: string;
  width: number;
  height: number;
  mimeType: string;
}

/** The bridge Wecra's editor calls (`AiApi`); one per window (`installEditorAiBridge`). */
export class EditorAiBridge implements AiApi {
  private context: EditorAiContext | null = null;
  private readonly listeners = new Set<(m: AiRunEventMsg) => void>();
  private readonly runs = new Map<string, Run>();
  private readonly fetchBytes: NonNullable<EditorAiBridgeOptions["fetchBytes"]>;
  private readonly pollMs: number;
  private readonly timeouts: Record<StudioAction, number>;
  private readonly segmentTimeoutMs: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: EditorAiBridgeOptions = {}) {
    this.fetchBytes = options.fetchBytes ?? defaultFetchBytes;
    this.pollMs = options.pollMs ?? EDITOR_AI_POLL_MS;
    this.timeouts = { ...EDITOR_AI_TIMEOUT_MS, ...options.timeoutMs };
    this.segmentTimeoutMs = options.segmentTimeoutMs ?? EDITOR_SEGMENT_TIMEOUT_MS;
    this.sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** The open post (null: none). Answers a function that clears it again if it is still this one. */
  setContext(context: EditorAiContext | null): () => void {
    this.context = context;
    return () => {
      if (this.context === context) this.context = null;
    };
  }

  getContext(): EditorAiContext | null {
    return this.context;
  }

  // --- AiApi ----------------------------------------------------------------------------------

  settings = async (): Promise<AiSettings> => ({ ...EDITOR_AI_SETTINGS });
  setSettings = async (): Promise<AiSettings> => ({ ...EDITOR_AI_SETTINGS });
  setImageKey = async (): Promise<AiSettings> => ({ ...EDITOR_AI_SETTINGS });
  imageRoutes = async (): Promise<ImageRouteInfo[]> => [];
  models = async () => ({ info: [], state: [] as AiModelState[] });
  modelDownload = async (id: AiModelId): Promise<AiModelState> => ({
    id,
    state: "error",
    bytes: 0,
    error: EDITOR_AI_UNSUPPORTED,
  });
  modelRemove = async (id: AiModelId): Promise<AiModelState> => ({ id, state: "absent", bytes: 0 });
  onModelState =
    (_cb: (s: AiModelState) => void): (() => void) =>
    () => {};

  priceLabel = async (action: ImageAction): Promise<string | null> => editorAiPriceLabel(action);

  /** Every Wecra image action runs here (Wecra then skips its local models). */
  supportsImage = async (action: ImageAction): Promise<boolean> => isStudioAction(action);

  onEvent = (cb: (m: AiRunEventMsg) => void): (() => void) => {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  };

  /**
   * "Nesne seçimi": the objects in Wecra's picture, one mask each (a free `image.segment` job on
   * the Mac's Apple Vision). Rejects with a Turkish sentence Wecra shows as it is.
   */
  segmentObjects = async (request: AiSegmentRequest): Promise<AiSegmentResult> => {
    const ctx = this.context;
    if (!ctx) throw new Error(EDITOR_AI_NO_POST);
    if (!request?.image) throw new Error("Gönderilecek görsel yok.");
    const run: Run = { ctx, inputs: [], jobId: null, cancelled: false, finished: false };
    try {
      const source = await this.upload(run, request.image, "nesne-secimi.png");
      const contentId = ctx.contentId ?? undefined;
      const payload: ImageSegmentPayloadInput = {
        sourceAssetId: source,
        temporary: true,
        ...(contentId ? { contentId } : {}),
      };
      const job = await ctx.api.jobs.create({
        type: "image.segment",
        brandId: ctx.brandId,
        ...(contentId ? { contentId } : {}),
        payload: payload as Record<string, unknown>,
      });
      run.jobId = job.id;
      const result = await followJob(ctx.api, job, {
        timeoutMs: this.segmentTimeoutMs,
        pollMs: this.pollMs,
        sleep: this.sleep,
      });
      if (result.kind !== "ended") {
        await ctx.api.jobs.cancel(job.id).catch(() => undefined);
        throw new Error(EDITOR_AI_TIMEOUT);
      }
      const done = result.job;
      if (done.status !== "succeeded") {
        throw new Error(done.error?.trim() || "İş iptal edildi.");
      }
      const out = ImageSegmentOutput.safeParse(done.output);
      if (!out.success) throw new Error("Sonuç okunamadı.");
      return {
        objects: out.data.objects.map(({ mask, box }) => ({ mask, box })),
      };
    } catch (error) {
      // The job deletes its input when it ran; whatever is left goes now.
      await deleteFiles(ctx.api, run.inputs);
      throw new Error(editorAiErrorMessage(error, EDITOR_SEGMENT_FAILED));
    }
  };

  /** Text runs are not Studio's yet: an error and the end, at once. */
  run = async (request: AiRunRequest): Promise<void> => {
    this.emit(request.runId, {
      type: "error",
      code: "unsupported",
      message: EDITOR_AI_TEXT_UNSUPPORTED,
    });
    this.emit(request.runId, { type: "done" });
  };

  /** One image run; its events come to `onEvent`. Never rejects (a failure is an `error` event). */
  image = async (request: AiImageRequest): Promise<void> => {
    const { runId, action } = request;
    if (!isStudioAction(action)) {
      this.fail(runId, "unsupported", EDITOR_AI_UNSUPPORTED);
      return;
    }
    const ctx = this.context;
    if (!ctx) {
      this.fail(runId, "unsupported", EDITOR_AI_NO_POST);
      return;
    }
    const run: Run = { ctx, inputs: [], jobId: null, cancelled: false, finished: false };
    this.runs.set(runId, run);
    try {
      await this.perform(runId, run, action, request);
    } catch (error) {
      if (!run.finished) {
        // Studio could not be reached: the job (if any) stops, the files go.
        if (run.jobId) await ctx.api.jobs.cancel(run.jobId).catch(() => undefined);
        await deleteFiles(ctx.api, run.inputs);
        this.finish(runId, run, {
          type: "error",
          code: "no-provider",
          message: editorAiErrorMessage(error, failureOf(action)),
        });
      }
    } finally {
      this.runs.delete(runId);
    }
  };

  /** Cancels a run: its job, its files; `done {cancelled}` at once. */
  cancel = async (runId: string): Promise<void> => {
    const run = this.runs.get(runId);
    if (!run || run.finished) return;
    run.cancelled = true;
    this.finish(runId, run, null, true);
    const { ctx } = run;
    if (run.jobId) {
      // Done just before the cancel: its pictures go too.
      const job = await cancelJob(ctx.api, run.jobId);
      if (job?.status === "succeeded") await deleteFiles(ctx.api, jobOutputFiles(job));
    }
    await deleteFiles(ctx.api, run.inputs);
  };

  // --- the run --------------------------------------------------------------------------------

  private async perform(
    runId: string,
    run: Run,
    action: StudioAction,
    request: AiImageRequest,
  ): Promise<void> {
    const { ctx } = run;
    const prompt = request.prompt?.trim() ?? "";
    const mode = action === "split-layers" ? null : EDITOR_AI_MODES[action];
    const masked = mode === "area" || mode === "erase" || mode === "expand" || mode === "harmonize";
    const refusal =
      mode !== "generate" && !request.image
        ? "Gönderilecek görsel yok."
        : masked && !request.mask
          ? "Görselde bir alan seçin."
          : (mode === "area" || mode === "edit" || mode === "generate") && !prompt
            ? mode === "area"
              ? "Alanda neyin değişeceğini yazın."
              : "Ne istediğinizi yazın."
            : null;
    if (refusal) {
      this.finish(runId, run, error("unsupported", refusal));
      return;
    }

    this.status(runId, run, mode === "generate" ? "İstek gönderiliyor…" : "Görsel gönderiliyor…");
    const base = request.image ? await this.upload(run, request.image, "gorsel.png") : null;
    if (run.cancelled) return void (await deleteFiles(ctx.api, run.inputs));
    const mask = masked && request.mask ? await this.upload(run, request.mask, "maske.png") : null;
    if (run.cancelled) return void (await deleteFiles(ctx.api, run.inputs));
    // Edit / make: Wecra's reference picture(s), at most three.
    const references: string[] = [];
    if (mode === "edit" || mode === "generate") {
      const pictures = [
        ...(request.reference ? [request.reference] : []),
        ...(request.references ?? []).map((r) => r.data),
      ].slice(0, MAX_IMAGE_EDIT_REFERENCES);
      for (const [i, data] of pictures.entries()) {
        references.push(await this.upload(run, data, `referans-${i + 1}.png`));
        if (run.cancelled) return void (await deleteFiles(ctx.api, run.inputs));
      }
    }

    const contentId = ctx.contentId ?? undefined;
    const post = contentId ? { contentId } : {};
    let payload: ImageEditPayloadInput | ImageLayersPayloadInput;
    if (mode === null) {
      payload = { sourceAssetId: base ?? "", temporary: true, ...post };
    } else {
      const longSide = request.size ? Math.max(request.size.width, request.size.height) : 0;
      payload = {
        mode,
        ...(base ? { baseAssetId: base } : {}),
        ...(mask ? { maskAssetId: mask, maskMode: "alpha" as const } : {}),
        ...(prompt && mode !== "upscale" && mode !== "remove-background" ? { prompt } : {}),
        ...(references.length ? { referenceAssetIds: references } : {}),
        ...(mode === "upscale" && longSide > UPSCALE_4K_ABOVE_EDGE
          ? { imageSize: "4K" as const }
          : {}),
        ...(mode === "generate"
          ? {
              aspectRatio: aspectOf(request),
              imageSize: longSide >= MAKE_2K_FROM_EDGE ? ("2K" as const) : ("1K" as const),
            }
          : {}),
        temporary: true,
        ...post,
      };
    }
    const job = await ctx.api.jobs.create({
      type: STUDIO_JOBS[action],
      brandId: ctx.brandId,
      ...(contentId ? { contentId } : {}),
      payload: payload as Record<string, unknown>,
    });
    run.jobId = job.id;
    if (run.cancelled) {
      await ctx.api.jobs.cancel(job.id).catch(() => undefined);
      return void (await deleteFiles(ctx.api, run.inputs));
    }

    const done = await this.follow(runId, run, job, this.timeouts[action]);
    if (!done) return;
    if (done.status === "cancelled") {
      await deleteFiles(ctx.api, run.inputs);
      this.finish(runId, run, null, true);
      return;
    }
    if (done.status !== "succeeded") {
      // The job deletes its inputs when it fails for good; whatever is left goes now.
      await deleteFiles(ctx.api, run.inputs);
      this.finish(runId, run, error("no-provider", done.error?.trim() || failureOf(action)));
      return;
    }

    const { pictures, model } = picturesOf(action, done);
    if (!pictures.length) {
      await deleteFiles(ctx.api, jobOutputFiles(done));
      this.finish(runId, run, error("no-provider", `${failureOf(action)} Sonuç boş döndü.`));
      return;
    }
    this.status(runId, run, "Sonuç alınıyor…");
    try {
      const events: AiRunEvent[] = [];
      for (const picture of pictures) {
        const bytes = await this.fetchBytes(ctx.api, picture.assetId);
        if (run.cancelled) return;
        events.push({
          type: "image",
          data: toBase64(bytes),
          mime: picture.mimeType,
          width: picture.width,
          height: picture.height,
        });
      }
      for (const event of events) this.emit(runId, event);
      this.emit(runId, {
        type: "usage",
        usage: {
          input: 0,
          output: 0,
          images: pictures.length,
          credits: 0,
          providerId: PROVIDER_ID,
          model,
        },
      });
      this.finish(runId, run, null);
    } finally {
      // The pictures live in the post's document from here on: the job's files go at once.
      await deleteFiles(
        ctx.api,
        pictures.map((p) => p.assetId),
      );
    }
  }

  /** The job until it ends (null: the run was cancelled or the wait ran out). */
  private async follow(runId: string, run: Run, job: Job, timeoutMs: number): Promise<Job | null> {
    const { ctx } = run;
    const result = await followJob(ctx.api, job, {
      timeoutMs,
      pollMs: this.pollMs,
      sleep: this.sleep,
      cancelled: () => run.cancelled,
      onStatus: (text) => this.status(runId, run, text),
    });
    if (result.kind === "ended") return result.job;
    if (result.kind === "timeout") {
      await ctx.api.jobs.cancel(result.job.id).catch(() => undefined);
      await deleteFiles(ctx.api, run.inputs);
      this.finish(runId, run, error("no-provider", EDITOR_AI_TIMEOUT));
    }
    return null;
  }

  private async upload(run: Run, data: string, name: string): Promise<string> {
    const bytes = fromBase64(data);
    const id = await uploadTemporaryImage(
      run.ctx.api,
      run.ctx.brandId,
      new Blob([bytes as BlobPart], { type: "image/png" }),
      name,
    );
    run.inputs.push(id);
    return id;
  }

  // --- events ---------------------------------------------------------------------------------

  private lastStatus = new Map<string, string>();

  private status(runId: string, run: Run, text: string): void {
    if (run.finished || this.lastStatus.get(runId) === text) return;
    this.lastStatus.set(runId, text);
    this.emit(runId, { type: "status", text });
  }

  private fail(runId: string, code: "unsupported" | "no-provider", message: string): void {
    this.emit(runId, { type: "error", code, message });
    this.emit(runId, { type: "done" });
  }

  /** The run's end, once: its error (if any), then `done`. */
  private finish(runId: string, run: Run, failure: AiRunEvent | null, cancelled = false): void {
    if (run.finished) return;
    run.finished = true;
    this.lastStatus.delete(runId);
    if (failure) this.emit(runId, failure);
    this.emit(runId, cancelled ? { type: "done", cancelled: true } : { type: "done" });
  }

  private emit(runId: string, event: AiRunEvent): void {
    for (const cb of [...this.listeners]) {
      try {
        cb({ runId, event });
      } catch {
        /* a listener's failure is its own */
      }
    }
  }
}

function error(code: "unsupported" | "no-provider", message: string): AiRunEvent {
  return { type: "error", code, message };
}

const FAILURES: Record<StudioAction, string> = {
  "edit-area": "Alan düzeltilemedi.",
  "erase-object": "Seçilen alan silinemedi.",
  "remove-background": "Arka plan kaldırılamadı.",
  "isolate-object": "Nesne ayrılamadı.",
  "boost-resolution": "Görsel büyütülemedi.",
  "expand-image": "Görsel genişletilemedi.",
  "edit-image": "Görsel düzenlenemedi.",
  "make-image": "Görsel üretilemedi.",
  "harmonize-image": "Katman uyumlu hale getirilemedi.",
  "split-layers": "Görsel katmanlara ayrılamadı.",
};

function failureOf(action: StudioAction): string {
  return FAILURES[action];
}

/** A finished job's pictures, in the order Wecra places them (layers: bottom to top). */
function picturesOf(action: StudioAction, job: Job): { pictures: Picture[]; model: string } {
  if (action !== "split-layers") {
    const out = ImageEditOutput.safeParse(job.output);
    if (!out.success) return { pictures: [], model: DEFAULT_IMAGE_MODEL };
    const { assetId, width, height, mimeType, model } = out.data;
    return { pictures: [{ assetId, width, height, mimeType }], model };
  }
  const out = ImageLayersOutput.safeParse(job.output);
  if (!out.success) return { pictures: [], model: DEFAULT_IMAGE_MODEL };
  const pictures = [...out.data.layers]
    .sort((a, b) => a.index - b.index)
    .map(({ assetId, width, height, mimeType }) => ({ assetId, width, height, mimeType }));
  return { pictures, model: out.data.model };
}

// --- the window's bridge ------------------------------------------------------------------------

let installed: EditorAiBridge | null = null;

/** Wecra's `__designerAi` for this window (idempotent): what its image tools call. */
export function installEditorAiBridge(options?: EditorAiBridgeOptions): EditorAiBridge {
  const g = globalThis as { __designerAi?: unknown };
  if (installed && g.__designerAi === installed) return installed;
  installed = new EditorAiBridge(options);
  g.__designerAi = installed;
  return installed;
}

/** The open post for the tools; answers the function that clears it (an effect's cleanup). */
export function setEditorAiContext(context: EditorAiContext): () => void {
  return installEditorAiBridge().setContext(context);
}

/** Tests: the window without the bridge. */
export function uninstallEditorAiBridge(): void {
  const g = globalThis as { __designerAi?: unknown };
  if (g.__designerAi === installed) delete g.__designerAi;
  installed = null;
}
