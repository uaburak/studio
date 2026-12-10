// What a turn produced, once, at the end of the turn (lib/turns.ts `TurnProducts`): an accepted
// plan's production board, the posts and pictures side by side (one alone like Gemini's picture,
// two or more in a grid of at least four across), the turn's task list (task-card.tsx) under them
// (2026-12-10, Burak's Figma: pictures first, the steps below), the pictures of its posts as one
// fold, and its other jobs. Each job shows in one place only. A picture carries no line under it:
// its name shows over it on hover, and its "⋯" opens its details in a popover, not in the chat.
import type { WorkerPresence } from "@studio/contract";
import { ApprovalGroup } from "../../features/approvals/approval-card.tsx";
import { useApprovalActions, useApprovals } from "../../features/approvals/approvals-data.ts";
import { ChatPostCell } from "../../features/posts/chat-post-card.tsx";
import { chatPostKey } from "../../features/posts/chat-post-lightbox.ts";
import { assetUrl } from "../../lib/api.ts";
import { requestComposerInsert } from "../../lib/asset-drag.ts";
import { followState } from "../../lib/job-follow.ts";
import type { LightboxImage } from "../../lib/lightbox.ts";
import type { Cell, PictureCell, Turn } from "../../lib/turns.ts";
import { useJobsSnapshot } from "../../state/studio.tsx";
import { cn } from "../ui/controls.tsx";
import type { MenuEntry } from "../ui/menu.tsx";
import { type ImageZoom, useImageZoom } from "../ui/zoomable-image.tsx";
import { useNow } from "./blocks-clock.ts";
import type { CardActions } from "./cards.tsx";
import { FrameCaption, ProductFrame, singleWidth } from "./frame.tsx";
import { OtherJobs, StuckLine } from "./job-follow.tsx";
import { PlanBoard } from "./plan-board.tsx";
import { TaskCardView } from "./task-card.tsx";

export function TurnProducts({
  turn,
  controller,
  highlight,
  audience,
}: {
  turn: Turn;
  controller: Pick<CardActions, "generatePlan">;
  /** The message go-to-message highlights. */
  highlight: string | null;
  audience: "owner" | "client";
}) {
  const { plans, cells, approvals, jobs } = turn.products;
  const owner = audience !== "client";
  return (
    <>
      {turn.quietMessageIds.map((id) => (
        // Nothing of these messages is drawn on its own: go to message lands here.
        <span key={id} data-message-id={id} className="block" />
      ))}
      {plans.map((product) => (
        <PlanBoard key={product.key} product={product} controller={controller} />
      ))}
      <ProductGrid turnKey={turn.key} cells={cells} highlight={highlight} owner={owner} />
      {owner && approvals.length > 0 && (
        <div data-message-id={approvals[0]?.messageId}>
          <ApprovalGroup approvalIds={approvals.map((a) => a.approvalId)} />
        </div>
      )}
      {owner && <OtherJobs jobs={jobs} />}
      {/* Last, all through the reply: only the working line stands under it. */}
      {turn.tasks && <TaskCardView card={turn.tasks} />}
    </>
  );
}

/** The turn's posts and pictures: one alone at its own size, two or more four (or more) across. */
function ProductGrid({
  turnKey,
  cells,
  highlight,
  owner,
}: {
  turnKey: string;
  cells: readonly Cell[];
  highlight: string | null;
  owner: boolean;
}) {
  // The finished pictures page in the viewer, by their names.
  const shown = cells.filter(
    (c): c is PictureCell & { assetId: string } =>
      c.kind === "picture" && c.state === "done" && c.assetId !== null,
  );
  const images: LightboxImage[] = shown.map((c) => ({
    assetId: c.assetId,
    width: c.alias?.width ?? null,
    height: c.alias?.height ?? null,
    caption: c.alias ? `@${c.alias.alias}` : "Görsel",
    aliasId: c.alias?.id ?? null,
    // The owner's "Alanı düzelt" in the viewer (its approval request's picture).
    ...(owner && c.approvalId
      ? { fix: { kind: "approval" as const, approvalId: c.approvalId, assetId: c.assetId } }
      : {}),
  }));
  const zoom = useImageZoom(images);
  if (cells.length === 0) return null;
  const single = cells.length === 1;
  return (
    <div className="my-3.5">
      <div
        data-testid="product-grid"
        className={single ? "flex" : "grid grid-cols-4 items-start gap-2.5"}
      >
        {cells.map((cell, index) =>
          cell.kind === "post" ? (
            <ChatPostCell
              key={cell.key}
              cell={cell}
              cardKey={chatPostKey(turnKey, cell.key)}
              single={single}
              seed={index}
            />
          ) : (
            <PictureCellView
              key={cell.key}
              cell={cell}
              single={single}
              seed={index}
              zoom={zoom}
              zoomIndex={shown.indexOf(cell as PictureCell & { assetId: string })}
              highlighted={cell.messageId !== null && cell.messageId === highlight}
              details={owner}
            />
          ),
        )}
      </div>
    </div>
  );
}

