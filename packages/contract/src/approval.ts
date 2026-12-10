import { z } from "zod";
import { BrandProduct } from "./brand-product.ts";
import { EntityId, PageQuery, SyncQuery, syncPageOf, Timestamp } from "./common.ts";
import { Content } from "./content.ts";
import { ApprovalKind } from "./generation.ts";
import { Job, JobType } from "./job.ts";

/*
 * Approval requests ("Onay bekleyenler", docs/URETIM-RESIM.md §11–13).
 *
 * A generated picture that needs the owner's word before it is used: a product picture for a
 * post, one variant of a post's picture, or a better photo of a product. The chat shows it with
 * the AI check's report and three buttons (Onayla / Reddet / Yeniden üret); the Mac's details
 * panel and the iPhone's "Onay bekleyenler" screen list the same records. A post with a pending
 * request shows as "Onay bekliyor" (`Content.pendingApprovals`).
 *
 * - `approve`: `product_image` / `variant` go into the post's picture slot (a new rendered
 *   version, like `image.generate` with `targetSlotId`); `product_photo_upgrade` replaces the
 *   product's photo, the old one goes to the trash (TRASH_RETENTION_DAYS, restorable).
 * - `reject`: nothing is used; unused candidate pictures move to the 30-day trash unless held by
 *   another version, product, template, or approval request.
 * - `regenerate`: the owner's explicit consent to run the same generation again (paid). The
 *   request becomes `superseded` and a new job is queued; its result is a new request.
 *
 * The worker creates requests with `POST /api/worker/approvals` when a generation finishes.
 */

export const ApprovalStatus = z
  .enum(["pending", "approved", "rejected", "superseded"])
  .meta({ id: "ApprovalStatus" });
export type ApprovalStatus = z.infer<typeof ApprovalStatus>;

/** One aspect the AI compared with the product's own photos and facts ("Etiket yazısı"). */
export const ApprovalCheckItem = z
  .object({
    aspect: z.string().trim().min(1).max(120),
    ok: z.boolean(),
    /** What is wrong (or "" when fine): "Kapak rengi beyaz yerine gri". */
    note: z.string().max(1_000).default(""),
  })
  .meta({ id: "ApprovalCheckItem" });
export type ApprovalCheckItem = z.infer<typeof ApprovalCheckItem>;

/**
 * One try of a product picture (docs/URETIM-RESIM.md "Ürün postu hattı"): the job tries again
 * with a corrective prompt when the check finds the product changed, up to its `maxAttempts`;
 * every try is listed so the owner sees why ("Deneme 1: etiket hatası → yeniden üretildi").
 */
export const ApprovalAttempt = z
  .object({
    attempt: z.number().int().min(1).max(10),
    /** `composite`: the real product pasted on a generated scene; `full`: redrawn by the model. */
    strategy: z.enum(["composite", "full"]),
    passed: z.boolean(),
    /** What went wrong ("etiket: 'NITRO-PLUS' 'NITRO-PIUS' olmuş"), [] when it passed. */
    problems: z.array(z.string().max(300)).max(12).default([]),
    /** `retried`: another try followed; `chosen`: the picture shown; `discarded`: not the best. */
    outcome: z.enum(["retried", "chosen", "discarded"]),
    /**
     * True when the try's label was redrawn in place with a mask (only the product's region, the
     * scene kept) and that picture replaced the try's ("Etiket maskeyle düzeltildi"). Absent:
     * not repaired, or an older worker.
     */
    labelRepaired: z.boolean().optional(),
  })
  .meta({ id: "ApprovalAttempt" });
export type ApprovalAttempt = z.infer<typeof ApprovalAttempt>;

/** The AI check's report on the candidate pictures. */
export const ApprovalCheckReport = z
  .object({
    passed: z.boolean(),
    items: z.array(ApprovalCheckItem).max(40).default([]),
    /** One or two sentences for the chat ("Şu kısımlar hatalı geldi: …"). */
    summary: z.string().max(2_000).default(""),
    /** The tries of a product picture, oldest first (absent: one try, or an older worker). */
    attempts: z.array(ApprovalAttempt).max(10).optional(),
    /** True when every try failed the check: the best one is shown for the owner to look at. */
    needsReview: z.boolean().optional(),
  })
  .meta({ id: "ApprovalCheckReport" });
