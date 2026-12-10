/**
 * `image.edit` ("Alanı düzelt", docs/URETIM-RESIM.md): the masked area of one picture of the
 * brand's media redrawn from a prompt by the image model, stored as one asset of the brand.
 *
 * - The picture is read (it must be the job's brand's), turned upright (EXIF) and sent at most
 *   `MAX_SOURCE_EDGE` px on its long side with its mask (Gemini's MASK reference: white = change,
 *   black = keep; `maskMode: alpha` — the post editor's — is turned into it), the references and
 *   the owner's words (`gemini-image.ts` `edit`, docs/NB3-API-NOTLARI.md §3: 10–15 s,
 *   ≈ 0,044 $ at 1K). The answer is asked as PNG.
 * - The answer is brought to the picture's upright pixel size. With `composite` only the mask's
 *   inside is laid over the picture (`featherInside`: its edge softened a few px inside), so
 *   every pixel outside the mask is the picture's own (the model keeps it only roughly: ±1–4 noise,
 *   ≈ 30 px spill); without it the whole answer is stored (the post editor keeps its own lasso).
 * - One asset (`source: generated`, "<görsel> · düzeltme"; with `temporary` a temporary file the
 *   caller deletes once read). Inputs that are temporary files (the editor's picture and mask)
 *   are deleted when the job ends — done, or failed for good: one file per picture.
 *
 * A retried job never pays twice and never uploads twice: the paid answer is kept in the job's
 * folder right after the call, the uploaded result in `uploaded.json` right after its upload. The
 * folder goes when the job ends.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  ApiError,
  type ApprovalEditPlan,
  type ApprovalRequest,
  type Asset,
  approvalEditBase,
  approvalEditPlan,
  DEFAULT_IMAGE_MODEL,
  type ImageEditMaskMode,
  type ImageEditOutput,
  ImageEditPayload,
  temporaryAssetName,
} from "@studio/contract";
import sharp, { type Metadata, type OutputInfo } from "sharp";
import type { AgentDeps } from "../agent.ts";
import { geminiUsageSink } from "../ai/usage-recorder.ts";
import { GEMINI_KEY_MISSING, getGeminiApiKey } from "../gemini/json-call.ts";
import { defineHandler, type JobContext, RetryableError } from "../registry.ts";
import { buildEditApprovalCreate } from "./approval.ts";
import { createGeminiImageClient, type GeminiImageInput } from "./gemini-image.ts";
import { blendRepair, featherInside } from "./label-repair.ts";
import { MAX_SOURCE_EDGE, resultDir, TEMPORARY_PREFIX } from "./layers.ts";
import { deleteTemporaryInputs } from "./temporary.ts";

export interface ImageEditDeps extends AgentDeps {
  /** Test seam: Gemini's HTTP calls. */
  imageFetch?: typeof globalThis.fetch;
  /** Test seam: the waits between 429 retries. */
  imageSleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** Below this long side (px) the answer is asked at 1K, else at 2K (between 1024 and 2048). */
export const EDIT_2K_FROM_EDGE = 1448;

/** The answer's size nearest the picture's long side. */
export function editImageSize(width: number, height: number): "1K" | "2K" {
  return Math.max(width, height) < EDIT_2K_FROM_EDGE ? "1K" : "2K";
}

/** The softened band inside the mask's edge with `composite`: 2–8 px by the picture's size. */
export function compositeFeather(width: number, height: number): number {
  return Math.max(2, Math.min(8, Math.round(Math.min(width, height) / 256)));
}

/** The owner's words as the edit's prompt: change the white area only, keep the rest. */
export function imageEditPrompt(prompt: string): string {
  return [
    "Edit the base image only inside the area that the mask image marks in white; the area marked in black must stay exactly as it is.",
    `In the white area: ${prompt.trim()}`,
    "Keep the frame, its size, framing, lighting and perspective; blend the change naturally into its surroundings; keep every text, logo and label outside the area unchanged.",
    "Output only the edited image.",
  ].join("\n");
}

