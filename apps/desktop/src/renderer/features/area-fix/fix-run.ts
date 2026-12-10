// One "Alanı düzelt" run of the chat's viewer (docs/URETIM-RESIM.md "Alanı düzelt"): the mask
// goes up as a temporary file, the `image.edit` job is created with the approval request whose
// picture it corrects (`approvalId`, `composite`: outside the mask the picture stays its own),
// followed until it ends, and cancelled on request. The worker turns the result into the
// request's new version (`approvalEditPlan`): the run only reports it.
//
// Files: the picture is the request's own (never uploaded again); the mask is temporary — the
// worker deletes it when the job ends, the run deletes it when the job never started, was
// cancelled or timed out. The result is the one permanent file; a job that finished just before
// a cancel keeps it (it is already the request's new version) and the run answers `done`.

import {
  DEFAULT_IMAGE_MODEL,
  estimateImageEditUsd,
  ImageEditOutput,
  type ImageEditPayloadInput,
  type Job,
} from "@studio/contract";
import {
  aiPriceLabel,
  cancelJob,
  deleteFiles,
  followJob,
  IMAGE_JOB_POLL_MS,
  IMAGE_JOB_TIMEOUT,
  type ImageJobApi,
  imageJobErrorMessage,
  uploadTemporaryImage,
} from "../../lib/studio-image-job.ts";

export const AREA_FIX_FAILED = "Alan düzeltilemedi.";
/** The longest wait (the edit takes 10–15 s; a busy worker queues it). */
export const AREA_FIX_TIMEOUT_MS = 300_000;
/** Below this long side (px) the answer is asked at 1K, else 2K (the worker's `EDIT_2K_FROM_EDGE`). */
export const AREA_FIX_2K_FROM_EDGE = 1448;

/** "≈ 0,045 $": the run's estimate for a picture of this size. */
export function areaFixPrice(width: number, height: number): string {
  const size = Math.max(width, height) < AREA_FIX_2K_FROM_EDGE ? "1K" : "2K";
  return aiPriceLabel(estimateImageEditUsd(DEFAULT_IMAGE_MODEL, size));
}

export interface AreaFixRequest {
  brandId: string;
  /** The approval request whose picture is corrected. */
  approvalId: string;
  /** Its picture (the approved one, or the pending candidate). */
  baseAssetId: string;
  contentId: string | null;
  /** White = change, black = keep, at the picture's own size. */
  mask: Blob;
  prompt: string;
}

export type AreaFixOutcome =
  | { kind: "done"; job: Job; output: ImageEditOutput }
  | { kind: "cancelled" }
  | { kind: "failed"; message: string };

export interface AreaFixOptions {
  /** The run's line ("Maske gönderiliyor…", the job's progress). */
  onStatus?: (text: string) => void;
  /** The job, once created (the chat's job list shows it at once). */
  onJob?: (job: Job) => void;
  pollMs?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export class AreaFixRun {
  private cancelled = false;
  private maskId: string | null = null;
  private jobId: string | null = null;

  constructor(
    private readonly api: ImageJobApi,
    private readonly request: AreaFixRequest,
    private readonly options: AreaFixOptions = {},
  ) {}

  /** Asks the run to stop; `start`'s promise answers how it ended. */
  cancel(): void {
    this.cancelled = true;
  }

  get isCancelled(): boolean {
    return this.cancelled;
  }

  /** Runs once; never rejects (a failure is `failed` with a Turkish sentence). */
  async start(): Promise<AreaFixOutcome> {
    try {
      return await this.perform();
    } catch (error) {
      // Studio could not be reached while following: the job (if any) stops, the mask goes.
      if (this.jobId) {
        const job = await cancelJob(this.api, this.jobId);
        if (job?.status === "succeeded") return this.finished(job);
      }
      await this.dropMask();
      return { kind: "failed", message: imageJobErrorMessage(error, AREA_FIX_FAILED) };
    }
  }

  private async perform(): Promise<AreaFixOutcome> {
    const { api, request } = this;
    const prompt = request.prompt.trim();
    if (!prompt) return { kind: "failed", message: "Alanda neyin değişeceğini yazın." };
    this.status("Maske gönderiliyor…");
    this.maskId = await uploadTemporaryImage(api, request.brandId, request.mask, "maske.png");
    if (this.cancelled) return this.stopped();

    const payload: ImageEditPayloadInput = {
      baseAssetId: request.baseAssetId,
      maskAssetId: this.maskId,
      maskMode: "white",
      prompt,
      composite: true,
      approvalId: request.approvalId,
      ...(request.contentId ? { contentId: request.contentId } : {}),
    };
    let job: Job;
    try {
      job = await api.jobs.create({
        type: "image.edit",
        brandId: request.brandId,
        ...(request.contentId ? { contentId: request.contentId } : {}),
        payload: payload as Record<string, unknown>,
      });
    } catch (error) {
      // Nothing started (the budget's 409, a refused picture): the mask goes.
      await this.dropMask();
      return { kind: "failed", message: imageJobErrorMessage(error, AREA_FIX_FAILED) };
    }
    this.jobId = job.id;
    this.options.onJob?.(job);
    if (this.cancelled) return this.stopped();
    this.status("Düzeltiliyor…");

    const result = await followJob(api, job, {
      timeoutMs: this.options.timeoutMs ?? AREA_FIX_TIMEOUT_MS,
      pollMs: this.options.pollMs ?? IMAGE_JOB_POLL_MS,
      ...(this.options.sleep ? { sleep: this.options.sleep } : {}),
      cancelled: () => this.cancelled,
      onStatus: (text) => this.status(text),
    });
    if (result.kind === "cancelled") return this.stopped();
    if (result.kind === "timeout") {
      const last = await cancelJob(api, result.job.id);
      if (last?.status === "succeeded") return this.finished(last);
      await this.dropMask();
      return { kind: "failed", message: IMAGE_JOB_TIMEOUT };
    }
    const done = result.job;
    if (done.status === "succeeded") return this.finished(done);
    // The worker deletes its temporary inputs when it ends; whatever is left goes now.
    await this.dropMask();
    if (done.status === "cancelled") return { kind: "cancelled" };
    return { kind: "failed", message: done.error?.trim() || AREA_FIX_FAILED };
  }

  /** Cancelled: the job stops and the mask goes — unless it finished meanwhile. */
  private async stopped(): Promise<AreaFixOutcome> {
    if (this.jobId) {
      const job = await cancelJob(this.api, this.jobId);
      if (job?.status === "succeeded") return this.finished(job);
    }
    await this.dropMask();
    return { kind: "cancelled" };
  }

  private finished(job: Job): AreaFixOutcome {
    const output = ImageEditOutput.safeParse(job.output);
    if (!output.success) {
      return { kind: "failed", message: `${AREA_FIX_FAILED} Sonuç okunamadı.` };
    }
    return { kind: "done", job, output: output.data };
  }

  private async dropMask(): Promise<void> {
    if (!this.maskId) return;
    const id = this.maskId;
    this.maskId = null;
    await deleteFiles(this.api, [id]);
  }

  private status(text: string): void {
    this.options.onStatus?.(text);
  }
}
