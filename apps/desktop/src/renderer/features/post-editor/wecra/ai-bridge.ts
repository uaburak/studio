// The post editor's AI image tools (Wecra's `designer.ai`, docs/URETIM-RESIM.md "Düzenleyicinin
// yapay zekâ araçları"): Wecra's "Alanı düzelt" (`edit-area`) and "Katmanlara ayır"
// (`split-layers`) run as Studio jobs (`image.edit`, `image.layers`) on the Mac's worker
// (Gemini, `gemini-nano-banana-3`), paid from the owner's budget like every image.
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
// Errors come as Turkish sentences with codes Wecra shows as they are ("no-provider",
// "unsupported": not its own English run codes). Other actions (make, edit, expand, erase) are
// not Studio's yet; text runs, local models and image routes answer harmless empties.

import type { AiApi } from "@shared/ai/api";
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
  ImageEditOutput,
  type ImageEditPayloadInput,
  ImageLayersOutput,
  type ImageLayersPayloadInput,
  type Job,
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
  "split-layers": "image.layers",
} as const satisfies Partial<Record<ImageAction, Job["type"]>>;
type StudioAction = keyof typeof STUDIO_JOBS;

const isStudioAction = (action: string): action is StudioAction => action in STUDIO_JOBS;

export const EDITOR_AI_UNSUPPORTED = "Bu araç Studio'da henüz yok.";
export const EDITOR_AI_NO_POST =
  "Yapay zekâ görsel araçları yalnızca bir markanın postu düzenleyicide açıkken çalışır.";
export const EDITOR_AI_TEXT_UNSUPPORTED = "Yapay zekâ metin eylemleri Studio'da henüz yok.";
export const EDITOR_AI_TIMEOUT = IMAGE_JOB_TIMEOUT;
export const EDITOR_AI_BUDGET = IMAGE_JOB_BUDGET;

/** A run's longest wait: Alanı düzelt 10–15 s (5 min), Katmanlara ayır 50–70 s (7 min). */
export const EDITOR_AI_TIMEOUT_MS: Record<StudioAction, number> = {
  "edit-area": 300_000,
  "split-layers": 420_000,
};
export const EDITOR_AI_POLL_MS = IMAGE_JOB_POLL_MS;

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
  sleep?: (ms: number) => Promise<void>;
}

/** "≈ 0,045 $", "≈ 0,14 $": a run's estimate, Turkish decimals. */
export const editorAiPrice = aiPriceLabel;

/** A run's price beside Wecra's button (1K: the size of most pictures in a post). */
export function editorAiPriceLabel(action: ImageAction): string | null {
  if (action === "edit-area") return editorAiPrice(estimateImageEditUsd(DEFAULT_IMAGE_MODEL, "1K"));
  if (action === "split-layers") {
    return editorAiPrice(estimateImageLayersUsd(DEFAULT_IMAGE_MODEL, "1K"));
  }
  return null;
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
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: EditorAiBridgeOptions = {}) {
    this.fetchBytes = options.fetchBytes ?? defaultFetchBytes;
    this.pollMs = options.pollMs ?? EDITOR_AI_POLL_MS;
    this.timeouts = { ...EDITOR_AI_TIMEOUT_MS, ...options.timeoutMs };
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

  onEvent = (cb: (m: AiRunEventMsg) => void): (() => void) => {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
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
    if (!request.image) {
      this.finish(runId, run, error("unsupported", "Gönderilecek görsel yok."));
      return;
    }
    if (action === "edit-area" && (!request.mask || !prompt)) {
      this.finish(
        runId,
        run,
        error(
          "unsupported",
          !prompt ? "Alanda neyin değişeceğini yazın." : "Görselde bir alan seçin.",
        ),
      );
      return;
    }

    this.status(runId, run, "Görsel gönderiliyor…");
    const base = await this.upload(run, request.image, "gorsel.png");
    if (run.cancelled) return void (await deleteFiles(ctx.api, run.inputs));
    const mask =
      action === "edit-area" && request.mask
        ? await this.upload(run, request.mask, "maske.png")
        : null;
    if (run.cancelled) return void (await deleteFiles(ctx.api, run.inputs));

    const contentId = ctx.contentId ?? undefined;
    const payload: ImageEditPayloadInput | ImageLayersPayloadInput =
      action === "edit-area"
        ? {
            baseAssetId: base,
            maskAssetId: mask ?? "",
            maskMode: "alpha",
            prompt,
            temporary: true,
            ...(contentId ? { contentId } : {}),
          }
        : { sourceAssetId: base, temporary: true, ...(contentId ? { contentId } : {}) };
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

function failureOf(action: StudioAction): string {
  return action === "edit-area" ? "Alan düzeltilemedi." : "Görsel katmanlara ayrılamadı.";
}

/** A finished job's pictures, in the order Wecra places them (layers: bottom to top). */
function picturesOf(action: StudioAction, job: Job): { pictures: Picture[]; model: string } {
  if (action === "edit-area") {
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
