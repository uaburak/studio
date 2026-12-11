/**
 * Gemini image model client (`generateContent`, e.g. `gemini-nano-banana-3`): one paid call per
 * task, with everything a paid picture needs around it:
 *
 * - `generate`: today's picture generation (`image.generate`), the request body unchanged,
 * - `edit`: a base picture + a PNG mask (+ optional reference pictures) + text; without a mask the
 *   picture is a plain part (an unmasked edit: "İstemle düzenle", "Arka planı kaldır" with
 *   `background: TRANSPARENT`),
 * - `layers`: one picture split into full-canvas layers; every picture of the answer, in order,
 * - `upscale`: one picture made larger (no text: the API answers 400 to text).
 *
 * Around each call: the job's kept pictures (a picture is written to the job folder right after it
 * is paid for, under a name the caller gives — `raw`, `raw-2`, `edit-2`, `layers` …; a retried job
 * finds it and pays nothing), the budget reservation before the paid request (S7), the usage
 * record, waiting out 429s (U4), a request time limit and short Turkish errors.
 *
 * Field names come from the real API tries in docs/NB3-API-NOTLARI.md (mask: `imageMetadata`
 * `referenceType` BASE_IMAGE / MASK; upscale: `imageConfig.task` UPSCALE; transparent:
 * `imageConfig.background` TRANSPARENT; PNG out: `generationConfig.responseFormat.image.mimeType`
 * IMAGE_PNG). The default output is JPEG; a transparent one comes as PNG by itself.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { DEFAULT_IMAGE_OUTPUT_TOKENS, imageOutputTokens } from "@studio/contract";
import { type GeminiUsageSink, reserveSinkBudget } from "../ai/usage-recorder.ts";
import { abortableSleep } from "../claude/gate.ts";
import { type GeminiUsageMetadata, geminiCostUsd, sampleFromMetadata } from "../gemini/pricing.ts";
import { GEMINI_RATE_LIMIT_TRIES, rateLimitDelayMs } from "../gemini/retry.ts";
import type { Logger } from "../log.ts";
import { RetryableError } from "../registry.ts";

export type GeminiImageTask = "generate" | "edit" | "layers" | "upscale";
/** `imageConfig.imageSize`. */
export type GeminiImageSize = "1K" | "2K" | "4K" | "8K";
/** `imageConfig.background` ("TRANSPARENT": an RGBA PNG). */
export type GeminiImageBackground = "AUTO" | "TRANSPARENT";
/** One request part as the model gets it (`{ text }`, `{ inlineData }` …). */
export type GeminiImagePart = Record<string, unknown>;

/** A picture sent to the model (JPEG, PNG or WebP). */
export interface GeminiImageInput {
  bytes: Uint8Array;
  mimeType: string;
}

/** A picture the model returned. */
export interface GeminiImage {
  bytes: Uint8Array;
  mimeType: string;
}

/** Where a paid picture is kept until the job succeeds: `<dir>/<name>.json` + its picture files. */
export interface GeminiImageCache {
  dir: string;
  /** `raw`, `raw-2`, `edit-2`, `layers` … (letters, digits, `-`, `_`). */
  name: string;
}

/** The NB3 thinking level used ("minimal" verified; "low" is refused). */
export type GeminiThinkingLevel = "minimal";

export interface GeminiImageCallOptions {
  imageSize?: GeminiImageSize;
  aspectRatio?: string;
  background?: GeminiImageBackground;
  /** Ask for PNG (`responseFormat.image.mimeType: IMAGE_PNG`); without it the model sends JPEG. */
  outputMimeType?: "image/png";
  /** Time limit of one HTTP request (default 300 s; layers at least 300 s). */
  timeoutMs?: number;
  /**
   * How much the model thinks first (`thinkingConfig.thinkingLevel`); left out, its own default.
   * "minimal" cut Expand from ~21 s to ~16 s with the same result (2026-12-11, 9 real tries); on
   * Remove background it moved and enlarged the product, so only Expand asks for it. "low" is
   * refused (HTTP 400).
   */
  thinkingLevel?: GeminiThinkingLevel;
  /** Keep the paid picture(s) here; a kept one is returned without a new call. */
  cache?: GeminiImageCache;
}

