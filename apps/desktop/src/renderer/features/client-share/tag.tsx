// The customer's decision as small coloured labels: on a profile tile (solid pills legible on any
// picture, bottom right) and in the opened post's title bar (a chip that opens the customer
// notes). Approved green, waiting orange, changes red, info neutral, "Yeni sürüm müşteriye
// gitmedi" yellow; the unanswered customer notes as a count.
import type { Content, ContentClientShare } from "@studio/contract";
import { cn, TagPill } from "../../components/ui/controls.tsx";
import { useJobsSnapshot } from "../../state/studio.tsx";
import { isActiveJob } from "../posts/board.ts";
import { useContent } from "../posts/data.ts";
import {
  clientShareLabel,
  notesBadge,
  type ShareTone,
  staleLabel,
  tileShareLabel,
} from "./model.ts";
import { useClientShareStore } from "./store.ts";

const TILE_PILL: Record<ShareTone, string> = {
  success: "bg-success/90 text-white",
  accent: "bg-accent/90 text-white",
  danger: "bg-danger/90 text-white",
  neutral: "bg-black/60 text-white",
  warning: "bg-warning/90 text-black",
};

const PILL =
  "flex h-5 max-w-full min-w-0 items-center rounded-full px-2 text-[11px] leading-none font-semibold whitespace-nowrap shadow-[0_1px_2px_rgb(0_0_0/0.25)]";

/** The tile's customer labels (nothing for a post the customers only see automatically). */
export function ClientShareTilePills({ share }: { share: ContentClientShare | null | undefined }) {
  const label = tileShareLabel(share);
  const stale = staleLabel(share);
  const notes = notesBadge(share);
  if (!label && !stale && !notes) return null;
  return (
    <span
      data-client-share=""
      className="pointer-events-none absolute right-2 bottom-2 flex max-w-[calc(100%-16px)] flex-col items-end gap-1"
    >
      {label && (
        <span data-client-share-label={label.tone} className={cn(PILL, TILE_PILL[label.tone])}>
          <span className="truncate">
            {label.text}
            {notes ? ` · ${notes}` : ""}
          </span>
        </span>
      )}
      {!label && notes && (
        <span className={cn(PILL, TILE_PILL.neutral)}>
          <span className="truncate">{notes}</span>
        </span>
      )}
      {stale && (
        <span data-client-share-label="stale" className={cn(PILL, TILE_PILL.warning)}>
          <span className="truncate">{stale.text}</span>
        </span>
      )}
    </span>
  );
}

/**
 * The opened post's customer chip: the decision (and "Yeni sürüm müşteriye gitmedi"), a click
 * opens the customer notes with "Müşteriye (tekrar) gönder", "Sözlü onay kaydet", "Geri çek".
 * Reads the fresh post (the list nudges refresh it); nothing when never sent.
 */
export function ClientShareChip({ content }: { content: Content }) {
  const fresh = useContent(content.id).data;
  const post = fresh?.id === content.id ? { ...content, ...fresh } : content;
  const share = post.clientShare;
  const label = clientShareLabel(share);
  if (!label) return null;
  const stale = staleLabel(share);
  const notes = notesBadge(share);
  return (
    <button
      type="button"
      className="no-drag flex shrink-0 items-center gap-1 rounded-full"
      title="Müşteri notları ve işlemleri"
      onClick={() => useClientShareStore.getState().showNotes(post)}
    >
      <TagPill tone={label.tone}>{label.text}</TagPill>
      {stale && <TagPill tone="warning">{stale.text}</TagPill>}
      {notes && <TagPill tone="danger">{notes}</TagPill>}
    </button>
  );
}

/** A generation or render of the post is running (its send waits until it is done). */
export function useContentGenerating(contentId: string): boolean {
  const { jobs } = useJobsSnapshot();
  return jobs.some(
    (j) =>
      j.contentId === contentId &&
      (j.type === "content.generate" || j.type === "content.render") &&
      isActiveJob(j),
  );
}
