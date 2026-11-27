// The selected day of the Takvim pane: one post → its card (the rendered picture, time, platform,
// status, the caption with its hashtags, "Şimdi paylaş" / "Postu aç"); several → the agenda list,
// a row opens the same card in place ("‹ 28 Kasım" or Escape goes back). Nothing here scrolls:
// the picture takes the room the caption leaves (never cropped, at least MEDIA_MIN tall) and the
// caption is clamped to the lines that fit, with "devamı" only when it truly does not.
import {
  type Content,
  type ContentVersion,
  readReelVersionInfo,
  type SocialAccount,
} from "@studio/contract";
import { useQueryClient } from "@tanstack/react-query";
import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Button, cn, IconButton } from "../../components/ui/controls.tsx";
import { ConfirmDialog } from "../../components/ui/dialog.tsx";
import {
  IconChevronLeft,
  IconChevronRight,
  IconCopy,
  IconPlay,
} from "../../components/ui/icons.tsx";
import { describeError, useApi } from "../../lib/api.ts";
import { thumbUrl } from "../../lib/thumbnail.ts";
import { useAppStore } from "../../state/app-store.ts";
import { useAccounts } from "../../state/studio.tsx";
import { splitCaption } from "../post-detail/caption.ts";
import { publishNowConfirmation, submitPublishNow } from "../post-detail/schedule.ts";
import { usePostActions } from "../posts/actions.ts";
import { invalidatePosts, storeContent, useVersion } from "../posts/data.ts";
import { coverAssetId, durationText, PostMedia, pictureLoading } from "../posts/post-media.tsx";
import { type CalendarEntry, type DayKey, dayTitle, PLATFORM_LABEL } from "./calendar-model.ts";
import { AgendaRow, CancelEntryButton, EntryIcon, StatusTag } from "./calendar-views.tsx";

// --- fitting the caption (plain values, tested without layout) ----------------------------------

/** The caption's line height (text-body: 13 / 18 px). */
export const CAPTION_LINE = 18;
/** The picture never gets smaller than this while the caption is folded… */
export const MEDIA_MIN = 160;
/** …and this when the caption is unfolded ("devamı"). */
export const MEDIA_MIN_EXPANDED = 72;
/** Gap between the picture block and the caption. */
const FIT_GAP = 10;

export interface CaptionFit {
  /** Lines the caption is clamped to (null: all of it fits). */
  maxLines: number | null;
  /** Lines are cut: "devamı" / "daha az" is shown (one line is kept for it). */
  clipped: boolean;
}

/**
 * How much of a `lines`-line caption shows in a `height` px room shared with the picture: the
 * picture shrinks first (down to its minimum), then the caption is clamped, keeping at least two
 * lines of text and one line for the toggle ("devamı" when folded; unfolded, "daha az" is
 * always there).
 */
export function captionFit(height: number, lines: number, expanded: boolean): CaptionFit {
  if (height <= 0 || lines <= 0) return { maxLines: null, clipped: false };
  const room = Math.floor(
    (height - (expanded ? MEDIA_MIN_EXPANDED : MEDIA_MIN) - FIT_GAP) / CAPTION_LINE,
  );
  const textRoom = expanded ? room - 1 : room;
  if (lines <= textRoom) return { maxLines: null, clipped: false };
  return { maxLines: Math.max(2, room - 1), clipped: true };
}

/** The slides' pictures (a reel: its cover), null where a slide has no render yet. */
export function slidePictures(version: ContentVersion | null | undefined, isReel: boolean) {
  if (!version) return [];
  if (isReel) {
    const first = version.slides[0];
    return first
      ? [{ assetId: coverAssetId(version, true), width: first.width, height: first.height }]
      : [];
  }
  return version.slides.map((s) => ({
    assetId: s.renderedAssetId,
    width: s.width,
    height: s.height,
  }));
}

// --- "Şimdi paylaş" ----------------------------------------------------------------------------------

/**
 * "Şimdi paylaş" of a pending schedule: the post detail's publish-now confirmation, then
 * `POST /api/schedules/publish-now` on the schedule's account (the API moves that pending
 * schedule to now instead of adding one).
 */
