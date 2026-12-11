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
 * `mode` (`ImageEditMode`) runs the post editor's other AI image tools the same way, one paid call
 * each, the result stored once as above:
 * - `erase`: the masked edit with a fixed "remove and fill" prompt, always composited (outside the
 *   mask the picture's own pixels).
 * - `expand`: the larger canvas (its new area filled with the picture's own edge colours smeared
 *   outward, `smearEdges` — not grey, which NB3 continued as a grey studio backdrop) + its mask
 *   (the new area); the answer comes back as it is: the editor puts the original back itself, the
 *   answer's tone matched to it where they meet (a paste here left a rectangle, 2026-12-11).
 * - `remove-background`: the picture as a plain part with `background: TRANSPARENT` (an RGBA PNG,
 *   docs/NB3-API-NOTLARI.md §5), brought to the picture's size.
 * - `edit`: the picture as a plain part + references + the owner's words, at the picture's size.
 * - `upscale`: `client.upscale` (`task: UPSCALE`, no text, ×2), stored at the answer's own size.
 * - `generate`: references + the owner's words at `aspectRatio`, the answer's own size; no
 *   product check (an editor tool).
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
  IMAGE_EDIT_MODE_NEEDS,
  type ImageEditMaskMode,
  type ImageEditMode,
  type ImageEditOutput,
  ImageEditPayload,
  imageEditMode,
  temporaryAssetName,
} from "@studio/contract";
import sharp, { type Metadata, type OutputInfo } from "sharp";
import type { AgentDeps } from "../agent.ts";
import { geminiUsageSink } from "../ai/usage-recorder.ts";
import { GEMINI_KEY_MISSING, getGeminiApiKey } from "../gemini/json-call.ts";
import { defineHandler, type JobContext, RetryableError } from "../registry.ts";
import { buildEditApprovalCreate } from "./approval.ts";
import {
  createGeminiImageClient,
  type GeminiImageInput,
  type GeminiImageResult,
  type GeminiImageSize,
  geminiInlinePart,
} from "./gemini-image.ts";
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

/** Below this long side (px) an upscale asks 2K (×2 of a 1K picture), else 4K. */
export const UPSCALE_4K_FROM_EDGE = EDIT_2K_FROM_EDGE;

/** The upscale's size by the picture's long side. */
export function upscaleImageSize(width: number, height: number): "2K" | "4K" {
  return Math.max(width, height) < UPSCALE_4K_FROM_EDGE ? "2K" : "4K";
}

/** Per mode: the key error's verb, the progress line while the model works, the file's suffix. */
export const IMAGE_EDIT_MODE_TEXT: Record<
  ImageEditMode,
  { need: string; working: string; suffix: string }
> = {
  area: {
    need: "Alanı düzeltmek",
    working: "Alan yapay zekâ ile düzeltiliyor (yaklaşık 15 saniye)",
    suffix: "düzeltme",
  },
  erase: {
    need: "Seçilen alanı silmek",
    working: "Seçilen alan yapay zekâ ile siliniyor (yaklaşık 15 saniye)",
    suffix: "silme",
  },
  "remove-background": {
    need: "Arka planı kaldırmak",
    working: "Arka plan yapay zekâ ile kaldırılıyor (yaklaşık 15 saniye)",
    suffix: "arka plansız",
  },
  upscale: {
    need: "Görseli büyütmek",
    working: "Görsel yapay zekâ ile büyütülüyor (yaklaşık 15 saniye)",
    suffix: "büyütülmüş",
  },
  expand: {
    need: "Görseli genişletmek",
    working: "Görsel yapay zekâ ile genişletiliyor (yaklaşık 15 saniye)",
    suffix: "genişletilmiş",
  },
  edit: {
    need: "Görseli düzenlemek",
    working: "Görsel yapay zekâ ile düzenleniyor (yaklaşık 15 saniye)",
    suffix: "düzenleme",
  },
  generate: {
    need: "Görsel üretmek",
    working: "Görsel yapay zekâ ile üretiliyor (yaklaşık 15 saniye)",
    suffix: "AI görsel",
  },
};