/**
 * A picture asked on its own: its frame while it is made, then the picture. Nothing under it: its
 * name and its "⋯" show over its top edge on hover (and while its details are open).
 */
function PictureCellView({
  cell,
  single,
  seed,
  zoom,
  zoomIndex,
  highlighted,
  details,
}: {
  cell: PictureCell;
  single: boolean;
  seed: number;
  zoom: ImageZoom;
  /** Its place among the turn's finished pictures (-1: not finished). */
  zoomIndex: number;
  highlighted: boolean;
  /** The owner's chat: "⋯" opens the picture's check and Onayla / Reddet / Yeniden üret. */
  details: boolean;
}) {
  const { presence } = useJobsSnapshot();
  const now = useNow(5_000, cell.job?.status === "running");
  const tone = pictureTone(cell, presence, now);
  const name = cell.alias
    ? `@${cell.alias.alias}`
    : cell.expectedAlias
      ? `@${cell.expectedAlias}`
      : "Görsel";
  // A finished picture with a name: "İsteme ekle"; the owner also decides on it there.
  const hasMenu = !tone && cell.alias !== null;
  const pictureMenu = usePictureMenu(cell, details);
  return (
    <div
      data-picture={cell.key}
      data-message-id={cell.messageId ?? undefined}
      data-state={tone === "stuck" ? "failed" : cell.state}
      className={cn(
        "flex min-w-0 flex-col gap-1.5 rounded-[16px] transition-shadow duration-500",
        single ? cn("max-w-full", singleWidth(cell.ratio)) : "w-full",
        highlighted && "shadow-[0_0_0_4px_color-mix(in_srgb,var(--accent-subtle)_60%,transparent)]",
      )}
    >
      <div className="group/picture relative">
        <ProductFrame
          ratio={cell.ratio}
          tone={tone}
          src={!tone && cell.assetId ? assetUrl(cell.assetId) : null}
          seed={seed}
          label={
            tone === "stuck"
              ? "Görsel üretilemedi"
              : tone === "waiting"
                ? "Görsel sırada"
                : tone
                  ? "Görsel üretiliyor"
                  : `Görseli aç: ${name}`
          }
          frameRef={zoomIndex >= 0 ? zoom.ref(zoomIndex) : undefined}
          onClick={zoomIndex >= 0 ? (el) => zoom.open(zoomIndex, el) : undefined}
        />
        {tone !== "stuck" && (
          <FrameCaption
            name={name}
            note={cell.decision === "rejected" ? "reddedildi" : null}
            menu={hasMenu ? pictureMenu : null}
            menuLabel={`Görsel menüsü: ${name}`}
          />
        )}
      </div>
      {tone === "stuck" && <StuckLine job={cell.job} presence={presence} />}
    </div>
  );
}

/**
 * A picture's "⋯": a menu like a chat's own (2026-12-10, Burak). "İsteme ekle" writes its name
 * into the message box as if typed; the owner's decision on it (keep, drop, make again) follows.
 */
function usePictureMenu(cell: PictureCell, decide: boolean): () => MenuEntry[] {
  const approval = useApprovals(decide && cell.approvalId ? [cell.approvalId] : [])[0]?.data;
  const actions = useApprovalActions(approval);
  const status = approval?.status ?? cell.decision;
  return () => {
    const list: MenuEntry[] = [
      {
        id: "insert",
        label: "İsteme ekle",
        shortcut: "E",
        onSelect: () => cell.alias && requestComposerInsert(cell.alias.alias),
      },
    ];
    if (!decide || !approval) return list;
    const busy = actions.busy !== null;
    if (status === "pending" || status === "rejected") {
      list.push({ type: "separator" });
      list.push({
        id: "regenerate",
        label: "Yeniden üret",
        shortcut: "Y",
        disabled: busy,
        onSelect: () => void actions.regenerate({}),
      });
    }
    if (status === "pending") {
      list.push({
        id: "approve",
        label: "Sakla",
        shortcut: "S",
        disabled: busy,
        onSelect: () => void actions.approve(null),
      });
      list.push({
        id: "reject",
        label: "Sil",
        shortcut: "D",
        danger: true,
        disabled: busy,
        onSelect: () => void actions.reject(),
      });
    }
    return list;
  };
}

function pictureTone(cell: PictureCell, presence: WorkerPresence | null, now: number) {
  if (cell.state === "failed") return "stuck" as const;
  if (cell.state === "done") return null;
  if (cell.job && followState(cell.job, presence, now).kind === "stuck") return "stuck" as const;
  return cell.state === "queued" ? ("waiting" as const) : ("making" as const);
}