export function usePublishEntryNow() {
  const api = useApi();
  const queryClient = useQueryClient();
  const accounts = useAccounts();
  const [target, setTarget] = useState<{ entry: CalendarEntry; content: Content } | null>(null);
  const [busy, setBusy] = useState(false);
  const account: SocialAccount | undefined = (accounts.data ?? []).find(
    (a) => a.id === target?.entry.socialAccountId,
  );
  const confirm = async () => {
    if (!target?.entry.socialAccountId) return;
    const toast = useAppStore.getState().showToast;
    setBusy(true);
    try {
      const result = await submitPublishNow(api, {
        content: target.content,
        hash: null,
        accountIds: [target.entry.socialAccountId],
      });
      storeContent(queryClient, result.content);
      await invalidatePosts(queryClient, target.content.id);
      void api.publishing.requestSync().catch(() => undefined);
      toast({ message: "Yayın başladı." });
      setTarget(null);
    } catch (error) {
      toast({ message: describeError(error), tone: "danger" });
    } finally {
      setBusy(false);
    }
  };
  const dialog = (
    <ConfirmDialog
      open={target !== null}
      title="Şimdi paylaşılsın mı?"
      message={
        target
          ? account
            ? publishNowConfirmation(target.content.title, [account])
            : `“${target.content.title}” ${
                target.entry.platform ? PLATFORM_LABEL[target.entry.platform] : "hesap"
              }${target.entry.handle ? ` · ${target.entry.handle}` : ""} üzerinde hemen paylaşılacak. Paylaşılan gönderi Studio'dan geri alınamaz.`
          : ""
      }
      confirmLabel="Paylaş"
      busy={busy}
      onConfirm={() => void confirm()}
      onClose={() => !busy && setTarget(null)}
    />
  );
  return {
    ask: (entry: CalendarEntry, content: Content) => setTarget({ entry, content }),
    dialog,
  };
}

// --- the day ------------------------------------------------------------------------------------

export interface DayAgendaProps {
  day: DayKey;
  entries: CalendarEntry[];
  contentById: ReadonlyMap<string, Content>;
  onOpen(entry: CalendarEntry, origin: DOMRect): void;
  onCancel(entry: CalendarEntry): void;
  onPublishNow(entry: CalendarEntry, content: Content): void;
}