/** `erase`: the white area removed and filled from its surroundings (`hint`: the owner's words). */
export function imageErasePrompt(hint?: string): string {
  return [
    "Remove everything inside the area that the mask image marks in white and fill it in naturally from its surroundings (background, texture, lighting, perspective), as if nothing had ever been there. The area marked in black must stay exactly as it is.",
    ...(hint?.trim() ? [`Note: ${hint.trim()}`] : []),
    "Do not add any new object, text or logo. Output only the edited image.",
  ].join("\n");
}

/** `expand`: the white area is new canvas around the original, to be continued seamlessly. */
export function imageExpandPrompt(hint?: string): string {
  return [
    "Extend this picture outward. The area that the mask image marks in white is new, empty canvas around the original picture: fill it so the scene continues seamlessly beyond the original's edges, with the same style, lighting, colours and perspective. The area marked in black is the original picture and must stay exactly as it is.",
    "In the base image the new area only holds a blurred smear of the original's edge colours as a placeholder: replace it with the natural continuation of the surrounding scene itself — the same ground, sky, landscape, surfaces and background objects, carried on in the same perspective. Do not turn it into a plain studio backdrop, a flat colour or a gradient unless the original's own background is one.",
    ...(hint?.trim() ? [`In the new area: ${hint.trim()}`] : []),
    "Do not add frames, borders, text or logos. Output only the image.",
  ].join("\n");
}

/** `remove-background`: the subject kept exactly, everything else transparent. */
export const REMOVE_BACKGROUND_PROMPT = [
  "Remove the background of this image completely. Keep only the main subject (or subjects) exactly as it is: its shape, colours, details, text and labels unchanged, at the same size and position in the frame.",
  "Everything else must be fully transparent. Output only the image.",
].join("\n");

