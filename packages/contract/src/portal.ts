/**
 * Customer portal mirror ("yansıtma", docs/MUSTERI-PANELI-PLANI.md §4, Faz 2).
 *
 * The Mac's worker pushes the smallest customer-facing subset of a brand to the cloud
 * publisher's `/v1/portal/*` routes (same Worker, same `PUBLISHER_TOKEN`). Everything that
 * crosses is listed here and nothing else does: no briefs / prompts, no brand profile or kit
 * contents, no tokens or account ids, no slide HTML or editor documents.
 *
 * - Brand headers (name, logo) are pushed for every brand so an admin can link customers.
 * - Plans and posts are pushed only for brands the cloud reports as `linked` (at least one
 *   customer); unlinking the last customer purges that brand's plans, posts and media.
 * - Every PUT is idempotent: the Mac sends a `hash` of the payload and compares it with the
 *   cloud's index, so an unchanged item is never sent again.
 * - Media are content-addressed per brand (`sha256`), JPEG only, uploaded after the item that
 *   declares them; the cloud lists what is still missing.
 */

import { z } from "zod";
import { EntityId, Platform, Timestamp } from "./common.ts";
import { ContentType } from "./content.ts";

export const PORTAL_MAX_MEDIA_BYTES = 8 * 1024 * 1024;
export const PORTAL_MAX_POST_MEDIA = 20;
export const PORTAL_MAX_PLAN_ITEMS = 60;
/** Longest plan item description that leaves the Mac (the item's opening line, trimmed). */
export const PORTAL_SUMMARY_MAX = 300;
/** Longest caption the cloud keeps (LinkedIn allows 3000; Instagram 2200). */
export const PORTAL_CAPTION_MAX = 3000;
/** Longest side of a mirrored image (px); the Mac shrinks larger renders. */
export const PORTAL_MEDIA_MAX_SIDE = 1080;

const Sha256 = z.string().regex(/^[0-9a-f]{64}$/, "expected a hex SHA-256");
const IsoDate = z.iso.date();

/** One mirrored image (JPEG), addressed by its SHA-256 inside the brand. */
export const PortalMedia = z
  .object({
    sha256: Sha256,
    mimeType: z.literal("image/jpeg"),
    bytes: z.number().int().min(1).max(PORTAL_MAX_MEDIA_BYTES),
    width: z.number().int().min(1).max(10_000),
    height: z.number().int().min(1).max(10_000),
  })
  .strict()
  .meta({ id: "PortalMedia" });
export type PortalMedia = z.infer<typeof PortalMedia>;

/** `PUT /v1/portal/brands/{brandId}`: the profile header the customer sees. */
export const PortalBrandSync = z
  .object({
    hash: Sha256,
    name: z.string().trim().min(1).max(120),
    logo: PortalMedia.nullable(),
  })
  .strict()
  .meta({ id: "PortalBrandSync" });
export type PortalBrandSync = z.infer<typeof PortalBrandSync>;

export const PortalPlanItemSync = z
  .object({
    id: EntityId,
    position: z.number().int().min(0),
    date: IsoDate.nullable(),
    platforms: z.array(Platform).max(3),
    contentType: ContentType,
    title: z.string().max(200),
    /** Short description: the item's planned opening line, never its production brief. */
    summary: z.string().max(PORTAL_SUMMARY_MAX).nullable(),
    /** The post made from this item, when it is mirrored too. */
    postId: EntityId.nullable(),
  })
  .strict();
export type PortalPlanItemSync = z.infer<typeof PortalPlanItemSync>;

/** `PUT /v1/portal/brands/{brandId}/plans/{planId}`: an accepted plan. */
export const PortalPlanSync = z
  .object({
    hash: Sha256,
    title: z.string().max(200),
    periodStart: IsoDate,
    periodEnd: IsoDate,
    items: z.array(PortalPlanItemSync).max(PORTAL_MAX_PLAN_ITEMS),
  })
  .strict()
  .meta({ id: "PortalPlanSync" });
