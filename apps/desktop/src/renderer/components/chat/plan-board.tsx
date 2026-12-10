// An accepted plan in production: its one view in the chat (2026-12-10, Burak: "kabul edilen plan
// tek görünüm"). One frame per post from the start, in the post's shape: grey while in line,
// then its stages as in a chat post (features/posts/post-stage.ts: its design purple, the
// design over its picture's orange gradient, the checks' teal scan), its picture once it is
// really ready; a failed one red with one line and
// "Yeniden dene". The count says only what is really ready; at the end the board is the batch.
import { useContext, useRef, useState } from "react";
import { ApprovalPanel } from "../../features/approvals/approval-card.tsx";
import { useContent, useVersion } from "../../features/posts/data.ts";
import { usePostFrame } from "../../features/posts/post-stage.ts";
import { openPlanPage, openPostDetail } from "../../features/posts/store.ts";
import { ApiContext, assetUrl, describeError } from "../../lib/api.ts";
import { shortDate } from "../../lib/format.ts";
import { followState } from "../../lib/job-follow.ts";
import type { LightboxImage } from "../../lib/lightbox.ts";
import { type PlanProduct, type PlanTile, typeRatio } from "../../lib/turns.ts";
import { useAppStore } from "../../state/app-store.ts";
import { useJobsSnapshot } from "../../state/studio.tsx";
import { useNow } from "./blocks-clock.ts";
import type { CardActions } from "./cards.tsx";
import { FrameCaption, ProductFrame } from "./frame.tsx";
import { StuckLine } from "./job-follow.tsx";

/** "6/10 hazır"; done: "10 post hazır". */
export function boardSummary(tiles: readonly Pick<PlanTile, "state">[]): string {
  const ready = tiles.filter((t) => t.state === "done").length;
  if (tiles.length > 0 && ready === tiles.length) return `${ready} post hazır`;
  return `Üretim: ${ready}/${tiles.length} hazır`;
}

export function PlanBoard({
  product,
  controller,
}: {
  product: PlanProduct;
  controller: Pick<CardActions, "generatePlan">;
}) {
  const { plan, tiles } = product;
  const ready = tiles.filter((t) => t.state === "done").length;
  const [selected, setSelected] = useState<string | null>(null);
  const selectedTile = tiles.find((t) => t.item.id === selected) ?? null;
  // Each tile's picture and its frame: a click opens the app's viewer over the whole board.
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
        return { assetId, caption: t.item.title, url: assetUrl(assetId) };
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
    <section data-testid="plan-board" data-plan={plan.id} className="my-3.5 flex flex-col gap-2.5">
      <div className="flex min-w-0 items-baseline gap-2">
        <span className="min-w-0 truncate text-body font-medium text-fg">
          {plan.title || "İçerik planı"}
        </span>
        <span className="shrink-0 text-footnote text-fg-3">
          {shortDate(plan.periodStart)} – {shortDate(plan.periodEnd)}
        </span>
        <button
          type="button"
          onClick={() => openPlanPage(plan.id, plan.brandId)}
          className="ml-auto shrink-0 text-footnote text-fg-2 hover:text-fg hover:underline"
        >
          Planı aç
        </button>
      </div>
      <div className="flex flex-col gap-1.5">
        <span data-testid="plan-follow" className="text-footnote text-fg-2">
          {boardSummary(tiles)}
        </span>
        <div
          className="h-[3px] overflow-hidden rounded-full bg-control"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={tiles.length}
          aria-valuenow={ready}
        >
          <div
            className="h-full rounded-full bg-fg-3 transition-[width] duration-500"
            style={{ width: `${tiles.length ? (ready / tiles.length) * 100 : 0}%` }}
          />
        </div>
      </div>
      <ul className="grid grid-cols-4 items-start gap-2.5">
        {tiles.map((tile, index) => (
          <Tile
            key={tile.item.id}
            tile={tile}
            view={view}
            seed={index}
            selected={selected === tile.item.id}
            onSelect={() => setSelected(selected === tile.item.id ? null : tile.item.id)}
            onRetry={() => void controller.generatePlan(plan)}
          />
        ))}
      </ul>
      {selectedTile && selectedTile.approvalIds.length > 0 && (
        <ApprovalPanel approvalIds={selectedTile.approvalIds} pictures />
      )}
    </section>
  );
}

export interface TileViewer {
  register(itemId: string, assetId: string | null, box: Element | null): void;
  /** Opens the viewer on the tile's picture; false: it has none yet. */
  open(itemId: string): boolean;
}

interface TileProps {
  tile: PlanTile;
  view: TileViewer;
  /** The tile's place on the board (its gradient's phase). */
  seed: number;
  selected: boolean;
  onSelect(): void;
  onRetry(): void;
}

/** The tile with its post's picture; without the API (tests, previews) the state alone. */
function Tile(props: TileProps) {
  const api = useContext(ApiContext);
  return api ? <LiveTile {...props} /> : <TileView {...props} picture={null} html={null} />;
}