export type ApprovalCheckReport = z.infer<typeof ApprovalCheckReport>;

/** What "Yeniden üret" queues again: the original job's type and payload. */
export const ApprovalRegenerateRequest = z
  .object({
    jobType: JobType,
    payload: z.record(z.string(), z.unknown()),
  })
  .meta({ id: "ApprovalRegenerateRequest" });
export type ApprovalRegenerateRequest = z.infer<typeof ApprovalRegenerateRequest>;

export const ApprovalRequest = z
  .object({
    id: EntityId,
    brandId: EntityId,
    /** The post the picture is for (null: none, e.g. a product photo upgrade). */
    contentId: EntityId.nullable(),
    /** The product the picture shows / replaces a photo of (null: none). */
    productId: EntityId.nullable(),
    /** The chat the request was made in and the message that shows it (null: outside a chat). */
    conversationId: EntityId.nullable(),
    messageId: EntityId.nullable(),
    kind: ApprovalKind,
    /** The candidate pictures (`image` assets of the brand), 1–4. */
    assetIds: z.array(EntityId),
    /** Null when no check ran. */
    checkReport: ApprovalCheckReport.nullable(),
    status: ApprovalStatus,
    /** Picture slot (`data-layer`) of the post the approved picture fills (null: none). */
    slotId: z.string().nullable(),
    /** `product_photo_upgrade`: the product photo the new one replaces (null: added first). */
    replacesAssetId: EntityId.nullable(),
    /** The candidate that was approved (null until approved). */
    approvedAssetId: EntityId.nullable(),
    /** The job that made the pictures (null: unknown). */
    sourceJobId: EntityId.nullable(),
    /** Queued by "Yeniden üret" (null until then). */
    regenerateJobId: EntityId.nullable(),
    /** True when "Yeniden üret" can run (the original request is known). */
    canRegenerate: z.boolean(),
    /** The owner's note with a rejection (null: none). */
    decisionNote: z.string().nullable(),
    createdAt: Timestamp,
    updatedAt: Timestamp,
    decidedAt: Timestamp.nullable(),
  })
  .meta({ id: "ApprovalRequest" });
export type ApprovalRequest = z.infer<typeof ApprovalRequest>;

/** `status=all` lists every status. */
export const ApprovalStatusFilter = z
  .enum(["pending", "approved", "rejected", "superseded", "all"])
  .meta({ id: "ApprovalStatusFilter" });

export const ApprovalListQuery = PageQuery.extend({
  ...SyncQuery.shape,
  brandId: EntityId.optional(),
  contentId: EntityId.optional(),
  conversationId: EntityId.optional(),
  /** Default `pending`. With `updatedSince`, changed requests come whatever their status. */
  status: ApprovalStatusFilter.default("pending"),
});
export type ApprovalListQuery = z.input<typeof ApprovalListQuery>;

/** Newest first. */
export const ApprovalList = syncPageOf(ApprovalRequest, "ApprovalList");
export type ApprovalList = z.infer<typeof ApprovalList>;

/** Worker: a finished generation asks for the owner's word. */
export const ApprovalCreate = z
  .object({
    brandId: EntityId,
    kind: ApprovalKind,
    assetIds: z
      .array(EntityId)
      .min(1)
      .max(4)
      .refine((ids) => new Set(ids).size === ids.length, "a picture is listed twice"),
    contentId: EntityId.optional(),
    productId: EntityId.optional(),
    conversationId: EntityId.optional(),
    messageId: EntityId.optional(),
    checkReport: ApprovalCheckReport.optional(),
    slotId: z.string().trim().min(1).max(128).optional(),
    replacesAssetId: EntityId.optional(),
    sourceJobId: EntityId.optional(),
    request: ApprovalRegenerateRequest.optional(),
    /** An earlier request this one replaces (it becomes `superseded` if still pending). */
    supersedesId: EntityId.optional(),
    /**
     * "Alanı düzelt": the request (of the brand) whose picture this one is a corrected version
     * of. Without `request` its stored request is kept, so "Yeniden üret" still runs the original
     * generation.
     */
    editedFromId: EntityId.optional(),
    /**
     * With `conversationId` and no `messageId`: the API posts a complete assistant message with
     * this text and the request's card (`approval_request` part) into the conversation and
     * stores its id as `messageId` ("Görsel geldi; kontrol: … Onaylıyor musun?").
     */
    chatMessage: z.object({ text: z.string().trim().max(4_000) }).optional(),
  })
  .meta({ id: "ApprovalCreate" });
