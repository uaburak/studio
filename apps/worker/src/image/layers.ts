/**
 * `image.layers` ("Katmanlara ayır", docs/URETIM-RESIM.md): one picture of the brand's media split
 * by the image model into full-canvas layers, each stored as its own asset of the brand.
 *
 * - The source asset is read (it must be the job's brand's), turned upright (EXIF) and made at
 *   most `MAX_SOURCE_EDGE` px on its long side, then sent once to the model with the layering
 *   prompt (`gemini-image.ts` `layers`, docs/NB3-API-NOTLARI.md §4: 50–70 s, ≈ 0,12–0,13 $ at 1K).
 * - The model answers with the layers bottom first: layer 0 the opaque background (the elements
 *   taken out, the gap filled), the others transparent PNGs of one element each, at the source's
 *   pixel size and place. Fewer than two is an error; more than `MAX_IMAGE_LAYERS` are cut.
 * - Each layer is uploaded as one asset (`source: generated`, "<kaynak> · katman N"): one file per
 *   picture, no thumbnail or copy. The job touches no post; the editor places the layers itself.
 *   With `temporary` the layers are temporary files the post editor deletes once read, and a
 *   source that is a temporary file (the editor's) is deleted when the job ends.
 *
 * A retried job (worker restart, a failed upload) never pays twice and never uploads a layer twice:
 * the paid answer is kept in the job's folder right after the call (`layers.json` + its pictures),
 * and every uploaded layer is written to `uploaded.json` right after its upload. The folder goes
 * when the job ends (done, or failed for good).
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  ApiError,
  type Asset,
  DEFAULT_IMAGE_MODEL,
  IMAGE_ASPECT_RATIOS,
  type ImageLayer,
  type ImageLayersOutput,
  ImageLayersPayload,
  MAX_IMAGE_LAYERS,
  MIN_IMAGE_LAYERS,
  TEMPORARY_ASSET_PREFIX,
  temporaryAssetName,
} from "@studio/contract";
import sharp, { type Metadata } from "sharp";
import type { AgentDeps } from "../agent.ts";
import { geminiUsageSink } from "../ai/usage-recorder.ts";
import { GEMINI_KEY_MISSING, getGeminiApiKey } from "../gemini/json-call.ts";
import { defineHandler, type JobContext, RetryableError } from "../registry.ts";
import { createGeminiImageClient, type GeminiImageInput } from "./gemini-image.ts";
import { deleteTemporaryInputs } from "./temporary.ts";

export interface ImageLayersDeps extends AgentDeps {
  /** Test seam: Gemini's HTTP calls. */
  imageFetch?: typeof globalThis.fetch;
  /** Test seam: the waits between 429 retries. */
  imageSleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/**
 * The layering prompt: the wording of the verified tries (docs/NB3-API-NOTLARI.md §4, "Decompose
 * this image into N separate full-canvas registered layers"), with the model choosing the layers.
 */
export const IMAGE_LAYERS_PROMPT = [
  "Decompose this image into 3 to 6 separate full-canvas registered layers, ordered from back to front, and return each layer as its own image.",
  "Every layer has exactly the same pixel size and framing as this image, and every element stays at exactly the same position, size and angle as in this image, so that stacking the layers in order reproduces it.",
  "Layer 1 is the background: fully opaque, with every element that goes to a later layer removed and the area behind it filled in naturally (no holes, no blurred patches).",
  "Each later layer holds one distinct foreground element (for example a product, a person, an object or a group of small objects that belong together) on a fully transparent background, with clean edges and its own shadow; nothing else.",
  "Do not add, remove, restyle, recolour or retouch anything, and keep any text, logo and label exactly as it is in this image.",
  "Output only the layer images, back to front.",
].join(" ");

/** The longest side of the picture sent to the model (the layers come at `imageSize` anyway). */
export const MAX_SOURCE_EDGE = 2048;

const SUPPORTED_INLINE_MIMES = new Set(["image/jpeg", "image/png", "image/webp"]);

/** The job's folder of kept work (the same root as `image.generate`'s). */
export function resultDir(stateDir: string, jobId: string): string {
  return path.join(stateDir, "image-results", jobId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 128));
}

/** The layers uploaded by an earlier attempt of this job (none: empty). */
async function loadUploaded(dir: string): Promise<ImageLayer[]> {
  try {
    const kept = JSON.parse(await readFile(path.join(dir, "uploaded.json"), "utf8")) as {
      layers?: ImageLayer[];
    };
    return Array.isArray(kept.layers) ? kept.layers : [];
  } catch {
    return [];
  }
}

async function saveUploaded(dir: string, layers: readonly ImageLayer[]): Promise<void> {
  await mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `uploaded.json.${randomUUID()}.tmp`);
  await writeFile(tmp, JSON.stringify({ layers }), "utf8");
  await rename(tmp, path.join(dir, "uploaded.json"));
}

