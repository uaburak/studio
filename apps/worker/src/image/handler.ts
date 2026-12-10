/**
 * `image.generate` handler (Faz 2 & T5, U9):
 * - Calls Gemini image generation (`generateContent` with `responseModalities: ["IMAGE"]`),
 * - Supports up to 10 `referenceAssetIds` passed as `inlineData`,
 * - `preserveProductLabel: true` (U9): the label is read first, the model draws only the scene,
 *   the real product is cut out (Apple Vision on this Mac), placed and composited pixel for pixel,
 *   then the label is read again on the final picture and compared (`label-pipeline.ts`). A label
 *   that reads differently or not at all is reported and the picture is not put into a post,
 * - Fills and renders `targetContentId` + `targetSlotId` when specified,
 * - Tags the new picture for the library (N12) right away.
 *
 * Product pictures (`productIds`, docs/URETIM-RESIM.md Faz 1): every reference photo of the
 * products is read first ("birebir tarif": label text verbatim, colours, shape…, cached per
 * photo) and written word for word into the prompt — the model changes only framing, setting,
 * ambience, light and quality, plus the optional style (the request's, else the brand's preset).
 * The result is checked against the product by the AI (`checkReport`). A try whose only fault is
 * its label is first repaired in place (label-repair.ts: a masked edit of the product's region,
 * laid back onto the try outside the mask) before a whole new try. The label composite above
 * runs only when the request sets `preserveProductLabel` ("Etiketi birebir koruyarak yerleştir").
 * With `approval`, the picture becomes an approval request (with its card in the chat it came
 * from) instead of filling the slot; nothing is ever generated again without the owner.
 *
 * With `zone` (the post's layout, zone.ts) the picture is generated to fit it: a composition
 * paragraph and a layout guide (last reference) go to the model, and every product try is
 * measured against the layout (product box, blank overlay bands) and retried with a concrete
 * note. Never scaled, shifted or cropped afterwards.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  ApiError,
  type ApprovalAttempt,
  type ApprovalCheckReport,
  type BrandProduct,
  DEFAULT_IMAGE_ATTEMPTS,
  DEFAULT_IMAGE_MODEL,
  ImageGeneratePayload,
  MAX_IMAGE_ATTEMPTS,
  type ProductImageStrategy,
  productPhotoAngle,
} from "@studio/contract";
import sharp from "sharp";
import { isBudgetExceeded } from "../ai/policy.ts";
import { geminiUsageSink } from "../ai/usage-recorder.ts";
import { GEMINI_KEY_MISSING, getGeminiApiKey } from "../gemini/json-call.ts";
import { defineHandler, type JobContext, RetryableError } from "../registry.ts";
import { type ContentRenderDeps, executeContentRender } from "../render/handler.ts";
import { analyzePicture } from "../vision/analyze.ts";
import { missingVisionHelper } from "../vision/helper.ts";
import { buildApprovalCreate, placesWithoutAsking } from "./approval.ts";
import {
  type AttemptEvaluation,
  type AttemptRecord,
  attemptEntries,
  correctiveInstructions,
  evaluateAttempt,
  finalReport,
  keepsAttempts,
  nextStep,
  pickBest,
  problemsTr,
  withZoneNote,
  type ZoneMeasuredBy,
} from "./attempts.ts";
import { adoptBatchPicture } from "./batch-store.ts";
import { cutoutProduct, removeDir, visionWorkDir, writeUpright } from "./compose.ts";
import { createGeminiImageClient } from "./gemini-image.ts";
import {
  colorFindings,
  compareGeometry,
  type GeometryFinding,
  measureCutout,
  measureCutoutRegion,
  type ProductMeasure,
  regionWithin,
} from "./geometry.ts";
import {
  expectedFromOwner,
  type LabelCheck,
  looksGarbled,
  mainLabelLines,
  normalizeLabelText,
} from "./label-check.ts";
import { labelBlocksDelivery } from "./label-pipeline.ts";
import {
  blendRepair,
  buildLabelRepairPrompt,
  buildRepairMask,
  labelRepairEnabled,
  MAX_REPAIR_REFERENCES,
  wantsLabelRepair,
} from "./label-repair.ts";
import {
  describeReference,
  expectedLabelLines,
  mainLabelLinesOf,
  type ReferenceDescription,
} from "./product-description.ts";
import { productLabelUpdate } from "./product-label.ts";
import {
  buildProductImagePrompt,
  type ReferenceKind,
  resolveStyle,
  withStyle,
} from "./product-prompt.ts";
import { labelCloseUp, seatOnWhite } from "./reference-prep.ts";
import { type ProductPhotoRef, selectProductReferences } from "./references.ts";
import { buildSpecialDayImagePrompt, occasionRequest } from "./special-day-prompt.ts";
import {
  chooseProductStrategy,
  classifyProductPhoto,
  type PhotoKindReading,
  type StrategyChoice,
} from "./strategy.ts";
import { verifyProductImage } from "./verify.ts";
import { productVisionCaller, type VisionModelCaller } from "./vision-model.ts";
import {
  bandFindings,
  frameAspectFindings,
  locateProductWithModel,
  type NormBox,
  renderZoneGuide,
  type ZoneFinding,
  type ZoneSubject,
  zoneCompositionRule,
  zoneFitFindings,
  zoneFitWarnings,
  zoneGuideEnabled,
  zoneTopFindings,
} from "./zone.ts";

/** The most pictures one image call gets (the request's own limit, `referenceAssetIds`). */
const MAX_MODEL_REFERENCES = 10;

export { buildLabelPreservingScenePrompt, extractProductCutout } from "./compose.ts";

export interface ImageGenerateDeps extends ContentRenderDeps {
  imageFetch?: typeof globalThis.fetch;
  /** Test seam: the waits between 429 retries. */
  imageSleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /**
   * Test seam: the vision model that describes product photos and checks the result (default:
   * Gemini Pro, else Claude; null when neither can run).
   */
  productVision?: (kind: "describe" | "verify", jobId: string) => VisionModelCaller | null;
  /**
   * `image.batch_submit` (Faz 5): stop right before the first paid call and hand back its request
   * (`CapturedImageRequest`) instead of paying; everything before it (product photos read,
   * references, layout guide) runs exactly as in a real job.
   */
  captureFirstRequest?: boolean;
}

/** The first try's request, captured for the Batch API (`captureFirstRequest`). */
export class CapturedImageRequest extends Error {
  override name = "CapturedImageRequest";
  constructor(
    readonly request: {
      model: string;
      parts: Record<string, unknown>[];
      aspectRatio: string;
      imageSize: string;
    },
  ) {
    super("image request captured for the Batch API");
  }
}

/** A reference photo as downloaded (its asset id kept for the description cache). */
interface Reference {
  assetId: string;
  bytes: Uint8Array;
  mimeType: string;
}

/** What the label-preserving steps reported (kept with the stored picture, U7). */
interface LabelReport {
  labelCheck: {
    status: string;
    message: string;
    source: string;
    expected: string[];
    missing: string[];
    found: string[];
    score: number;
  };
  placement: Record<string, unknown>;
  cutout: string;
  notes: string[];
}

