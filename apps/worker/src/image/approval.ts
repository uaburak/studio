/**
 * A generated picture asks for the owner's word (docs/URETIM-RESIM.md §11–13): every picture
 * (every variant) becomes its own approval request with the AI check's report and the original
 * request (so "Yeniden üret" can run it again), and — when it came from a chat — a message with
 * the card in that chat. A post picture is tried again by the job itself (attempts.ts) and then
 * placed into its slot right away — the chat never asks "yeniden üreteyim mi?"; a failed check is
 * only noted ("Kontrol gerekli"). A product photo upgrade still waits for "Olmuş mu?".
 */
import type {
  ApprovalCheckReport,
  ApprovalCreate,
  ApprovalEditPlan,
  ApprovalRequest,
  ApprovalTarget,
  ImageGeneratePayload,
} from "@studio/contract";
import { attemptsLineFromEntries, LABEL_REPAIRED_TR } from "./attempts.ts";

export interface ApprovalMessageInput {
  kind: ApprovalTarget["kind"];
  report: ApprovalCheckReport | null;
  variant?: { index: number; count: number } | undefined;
  /** The picture replaces one the owner asked to generate again. */
  regenerated: boolean;
  /** The label was composited from the real photo (`preserveProductLabel`). */
  composite: boolean;
  /** The picture is placed into the post's slot right away (no question asked). */
  placed?: boolean;
}

/** A post picture that goes into its slot without asking (a slot of a post to fill). */
export function placesWithoutAsking(
  target: ApprovalTarget | undefined,
  payload: ImageGeneratePayload,
): boolean {
  if (!target || target.kind === "product_photo_upgrade") return false;
  return Boolean(
    (target.contentId ?? payload.targetContentId) && (target.slotId ?? payload.targetSlotId),
  );
}

/** The chat message that carries the card ("Görsel geldi; kontrol: … Onaylıyor musun?"). */
export function approvalMessageText(input: ApprovalMessageInput): string {
  const which =
    input.variant && input.variant.count > 1
      ? ` (${input.variant.index}/${input.variant.count})`
      : "";
  const head =
    input.kind === "product_photo_upgrade"
      ? `Ürün fotoğrafının iyileştirilmiş hali geldi${which}`
      : input.regenerated
        ? `Yeniden üretilen görsel geldi${which}`
        : `Görsel geldi${which}`;
  const check = !input.report
    ? "kontrol yapılamadı, ürünü elle karşılaştır"
    : input.report.passed
      ? `kontrol: temiz, ürün referans fotoğraflarıyla birebir${
          input.report.attempts && input.report.attempts.length > 1
            ? ` (${attemptsLineFromEntries(input.report.attempts)})`
            : input.report.attempts?.some((a) => a.labelRepaired)
              ? ` (${LABEL_REPAIRED_TR.toLocaleLowerCase("tr-TR")})`
              : ""
        }`
      : `kontrol: ${lowerFirst(input.report.summary || "bazı kısımlar hatalı geldi")}`;
  // A product photo upgrade replaces the product's photo: that one still asks. A post's picture
  // never asks (2026-11-30, Burak): the job already tried again by itself; the best picture
  // goes into the design and a failed check is only noted ("Kontrol gerekli").
  if (input.kind === "product_photo_upgrade") {
    return `${head}; ${stripEndDot(check)}. Olmuş mu? Onaylarsan ürünün fotoğrafı bununla değişir, eskisi 30 gün çöpte durur.`;
  }
  const placed = input.placed ? " Görsel tasarıma yerleştirildi." : "";
  const review =
    input.report && !input.report.passed
      ? " Kontrol gerekli: istersen kartın düğmeleriyle değiştirebilirsin."
      : "";
  return `${head}; ${stripEndDot(check)}.${placed}${review}`;
}

function lowerFirst(text: string): string {
  return text ? text.charAt(0).toLocaleLowerCase("tr-TR") + text.slice(1) : text;
}

function stripEndDot(text: string): string {
  return text.replace(/[.\s]+$/, "");
}

/**
 * The approval request for one generated picture of an `image.generate` job whose payload
 * carries `approval`.
 */