/**
 * The image model's aspect ratio that is the source's own (within 1 %), else none: a ratio that
 * is not the source's would give layers of another shape than the picture they lie on.
 */
export function sourceAspectRatio(width: number, height: number): string | undefined {
  if (!(width > 0 && height > 0)) return undefined;
  let best: { ratio: string; off: number } | undefined;
  for (const ratio of IMAGE_ASPECT_RATIOS) {
    const [w = 1, h = 1] = ratio.split(":").map(Number);
    const off = Math.abs(Math.log(width / height / (w / h)));
    if (!best || off < best.off) best = { ratio, off };
  }
  return best && best.off <= Math.log(1.01) ? best.ratio : undefined;
}

/** The source as the model gets it (upright, at most `MAX_SOURCE_EDGE`) and its upright size. */
export async function prepareSource(
  bytes: Uint8Array,
  contentType: string,
): Promise<{ image: GeminiImageInput; width: number; height: number }> {
  let meta: Metadata;
  try {
    meta = await sharp(bytes, { animated: false }).metadata();
  } catch {
    throw new Error("Kaynak görsel okunamadı; katmanlara ayrılamadı.");
  }
  const turned = (meta.orientation ?? 1) >= 5;
  const width = (turned ? meta.height : meta.width) ?? 0;
  const height = (turned ? meta.width : meta.height) ?? 0;
  if (!(width > 0 && height > 0)) throw new Error("Kaynak görselin boyutu okunamadı.");
  const mime = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  const upright = (meta.orientation ?? 1) <= 1;
  if (upright && Math.max(width, height) <= MAX_SOURCE_EDGE && SUPPORTED_INLINE_MIMES.has(mime)) {
    return { image: { bytes, mimeType: mime }, width, height };
  }
  const png = await sharp(bytes, { animated: false })
    .rotate()
    .resize({
      width: MAX_SOURCE_EDGE,
      height: MAX_SOURCE_EDGE,
      fit: "inside",
      withoutEnlargement: true,
    })
    .png()
    .toBuffer();
  return {
    image: {
      bytes: new Uint8Array(png.buffer, png.byteOffset, png.byteLength),
      mimeType: "image/png",
    },
    width,
    height,
  };
}

/**
 * "<kaynak adı> · katman N" without the source's extension (nor its temporary-file prefix: a
 * layer is temporary only when the job says so).
 */
export function layerFileName(original: string | null | undefined, index: number, ext: string) {
  const base =
    (original ?? "")
      .replace(TEMPORARY_PREFIX, "")
      .replace(/\.[A-Za-z0-9]{1,5}$/, "")
      .trim()
      .slice(0, 120) || "Görsel";
  return `${base} · katman ${index + 1}.${ext}`;
}

/** A temporary file's name prefix (`gecici-`), at the start of a name. */
export const TEMPORARY_PREFIX = new RegExp(`^${TEMPORARY_ASSET_PREFIX}`);

const EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
};

