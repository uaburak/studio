// An accepted plan's production, as one board in its chat card (2026-12-07, Burak: "ne yaptığını
// adım adım göremiyorum, bitince toplu göremiyorum"). One tile per post: what it is busy with
// right now (sırada → tasarlanıyor → görsel üretiliyor → hazır), then its finished picture. The
// header counts the posts that are really ready: a product post whose AI picture is still being
// made is not "bitti". When everything is done the board is the batch's summary: every post side
// by side, in the plan's order, as the grid will show them.
import { isTerminalJobStatus, type Job, type Plan, type PlanItem } from "@studio/contract";
import { useContext, useRef } from "react";
import { useContent, useVersion } from "../../features/posts/data.ts";
import { designedItems } from "../../features/posts/plan-model.ts";
import { viewerUrl } from "../../features/posts/post-lightbox.ts";
import { openPlanPage, openPostDetail } from "../../features/posts/store.ts";
import { ApiContext } from "../../lib/api.ts";
import { shortDate } from "../../lib/format.ts";
import { followState, jobContentId } from "../../lib/job-follow.ts";
import type { LightboxImage } from "../../lib/lightbox.ts";
import { thumbUrl } from "../../lib/thumbnail.ts";
import { useAppStore } from "../../state/app-store.ts";
import { useJobsSnapshot } from "../../state/studio.tsx";
import { cn, Spinner } from "../ui/controls.tsx";
import { IconCheck, IconWarning } from "../ui/icons.tsx";
import { MeshGradient } from "../ui/mesh-gradient.tsx";
import { useNow } from "./blocks-clock.ts";

export type BoardPhase = "waiting" | "designing" | "picture" | "placing" | "ready" | "stuck";

export interface BoardTile {
  item: PlanItem;
  phase: BoardPhase;
  /** What the job says it is doing right now (running phases), or why it is stuck. */
  detail: string | null;
}

export const PHASE_LABEL: Record<BoardPhase, string> = {
  waiting: "Sırada",
  designing: "Tasarlanıyor",
  picture: "Görsel üretiliyor",
  placing: "Görsel yerleştiriliyor",
  ready: "Hazır",
  stuck: "Takıldı",
};

function jobErrorText(job: Job | undefined): string | null {
  const error = job?.error as { message?: unknown } | string | undefined;
  if (typeof error === "string") return error;
  return typeof error?.message === "string" ? error.message : null;
}

/**
 * Each post's phase, from the plan's own generation record and the live jobs: after the design
 * succeeded a post is still busy while a picture job (image.generate) or the render that places
 * the picture runs for it.
 */
export function boardTiles(
  plan: Plan,
  jobs: readonly Job[],
  presence: Parameters<typeof followState>[1],
  now: number,
): BoardTile[] {
  const items = designedItems(plan.items.filter((i) => i.status === "accepted"));
  return items.map((item) => {
    const generation = item.generation;
    if (!generation) return { item, phase: "waiting", detail: null };
    const own = jobs.find((j) => j.id === generation.jobId);
    const status = own?.status ?? generation.status;
    if (status === "failed" || status === "cancelled")
      return { item, phase: "stuck", detail: jobErrorText(own) ?? generation.error ?? null };
    if (!isTerminalJobStatus(status)) {
      const state = own ? followState(own, presence, now) : null;
      if (state?.kind === "stuck") return { item, phase: "stuck", detail: state.detail };
      return status === "queued"
        ? { item, phase: "waiting", detail: null }
        : { item, phase: "designing", detail: own?.progressMessage ?? null };
    }
    const after = jobs.filter(
      (j) =>
        j.id !== generation.jobId &&
        !isTerminalJobStatus(j.status) &&
        item.contentId !== null &&
        jobContentId(j) === item.contentId,
    );
    const picture = after.find((j) => j.type === "image.generate");
    if (picture)
      return {
        item,
        phase: "picture",
        detail: picture.status === "queued" ? "Sırada" : (picture.progressMessage ?? null),
      };
    if (after.length > 0) return { item, phase: "placing", detail: null };
    return { item, phase: "ready", detail: null };
  });
}

