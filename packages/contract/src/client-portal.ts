import { z } from "zod";
import { AUTH_PASSWORD_MAX } from "./auth.ts";
import { EntityId, PageQuery, Platform, pageOf, Timestamp } from "./common.ts";
import {
  ClientDecisionSource,
  ClientShareMode,
  ClientShareState,
  ContentHash,
  ContentType,
  SLIDE_LIMITS,
} from "./content.ts";

/*
 * The customer surface (Aşama 5, API part): what a `client` account (the agency's customer, the
 * separate customer iPhone app) may see and do. Every route lives under `/api/client/*` and is
 * on an explicit allow-list (apps/api/src/middleware/access.ts `CLIENT_ROUTES`); every query is
 * limited to the account's brands (`user_brands`) in the database, never after the fetch.
 *
 * A customer sees ONLY the posts the owner sent them (`POST /api/contents/{id}/client-share`),
 * in the version that was sent: never drafts, briefs, internal titles, prompts, check results,
 * AI cost, failed-publish details or other brands. These shapes are deliberately reduced: they are
 * not the owner's `Content` / `Asset` with fields removed, so an owner-side field added later can
 * never leak by accident.
 *
 *   client:  GET  /api/client/brands
 *            GET  /api/client/contents?brandId&state&limit&cursor
 *            GET  /api/client/contents/{id}
 *            GET  /api/client/contents/{id}/feedback
 *            POST /api/client/contents/{id}/approve           { contentHash, comment? }
 *            POST /api/client/contents/{id}/request-changes   { body, slideIndex?, x?, y? }
 *            POST /api/client/contents/{id}/comments          { body, slideIndex?, x?, y? }
 *            GET  /api/client/calendar?brandId&from&to
 *            GET  /api/client/performance?brandId&days
 *            GET  /api/client/uploads?brandId&limit&cursor
 *            POST /api/client/uploads                         multipart: file, brandId, note?
 *            GET  /api/client/media/{assetId}                 (Range, If-None-Match)
 *            GET  /api/client/media/{assetId}/thumbnail?w
 *   owner:   POST/GET/DELETE /api/contents/{id}/client-share
 *            POST /api/contents/{id}/client-share/verbal-approval  { note? }
 *            POST /api/contents/{id}/client-feedback          { body, slideIndex?, x?, y? }
 *            GET  /api/client-feedback?brandId&contentId&limit&cursor
 *   any account: POST /api/auth/account/delete              { password }
 */

/**
 * What the customer app shows for a post. `scheduled` / `published` win over the decision once
 * the post is on its way out; a failed publish is never shown as such (it stays `approved` or
 * `shared` until the owner reschedules it).
 */
export const ClientContentState = z
  .enum(["awaiting_approval", "changes_requested", "approved", "shared", "scheduled", "published"])
  .meta({ id: "ClientContentState" });
export type ClientContentState = z.infer<typeof ClientContentState>;

export const ClientFeedbackAuthor = z
  .enum(["client", "agency"])
  .meta({ id: "ClientFeedbackAuthor" });
export type ClientFeedbackAuthor = z.infer<typeof ClientFeedbackAuthor>;

export const ClientFeedbackKind = z
  .enum(["comment", "changes_requested", "approved"])
  .meta({ id: "ClientFeedbackKind" });
export type ClientFeedbackKind = z.infer<typeof ClientFeedbackKind>;

// --- brands --------------------------------------------------------------------------------------

export const ClientBrand = z
  .object({
    id: EntityId,
    name: z.string(),
    /** The brand kit's primary logo (`GET /api/client/media/{id}`); null: none. */
    logoAssetId: EntityId.nullable(),
  })
  .meta({ id: "ClientBrand" });
export type ClientBrand = z.infer<typeof ClientBrand>;

export const ClientBrandList = z
  .object({ items: z.array(ClientBrand) })
  .meta({ id: "ClientBrandList" });
export type ClientBrandList = z.infer<typeof ClientBrandList>;

// --- posts ---------------------------------------------------------------------------------------

