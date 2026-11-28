// The customer app's data adapter: the customer's reduced shapes (client-portal.ts) turned into
// the owner's view models, so the very same components draw them (the Profil's tiles with their
// state labels and the image viewer: features/posts post-card.tsx, post-lightbox.ts). Nothing
// here asks the API; pictures come from the customer's own media routes (lib/api.ts
// setAssetSource("client")). Pure (tested).
//
//   ClientContentSummary / ClientContent ─► PostCard { content, version, stateOverride, stateText }
//   ClientContentState                    ─► PostState (pill colour) + the customer's own words
//   ClientCalendarItem                    ─► CalendarDay groups (day → posts)
import type {
  ClientCalendarItem,
  ClientContent,
  ClientContentState,
  ClientContentSummary,
  ClientFeedback,
  Content,
  ContentStatus,
  ContentVersion,
  Slide,
} from "@studio/contract";
import type { PostCard, PostState } from "../posts/board.ts";

/** The state each customer state is drawn as (its pill colour) and the words on it. */
export const CLIENT_STATE: Record<
  ClientContentState,
  { state: PostState; status: ContentStatus; label: string }
> = {
  awaiting_approval: { state: "ready", status: "in_review", label: "Onay bekliyor" },
  changes_requested: { state: "imageNeeded", status: "draft", label: "Revize istendi" },
  approved: { state: "approved", status: "approved", label: "Onaylandı" },
  shared: { state: "draft", status: "draft", label: "Bilgi için" },
  scheduled: { state: "scheduled", status: "scheduled", label: "Zamanlandı" },
  published: { state: "published", status: "published", label: "Yayında" },
};

/** Default slide size when only the summary is known (Instagram's 4:5 post). */
const SUMMARY_SLIDE = { width: 1080, height: 1350 };

function slidesOf(item: ClientContentSummary | ClientContent): Slide[] {
  if ("slides" in item && item.slides.length > 0) {
    return [...item.slides]
      .sort((a, b) => a.index - b.index)
      .map((s) => ({
        html: "",
        width: s.width,
        height: s.height,
        // A reel's tile and viewer show its cover; the video plays in the detail.
        renderedAssetId: s.imageAssetId,
      }));
  }
  // A summary knows its cover only; the detail (`content(id)`) brings every slide.
  return Array.from({ length: Math.max(1, item.slideCount) }, (_, i) => ({
    html: "",
    ...(item.type === "reel" || item.type === "story"
      ? { width: 1080, height: 1920 }
      : SUMMARY_SLIDE),
    renderedAssetId: i === 0 ? item.coverAssetId : null,
  }));
}

/** The customer's post as the owner's card (same tiles, same viewer). */
export function clientCard(item: ClientContentSummary | ClientContent): PostCard {
  const look = CLIENT_STATE[item.state];
  const versionId = `${item.id}-v${item.version}`;
  const at = item.sharedAt;
  const slides = slidesOf(item);
  const content: Content = {
    id: item.id,
    brandId: item.brandId,
    type: item.type,
    // The title the agency gave the customer (never the internal one).
    title: item.title ?? "Post",
    brief: "",
    status: look.status,
    targetPlatforms: [],
    caption: item.caption,
    currentVersion: { id: versionId, version: item.version, contentHash: item.contentHash },
    approval: null,
    createdAt: at,
    updatedAt: item.decidedAt ?? at,
  };
  const version: ContentVersion = {
    id: versionId,
    contentId: item.id,
    version: item.version,
    origin: "generated",
    contentHash: item.contentHash,
    slideCount: item.slideCount,
    note: null,
    jobId: null,
    createdAt: at,
    updatedAt: at,
    slides,
  };
  return {
    id: item.id,
    content,
    version,
    planItem: null,
    schedule: null,
    job: null,
    stateOverride: look.state,
    stateText: stateLabel(item),
  };
}

/** The words on a post's label: an approval the agency recorded verbally says so. */
export function stateLabel(item: Pick<ClientContentSummary, "state" | "decisionSource">): string {
  if (item.state === "approved" && item.decisionSource === "agency") return "Onaylandı (sözlü)";
  return CLIENT_STATE[item.state].label;
}

/**
 * Posts that wait for the customer's word: sent for approval, not decided yet (the server's
 * `awaiting_approval`: posts sent for information, shown automatically, scheduled or published
 * never wait).
 */
export function awaitingApproval(items: readonly ClientContentSummary[]): ClientContentSummary[] {
  return items.filter((i) => i.state === "awaiting_approval" && i.mode === "approval");
}

/** Posts the customer asked to change (a separate section of "Onay bekleyenler"). */
export function changesRequested(items: readonly ClientContentSummary[]): ClientContentSummary[] {
  return items.filter((i) => i.state === "changes_requested" && i.mode === "approval");
}

/** The agency recorded the customer's verbal approval (never shown as the customer's own). */
export function feedbackKindText(item: Pick<ClientFeedback, "kind" | "author">): string {
  if (item.kind === "approved") {
    return item.author.kind === "agency" ? "Ajans, sözlü onayı kaydetti" : "Onayladı";
  }
  return item.kind === "changes_requested" ? "Revize istedi" : "";
}

/** What the customer may do on a post: approve (with the hash shown), ask for changes, note. */
export function clientActions(item: Pick<ClientContentSummary, "state" | "mode">): {
  approve: boolean;
  revise: boolean;
  note: boolean;
} {
  const decidable =
    item.mode === "approval" &&
    (item.state === "awaiting_approval" || item.state === "changes_requested");
  // A note (to the agency, never to the AI) is always possible.
  return { approve: decidable, revise: decidable, note: true };
}

export interface CalendarDay {
  /** "2026-11-27" (Istanbul). */
  key: string;
  /** "27 Kasım Cuma" */
  label: string;
  items: ClientCalendarItem[];
}

const DAY_KEY = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Istanbul",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
const DAY_LABEL = new Intl.DateTimeFormat("tr-TR", {
  timeZone: "Europe/Istanbul",
  day: "numeric",
  month: "long",
  weekday: "long",
});
const TIME = new Intl.DateTimeFormat("tr-TR", {
  timeZone: "Europe/Istanbul",
  hour: "2-digit",
  minute: "2-digit",
});

export function clientTime(iso: string): string {
  return TIME.format(new Date(iso));
}

/** The calendar's posts grouped by day (Istanbul), in time order. */
export function calendarDays(items: readonly ClientCalendarItem[]): CalendarDay[] {
  const sorted = [...items].sort((a, b) => a.scheduledAt.localeCompare(b.scheduledAt));
  const days: CalendarDay[] = [];
  for (const item of sorted) {
    const date = new Date(item.scheduledAt);
    const key = DAY_KEY.format(date);
    const last = days.at(-1);
    if (last && last.key === key) last.items.push(item);
    else days.push({ key, label: DAY_LABEL.format(date), items: [item] });
  }
  return days;
}
