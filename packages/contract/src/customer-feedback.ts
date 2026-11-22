/**
 * Customer notes ("Müşteri notları", docs/MUSTERI-PANELI-PLANI.md §6, Faz 4): comments and revision
 * requests customers write on the web panel, pulled by the worker into the Mac's own
 * `customer_feedback` table (kept apart from Instagram / Facebook comments). The owner answers and
 * marks them "Görüldü" / "Çözüldü" on the Mac; the worker pushes those back to the cloud.
 */

import { z } from "zod";
import { EntityId, Timestamp } from "./common.ts";
import {
  PORTAL_COMMENT_MAX,
  PortalComment,
  PortalCommentAuthorKind,
  PortalCommentKind,
  PortalCommentStatus,
} from "./portal.ts";

export const CustomerFeedbackStatus = PortalCommentStatus;
export type CustomerFeedbackStatus = z.infer<typeof CustomerFeedbackStatus>;

/** One note as the Mac shows it. */
export const CustomerFeedbackNote = z
  .object({
    id: EntityId,
    brandId: EntityId,
    /** The post it belongs to (null once the post was deleted on the Mac). */
    contentId: EntityId.nullable(),
    parentId: EntityId.nullable(),
    authorKind: PortalCommentAuthorKind,
    authorName: z.string(),
    body: z.string(),
    kind: PortalCommentKind,
    status: CustomerFeedbackStatus,
    deleted: z.boolean(),
    /** A reply or status change made here that has not reached the cloud yet. */
    pending: z.boolean(),
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .meta({ id: "CustomerFeedbackNote" });
export type CustomerFeedbackNote = z.infer<typeof CustomerFeedbackNote>;

export const CustomerFeedbackThread = CustomerFeedbackNote.extend({
  replies: z.array(CustomerFeedbackNote),
}).meta({ id: "CustomerFeedbackThread" });
export type CustomerFeedbackThread = z.infer<typeof CustomerFeedbackThread>;

/** `GET /api/contents/{id}/customer-feedback`. */
export const CustomerFeedbackList = z
  .object({ items: z.array(CustomerFeedbackThread) })
  .meta({ id: "CustomerFeedbackList" });
export type CustomerFeedbackList = z.infer<typeof CustomerFeedbackList>;

/** `GET /api/customer-feedback/summary`: posts with notes still open (badges). */
export const CustomerFeedbackSummary = z
  .object({
    items: z.array(
      z.object({
        contentId: EntityId,
        brandId: EntityId,
        /** Open top-level notes. */
        open: z.number().int().min(0),
        /** Of those, revision requests. */
        revisions: z.number().int().min(0),
      }),
    ),
    open: z.number().int().min(0),
    revisions: z.number().int().min(0),
  })
  .meta({ id: "CustomerFeedbackSummary" });
export type CustomerFeedbackSummary = z.infer<typeof CustomerFeedbackSummary>;

export const CustomerFeedbackSummaryQuery = z.object({ brandId: EntityId.optional() });
export type CustomerFeedbackSummaryQuery = z.input<typeof CustomerFeedbackSummaryQuery>;

/** `POST /api/customer-feedback/{id}/reply`: queued; the worker sends it to the cloud. */
export const CustomerFeedbackReplyCreate = z
  .object({ body: z.string().trim().min(1).max(PORTAL_COMMENT_MAX) })
  .strict()
  .meta({ id: "CustomerFeedbackReplyCreate" });
export type CustomerFeedbackReplyCreate = z.input<typeof CustomerFeedbackReplyCreate>;

/** `POST /api/customer-feedback/{id}/status`. */
export const CustomerFeedbackStatusPut = z
  .object({ status: CustomerFeedbackStatus })
  .strict()
  .meta({ id: "CustomerFeedbackStatusPut" });
export type CustomerFeedbackStatusPut = z.input<typeof CustomerFeedbackStatusPut>;

// --- worker ----------------------------------------------------------------------------------

/** `POST /api/worker/customer-feedback`: comments pulled from the cloud. */
export const WorkerCustomerFeedbackReport = z
  .object({ items: z.array(PortalComment).max(500) })
  .meta({ id: "WorkerCustomerFeedbackReport" });
export type WorkerCustomerFeedbackReport = z.input<typeof WorkerCustomerFeedbackReport>;

export const WorkerCustomerFeedbackAck = z
  .object({
    stored: z.number().int().min(0),
    /** New customer notes (not seen before): the desktop notifies about these. */
    created: z.number().int().min(0),
  })
  .meta({ id: "WorkerCustomerFeedbackAck" });
export type WorkerCustomerFeedbackAck = z.infer<typeof WorkerCustomerFeedbackAck>;

/** `GET /api/worker/customer-feedback/outbox`: what the owner did here, to send to the cloud. */
export const WorkerCustomerFeedbackOutbox = z
  .object({
    replies: z.array(z.object({ id: EntityId, parentId: EntityId, body: z.string() })),
    statuses: z.array(z.object({ id: EntityId, status: CustomerFeedbackStatus })),
  })
  .meta({ id: "WorkerCustomerFeedbackOutbox" });
export type WorkerCustomerFeedbackOutbox = z.infer<typeof WorkerCustomerFeedbackOutbox>;

/** `POST /api/worker/customer-feedback/outbox/ack`: these reached the cloud. */
export const WorkerCustomerFeedbackOutboxAck = z
  .object({
    replyIds: z.array(EntityId).max(500).default([]),
    statuses: z
      .array(z.object({ id: EntityId, status: CustomerFeedbackStatus }))
      .max(500)
      .default([]),
  })
  .meta({ id: "WorkerCustomerFeedbackOutboxAck" });
export type WorkerCustomerFeedbackOutboxAck = z.input<typeof WorkerCustomerFeedbackOutboxAck>;