export const ClientSlide = z
  .object({
    /** 0-based. */
    index: z.number().int().min(0),
    width: z.number().int(),
    height: z.number().int(),
    /** The rendered picture of the slide (null: not rendered yet). */
    imageAssetId: EntityId.nullable(),
    /** A reel's video (null for pictures). */
    videoAssetId: EntityId.nullable(),
  })
  .meta({ id: "ClientSlide" });
export type ClientSlide = z.infer<typeof ClientSlide>;

export const ClientSchedule = z
  .object({
    platform: Platform,
    scheduledAt: Timestamp,
    status: z.enum(["scheduled", "published"]),
    publishedAt: Timestamp.nullable(),
    /** The published post's address on the platform. */
    permalink: z.string().nullable(),
  })
  .meta({ id: "ClientSchedule" });
export type ClientSchedule = z.infer<typeof ClientSchedule>;

export const ClientContentSummary = z
  .object({
    id: EntityId,
    brandId: EntityId,
    type: ContentType,
    /** The title the owner gave the customer when sending (never the internal title). */
    title: z.string().nullable(),
    caption: z.string(),
    state: ClientContentState,
    mode: ClientShareMode,
    /** The version number that was sent. */
    version: z.number().int().min(1),
    /** Its hash: send it back with `approve` (proves which design was approved). */
    contentHash: ContentHash,
    slideCount: z.number().int().min(1),
    /** First slide's picture (a reel's cover), for lists and grids. */
    coverAssetId: EntityId.nullable(),
    sharedAt: Timestamp,
    decidedAt: Timestamp.nullable(),
    /**
     * Who decided: `client` (an account of the brand, in the app) or `agency` (the agency
     * recorded a verbal approval: show "Onaylandı (sözlü)", never as the customer's own approval).
     * null: no decision. Absent from older servers.
     */
    decisionSource: ClientDecisionSource.nullable().optional(),
    /** Next pending publish time (null: none). */
    scheduledAt: Timestamp.nullable(),
    publishedAt: Timestamp.nullable(),
  })
  .meta({ id: "ClientContentSummary" });
export type ClientContentSummary = z.infer<typeof ClientContentSummary>;

export const ClientContent = ClientContentSummary.extend({
  /** The owner's note when sending (null: none). */
  message: z.string().nullable(),
  slides: z.array(ClientSlide),
  schedules: z.array(ClientSchedule),
}).meta({ id: "ClientContent" });
export type ClientContent = z.infer<typeof ClientContent>;

export const ClientContentListQuery = PageQuery.extend({
  brandId: EntityId.optional(),
  state: ClientContentState.optional(),
});
export type ClientContentListQuery = z.input<typeof ClientContentListQuery>;

export const ClientContentList = pageOf(ClientContentSummary, "ClientContentList");
export type ClientContentList = z.infer<typeof ClientContentList>;

// --- feedback ------------------------------------------------------------------------------------

export const CLIENT_FEEDBACK_MAX = 2_000;

const FeedbackBody = z.string().trim().min(1).max(CLIENT_FEEDBACK_MAX);

/** A note pinned on a slide: `x`, `y` are fractions of the slide (0–1). All three or none. */
const Pin = {
  slideIndex: z
    .number()
    .int()
    .min(0)
    .max(SLIDE_LIMITS.carousel.max - 1)
    .optional(),
  x: z.number().min(0).max(1).optional(),
  y: z.number().min(0).max(1).optional(),
};

const pinComplete = (v: { slideIndex?: number; x?: number; y?: number }) =>
  (v.x === undefined) === (v.y === undefined) && (v.x === undefined || v.slideIndex !== undefined);

export const ClientFeedbackCreate = z
  .object({ body: FeedbackBody, ...Pin })
  .strict()
  .refine(pinComplete, "x and y go together, with slideIndex")
  .meta({ id: "ClientFeedbackCreate" });
export type ClientFeedbackCreate = z.input<typeof ClientFeedbackCreate>;

export const ClientApprove = z
  .object({
    /** The `contentHash` the customer looked at; another one answers 409 `hash_mismatch`. */
    contentHash: ContentHash,
    comment: FeedbackBody.optional(),
  })
  .strict()
  .meta({ id: "ClientApprove" });
export type ClientApprove = z.input<typeof ClientApprove>;

