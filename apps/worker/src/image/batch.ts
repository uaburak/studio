/**
 * "Ucuz ama yavaş" (Faz 5): a plan post's AI pictures through the Gemini Batch API at half price.
 *
 * 1. `image.batch_submit` (`createImageBatchSubmitHandler`, the Mac's worker): each picture's
 *    request is prepared exactly as `image.generate` prepares its first try (the handler runs up
 *    to the paid call: `captureFirstRequest`), the estimated half price is checked against the
 *    budget, and the requests go to the Batch API in one batch. The batch's name is kept on disk
 *    (`batch-store.ts`) before the job ends, so a restarted worker goes on following it.
 * 2. `ImageBatchPoller` (the Mac's worker, every few minutes): asks the Batch API about every
 *    kept batch. Once it ended, each picture is written where its `image.generate` job finds it
 *    (`batchRaw`), the spend is recorded at half price, and the job is queued: it checks the
 *    picture, retries / repairs it the usual (paid) way when the check fails, uploads it and makes
 *    the approval card — without paying for the first try again.
 * 3. A batch that cannot be sent (4xx), fails, is cancelled or expires (or waits more than 50
 *    hours): its pictures are queued the usual way with a note the post's tile shows
 *    (`batchNote`). A post planned sooner than 48 hours from now never waits in a batch.
 * 4. "Şimdi üret" on a waiting post (the app) queues its pictures the usual way at once; when the
 *    batch ends the poll sees the newer job and does not queue a second one (the batch's picture
 *    is still paid for at half price: the Batch API cannot drop one request of a batch).
 */
import {
  DEFAULT_IMAGE_MODEL,
  GEMINI_BATCH_PRICE_FACTOR,
  type ImageBatchSubmitOutput,
  ImageBatchSubmitPayload,
  ImageGeneratePayload,
  type ImageGeneratePayloadInput,
  imageBatchAllowed,
  type Job,
} from "@studio/contract";
import { geminiUsageSink, reserveSinkBudget } from "../ai/usage-recorder.ts";
import { GEMINI_KEY_MISSING, getGeminiApiKey } from "../gemini/json-call.ts";
import { type GeminiUsageMetadata, sampleFromMetadata } from "../gemini/pricing.ts";
import type { Logger } from "../log.ts";
import { defineHandler, type JobContext, RetryableError } from "../registry.ts";
import {
  type BatchRecord,
  type BatchRecordItem,
  batchPictureDir,
  listBatchRecords,
  pruneBatchPictures,
  readBatchRecord,
  removeBatchRecord,
  writeBatchRecord,
} from "./batch-store.ts";
import {
  answersByKey,
  BATCH_INLINE_MAX_BYTES,
  type BatchRequest,
  batchRequestBody,
  createGeminiBatchClient,
  GeminiBatchError,
} from "./gemini-batch.ts";
import {
  estimateImageCallUsd,
  firstPictureOf,
  type GeminiImageSize,
  generationConfig,
  saveKept,
} from "./gemini-image.ts";
import {
  CapturedImageRequest,
  createImageGenerateHandler,
  type ImageGenerateDeps,
} from "./handler.ts";

export interface ImageBatchDeps extends ImageGenerateDeps {
  /** Test seam: the Batch API's fetch (default: `geminiFetch`, else the global one). */
  batchFetch?: typeof globalThis.fetch;
  /** Test seam: the clock. */
  now?: () => Date;
}

/** Why a picture went the usual way (Turkish, shown on the post's tile). */
export const BATCH_NOTES = {
  soon: "Yayın tarihi 48 saatten yakın; görsel hızlı yoldan üretiliyor.",
  prepare: (why: string) =>
    `Toplu üretime hazırlanamadı (${why.slice(0, 120)}); görsel hızlı yoldan üretiliyor.`,
  tooBig: "Görsel isteği toplu üretim için fazla büyük; hızlı yoldan üretiliyor.",
  refused: (why: string) =>
    `Toplu üretime gönderilemedi (${why.slice(0, 120)}); görsel hızlı yoldan üretiliyor.`,
  notSent: "Toplu üretime gönderilemedi; görsel hızlı yoldan üretiliyor.",
  failed: "Toplu üretim başarısız oldu; görsel hızlı yoldan üretiliyor.",
  cancelled: "Toplu üretim iptal edildi; görsel hızlı yoldan üretiliyor.",
  expired: "Toplu üretim süresi doldu (48 saat); görsel hızlı yoldan üretiliyor.",
  tooLong: "Toplu üretim 50 saatte bitmedi; görsel hızlı yoldan üretiliyor.",
  noPicture: (why: string) =>
    `Toplu üretim bu görseli vermedi (${why.slice(0, 80)}); hızlı yoldan üretiliyor.`,
} as const;

