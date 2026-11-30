/**
 * The product's label, read once and kept on the product (docs/URETIM-RESIM.md "Ürün postu
 * hattı", step 1; migration 0041): the cover photo's label text verbatim (Apple Vision OCR + the
 * vision model, `product-description.ts`, cached per photo), its colours, the packaging, the net
 * content (the size hint) and the kind of photo (cut-out / white studio / real setting measured
 * from the pixels; AI-made when the model says so).
 *
 * - `product.label_read` ("Etiketi yeniden oku" on the Mac, `read_product_label` in the chat)
 *   reads it on demand (`force` skips the cache);
 * - `image.generate` stores the same reading the first time it describes a product whose label
 *   was never read (no extra call: the description was needed anyway).
 * Text the owner typed (`labelSource: owner`) is never replaced; the other fields are filled
 * only while unknown, unless the read is forced.
 */
import {
  ApiError,
  type BrandProduct,
  type BrandProductUpdate,
  MAX_PRODUCT_LABEL_COLORS,
  ProductLabelReadPayload,
  type ProductPackaging,
  type ProductPhotoKind,
} from "@studio/contract";
import sharp from "sharp";
import { defineHandler, type JobContext } from "../registry.ts";
import type { ContentRenderDeps } from "../render/handler.ts";
import { missingVisionHelper } from "../vision/helper.ts";
import type { ImageGenerateDeps } from "./handler.ts";
import { describeReference, type ReferenceDescription } from "./product-description.ts";
import { classifyProductPhoto, type PhotoKindReading } from "./strategy.ts";
import { productVisionCaller } from "./vision-model.ts";

const PACKAGING: ReadonlySet<string> = new Set([
  "jerrycan",
  "bottle",
  "bag",
  "box",
  "pouch",
  "bucket",
  "can",
  "other",
]);

/** The product's photo kind from a reading: AI-made (model) wins over the measured kind. */
export function photoKindOf(
  description: Pick<ReferenceDescription, "aiGenerated"> | null,
  measured: PhotoKindReading | null,
): ProductPhotoKind {
  if (description?.aiGenerated) return "ai";
  return measured?.kind ?? "unknown";
}

/**
 * What to store on the product from a reading of its cover. Empty object: nothing new.
 * `force`: replace the read fields even when set (the owner's typed label text still wins).
 */
export function productLabelUpdate(input: {
  product: Pick<
    BrandProduct,
    "labelText" | "labelSource" | "packaging" | "photoKind" | "netQuantity" | "labelColors"
  >;
  description: ReferenceDescription;
  measured: PhotoKindReading | null;
  now: Date;
  force?: boolean;
}): BrandProductUpdate {
  const { product, description, force } = input;
  const out: BrandProductUpdate = {};
  const lines = description.labelLines.map((l) => l.trim()).filter(Boolean);
  if (product.labelSource !== "owner" && lines.length > 0) {
    const text = lines.join("\n").slice(0, 4000);
    if (force || text !== (product.labelText ?? "")) {
      out.labelText = text;
      out.labelSource = "vision";
    }
    out.labelReadAt = input.now.toISOString();
  }
  const colors = [
    ...new Set(
      description.colors.map((c) => c.hex.toUpperCase()).filter((h) => /^#[0-9A-F]{6}$/.test(h)),
    ),
  ].slice(0, MAX_PRODUCT_LABEL_COLORS);
  if (colors.length > 0 && (force || (product.labelColors ?? []).length === 0)) {
    out.labelColors = colors;
  }
  const packaging = description.packaging ?? "";
  if (
    PACKAGING.has(packaging) &&
    (force || !product.packaging || product.packaging === "unknown")
  ) {
    out.packaging = packaging as ProductPackaging;
  }
  const qty = description.netQuantity?.trim() ?? "";
  if (qty && (force || !product.netQuantity)) out.netQuantity = qty.slice(0, 40);
  const kind = photoKindOf(description, input.measured);
  if (kind !== "unknown" && (force || !product.photoKind || product.photoKind === "unknown")) {
    out.photoKind = kind;
  }
  return out;
}

/** Turkish one-liner of what was read ("3 satır etiket · Bidon · 20 L · Dekupe"). */
export function labelReadSummary(update: BrandProductUpdate, product: BrandProduct): string {
  const text = update.labelText ?? product.labelText ?? "";
  const lines = text ? text.split("\n").length : 0;
  const bits = [
    lines > 0 ? `${lines} satır etiket` : "etiket yazısı okunamadı",
    update.packaging ?? product.packaging ?? "",
    update.netQuantity ?? product.netQuantity ?? "",
    update.photoKind ?? product.photoKind ?? "",
  ].filter((b) => b && b !== "unknown");
  return bits.join(" · ");
}

export type ProductLabelDeps = Pick<
  ImageGenerateDeps,
  "api" | "settings" | "logger" | "stateDir" | "productVision"
> &
  Pick<ContentRenderDeps, "vision"> &
  Parameters<typeof productVisionCaller>[0];

/** `product.label_read`: read the cover, store the reading on the product. */
export function createProductLabelReadHandler(deps: ProductLabelDeps) {
  const vision = deps.vision ?? missingVisionHelper();
  return defineHandler({
    payload: ProductLabelReadPayload,
    run: async (payload, ctx: JobContext) => {
      const brandId = ctx.job.brandId;
      if (!brandId) throw new Error("product.label_read işi için brandId gerekli.");
      const signal = ctx.signal;
      let product: BrandProduct;
      try {
        product = await deps.api.client.brandProducts.get(brandId, payload.productId, { signal });
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) {
          throw new Error("Etiketi okunacak ürün bulunamadı; silinmiş olabilir.");
        }
        throw error;
      }
      const cover = product.imageAssetIds[0];
      if (!cover)
        throw new Error(`"${product.name}" ürününün fotoğrafı yok; önce fotoğraf ekleyin.`);
      ctx.progress(0.15, "Ürün fotoğrafı indiriliyor");
      const dl = await deps.api.downloadAsset(cover, {
        maxBytes: deps.settings.imageMaxBytes,
        signal,
      });
      const bytes = new Uint8Array(await sharp(dl.bytes, { animated: false }).png().toBuffer());
      ctx.progress(0.35, "Etiket okunuyor (yazı, renk, ambalaj)");
      const model = deps.productVision
        ? deps.productVision("describe", ctx.jobId)
        : productVisionCaller(deps, ctx.jobId, "describe");
      const description = await describeReference(
        { vision, stateDir: deps.stateDir, logger: deps.logger, model },
        { assetId: cover, bytes, productName: product.name },
        { signal, force: payload.force },
      );
      const measured = await classifyProductPhoto(bytes).catch(() => null);
      const update = productLabelUpdate({
        product,
        description,
        measured,
        now: new Date(),
        force: payload.force,
      });
      let saved = product;
      if (Object.keys(update).length > 0) {
        ctx.progress(0.85, "Ürün kaydına yazılıyor");
        saved = await deps.api.client.brandProducts.update(brandId, product.id, update, { signal });
      }
      const summary = labelReadSummary(update, saved);
      ctx.progress(1, `Tamamlandı · ${summary}`);
      return {
        productId: product.id,
        labelText: saved.labelText ?? "",
        labelSource: saved.labelSource ?? null,
        packaging: saved.packaging ?? "unknown",
        photoKind: saved.photoKind ?? "unknown",
        netQuantity: saved.netQuantity ?? "",
        labelColors: saved.labelColors ?? [],
        ownerText: product.labelSource === "owner",
        summary,
        notes: description.notes,
      };
    },
  });
}