const SUPPORTED_INLINE_MIMES = new Set(["image/jpeg", "image/png", "image/webp"]);

const toBytes = (buffer: Buffer) =>
  new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);

/** A picture upright at its own size, and as the model gets it (at most `MAX_SOURCE_EDGE`). */
export interface EditPicture {
  /** Upright (EXIF applied), its own pixel size and format (PNG when it had to be turned). */
  upright: GeminiImageInput;
  width: number;
  height: number;
  /** What is sent: `upright`, or a PNG of at most `MAX_SOURCE_EDGE` on its long side. */
  sent: GeminiImageInput;
  sentWidth: number;
  sentHeight: number;
}

export async function readEditPicture(
  bytes: Uint8Array,
  contentType: string,
  unreadable: string,
): Promise<EditPicture> {
  let meta: Metadata;
  try {
    meta = await sharp(bytes, { animated: false }).metadata();
  } catch {
    throw new Error(unreadable);
  }
  const turned = (meta.orientation ?? 1) >= 5;
  const width = (turned ? meta.height : meta.width) ?? 0;
  const height = (turned ? meta.width : meta.height) ?? 0;
  if (!(width > 0 && height > 0)) throw new Error(unreadable);
  const mime = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  const upright: GeminiImageInput =
    (meta.orientation ?? 1) <= 1 && SUPPORTED_INLINE_MIMES.has(mime)
      ? { bytes, mimeType: mime }
      : {
          bytes: toBytes(await sharp(bytes, { animated: false }).rotate().png().toBuffer()),
          mimeType: "image/png",
        };
  if (Math.max(width, height) <= MAX_SOURCE_EDGE) {
    return { upright, width, height, sent: upright, sentWidth: width, sentHeight: height };
  }
  const { data, info } = await sharp(upright.bytes, { animated: false })
    .resize({ width: MAX_SOURCE_EDGE, height: MAX_SOURCE_EDGE, fit: "inside" })
    .png()
    .toBuffer({ resolveWithObject: true });
  return {
    upright,
    width,
    height,
    sent: { bytes: toBytes(data), mimeType: "image/png" },
    sentWidth: info.width,
    sentHeight: info.height,
  };
}

/**
 * The mask as 0 / 255 per pixel at `width` × `height` (255 = change): `white` — light (≥ 128) on
 * dark, transparent counting as dark; `alpha` — transparent (alpha < 128) on opaque.
 */
export async function readEditMask(
  bytes: Uint8Array,
  mode: ImageEditMaskMode,
  width: number,
  height: number,
): Promise<Uint8Array> {
  let pipeline = sharp(bytes, { animated: false }).rotate();
  pipeline =
    mode === "alpha"
      ? pipeline.ensureAlpha().extractChannel(3)
      : pipeline.flatten({ background: "#000000" }).toColourspace("b-w");
  let raw: { data: Buffer; info: OutputInfo };
  try {
    raw = await pipeline
      .resize(width, height, { fit: "fill" })
      .raw()
      .toBuffer({ resolveWithObject: true });
  } catch {
    throw new Error("Maske okunamadı.");
  }
  const { data, info } = raw;
  const out = new Uint8Array(width * height);
  for (let i = 0; i < out.length; i++) {
    const v = data[i * info.channels] ?? 0;
    out[i] = (mode === "alpha" ? v < 128 : v >= 128) ? 255 : 0;
  }
  return out;
}

/** A 0 / 255 mask as Gemini's MASK picture: white = change, black = keep (sRGB PNG). */
export async function geminiMaskPng(
  mask: Uint8Array,
  width: number,
  height: number,
): Promise<GeminiImageInput> {
  const rgb = Buffer.alloc(width * height * 3);
  for (let i = 0; i < mask.length; i++) {
    const v = mask[i] ? 255 : 0;
    rgb[i * 3] = v;
    rgb[i * 3 + 1] = v;
    rgb[i * 3 + 2] = v;
  }
  const png = await sharp(rgb, { raw: { width, height, channels: 3 } })
    .png()
    .toBuffer();
  return { bytes: toBytes(png), mimeType: "image/png" };
}