function modelOf(deps: ImageBatchDeps, payload: ImageGeneratePayloadInput): string {
  return (
    payload.model?.trim() ||
    deps.settings.parentEnv.STUDIO_GEMINI_IMAGE_MODEL?.trim() ||
    deps.settings.geminiImageModel ||
    DEFAULT_IMAGE_MODEL
  );
}

/** Queues one picture job (`contentId` on the job: the poll finds the post's newer ones). */
async function queuePicture(
  deps: Pick<ImageBatchDeps, "api">,
  input: { brandId: string; contentId: string; payload: ImageGeneratePayloadInput },
  signal?: AbortSignal,
): Promise<Job> {
  return deps.api.client.jobs.create(
    {
      type: "image.generate",
      brandId: input.brandId,
      contentId: input.contentId,
      payload: input.payload as Record<string, unknown>,
    },
    signal ? { signal } : undefined,
  );
}

/** The slot of a picture job (`approval.slotId`, else `targetSlotId`). */
function slotOf(job: Pick<Job, "payload">): unknown {
  const p = (job.payload ?? {}) as { approval?: { slotId?: unknown }; targetSlotId?: unknown };
  return p.approval?.slotId ?? p.targetSlotId;
}

/** The post's picture jobs created since `sinceIso`, by slot (newest wins). */
async function slotJobsSince(
  deps: Pick<ImageBatchDeps, "api">,
  contentId: string,
  sinceIso: string,
): Promise<Map<string, string>> {
  const since = Date.parse(sinceIso);
  const list = await deps.api.client.jobs.list({
    contentId,
    type: "image.generate",
    limit: 50,
  });
  const out = new Map<string, string>();
  for (const job of list.items) {
    const slot = slotOf(job);
    if (typeof slot === "string" && Date.parse(job.createdAt) >= since) out.set(slot, job.id);
  }
  return out;
}

function batchClient(deps: ImageBatchDeps, apiKey: string, signal?: AbortSignal) {
  return createGeminiBatchClient({
    apiKey,
    fetch: deps.batchFetch ?? deps.geminiFetch ?? globalThis.fetch.bind(globalThis),
    ...(signal ? { signal } : {}),
  });
}