export interface GeminiGenerateRequest extends GeminiImageCallOptions {
  /** The prompt parts (text, reference pictures), sent as they are. */
  parts: readonly GeminiImagePart[];
}

export interface GeminiEditRequest extends GeminiImageCallOptions {
  base: GeminiImageInput;
  /**
   * White where the picture may change, black where it stays (PNG, the base's size). None: an
   * unmasked edit — the picture goes as a plain part (no `referenceType`), as layers sends it.
   */
  mask?: GeminiImageInput;
  references?: readonly GeminiImageInput[];
  prompt: string;
}

export interface GeminiLayersRequest extends Omit<GeminiImageCallOptions, "outputMimeType"> {
  image: GeminiImageInput;
  /** Names the layers wanted (layering is asked for in words). */
  prompt: string;
}

export interface GeminiUpscaleRequest
  extends Omit<GeminiImageCallOptions, "imageSize" | "aspectRatio" | "background"> {
  image: GeminiImageInput;
  /** The target size. */
  imageSize: GeminiImageSize;
}

export interface GeminiImageResult extends GeminiImage {
  /** The model that answered (`modelVersion`), else the one asked. */
  model: string;
  /** True when the picture came from the cache (no new charge). */
  reused: boolean;
}

export interface GeminiLayersResult {
  /** Every picture of the answer, in the order the model sent them (bottom layer first). */
  images: GeminiImage[];
  model: string;
  reused: boolean;
}

export interface GeminiImageClientOptions {
  apiKey: string;
  model: string;
  fetch?: typeof globalThis.fetch;
  /** The waits between 429 tries (default: an abortable sleep). */
  sleep?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
  /** The job's signal; every request also has its own time limit. */
  signal?: AbortSignal;
  /** Usage record + budget (`geminiUsageSink`); none: nothing recorded or reserved. */
  usage?: GeminiUsageSink | undefined;
  logger: Logger;
  /** For log lines. */
  jobId?: string;
}

export interface GeminiImageClient {
  generate(request: GeminiGenerateRequest): Promise<GeminiImageResult>;
  edit(request: GeminiEditRequest): Promise<GeminiImageResult>;
  layers(request: GeminiLayersRequest): Promise<GeminiLayersResult>;
  upscale(request: GeminiUpscaleRequest): Promise<GeminiImageResult>;
}

/** Input tokens of one picture sent to the model (pricing page, NB3). */
export const GEMINI_INPUT_IMAGE_TOKENS = 1_120;
/** Pictures a layer split is budgeted for (the answer's count is not known beforehand). */
export const GEMINI_LAYERS_ESTIMATE_IMAGES = 4;
/** Default time limit of one request; also the least a layer split gets (50–71 s measured). */
export const GEMINI_IMAGE_TIMEOUT_MS = 300_000;
/** Text tokens a prompt is budgeted for. */
const PROMPT_TEXT_TOKENS = 500;
/** A picture of a model without a price row. */
const UNPRICED_PICTURE_USD = 0.04;

const CACHE_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const SAFETY_REASONS = new Set(["SAFETY", "PROHIBITED_CONTENT", "IMAGE_SAFETY"]);

/** A picture as a request part; `referenceType` marks the base picture / the mask of an edit. */
export function geminiInlinePart(
  image: GeminiImageInput,
  referenceType?: "BASE_IMAGE" | "MASK",
): GeminiImagePart {
  return {
    inlineData: {
      mimeType: image.mimeType,
      data: Buffer.from(
        image.bytes.buffer,
        image.bytes.byteOffset,
        image.bytes.byteLength,
      ).toString("base64"),
    },
    ...(referenceType ? { imageMetadata: { referenceType } } : {}),
  };
}

/** The time limit of one request of `task` (layers: never under 300 s). */
export function imageRequestTimeoutMs(task: GeminiImageTask, timeoutMs?: number): number {
  const asked =
    timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : GEMINI_IMAGE_TIMEOUT_MS;
  return task === "layers" ? Math.max(GEMINI_IMAGE_TIMEOUT_MS, asked) : asked;
}