/** "6/10 hazır · 2 görsel üretiliyor · 1 tasarlanıyor · 1 sırada". */
export function boardSummary(tiles: readonly BoardTile[]): string {
  const count = (p: BoardPhase) => tiles.filter((t) => t.phase === p).length;
  const ready = count("ready");
  if (tiles.length > 0 && ready === tiles.length) return `${ready} post hazır`;
  const parts = [
    `${ready}/${tiles.length} hazır`,
    count("picture") ? `${count("picture")} görsel üretiliyor` : null,
    count("placing") ? `${count("placing")} görsel yerleştiriliyor` : null,
    count("designing") ? `${count("designing")} tasarlanıyor` : null,
    count("waiting") ? `${count("waiting")} sırada` : null,
    count("stuck") ? `${count("stuck")} takıldı` : null,
  ].filter(Boolean);
  return parts.join(" · ");
}

export function PlanBoard({ plan, onRetry }: { plan: Plan; onRetry(): void }) {
  const { jobs, presence } = useJobsSnapshot();
  const now = useNow(5_000, true);
  const tiles = boardTiles(plan, jobs, presence, now);
  const ready = tiles.filter((t) => t.phase === "ready").length;
  const stuck = tiles.filter((t) => t.phase === "stuck");
  const done = tiles.length > 0 && ready === tiles.length;
  const busy = tiles.some((t) => t.phase !== "ready" && t.phase !== "stuck");
  // Each tile's picture and its box, so a click opens the app's viewer over the whole board
  // (2026-12-07, Burak: a tile opens its picture, zooming out of it, not the editor).
  const pictures = useRef(new Map<string, string>()).current;
  const boxes = useRef(new Map<string, Element>()).current;
  const view: TileViewer = {
    register: (itemId, assetId, box) => {
      if (assetId) pictures.set(itemId, assetId);
      else pictures.delete(itemId);
      if (box) boxes.set(itemId, box);
      else boxes.delete(itemId);
    },
    open: (itemId) => {
      const shown = tiles.filter((t) => pictures.has(t.item.id));
      const index = shown.findIndex((t) => t.item.id === itemId);
      if (index < 0) return false;
      const images: LightboxImage[] = shown.map((t) => {
        const assetId = pictures.get(t.item.id) as string;
        return {
          assetId,
          caption: t.item.title,
          url: viewerUrl(assetId),
          preview: thumbUrl(assetId, 160),
        };
      });
      useAppStore.getState().openLightbox({
        images,
        index,
        sourceOf: (i) => {
          const id = shown[i]?.item.id;
          return id ? (boxes.get(id) ?? null) : null;
        },
        command: {
          label: "Düzenle",
          run: (i) => {
            const contentId = shown[i]?.item.contentId;
            if (contentId) {
              useAppStore.getState().closeLightbox();
              openPostDetail(contentId);
            }
          },
        },
      });
      return true;
    },
  };
  return (
    <div data-testid="plan-board" className="flex min-w-0 flex-1 flex-col gap-2.5 px-1 py-1">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-footnote">
        {busy ? (
          <Spinner size={11} />
        ) : done ? (
          <IconCheck size={12} strokeWidth={2.5} className="text-success" />
        ) : null}
        <span
          data-testid="plan-follow"
          className={cn("font-medium", done ? "text-fg" : "text-fg-2")}
        >
          {done ? "Üretim bitti: " : "Üretim: "}
          {boardSummary(tiles)}
        </span>
        {stuck.length > 0 && (
          <>
            <span className="min-w-0 truncate text-danger">· {stuck[0]?.detail ?? ""}</span>
            <button
              type="button"
              onClick={onRetry}
              className="font-medium text-accent-text hover:underline"
            >
              Yeniden dene
            </button>
          </>
        )}
        <button
          type="button"
          onClick={() => openPlanPage(plan.id, plan.brandId)}
          className="ml-auto shrink-0 text-fg-2 hover:text-fg hover:underline"
        >
          Planı aç
        </button>
      </div>
      <div
        className="h-[3px] overflow-hidden rounded-full bg-control"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={tiles.length}
        aria-valuenow={ready}
      >
        <div
          className="h-full rounded-full bg-accent transition-[width] duration-500"
          style={{ width: `${tiles.length ? (ready / tiles.length) * 100 : 0}%` }}
        />
      </div>
      <ul className="grid grid-cols-[repeat(auto-fill,minmax(112px,1fr))] gap-2">
        {tiles.map((tile, index) => (
          <Tile key={tile.item.id} tile={tile} view={view} seed={index} />
        ))}
      </ul>
    </div>
  );
}