export type ApprovalCreate = z.input<typeof ApprovalCreate>;

export const ApprovalApprove = z
  .object({
    /** Which candidate to use (default: the first). */
    assetId: EntityId.optional(),
  })
  .meta({ id: "ApprovalApprove" });
export type ApprovalApprove = z.input<typeof ApprovalApprove>;

export const ApprovalReject = z
  .object({ note: z.string().trim().max(2_000).optional() })
  .meta({ id: "ApprovalReject" });
export type ApprovalReject = z.input<typeof ApprovalReject>;

export const ApprovalRegenerate = z
  .object({
    /**
     * "Etiketi birebir koruyarak yerleştir": cut the real product photo out and place it into
     * the generated scene (`preserveProductLabel`) instead of letting the model redraw it.
     */
    preserveLabelComposite: z.boolean().default(false),
    /** Extra words for this round ("daha sıcak ışık"). */
    instructions: z.string().trim().max(2_000).optional(),
  })
  .meta({ id: "ApprovalRegenerate" });
export type ApprovalRegenerate = z.input<typeof ApprovalRegenerate>;

/** What a decision changed. */
export const ApprovalActionResult = z
  .object({
    approval: ApprovalRequest,
    /** The post after an approval placed the picture (null: no post changed). */
    content: Content.nullable(),
    /** The product after a photo upgrade (null: no product changed). */
    product: BrandProduct.nullable(),
    /** The job queued: the post's render (approve) or the new generation (regenerate). */
    job: Job.nullable(),
  })
  .meta({ id: "ApprovalActionResult" });
export type ApprovalActionResult = z.infer<typeof ApprovalActionResult>;

/**
 * "Alanı düzelt" on an approval request's picture (the chat's viewer, `image.edit` with
 * `approvalId`): what becomes of the corrected picture. It is always a new request of the same
 * kind, post, slot, product and chat that keeps the original's "Yeniden üret".
 * - `pending`: the picture still waits for the owner: the new one waits instead and supersedes it.
 * - `placed`: an approved picture of a post's slot: the new one is approved at once and fills the
 *   same slot, a new version of the post (whose own approval then has to be given again).
 * - `kept`: an approved picture of no slot (a picture asked on its own): approved at once.
 * - `ask`: an approved product photo upgrade: the new one waits for the owner (approving it
 *   replaces the product's current photo, the old corrected one).
 * Null: nothing to correct (rejected, superseded, or no picture).
 */
export type ApprovalEditPlan =
  | { kind: "pending"; supersedesId: string }
  | { kind: "placed"; contentId: string; slotId: string }
  | { kind: "kept" }
  | { kind: "ask"; replacesAssetId: string };

type EditableApproval = Pick<
  ApprovalRequest,
  "id" | "kind" | "status" | "contentId" | "slotId" | "approvedAssetId" | "assetIds"
>;

export function approvalEditPlan(approval: EditableApproval): ApprovalEditPlan | null {
  if (approval.status === "pending") {
    return approval.assetIds.length > 0 ? { kind: "pending", supersedesId: approval.id } : null;
  }
  if (approval.status !== "approved" || !approval.approvedAssetId) return null;
  if (approval.kind === "product_photo_upgrade") {
    return { kind: "ask", replacesAssetId: approval.approvedAssetId };
  }
  if (approval.contentId && approval.slotId) {
    return { kind: "placed", contentId: approval.contentId, slotId: approval.slotId };
  }
  return { kind: "kept" };
}

/**
 * The picture "Alanı düzelt" works on: the approved one, else the asked candidate of a pending
 * request (`wanted` when it is one of its candidates, else the first). Null: nothing to correct.
 */
export function approvalEditBase(
  approval: EditableApproval,
  wanted?: string | null,
): string | null {
  if (!approvalEditPlan(approval)) return null;
  if (approval.status === "approved") return approval.approvedAssetId;
  if (wanted && approval.assetIds.includes(wanted)) return wanted;
  return approval.assetIds[0] ?? null;
}