/**
 * The cost reserved before a paid call: `outputImages` pictures of `imageSize` plus
 * `GEMINI_INPUT_IMAGE_TOKENS` per picture sent (and a prompt's text).
 */
export function estimateImageCallUsd(
  model: string,
  call: { imageSize?: string; inputImages: number; outputImages: number; hasText: boolean },
  at: Date = new Date(),
): number {
  const perPicture = call.imageSize
    ? imageOutputTokens(model, call.imageSize)
    : DEFAULT_IMAGE_OUTPUT_TOKENS;
  const pictureTokens = perPicture * call.outputImages;
  return (
    geminiCostUsd(
      {
        model,
        promptTokens:
          (call.hasText ? PROMPT_TEXT_TOKENS : 0) + call.inputImages * GEMINI_INPUT_IMAGE_TOKENS,
        cachedTokens: 0,
        candidatesTokens: pictureTokens,
        thoughtsTokens: 0,
        imageOutputTokens: pictureTokens,
      },
      at,
    ) ?? UNPRICED_PICTURE_USD * call.outputImages
  );
}

function sanitizeSecret(text: string, secret: string): string {
  if (!secret || secret.length < 4) return text;
  return text.split(secret).join("[REDACTED]");
}

/** `<name>.json`: one picture (`mimeType`, `file`) or several (`images`). */
interface KeptPictures {
  model: string;
  mimeType?: string;
  file?: string;
  images?: { mimeType: string; file: string }[];
}

async function loadKept(
  cache: GeminiImageCache,
): Promise<{ model: string; images: GeminiImage[] } | null> {
  try {
    const meta = JSON.parse(
      await readFile(path.join(cache.dir, `${cache.name}.json`), "utf8"),
    ) as KeptPictures;
    const entries =
      meta.images ??
      (meta.file ? [{ mimeType: meta.mimeType ?? "image/png", file: meta.file }] : []);
    if (entries.length === 0) return null;
    const images: GeminiImage[] = [];
    for (const entry of entries) {
      const bytes = new Uint8Array(await readFile(path.join(cache.dir, entry.file)));
      if (bytes.byteLength === 0) return null;
      images.push({ bytes, mimeType: entry.mimeType });
    }
    return { model: meta.model, images };
  } catch {
    return null;
  }
}

/** Pictures first, the `.json` last (renamed into place): a half-written set is never found. */
export async function saveKept(
  cache: GeminiImageCache,
  model: string,
  images: GeminiImage[],
  several: boolean,
): Promise<void> {
  await mkdir(cache.dir, { recursive: true });
  const files = images.map((image, i) => ({
    mimeType: image.mimeType,
    file: several ? `${cache.name}-${i + 1}.bin` : `${cache.name}.bin`,
  }));
  for (const [i, entry] of files.entries()) {
    await writeFile(path.join(cache.dir, entry.file), images[i]?.bytes ?? new Uint8Array());
  }
  const meta: KeptPictures = several
    ? { model, images: files }
    : { mimeType: files[0]?.mimeType ?? "image/png", model, file: files[0]?.file ?? "" };
  const tmp = path.join(cache.dir, `${cache.name}.json.${randomUUID()}.tmp`);
  await writeFile(tmp, JSON.stringify(meta), "utf8");
  await rename(tmp, path.join(cache.dir, `${cache.name}.json`));
}

/** Turkish messages per task (generate: the ones `image.generate` always had). */
const MESSAGES: Record<
  GeminiImageTask,
  { failed: (status: number) => string; refused: string; empty: string }