export type PortalPlanSync = z.infer<typeof PortalPlanSync>;

/**
 * What the customer is told about a post. Drafts never leave the Mac; `failed` posts show as
 * `approved` (approved, not published yet).
 */
export const PortalPostStatus = z
  .enum(["in_review", "approved", "scheduled", "published"])
  .meta({ id: "PortalPostStatus" });
export type PortalPostStatus = z.infer<typeof PortalPostStatus>;

/** `PUT /v1/portal/brands/{brandId}/posts/{postId}`. */
export const PortalPostSync = z
  .object({
    hash: Sha256,
    type: ContentType,
    title: z.string().max(200),
    caption: z.string().max(PORTAL_CAPTION_MAX),
    status: PortalPostStatus,
    platforms: z.array(Platform).max(3),
    scheduledAt: Timestamp.nullable(),
    publishedAt: Timestamp.nullable(),
    permalink: z.string().url().max(2000).nullable(),
    planItemId: EntityId.nullable(),
    media: z.array(PortalMedia).max(PORTAL_MAX_POST_MEDIA),
  })
  .strict()
  .meta({ id: "PortalPostSync" });
export type PortalPostSync = z.infer<typeof PortalPostSync>;

/** Answer to a brand / post PUT: media the cloud does not hold yet (upload them next). */
export const PortalSyncResult = z
  .object({ missingMedia: z.array(Sha256) })
  .meta({ id: "PortalSyncResult" });
export type PortalSyncResult = z.infer<typeof PortalSyncResult>;

/** `GET /v1/portal/brands`. */
export const PortalBrandIndex = z
  .object({
    items: z.array(
      z.object({
        id: EntityId,
        hash: Sha256.nullable(),
        /** At least one customer sees this brand: only then are plans and posts mirrored. */
        linked: z.boolean(),
        missingMedia: z.array(Sha256),
      }),
    ),
  })
  .meta({ id: "PortalBrandIndex" });
export type PortalBrandIndex = z.infer<typeof PortalBrandIndex>;

/** `GET /v1/portal/brands/{brandId}/index`: what the cloud holds for a linked brand. */
export const PortalBrandContentIndex = z
  .object({
    plans: z.array(z.object({ id: EntityId, hash: Sha256 })),
    posts: z.array(z.object({ id: EntityId, hash: Sha256, missingMedia: z.array(Sha256) })),
  })
  .meta({ id: "PortalBrandContentIndex" });
export type PortalBrandContentIndex = z.infer<typeof PortalBrandContentIndex>;