/** Give it `key={day}`: another day starts from its list (or its only post). */
export function DayAgenda({
  day,
  entries,
  contentById,
  onOpen,
  onCancel,
  onPublishNow,
}: DayAgendaProps) {
  const [openId, setOpenId] = useState<string | null>(null);
  const backTo = useRef<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const single = entries.length === 1 ? entries[0] : undefined;
  const opened = single ?? entries.find((e) => e.id === openId);

  // Back on the list: the row that was opened gets the focus again.
  useEffect(() => {
    if (opened || !backTo.current) return;
    const id = backTo.current;
    backTo.current = null;
    listRef.current
      ?.querySelector<HTMLElement>(`[data-entry="${CSS.escape(id)}"]`)
      ?.focus({ preventScroll: true });
  }, [opened]);

  const back = single
    ? undefined
    : () => {
        backTo.current = openId;
        setOpenId(null);
      };

  return (
    <section
      aria-label={dayTitle(day)}
      data-day-section=""
      // The card fills the room left under the month; the list stays as tall as its rows.
      className={cn("flex min-h-0 flex-col", opened && "flex-1")}
    >
      {entries.length === 0 ? (
        <>
          <h3 className="text-body font-medium text-fg">{dayTitle(day)}</h3>
          <p className="mt-2.5 text-footnote text-fg-3">Bu gün için paylaşım yok.</p>
        </>
      ) : opened ? (
        <DayPostCard
          key={opened.id}
          day={day}
          entry={opened}
          content={contentById.get(opened.contentId)}
          onBack={back}
          onOpen={onOpen}
          onCancel={onCancel}
          onPublishNow={onPublishNow}
        />
      ) : (
        <div className="animate-fade-in flex flex-col gap-2.5">
          <h3 className="text-body font-medium text-fg">{dayTitle(day)}</h3>
          <div ref={listRef} className="flex flex-col">
            {entries.map((entry) => (
              <div key={entry.id} className="flex items-center gap-1">
                <div className="min-w-0 flex-1">
                  <AgendaRow entry={entry} onOpen={(e) => setOpenId(e.id)} />
                </div>
                <CancelEntryButton entry={entry} onCancel={onCancel} />
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}

// --- one post -------------------------------------------------------------------------------------

function DayPostCard(props: Omit<DayPostCardViewProps, "version">) {
  const version = useVersion(
    props.content?.id ?? null,
    props.content?.currentVersion?.version ?? null,
  );
  return <DayPostCardView {...props} version={version.data ?? null} />;
}

export interface DayPostCardViewProps {
  day: DayKey;
  entry: CalendarEntry;
  content: Content | undefined;
  version: ContentVersion | null;
  /** From the list: "‹ 28 Kasım" (and Escape) goes back; a day's only post has none. */
  onBack: (() => void) | undefined;
  onOpen(entry: CalendarEntry, origin: DOMRect): void;
  onCancel(entry: CalendarEntry): void;
  onPublishNow(entry: CalendarEntry, content: Content): void;
}

export function DayPostCardView({
  day,
  entry,
  content,
  version,
  onBack,
  onOpen,
  onCancel,
  onPublishNow,
}: DayPostCardViewProps) {
  const actions = usePostActions();
  const backRef = useRef<HTMLButtonElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const isReel = (content?.type ?? entry.contentType) === "reel";
  const caption = content?.caption.trim() ?? "";
  const canShare = entry.canMove && entry.socialAccountId !== null && content !== undefined;

  // Opened from the list: the focus moves to "‹ 28 Kasım", so Escape works at once.
  useEffect(() => {
    if (onBack) backRef.current?.focus({ preventScroll: true });
  }, [onBack]);

  const open = () => {
    const rect = cardRef.current?.getBoundingClientRect() ?? new DOMRect();
    onOpen(entry, rect);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape" && onBack && !event.defaultPrevented) {
      event.preventDefault();
      event.stopPropagation();
      onBack();
    }
  };

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: Escape anywhere in the card goes back
    <div
      ref={cardRef}
      onKeyDown={onKeyDown}
      data-post-card={entry.id}
      className="animate-fade-in flex min-h-0 flex-1 flex-col gap-2.5"
    >
      {onBack ? (
        <button
          ref={backRef}
          type="button"
          onClick={onBack}
          aria-label={`${dayTitle(day)} listesine dön`}
          className="-ml-1 flex h-[18px] w-fit items-center gap-0.5 rounded-full pr-1.5 text-body font-medium text-fg-2 transition-colors duration-150 hover:text-fg"
        >
          <IconChevronLeft size={14} strokeWidth={1.75} />
          {dayTitle(day)}
        </button>
      ) : (
        <h3 className="text-body font-medium text-fg">{dayTitle(day)}</h3>
      )}

      <div className="flex h-6 shrink-0 items-center gap-2" title={entry.detail ?? undefined}>
        <span className="text-footnote text-fg-2 tabular-nums">{entry.time}</span>
        <span className="flex size-4 shrink-0 items-center justify-center text-icon">
          <EntryIcon entry={entry} />
        </span>
        <span className="min-w-0 flex-1 truncate text-footnote text-fg-3">
          {entry.handle ?? entry.meta}
        </span>
        <StatusTag tone={entry.tone}>{entry.status}</StatusTag>
        <CancelEntryButton entry={entry} onCancel={onCancel} />
      </div>

      <MediaAndCaption
        entry={entry}
        content={content}
        version={version}
        isReel={isReel}
        caption={caption}
        onOpenPicture={(index, source) => {
          if (isReel || !content) open();
          else actions.quickLook(content, version, { source, slideIndex: index });
        }}
      />

      <div className="flex h-7 shrink-0 items-center gap-1.5">
        {canShare ? (
          <Button
            variant="primary"
            onClick={() => content && onPublishNow(entry, content)}
            title="Zamanını beklemeden şimdi paylaş"
          >
            Şimdi paylaş
          </Button>
        ) : null}
        <Button variant={canShare ? "secondary" : "primary"} onClick={open}>
          Postu aç
        </Button>
        <span className="flex-1" />
        {caption && content && (
          <IconButton
            icon={<IconCopy size={14} strokeWidth={1.5} />}
            label="Açıklamayı kopyala"
            onClick={() => void actions.copyCaption(content)}
          />
        )}
      </div>
    </div>
  );
}

function MediaAndCaption({
  entry,
  content,
  version,
  isReel,
  caption,
  onOpenPicture,
}: {
  entry: CalendarEntry;
  content: Content | undefined;
  version: ContentVersion | null;
  isReel: boolean;
  caption: string;
  onOpenPicture(index: number, source: Element | null): void;
}) {
  const roomRef = useRef<HTMLDivElement>(null);
  const textRef = useRef<HTMLParagraphElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [fit, setFit] = useState<CaptionFit>({ maxLines: null, clipped: false });

  const measure = useCallback(() => {
    const room = roomRef.current;
    const text = textRef.current;
    if (!room || !text) return;
    // scrollHeight is the whole caption even while it is clamped.
    const lines = Math.round(text.scrollHeight / CAPTION_LINE);
    const next = captionFit(room.clientHeight, lines, expanded);
    setFit((f) => (f.maxLines === next.maxLines && f.clipped === next.clipped ? f : next));
  }, [expanded]);

  useLayoutEffect(() => {
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => measure());
    if (roomRef.current) observer.observe(roomRef.current);
    if (textRef.current) observer.observe(textRef.current);
    return () => observer.disconnect();
  }, [measure]);

  // A new caption (an edit elsewhere) starts folded.
  useEffect(() => setExpanded(false), [caption]);

  return (
    <div ref={roomRef} data-fit-room="" className="flex flex-1 flex-col gap-2.5">
      <PostPicture
        entry={entry}
        content={content}
        version={version}
        isReel={isReel}
        minHeight={expanded ? MEDIA_MIN_EXPANDED : MEDIA_MIN}
        onOpen={onOpenPicture}
      />
      {caption ? (
        <div className="flex shrink-0 flex-col items-start">
          <p
            ref={textRef}
            className="selectable w-full overflow-hidden text-body break-words whitespace-pre-line text-fg"
            style={
              fit.maxLines !== null
                ? {
                    display: "-webkit-box",
                    WebkitBoxOrient: "vertical",
                    WebkitLineClamp: fit.maxLines,
                  }
                : undefined
            }
          >
            <CaptionText caption={caption} />
          </p>
          {(fit.clipped || expanded) && (
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setExpanded((e) => !e)}
              className="h-[18px] text-footnote font-medium text-accent-text hover:underline"
            >
              {expanded ? "daha az" : "devamı"}
            </button>
          )}
        </div>
      ) : (
        <p ref={textRef} className="shrink-0 text-footnote text-fg-3">
          {content ? "Açıklama yok." : ""}
        </p>
      )}
    </div>
  );
}

const TAG = /(#[\p{L}\p{N}_]+)/u;

/** The caption: its body, then the trailing hashtag block; tags in a quieter colour. */
export function CaptionText({ caption }: { caption: string }) {
  const { body, hashtags } = splitCaption(caption);
  const words = (text: string) =>
    text.split(TAG).map((part, i) =>
      TAG.test(part) ? (
        <span key={i} data-hashtag="" className="text-fg-3">
          {part}
        </span>
      ) : (
        part
      ),
    );
  return (
    <>
      {words(body)}
      {body && hashtags.length > 0 ? "\n\n" : null}
      {hashtags.length > 0 && (
        <span data-hashtag="" className="text-fg-3">
          {hashtags.join(" ")}
        </span>
      )}
    </>
  );
}

function PostPicture({
  entry,
  content,
  version,
  isReel,
  minHeight,
  onOpen,
}: {
  entry: CalendarEntry;
  content: Content | undefined;
  version: ContentVersion | null;
  isReel: boolean;
  minHeight: number;
  onOpen(index: number, source: Element | null): void;
}) {
  const panelWidth = useAppStore((s) => s.panelWidth);
  const pictures = slidePictures(version, isReel);
  const [index, setIndex] = useState(0);
  const shown = pictures[Math.min(index, Math.max(0, pictures.length - 1))];
  const imgRef = useRef<HTMLImageElement>(null);
  const many = pictures.length > 1;
  const reel = isReel && version?.slides[0] ? readReelVersionInfo(version.slides[0].html) : null;
  const duration = durationText(reel?.durationMs);
  const go = (delta: number) =>
    setIndex((i) => (i + delta + pictures.length) % Math.max(1, pictures.length));

  let picture: ReactNode;
  if (shown?.assetId) {
    picture = (
      <img
        ref={imgRef}
        src={thumbUrl(shown.assetId, panelWidth > 400 ? 520 : 320)}
        alt={content?.title ?? entry.title}
        width={shown.width}
        height={shown.height}
        draggable={false}
        className="block h-auto max-h-full w-auto max-w-full rounded-[10px] object-contain"
      />
    );
  } else {
    // Not rendered yet: the board's placeholder, in the post's proportions.
    const ratio = shown ? shown.width / shown.height : 4 / 5;
    picture = (
      <div
        className="relative h-full max-w-full overflow-hidden rounded-[10px]"
        style={{ aspectRatio: String(ratio) }}
      >
        <PostMedia
          contentId={entry.contentId}
          title={content?.title ?? entry.title}
          version={version}
          isReel={isReel}
          // A scheduled post always has a design: while its version loads, no placeholder.
          loading={pictureLoading(content ? content.currentVersion : true, version)}
          className="absolute inset-0"
        />
      </div>
    );
  }

  return (
    <div className="flex flex-1 flex-col gap-1.5" style={{ minHeight }}>
      <div
        className="group relative flex-1 transition-[min-height] duration-200 ease-out"
        style={{ minHeight: many ? minHeight - 12 : minHeight }}
      >
        <button
          type="button"
          aria-label={isReel ? "Postu aç" : "Görseli büyüt"}
          onClick={() => onOpen(index, imgRef.current)}
          onKeyDown={(event) => {
            if (!many) return;
            if (event.key === "ArrowRight") go(1);
            else if (event.key === "ArrowLeft") go(-1);
          }}
          data-post-picture=""
          className="absolute inset-0 flex items-center justify-center rounded-[10px] outline-offset-2"
        >
          {picture}
        </button>
        {isReel && (
          <span className="pointer-events-none absolute right-2 bottom-2 flex h-5 items-center gap-1 rounded-full bg-black/55 px-1.5 text-caption text-white">
            <IconPlay size={10} fill="currentColor" strokeWidth={0} />
            {duration ?? "Reels"}
          </span>
        )}
        {many && (
          <>
            <SlideArrow side="left" onClick={() => go(-1)} />
            <SlideArrow side="right" onClick={() => go(1)} />
          </>
        )}
      </div>
      {many && (
        <div className="flex h-1.5 shrink-0 items-center justify-center gap-1" aria-hidden="true">
          {pictures.map((p, i) => (
            <span
              key={i}
              className={cn(
                "size-1.5 rounded-full transition-colors duration-150",
                i === index ? "bg-fg-2" : "bg-fg-3/40",
              )}
              data-asset={p.assetId ?? undefined}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function SlideArrow({ side, onClick }: { side: "left" | "right"; onClick(): void }) {
  return (
    <button
      type="button"
      aria-label={side === "left" ? "Önceki görsel" : "Sonraki görsel"}
      onClick={onClick}
      className={cn(
        "absolute top-1/2 flex size-6 -translate-y-1/2 items-center justify-center rounded-full bg-black/45 text-white opacity-0 transition-opacity duration-150 group-hover:opacity-100 focus-visible:opacity-100",
        side === "left" ? "left-1.5" : "right-1.5",
      )}
    >
      {side === "left" ? (
        <IconChevronLeft size={14} strokeWidth={2} />
      ) : (
        <IconChevronRight size={14} strokeWidth={2} />
      )}
    </button>
  );
}
