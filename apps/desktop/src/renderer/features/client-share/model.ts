// Sending posts to the brand's customers from the agency side (2026-11-29), as plain values
// (tested without views): the customer's decision as a small coloured label, why a post cannot
// be sent, which posts a bulk send takes, the menu entries of a post, and the warning the
// schedule / publish-now confirmations show for a post the customer has not approved. Nothing
// here blocks scheduling: a customer may approve verbally ("Sözlü onay kaydet").
//
//   Content.clientShare (the post list, no request per card) ─► label / stale / notes
//   POST   /api/contents/{id}/client-share                  { mode, title?, message? }
//   POST   /api/contents/{id}/client-share/verbal-approval  { note? }
//   DELETE /api/contents/{id}/client-share
import type { Content, ContentClientShare } from "@studio/contract";
import type { MenuEntry } from "../../components/ui/menu.tsx";

/** The label's colour: approved green, waiting orange, changes red, info neutral, stale yellow. */
export type ShareTone = "success" | "accent" | "danger" | "neutral" | "warning";

export interface ShareLabel {
  text: string;
  tone: ShareTone;
}

type Share = ContentClientShare;

/** The customer's decision in words ("Müşteri onayı bekliyor" …); null: never sent. */
export function clientShareLabel(share: Share | null | undefined): ShareLabel | null {
  if (!share) return null;
  if (share.state === "approved" && share.decisionSource === "agency") {
    return { text: "Müşteri onayladı (sözlü)", tone: "success" };
  }
  if (share.mode === "info") {
    return {
      text: share.automatic ? "Müşteri görüyor (otomatik)" : "Müşteriye bilgi için gönderildi",
      tone: "neutral",
    };
  }
  if (share.state === "approved") return { text: "Müşteri onayladı", tone: "success" };
  if (share.state === "changes_requested") return { text: "Müşteri revize istedi", tone: "danger" };
  return { text: "Müşteri onayı bekliyor", tone: "accent" };
}

/** What a tile shows: nothing for posts the customers only see automatically. */
export function tileShareLabel(share: Share | null | undefined): ShareLabel | null {
  if (!share || (share.automatic && share.mode === "info")) return null;
  return clientShareLabel(share);
}

/** The post has a newer version than the one the customers saw. */
export function staleLabel(share: Share | null | undefined): ShareLabel | null {
  if (!share?.stale || !share.visible || share.automatic) return null;
  return { text: "Yeni sürüm müşteriye gitmedi", tone: "warning" };
}

/** Customer notes after the agency's last note ("2 not"). */
export function notesBadge(share: Share | null | undefined): string | null {
  const n = share?.unansweredNotes ?? 0;
  return n > 0 ? `${n} not` : null;
}

/** Why the post cannot be sent to the customers now; null: it can. */
export function sendBlocker(
  content: Pick<Content, "currentVersion" | "deletedAt">,
  generating = false,
): string | null {
  if (content.deletedAt) return "Post silinmiş; önce geri al.";
  if (!content.currentVersion) return "Postun henüz bir sürümü yok; önce üret.";
  if (generating) return "Post üretiliyor; bitince gönderebilirsin.";
  return null;
}

/** "Müşteriye tekrar gönder": the customers saw an older version, or asked for changes. */
export function suggestsResend(share: Share | null | undefined): boolean {
  if (!share || share.automatic || !share.visible) return false;
  return share.stale || share.state === "changes_requested";
}

/** "Sözlü onay kaydet" applies: not yet approved by the customer on the current version. */
export function verbalApprovalAllowed(
  content: Pick<Content, "currentVersion" | "deletedAt" | "clientShare">,
): boolean {
  if (content.deletedAt || !content.currentVersion) return false;
  const share = content.clientShare;
  if (share?.state === "approved" && !share.stale) return false;
  return true;
}

export interface ClientShareMenuHandlers {
  send(): void;
  verbal(): void;
  withdraw(): void;
  notes(): void;
}

