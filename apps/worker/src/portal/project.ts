/**
 * What of a brand leaves the Mac for the customer portal (docs/MUSTERI-PANELI-PLANI.md §4).
 * Pure projections from the local API's objects to the contract's sync payloads; anything not
 * set here never reaches the cloud. In particular: plan item briefs (production prompts),
 * brand profile / kit contents, slide HTML, accounts and tokens stay on the Mac.
 */

import { createHash } from "node:crypto";
import {
  type Content,
  type Plan,
  PORTAL_CAPTION_MAX,
  PORTAL_SUMMARY_MAX,
  type PortalMedia,
  type PortalPlanSync,
  type PortalPostStatus,
  type PortalPostSync,
  portalCanonicalJson,
  type Schedule,
} from "@studio/contract";

export const portalHash = (payload: unknown) =>
  createHash("sha256").update(portalCanonicalJson(payload)).digest("hex");

/** Content statuses the customer sees; drafts stay on the Mac. */
export function portalPostStatus(status: Content["status"]): PortalPostStatus | null {
  switch (status) {
    case "in_review":
      return "in_review";
    case "approved":
    case "failed": // approved, not published (the customer is not shown publishing errors)
      return "approved";
    case "scheduled":
    case "publishing":
      return "scheduled";
    case "published":
      return "published";
    default:
      return null;
  }
}

/** A content item the customer may see. */
export const isPortalVisible = (c: Content) => !c.deletedAt && portalPostStatus(c.status) !== null;

const clip = (text: string, max: number) => (text.length > max ? text.slice(0, max) : text);

export function projectPlan(plan: Plan, visiblePostIds: ReadonlySet<string>): PortalPlanSync {
  const body = {
    title: clip(plan.title, 200),
    periodStart: plan.periodStart,
    periodEnd: plan.periodEnd,
    items: plan.items
      .filter((i) => i.status !== "skipped")
      .map((i) => ({
        id: i.id,
        position: i.position,
        date: i.date,
        platforms: i.platforms.slice(0, 3),
        contentType: i.contentType,
        title: clip(i.title, 200),
        // The planned opening line, never the brief (a production prompt).
        summary: i.hook ? clip(i.hook, PORTAL_SUMMARY_MAX) : null,
        postId: i.contentId && visiblePostIds.has(i.contentId) ? i.contentId : null,
      })),
  };
  return { hash: portalHash(body), ...body };
}

/** Schedule facts for one post: the next planned time, or when / where it was published. */
export function scheduleFacts(schedules: readonly Schedule[]) {
  const published = schedules
    .filter((s) => s.status === "published")
    .sort((a, b) => (a.publishedAt ?? a.scheduledAt).localeCompare(b.publishedAt ?? b.scheduledAt));
  const upcoming = schedules
    .filter((s) => s.status === "pending" || s.status === "publishing")
    .sort((a, b) => a.scheduledAt.localeCompare(b.scheduledAt));
  const first = published[0];
  return {
    scheduledAt: upcoming[0]?.scheduledAt ?? first?.scheduledAt ?? null,
    publishedAt: first ? (first.publishedAt ?? first.scheduledAt) : null,
    permalink: published.find((s) => s.permalink)?.permalink ?? null,
  };
}

const httpsUrl = (value: string | null) => {
  if (!value) return null;
  try {
    return new URL(value).protocol === "https:" ? value : null;
  } catch {
    return null;
  }
};

export function projectPost(
  content: Content,
  schedules: readonly Schedule[],
  planItemId: string | null,
  media: PortalMedia[],
): PortalPostSync | null {
  const status = portalPostStatus(content.status);
  if (!status || content.deletedAt) return null;
  const facts = scheduleFacts(schedules);
  const body = {
    type: content.type,
    title: clip(content.title, 200),
    caption: clip(content.caption, PORTAL_CAPTION_MAX),
    status,
    platforms: content.targetPlatforms.slice(0, 3),
    scheduledAt: facts.scheduledAt,
    publishedAt: facts.publishedAt,
    permalink: httpsUrl(facts.permalink),
    planItemId,
    media,
  };
  return { hash: portalHash(body), ...body };
}