export function createImageBatchSubmitHandler(deps: ImageBatchDeps) {
  const capture = createImageGenerateHandler({ ...deps, captureFirstRequest: true });
  const now = () => deps.now?.() ?? new Date();

  return defineHandler({
    payload: ImageBatchSubmitPayload,
    run: async (payload, ctx: JobContext): Promise<ImageBatchSubmitOutput> => {
      const brandId = ctx.job.brandId;
      if (!brandId) throw new Error("image.batch_submit işi için brandId gerekli.");
      const { signal } = ctx;

      // A retried job whose batch was already sent: nothing to do again.
      const kept = await readBatchRecord(deps.stateDir, ctx.jobId);
      if (kept?.batchName) {
        return {
          waiting: true,
          batchName: kept.batchName,
          slotIds: kept.items.filter((i) => i.state === "waiting").map((i) => i.slotId),
          normal: [],
          estimatedUsd: kept.estimatedUsd,
        };
      }

      const normal: ImageBatchSubmitOutput["normal"] = [];
      // A retried job (an earlier attempt queued some pictures the usual way, then stopped):
      // those slots are not queued twice.
      const earlier =
        (ctx.attempt ?? 1) > 1
          ? await slotJobsSince(deps, payload.contentId, ctx.job.createdAt)
          : new Map<string, string>();
      const goNormal = async (
        item: { slotId: string; payload: ImageGeneratePayloadInput },
        note: string,
      ) => {
        const queued = earlier.get(item.slotId);
        if (queued) {
          normal.push({ slotId: item.slotId, jobId: queued, note });
          return;
        }
        const job = await queuePicture(
          deps,
          { brandId, contentId: payload.contentId, payload: { ...item.payload, batchNote: note } },
          signal,
        );
        normal.push({ slotId: item.slotId, jobId: job.id, note });
      };
      const done = (): ImageBatchSubmitOutput => ({
        waiting: false,
        batchName: null,
        slotIds: [],
        normal,
        estimatedUsd: 0,
      });

      // The 48-hour rule again: the design may have taken long, or the plan moved the day.
      if (!imageBatchAllowed(payload.date, now())) {
        for (const item of payload.items) await goNormal(item, BATCH_NOTES.soon);
        return done();
      }
      const apiKey = getGeminiApiKey(deps.settings);
      if (!apiKey) {
        throw new Error(`Görsel üretimi için Gemini API anahtarı gerekli. ${GEMINI_KEY_MISSING}`);
      }

      // Each picture's first request, prepared exactly as its `image.generate` job would.
      const model = modelOf(deps, payload.items[0]?.payload ?? { prompt: "-" });
      const prepared: {
        item: (typeof payload.items)[number];
        request: CapturedImageRequest["request"];
      }[] = [];
      for (const [index, item] of payload.items.entries()) {
        const subCtx: JobContext = {
          ...ctx,
          jobId: `${ctx.jobId}-batch-${index + 1}`,
          job: {
            ...ctx.job,
            type: "image.generate",
            payload: item.payload as Record<string, unknown>,
          },
          progress: (value, message) =>
            ctx.progress(
              0.05 + (0.75 * (index + Math.min(1, Math.max(0, value)))) / payload.items.length,
              message,
            ),
        };
        try {
          await capture.run(ImageGeneratePayload.parse(item.payload), subCtx);
          // Finished without a paid call (should not happen): it is made the usual way.
          await goNormal(item, BATCH_NOTES.prepare("istek yakalanamadı"));
        } catch (error) {
          if (error instanceof CapturedImageRequest) {
            if (modelOf(deps, item.payload) !== model) {
              await goNormal(item, BATCH_NOTES.prepare("farklı model"));
            } else {
              prepared.push({ item, request: error.request });
            }
            continue;
          }
          if (signal.aborted) throw error;
          if (error instanceof RetryableError) throw error;
          await goNormal(item, BATCH_NOTES.prepare((error as Error).message ?? String(error)));
        }
      }
      if (prepared.length === 0) return done();

      // Inline requests stay under the Batch API's 20 MB; a picture that does not fit goes the
      // usual way.
      const requests: BatchRequest[] = [];
      const sent: typeof prepared = [];
      let body = "";
      for (const p of prepared) {
        const request: BatchRequest = {
          key: p.item.slotId,
          parts: p.request.parts,
          generationConfig: generationConfig({
            modalities: ["IMAGE"],
            aspectRatio: p.request.aspectRatio,
            imageSize: p.request.imageSize,
          }),
        };
        const next = JSON.stringify(
          batchRequestBody(`studio-${ctx.jobId}`, [...requests, request]),
        );
        if (Buffer.byteLength(next) > BATCH_INLINE_MAX_BYTES) {
          await goNormal(p.item, BATCH_NOTES.tooBig);
          continue;
        }
        requests.push(request);
        sent.push(p);
        body = next;
      }
      if (sent.length === 0) return done();

      // The budget is checked when the batch is sent (its cost arrives hours later): the
      // general and the brand's monthly cap both apply.
      const estimatedUsd =
        sent.reduce(
          (sum, p) =>
            sum +
            estimateImageCallUsd(model, {
              imageSize: p.request.imageSize as GeminiImageSize,
              inputImages: p.request.parts.filter((part) => part.inlineData !== undefined).length,
              outputImages: 1,
              hasText: p.request.parts.some((part) => typeof part.text === "string"),
            }),
          0,
        ) * GEMINI_BATCH_PRICE_FACTOR;
      const release = await reserveSinkBudget(
        geminiUsageSink(deps.aiUsage, { kind: "image", jobId: ctx.jobId }),
        estimatedUsd,
      );
      release();

      const record: BatchRecord = {
        id: ctx.jobId,
        brandId,
        contentId: payload.contentId,
        model,
        batchName: null,
        submittedAt: now().toISOString(),
        estimatedUsd: Math.round(estimatedUsd * 10_000) / 10_000,
        items: sent.map(
          (p): BatchRecordItem => ({
            slotId: p.item.slotId,
            key: p.item.slotId,
            payload: p.item.payload,
            state: "waiting",
          }),
        ),
      };
      // Kept before sending: a worker that stops right after is followed up by the poll.
      await writeBatchRecord(deps.stateDir, record);
      ctx.progress(0.85, "Görseller toplu üretime (Gemini Batch, yarı fiyat) gönderiliyor");
      try {
        record.batchName = await batchClient(deps, apiKey, signal).submit(model, body);
      } catch (error) {
        if (signal.aborted) throw error;
        if (error instanceof GeminiBatchError && error.retryable) {
          throw new RetryableError(error.message);
        }
        await removeBatchRecord(deps.stateDir, record.id);
        for (const p of sent) {
          await goNormal(p.item, BATCH_NOTES.refused((error as Error).message ?? String(error)));
        }
        return done();
      }
      record.submittedAt = now().toISOString();
      await writeBatchRecord(deps.stateDir, record);
      deps.logger.info(
        `[job ${ctx.jobId}] ${sent.length} picture(s) sent to the Batch API as ${record.batchName} (≈ ${record.estimatedUsd} $)`,
      );
      ctx.progress(1, "Toplu üretimde bekliyor (saatler sürebilir)");
      return {
        waiting: true,
        batchName: record.batchName,
        slotIds: record.items.map((i) => i.slotId),
        normal,
        estimatedUsd: record.estimatedUsd,
      };
    },
  });
}