export function createImageLayersHandler(deps: ImageLayersDeps) {
  return defineHandler({
    payload: ImageLayersPayload,
    run: async (payload, ctx: JobContext): Promise<ImageLayersOutput> => {
      const brandId = ctx.job.brandId;
      if (!brandId) throw new Error("image.layers işi için brandId gerekli.");
      const apiKey = getGeminiApiKey(deps.settings);
      if (!apiKey) {
        throw new Error(
          `Katmanlara ayırmak için Gemini API anahtarı gerekli. ${GEMINI_KEY_MISSING}`,
        );
      }
      // Layering is verified on NB3 only: STUDIO_GEMINI_IMAGE_MODEL (generation) does not apply.
      const model = payload.model?.trim() || DEFAULT_IMAGE_MODEL;
      const { signal } = ctx;
      const dir = resultDir(deps.stateDir, ctx.jobId);
      const tag = `[job ${ctx.jobId}]`;
      const post = payload.contentId ?? ctx.job.contentId;
      deps.logger.info(
        `${tag} splitting ${payload.sourceAssetId} into layers (${model}, ${payload.imageSize}${post ? `, post ${post}` : ""}${payload.temporary ? ", temporary" : ""})`,
      );
      // The source, once read: deleted at the end when it is a temporary file (the editor's).
      const inputs: Asset[] = [];
      try {
        let asset: Asset;
        try {
          asset = await deps.api.client.assets.get(payload.sourceAssetId, { signal });
        } catch (error) {
          if (error instanceof ApiError && error.status === 404) {
            throw new Error("Katmanlara ayrılacak görsel bulunamadı; silinmiş olabilir.");
          }
          throw error;
        }
        if (asset.brandId !== brandId) throw new Error("Bu görsel bu markanın medyasında değil.");
        inputs.push(asset);
        if (asset.deletedAt) {
          throw new Error("Görsel çöp kutusunda; katmanlara ayırmak için önce geri alın.");
        }

        ctx.progress(0.05, "Görsel hazırlanıyor");
        const download = await deps.api.downloadAsset(payload.sourceAssetId, {
          maxBytes: deps.settings.imageMaxBytes,
          signal,
        });
        const source = await prepareSource(download.bytes, download.contentType);

        ctx.progress(0.1, "Görsel yapay zekâ ile katmanlara ayrılıyor (yaklaşık 1 dakika)");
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
        const aspectRatio = sourceAspectRatio(source.width, source.height);
        const split = await client.layers({
          image: source.image,
          prompt: IMAGE_LAYERS_PROMPT,
          imageSize: payload.imageSize,
          ...(aspectRatio ? { aspectRatio } : {}),
          cache: { dir, name: "layers" },
        });
        if (split.reused) {
          deps.logger.info(`${tag} reusing the layers an earlier attempt paid for`);
          ctx.progress(0.6, "Daha önce ayrılan katmanlar kullanılıyor (yeniden ücret yok)");
        }
        if (split.images.length < MIN_IMAGE_LAYERS) {
          throw new Error(
            `Gemini görseli katmanlara ayıramadı: yalnızca ${split.images.length} katman döndü. Nesneleri daha belirgin bir görselle yeniden deneyin.`,
          );
        }
        if (split.images.length > MAX_IMAGE_LAYERS) {
          deps.logger.warn(
            `${tag} the model returned ${split.images.length} layers; keeping the first ${MAX_IMAGE_LAYERS}`,
          );
        }
        const images = split.images.slice(0, MAX_IMAGE_LAYERS);

        const uploaded = await loadUploaded(dir);
        const layers: ImageLayer[] = [];
        for (const [index, image] of images.entries()) {
          signal.throwIfAborted();
          const kept = uploaded.find((l) => l.index === index);
          if (kept) {
            layers.push(kept);
            continue;
          }
          let size: Metadata;
          try {
            size = await sharp(image.bytes).metadata();
          } catch {
            throw new Error(`Gemini'nin döndürdüğü ${index + 1}. katman okunamadı.`);
          }
          const width = size.width ?? 0;
          const height = size.height ?? 0;
          if (!(width > 0 && height > 0)) {
            throw new Error(`Gemini'nin döndürdüğü ${index + 1}. katmanın boyutu okunamadı.`);
          }
          ctx.progress(
            0.7 + (0.25 * index) / images.length,
            `Katman ${index + 1}/${images.length} medyaya ekleniyor`,
          );
          const name = layerFileName(
            asset.originalFilename,
            index,
            EXTENSIONS[image.mimeType] ?? "png",
          );
          const created = await deps.api.client.assets.upload(
            {
              brandId,
              kind: "image",
              source: "generated",
              width,
              height,
              file: new Blob([image.bytes.slice()], { type: image.mimeType }),
              filename: payload.temporary ? temporaryAssetName(name) : name,
            },
            { signal },
          );
          const layer: ImageLayer = {
            assetId: created.id,
            index,
            width,
            height,
            mimeType: image.mimeType,
          };
          layers.push(layer);
          uploaded.push(layer);
          // Kept before the next upload: a retry never uploads this layer again.
          await saveUploaded(dir, uploaded).catch((error: unknown) =>
            deps.logger.warn(
              `${tag} could not keep the uploaded layer: ${(error as Error).message}`,
            ),
          );
        }

        const sourceRatio = source.width / source.height;
        const offShape = layers.filter(
          (l) => Math.abs(Math.log(l.width / l.height / sourceRatio)) > Math.log(1.01),
        );
        const notes =
          offShape.length > 0
            ? [
                `${offShape.map((l) => `${l.index + 1}.`).join(", ")} ${offShape.length > 1 ? "katmanların" : "katmanın"} oranı kaynak görselden farklı (${offShape[0]?.width}×${offShape[0]?.height}, kaynak ${source.width}×${source.height}); üst üste konunca hizası kayabilir.`,
              ]
            : [];
        ctx.progress(1, `Tamamlandı · ${layers.length} katman`);
        await deleteTemporaryInputs(deps, inputs, tag);
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
        return {
          layers,
          model: split.model,
          sourceAssetId: payload.sourceAssetId,
          sourceWidth: source.width,
          sourceHeight: source.height,
          ...(split.reused ? { reusedGeneration: true } : {}),
          ...(notes.length > 0 ? { notes } : {}),
        };
      } catch (error) {
        if (signal.aborted) throw signal.reason ?? error;
        // Kept for the retry: the paid layers and the uploads so far.
        if (error instanceof RetryableError) throw error;
        if (error instanceof ApiError && (error.status === undefined || error.status >= 500)) {
          throw new RetryableError(error.message);
        }
        await deleteTemporaryInputs(deps, inputs, tag);
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
    },
  });
}
