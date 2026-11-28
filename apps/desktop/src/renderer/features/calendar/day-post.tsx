// The selected day of the Takvim pane: one post → its card (the rendered picture, time, platform,
// status, the caption on one line without its hashtags, "Şimdi paylaş" / "Postu aç"); several →
// the agenda list, a row opens the same card in place ("‹ 28 Kasım" or Escape goes back). The
// picture is as wide as the panel in its own proportions (never cropped); the panel scrolls when
// the card does not fit.
import {
  type Content,
  type ContentVersion,
  readReelVersionInfo,
  type SocialAccount,
} from "@studio/contract";
import { useQueryClient } from "@tanstack/react-query";
import { type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from "react";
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
import { panelWidthOf, useAppStore } from "../../state/app-store.ts";
import { useAccounts } from "../../state/studio.tsx";
import { clientScheduleWarning } from "../client-share/model.ts";
import { publishNowConfirmation, submitPublishNow } from "../post-detail/schedule.ts";
import { usePostActions } from "../posts/actions.ts";
import { invalidatePosts, storeContent, usePublishingNudge, useVersion } from "../posts/data.ts";
import { coverAssetId, durationText, PostMedia, pictureLoading } from "../posts/post-media.tsx";
import { type CalendarEntry, type DayKey, dayTitle, PLATFORM_LABEL } from "./calendar-model.ts";
import { AgendaRow, CancelEntryButton, EntryIcon, StatusTag } from "./calendar-views.tsx";
import { DayLabels } from "./special-day-views.tsx";
import type { DayLabel } from "./special-days-model.ts";

// --- the caption line (plain values, tested without layout) -------------------------------------

/**
 * The caption as the card's single line, without hashtags: the tags at the end are dropped, a tag
 * inside a sentence keeps its word ("bu #hasat zamanı" → "bu hasat zamanı"), line breaks and runs
 * of spaces fold into one space. The line itself is cut with "…" on screen.
 */
export function captionLine(caption: string): string {
  return caption
    .replace(/\s+/g, " ")
    .replace(/(?:^|\s)(?:#[\p{L}\p{N}_]+[\s.,;!·-]*)+$/u, "")
    .replace(/(^|[\s(])#([\p{L}\p{N}_]+)/gu, "$1$2")
    .trim();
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
  const nudgePublishing = usePublishingNudge();
  const queryClient = useQueryClient();
  const accounts = useAccounts();
  const [target, setTarget] = useState<{ entry: CalendarEntry; content: Content } | null>(null);
  const [busy, setBusy] = useState(false);
  const account: SocialAccount | undefined = (accounts.data ?? []).find(
    (a) => a.id === target?.entry.socialAccountId,
  );
  // Informational only: the customer may have approved verbally.
  const clientWarning = target ? clientScheduleWarning([target.content]) : null;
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
      nudgePublishing();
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
        target ? (
          <>
            {account
              ? publishNowConfirmation(target.content.title, [account])
              : `“${target.content.title}” ${
                  target.entry.platform ? PLATFORM_LABEL[target.entry.platform] : "hesap"
                }${target.entry.handle ? ` · ${target.entry.handle}` : ""} üzerinde hemen paylaşılacak. Paylaşılan gönderi Studio'dan geri alınamaz.`}
            {clientWarning && (
              <span className="mt-2 block text-accent-text" data-client-warning="">
                {clientWarning}
              </span>
            )}
          </>
        ) : (
          ""
        )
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
  /** The day's special days, under its title (the Takvim page's panel). */
  labels?: readonly DayLabel[] | undefined;
  /** A post of the day to start on (a chip picked on the Takvim page). */
  initialOpenId?: string | null | undefined;
  onOpen(entry: CalendarEntry, origin: DOMRect): void;
  onCancel(entry: CalendarEntry): void;
  onPublishNow(entry: CalendarEntry, content: Content): void;
}

/** "18 Kasım Çarşamba" and the day's special days under it. */
function DayHeading({ day, labels }: { day: DayKey; labels: readonly DayLabel[] }) {
  return (
    <div className="flex flex-col gap-0.5">
      <h3 className="text-body font-medium text-fg">{dayTitle(day)}</h3>
      <DayLabels labels={labels} max={3} />
    </div>
  );
}

const NO_LABELS: readonly DayLabel[] = [];

/** Give it `key={day}`: another day starts from its list (or its only post). */
export function DayAgenda({
  day,
  entries,
  contentById,
  labels = NO_LABELS,
  initialOpenId = null,
  onOpen,
  onCancel,
  onPublishNow,
}: DayAgendaProps) {
  const [openId, setOpenId] = useState<string | null>(initialOpenId);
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
    <section aria-label={dayTitle(day)} data-day-section="" className="flex flex-col">
      {entries.length === 0 ? (
        <>
          <DayHeading day={day} labels={labels} />
          <p className="mt-2.5 text-footnote text-fg-3">Bu gün için paylaşım yok.</p>
        </>
      ) : opened ? (
        <DayPostCard
          key={opened.id}
          day={day}
          labels={labels}
          entry={opened}
          content={contentById.get(opened.contentId)}
          onBack={back}
          onOpen={onOpen}
          onCancel={onCancel}
          onPublishNow={onPublishNow}
        />
      ) : (
        <div className="animate-fade-in flex flex-col gap-2.5">
          <DayHeading day={day} labels={labels} />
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
  labels?: readonly DayLabel[] | undefined;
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
  labels = NO_LABELS,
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
  const line = captionLine(caption);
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
      className="animate-fade-in flex flex-col gap-2.5"
    >
      {onBack ? (
        <div className="flex flex-col gap-0.5">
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
          <DayLabels labels={labels} max={3} />
        </div>
      ) : (
        <DayHeading day={day} labels={labels} />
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

      <PostPicture
        entry={entry}
        content={content}
        version={version}
        isReel={isReel}
        onOpen={(index, source) => {
          if (isReel || !content) open();
          else actions.quickLook(content, version, { source, slideIndex: index });
        }}
      />

      {line ? (
        <p
          data-caption-line=""
          title={caption}
          className="selectable truncate text-body whitespace-nowrap text-fg"
        >
          {line}
        </p>
      ) : (
        content && <p className="text-footnote text-fg-3">Açıklama yok.</p>
      )}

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

/** The thumbnail width for the panel's width (a few sizes, so the API's resize cache is reused). */
export function pictureWidth(panelWidth: number): number {
  return panelWidth > 560 ? 720 : panelWidth > 400 ? 520 : 320;
}

function PostPicture({
  entry,
  content,
  version,
  isReel,
  onOpen,
}: {
  entry: CalendarEntry;
  content: Content | undefined;
  version: ContentVersion | null;
  isReel: boolean;
  onOpen(index: number, source: Element | null): void;
}) {
  const panelWidth = useAppStore((s) => panelWidthOf(s));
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
        src={thumbUrl(shown.assetId, pictureWidth(panelWidth))}
        alt={content?.title ?? entry.title}
        width={shown.width}
        height={shown.height}
        draggable={false}
        // As wide as the panel, its height from its own proportions: never cropped.
        className="block h-auto w-full rounded-[10px] object-contain"
      />
    );
  } else {
    // Not rendered yet: the board's placeholder, in the post's proportions.
    const ratio = shown ? shown.width / shown.height : 4 / 5;
    picture = (
      <div
        className="relative w-full overflow-hidden rounded-[10px]"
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
    <div className="flex flex-col gap-1.5">
      <div className="group relative">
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
          className="block w-full rounded-[10px] outline-offset-2"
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