// --- the poll -----------------------------------------------------------------------------------

export interface ImageBatchPollerOptions {
  /** Between rounds (default 5 min: a batch takes hours). */
  intervalMs?: number;
  /** The first round after `start` (default 20 s). */
  firstDelayMs?: number;
  /** A record never sent (the worker stopped mid-way) goes the usual way after this (30 min). */
  unsentAfterMs?: number;
  /** A batch still waiting after this is cancelled and made the usual way (50 h). */
  maxWaitMs?: number;
  /** Pictures of finished batches are removed after this (7 days). */
  keepPicturesMs?: number;
}

export const BATCH_POLLER_DEFAULTS = {
  intervalMs: 5 * 60_000,
  firstDelayMs: 20_000,
  unsentAfterMs: 30 * 60_000,
  maxWaitMs: 50 * 60 * 60_000,
  keepPicturesMs: 7 * 24 * 60 * 60_000,
} as const;

/**
 * Follows the batches kept on this Mac (see the module comment). One round at a time; a round
 * never throws (a failure is logged and tried again next round).
 */
export class ImageBatchPoller {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running: Promise<void> | undefined;
  private stopped = true;
  private readonly options: Required<ImageBatchPollerOptions>;

  constructor(
    private readonly deps: ImageBatchDeps,
    options: ImageBatchPollerOptions = {},
  ) {
    this.options = { ...BATCH_POLLER_DEFAULTS, ...options };
  }

  private get logger(): Logger {
    return this.deps.logger;
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.schedule(this.options.firstDelayMs);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    await this.running?.catch(() => undefined);
  }