/** `edit`: the whole picture changed from the owner's words. */
export function imageWholeEditPrompt(prompt: string): string {
  return [
    `Edit this image: ${prompt.trim()}`,
    "Keep its framing, aspect ratio and everything the instruction does not mention; keep every text, logo and label unchanged unless the instruction asks otherwise. Output only the edited image.",
  ].join("\n");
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

/** "<görsel adı> · düzeltme.<ext>" (or the mode's `suffix`) without the picture's extension. */
export function editFileName(
  original: string | null | undefined,
  ext: string,
  suffix = "düzeltme",
): string {
  const base =
    (original ?? "")
      .replace(TEMPORARY_PREFIX, "")
      .replace(/\.[A-Za-z0-9]{1,5}$/, "")
      .trim()
      .slice(0, 120) || "Görsel";
  return `${base} · ${suffix}.${ext}`;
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

/** The edit's picture (every mode but `generate` has one; the payload's check makes sure). */
function needPicture(base: EditPicture | null): EditPicture {
  if (!base) throw new Error("Düzenlenecek görsel verilmedi.");
  return base;
}

/**
 * Expand's canvas for the model: its transparent (new) pixels filled with the picture's own colours
 * smeared outward from its edges (`smearFill`), opaque PNG. Until 2026-12-11 they were flat mid
 * grey; NB3 read the grey as a studio backdrop and carried it on (the owner's field photo came back
 * as a grey studio, job 01a26322). The smear is neutral: it only says "more of what is at the edge".
 */
async function smearEdges(image: GeminiImageInput): Promise<GeminiImageInput> {
  const { data, info } = await sharp(image.bytes, { animated: false })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const filled = smearFill(new Uint8Array(data), info.width, info.height);
  const png = await sharp(Buffer.from(filled), {
    raw: { width: info.width, height: info.height, channels: 4 },
  })
    .png()
    .toBuffer();
  return { bytes: toBytes(png), mimeType: "image/png" };
}

/**
 * Pull-push fill (RGBA, straight alpha): the clear pixels get the opaque ones' colours spread
 * outward — a pyramid of alpha-weighted averages, each coarser level filling the finer one's gaps —
 * and the soft ones are blended onto it; opaque pixels stay byte for byte, the result is opaque.
 * A picture with no opaque pixel at all comes back mid grey.
 */
export function smearFill(rgba: Uint8Array, width: number, height: number): Uint8Array {
  interface Level {
    w: number;
    h: number;
    /** Colour × weight (premultiplied), 3 per pixel */
    c: Float32Array;
    /** Weight (coverage), at most 1 */
    a: Float32Array;
  }
  const level = (w: number, h: number): Level => ({
    w,
    h,
    c: new Float32Array(w * h * 3),
    a: new Float32Array(w * h),
  });
  const first = level(width, height);
  for (let i = 0; i < width * height; i++) {
    const a = (rgba[i * 4 + 3] ?? 0) / 255;
    first.a[i] = a;
    for (let k = 0; k < 3; k++) first.c[i * 3 + k] = (rgba[i * 4 + k] ?? 0) * a;
  }
  const levels: Level[] = [first];
  // Down: 2×2 sums (premultiplied), the weight capped at 1
  let f = first;
  while (f.w > 1 || f.h > 1) {
    const n = level(Math.max(1, Math.ceil(f.w / 2)), Math.max(1, Math.ceil(f.h / 2)));
    for (let y = 0; y < f.h; y++)
      for (let x = 0; x < f.w; x++) {
        const i = y * f.w + x;
        const j = (y >> 1) * n.w + (x >> 1);
        n.a[j] = (n.a[j] ?? 0) + (f.a[i] ?? 0);
        for (let k = 0; k < 3; k++) n.c[j * 3 + k] = (n.c[j * 3 + k] ?? 0) + (f.c[i * 3 + k] ?? 0);
      }
    for (let j = 0; j < n.w * n.h; j++) {
      const a = n.a[j] ?? 0;
      if (a <= 1) continue;
      for (let k = 0; k < 3; k++) n.c[j * 3 + k] = (n.c[j * 3 + k] ?? 0) / a;
      n.a[j] = 1;
    }
    levels.push(n);
    f = n;
  }
  if ((f.a[0] ?? 0) <= 0) {
    f.a[0] = 1;
    f.c.set([128, 128, 128]);
  }
  // Up: what a level lacks comes from the coarser one, bilinear (no blocks)
  for (let l = levels.length - 2; l >= 0; l--) {
    const fine = levels[l];
    const g = levels[l + 1];
    if (!fine || !g) continue;
    const at = (xx: number, yy: number, k: number) => g.c[(yy * g.w + xx) * 3 + k] ?? 0;
    for (let y = 0; y < fine.h; y++)
      for (let x = 0; x < fine.w; x++) {
        const i = y * fine.w + x;
        const lack = 1 - (fine.a[i] ?? 0);
        if (lack <= 0) continue;
        const gx = Math.min(g.w - 1, Math.max(0, (x + 0.5) / 2 - 0.5));
        const gy = Math.min(g.h - 1, Math.max(0, (y + 0.5) / 2 - 0.5));
        const x0 = Math.floor(gx);
        const y0 = Math.floor(gy);
        const x1 = Math.min(g.w - 1, x0 + 1);
        const y1 = Math.min(g.h - 1, y0 + 1);
        const tx = gx - x0;
        const ty = gy - y0;
        for (let k = 0; k < 3; k++) {
          const v =
            (at(x0, y0, k) * (1 - tx) + at(x1, y0, k) * tx) * (1 - ty) +
            (at(x0, y1, k) * (1 - tx) + at(x1, y1, k) * tx) * ty;
          fine.c[i * 3 + k] = (fine.c[i * 3 + k] ?? 0) + lack * v;
        }
        fine.a[i] = 1;
      }
  }
  const out = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    if (rgba[i * 4 + 3] === 255) {
      out.set(rgba.subarray(i * 4, i * 4 + 4), i * 4);
      continue;
    }
    for (let k = 0; k < 3; k++)
      out[i * 4 + k] = Math.max(0, Math.min(255, Math.round(first.c[i * 3 + k] ?? 0)));
    out[i * 4 + 3] = 255;
  }
  return out;
}

export function createImageEditHandler(deps: ImageEditDeps) {
  return defineHandler({
    payload: ImageEditPayload,
    run: async (payload, ctx: JobContext): Promise<ImageEditOutput> => {
      const brandId = ctx.job.brandId;
      if (!brandId) throw new Error("image.edit işi için brandId gerekli.");
      const mode = imageEditMode(payload);
      const needs = IMAGE_EDIT_MODE_NEEDS[mode];
      const words = IMAGE_EDIT_MODE_TEXT[mode];
      const apiKey = getGeminiApiKey(deps.settings);
      if (!apiKey) {
        throw new Error(`${words.need} için Gemini API anahtarı gerekli. ${GEMINI_KEY_MISSING}`);
      }
      // Masked edits are verified on NB3 only: STUDIO_GEMINI_IMAGE_MODEL (generation) does not apply.
      const model = payload.model?.trim() || DEFAULT_IMAGE_MODEL;
      const { signal } = ctx;
      const dir = resultDir(deps.stateDir, ctx.jobId);
      const tag = `[job ${ctx.jobId}]`;
      const post = payload.contentId ?? ctx.job.contentId;
      const references = payload.referenceAssetIds ?? [];
      deps.logger.info(
        `${tag} image edit (${mode}) of ${payload.baseAssetId ?? "nothing"} (${model}, mask ${payload.maskMode}${references.length ? `, ${references.length} reference(s)` : ""}${payload.composite ? ", composite" : ""}${post ? `, post ${post}` : ""})`,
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
        const baseAsset = payload.baseAssetId
          ? await input(payload.baseAssetId, "Düzeltilecek görsel bulunamadı; silinmiş olabilir.")
          : null;
        if (needs.base && !baseAsset) throw new Error("Düzenlenecek görsel verilmedi.");
        if (payload.maskAssetId) {
          await input(payload.maskAssetId, "Düzeltme maskesi bulunamadı; silinmiş olabilir.");
        }
        for (const id of references) {
          await input(id, "Referans görsel bulunamadı; silinmiş olabilir.");
        }
        const edited =
          payload.approvalId && payload.baseAssetId
            ? await editedApproval(deps, payload.approvalId, brandId, payload.baseAssetId, signal)
            : null;

        ctx.progress(0.05, "Görsel hazırlanıyor");
        const download = (id: string) =>
          deps.api.downloadAsset(id, { maxBytes: deps.settings.imageMaxBytes, signal });
        let base: EditPicture | null = null;
        if (payload.baseAssetId) {
          const baseFile = await download(payload.baseAssetId);
          base = await readEditPicture(
            baseFile.bytes,
            baseFile.contentType,
            "Düzeltilecek görsel okunamadı.",
          );
        }
        let maskFile: { bytes: Uint8Array } | null = null;
        let sentMask: Uint8Array | null = null;
        if (payload.maskAssetId && base) {
          maskFile = await download(payload.maskAssetId);
          sentMask = await readEditMask(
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
        const imageSize: GeminiImageSize =
          payload.imageSize ??
          (!base
            ? "1K"
            : mode === "upscale"
              ? upscaleImageSize(base.width, base.height)
              : editImageSize(base.width, base.height));

        ctx.progress(0.15, words.working);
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
        const cache = { dir, name: "edit" };
        const prompt = payload.prompt ?? "";
        let answer: GeminiImageResult;
        if (mode === "generate") {
          answer = await client.generate({
            parts: [...referenceImages.map((ref) => geminiInlinePart(ref)), { text: prompt }],
            aspectRatio: payload.aspectRatio ?? "1:1",
            imageSize,
            outputMimeType: "image/png",
            cache,
          });
        } else if (mode === "upscale") {
          answer = await client.upscale({
            image: needPicture(base).sent,
            imageSize,
            outputMimeType: "image/png",
            cache,
          });
        } else if (sentMask) {
          const pic = needPicture(base);
          answer = await client.edit({
            // Expand's new area is transparent: the model gets the picture's edges smeared into it.
            base: mode === "expand" ? await smearEdges(pic.sent) : pic.sent,
            mask: await geminiMaskPng(sentMask, pic.sentWidth, pic.sentHeight),
            ...(referenceImages.length ? { references: referenceImages } : {}),
            prompt:
              mode === "erase"
                ? imageErasePrompt(prompt)
                : mode === "expand"
                  ? imageExpandPrompt(prompt)
                  : imageEditPrompt(prompt),
            imageSize,
            outputMimeType: "image/png",
            cache,
          });
        } else {
          // Unmasked: remove-background (transparent PNG by itself, as verified) or edit.
          const background = mode === "remove-background";
          answer = await client.edit({
            base: needPicture(base).sent,
            ...(referenceImages.length ? { references: referenceImages } : {}),
            prompt: background ? REMOVE_BACKGROUND_PROMPT : imageWholeEditPrompt(prompt),
            imageSize,
            ...(background
              ? { background: "TRANSPARENT" as const }
              : { outputMimeType: "image/png" as const }),
            cache,
          });
        }
        if (answer.reused) {
          deps.logger.info(`${tag} reusing the edit an earlier attempt paid for`);
          ctx.progress(0.7, "Daha önce düzeltilen görsel kullanılıyor (yeniden ücret yok)");
        }

        // Erase keeps the picture outside the mask always; area when asked. Expand never: the model
        // redraws the original part in a slightly different light, and pasted back here it left a
        // rectangle (owner, 2026-12-11). The editor puts the original back itself, the answer's tone
        // matched to it where they meet (Wecra `recomposite`), which needs the answer as it came.
        const composite = payload.composite === true || mode === "erase";
        let uploaded = await loadUploaded(dir);
        if (!uploaded) {
          ctx.progress(0.8, "Sonuç hazırlanıyor");
          let width = base?.width ?? 0;
          let height = base?.height ?? 0;
          let result: GeminiImageInput;
          try {
            if (!base || mode === "upscale") {
              // The answer's own size (a new picture, a larger one).
              const meta = await sharp(answer.bytes, { animated: false }).metadata();
              if (!(meta.width && meta.height)) throw new Error("no size");
              width = meta.width;
              height = meta.height;
              result =
                meta.format === "png"
                  ? { bytes: answer.bytes, mimeType: "image/png" }
                  : {
                      bytes: toBytes(
                        await sharp(answer.bytes, { animated: false }).png().toBuffer(),
                      ),
                      mimeType: "image/png",
                    };
            } else if (composite && sentMask && maskFile) {
              const mask =
                width === base.sentWidth && height === base.sentHeight
                  ? sentMask
                  : await readEditMask(maskFile.bytes, payload.maskMode, width, height);
              result = await blendRepair({
                base: base.upright.bytes,
                baseMimeType: base.upright.mimeType,
                edited: answer.bytes,
                // Expand: the hard mask (the new area is empty in the base: nothing to blend).
                alpha:
                  mode === "expand"
                    ? mask
                    : featherInside(mask, width, height, compositeFeather(width, height)),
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
            baseAsset ? baseAsset.originalFilename : prompt.slice(0, 60),
            EXTENSIONS[result.mimeType] ?? "png",
            words.suffix,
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
          ...(payload.baseAssetId ? { baseAssetId: payload.baseAssetId } : {}),
          ...(composite && sentMask ? { composited: true } : {}),
          ...(mode !== "area" ? { mode } : {}),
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