export const ClientFeedback = z
  .object({
    id: EntityId,
    contentId: EntityId,
    /** The version the note was written on (null: unknown / deleted). */
    version: z.number().int().min(1).nullable(),
    author: z.object({ kind: ClientFeedbackAuthor, name: z.string() }),
    kind: ClientFeedbackKind,
    body: z.string(),
    slideIndex: z.number().int().nullable(),
    x: z.number().nullable(),
    y: z.number().nullable(),
    /** Written by the account asking. */
    mine: z.boolean(),
    createdAt: Timestamp,
  })
  .meta({ id: "ClientFeedback" });
export type ClientFeedback = z.infer<typeof ClientFeedback>;

export const ClientFeedbackList = z
  .object({ items: z.array(ClientFeedback) })
  .meta({ id: "ClientFeedbackList" });
export type ClientFeedbackList = z.infer<typeof ClientFeedbackList>;

// --- calendar ------------------------------------------------------------------------------------

/** Longest window one calendar request covers. */
export const CLIENT_CALENDAR_MAX_DAYS = 120;

export const ClientCalendarQuery = z
  .object({
    brandId: EntityId.optional(),
    /** Default: 30 days ago. */
    from: Timestamp.optional(),
    /** Default: 60 days ahead. */
    to: Timestamp.optional(),
  })
  .meta({ id: "ClientCalendarQuery" });
export type ClientCalendarQuery = z.input<typeof ClientCalendarQuery>;

export const ClientCalendarItem = z
  .object({
    contentId: EntityId,
    brandId: EntityId,
    type: ContentType,
    title: z.string().nullable(),
    platform: Platform,
    scheduledAt: Timestamp,
    status: z.enum(["scheduled", "published"]),
    coverAssetId: EntityId.nullable(),
  })
  .meta({ id: "ClientCalendarItem" });
export type ClientCalendarItem = z.infer<typeof ClientCalendarItem>;

export const ClientCalendar = z
  .object({ from: Timestamp, to: Timestamp, items: z.array(ClientCalendarItem) })
  .meta({ id: "ClientCalendar" });
export type ClientCalendar = z.infer<typeof ClientCalendar>;

// --- results -------------------------------------------------------------------------------------

export const ClientPerformanceQuery = z.object({
  brandId: EntityId.optional(),
  days: z.coerce.number().int().min(7).max(365).default(30),
});
export type ClientPerformanceQuery = z.input<typeof ClientPerformanceQuery>;

export const ClientMetrics = z
  .object({
    reach: z.number().nullable(),
    views: z.number().nullable(),
    likes: z.number().nullable(),
    comments: z.number().nullable(),
    saves: z.number().nullable(),
    shares: z.number().nullable(),
  })
  .meta({ id: "ClientMetrics" });
export type ClientMetrics = z.infer<typeof ClientMetrics>;

export const ClientPerformance = z
  .object({
    from: Timestamp,
    to: Timestamp,
    /** Published posts in the window (every published post of the brands, shared or not). */
    posts: z.number().int().min(0),
    /** Sums over those posts (null: no post reported that number). */
    totals: ClientMetrics,
    /** Best posts by interactions; only posts the owner sent the customer are listed. */
    top: z.array(
      z.object({
        contentId: EntityId,
        type: ContentType,
        title: z.string().nullable(),
        platform: Platform,
        publishedAt: Timestamp.nullable(),
        permalink: z.string().nullable(),
        coverAssetId: EntityId.nullable(),
        metrics: ClientMetrics,
      }),
    ),
  })
  .meta({ id: "ClientPerformance" });
export type ClientPerformance = z.infer<typeof ClientPerformance>;

// --- uploads -------------------------------------------------------------------------------------

export const CLIENT_UPLOAD_NOTE_MAX = 1_000;

export const ClientUpload = z
  .object({
    /** The asset id (`GET /api/client/media/{id}`). */
    id: EntityId,
    brandId: EntityId,
    kind: z.enum(["image", "video", "audio", "document"]),
    mimeType: z.string(),
    bytes: z.number().int().min(0),
    originalFilename: z.string().nullable(),
    note: z.string(),
    /** Uploaded by the account asking (others: another account of the same brand). */
    mine: z.boolean(),
    createdAt: Timestamp,
  })
  .meta({ id: "ClientUpload" });