> = {
  generate: {
    failed: (status) =>
      `Gemini görsel üretimi başarısız oldu (HTTP ${status}). Tarifi değiştirip yeniden deneyin.`,
    refused:
      "Gemini bu tarifle görsel üretmedi (içerik kuralları). Tarifi değiştirip yeniden deneyin.",
    empty: "Gemini görsel döndürmedi. Tarifi değiştirip yeniden deneyin.",
  },
  edit: {
    failed: (status) => `Gemini görseli düzenleyemedi (HTTP ${status}).`,
    refused: "Gemini bu düzenlemeyi yapmadı (içerik kuralları).",
    empty: "Gemini düzenlenmiş görsel döndürmedi.",
  },
  layers: {
    failed: (status) => `Gemini görseli katmanlara ayıramadı (HTTP ${status}).`,
    refused: "Gemini bu görseli katmanlara ayırmadı (içerik kuralları).",
    empty: "Gemini katman döndürmedi.",
  },
  upscale: {
    failed: (status) => `Gemini görseli büyütemedi (HTTP ${status}).`,
    refused: "Gemini bu görseli büyütmedi (içerik kuralları).",
    empty: "Gemini büyütülmüş görsel döndürmedi.",
  },
};

interface ResponsePart {
  inlineData?: { mimeType?: string; data?: string };
  thought?: boolean;
}

/**
 * The first picture of a `generateContent` answer (the Batch API's answers have the same shape),
 * else why there is none (`finishReason` / `blockReason`, "yok"): what `generate` keeps.
 */
export function firstPictureOf(
  body: unknown,
):
  | { image: GeminiImage; model: string | null }
  | { image: null; reason: string; refused: boolean } {
  const answer = (body ?? {}) as {
    candidates?: { finishReason?: string; content?: { parts?: ResponsePart[] } }[];
    promptFeedback?: { blockReason?: string };
    modelVersion?: string;
  };
  const candidate = answer.candidates?.[0];
  const part = (candidate?.content?.parts ?? []).find((p) => p.inlineData?.data);
  if (!part) {
    const reason = candidate?.finishReason ?? answer.promptFeedback?.blockReason ?? "yok";
    return { image: null, reason, refused: SAFETY_REASONS.has(reason) };
  }
  const buf = Buffer.from(part.inlineData?.data ?? "", "base64");
  return {
    image: {
      bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
      mimeType: part.inlineData?.mimeType ?? "image/png",
    },
    model: answer.modelVersion ?? null,
  };
}

interface CallSpec {
  task: GeminiImageTask;
  parts: readonly GeminiImagePart[];
  generationConfig: Record<string, unknown>;
  imageSize?: string | undefined;
  /** Pictures the budget counts for the answer. */
  outputImages: number;
  /** Every picture of the answer (layers), else the first. */
  all: boolean;
  timeoutMs?: number | undefined;
  cache?: GeminiImageCache | undefined;
}

export function generationConfig(config: {
  modalities: string[];
  task?: "UPSCALE";
  background?: GeminiImageBackground | undefined;
  aspectRatio?: string | undefined;
  imageSize?: string | undefined;
  outputMimeType?: "image/png" | undefined;
  thinkingLevel?: GeminiThinkingLevel | undefined;
}): Record<string, unknown> {
  const imageConfig = {
    ...(config.task ? { task: config.task } : {}),
    ...(config.background ? { background: config.background } : {}),
    ...(config.aspectRatio ? { aspectRatio: config.aspectRatio } : {}),
    ...(config.imageSize ? { imageSize: config.imageSize } : {}),
  };
  return {
    responseModalities: config.modalities,
    ...(Object.keys(imageConfig).length > 0 ? { imageConfig } : {}),
    ...(config.thinkingLevel ? { thinkingConfig: { thinkingLevel: config.thinkingLevel } } : {}),
    ...(config.outputMimeType === "image/png"
      ? { responseFormat: { image: { mimeType: "IMAGE_PNG" } } }
      : {}),
  };
}

