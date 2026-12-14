// One tile of the profile grid (like an Instagram profile and the iPhone's Profil): the rendered
// picture edge to edge (or the post's title on its tone while it has none), its state as a small
// label at the top left ("Taslak", "Zamanlandı" … on a dark pill, legible on any picture), a
// carousel / Reels mark at the top right and the badges ("+ Görsel", "Render ediliyor",
// "Üretilemedi"). A click opens the image viewer (the post's slides among the visible posts);
// hover (or selection, or focus) shows Düzenle (opens the post's editor), İndir and "…" (the
// tile's menu, also on a right click). ⌘-click / ⇧-click pick tiles for the bulk bar (N1); a
// failed generation offers "Yeniden dene" (A3). Memoized: a tile draws again only when its own
// data (or its picked / selected state) changes.
import { forwardRef, memo } from "react";
import { cn, IconButton, Spinner } from "../../components/ui/controls.tsx";
import { IconCheck, IconPencil, IconRetry } from "../../components/ui/icons.tsx";
import { InstaCarousel, InstaReels } from "../../components/ui/insta-icons.tsx";
import { decodeOnHover } from "../../lib/image-decode.ts";
import { thumbUrl } from "../../lib/thumbnail.ts";
import { ClientShareTilePills } from "../client-share/tag.tsx";
import {
  cardMetaText,
  cardState,
  generationFailure,
  isActiveJob,
  type PostCard,
  type PostState,
  STATE_LABEL,
} from "./board.ts";
import { failureText } from "./failure.ts";
import { TILE_WIDTH, viewerUrl } from "./post-lightbox.ts";
import { coverAssetId, PLACEHOLDER_GRADIENTS, pictureLoading, stableIndex } from "./post-media.tsx";

export interface PostCardActions {
  /** A plain click: the image viewer. `event` carries ⌘ / ⇧ (picking for the bulk bar). */
  open(card: PostCard, origin: DOMRect | null, event?: React.MouseEvent): void;
  /** "Düzenle": the post's editor (the opened post), growing out of the tile. */
  edit(card: PostCard, origin: DOMRect | null): void;
  /** `source`: the tile's picture (the viewer zooms out of it). */
  quickLook(card: PostCard, source: Element | null): void;
  copyCaption(card: PostCard): void;
  duplicate(card: PostCard): void;
  remove(card: PostCard): void;
  /** "İndir": the post's pictures (a reel: its video) to a folder the owner picks. */
  download?(card: PostCard): void;
  /** "Yeniden dene" of a failed generation. */
  retry?(card: PostCard, jobId: string): void;
  /** The tile's menu at the pointer (right click, or the "…" button). */
  contextMenu?(card: PostCard, event: React.MouseEvent): void;
}

/**
 * Each state's own colour on its label pill: onay bekliyor orange, onaylandı green, zamanlandı
 * violet, yayında blue, görsel bekliyor yellow, hata red; drafts and work in progress on the
 * neutral dark pill. Solid enough to read on any picture.
 */
const STATE_PILL: Record<PostState, string> = {
  generating: "bg-black/60 text-white",
  draft: "bg-black/60 text-white",
  generationFailed: "bg-danger/90 text-white",
  imageNeeded: "bg-warning/90 text-black",
  ready: "bg-accent/90 text-white",
  approved: "bg-success/90 text-white",
  scheduled: "bg-[#7c5cff]/90 text-white",
  publishing: "bg-info/90 text-white",
  published: "bg-info/90 text-white",
  failed: "bg-danger/90 text-white",
};

/** States whose label shows without hovering: what is still running or went wrong. */
const ALWAYS_SHOWN: ReadonlySet<PostState> = new Set(["generating", "failed", "generationFailed"]);

/** The tile's state as a small caption on a pill in the state's colour (top left). */
export function StateLabel({
  state,
  spin = false,
  text,
}: {
  state: PostState;
  spin?: boolean;
  /** Other words for the state (the customer app's labels). */
  text?: string | undefined;
}) {
  return (
    <span
      data-state-label={state}
      className={cn(
        "flex h-5 max-w-full min-w-0 items-center gap-1 rounded-full px-2 text-[11px] leading-none font-semibold whitespace-nowrap shadow-[0_1px_2px_rgb(0_0_0/0.25)]",
        STATE_PILL[state],
      )}
    >
      {spin && <Spinner size={9} />}
      <span className="truncate">{text ?? STATE_LABEL[state]}</span>
    </span>
  );
}