function LiveTile(props: TileProps) {
  const api = useContext(ApiContext);
  const content = useContent(props.tile.item.contentId);
  const version = useVersion(props.tile.item.contentId, content.data?.currentVersion?.version);
  const slide = version.data?.slides[0];
  const { batch } = props.tile;
  const contentId = props.tile.item.contentId;
  const [sending, setSending] = useState(false);
  // "Şimdi üret": the pictures waiting in the Batch API are queued the usual way now; when the
  // batch ends, the Mac's worker sees these newer jobs and queues nothing twice.
  const produceNow =
    api && batch && contentId && batch.job.brandId && !sending
      ? async () => {
          setSending(true);
          try {
            for (const item of batch.items) {
              await api.jobs.create({
                type: "image.generate",
                brandId: batch.job.brandId as string,
                contentId,
                payload: item.payload,
              });
            }
          } catch (error) {
            useAppStore.getState().showToast({ message: describeError(error), tone: "danger" });
          } finally {
            setSending(false);
          }
        }
      : undefined;
  return (
    <TileView
      {...props}
      picture={slide?.renderedAssetId ?? null}
      html={slide?.html ?? null}
      onProduceNow={produceNow}
    />
  );
}

/** The tile's short line while it is not ready. */
export function tileNote(input: {
  ready: boolean;
  tone: string | null | undefined;
  awaitsApproval: boolean;
  batchWaiting: boolean;
  batchNote: string | null | undefined;
}): string | null {
  if (input.ready) return null;
  if (input.batchWaiting) return "toplu üretimde bekliyor";
  if (input.tone === "waiting") return "sırada";
  if (input.awaitsApproval) return "görsel onay bekliyor";
  if (input.batchNote) return "toplu üretim olmadı, hızlı yoldan üretiliyor";
  return "üretiliyor";
}

export function TileView({
  tile,
  picture,
  html,
  view,
  seed,
  selected,
  onSelect,
  onRetry,
  onProduceNow,
}: TileProps & {
  picture: string | null;
  html: string | null;
  /** "Şimdi üret" on a post waiting in the Batch API. */
  onProduceNow?: (() => Promise<void>) | undefined;
}) {
  const { item } = tile;
  const { presence } = useJobsSnapshot();
  const busy = tile.state === "queued" || tile.state === "making";
  const now = useNow(5_000, busy && tile.job?.status === "running");
  const stalled = busy && tile.job ? followState(tile.job, presence, now).kind === "stuck" : false;
  const failed = tile.state === "failed" || stalled;
  const frame = usePostFrame({
    contentId: item.contentId,
    live: true,
    state: busy ? (tile.state === "queued" ? "queued" : "making") : null,
    stage: tile.stage,
    failed,
    cover: picture,
    html,
  });
  const { tone } = frame;
  // The viewer and the caption are the finished post's.
  const shown = frame.ready ? picture : null;
  const note = tileNote({
    ready: frame.ready,
    tone,
    awaitsApproval: frame.awaitsApproval,
    batchWaiting: Boolean(tile.batch),
    batchNote: tile.batchNote,
  });
  const edit = () => item.contentId && openPostDetail(item.contentId);
  return (
    <li className="flex min-w-0 flex-col gap-1.5" data-state={failed ? "failed" : tile.state}>
      <div className="group/picture relative">
        <ProductFrame
          ratio={typeRatio(item.contentType)}
          tone={tone}
          src={!tone && picture ? assetUrl(picture) : null}
          design={frame.design}
          slot={frame.slot}
          scan={frame.scan}
          seed={seed}
          label={`${item.title}: ${failed ? "üretilemedi" : (note ?? "hazır")}`}
          frameRef={(el) => view.register(item.id, shown, el)}
          onClick={
            item.contentId
              ? () => {
                  if (!(shown && view.open(item.id))) edit();
                }
              : undefined
          }
        />
        {!failed && (
          <FrameCaption
            name={item.title}
            note={note}
            menu={() => [
              ...(item.contentId
                ? [{ id: "open", label: "Postu aç", shortcut: "O", onSelect: edit }]
                : []),
              ...(tile.batch && onProduceNow
                ? [
                    {
                      id: "now",
                      label: "Şimdi üret (hızlı yol, tam fiyat)",
                      shortcut: "Ş",
                      onSelect: () => void onProduceNow(),
                    },
                  ]
                : []),
              ...(tile.approvalIds.length > 0
                ? [
                    {
                      id: "details",
                      label: selected ? "Görsel ayrıntısını kapat" : "Görsel ayrıntısı",
                      shortcut: "G",
                      onSelect: onSelect,
                    },
                  ]
                : []),
            ]}
            menuLabel={`Post menüsü: ${item.title}`}
            pinned={selected}
          />
        )}
      </div>
      {failed && (
        <div className="flex h-5 min-w-0 items-center gap-1">
          <StuckLine
            job={tile.job}
            presence={presence}
            detail={tile.detail}
            onRetry={tile.state === "failed" ? onRetry : undefined}
          />
        </div>
      )}
    </li>
  );
}
