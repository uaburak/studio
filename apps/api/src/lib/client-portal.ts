import {
  type ClientContent,
  type ClientContentState,
  type ClientContentSummary,
  type ClientFeedback,
  type ClientMetrics,
  type ClientSchedule,
  type ClientShareStatus,
  type ClientSlide,
  readReelVersionInfo,
} from "@studio/contract";
import { and, asc, eq, inArray, type SQL, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import {
  type clientFeedback,
  clientShares,
  contents,
  contentVersionSlides,
  contentVersions,
  schedules,
  users,
} from "../db/schema.ts";

/*
 * Mapping for the customer surface (Aşama 5): rows → the reduced client shapes of
 * @studio/contract `client-portal.ts`. Every function here receives rows that the caller already
 * selected inside the customer's brand scope (src/lib/client-scope.ts); nothing here widens it.
 */

type ContentRow = typeof contents.$inferSelect;
type ShareRow = typeof clientShares.$inferSelect;
type FeedbackRow = typeof clientFeedback.$inferSelect;

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

/** The customer-facing state (see `ClientContentState`); must match `clientStateCondition`. */
export function clientState(
  content: Pick<ContentRow, "status">,
  share: Pick<ShareRow, "mode" | "state">,
): ClientContentState {
  if (content.status === "published") return "published";
  if (content.status === "scheduled" || content.status === "publishing") return "scheduled";
  if (share.mode === "info") return "shared";
  if (share.state === "approved") return "approved";
  if (share.state === "changes_requested") return "changes_requested";
  return "awaiting_approval";
}

/** SQL twin of `clientState` (a list filter). */
export function clientStateCondition(state: ClientContentState): SQL {
  const notOut = sql`${contents.status} not in ('scheduled', 'publishing', 'published')`;
  switch (state) {
    case "published":
      return sql`${contents.status} = 'published'`;
    case "scheduled":
      return sql`${contents.status} in ('scheduled', 'publishing')`;
    case "shared":
      return sql`${notOut} and ${clientShares.mode} = 'info'`;
    case "approved":
      return sql`${notOut} and ${clientShares.mode} = 'approval' and ${clientShares.state} = 'approved'`;
    case "changes_requested":
      return sql`${notOut} and ${clientShares.mode} = 'approval' and ${clientShares.state} = 'changes_requested'`;
    case "awaiting_approval":
      return sql`${notOut} and ${clientShares.mode} = 'approval' and ${clientShares.state} = 'pending'`;
  }
}

type SlideRow = Pick<
  typeof contentVersionSlides.$inferSelect,
  "versionId" | "position" | "html" | "width" | "height" | "renderedAssetId"
>;

/** A slide as the customer sees it: its render, and a reel's video. */
export function toClientSlide(row: SlideRow): ClientSlide {
  const reel = row.html.includes("data-video-asset-id") ? readReelVersionInfo(row.html) : null;
  return {
    index: row.position,
    width: row.width,
    height: row.height,
    imageAssetId: row.renderedAssetId ?? reel?.coverAssetId ?? null,
    videoAssetId: reel?.videoAssetId ?? null,
  };
}

/** The cover of a version: its first slide's render (a reel's cover). */
function coverOf(slide: SlideRow | undefined): string | null {
  if (!slide) return null;
  const reel = slide.html.includes("data-cover-asset-id") ? readReelVersionInfo(slide.html) : null;
  return reel?.coverAssetId ?? slide.renderedAssetId ?? null;
}

const slideColumns = {
  versionId: contentVersionSlides.versionId,
  position: contentVersionSlides.position,
  html: contentVersionSlides.html,
  width: contentVersionSlides.width,
  height: contentVersionSlides.height,
  renderedAssetId: contentVersionSlides.renderedAssetId,
};

/** The first slide of each version (covers), keyed by version id. */
export async function firstSlides(db: Db, versionIds: string[]): Promise<Map<string, SlideRow>> {
  const out = new Map<string, SlideRow>();
  const unique = [...new Set(versionIds)];
  if (unique.length === 0) return out;
  const rows = await db
    .select(slideColumns)
    .from(contentVersionSlides)
    .where(
      and(inArray(contentVersionSlides.versionId, unique), eq(contentVersionSlides.position, 0)),
    );
  for (const r of rows) out.set(r.versionId, r);
  return out;
}

export async function coversOf(db: Db, versionIds: string[]): Promise<Map<string, string | null>> {
  const slides = await firstSlides(db, versionIds);
  return new Map([...slides].map(([id, s]) => [id, coverOf(s)]));
}

/** Every slide of a version, in order. */
export async function slidesOf(db: Db, versionId: string): Promise<ClientSlide[]> {
  const rows = await db
    .select(slideColumns)
    .from(contentVersionSlides)
    .where(eq(contentVersionSlides.versionId, versionId))
    .orderBy(asc(contentVersionSlides.position));
  return rows.map(toClientSlide);
}

/** The customer-visible schedules (pending, publishing, published) of posts, by post id. */
export async function visibleSchedules(
  db: Db,
  contentIds: string[],
): Promise<Map<string, ClientSchedule[]>> {
  const out = new Map<string, ClientSchedule[]>();
  if (contentIds.length === 0) return out;
  const rows = await db
    .select({
      contentId: schedules.contentId,
      platform: schedules.platform,
      scheduledAt: schedules.scheduledAt,
      status: schedules.status,
      publishedAt: schedules.publishedAt,
      permalink: schedules.permalink,
    })
    .from(schedules)
    .where(
      and(
        inArray(schedules.contentId, contentIds),
        inArray(schedules.status, ["pending", "publishing", "published"]),
      ),
    )
    .orderBy(asc(schedules.scheduledAt), asc(schedules.id));
  for (const r of rows) {
    const list = out.get(r.contentId) ?? [];
    list.push({
      platform: r.platform,
      scheduledAt: r.scheduledAt.toISOString(),
      status: r.status === "published" ? "published" : "scheduled",
      publishedAt: r.status === "published" ? iso(r.publishedAt) : null,
      permalink: r.status === "published" ? r.permalink : null,
    });
    out.set(r.contentId, list);
  }
  return out;
}

export interface VisibleRow {
  content: ContentRow;
  share: ShareRow;
  version: { version: number; slideCount: number };
}

/** Summaries of visible posts (three queries for the whole page). */
export async function toClientSummaries(
  db: Db,
  rows: VisibleRow[],
): Promise<ClientContentSummary[]> {
  const [covers, scheduleMap] = await Promise.all([
    coversOf(
      db,
      rows.map((r) => r.share.versionId),
    ),
    visibleSchedules(
      db,
      rows.map((r) => r.content.id),
    ),
  ]);
  return rows.map((r) => summary(r, covers.get(r.share.versionId) ?? null, scheduleMap));
}

function summary(
  r: VisibleRow,
  cover: string | null,
  scheduleMap: Map<string, ClientSchedule[]>,
): ClientContentSummary {
  const list = scheduleMap.get(r.content.id) ?? [];
  const next = list.find((s) => s.status === "scheduled");
  const published = list
    .filter((s) => s.publishedAt)
    .map((s) => s.publishedAt as string)
    .sort()
    .at(-1);
  return {
    id: r.content.id,
    brandId: r.content.brandId,
    type: r.content.type,
    title: r.share.title,
    caption: r.content.caption,
    state: clientState(r.content, r.share),
    mode: r.share.mode,
    version: r.version.version,
    contentHash: r.share.contentHash,
    slideCount: r.version.slideCount,
    coverAssetId: cover,
    sharedAt: r.share.sharedAt.toISOString(),
    decidedAt: iso(r.share.decidedAt),
    scheduledAt: next?.scheduledAt ?? null,
    publishedAt: published ?? null,
  };
}

/** The version row behind a share (number and slide count). */
export async function shareVersion(db: Db, versionId: string) {
  const row = await db.query.contentVersions.findFirst({
    columns: { version: true, slideCount: true },
    where: eq(contentVersions.id, versionId),
  });
  return row ?? { version: 1, slideCount: 1 };
}

/** One visible post in full: the shared version's slides and its schedules. */
export async function toClientContent(
  db: Db,
  content: ContentRow,
  share: ShareRow,
): Promise<ClientContent> {
  const version = await shareVersion(db, share.versionId);
  const [slides, scheduleMap] = await Promise.all([
    slidesOf(db, share.versionId),
    visibleSchedules(db, [content.id]),
  ]);
  const cover = slides[0] ? (slides[0].imageAssetId ?? null) : null;
  return {
    ...summary({ content, share, version }, cover, scheduleMap),
    message: share.message,
    slides,
    schedules: scheduleMap.get(content.id) ?? [],
  };
}

/** Feedback rows with their version numbers, oldest first or as ordered by the caller. */
export async function toClientFeedback(
  db: Db,
  rows: FeedbackRow[],
  viewerUserId: string | null,
): Promise<ClientFeedback[]> {
  const versionIds = [...new Set(rows.map((r) => r.versionId).filter((v): v is string => !!v))];
  const versions = versionIds.length
    ? await db
        .select({ id: contentVersions.id, version: contentVersions.version })
        .from(contentVersions)
        .where(inArray(contentVersions.id, versionIds))
    : [];
  const byId = new Map(versions.map((v) => [v.id, v.version]));
  return rows.map((r) => ({
    id: r.id,
    contentId: r.contentId,
    version: r.versionId ? (byId.get(r.versionId) ?? null) : null,
    author: { kind: r.authorKind, name: r.authorName },
    kind: r.kind,
    body: r.body,
    slideIndex: r.slideIndex,
    x: r.x,
    y: r.y,
    mine: viewerUserId !== null && r.userId === viewerUserId,
    createdAt: r.createdAt.toISOString(),
  }));
}

/** The owner's view of a share. */
export async function toShareStatus(
  db: Db,
  share: ShareRow,
  currentVersionId: string | null,
): Promise<ClientShareStatus> {
  const [version, decider] = await Promise.all([
    shareVersion(db, share.versionId),
    share.decidedBy
      ? db.query.users.findFirst({ columns: { name: true }, where: eq(users.id, share.decidedBy) })
      : Promise.resolve(undefined),
  ]);
  return {
    contentId: share.contentId,
    brandId: share.brandId,
    versionId: share.versionId,
    version: version.version,
    contentHash: share.contentHash,
    mode: share.mode,
    state: share.state,
    title: share.title,
    message: share.message,
    sharedAt: share.sharedAt.toISOString(),
    sharedBy: share.sharedBy,
    decidedAt: iso(share.decidedAt),
    decidedBy: decider?.name ?? null,
    stale: currentVersionId !== null && currentVersionId !== share.versionId,
  };
}

/** The metrics a customer sees, from a stored `InsightMetrics` JSON. */
export function clientMetrics(m: Record<string, number> | null | undefined): ClientMetrics {
  const pick = (k: string) => (typeof m?.[k] === "number" ? (m[k] as number) : null);
  return {
    reach: pick("reach"),
    views: pick("views"),
    likes: pick("likes"),
    comments: pick("comments"),
    saves: pick("saves"),
    shares: pick("shares"),
  };
}

/** Interactions of a post for ranking (the platform's own number, else the sum of the parts). */
export function interactionsOf(m: Record<string, number> | null | undefined): number {
  if (typeof m?.interactions === "number") return m.interactions;
  return ["likes", "comments", "saves", "shares"].reduce(
    (sum, k) => sum + (typeof m?.[k] === "number" ? (m[k] as number) : 0),
    0,
  );
}
