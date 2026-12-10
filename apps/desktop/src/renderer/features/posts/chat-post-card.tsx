// A post the agent referred to in a reply (`content_ref`): title, status and the note on one
// row, the rendered slides under it, and — while its design job waits, runs or is stuck — that
// job's live state ("Devam ediyor" / "Sırada bekliyor" / "Takıldı" with "Yeniden dene"). The
// title opens the post; a slide opens the chat's image viewer over every post image of the
// conversation (features/posts/chat-post-lightbox.ts), else the post.
import { isTerminalJobStatus } from "@studio/contract";
import { useContext } from "react";
import { FollowLine, usePostJob } from "../../components/chat/job-follow.tsx";
import { cn, Spinner } from "../../components/ui/controls.tsx";
import { IconChevronRight, IconGrid, IconWarning } from "../../components/ui/icons.tsx";
import { MeshGradient } from "../../components/ui/mesh-gradient.tsx";
import { Card } from "../../components/ui/popover.tsx";
import { decodeOnHover } from "../../lib/image-decode.ts";
import { postWorking } from "../../lib/job-follow.ts";
import { thumbUrl } from "../../lib/thumbnail.ts";
import { useJobsSnapshot } from "../../state/studio.tsx";
import { cardState, type PostCard, STATE_LABEL } from "./board.ts";
import { ChatPostLightboxContext, postThumbId } from "./chat-post-lightbox.ts";
import { useContent, useVersion } from "./data.ts";
import { viewerUrl } from "./post-lightbox.ts";
import { coverAssetId, PostMedia, pictureLoading } from "./post-media.tsx";
import { openPostDetail } from "./store.ts";

export const CHAT_MAX_SLIDES = 6;

