/**
 * A product post's picture is an AI scene (the product photographed at real scale in its setting,
 * the scene filling the whole frame), never the product's own photo pasted on a
 * white template (2026-11-30: three Partner Agro posts planned with `imageSlot: "none"` came out
 * as a small cut-out on white). The chat tools apply this by code — `propose_plan` items and
 * `generate_post` calls that name a product get the "AI görsel" slot — so the agent cannot fall
 * back to the template path; the paid picture is still asked once on the consent card.
 *
 * Exceptions the owner chose: a photo they upload (`user_upload`), a post they bring finished
 * (`generate: false`), a brand template (its own layout) and Reels.
 */

/** The scene the AI picture shows when the agent wrote none. */
export const PRODUCT_SCENE_IMAGE_BRIEF =
  "Ürün, markanın önceki ürün postlarındaki gibi kendi ortamında (ör. sera, tarla) doğrudan zeminde (toprak, sera zemini) gerçek ölçekte fotoğraflanmış; altında kasa, palet, taş ya da kaide yok; sahne tüm görseli kaplar, etiket bozulmadan okunur; görselde yazı yok.";

export interface ProductSlotInput {
  imageSlot?: "none" | "user_upload" | "ai_generate" | undefined;
  imageBrief?: string | null | undefined;
  productIds?: readonly string[] | null | undefined;
  contentType: string;
  generate?: boolean | undefined;
  templateId?: string | null | undefined;
}

/**
 * The slot a product post must have, or null when nothing changes: a post about a product with
 * no slot (or `none`) gets `ai_generate` and, without one, the default scene brief.
 */
export function productSceneSlot(
  item: ProductSlotInput,
): { imageSlot: "ai_generate"; imageBrief: string } | null {
  if (!item.productIds?.length) return null;
  if (item.imageSlot && item.imageSlot !== "none") return null;
  if (item.generate === false || item.templateId || item.contentType === "reel") return null;
  return {
    imageSlot: "ai_generate",
    imageBrief: item.imageBrief?.trim() || PRODUCT_SCENE_IMAGE_BRIEF,
  };
}

/** Said when the owner did not allow the paid scene picture of a product post (nothing made). */
export const PRODUCT_SCENE_DECLINED =
  "Ürün postu yalnızca yapay zekâ sahne görseliyle (ürün sahnede yeniden fotoğraflanır) yapılır; ücretli görsel izni verilmediği için post açılmadı. Kullanıcıya bunu söyle; isterse yeniden iste ve izin kartını onaylasın.";