/** "<görsel adı> · düzeltme.<ext>" without the picture's extension. */
export function editFileName(original: string | null | undefined, ext: string): string {
  const base =
    (original ?? "")
      .replace(TEMPORARY_PREFIX, "")
      .replace(/\.[A-Za-z0-9]{1,5}$/, "")
      .trim()
      .slice(0, 120) || "Görsel";
  return `${base} · düzeltme.${ext}`;
}

const EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
};

interface UploadedEdit {
  assetId: string;
  width: number;
  height: number;
  mimeType: string;
  /** With `approvalId`: the new approval request, once created (a retry never makes two). */
  approvalId?: string;
  /** …and approved (placed into its slot). */
  approved?: boolean;
}

/**
 * The approval request whose picture is corrected (`approvalId`): it must be the job's brand's,
 * still correctable, and `baseAssetId` its picture. Read before anything is paid.
 */
async function editedApproval(
  deps: ImageEditDeps,
  approvalId: string,
  brandId: string,
  baseAssetId: string,
  signal: AbortSignal,
): Promise<{ original: ApprovalRequest; plan: ApprovalEditPlan }> {
  let original: ApprovalRequest;
  try {
    original = await deps.api.client.approvals.get(approvalId, { signal });
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      throw new Error("Görselin onay kaydı bulunamadı; silinmiş olabilir.");
    }
    throw error;
  }
  if (original.brandId !== brandId) throw new Error("Bu onay kaydı bu markanın değil.");
  const plan = approvalEditPlan(original);
  if (!plan) {
    throw new Error("Bu görsel artık düzeltilemez: reddedilmiş ya da yeniden üretilmiş.");
  }
  if (approvalEditBase(original, baseAssetId) !== baseAssetId) {
    throw new Error("Düzeltilecek görsel bu onay kaydının değil.");
  }
  return { original, plan };
}

/** The result uploaded by an earlier attempt of this job (none: null). */
async function loadUploaded(dir: string): Promise<UploadedEdit | null> {
  try {
    const kept = JSON.parse(await readFile(path.join(dir, "uploaded.json"), "utf8")) as {
      edit?: UploadedEdit;
    };
    return kept.edit?.assetId ? kept.edit : null;
  } catch {
    return null;
  }
}

async function saveUploaded(dir: string, edit: UploadedEdit): Promise<void> {
  await mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `uploaded.json.${randomUUID()}.tmp`);
  await writeFile(tmp, JSON.stringify({ edit }), "utf8");
  await rename(tmp, path.join(dir, "uploaded.json"));
}