export function buildApprovalCreate(input: {
  brandId: string;
  jobId: string;
  payload: ImageGeneratePayload;
  assetId: string;
  checkReport: ApprovalCheckReport | null;
  /** The real product was composited (strategy B); default: the request's `preserveProductLabel`. */
  composite?: boolean;
}): ApprovalCreate {
  const { payload } = input;
  const target = payload.approval;
  if (!target) throw new Error("the payload asks for no approval");
  const contentId = target.contentId ?? payload.targetContentId;
  const slotId = target.slotId ?? payload.targetSlotId;
  const productId = target.productId ?? payload.productIds?.[0];
  // "Yeniden üret" runs the same request; the API adds the new `approval` (with supersedesId).
  const { approval: _approval, variant: _variant, ...request } = payload;
  const text = approvalMessageText({
    kind: target.kind,
    report: input.checkReport,
    variant: payload.variant,
    regenerated: Boolean(target.supersedesId),
    composite: input.composite ?? payload.preserveProductLabel,
    placed: placesWithoutAsking(target, payload),
  });
  return {
    brandId: input.brandId,
    kind: target.kind,
    assetIds: [input.assetId],
    ...(contentId ? { contentId } : {}),
    ...(slotId ? { slotId } : {}),
    ...(productId ? { productId } : {}),
    ...(target.conversationId ? { conversationId: target.conversationId } : {}),
    ...(target.messageId ? { messageId: target.messageId } : {}),
    ...(target.replacesAssetId ? { replacesAssetId: target.replacesAssetId } : {}),
    ...(input.checkReport ? { checkReport: input.checkReport } : {}),
    sourceJobId: input.jobId,
    request: { jobType: "image.generate", payload: request as Record<string, unknown> },
    ...(target.supersedesId ? { supersedesId: target.supersedesId } : {}),
    ...(target.conversationId && !target.messageId ? { chatMessage: { text } } : {}),
  };
}

/** The chat line of a picture "Alanı düzelt" corrected (its plan: `approvalEditPlan`). */
export function editApprovalMessageText(plan: ApprovalEditPlan): string {
  const head = "Düzeltilen görsel geldi; yalnız seçilen alan yeniden çizildi, gerisi aynı kaldı.";
  switch (plan.kind) {
    case "placed":
      return `${head} Görsel tasarıma yerleştirildi: postun yeni sürümü oluştu, postun onayı yeniden gerekir.`;
    case "kept":
      return `${head} Görselin yeni hali kullanılıyor.`;
    case "ask":
      return `${head} Olmuş mu? Onaylarsan ürünün fotoğrafı bununla değişir.`;
    default:
      return `${head} Onaylıyor musun?`;
  }
}

/**
 * The new approval request for a picture "Alanı düzelt" corrected (`image.edit` with
 * `approvalId`): the same kind, post, slot, product and chat as the original; it keeps the
 * original's stored request (`editedFromId`: "Yeniden üret" runs the original generation) and
 * supersedes it while it still waits. Its card goes to the original's chat.
 */
export function buildEditApprovalCreate(input: {
  original: ApprovalRequest;
  plan: ApprovalEditPlan;
  jobId: string;
  assetId: string;
}): ApprovalCreate {
  const { original, plan } = input;
  const replaces = plan.kind === "ask" ? plan.replacesAssetId : original.replacesAssetId;
  return {
    brandId: original.brandId,
    kind: original.kind,
    assetIds: [input.assetId],
    ...(original.contentId ? { contentId: original.contentId } : {}),
    ...(original.slotId ? { slotId: original.slotId } : {}),
    ...(original.productId ? { productId: original.productId } : {}),
    ...(original.conversationId ? { conversationId: original.conversationId } : {}),
    ...(replaces ? { replacesAssetId: replaces } : {}),
    sourceJobId: input.jobId,
    editedFromId: original.id,
    ...(plan.kind === "pending" ? { supersedesId: plan.supersedesId } : {}),
    ...(original.conversationId ? { chatMessage: { text: editApprovalMessageText(plan) } } : {}),
  };
}