/** The customer entries of a post's menus (board tile, the opened post's "…"). */
export function clientShareMenuEntries(
  content: Pick<Content, "currentVersion" | "deletedAt" | "clientShare">,
  handlers: ClientShareMenuHandlers,
  generating = false,
): MenuEntry[] {
  const share = content.clientShare ?? null;
  const blocker = sendBlocker(content, generating);
  // Sent before (not automatically): sending again replaces the version and the decision.
  const resend = !!share && share.visible && !share.automatic;
  const entries: MenuEntry[] = [
    {
      id: "client-send",
      label: resend ? "Müşteriye tekrar gönder…" : "Müşteriye gönder…",
      disabled: !!blocker,
      ...(blocker ? { detail: blocker } : {}),
      onSelect: handlers.send,
    },
  ];
  if (verbalApprovalAllowed(content)) {
    entries.push({ id: "client-verbal", label: "Sözlü onay kaydet…", onSelect: handlers.verbal });
  }
  if (share) {
    const badge = notesBadge(share);
    entries.push({
      id: "client-notes",
      label: "Müşteri notları",
      ...(badge ? { detail: `${badge} bekliyor` } : {}),
      onSelect: handlers.notes,
    });
    if (!share.automatic) {
      entries.push({
        id: "client-withdraw",
        label: share.visible ? "Müşteriden geri çek…" : "Sözlü onay kaydını kaldır…",
        onSelect: handlers.withdraw,
      });
    }
  }
  return entries;
}

/** A post a bulk send leaves out, with the reason. */
export interface SkippedSend {
  id: string;
  title: string;
  reason: string;
}

/** Which picked posts a bulk "Müşteriye gönder" takes, and why the others are left out. */
export function bulkSendable<
  T extends { content: Pick<Content, "id" | "title" | "currentVersion" | "deletedAt"> },
>(cards: readonly T[], generating: (card: T) => boolean): { take: T[]; skip: SkippedSend[] } {
  const take: T[] = [];
  const skip: SkippedSend[] = [];
  for (const card of cards) {
    const reason = sendBlocker(card.content, generating(card));
    if (reason) skip.push({ id: card.content.id, title: card.content.title, reason });
    else take.push(card);
  }
  return { take, skip };
}

/**
 * The informational warning of a schedule / publish-now confirmation: posts sent for approval
 * that the customer has not approved or asked to change. Never a gate (verbal approvals exist).
 */
export function clientScheduleWarning(
  posts: readonly Pick<Content, "title" | "clientShare">[],
): string | null {
  const waiting: string[] = [];
  const changes: string[] = [];
  for (const post of posts) {
    const share = post.clientShare;
    if (share?.mode !== "approval" || !share.visible) continue;
    if (share.state === "pending") waiting.push(post.title);
    else if (share.state === "changes_requested") changes.push(post.title);
  }
  if (waiting.length + changes.length === 0) return null;
  if (posts.length === 1) {
    return changes.length > 0
      ? "Müşteri revize istedi; yine de devam edebilirsin."
      : "Müşteri henüz onaylamadı; yine de devam edebilirsin.";
  }
  const parts: string[] = [];
  if (waiting.length > 0) parts.push(`müşteri henüz onaylamadı: ${waiting.join(", ")}`);
  if (changes.length > 0) parts.push(`müşteri revize istedi: ${changes.join(", ")}`);
  const text = parts.join("; ");
  return `${text.charAt(0).toLocaleUpperCase("tr")}${text.slice(1)}. Yine de devam edebilirsin.`;
}

/** The toast / result line of a send. */
export function sentMessage(mode: "approval" | "info", count: number): string {
  const what = mode === "approval" ? "onay için" : "bilgi için";
  return count === 1
    ? `Müşteriye ${what} gönderildi.`
    : `${count} post müşteriye ${what} gönderildi.`;
}