export function ChatPostCard({
  contentId,
  version: refVersion,
  note,
  cardKey,
}: {
  contentId: string;
  /** Version the reply referred to (named; the card shows the current version). */
  version?: number | null;
  note: string | null;
  /** The card's unique key in the transcript (message + block): the viewer finds its slides. */
  cardKey?: string;
}) {
  const content = useContent(contentId);
  const job = usePostJob(contentId, false);
  const { presence, jobs } = useJobsSnapshot();
  // Being made (its design, its picture, the placing, the checks): the soft drifting gradient
  // over what there is so far, until every job of the post ended.
  const working = postWorking(jobs, contentId);
  const openImages = useContext(ChatPostLightboxContext);
  // The slides of the current version (like the Mac): an edit after the reply shows up here.
  const version = useVersion(contentId, content.data?.currentVersion?.version);

  if (content.isLoading) {
    return (
      <Card className="my-3.5 flex h-11 items-center gap-2 px-3.5 text-body text-fg-2">
        <Spinner size={13} /> Post yükleniyor…
      </Card>
    );
  }
  if (!content.data) {
    // Only a 404 means the post is gone; a server that is down or failed says so instead.
    const gone = (content.error as { status?: unknown } | null)?.status === 404;
    const text = gone
      ? "Post bulunamadı"
      : content.isError
        ? "Post şu an yüklenemedi"
        : "Post, sunucu açılınca görünecek";
    return (
      <Card className="my-3.5 flex h-11 items-center gap-2 px-3.5 text-body text-fg-2">
        <IconWarning size={14} className="text-fg-3" />
        {text}
        {note ? ` · ${note}` : ""}
      </Card>
    );
  }
  const c = content.data;
  const v = version.data ?? null;
  const card: PostCard = {
    id: c.id,
    content: c,
    version: v,
    planItem: null,
    schedule: null,
    job,
  };
  const state = cardState(card);
  const isReel = c.type === "reel";
  const slides = (v?.slides ?? []).slice(0, CHAT_MAX_SLIDES);
  const extra = (v?.slides.length ?? 0) - slides.length;
  /** A reel's cover: the picture the viewer opens on (a post with no slides has none). */
  const reelCover = isReel ? coverAssetId(v, true) : null;
  const open = () => openPostDetail(c.id);
  const openSlide = (slide: number, el: Element) => {
    if (!cardKey || !openImages?.(cardKey, slide, el)) open();
  };
  // The reply's note was written when the post was queued ("Üretiliyor"): once the job is known
  // (or the post has its design) its live state says it instead.
  const staleNote = note === "Üretiliyor" && (job !== null || c.currentVersion !== null);
  const shownNote = staleNote ? null : note;
  // The job's line while it waits / runs / is stuck (a finished one: the state pill says it).
  const follow = job && (!isTerminalJobStatus(job.status) || job.status === "failed") ? job : null;

  return (
    <div
      data-post-content={c.id}
      className="my-3.5 flex w-fit max-w-full min-w-[280px] flex-col gap-2.5 rounded-[12px] border border-hairline p-3"
    >
      <button
        type="button"
        onClick={open}
        aria-label={`Postu aç: ${c.title}`}
        className="group flex min-w-0 items-center gap-2 rounded-full text-left"
      >
        <IconGrid size={14} strokeWidth={1.5} className="shrink-0 text-icon" />
        <span className="min-w-0 truncate text-body font-medium text-fg group-hover:underline">
          {c.title}
        </span>
        <IconChevronRight size={12} strokeWidth={1.75} className="shrink-0 text-fg-3" />
        {/* Grey words, no coloured pills (2026-12-07, Burak: the chat's quiet design). */}
        <span className="min-w-0 truncate text-footnote text-fg-3">
          ·{" "}
          {[
            working ? "Üretiliyor" : STATE_LABEL[state],
            refVersion ? `v${refVersion}` : null,
            shownNote,
          ]
            .filter(Boolean)
            .join(" · ")}
        </span>
        {(c.pendingApprovals ?? 0) > 0 && (
          <span className="shrink-0 text-footnote text-warning">· onay bekliyor</span>
        )}
      </button>
      <div className="flex flex-wrap gap-1.5">
        {isReel || slides.length === 0 ? (
          <button
            type="button"
            onClick={(event) => openSlide(0, event.currentTarget)}
            {...decodeOnHover(reelCover ? viewerUrl(reelCover) : null)}
            aria-label="Postu aç"
            data-post-thumb={cardKey ? postThumbId(cardKey, 0) : undefined}
            className="relative overflow-hidden rounded-[8px]"
          >
            {working && <MeshGradient className="z-[1]" />}
            <PostMedia
              contentId={c.id}
              title={c.title}
              version={v}
              isReel={isReel}
              loading={pictureLoading(c.currentVersion, v)}
              size="thumb"
              className="relative h-[150px] w-[120px]"
            />
          </button>
        ) : (
          slides.map((slide, index) => (
            <button
              key={`${index}-${slide.renderedAssetId ?? ""}`}
              type="button"
              onClick={(event) => openSlide(index, event.currentTarget)}
              // Resting on it decodes the picture the viewer opens on.
              {...decodeOnHover(slide.renderedAssetId ? viewerUrl(slide.renderedAssetId) : null)}
              aria-label={`Slayt ${index + 1}`}
              data-post-thumb={cardKey ? postThumbId(cardKey, index) : undefined}
              className="relative h-[150px] w-[120px] overflow-hidden rounded-[8px] bg-control shadow-[inset_0_0_0_1px_var(--border-hairline)]"
            >
              {working && <MeshGradient seed={index} />}
              {slide.renderedAssetId ? (
                <img
                  src={thumbUrl(slide.renderedAssetId, 160)}
                  alt=""
                  draggable={false}
                  loading="lazy"
                  className={cn(
                    "relative size-full object-cover",
                    working && "opacity-35 mix-blend-luminosity",
                  )}
                />
              ) : (
                !working && (
                  <span className="flex size-full items-center justify-center">
                    <Spinner size={12} />
                  </span>
                )
              )}
              {index === slides.length - 1 && extra > 0 && (
                <span className="absolute inset-0 flex items-center justify-center bg-black/45 text-body font-medium text-white">
                  +{extra}
                </span>
              )}
            </button>
          ))
        )}
      </div>
      {follow && <FollowLine job={follow} presence={presence} />}
      {coverAssetId(v, isReel) === null && slides.length === 0 && !isReel && !follow && (
        <span className="text-footnote text-fg-3">Tasarım henüz hazır değil.</span>
      )}
    </div>
  );
}