/** Canonical JSON (sorted keys) used for the sync hash, so key order never forces a re-push. */
export function portalCanonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(portalCanonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${portalCanonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

// --- customer comments and revision requests (Faz 4) -----------------------------------------

export const PORTAL_COMMENT_MAX = 2000;
/** A customer may delete their own comment this long after writing it (no editing). */
export const PORTAL_COMMENT_DELETE_WINDOW_MS = 10 * 60_000;

export const PortalCommentKind = z.enum(["comment", "revision"]).meta({ id: "PortalCommentKind" });
export type PortalCommentKind = z.infer<typeof PortalCommentKind>;

export const PortalCommentStatus = z
  .enum(["open", "seen", "resolved"])
  .meta({ id: "PortalCommentStatus" });
export type PortalCommentStatus = z.infer<typeof PortalCommentStatus>;

/** Who wrote it: the customer, an admin on the web panel, or the Mac (Studio). */
export const PortalCommentAuthorKind = z
  .enum(["customer", "admin", "studio"])
  .meta({ id: "PortalCommentAuthorKind" });
export type PortalCommentAuthorKind = z.infer<typeof PortalCommentAuthorKind>;

/** A comment as the Mac pulls it (`GET /v1/portal/comments`). */
export const PortalComment = z
  .object({
    id: EntityId,
    brandId: EntityId,
    postId: EntityId,
    /** Replies are one level deep: the parent is always a top-level comment. */
    parentId: EntityId.nullable(),
    authorKind: PortalCommentAuthorKind,
    authorName: z.string().max(120),
    body: z.string().max(PORTAL_COMMENT_MAX),
    kind: PortalCommentKind,
    status: PortalCommentStatus,
    /** Deleted by its author: `body` is empty. */
    deleted: z.boolean(),
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .meta({ id: "PortalComment" });
export type PortalComment = z.infer<typeof PortalComment>;

/** `GET /v1/portal/comments?after=&limit=`: oldest change first; pass `nextCursor` as `after`. */
export const PortalCommentPage = z
  .object({ items: z.array(PortalComment), nextCursor: z.string().nullable() })
  .meta({ id: "PortalCommentPage" });
export type PortalCommentPage = z.infer<typeof PortalCommentPage>;

/** `POST /v1/portal/comments`: a reply written on the Mac (idempotent by `id`). */
export const PortalCommentReplySync = z
  .object({
    id: EntityId,
    parentId: EntityId,
    body: z.string().trim().min(1).max(PORTAL_COMMENT_MAX),
  })
  .strict()
  .meta({ id: "PortalCommentReplySync" });
export type PortalCommentReplySync = z.infer<typeof PortalCommentReplySync>;

/** `PUT /v1/portal/comments/{id}/status`: "Görüldü" / "Çözüldü" set on the Mac. */
export const PortalCommentStatusSync = z
  .object({ status: PortalCommentStatus })
  .strict()
  .meta({ id: "PortalCommentStatusSync" });
export type PortalCommentStatusSync = z.infer<typeof PortalCommentStatusSync>;

/** `POST /v1/portal/comments/ack`: the Mac stored these (sets `pulled_at`). */
export const PortalCommentAck = z
  .object({ ids: z.array(EntityId).max(500) })
  .strict()
  .meta({ id: "PortalCommentAck" });
export type PortalCommentAck = z.infer<typeof PortalCommentAck>;

// --- customer chat (Faz 5) ---------------------------------------------------------------------

/** `PUT /v1/portal/chat/config`: the Gemini key and model the Mac uses (sealed in the cloud). */
export const PortalChatConfigSync = z
  .object({
    /** null removes the key (the chat then answers with the contact card only). */
    geminiApiKey: z.string().trim().min(10).max(256).nullable(),
    /** A current Gemini Flash model id, from the Mac's resolved model table. */
    model: z
      .string()
      .trim()
      .regex(/^gemini-[a-z0-9.-]{1,60}$/, "expected a Gemini model id")
      .nullable(),
  })
  .strict()
  .meta({ id: "PortalChatConfigSync" });
export type PortalChatConfigSync = z.infer<typeof PortalChatConfigSync>;

/** `GET /v1/portal/chat/config`: never the key, only whether there is one and its fingerprint. */
export const PortalChatConfigState = z
  .object({
    hasKey: z.boolean(),
    /** First 16 hex of the key's SHA-256: the Mac re-sends only when its key changed. */
    fingerprint: z.string().nullable(),
    model: z.string().nullable(),
    updatedAt: Timestamp.nullable(),
  })
  .meta({ id: "PortalChatConfigState" });
export type PortalChatConfigState = z.infer<typeof PortalChatConfigState>;

/** One answered chat turn's usage (the Mac records it as "müşteri sohbeti" spend). */
export const PortalChatUsage = z
  .object({
    id: EntityId,
    brandId: EntityId,
    model: z.string(),
    inputTokens: z.number().int().min(0),
    outputTokens: z.number().int().min(0),
    occurredAt: Timestamp,
  })
  .meta({ id: "PortalChatUsage" });
export type PortalChatUsage = z.infer<typeof PortalChatUsage>;

/** `GET /v1/portal/chat/usage?after=`: oldest first; keep `cursor` for the next call. */
export const PortalChatUsagePage = z
  .object({
    items: z.array(PortalChatUsage),
    nextCursor: z.string().nullable(),
    cursor: z.string().nullable(),
  })
  .meta({ id: "PortalChatUsagePage" });
export type PortalChatUsagePage = z.infer<typeof PortalChatUsagePage>;
