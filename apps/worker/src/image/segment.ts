/**
 * `image.segment` ("Nesne seçimi", the post editor): the objects of one picture of the brand's
 * media found by Apple's Vision on this Mac (`studio-vision` `instance-masks`,
 * `VNGenerateForegroundInstanceMaskRequest`). Free: no model call, no spend recorded, seconds.
 *
 * - The source asset is read (it must be the job's brand's, not in the trash), turned upright
 *   (EXIF) and made at most `SEGMENT_SOURCE_EDGE` px on its long side in a temporary file for the
 *   helper (the masks are at most 2048 px anyway).
 * - The helper answers with one opaque grey PNG mask per object (255 the object), the long side
 *   brought down to `maxSide`, largest first; the job returns them as they are (nothing stored).
 *   No object is an empty list, not an error.
 * - A source that is a temporary file (the editor's upload) is deleted when the job ends, done or
 *   failed for good. Without the helper (Windows, a missing build) the job fails in Turkish.
 */
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  ApiError,
  type Asset,
  type ImageSegmentObject,
  type ImageSegmentOutput,
  ImageSegmentPayload,
  MAX_IMAGE_SEGMENT_OBJECTS,
} from "@studio/contract";
import sharp, { type Metadata } from "sharp";
import type { AgentDeps } from "../agent.ts";
import { defineHandler, type JobContext, RetryableError } from "../registry.ts";
import { VISION_HELPER_MISSING, type VisionHelper, VisionHelperError } from "../vision/helper.ts";
import { deleteTemporaryInputs } from "./temporary.ts";

export interface ImageSegmentDeps extends AgentDeps {
  vision: VisionHelper;
}

/** The longest side of the copy the helper reads (the masks' `maxSide` is at most 2048). */
export const SEGMENT_SOURCE_EDGE = 2048;

/** What an older helper (before 1.1.0, no `instance-masks`) means for the owner. */
export const VISION_HELPER_OUTDATED =
  "Görsel yardımcı aracı (studio-vision) eski sürüm: nesne seçimini bilmiyor. Geliştirmede `swift build -c release --package-path apps/vision-helper` ile yeniden derleyin; paketli uygulamada Studio'yu güncelleyin.";

const clamp01 = (value: number) => (Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0);

/** The helper's failure as the owner reads it (its own messages are Turkish already). */
function helperFailure(error: VisionHelperError): Error {
  if (error.code === "timeout") return new RetryableError(error.message);
  if (error.code === "missing") return new Error(VISION_HELPER_MISSING);
  if (error.code === "bad_request" && /instance-masks/.test(error.message)) {
    return new Error(VISION_HELPER_OUTDATED);
  }
  return new Error(`Nesneler bulunamadı: ${error.message}`);
}

export function createImageSegmentHandler(deps: ImageSegmentDeps) {
  return defineHandler({
    payload: ImageSegmentPayload,
    run: async (payload, ctx: JobContext): Promise<ImageSegmentOutput> => {
      const brandId = ctx.job.brandId;
      if (!brandId) throw new Error("image.segment işi için brandId gerekli.");
      const { signal } = ctx;
      const tag = `[job ${ctx.jobId}]`;
      const post = payload.contentId ?? ctx.job.contentId;
      deps.logger.info(
        `${tag} finding the objects of ${payload.sourceAssetId} (maxSide ${payload.maxSide}${post ? `, post ${post}` : ""}${payload.temporary ? ", temporary" : ""})`,
      );
      // The source, once read: deleted at the end when it is a temporary file (the editor's).
      const inputs: Asset[] = [];
      let file: string | null = null;
      try {
        let asset: Asset;
        try {
          asset = await deps.api.client.assets.get(payload.sourceAssetId, { signal });
        } catch (error) {
          if (error instanceof ApiError && error.status === 404) {
            throw new Error("Nesneleri seçilecek görsel bulunamadı; silinmiş olabilir.");
          }
          throw error;
        }
        if (asset.brandId !== brandId) throw new Error("Bu görsel bu markanın medyasında değil.");
        inputs.push(asset);
        if (asset.deletedAt) {
          throw new Error("Görsel çöp kutusunda; nesne seçimi için önce geri alın.");
        }
        if (!deps.vision.bin) throw new Error(VISION_HELPER_MISSING);

        ctx.progress(0.1, "Görsel hazırlanıyor");
        const download = await deps.api.downloadAsset(payload.sourceAssetId, {
          maxBytes: deps.settings.imageMaxBytes,
          signal,
        });
        let meta: Metadata;
        try {
          meta = await sharp(download.bytes, { animated: false }).metadata();
        } catch {
          throw new Error("Görsel okunamadı; nesne seçimi yapılamadı.");
        }
        const turned = (meta.orientation ?? 1) >= 5;
        const sourceWidth = (turned ? meta.height : meta.width) ?? 0;
        const sourceHeight = (turned ? meta.width : meta.height) ?? 0;
        if (!(sourceWidth > 0 && sourceHeight > 0)) {
          throw new Error("Görselin boyutu okunamadı; nesne seçimi yapılamadı.");
        }
        const dir = path.join(deps.stateDir, "vision-tmp");
        await mkdir(dir, { recursive: true });
        file = path.join(dir, `segment-${randomUUID()}.png`);
        const copy = await sharp(download.bytes, { animated: false })
          .rotate()
          .resize(SEGMENT_SOURCE_EDGE, SEGMENT_SOURCE_EDGE, {
            fit: "inside",
            withoutEnlargement: true,
          })
          .png({ compressionLevel: 3 })
          .toBuffer();
        await writeFile(file, copy);

        ctx.progress(0.3, "Nesneler bulunuyor");
        let found: Awaited<ReturnType<VisionHelper["instanceMasks"]>>;
        try {
          found = await deps.vision.instanceMasks(file, { signal, maxSide: payload.maxSide });
        } catch (error) {
          if (signal.aborted) throw signal.reason ?? error;
          if (error instanceof VisionHelperError) throw helperFailure(error);
          throw error;
        }
        const objects: ImageSegmentObject[] = [...found.objects]
          .filter((o) => typeof o.png === "string" && o.png.length > 0)
          .sort((a, b) => b.area - a.area)
          .slice(0, MAX_IMAGE_SEGMENT_OBJECTS)
          .map((o) => ({
            mask: o.png,
            box: {
              x: clamp01(o.box.x),
              y: clamp01(o.box.y),
              width: clamp01(o.box.width),
              height: clamp01(o.box.height),
            },
            area: clamp01(o.area),
          }));
        ctx.progress(
          1,
          objects.length > 0 ? `Tamamlandı · ${objects.length} nesne` : "Görselde nesne bulunamadı",
        );
        await deleteTemporaryInputs(deps, inputs, tag);
        return {
          sourceAssetId: payload.sourceAssetId,
          sourceWidth,
          sourceHeight,
          width: found.width,
          height: found.height,
          objects,
        };
      } catch (error) {
        if (signal.aborted) throw signal.reason ?? error;
        if (error instanceof RetryableError) throw error;
        if (error instanceof ApiError && (error.status === undefined || error.status >= 500)) {
          throw new RetryableError(error.message);
        }
        await deleteTemporaryInputs(deps, inputs, tag);
        throw error;
      } finally {
        if (file) await rm(file, { force: true }).catch(() => undefined);
      }
    },
  });
}