/**
 * What a tile itself needs: a click (`open`); "Düzenle", the menu and "Yeniden dene" only where
 * the viewer may edit (the customer app's tiles have none).
 */
export type PostCardViewActions = Pick<PostCardActions, "open"> &
  Partial<Pick<PostCardActions, "edit" | "retry" | "contextMenu">>;

const PostCardBody = forwardRef<
  HTMLLIElement,
  {
    card: PostCard;
    brandName?: string | undefined;
    selected?: boolean;
    /** Picked for the bulk bar. */
    picked?: boolean;
    /** CSS aspect ratio of the tile ("3 / 4" posts, "9 / 16" Reels and stories). */
    aspect?: string;
    actions: PostCardViewActions;
  }
>(function PostCardView(
  { card, brandName, selected = false, picked = false, aspect = "3 / 4", actions },
  ref,
) {
  const state = cardState(card);
  const busy = isActiveJob(card.job) && state !== "generating";
  const failure = busy ? null : generationFailure(card);
  const reason = failure ? failureText(failure.error) : null;
  const slides = card.version?.slides.length ?? 0;
  const isReel = card.content.type === "reel";
  const carousel = !isReel && (card.content.type === "carousel" || slides > 1);
  const picture = coverAssetId(card.version, isReel);
  const meta = cardMetaText(card);
  /** A generated picture of the post waits for the owner's word (docs/URETIM-RESIM.md §12). */
  const awaiting = (card.content.pendingApprovals ?? 0) > 0;
  const media = (el: Element | null) => el?.closest("li")?.querySelector("[data-media]") ?? null;
  const mediaRect = (el: Element | null) => media(el)?.getBoundingClientRect() ?? null;
  // "Üretiliyor" is the state label itself (with its spinner, top left).
  const badge = busy
    ? { spin: true, text: "Render ediliyor" }
    : state === "imageNeeded"
      ? { spin: false, text: "+ Görsel" }
      : null;
  return (
    <li
      ref={ref}
      data-card-id={card.id}
      data-brand-id={card.content.brandId}
      data-selected={selected || undefined}
      data-picked={picked || undefined}
      aria-current={selected || undefined}
      onContextMenu={(event) => actions.contextMenu?.(card, event)}
      className="group relative overflow-hidden bg-field [content-visibility:auto] [contain-intrinsic-size:auto_320px]"
    >
      <button
        type="button"
        tabIndex={-1}
        aria-label={`Postu önizle: ${card.content.title}`}
        title={`${card.content.title}\n${meta} · ${card.stateText ?? STATE_LABEL[state]}${awaiting ? " · Onay bekliyor" : ""}`}
        onClick={(event) => actions.open(card, mediaRect(event.currentTarget), event)}
        // Resting on the tile decodes the picture the viewer opens on (its first slide).
        {...decodeOnHover(picture ? viewerUrl(picture) : null)}
        className="block w-full text-left"
      >
        <span data-media="" className="relative block w-full" style={{ aspectRatio: aspect }}>
          {picture ? (
            <img
              src={thumbUrl(picture, TILE_WIDTH)}
              alt=""
              draggable={false}
              loading="lazy"
              className="absolute inset-0 size-full object-cover"
            />
          ) : pictureLoading(card.content.currentVersion, card.version) ? (
            // The design is on the way: the tile's own surface until the picture arrives.
            <span className="absolute inset-0" />
          ) : (
            <span
              className="absolute inset-0 flex flex-col p-3 pt-7"
              style={{
                background:
                  PLACEHOLDER_GRADIENTS[stableIndex(card.id, PLACEHOLDER_GRADIENTS.length)],
              }}
            >
              {brandName && (
                <span className="truncate text-[10px] font-semibold tracking-[1px] text-white/80 uppercase">
                  {brandName}
                </span>
              )}
              <span className="mt-auto line-clamp-4 text-[15px] leading-5 font-bold text-white [overflow-wrap:anywhere]">
                {card.content.title}
              </span>
            </span>
          )}
          <span className="pointer-events-none absolute inset-0 bg-black/0 transition-colors duration-150 group-hover:bg-black/15" />
          {/* Selected (arrows) and picked (⌘ / ⇧): a ring inside the tile, as the grid has no gaps. */}
          <span
            aria-hidden="true"
            className={cn(
              "pointer-events-none absolute inset-0",
              selected && "shadow-[inset_0_0_0_2px_var(--text-primary)]",
              picked && "shadow-[inset_0_0_0_3px_var(--accent-default)]",
            )}
          />
          {/* Top left: the picked mark, then the state label (clear of the top-right mark and
              the hover toolbar). */}
          <span
            className="absolute top-2 left-2 flex max-w-[calc(100%-40px)] min-w-0 items-center gap-1 group-hover:max-w-[calc(100%-100px)] group-data-[selected]:max-w-[calc(100%-100px)]"
            title={
              state === "generationFailed" && reason ? (reason.detail ?? reason.text) : undefined
            }
          >
            {picked && (
              <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-accent text-on-accent">
                <IconCheck size={12} strokeWidth={2.5} />
              </span>
            )}
            {/* On hover (like Düzenle); work in progress and failures stay visible. */}
            <span
              className={cn(
                "flex min-w-0 transition-opacity duration-150",
                !ALWAYS_SHOWN.has(state) &&
                  "opacity-0 group-hover:opacity-100 group-data-[selected]:opacity-100 group-focus-within:opacity-100",
              )}
            >
              <StateLabel state={state} spin={state === "generating"} text={card.stateText} />
            </span>
          </span>
          {(isReel || carousel) && (
            <span className="absolute top-2 right-2 text-white drop-shadow-[0_0_3px_rgb(0_0_0/0.45)] transition-opacity duration-150 group-hover:opacity-0 group-data-[selected]:opacity-0">
              {isReel ? <InstaReels size={18} /> : <InstaCarousel size={18} />}
            </span>
          )}
          {badge && (
            <span className="absolute bottom-2 left-2 flex h-6 items-center gap-1.5 rounded-full bg-black/60 px-2 text-caption font-semibold text-white">
              {badge.spin && <Spinner size={11} />}
              {badge.text}
            </span>
          )}
          {awaiting && !badge && !failure && (
            <span className="absolute bottom-2 left-2 flex h-6 items-center gap-1.5 rounded-full bg-black/60 px-2 text-caption font-semibold text-white">
              <span aria-hidden="true" className="size-1.5 rounded-full bg-warning" />
              Onay bekliyor
            </span>
          )}
          {/* "Üretilemedi" is the state label (top left); an older version still shows. */}
          {failure && reason && state !== "generationFailed" && (
            <span
              className="absolute bottom-2 left-2 flex h-6 max-w-[calc(100%-112px)] items-center rounded-full bg-danger px-2 text-caption font-semibold text-white"
              title={reason.detail ?? reason.text}
            >
              <span className="truncate">Son üretim başarısız</span>
            </span>
          )}
          {/* The customer's decision (bottom right; the failure's "Yeniden dene" sits there). */}
          {!(failure && actions.retry) && <ClientShareTilePills share={card.content.clientShare} />}
          <span className="sr-only">{meta}</span>
          {reason && <span className="sr-only">{reason.text}</span>}
        </span>
      </button>
      {failure && actions.retry && (
        <button
          type="button"
          onClick={() => actions.retry?.(card, failure.jobId)}
          className="absolute right-2 bottom-2 flex h-6 items-center gap-1 rounded-full bg-white/90 px-2 text-footnote text-black hover:bg-white"
        >
          <IconRetry size={12} strokeWidth={1.75} />
          Yeniden dene
        </button>
      )}
      {actions.edit && (
        <div
          role="toolbar"
          aria-label="Post işlemleri"
          // Only "Düzenle" here: download and the rest live in the right-click menu.
          className={cn(
            "glass absolute top-1.5 right-1.5 flex items-center gap-0.5 rounded-full p-0.5",
            "opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-data-[selected]:opacity-100 focus-within:opacity-100",
          )}
        >
          <IconButton
            icon={<IconPencil size={13} strokeWidth={1.75} />}
            label="Düzenle"
            size={24}
            onClick={(event) => actions.edit?.(card, mediaRect(event.currentTarget))}
          />
        </div>
      )}
    </li>
  );
});

export const PostCardView = memo(PostCardBody);