  private schedule(ms: number): void {
    if (this.stopped) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      void this.round().finally(() => this.schedule(this.options.intervalMs));
    }, ms);
    this.timer.unref?.();
  }

  /** One pass over every kept batch. */
  round(): Promise<void> {
    this.running ??= (async () => {
      try {
        const records = await listBatchRecords(this.deps.stateDir);
        for (const record of records) {
          try {
            await this.follow(record);
          } catch (error) {
            this.logger.warn(
              `image batch ${record.id}: follow-up failed (next round): ${(error as Error).message}`,
            );
          }
        }
        await pruneBatchPictures(
          this.deps.stateDir,
          this.options.keepPicturesMs,
          this.now().getTime(),
        );
      } catch (error) {
        this.logger.warn(`image batches: round failed: ${(error as Error).message}`);
      } finally {
        this.running = undefined;
      }
    })();
    return this.running;
  }

  private async follow(record: BatchRecord): Promise<void> {
    const waiting = record.items.filter((i) => i.state === "waiting");
    if (waiting.length === 0) {
      await removeBatchRecord(this.deps.stateDir, record.id);
      return;
    }
    const age = this.now().getTime() - Date.parse(record.submittedAt);
    if (!record.batchName) {
      if (age > this.options.unsentAfterMs) await this.allNormal(record, BATCH_NOTES.notSent);
      return;
    }
    const apiKey = getGeminiApiKey(this.deps.settings);
    if (!apiKey) return;
    const client = batchClient(this.deps, apiKey);
    const status = await client.get(record.batchName);
    switch (status.state) {
      case "pending":
      case "running":
        if (age > this.options.maxWaitMs) {
          await client
            .cancel(record.batchName)
            .catch((error: unknown) =>
              this.logger.warn(
                `image batch ${record.id}: cancel failed: ${(error as Error).message}`,
              ),
            );
          await this.allNormal(record, BATCH_NOTES.tooLong);
        }
        return;
      case "failed":
        await this.allNormal(record, BATCH_NOTES.failed);
        return;
      case "cancelled":
        await this.allNormal(record, BATCH_NOTES.cancelled);
        return;
      case "expired":
        await this.allNormal(record, BATCH_NOTES.expired);
        return;
      case "succeeded":
        break;
    }

    const answers = answersByKey(
      record.items.map((i) => i.key),
      status.answers,
    );
    for (const item of waiting) {
      const answer = answers.get(item.key);
      const response = answer?.response ?? null;
      // Recorded whatever became of the picture: the Batch API charged for it.
      const usage = (response as { usageMetadata?: GeminiUsageMetadata } | null)?.usageMetadata;
      const picture = response ? firstPictureOf(response) : null;
      if (picture?.image) {
        const used = picture.model ?? record.model;
        await saveKept(
          { dir: batchPictureDir(this.deps.stateDir, record.id, item.slotId), name: "raw" },
          used,
          [picture.image],
          false,
        );
        await this.queue(record, item, {
          ...item.payload,
          batchRaw: { batchId: record.id, slotId: item.slotId },
        });
      } else {
        const why =
          answer?.error?.message ?? (picture && !picture.image ? picture.reason : "yanıt yok");
        item.note = BATCH_NOTES.noPicture(why);
        await this.queue(record, item, { ...item.payload, batchNote: item.note });
      }
      if (usage) {
        this.deps.aiUsage?.gemini(
          { ...sampleFromMetadata(record.model, usage), batch: true },
          { kind: "image", jobId: record.id },
        );
      }
    }
    await removeBatchRecord(this.deps.stateDir, record.id);
    this.logger.info(`image batch ${record.id}: ${record.batchName} ended; pictures queued`);
  }

  /** The waiting pictures of a batch, queued the usual way. */
  private async allNormal(record: BatchRecord, note: string): Promise<void> {
    this.logger.warn(`image batch ${record.id}: ${note}`);
    for (const item of record.items.filter((i) => i.state === "waiting")) {
      item.note = note;
      await this.queue(record, item, { ...item.payload, batchNote: note });
    }
    await removeBatchRecord(this.deps.stateDir, record.id);
  }

  /**
   * Queues a picture's `image.generate` job, unless the post already has a newer picture job for
   * the slot ("Şimdi üret", or a round that stopped after queueing). The record is written after
   * each one, so a stopped round never queues a picture twice.
   */
  private async queue(
    record: BatchRecord,
    item: BatchRecordItem,
    payload: ImageGeneratePayloadInput,
  ): Promise<void> {
    if (await this.hasNewerPicture(record, item)) {
      item.state = "skipped";
    } else {
      try {
        const job = await queuePicture(this.deps, {
          brandId: record.brandId,
          contentId: record.contentId,
          payload,
        });
        item.state = "queued";
        item.jobId = job.id;
      } catch (error) {
        const { status, code } = error as { status?: number; code?: string };
        // The month's budget is used up: the picture stays here (its first try is paid for)
        // and is queued by a later round, once the budget allows new work again.
        if (code === "ai_budget_exhausted") throw error;
        // The post is gone (deleted, in the trash): nothing to make.
        if (status === 404 || status === 409 || status === 400) {
          this.logger.warn(
            `image batch ${record.id}: picture for ${item.slotId} not queued: ${(error as Error).message}`,
          );
          item.state = "skipped";
        } else {
          throw error;
        }
      }
    }
    await writeBatchRecord(this.deps.stateDir, record);
  }

  private async hasNewerPicture(record: BatchRecord, item: BatchRecordItem): Promise<boolean> {
    return (await slotJobsSince(this.deps, record.contentId, record.submittedAt)).has(item.slotId);
  }
}