/**
 * A generated picture kept on disk until its job succeeds (U7): a retried `image.generate` (the
 * upload or the slot fill failed, the worker restarted) reuses it instead of paying Gemini again,
 * and does not upload it twice.
 */
interface StoredImage {
  mimeType: string;
  width: number;
  height: number;
  model: string;
  preserveProductLabel: boolean;
  file: string;
  /** Set once the upload went through. */
  assetId?: string;
  label?: LabelReport;
  /** The AI check of a product picture (null: none ran). */
  checkReport?: ApprovalCheckReport | null;
  /** Set once the approval request was created (a retry does not ask twice). */
  approvalId?: string;
  /** Product pictures: how it was made (B composite / A full) and why. */
  strategy?: { name: ProductImageStrategy; reason: string; photoKind: string };
  /** Product pictures: every try, the chosen one marked. */
  attempts?: ApprovalAttempt[];
}

function resultDir(stateDir: string, jobId: string): string {
  return path.join(stateDir, "image-results", jobId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 128));
}

async function loadStoredImage(
  dir: string,
): Promise<{ meta: StoredImage; bytes: Uint8Array } | null> {
  try {
    const meta = JSON.parse(await readFile(path.join(dir, "result.json"), "utf8")) as StoredImage;
    const bytes = new Uint8Array(await readFile(path.join(dir, meta.file)));
    return bytes.byteLength > 0 ? { meta, bytes } : null;
  } catch {
    return null;
  }
}

async function saveStoredImage(dir: string, meta: StoredImage, bytes?: Uint8Array): Promise<void> {
  await mkdir(dir, { recursive: true });
  if (bytes) await writeFile(path.join(dir, meta.file), bytes);
  const tmp = path.join(dir, `result.json.${randomUUID()}.tmp`);
  await writeFile(tmp, JSON.stringify(meta), "utf8");
  await rename(tmp, path.join(dir, "result.json"));
}

const SUPPORTED_INLINE_MIMES = new Set(["image/jpeg", "image/png", "image/webp"]);

async function normalizeReferenceForGemini(
  bytes: Uint8Array,
  contentType: string,
): Promise<{ bytes: Uint8Array; mimeType: string }> {
  const bare = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (SUPPORTED_INLINE_MIMES.has(bare)) {
    return { bytes, mimeType: bare };
  }
  const converted = await sharp(bytes, { animated: false }).png().toBuffer();
  return {
    bytes: new Uint8Array(converted.buffer, converted.byteOffset, converted.byteLength),
    mimeType: "image/png",
  };
}