export function createGeminiImageClient(options: GeminiImageClientOptions): GeminiImageClient {
  const { apiKey, model, signal, usage, logger } = options;
  const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  const sleep = options.sleep ?? abortableSleep;
  const job = options.jobId ? `[job ${options.jobId}] ` : "";

  const call = async (
    spec: CallSpec,
  ): Promise<{ images: GeminiImage[]; model: string; reused: boolean }> => {
    const messages = MESSAGES[spec.task];
    if (spec.cache) {
      if (!CACHE_NAME.test(spec.cache.name)) {
        throw new Error(`Geçersiz görsel önbelleği adı: ${spec.cache.name}`);
      }
      const kept = await loadKept(spec.cache);
      if (kept) return { images: kept.images, model: kept.model, reused: true };
    }

    let usedModelVersion = model;
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const estimatedUsd = estimateImageCallUsd(model, {
      imageSize: spec.imageSize,
      inputImages: spec.parts.filter((part) => part.inlineData !== undefined).length,
      outputImages: spec.outputImages,
      hasText: spec.parts.some((part) => typeof part.text === "string"),
    });
    const limitMs = imageRequestTimeoutMs(spec.task, spec.timeoutMs);
    const body = JSON.stringify({
      contents: [{ role: "user", parts: spec.parts }],
      generationConfig: spec.generationConfig,
    });
    const timedOut = () =>
      new RetryableError(
        `Gemini görsel isteği ${Math.max(1, Math.round(limitMs / 1000))} sn içinde yanıt vermedi; yeniden denenecek.`,
      );

    let res: Response;
    let rawBody: unknown;
    for (let tries = 0; ; tries++) {
      // "Bütçe dolunca dur": reserve estimated cost before the paid call (S7); the general
      // and the brand's monthly cap both apply (the job's brand).
      const releaseBudget = await reserveSinkBudget(usage, estimatedUsd);
      try {
        const timeout = AbortSignal.timeout(limitMs);
        const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
        const outOfTime = () => timeout.aborted && !signal?.aborted;
        try {
          res = await doFetch(url, {
            method: "POST",
            headers: {
              "x-goog-api-key": apiKey,
              "content-type": "application/json",
            },
            body,
            signal: requestSignal,
          });
        } catch (error) {
          if (outOfTime()) throw timedOut();
          throw error;
        }
        let readFailed = false;
        const rawText = await res.text().catch(() => {
          readFailed = true;
          return "";
        });
        if (readFailed && outOfTime()) throw timedOut();
        try {
          rawBody = JSON.parse(rawText);
        } catch {
          rawBody = {};
        }
        if (res.ok) {
          const usageMetadata = (
            rawBody as { usageMetadata?: GeminiUsageMetadata; modelVersion?: string }
          ).usageMetadata;
          const version = (rawBody as { modelVersion?: string }).modelVersion;
          if (version) usedModelVersion = version;
          releaseBudget();
          if (usageMetadata) {
            usage?.(sampleFromMetadata(version ?? model, usageMetadata));
          }
          break;
        }
        releaseBudget();
        if (res.status !== 429) break;
        // A per-minute quota: wait as long as Google says and ask again (U4).
        const delay = rateLimitDelayMs(res.headers, rawText, tries);
        if (delay === null || tries + 1 >= GEMINI_RATE_LIMIT_TRIES) break;
        await sleep(delay, signal);
      } finally {
        releaseBudget();
      }
    }
    const label = spec.task === "generate" ? "gemini image" : `gemini image ${spec.task}`;
    if (!res.ok) {
      const errObj = (rawBody as { error?: { message?: string; status?: string } }).error ?? {};
      const msg = sanitizeSecret(String(errObj.message ?? `HTTP ${res.status}`), apiKey).slice(
        0,
        500,
      );
      logger.warn(`${job}${label} error ${res.status}: ${msg}`);
      if (res.status >= 500 || res.status === 429) {
        throw new RetryableError(
          res.status === 429
            ? "Gemini görsel kotası doldu (çok istek); biraz sonra yeniden denenecek."
            : "Gemini görsel servisi şu an yanıt vermiyor; yeniden denenecek.",
        );
      }
      if (res.status === 401 || res.status === 403) {
        throw new Error(
          "Gemini anahtarı kabul edilmedi. Ayarlar → Yapay zekâ'dan anahtarı yeniden girin.",
        );
      }
      throw new Error(messages.failed(res.status));
    }

    const candidate = (
      rawBody as {
        candidates?: { finishReason?: string; content?: { parts?: ResponsePart[] } }[];
        promptFeedback?: { blockReason?: string };
      }
    ).candidates?.[0];
    const parts = candidate?.content?.parts ?? [];
    // Layers: every picture in order; the `toolCall` / `toolResponse` parts before them (and
    // any thought) carry none. Other tasks: the first picture, as `image.generate` always took.
    const pictureParts = spec.all
      ? parts.filter((part) => part.inlineData?.data && part.thought !== true)
      : parts.filter((part) => part.inlineData?.data).slice(0, 1);
    if (pictureParts.length === 0) {
      const reason =
        candidate?.finishReason ??
        (rawBody as { promptFeedback?: { blockReason?: string } }).promptFeedback?.blockReason ??
        "yok";
      logger.warn(`${job}gemini returned no picture (finishReason=${reason})`);
      throw new Error(SAFETY_REASONS.has(reason) ? messages.refused : messages.empty);
    }

    const images = pictureParts.map((part): GeminiImage => {
      const buf = Buffer.from(part.inlineData?.data ?? "", "base64");
      return {
        bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
        mimeType: part.inlineData?.mimeType ?? "image/png",
      };
    });
    // Persist raw bytes immediately after the paid model call so retries during OCR /
    // compositing / verification reuse the paid image instead of double-billing.
    if (spec.cache) {
      await saveKept(spec.cache, usedModelVersion, images, spec.all).catch((error: unknown) =>
        logger.warn(`could not keep raw generated picture: ${(error as Error).message}`),
      );
    }
    return { images, model: usedModelVersion, reused: false };
  };

  const single = async (spec: CallSpec): Promise<GeminiImageResult> => {
    const out = await call(spec);
    const first = out.images[0] as GeminiImage;
    return { bytes: first.bytes, mimeType: first.mimeType, model: out.model, reused: out.reused };
  };

  return {
    generate: (request) =>
      single({
        task: "generate",
        parts: request.parts,
        generationConfig: generationConfig({
          modalities: ["IMAGE"],
          background: request.background,
          aspectRatio: request.aspectRatio,
          imageSize: request.imageSize,
          outputMimeType: request.outputMimeType,
        }),
        imageSize: request.imageSize,
        outputImages: 1,
        all: false,
        timeoutMs: request.timeoutMs,
        cache: request.cache,
      }),

    edit: async (request) => {
      if (request.mask && request.mask.mimeType !== "image/png") {
        throw new Error("Düzenleme maskesi PNG olmalı.");
      }
      return single({
        task: "edit",
        parts: [
          ...(request.mask
            ? [geminiInlinePart(request.base, "BASE_IMAGE"), geminiInlinePart(request.mask, "MASK")]
            : [geminiInlinePart(request.base)]),
          ...(request.references ?? []).map((ref) => geminiInlinePart(ref)),
          { text: request.prompt },
        ],
        generationConfig: generationConfig({
          modalities: ["IMAGE"],
          background: request.background,
          aspectRatio: request.aspectRatio,
          imageSize: request.imageSize,
          outputMimeType: request.outputMimeType,
          thinkingLevel: request.thinkingLevel,
        }),
        imageSize: request.imageSize,
        outputImages: 1,
        all: false,
        timeoutMs: request.timeoutMs,
        cache: request.cache,
      });
    },

    layers: async (request) =>
      call({
        task: "layers",
        parts: [geminiInlinePart(request.image), { text: request.prompt }],
        generationConfig: generationConfig({
          modalities: ["TEXT", "IMAGE"],
          background: request.background ?? "AUTO",
          aspectRatio: request.aspectRatio,
          imageSize: request.imageSize,
          outputMimeType: "image/png",
        }),
        imageSize: request.imageSize,
        outputImages: GEMINI_LAYERS_ESTIMATE_IMAGES,
        all: true,
        timeoutMs: request.timeoutMs,
        cache: request.cache,
      }),

    upscale: (request) =>
      single({
        task: "upscale",
        // No text part: the API refuses an upscale with text (HTTP 400).
        parts: [geminiInlinePart(request.image)],
        generationConfig: generationConfig({
          modalities: ["IMAGE"],
          task: "UPSCALE",
          imageSize: request.imageSize,
          outputMimeType: request.outputMimeType,
        }),
        imageSize: request.imageSize,
        outputImages: 1,
        all: false,
        timeoutMs: request.timeoutMs,
        cache: request.cache,
      }),
  };
}