export type ClientUpload = z.infer<typeof ClientUpload>;

export const ClientUploadListQuery = PageQuery.extend({ brandId: EntityId.optional() });
export type ClientUploadListQuery = z.input<typeof ClientUploadListQuery>;

export const ClientUploadList = pageOf(ClientUpload, "ClientUploadList");
export type ClientUploadList = z.infer<typeof ClientUploadList>;

/** The text fields of `POST /api/client/uploads` (besides `file`). */
export const ClientUploadFields = z.object({
  brandId: EntityId,
  note: z.string().trim().max(CLIENT_UPLOAD_NOTE_MAX).default(""),
});
export type ClientUploadFields = z.input<typeof ClientUploadFields>;

// --- owner side ----------------------------------------------------------------------------------

export const ClientShareCreate = z
  .object({
    mode: ClientShareMode.default("approval"),
    /** The title the customer sees (the internal title never goes out). */
    title: z.string().trim().min(1).max(200).optional(),
    /** A note to the customer. */
    message: z.string().trim().max(CLIENT_FEEDBACK_MAX).optional(),
  })
  .strict()
  .meta({ id: "ClientShareCreate" });
export type ClientShareCreate = z.input<typeof ClientShareCreate>;

export const ClientShareStatus = z
  .object({
    contentId: EntityId,
    brandId: EntityId,
    versionId: EntityId,
    version: z.number().int().min(1),
    contentHash: ContentHash,
    mode: ClientShareMode,
    state: ClientShareState,
    title: z.string().nullable(),
    message: z.string().nullable(),
    sharedAt: Timestamp,
    sharedBy: z.string().nullable(),
    decidedAt: Timestamp.nullable(),
    /** The customer account that decided (its name at the time of reading). */
    decidedBy: z.string().nullable(),
    /** The post has a newer version than the one sent: send it again for a new decision. */
    stale: z.boolean(),
    /** `agency`: a verbal approval recorded by the agency; `client`: the customer decided. */
    decisionSource: ClientDecisionSource.nullable(),
    /** The agency's note with a verbal approval ("telefonda onayladı"). */
    decisionNote: z.string().nullable(),
    /** false: a verbal approval on a post never sent (the customers do not see it yet). */
    visible: z.boolean(),
  })
  .meta({ id: "ClientShareStatus" });
export type ClientShareStatus = z.infer<typeof ClientShareStatus>;

export const CLIENT_VERBAL_NOTE_MAX = 500;

/**
 * `POST /api/contents/{id}/client-share/verbal-approval`: the customer approved the post's
 * current version by phone / in person; the agency records it ("Müşteri onayladı (sözlü)").
 */
export const ClientVerbalApproval = z
  .object({
    /** A short note ("telefonda onayladı"). */
    note: z.string().trim().max(CLIENT_VERBAL_NOTE_MAX).optional(),
  })
  .strict()
  .meta({ id: "ClientVerbalApproval" });
export type ClientVerbalApproval = z.input<typeof ClientVerbalApproval>;

export const ClientFeedbackInboxQuery = PageQuery.extend({
  brandId: EntityId.optional(),
  contentId: EntityId.optional(),
});
export type ClientFeedbackInboxQuery = z.input<typeof ClientFeedbackInboxQuery>;

export const ClientFeedbackPage = pageOf(ClientFeedback, "ClientFeedbackPage");
export type ClientFeedbackPage = z.infer<typeof ClientFeedbackPage>;

// --- account -------------------------------------------------------------------------------------

/**
 * `POST /api/auth/account/delete`: the signed-in account deletes itself (App Store, KVKK), with its
 * sessions, invites and brand links. Needs the current password. The last owner cannot.
 */
export const AccountDeleteRequest = z
  .object({ password: z.string().min(1).max(AUTH_PASSWORD_MAX) })
  .strict()
  .meta({ id: "AccountDeleteRequest" });
export type AccountDeleteRequest = z.input<typeof AccountDeleteRequest>;
