// Pure helpers of the comment inbox (N16): reply limits, action states and times in words, the
// post filter's options.
import {
  COMMENT_REPLY_MAX,
  COMMENTS_SYNC_MINUTES,
  type CommentAction,
  type CommentSummary,
  type CommentThread,
} from "@studio/contract";
import { ago } from "../performance/performance-model.ts";
import { failureText } from "../posts/failure.ts";

/** Characters a reply may have on the comment's platform. */
export function replyLimit(platform: string): number {
  return platform === "instagram" ? COMMENT_REPLY_MAX.instagram : COMMENT_REPLY_MAX.facebook;
}

const KIND_RUNNING: Record<CommentAction["kind"], string> = {
  reply: "Yanıt gönderiliyor…",
  hide: "Gizleniyor…",
  unhide: "Gösteriliyor…",
  delete: "Siliniyor…",
};

const KIND_PENDING: Record<CommentAction["kind"], string> = {
  reply: "Yanıt sırada; Mac'teki worker gönderecek.",
  hide: "Gizleme sırada.",
  unhide: "Gösterme sırada.",
  delete: "Silme sırada.",
};

const KIND_FAILED: Record<CommentAction["kind"], string> = {
  reply: "Yanıt gönderilemedi",
  hide: "Gizlenemedi",
  unhide: "Gösterilemedi",
  delete: "Silinemedi",
};

/** An unfinished (or failed) action in words; `failed` gets "Yeniden dene". */
export function actionText(action: CommentAction): { text: string; failed: boolean } {
  if (action.status === "failed")
    return {
      text: `${KIND_FAILED[action.kind]}${action.error ? `: ${failureText(action.error).text}` : "."}`,
      failed: true,
    };
  return {
    text: action.status === "pending" ? KIND_PENDING[action.kind] : KIND_RUNNING[action.kind],
    failed: false,
  };
}

/** Someone else's comment in the thread that is not read yet. */
export function threadUnreadIds(thread: CommentThread): string[] {
  return [thread, ...thread.replies]
    .filter((c) => !c.own && c.readAt === null && c.deletedAt === null)
    .map((c) => c.id);
}

/**
 * Posts to filter by: built from `summary.contents` first (so active filters never drop posts from
 * the `<select>`), supplemented with loaded `threads` and an optional fallback for `selectedContentId`.
 */
export function postOptions(
  threads: readonly CommentThread[],
  summary?: CommentSummary | null,
  selectedContentId?: string | null,
  knownTitles?: ReadonlyMap<string, string>,
): { contentId: string; title: string; unread: number }[] {
  const titles = new Map<string, string>(knownTitles);
  for (const t of threads) {
    if (t.contentId && t.contentTitle && !titles.has(t.contentId)) {
      titles.set(t.contentId, t.contentTitle);
    }
  }
  const out = new Map<string, { contentId: string; title: string; unread: number }>();
  for (const c of summary?.contents ?? []) {
    if (!c.contentId || out.has(c.contentId)) continue;
    const summaryTitle = (c as { title?: string | null }).title;
    out.set(c.contentId, {
      contentId: c.contentId,
      title: summaryTitle || titles.get(c.contentId) || "Post",
      unread: c.unread,
    });
  }
  for (const t of threads) {
    if (!t.contentId) continue;
    const existing = out.get(t.contentId);
    if (existing) {
      if (existing.title === "Post" && t.contentTitle) existing.title = t.contentTitle;
      continue;
    }
    out.set(t.contentId, {
      contentId: t.contentId,
      title: t.contentTitle ?? titles.get(t.contentId) ?? "Post",
      unread: 0,
    });
  }
  if (selectedContentId && !out.has(selectedContentId)) {
    out.set(selectedContentId, {
      contentId: selectedContentId,
      title: titles.get(selectedContentId) ?? "Seçili post",
      unread: 0,
    });
  }
  return [...out.values()];
}

/** "Son okuma: 5 dk önce · Mac açıkken 15 dakikada bir okunur." */
export function syncLine(
  summary: CommentSummary | null | undefined,
  now: Date = new Date(),
): string {
  const last = summary?.lastSyncAt
    ? `Son okuma: ${ago(summary.lastSyncAt, now)}`
    : "Yorumlar henüz okunmadı";
  return `${last} · Mac açıkken ${COMMENTS_SYNC_MINUTES} dakikada bir okunur.`;
}

/** A comment's time: "5 dk önce" up to a day, then "12 Kas 14:05". */
export function commentTime(iso: string, now: Date = new Date()): string {
  const ms = now.getTime() - Date.parse(iso);
  if (ms < 24 * 3_600_000) return ago(iso, now);
  return new Date(iso).toLocaleString("tr-TR", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}