export interface TileViewer {
  register(itemId: string, assetId: string | null, box: Element | null): void;
  /** Opens the viewer on the tile's picture; false: it has none yet. */
  open(itemId: string): boolean;
}

/** The tile with its post's picture; without the API (tests, previews) the state alone. */
export interface TileProps {
  tile: BoardTile;
  view: TileViewer;
  /** The tile's place on the board (its gradient's phase). */
  seed: number;
}

function Tile({ tile, view, seed }: TileProps) {
  const api = useContext(ApiContext);
  return api ? (
    <LiveTile tile={tile} view={view} seed={seed} />
  ) : (
    <TileView tile={tile} picture={null} view={view} seed={seed} />
  );
}

function LiveTile({ tile, view, seed }: TileProps) {
  const content = useContent(tile.item.contentId);
  const version = useVersion(tile.item.contentId, content.data?.currentVersion?.version);
  return (
    <TileView
      tile={tile}
      picture={version.data?.slides[0]?.renderedAssetId ?? null}
      view={view}
      seed={seed}
    />
  );
}

export function TileView({ tile, picture, view, seed }: TileProps & { picture: string | null }) {
  const { item, phase, detail } = tile;
  const working = phase !== "ready" && phase !== "stuck";
  // Being made: a soft drifting gradient under the design so far; a post in line drifts in grey
  // and a stuck one in red (Burak, 2026-12-07).
  const making = working && phase !== "waiting";
  const tone =
    phase === "waiting" ? "waiting" : phase === "stuck" ? "stuck" : making ? "making" : null;
  const edit = () => item.contentId && openPostDetail(item.contentId);
  return (
    <li className="min-w-0">
      <div className="group flex w-full min-w-0 flex-col gap-1.5 text-left">
        <button
          type="button"
          disabled={!item.contentId}
          onClick={() => {
            if (!(picture && view.open(item.id))) edit();
          }}
          aria-label={`Üretim panosu: ${item.title}, ${PHASE_LABEL[phase]}`}
          title={detail ?? undefined}
          ref={(el) => view.register(item.id, picture, el)}
          className="relative block w-full overflow-hidden rounded-[8px] bg-control shadow-[inset_0_0_0_1px_var(--border-hairline)]"
          style={{ aspectRatio: "3 / 4" }}
        >
          {tone && <MeshGradient seed={seed} tone={tone} />}
          {picture && (
            <img
              src={thumbUrl(picture, 160)}
              alt=""
              draggable={false}
              loading="lazy"
              className={cn(
                "relative size-full object-cover",
                making ? "opacity-35 mix-blend-luminosity" : working && "opacity-45",
              )}
            />
          )}
          {picture && (
            <span className="pointer-events-none absolute inset-0 bg-black/0 transition-colors duration-200 group-hover:bg-black/15" />
          )}
          {working && (
            <span
              className={cn(
                "absolute inset-0 flex flex-col items-center justify-center px-1.5 text-center text-caption",
                "font-medium text-(--mesh-text)",
              )}
            >
              {PHASE_LABEL[phase]}
            </span>
          )}
          {phase === "stuck" && (
            <span className="absolute inset-0 flex flex-col items-center justify-center gap-1.5 text-caption font-medium text-(--mesh-text)">
              <IconWarning size={14} />
              {PHASE_LABEL.stuck}
            </span>
          )}
        </button>
        <button
          type="button"
          disabled={!item.contentId}
          onClick={edit}
          className="min-w-0 text-left"
        >
          <span className="block truncate text-footnote font-medium text-fg hover:underline">
            {item.title}
          </span>
          <span className="block truncate text-caption text-fg-3">
            {item.date ? shortDate(item.date) : "—"}
            {phase === "ready" ? "" : ` · ${PHASE_LABEL[phase]}`}
          </span>
        </button>
      </div>
    </li>
  );
}