export function createImageGenerateHandler(deps: ImageGenerateDeps) {
  const vision = deps.vision ?? missingVisionHelper();
  const pipelineDeps = { vision, stateDir: deps.stateDir, logger: deps.logger };

  return defineHandler({
    payload: ImageGeneratePayload,
    run: async (payload, ctx: JobContext) => {
      const brandId = ctx.job.brandId;
      if (!brandId) {
        throw new Error("image.generate işi için brandId gerekli.");
      }

      const apiKey = getGeminiApiKey(deps.settings);
      if (!apiKey) {
        throw new Error(`Görsel üretimi için Gemini API anahtarı gerekli. ${GEMINI_KEY_MISSING}`);
      }

      const model =
        payload.model?.trim() ||
        deps.settings.parentEnv.STUDIO_GEMINI_IMAGE_MODEL?.trim() ||
        deps.settings.geminiImageModel ||
        DEFAULT_IMAGE_MODEL;
      const doFetch = deps.imageFetch ?? deps.geminiFetch ?? globalThis.fetch.bind(globalThis);
      const signal = ctx.signal;
      const visionCaller = (kind: "describe" | "verify") =>
        deps.productVision
          ? deps.productVision(kind, ctx.jobId)
          : productVisionCaller(deps, ctx.jobId, kind);

      // The products the picture shows: described exactly and checked (docs/URETIM-RESIM.md).
      const productIds = [
        ...new Set([
          ...(payload.productIds ?? []),
          ...(payload.approval?.productId && !payload.productIds?.length
            ? [payload.approval.productId]
            : []),
        ]),
      ];
      const products: BrandProduct[] = [];
      for (const id of productIds) {
        try {
          products.push(await deps.api.client.brandProducts.get(brandId, id, { signal }));
        } catch (error) {
          if (signal.aborted) throw error;
          if (error instanceof ApiError && error.status === 404) {
            throw new Error("Görseli istenen ürün bulunamadı; silinmiş olabilir.");
          }
          throw error;
        }
      }
      const productMode = products.length > 0;
      const upgrade = payload.approval?.kind === "product_photo_upgrade";
      // The post's layout (a white packshot upgrade has none).
      const zone = payload.zone && !upgrade ? payload.zone : undefined;
      let brandStyle: string | undefined;
      // A special-day story keeps its own house look: the brand's preset (often a product /
      // studio look) is not applied; a style asked for this picture still is.
      if (payload.style === undefined && !payload.occasion) {
        try {
          brandStyle = (await deps.api.client.brands.get(brandId, { signal })).imageStylePreset;
        } catch (error) {
          if (signal.aborted) throw error;
          deps.logger.warn(`[job ${ctx.jobId}] brand style unknown: ${(error as Error).message}`);
        }
      }
      const style = resolveStyle(payload.style, brandStyle);

      /**
       * One paid Gemini call (`gemini-image.ts` `generate`): the raw picture of try `attempt`,
       * kept on disk right after it is paid for (`raw`, `raw-N`), so a retried job (worker
       * restart, failed upload) reuses it instead of paying again.
       */
      const imageClient = createGeminiImageClient({
        apiKey,
        model,
        fetch: doFetch,
        sleep: deps.imageSleep,
        signal,
        usage: geminiUsageSink(deps.aiUsage, { kind: "image", jobId: ctx.jobId }),
        logger: deps.logger,
        jobId: ctx.jobId,
      });
      const callImageModel = async (
        dir: string,
        attempt: number,
        parts: Record<string, unknown>[],
      ): Promise<{ bytes: Uint8Array; mimeType: string; model: string; reused: boolean }> => {
        if (attempt === 1 && deps.captureFirstRequest) {
          throw new CapturedImageRequest({
            model,
            parts,
            aspectRatio: payload.aspectRatio,
            imageSize: payload.imageSize,
          });
        }
        // The first try came from the Batch API (Faz 5): its picture becomes this job's `raw`.
        const fromBatch =
          attempt === 1 && payload.batchRaw
            ? await adoptBatchPicture(deps.stateDir, payload.batchRaw, dir)
            : false;
        if (attempt === 1 && payload.batchRaw && !fromBatch) {
          deps.logger.warn(
            `[job ${ctx.jobId}] the Batch API's picture is not on this Mac; generating it the usual way`,
          );
        }
        const raw = await imageClient.generate({
          parts,
          aspectRatio: payload.aspectRatio,
          imageSize: payload.imageSize,
          cache: { dir, name: attempt === 1 ? "raw" : `raw-${attempt}` },
        });
        if (raw.reused) {
          deps.logger.info(
            `[job ${ctx.jobId}] reusing raw generated picture of try ${attempt} ${fromBatch ? "from the Batch API" : "from earlier attempt"} (no second charge)`,
          );
          ctx.progress(
            0.55,
            fromBatch
              ? "Toplu üretimden (yarı fiyat) gelen görsel kontrol ediliyor"
              : "Daha önce üretilen ham görsel kullanılıyor (yeniden ücret yok)",
          );
        }
        return raw;
      };

      /**
       * The final picture: the products described, then up to `maxAttempts` paid tries of a full
       * redraw (A) — each checked (main label text, shape, colour…), a failed one followed by a
       * corrective try — and the best one kept. Never a cut-and-paste composite (2026-11-30,
       * Burak: it looks taped on); a clean product photo is only a reference.
       */
      const generatePicture = async (dir: string) => {
        ctx.progress(0.08, "Referans görseller hazırlanıyor");
        const effectiveRefIds = [...payload.referenceAssetIds];
        let autoSelectedRefs = false;
        if (productMode && effectiveRefIds.length === 0) {
          autoSelectedRefs = true;
          for (const p of products) {
            const found: ProductPhotoRef[] = [];
            const fallbackRefs: ProductPhotoRef[] = [];
            for (const [position, assetId] of p.imageAssetIds.entries()) {
              fallbackRefs.push({ assetId, position, angleHint: null });
              try {
                const asset = await deps.api.client.assets.get(assetId, { signal });
                if (!asset.deletedAt) {
                  found.push({
                    assetId,
                    position,
                    angleHint: productPhotoAngle(asset.originalFilename ?? null),
                  });
                }
              } catch (error) {
                signal.throwIfAborted();
                if (!(error instanceof ApiError && error.status === 404)) throw error;
              }
            }
            const candidates = found.length > 0 ? found : fallbackRefs;
            const choice = selectProductReferences(candidates, { prompt: payload.prompt });
            for (const id of choice.assetIds) {
              if (effectiveRefIds.length < 10 && !effectiveRefIds.includes(id)) {
                effectiveRefIds.push(id);
              }
            }
          }
        }

        const references: Reference[] = [];
        const refDownloads: { bytes: Uint8Array; mimeType: string }[] = [];
        for (const assetId of effectiveRefIds) {
          signal.throwIfAborted();
          let dl: { bytes: Uint8Array; contentType: string };
          try {
            dl = await deps.api.downloadAsset(assetId, {
              maxBytes: deps.settings.imageMaxBytes,
              signal,
            });
          } catch (error) {
            signal.throwIfAborted();
            if (autoSelectedRefs && error instanceof ApiError && error.status === 404) continue;
            throw error;
          }
          const normalized = await normalizeReferenceForGemini(dl.bytes, dl.contentType);
          refDownloads.push(normalized);
          references.push({ assetId, ...normalized });
        }

        // "Birebir tarif": read every product photo before paying (cached per photo).
        const described: { ref: Reference; description: ReferenceDescription | null }[] = [];
        const own = new Set(products.flatMap((p) => p.imageAssetIds));
        const productRefs = references.some((r) => own.has(r.assetId))
          ? references.filter((r) => own.has(r.assetId))
          : references;
        if (productMode) {
          if (productRefs.length > 0) {
            ctx.progress(0.12, "Ürün fotoğrafları birebir okunuyor (etiket, renk, şekil)");
          }
          const describeDeps = {
            vision,
            stateDir: deps.stateDir,
            logger: deps.logger,
            model: visionCaller("describe"),
          };
          for (const ref of productRefs) {
            const owner = products.find((p) => p.imageAssetIds.includes(ref.assetId));
            const description = await describeReference(
              describeDeps,
              {
                assetId: ref.assetId,
                bytes: ref.bytes,
                ...(owner ? { productName: owner.name } : {}),
              },
              { signal },
            );
            described.push({ ref, description });
          }
        }
        const descriptions = described.flatMap((d) => (d.description ? [d.description] : []));

        // Always A: the model re-photographs the product inside the scene. Every product photo is
        // measured from its pixels (the record may not say: a server without 0041 sends no
        // `photoKind`); a clean one (cut-out / white studio) becomes the best reference: seated on
        // white and enlarged 2× (Image 1) plus a 3× close-up of its label (Image 2).
        const measuredRefs: { ref: Reference; reading: PhotoKindReading | null }[] = [];
        if (productMode) {
          for (const ref of productRefs.length > 0 ? productRefs : references) {
            measuredRefs.push({
              ref,
              reading: await classifyProductPhoto(ref.bytes).catch(() => null),
            });
          }
        }
        const clean = measuredRefs.find(
          (m) => m.reading?.kind === "cutout" || m.reading?.kind === "white_studio",
        );
        const firstProductRef = clean?.ref ?? productRefs[0] ?? references[0];
        const measured = clean?.reading ?? measuredRefs[0]?.reading ?? null;
        if (productMode) {
          deps.logger.info(
            `[job ${ctx.jobId}] product photos measured: ${measuredRefs
              .map(
                (m) =>
                  `${m.ref.assetId}=${m.reading?.kind ?? "?"}(şeffaf ${m.reading?.transparentBorder ?? "?"}, beyaz ${m.reading?.whiteBorder ?? "?"}, düz ${m.reading?.plainBorder ?? "?"})`,
              )
              .join(", ")}`,
          );
        }
        const strategyChoice: StrategyChoice = productMode
          ? chooseProductStrategy({ upgrade, productPhotoKind: products[0]?.photoKind, measured })
          : { strategy: "full", photoKind: "unknown", reason: "" };
        if (strategyChoice.reason) {
          deps.logger.info(`[job ${ctx.jobId}] strategy full: ${strategyChoice.reason}`);
        }
        // What the model gets, in order (and what each picture is, for the prompt).
        let modelRefs: { bytes: Uint8Array; mimeType: string }[] = refDownloads;
        let refKinds: ReferenceKind[] = productMode
          ? refDownloads.map((_, i) => (i === 0 ? "product" : "photo"))
          : [];
        if (productMode && !upgrade && clean) {
          try {
            const seated = await seatOnWhite(clean.ref.bytes);
            const closeUp = await labelCloseUp(clean.ref.bytes);
            const others = references.filter((r) => r !== clean.ref).slice(0, 8);
            modelRefs = [
              seated,
              closeUp,
              ...others.map((o) => ({ bytes: o.bytes, mimeType: o.mimeType })),
            ];
            refKinds = ["product", "closeup", ...others.map(() => "photo" as const)];
          } catch (error) {
            if (signal.aborted) throw error;
            deps.logger.warn(
              `[job ${ctx.jobId}] preparing the clean reference failed: ${(error as Error).message}`,
            );
          }
        }
        let guideImage: number | undefined;
        const maxAttempts = productMode
          ? Math.max(
              1,
              Math.min(
                MAX_IMAGE_ATTEMPTS,
                payload.maxAttempts ?? deps.settings.imageMaxAttempts ?? DEFAULT_IMAGE_ATTEMPTS,
              ),
            )
          : 1;

        // The label's lines quoted in the prompt: the owner's (request, else product), else the
        // product's stored reading, else what the references read now.
        const product0 = products[0];
        const ownerLabel =
          payload.labelText ??
          (product0?.labelSource === "owner" && product0.labelText
            ? product0.labelText
            : undefined);
        // Only the MAIN label text (product name, brand, big lines) is quoted and checked: fine
        // print cannot be read in a photo, and unreadable is not wrong.
        const names = [...products.map((p) => p.name), ...descriptions.map((d) => d.brand)];
        const mainFromReading = mainLabelLinesOf(descriptions, names);
        const mainLines = ownerLabel
          ? mainLabelLines(expectedFromOwner(ownerLabel), { names })
          : mainFromReading.length > 0
            ? mainFromReading
            : product0?.labelText
              ? // A stored reading (not the owner's): broken lines are not required.
                mainLabelLines(
                  expectedFromOwner(product0.labelText).filter((l) => !looksGarbled(l)),
                  { names },
                )
              : [];
        const mainKeys = new Set(mainLines.map(normalizeLabelText));
        const minorLines = [
          ...(ownerLabel ? expectedFromOwner(ownerLabel) : []),
          ...expectedLabelLines(descriptions),
        ].filter((l) => !mainKeys.has(normalizeLabelText(l)));
        const quotedLabel = mainLines;

        // Keep the reading on the product the first time (step 1: read once, cached).
        if (productMode) {
          for (const p of products) {
            if (p.labelReadAt || p.labelSource === "owner") continue;
            const cover = described.find((d) => d.ref.assetId === p.imageAssetIds[0]);
            if (!cover?.description || cover.description.labelLines.length === 0) continue;
            const update = productLabelUpdate({
              product: p,
              description: cover.description,
              measured: cover.ref === firstProductRef ? measured : null,
              now: new Date(),
            });
            if (Object.keys(update).length === 0) continue;
            await deps.api.client.brandProducts
              .update(brandId, p.id, update, { signal })
              .catch((error: unknown) => {
                if (signal.aborted) throw error;
                deps.logger.warn(
                  `[job ${ctx.jobId}] could not keep the label reading of ${p.id}: ${(error as Error).message}`,
                );
              });
          }
        }

        /** "Kontrol yapay zekâda": the picture against the product's photos and facts. */
        const check = async (bytes: Uint8Array): Promise<ApprovalCheckReport | null> => {
          if (!productMode) return null;
          ctx.progress(0.7, "Yapay zekâ kontrolü: ürün referans fotoğraflarla karşılaştırılıyor");
          return verifyProductImage(
            { vision, stateDir: deps.stateDir, logger: deps.logger, model: visionCaller("verify") },
            {
              generated: bytes,
              references:
                described.length > 0
                  ? described.map((d) => ({ bytes: d.ref.bytes, description: d.description }))
                  : references.map((r) => ({ bytes: r.bytes, description: null })),
              products: products.map((p) => ({
                name: p.name,
                category: p.category,
                description: p.description,
                notes: p.notes,
              })),
              expectedLines: mainLines,
              minorLines: [...new Set(minorLines)],
              mode: upgrade ? "upgrade" : "scene",
            },
            signal,
          );
        };

        const forDesign =
          !upgrade &&
          Boolean(
            payload.approval?.contentId || payload.targetContentId || payload.approval?.slotId,
          );
        let referenceMeasure: ProductMeasure | null = null;
        {
          if (productMode && firstProductRef && (await vision.available())) {
            // A: the reference's own box ratio and colours, for the shape check.
            const workDir = await visionWorkDir(deps.stateDir);
            try {
              const refFile = await writeUpright(
                workDir,
                "geometry-reference.png",
                firstProductRef.bytes,
              );
              const cut = await cutoutProduct(
                pipelineDeps,
                refFile,
                firstProductRef.bytes,
                workDir,
                signal,
              );
              if (cut.method !== "none") referenceMeasure = await measureCutout(cut.png);
            } catch (error) {
              if (signal.aborted) throw error;
              deps.logger.warn(
                `[job ${ctx.jobId}] reference geometry failed: ${(error as Error).message}`,
              );
            } finally {
              await removeDir(workDir);
            }
          }

          // What stands in the zone's box: the product's own proportions (the reference's
          // cut-out) and how many stand side by side; the aimed box takes that shape (zone.ts
          // `aimBox`) in the guide, the prompt's numbers and the fit check alike.
          const zoneSubject: ZoneSubject = productMode
            ? {
                productAspect: referenceMeasure?.aspect ?? null,
                count: Math.max(1, products.length),
                aspectRatio: payload.aspectRatio,
              }
            : {};

          // The post's layout (zone.ts): its guide goes LAST, after the product photos (Image 1
          // product, Image 2 label close-up keep their numbers), within the 10-reference limit.
          if (zone && zoneGuideEnabled(deps.settings.parentEnv)) {
            try {
              const guide = await renderZoneGuide(zone, payload.aspectRatio, undefined, {
                productAspect: zoneSubject.productAspect,
                count: zoneSubject.count,
              });
              modelRefs = [...modelRefs.slice(0, MAX_MODEL_REFERENCES - 1), guide];
              if (productMode) {
                refKinds = [...refKinds.slice(0, MAX_MODEL_REFERENCES - 1), "guide"];
              }
              guideImage = modelRefs.length;
            } catch (error) {
              if (signal.aborted) throw error;
              deps.logger.warn(
                `[job ${ctx.jobId}] layout guide failed: ${(error as Error).message}`,
              );
            }
          }

          /**
           * The deterministic shape checks of a redrawn picture (A; Vision on this Mac), and the
           * box of everything in the foreground (the product, or the group of products).
           */
          const geometryOf = async (
            bytes: Uint8Array,
          ): Promise<{
            findings: GeometryFinding[];
            box: NormBox | null;
            /** Vision's cut-out (cropped to `box`): the colours within the product's own box. */
            cutout: Uint8Array | null;
          }> => {
            if (!productMode || !(await vision.available())) {
              return { findings: [], box: null, cutout: null };
            }
            const workDir = await visionWorkDir(deps.stateDir);
            try {
              const file = await writeUpright(workDir, "geometry-generated.png", bytes);
              const out = path.join(workDir, "geometry-cutout.png");
              const mask = await vision.foregroundMask(file, out, { instances: "all", signal });
              const meta = await sharp(bytes, { animated: false }).rotate().metadata();
              let measure: ProductMeasure | null = null;
              let cutout: Uint8Array | null = null;
              try {
                cutout = new Uint8Array(await readFile(out));
                measure = await measureCutout(cutout);
              } catch {
                measure = null;
              }
              // Several products side by side are one group: their joint box is not one
              // product's shape, and the second product is no "ghost".
              const single = products.length <= 1;
              const findings = compareGeometry(single ? referenceMeasure : null, {
                box: mask.box,
                frameWidth: meta.autoOrient?.width ?? meta.width ?? 1080,
                frameHeight: meta.autoOrient?.height ?? meta.height ?? 1350,
                instanceAreas: single ? mask.instances.map((i) => i.area) : [],
                measure,
              });
              return { findings, box: mask.box, cutout };
            } catch (error) {
              if (signal.aborted) throw error;
              deps.logger.warn(
                `[job ${ctx.jobId}] picture geometry failed: ${(error as Error).message}`,
              );
              return { findings: [], box: null, cutout: null };
            } finally {
              await removeDir(workDir);
            }
          };

          /**
           * The zone checks (zone.ts): the product's box (Vision's, else the vision model's)
           * against the layout, and the overlay bands' texture. Never a crop or a shift.
           */
          const zoneOf = async (
            bytes: Uint8Array,
            visionBox: NormBox | null,
            frame: { width: number; height: number },
          ): Promise<{
            findings: ZoneFinding[];
            measuredBy: ZoneMeasuredBy;
            /** The product's own box (no surface under it), when known: the shape check's. */
            productBox: NormBox | null;
            /** Passed only thanks to a relaxed tolerance: a report warning, never a fault. */
            warnings: string[];
          }> => {
            if (!zone || !productMode)
              return { findings: [], measuredBy: null, productBox: null, warnings: [] };
            let whyNoBox = "";
            const located = async (): Promise<NormBox | null> => {
              const model = visionCaller("verify");
              if (!model) {
                whyNoBox = "görsel okuyabilen model yok";
                return null;
              }
              try {
                const res = await locateProductWithModel(
                  model,
                  bytes,
                  products.map((p) => p.name),
                  signal,
                );
                if (!res.box) {
                  whyNoBox = res.failure ?? "bilinmeyen neden";
                  deps.logger.info(
                    `[job ${ctx.jobId}] product box not read: ${whyNoBox}${res.raw ? ` (answer: ${res.raw})` : ""}`,
                  );
                }
                return res.box;
              } catch (error) {
                if (signal.aborted) throw error;
                whyNoBox = `çağrı hatası: ${(error as Error).message}`;
                deps.logger.warn(
                  `[job ${ctx.jobId}] locating the product failed: ${(error as Error).message}`,
                );
                return null;
              }
            };
            // Vision's foreground mask covers everything in front: the stone or crate the
            // product stands on reads as "spilling out". Its "fits" is trusted; its "does not
            // fit" is only a reason to ask the model for the product's own box. Without that
            // box only Vision's TOP edge is judged (nothing under the product reaches above
            // it); the rest is "not measured", never a fault.
            let placement: ZoneFinding[] = [];
            let measuredBy: ZoneMeasuredBy = null;
            let productBox: NormBox | null = null;
            // The box the placement was judged on (Vision's top edge counts for `vision_top`).
            let judged: NormBox | null = null;
            const visionFindings = visionBox
              ? zoneFitFindings(zone, visionBox, undefined, zoneSubject)
              : null;
            if (visionBox && visionFindings && visionFindings.length === 0) {
              measuredBy = "vision";
              productBox = visionBox;
              judged = visionBox;
            } else {
              const box = await located();
              if (box) {
                placement = zoneFitFindings(zone, box, undefined, zoneSubject);
                measuredBy = "model";
                productBox = box;
                judged = box;
              } else if (visionBox && visionFindings) {
                placement = zoneTopFindings(zone, visionBox, zoneSubject);
                measuredBy = "vision_top";
                judged = visionBox;
                deps.logger.info(
                  `[job ${ctx.jobId}] placement judged on Vision's top edge only: Vision box does not fit (${visionFindings.map((f) => f.note).join("; ")}) and the model gave no product box (${whyNoBox})${placement.length > 0 ? `; top: ${placement.map((f) => f.note).join("; ")}` : ""}`,
                );
              }
            }
            const findings = [
              ...frameAspectFindings({ ...frame, aspectRatio: payload.aspectRatio }),
              ...placement,
              ...(await bandFindings(bytes, zone)),
            ];
            // A top already faulted (too high, into the band) is not also a warning.
            const warnings =
              judged && !placement.some((f) => (f.vertical ?? 0) > 0)
                ? zoneFitWarnings(zone, judged)
                : [];
            return { findings, measuredBy, productBox, warnings };
          };

          /**
           * With a zone the shape (box ratio) and cut-edge checks use the product's own box:
           * Vision's mask also covers the crate or stone under it (its ratio came out 0.48 for
           * a bottle of 0.36 on the first real try). Without that box the ratio is not judged
           * ("ölçülemedi") and only the cut edges other than the bottom (where the ground runs
           * on) are kept. Without a zone nothing changes.
           */
          const zoneGeometry = async (
            findings: GeometryFinding[],
            visionBox: NormBox | null,
            productBox: NormBox | null,
            frame: { width: number; height: number },
            cutout: Uint8Array | null,
          ): Promise<{ findings: GeometryFinding[]; shapeUnmeasured: boolean }> => {
            if (!zone || !productMode) return { findings, shapeUnmeasured: false };
            let kept = findings.filter((f) => f.code !== "shape" && f.code !== "cropped");
            const single = products.length <= 1;
            // The colour of the product alone: Vision's cut-out also holds the soil, stone or
            // crate under it (a brown "main colour" on a white bottle). Within the product's own
            // box when it is known; otherwise the whole cut-out's verdict stands.
            const region = productBox && visionBox ? regionWithin(visionBox, productBox) : null;
            if (single && referenceMeasure && cutout && region) {
              try {
                const own = await measureCutoutRegion(cutout, region);
                kept = [
                  ...kept.filter((f) => f.code !== "color"),
                  ...colorFindings(referenceMeasure, own),
                ];
              } catch (error) {
                if (signal.aborted) throw error;
                deps.logger.warn(
                  `[job ${ctx.jobId}] product colour in its own box failed: ${(error as Error).message}`,
                );
              }
            }
            const box = productBox ?? visionBox;
            if (!box) return { findings: kept, shapeUnmeasured: false };
            const own = compareGeometry(
              productBox && single ? referenceMeasure : null,
              {
                box,
                frameWidth: frame.width,
                frameHeight: frame.height,
                instanceAreas: [],
                measure: null,
              },
              { bottomEdgeIsGround: !productBox },
            );
            return {
              findings: [...kept, ...own],
              shapeUnmeasured: !productBox && single && referenceMeasure !== null,
            };
          };

          /** The checks of one picture (a try's, or its label repair's). */
          const assess = async (raw: {
            bytes: Uint8Array;
            mimeType: string;
            model: string;
            reused: boolean;
          }) => {
            const meta = await sharp(raw.bytes, { animated: false }).metadata();
            let mimeType = raw.mimeType;
            if (!SUPPORTED_INLINE_MIMES.has(mimeType)) {
              mimeType = meta.format === "jpeg" ? "image/jpeg" : "image/png";
            }
            const width = meta.width ?? 1080;
            const height = meta.height ?? 1350;
            const geometryRaw = await geometryOf(raw.bytes);
            const zoneCheck = await zoneOf(raw.bytes, geometryRaw.box, { width, height });
            const shape = await zoneGeometry(
              geometryRaw.findings,
              geometryRaw.box,
              zoneCheck.productBox,
              { width, height },
              geometryRaw.cutout,
            );
            const geometry = { findings: shape.findings };
            return {
              bytes: raw.bytes,
              mimeType,
              width,
              height,
              model: raw.model,
              reusedRaw: raw.reused,
              label: undefined as LabelReport | undefined,
              labelCheck: undefined as LabelCheck | undefined,
              strayText: [] as string[],
              geometry: geometry.findings,
              zone: { ...zoneCheck, shapeUnmeasured: shape.shapeUnmeasured },
              checkReport: await check(raw.bytes),
              /**
               * The product's box for a label repair: its own box (the zone check's), else
               * Vision's box of the foreground; with Vision's cut-out (cropped to `visionBox`).
               */
              repairBox: zoneCheck.productBox ?? geometryRaw.box,
              visionBox: geometryRaw.box,
              cutout: geometryRaw.cutout,
            };
          };

          /** One try: prompt, paid call, checks. */
          const runAttempt = async (attempt: number, correction: string) => {
            const promptText = productMode
              ? buildProductImagePrompt({
                  request: payload.occasion
                    ? buildSpecialDayImagePrompt({
                        occasion: payload.occasion.name,
                        request: occasionRequest(payload.prompt, payload.occasion.name),
                        tone: payload.occasion.tone,
                        textArea: payload.occasion.textArea,
                        brandWorld: payload.occasion.brandWorld,
                        aspectRatio: payload.aspectRatio,
                      })
                    : payload.prompt,
                  mode: upgrade ? "upgrade" : "scene",
                  products: products.map((p) => ({
                    product: p,
                    descriptions: described
                      .filter(
                        (d) =>
                          p.imageAssetIds.includes(d.ref.assetId) ||
                          !products.some((q) => q.imageAssetIds.includes(d.ref.assetId)),
                      )
                      .flatMap((d) => (d.description ? [d.description] : [])),
                  })),
                  style,
                  aspectRatio: payload.aspectRatio,
                  extras: {
                    labelLines: quotedLabel,
                    packaging: product0?.packaging,
                    netQuantity: product0?.netQuantity,
                    forDesign,
                    references: refKinds,
                    ...(correction ? { correction } : {}),
                    ...(zone ? { zone } : {}),
                    ...(zone && referenceMeasure ? { productAspect: referenceMeasure.aspect } : {}),
                  },
                })
              : [
                  payload.occasion
                    ? buildSpecialDayImagePrompt({
                        occasion: payload.occasion.name,
                        request: occasionRequest(payload.prompt, payload.occasion.name),
                        tone: payload.occasion.tone,
                        textArea: payload.occasion.textArea,
                        brandWorld: payload.occasion.brandWorld,
                        style,
                        aspectRatio: payload.aspectRatio,
                        variant: payload.variant,
                      })
                    : withStyle(payload.prompt, style),
                  zone
                    ? zoneCompositionRule({
                        zone,
                        aspectRatio: payload.aspectRatio,
                        productCount: 0,
                        guideImage,
                      })
                    : "",
                ]
                  .filter(Boolean)
                  .join("\n\n");

            const parts: Record<string, unknown>[] = [{ text: promptText }];
            for (const ref of modelRefs) {
              parts.push({
                inlineData: {
                  mimeType: ref.mimeType,
                  data: Buffer.from(
                    ref.bytes.buffer,
                    ref.bytes.byteOffset,
                    ref.bytes.byteLength,
                  ).toString("base64"),
                },
              });
            }
            ctx.progress(
              0.25,
              attempt === 1
                ? `Gemini ile görsel üretiliyor (${model})`
                : `Deneme ${attempt}/${maxAttempts}: düzeltici tarifle yeniden üretiliyor (${model})`,
            );
            const raw = await callImageModel(dir, attempt, parts);
            return assess(raw);
          };

          type AttemptResult = Awaited<ReturnType<typeof runAttempt>>;
          const evaluate = (result: AttemptResult) =>
            evaluateAttempt({
              strategy: strategyChoice.strategy,
              labelCheck: result.labelCheck,
              checkReport: result.checkReport,
              geometry: result.geometry,
              strayText: result.strayText,
              zone: result.zone.findings,
              // Placement not (fully) measured: uncertain, never better than a small miss.
              zoneUncertain:
                Boolean(zone) &&
                (result.zone.measuredBy === null || result.zone.measuredBy === "vision_top"),
              names,
            });

          /**
           * Label repair (label-repair.ts): the try's product region redrawn with a mask (one
           * paid edit, kept as `edit-<n>` so a retried job pays nothing), laid back onto the
           * try's own picture outside the mask, and checked like a try. Null when it could not
           * run: no box, the budget refused it (skipped quietly), or the edit failed (a warning;
           * the job goes on as before: a whole new try while tries are left).
           */
          const repairLabel = async (
            attempt: number,
            base: AttemptResult,
            evaluation: AttemptEvaluation,
          ): Promise<AttemptResult | null> => {
            const box = base.repairBox;
            if (!box) return null;
            ctx.progress(0.6, "Etiket düzeltiliyor");
            try {
              const mask = await buildRepairMask({
                width: base.width,
                height: base.height,
                box,
                cutout:
                  base.cutout && base.visionBox
                    ? { bytes: base.cutout, box: base.visionBox }
                    : null,
              });
              // The reference photos the generation got (the layout guide left out).
              const refs: {
                image: { bytes: Uint8Array; mimeType: string };
                kind: ReferenceKind;
              }[] = [];
              for (const [i, image] of modelRefs.entries()) {
                const kind = refKinds[i] ?? "photo";
                if (kind === "guide" || (guideImage !== undefined && i === guideImage - 1))
                  continue;
                refs.push({ image, kind });
                if (refs.length >= MAX_REPAIR_REFERENCES) break;
              }
              // The base as PNG: the edit was verified with a PNG base (docs/NB3-API-NOTLARI.md §3).
              const basePng =
                base.mimeType === "image/png"
                  ? base.bytes
                  : new Uint8Array(await sharp(base.bytes, { animated: false }).png().toBuffer());
              const edited = await imageClient.edit({
                base: { bytes: basePng, mimeType: "image/png" },
                mask: { bytes: mask.png, mimeType: "image/png" },
                references: refs.map((r) => r.image),
                prompt: buildLabelRepairPrompt({
                  lines: mainLines,
                  problems: evaluation.problems,
                  references: refs.map((r) => r.kind),
                }),
                outputMimeType: "image/png",
                imageSize: payload.imageSize,
                cache: { dir, name: `edit-${attempt}` },
              });
              if (edited.reused) {
                deps.logger.info(
                  `[job ${ctx.jobId}] reusing the label repair of try ${attempt} from earlier attempt (no second charge)`,
                );
                ctx.progress(0.62, "Daha önce düzeltilen etiket kullanılıyor (yeniden ücret yok)");
              }
              const blended = await blendRepair({
                base: base.bytes,
                baseMimeType: base.mimeType,
                edited: edited.bytes,
                alpha: mask.alpha,
                width: base.width,
                height: base.height,
              });
              deps.logger.info(
                `[job ${ctx.jobId}] try ${attempt}: label repaired with a ${mask.source} mask (pad ${mask.padPx} px, soft edge ${mask.featherPx} px)`,
              );
              return await assess({
                bytes: blended.bytes,
                mimeType: blended.mimeType,
                model: edited.model,
                reused: base.reusedRaw && edited.reused,
              });
            } catch (error) {
              if (signal.aborted) throw error;
              if (isBudgetExceeded(error)) {
                deps.logger.info(
                  `[job ${ctx.jobId}] try ${attempt}: label repair skipped: ${(error as Error).message}`,
                );
                return null;
              }
              deps.logger.warn(
                `[job ${ctx.jobId}] try ${attempt}: label repair failed, the try stands as it is: ${(error as Error).message}`,
              );
              return null;
            }
          };

          const results: AttemptResult[] = [];
          const records: AttemptRecord[] = [];
          let correction = "";
          let stopNote: string | undefined;
          for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            let result: AttemptResult;
            try {
              result = await runAttempt(attempt, correction);
            } catch (error) {
              // The month's budget (general or the brand's cap) refused another try: keep the
              // best picture so far instead of losing the paid ones.
              if (attempt > 1 && isBudgetExceeded(error)) {
                stopNote = `${attempt}. deneme yapılmadı: ${(error as Error).message}`;
                break;
              }
              throw error;
            }
            let evaluation = evaluate(result);
            // Only the label is wrong: redraw the product's region first (once per try; it does
            // not use up a try). Kept when it beats the try (`pickBest`), else the try stands.
            let labelRepaired = false;
            if (
              productMode &&
              labelRepairEnabled(deps.settings) &&
              wantsLabelRepair(evaluation) &&
              result.repairBox
            ) {
              const repaired = await repairLabel(attempt, result, evaluation);
              if (repaired) {
                const repairedEvaluation = evaluate(repaired);
                const better = pickBest([evaluation, repairedEvaluation]) === 1;
                deps.logger.info(
                  `[job ${ctx.jobId}] try ${attempt}: label repair ${repairedEvaluation.passed ? "passed" : `${repairedEvaluation.problems.length} problem(s)`} → ${better ? "kept" : "dropped"}`,
                );
                if (better) {
                  result = repaired;
                  evaluation = repairedEvaluation;
                  labelRepaired = true;
                }
              }
            }
            results.push(result);
            records.push({
              attempt,
              strategy: strategyChoice.strategy,
              evaluation,
              ...(labelRepaired ? { labelRepaired: true } : {}),
            });
            if (!productMode) break;
            const step = nextStep(evaluation, attempt, maxAttempts);
            deps.logger.info(
              `[job ${ctx.jobId}] try ${attempt}/${maxAttempts}: ${evaluation.passed ? "passed" : `${evaluation.problems.length} problem(s)`} → ${step}`,
            );
            if (step === "stop_unverifiable" && attempt === 1) {
              stopNote =
                "Görsel kontrol edilemediği için (Apple Vision ve görsel okuyabilen model yok) yeniden denenmedi; elle kontrol edin.";
            }
            if (step !== "retry") break;
            ctx.progress(
              0.2,
              `Deneme ${attempt}: ${problemsTr(evaluation.problems).slice(0, 160)} → yeniden üretilecek`,
            );
            correction = correctiveInstructions(
              attempt,
              evaluation.problems,
              records.map((r) => r.evaluation.problems),
            );
          }
          const chosen = Math.max(0, pickBest(records.map((r) => r.evaluation)));
          const best = results[chosen] as AttemptResult;
          const checkReport = productMode
            ? withZoneNote(
                finalReport({ chosenReport: best.checkReport, records, chosen, stopNote }),
                zone ? best.zone : null,
              )
            : best.checkReport;
          return {
            bytes: best.bytes,
            mimeType: best.mimeType,
            width: best.width,
            height: best.height,
            model: best.model,
            reusedRaw: best.reusedRaw,
            preserveLabel: false,
            label: best.label,
            checkReport,
            strategy: productMode ? strategyChoice : undefined,
            attempts:
              productMode && keepsAttempts(records) ? attemptEntries(records, chosen) : undefined,
          };
        }
      };

      const dir = resultDir(deps.stateDir, ctx.jobId);
      try {
        // An earlier attempt of this job may have paid for the picture already (U7).
        const stored = await loadStoredImage(dir);
        let finalBytes: Uint8Array;
        let finalMimeType: string;
        let finalWidth: number;
        let finalHeight: number;
        let preserveLabel: boolean;
        let label: LabelReport | undefined;
        let checkReport: ApprovalCheckReport | null;
        let usedModel = model;
        let assetId: string | undefined;
        let approvalId: string | undefined;
        let reusedGeneration = Boolean(stored);
        let strategy: StoredImage["strategy"];
        let attempts: StoredImage["attempts"];
        if (stored) {
          deps.logger.info(
            `[job ${ctx.jobId}] reusing the picture an earlier attempt generated (no second charge)`,
          );
          ctx.progress(0.6, "Daha önce üretilen görsel kullanılıyor (yeniden ücret yok)");
          finalBytes = stored.bytes;
          finalMimeType = stored.meta.mimeType;
          finalWidth = stored.meta.width;
          finalHeight = stored.meta.height;
          preserveLabel = stored.meta.preserveProductLabel;
          label = stored.meta.label;
          checkReport = stored.meta.checkReport ?? null;
          usedModel = stored.meta.model;
          assetId = stored.meta.assetId;
          approvalId = stored.meta.approvalId;
          strategy = stored.meta.strategy;
          attempts = stored.meta.attempts;
        } else {
          const generated = await generatePicture(dir);
          finalBytes = generated.bytes;
          finalMimeType = generated.mimeType;
          finalWidth = generated.width;
          finalHeight = generated.height;
          usedModel = generated.model;
          reusedGeneration = generated.reusedRaw;
          preserveLabel = generated.preserveLabel;
          label = generated.label;
          checkReport = generated.checkReport;
          strategy = generated.strategy
            ? {
                name: generated.strategy.strategy,
                reason: generated.strategy.reason,
                photoKind: generated.strategy.photoKind,
              }
            : undefined;
          attempts = generated.attempts;
          // Kept before the upload: a failed upload is retried without paying again.
          await saveStoredImage(
            dir,
            {
              mimeType: finalMimeType,
              width: finalWidth,
              height: finalHeight,
              model: usedModel,
              preserveProductLabel: preserveLabel,
              file: "image.bin",
              ...(label ? { label } : {}),
              checkReport,
              ...(strategy ? { strategy } : {}),
              ...(attempts ? { attempts } : {}),
            },
            finalBytes,
          ).catch((error: unknown) =>
            deps.logger.warn(`could not keep the generated picture: ${(error as Error).message}`),
          );
        }
        const keep = (extra: Partial<StoredImage>) =>
          saveStoredImage(dir, {
            mimeType: finalMimeType,
            width: finalWidth,
            height: finalHeight,
            model: usedModel,
            preserveProductLabel: preserveLabel,
            file: "image.bin",
            ...(assetId ? { assetId } : {}),
            ...(label ? { label } : {}),
            checkReport,
            ...(approvalId ? { approvalId } : {}),
            ...(strategy ? { strategy } : {}),
            ...(attempts ? { attempts } : {}),
            ...extra,
          }).catch(() => undefined);

        let uploaded: { id: string };
        if (assetId) {
          uploaded = { id: assetId };
        } else {
          ctx.progress(0.8, "Görsel yükleniyor");
          const ext =
            finalMimeType === "image/jpeg"
              ? "jpg"
              : finalMimeType === "image/webp"
                ? "webp"
                : "png";
          uploaded = await deps.api.client.assets.upload(
            {
              brandId,
              kind: "image",
              source: "generated",
              width: finalWidth,
              height: finalHeight,
              file: new Blob([finalBytes.slice()], { type: finalMimeType }),
              filename: `ai-image-${Date.now()}.${ext}`,
            },
            { signal },
          );
          assetId = uploaded.id;
          await keep({ assetId: uploaded.id });
          // N12: tag the new picture for the library now (best effort; a backfill retries).
          try {
            const analysis = await analyzePicture({ ...deps, vision }, finalBytes, {
              signal,
              jobId: ctx.jobId,
            });
            await deps.api.client.workerAssets.putAnalysis(uploaded.id, analysis, { signal });
          } catch (error) {
            if (signal.aborted) throw error;
            deps.logger.warn(
              `[job ${ctx.jobId}] tagging the new picture failed: ${(error as Error).message}`,
            );
          }
        }

        let filledContentId: string | undefined;
        let filledVersion: number | undefined;
        // A product picture went through its tries already: the best one is used and a failed
        // check is only noted (2026-11-30). Other pictures keep the old guard.
        const blocked =
          !productMode &&
          ((label ? labelBlocksDelivery(label.labelCheck) : false) ||
            (checkReport !== null && !checkReport.passed));
        let placedSlot = false;
        const notes = [...(label?.notes ?? [])];

        if (payload.approval) {
          // The owner decides (Onayla / Reddet / Yeniden üret); the slot is filled on approval.
          // Never generated again here, whatever the check said.
          if (!approvalId) {
            ctx.progress(0.9, "Onay isteği hazırlanıyor");
            const created = await deps.api.client.workerApprovals.create(
              buildApprovalCreate({
                brandId,
                jobId: ctx.jobId,
                payload,
                assetId: uploaded.id,
                checkReport,
                composite: preserveLabel,
              }),
              { signal },
            );
            approvalId = created.id;
            await keep({ approvalId });
            // A post's picture goes into its slot now (every engine, as "Onayla" does): the
            // owner is not asked again; the card stays to swap it ("Yeniden üret").
            if (placesWithoutAsking(payload.approval, payload)) {
              ctx.progress(0.94, "Görsel tasarıma yerleştiriliyor");
              try {
                await deps.api.client.approvals.approve(
                  approvalId,
                  { assetId: uploaded.id },
                  { signal },
                );
                placedSlot = true;
              } catch (error) {
                if (signal.aborted) throw error;
                deps.logger.warn(
                  `[job ${ctx.jobId}] placing the picture failed: ${(error as Error).message}`,
                );
                notes.push(
                  "Görsel yuvaya yerleştirilemedi; onay kartından elle yerleştirebilirsiniz.",
                );
              }
            }
          }
        } else if (payload.targetContentId && payload.targetSlotId) {
          if (blocked) {
            // Never put a picture whose label reads differently into a post without the owner.
            notes.push(
              checkReport && !checkReport.passed
                ? "Kontrol ürünle farklar bulduğu için görsel posta yerleştirilmedi; Medya'da duruyor. Kontrol edip uygunsa yuvaya elle yerleştirin."
                : "Etiket doğrulanamadığı için görsel posta yerleştirilmedi; Medya'da duruyor. Kontrol edip uygunsa yuvaya elle yerleştirin.",
            );
          } else {
            ctx.progress(0.88, "Hedef postun görsel yuvası doldurulup render ediliyor");
            const rendered = await executeContentRender({
              deps,
              jobId: ctx.jobId,
              brandId,
              contentId: payload.targetContentId,
              payload: {
                format: "jpeg",
                slotAssignments: { [payload.targetSlotId]: uploaded.id },
              },
              signal,
            });
            filledContentId = payload.targetContentId;
            filledVersion = rendered.version;
          }
        }

        ctx.progress(
          1,
          checkReport
            ? checkReport.passed
              ? "Tamamlandı · kontrol temiz"
              : placedSlot
                ? "Tamamlandı · en iyi görsel yerleştirildi, kontrol gerekli"
                : "Tamamlandı · kontrol farklar buldu, kontrol gerekli"
            : label && label.labelCheck.status !== "ok"
              ? `Tamamlandı · ${label.labelCheck.status === "skipped" || label.labelCheck.status === "no_label" ? "etiket doğrulanamadı" : "etiket uyuşmuyor, kontrol edin"}`
              : "Tamamlandı",
        );
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
        return {
          assetId: uploaded.id,
          mimeType: finalMimeType,
          width: finalWidth,
          height: finalHeight,
          model: usedModel,
          ...(reusedGeneration ? { reusedGeneration: true } : {}),
          preserveProductLabel: preserveLabel,
          ...(label
            ? {
                labelCheck: label.labelCheck,
                placement: label.placement,
                cutout: label.cutout,
              }
            : {}),
          ...(checkReport ? { checkReport } : {}),
          ...(strategy ? { strategy: strategy.name, strategyReason: strategy.reason } : {}),
          ...(attempts ? { attempts } : {}),
          ...(checkReport?.needsReview ? { needsReview: true } : {}),
          ...(approvalId ? { approvalId } : {}),
          ...(placedSlot ? { placed: true } : {}),
          ...(notes.length > 0 ? { notes } : {}),
          ...(blocked && payload.targetContentId && !payload.approval ? { slotSkipped: true } : {}),
          ...(filledContentId !== undefined ? { filledContentId } : {}),
          ...(filledVersion !== undefined ? { filledVersion } : {}),
        };
      } catch (error) {
        if (signal.aborted) throw signal.reason ?? error;
        if (error instanceof RetryableError) throw error;
        if (error instanceof ApiError && (error.status === undefined || error.status >= 500)) {
          throw new RetryableError(error.message);
        }
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
        if (isBudgetExceeded(error)) throw error;
        throw error;
      }
    },
  });
}