export function createImageEditHandler(deps: ImageEditDeps) {
  return defineHandler({
    payload: ImageEditPayload,
    run: async (payload, ctx: JobContext): Promise<ImageEditOutput> => {
      const brandId = ctx.job.brandId;
      if (!brandId) throw new Error("image.edit işi için brandId gerekli.");
      const apiKey = getGeminiApiKey(deps.settings);
      if (!apiKey) {
        throw new Error(`Alanı düzeltmek için Gemini API anahtarı gerekli. ${GEMINI_KEY_MISSING}`);
      }
      // Masked edits are verified on NB3 only: STUDIO_GEMINI_IMAGE_MODEL (generation) does not apply.
      const model = payload.model?.trim() || DEFAULT_IMAGE_MODEL;
      const { signal } = ctx;
      const dir = resultDir(deps.stateDir, ctx.jobId);
      const tag = `[job ${ctx.jobId}]`;
      const post = payload.contentId ?? ctx.job.contentId;
      const references = payload.referenceAssetIds ?? [];
      deps.logger.info(
        `${tag} editing an area of ${payload.baseAssetId} (${model}, mask ${payload.maskMode}${references.length ? `, ${references.length} reference(s)` : ""}${payload.composite ? ", composite" : ""}${post ? `, post ${post}` : ""})`,
      );
      const inputs: Asset[] = [];
      const input = async (id: string, missing: string): Promise<Asset> => {
        let asset: Asset;
        try {
          asset = await deps.api.client.assets.get(id, { signal });
        } catch (error) {
          if (error instanceof ApiError && error.status === 404) throw new Error(missing);
          throw error;
        }
        if (asset.brandId !== brandId) throw new Error("Bu görsel bu markanın medyasında değil.");
        inputs.push(asset);
        if (asset.deletedAt) {
          throw new Error("Görsel çöp kutusunda; düzeltmek için önce geri alın.");
        }
        return asset;
      };
      try {
        const baseAsset = await input(
          payload.baseAssetId,
          "Düzeltilecek görsel bulunamadı; silinmiş olabilir.",
        );
        await input(payload.maskAssetId, "Düzeltme maskesi bulunamadı; silinmiş olabilir.");
        for (const id of references) {
          await input(id, "Referans görsel bulunamadı; silinmiş olabilir.");
        }
        const edited = payload.approvalId
          ? await editedApproval(deps, payload.approvalId, brandId, payload.baseAssetId, signal)
          : null;

        ctx.progress(0.05, "Görsel hazırlanıyor");
        const download = (id: string) =>
          deps.api.downloadAsset(id, { maxBytes: deps.settings.imageMaxBytes, signal });
        const baseFile = await download(payload.baseAssetId);
        const base = await readEditPicture(
          baseFile.bytes,
          baseFile.contentType,
          "Düzeltilecek görsel okunamadı.",
        );
        const maskFile = await download(payload.maskAssetId);
        const sentMask = await readEditMask(
          maskFile.bytes,
          payload.maskMode,
          base.sentWidth,
          base.sentHeight,
        );
        if (!sentMask.some((v) => v)) {
          throw new Error(
            "Maskede değiştirilecek alan yok; görselde bir alan seçip yeniden deneyin.",
          );
        }
        const referenceImages: GeminiImageInput[] = [];
        for (const id of references) {
          const file = await download(id);
          const ref = await readEditPicture(
            file.bytes,
            file.contentType,
            "Referans görsel okunamadı.",
          );
          referenceImages.push(ref.sent);
        }
        const imageSize = payload.imageSize ?? editImageSize(base.width, base.height);

        ctx.progress(0.15, "Alan yapay zekâ ile düzeltiliyor (yaklaşık 15 saniye)");
        const client = createGeminiImageClient({
          apiKey,
          model,
          fetch: deps.imageFetch ?? deps.geminiFetch ?? globalThis.fetch.bind(globalThis),
          sleep: deps.imageSleep,
          signal,
          usage: geminiUsageSink(deps.aiUsage, { kind: "image", jobId: ctx.jobId }),
          logger: deps.logger,
          jobId: ctx.jobId,
        });
        const answer = await client.edit({
          base: base.sent,
          mask: await geminiMaskPng(sentMask, base.sentWidth, base.sentHeight),
          ...(referenceImages.length ? { references: referenceImages } : {}),
          prompt: imageEditPrompt(payload.prompt),
          imageSize,
          outputMimeType: "image/png",
          cache: { dir, name: "edit" },
        });
        if (answer.reused) {
          deps.logger.info(`${tag} reusing the edit an earlier attempt paid for`);
          ctx.progress(0.7, "Daha önce düzeltilen görsel kullanılıyor (yeniden ücret yok)");
        }

        let uploaded = await loadUploaded(dir);
        if (!uploaded) {
          ctx.progress(0.8, "Sonuç hazırlanıyor");
          const { width, height } = base;
          let result: GeminiImageInput;
          try {
            if (payload.composite) {
              const mask =
                width === base.sentWidth && height === base.sentHeight
                  ? sentMask
                  : await readEditMask(maskFile.bytes, payload.maskMode, width, height);
              result = await blendRepair({
                base: base.upright.bytes,
                baseMimeType: base.upright.mimeType,
                edited: answer.bytes,
                alpha: featherInside(mask, width, height, compositeFeather(width, height)),
                width,
                height,
              });
            } else {
              const meta = await sharp(answer.bytes, { animated: false }).metadata();
              result =
                meta.width === width && meta.height === height && meta.format === "png"
                  ? { bytes: answer.bytes, mimeType: "image/png" }
                  : {
                      bytes: toBytes(
                        await sharp(answer.bytes, { animated: false })
                          .resize(width, height, { fit: "fill" })
                          .png()
                          .toBuffer(),
                      ),
                      mimeType: "image/png",
                    };
            }
          } catch {
            throw new Error("Gemini'nin döndürdüğü görsel okunamadı.");
          }
          signal.throwIfAborted();
          ctx.progress(0.9, payload.temporary ? "Sonuç gönderiliyor" : "Medyaya ekleniyor");
          const name = editFileName(
            baseAsset.originalFilename,
            EXTENSIONS[result.mimeType] ?? "png",
          );
          const created = await deps.api.client.assets.upload(
            {
              brandId,
              kind: "image",
              source: "generated",
              width,
              height,
              file: new Blob([result.bytes.slice()], { type: result.mimeType }),
              filename: payload.temporary ? temporaryAssetName(name) : name,
            },
            { signal },
          );
          uploaded = { assetId: created.id, width, height, mimeType: result.mimeType };
          // Kept before anything else: a retry never uploads the result again.
          await saveUploaded(dir, uploaded).catch((error: unknown) =>
            deps.logger.warn(
              `${tag} could not keep the uploaded edit: ${(error as Error).message}`,
            ),
          );
        }

        if (edited) {
          // The picture's new version: a new request (its card in the chat), approved at once
          // when the original was in use (a post's slot: placed, a new version of the post).
          const { original, plan } = edited;
          if (!uploaded.approvalId) {
            ctx.progress(0.94, "Onay kaydı hazırlanıyor");
            const created = await deps.api.client.workerApprovals.create(
              buildEditApprovalCreate({
                original,
                plan,
                jobId: ctx.jobId,
                assetId: uploaded.assetId,
              }),
              { signal },
            );
            uploaded = { ...uploaded, approvalId: created.id };
            await saveUploaded(dir, uploaded).catch(() => undefined);
          }
          if ((plan.kind === "placed" || plan.kind === "kept") && !uploaded.approved) {
            ctx.progress(
              0.97,
              plan.kind === "placed" ? "Görsel tasarıma yerleştiriliyor" : "Görsel kaydediliyor",
            );
            await deps.api.client.approvals.approve(
              uploaded.approvalId as string,
              { assetId: uploaded.assetId },
              { signal },
            );
            uploaded = { ...uploaded, approved: true };
            await saveUploaded(dir, uploaded).catch(() => undefined);
          }
        }

        ctx.progress(1, "Tamamlandı");
        await deleteTemporaryInputs(deps, inputs, tag);
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
        const { approvalId: newApproval, approved, ...picture } = uploaded;
        return {
          ...picture,
          ...(newApproval ? { approvalId: newApproval } : {}),
          ...(approved ? { approved: true } : {}),
          model: answer.model,
          baseAssetId: payload.baseAssetId,
          ...(payload.composite ? { composited: true } : {}),
          ...(answer.reused ? { reusedGeneration: true } : {}),
        };
      } catch (error) {
        if (signal.aborted) throw signal.reason ?? error;
        // Kept for the retry: the paid answer, the upload so far and the inputs.
        if (error instanceof RetryableError) throw error;
        if (error instanceof ApiError && (error.status === undefined || error.status >= 500)) {
          throw new RetryableError(error.message);
        }
        if (payload.approvalId) {
          // A corrected picture no request took (its request could not be made): one file per
          // picture, none left over.
          const made = await loadUploaded(dir);
          if (made && !made.approvalId) {
            await deps.api.client.assets.delete(made.assetId).catch(() => undefined);
          }
        }
        await deleteTemporaryInputs(deps, inputs, tag);
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
    },
  });
}
