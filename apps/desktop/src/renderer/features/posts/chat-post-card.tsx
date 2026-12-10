// A post the turn made or changed (lib/turns.ts `PostCell`): one component, alone (Gemini's
// picture, a bit smaller) or a cell of the turn's grid, in the post's own shape. While its jobs
// wait or run it shows its stage (2026-12-10, Burak's Figma "Sohbette üretim akışı"): in line
// grey, its design purple; once the design is in, the design itself over its picture's place,
// where the picture's gradient drifts — or the picture waiting for its approval shows; its
// placing and checks a teal scan over it. Failed, the red frame with one line and "Yeniden
// dene"; ready, its cover in the same frame. Its title and "⋯" show over the cover on
// hover, as on every picture of the chat (frame.tsx `FrameCaption`). The cover opens the chat's
// image viewer over every post picture of the conversation (chat-post-lightbox.ts); "⋯" opens
// the post.
import type { ContentType } from "@studio/contract";
import { useContext } from "react";
import { useNow } from "../../components/chat/blocks-clock.ts";
import { FrameCaption, ProductFrame, singleWidth } from "../../components/chat/frame.tsx";
import { StuckLine, usePostJob } from "../../components/chat/job-follow.tsx";
import { cn } from "../../components/ui/controls.tsx";
import { assetUrl } from "../../lib/api.ts";
import { followState } from "../../lib/job-follow.ts";
import { type PostCell, typeRatio } from "../../lib/turns.ts";
import { useJobsSnapshot } from "../../state/studio.tsx";
import { ChatPostLightboxContext, postThumbId } from "./chat-post-lightbox.ts";
import { useContent, useVersion } from "./data.ts";
import { coverAssetId } from "./post-media.tsx";
import { usePostFrame } from "./post-stage.ts";
import { openPostDetail } from "./store.ts";

/** What a post is called in the chat (a story is never "post"). */
export const CHAT_TYPE_NAME: Record<ContentType, string> = {
  post: "Post",
  carousel: "Carousel",
  story: "Story",
  reel: "Reels",
};

export function ChatPostCell({
  cell,
  cardKey,
  single,
  seed = 0,
}: {
  cell: PostCell;
  /** The cell's unique key in the chat (turn + cell): the viewer finds its picture. */
  cardKey: string;
  /** Alone in its turn: its own width; else the grid cell's. */
  single: boolean;
  seed?: number;
}) {
  const content = useContent(cell.contentId);
  const c = content.data ?? null;
  const shownVersion = cell.version ?? c?.currentVersion?.version;
  const version = useVersion(cell.contentId, shownVersion);
  const { presence } = useJobsSnapshot();
  const openImages = useContext(ChatPostLightboxContext);
  const busy = cell.live && (cell.state === "queued" || cell.state === "making");
  const now = useNow(5_000, busy && cell.job?.status === "running");
  // Done with no design (an old chat: its jobs left the live list): did its last job fail?
  const unknownEnd = cell.live && cell.state === "done" && c !== null && !c.currentVersion;
  const lastJob = usePostJob(cell.contentId, unknownEnd);

  const type = c?.type ?? cell.type ?? "post";
  const name = CHAT_TYPE_NAME[type];
  const ratio = typeRatio(type);
  const stalled = busy && cell.job ? followState(cell.job, presence, now).kind === "stuck" : false;
  const failedJob =
    cell.live && cell.state === "failed"
      ? cell.job
      : stalled
        ? cell.job
        : unknownEnd && lastJob?.status === "failed"
          ? lastJob
          : null;
  const failed = failedJob !== null;
  const v = version.data ?? null;
  const cover = c ? coverAssetId(v, c.type === "reel") : null;
  const slides = v?.slides.length ?? 0;
  const frame = usePostFrame({
    contentId: cell.contentId,
    live: cell.live,
    state: busy ? (cell.state === "queued" ? "queued" : "making") : null,
    stage: cell.stage,
    failed,
    cover,
    html: v?.slides[0]?.html ?? null,
  });
  const { tone, scan, ready } = frame;
  const open = () => openPostDetail(cell.contentId);
  const gone = !content.isLoading && !c;

  return (
    <div
      data-post-content={cell.contentId}
      data-state={failed ? "failed" : busy ? cell.state : "done"}
      className={cn(
        "flex min-w-0 flex-col gap-1.5",
        single ? cn("max-w-full", singleWidth(ratio)) : "w-full",
      )}
    >
      <div className="group/picture relative">
        <ProductFrame
          ratio={ratio}
          tone={tone}
          src={!tone && cover ? assetUrl(cover) : null}
          design={frame.design}
          slot={frame.slot}
          scan={scan}
          seed={seed}
          label={
            failed
              ? `${name} üretilemedi`
              : tone === "waiting"
                ? `${name} sırada`
                : frame.awaitsApproval
                  ? `${name}: görsel onay bekliyor`
                  : !ready
                    ? `${name} üretiliyor`
                    : `${name}: ${c?.title ?? ""}`
          }
          onClick={
            gone && !tone
              ? undefined
              : (el) => {
                  if (!ready || !cover || !openImages?.(cardKey, 0, el)) open();
                }
          }
          data={{
            "data-post-thumb": postThumbId(cardKey, 0),
            "data-stage": frame.awaitsApproval
              ? "approval"
              : busy && cell.state === "making"
                ? (cell.stage ?? undefined)
                : undefined,
          }}
        />
        {ready && c && (
          <FrameCaption
            name={c.title}
            note={slides > 1 ? `${slides} slayt` : null}
            menu={[{ id: "open", label: "Postu aç", shortcut: "O", onSelect: open }]}
            menuLabel={`Post menüsü: ${c.title}`}
          />
        )}
      </div>
      {/* Only what went wrong stands under the frame. */}
      {failed ? (
        <div className="flex h-5 min-w-0 items-center">
          <StuckLine job={failedJob} presence={presence} />
        </div>
      ) : !tone && gone ? (
        <span className="h-5 truncate text-footnote text-fg-3">
          {(content.error as { status?: unknown } | null)?.status === 404
            ? "Post bulunamadı"
            : content.isError
              ? "Post şu an yüklenemedi"
              : "Post, sunucu açılınca görünecek"}
        </span>
      ) : null}
    </div>
  );
}
