// The profile grid's manual order (Instagram-like grid planner): press a tile and drag it to
// another place; the tiles make room as it moves (FLIP), a drop stores the order
// (`POST /api/brands/{id}/grid/reorder`, `contents.gridPosition`) and it stays after a restart,
// on the iPhone and for the chat agent (`reorder_posts` / `move_post` write the same field).
//
// A plain click, ⌘ / ⇧-click (picking), the right-click menu and the hover toolbar are untouched:
// a drag starts only once a pressed tile moves a few pixels without a modifier, and the click that
// ends a drag is swallowed. Esc puts the tile back.
import {
  type Content,
  dragTo,
  type GridOrder,
  type GridOrderItem,
  reorderInSlots,
} from "@studio/contract";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { describeError, useApi } from "../../lib/api.ts";
import { useAppStore } from "../../state/app-store.ts";
import { postKeys } from "./data.ts";

// --- pure helpers (tested) ---------------------------------------------------------------------

/** How far (px) a pressed tile moves before it is picked up. */
export const DRAG_THRESHOLD = 6;

export interface SlotRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** The slot under (or nearest to) the point: the index the dragged tile lands on. */
export function slotAt(slots: readonly SlotRect[], x: number, y: number): number {
  let best = -1;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (let i = 0; i < slots.length; i++) {
    const s = slots[i] as SlotRect;
    if (x >= s.left && x < s.left + s.width && y >= s.top && y < s.top + s.height) return i;
    const dx = x - (s.left + s.width / 2);
    const dy = y - (s.top + s.height / 2);
    const d = dx * dx + dy * dy;
    if (d < bestDistance) {
      bestDistance = d;
      best = i;
    }
  }
  return best;
}

/**
 * Positions the brand's posts get when `visible` (what the grid shows, in its new order) is
 * dropped: they take their slots in the brand's whole order, every post gets its index.
 */
export function optimisticPositions(
  brandOrder: readonly string[],
  visible: readonly string[],
): Map<string, number> {
  return new Map(reorderInSlots(brandOrder, visible).map((id, index) => [id, index]));
}

/** Auto-scroll speed (px per frame) near the scroll area's top / bottom edge. */
export function edgeScrollSpeed(y: number, top: number, bottom: number, edge = 64): number {
  if (y < top + edge) return -Math.ceil(((top + edge - y) / edge) * 18);
  if (y > bottom - edge) return Math.ceil(((y - (bottom - edge)) / edge) * 18);
  return 0;
}

// --- cache ------------------------------------------------------------------------------------

const CALENDAR_CONTENTS = ["calendar", "contents"] as const;

/** Put grid positions into every cached post list (posts, calendar) and the single posts. */
export function applyGridPositions(
  queryClient: QueryClient,
  positions: ReadonlyMap<string, number | null>,
): void {
  const patch = (c: Content): Content => {
    if (!positions.has(c.id)) return c;
    const gridPosition = positions.get(c.id) ?? null;
    return (c.gridPosition ?? null) === gridPosition ? c : { ...c, gridPosition };
  };
  for (const queryKey of [["posts", "contents"], CALENDAR_CONTENTS]) {
    queryClient.setQueriesData<Content[]>({ queryKey }, (list) => {
      if (!list) return list;
      let changed = false;
      const next = list.map((c) => {
        const p = patch(c);
        if (p !== c) changed = true;
        return p;
      });
      return changed ? next : list;
    });
  }
  for (const [id] of positions) {
    queryClient.setQueryData<Content>(postKeys.content(id), (c) => (c ? patch(c) : c));
  }
}

function positionsOf(items: readonly GridOrderItem[]): Map<string, number | null> {
  return new Map(items.map((i) => [i.id, i.gridPosition]));
}

/** Store a dropped order: at once in the caches, then on the server (its answer wins). */
export function useReorderGrid() {
  const api = useApi();
  const queryClient = useQueryClient();
  return useCallback(
    async (brandId: string, brandOrder: readonly string[], visible: readonly string[]) => {
      applyGridPositions(queryClient, optimisticPositions(brandOrder, visible));
      try {
        const grid: GridOrder = await api.contents.reorderGrid(brandId, {
          contentIds: [...visible],
        });
        applyGridPositions(queryClient, positionsOf(grid.items));
      } catch (error) {
        useAppStore
          .getState()
          .showToast({ message: `Sıra kaydedilemedi: ${describeError(error)}`, tone: "danger" });
        await queryClient.invalidateQueries({ queryKey: ["posts", "contents"] });
      }
    },
    [api, queryClient],
  );
}

// --- the drag ---------------------------------------------------------------------------------

export interface GridDragPreview {
  /** The list (brand group) being reordered. */
  group: string;
  /** The dragged post. */
  id: string;
  /** The group's ids in the order shown while dragging. */
  ids: string[];
}

interface DragSession {
  group: string;
  id: string;
  brandId: string;
  /** The group's ids when the drag began. */
  ids: string[];
  /** The order on screen now. */
  shown: string[];
  startX: number;
  startY: number;
  pointerX: number;
  pointerY: number;
  started: boolean;
  /** Slots in content coordinates (viewport at the start + the scroll since). */
  slots: SlotRect[];
  scrollTop0: number;
  offsetX: number;
  offsetY: number;
  ghost: HTMLElement | null;
  target: number;
  frame: number;
}

const SETTLE_MS = 180;
const FLIP_MS = 220;
const EASE = "cubic-bezier(0.2, 0, 0, 1)";

/**
 * Drag and drop over the board's tile lists. `itemRefs`: the tiles by post id; `scrollRef`: the
 * scrolling area; `onDrop(brandId, ids)`: the group's ids in their new order (only when changed).
 */
export function useGridDrag(options: {
  enabled: boolean;
  itemRefs: React.RefObject<Map<string, HTMLLIElement>>;
  scrollRef: React.RefObject<HTMLElement | null>;
  onDrop(brandId: string, ids: string[]): void;
}) {
  const [preview, setPreview] = useState<GridDragPreview | null>(null);
  const session = useRef<DragSession | null>(null);
  const suppressClick = useRef(false);
  const flipFrom = useRef<Map<string, DOMRect> | null>(null);
  const latest = useRef(options);
  latest.current = options;

  const tile = (id: string) => latest.current.itemRefs.current?.get(id) ?? null;

  /** Where the group's tiles are now (FLIP's "first"). */
  const snapshot = (ids: readonly string[]) => {
    const rects = new Map<string, DOMRect>();
    for (const id of ids) {
      const el = tile(id);
      if (el) rects.set(id, el.getBoundingClientRect());
    }
    flipFrom.current = rects;
  };

  // FLIP's "last, invert, play": every tile that moved glides from where it was.
  useLayoutEffect(() => {
    const from = flipFrom.current;
    flipFrom.current = null;
    if (!from) return;
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (reduce) return;
    for (const [id, first] of from) {
      const el = tile(id);
      if (!el) continue;
      const last = el.getBoundingClientRect();
      const dx = first.left - last.left;
      const dy = first.top - last.top;
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;
      el.animate?.(
        [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "translate(0, 0)" }],
        { duration: FLIP_MS, easing: EASE },
      );
    }
  });

  const contentY = (s: DragSession, clientY: number) =>
    clientY + ((latest.current.scrollRef.current?.scrollTop ?? 0) - s.scrollTop0);

  const placeGhost = (s: DragSession) => {
    if (!s.ghost) return;
    const x = s.pointerX - s.offsetX;
    const y = s.pointerY - s.offsetY;
    s.ghost.style.transform = `translate3d(${x}px, ${y}px, 0) scale(1.04)`;
  };

  const retarget = (s: DragSession) => {
    const index = slotAt(s.slots, s.pointerX, contentY(s, s.pointerY));
    if (index < 0 || index === s.target) return;
    s.target = index;
    const ids = dragTo(s.ids, s.id, index);
    snapshot(s.shown);
    s.shown = ids;
    setPreview({ group: s.group, id: s.id, ids });
  };

  const autoScroll = () => {
    const s = session.current;
    const area = latest.current.scrollRef.current;
    if (!s?.started || !area) return;
    const box = area.getBoundingClientRect();
    const speed = edgeScrollSpeed(s.pointerY, box.top, box.bottom);
    if (speed !== 0) {
      area.scrollTop += speed;
      retarget(s);
    }
    s.frame = requestAnimationFrame(autoScroll);
  };

  const begin = (s: DragSession) => {
    const el = tile(s.id);
    const area = latest.current.scrollRef.current;
    if (!el) return false;
    s.started = true;
    s.scrollTop0 = area?.scrollTop ?? 0;
    s.slots = s.ids.map((id) => {
      const r = tile(id)?.getBoundingClientRect();
      return r
        ? { left: r.left, top: r.top, width: r.width, height: r.height }
        : { left: 0, top: 0, width: 0, height: 0 };
    });
    s.target = s.ids.indexOf(s.id);
    const rect = el.getBoundingClientRect();
    s.offsetX = s.startX - rect.left;
    s.offsetY = s.startY - rect.top;
    // The ghost: a copy of the tile's picture under the pointer, lifted.
    const media = el.querySelector("[data-media]") ?? el;
    const ghost = document.createElement("div");
    ghost.setAttribute("aria-hidden", "true");
    ghost.dataset.gridGhost = "";
    Object.assign(ghost.style, {
      position: "fixed",
      left: "0px",
      top: "0px",
      width: `${rect.width}px`,
      height: `${rect.height}px`,
      zIndex: "1000",
      pointerEvents: "none",
      overflow: "hidden",
      borderRadius: "6px",
      boxShadow: "0 18px 40px rgb(0 0 0 / 0.35), 0 2px 8px rgb(0 0 0 / 0.25)",
      willChange: "transform",
    });
    const copy = media.cloneNode(true) as HTMLElement;
    copy.style.width = "100%";
    copy.style.height = "100%";
    ghost.appendChild(copy);
    document.body.appendChild(ghost);
    s.ghost = ghost;
    placeGhost(s);
    ghost.animate?.(
      [
        { transform: `translate3d(${rect.left}px, ${rect.top}px, 0) scale(1)` },
        { transform: ghost.style.transform },
      ],
      { duration: 120, easing: EASE },
    );
    el.dataset.gridDragging = "";
    document.body.style.userSelect = "none";
    document.body.style.cursor = "grabbing";
    setPreview({ group: s.group, id: s.id, ids: s.ids });
    s.frame = requestAnimationFrame(autoScroll);
    return true;
  };

  const finish = (commit: boolean) => {
    const s = session.current;
    session.current = null;
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    window.removeEventListener("pointercancel", onCancel);
    window.removeEventListener("keydown", onKey, true);
    if (!s?.started) return;
    cancelAnimationFrame(s.frame);
    document.body.style.userSelect = "";
    document.body.style.cursor = "";
    // The click that ends the drag must not open the viewer.
    suppressClick.current = true;
    setTimeout(() => {
      suppressClick.current = false;
    }, 0);
    const ids = commit ? s.shown : s.ids;
    const changed = ids.some((id, i) => id !== s.ids[i]);
    snapshot(s.shown);
    if (changed) latest.current.onDrop(s.brandId, ids);
    setPreview(null);
    // The ghost settles into the tile's place, then the tile shows again.
    const ghost = s.ghost;
    requestAnimationFrame(() => {
      const el = tile(s.id);
      const done = () => {
        ghost?.remove();
        if (el) delete el.dataset.gridDragging;
      };
      const to = el?.getBoundingClientRect();
      if (!ghost || !to || !ghost.animate) return done();
      const animation = ghost.animate(
        [
          { transform: ghost.style.transform },
          { transform: `translate3d(${to.left}px, ${to.top}px, 0) scale(1)` },
        ],
        { duration: SETTLE_MS, easing: EASE, fill: "forwards" },
      );
      animation.onfinish = done;
      animation.oncancel = done;
    });
  };

  function onMove(event: PointerEvent) {
    const s = session.current;
    if (!s) return;
    s.pointerX = event.clientX;
    s.pointerY = event.clientY;
    if (!s.started) {
      const moved = Math.hypot(event.clientX - s.startX, event.clientY - s.startY);
      if (moved < DRAG_THRESHOLD) return;
      if (!begin(s)) return finish(false);
    }
    event.preventDefault();
    placeGhost(s);
    retarget(s);
  }
  function onUp() {
    finish(true);
  }
  function onCancel() {
    finish(false);
  }
  function onKey(event: KeyboardEvent) {
    if (event.key !== "Escape" || !session.current?.started) return;
    event.preventDefault();
    event.stopPropagation();
    finish(false);
  }

  /** Props of one tile list (`group`: its key; `ids`: its posts in order). */
  // The handlers read everything through refs: one identity for the board's lifetime.
  const listProps = useCallback(
    (group: string, ids: readonly string[]) => ({
      onPointerDown: (event: React.PointerEvent<HTMLElement>) => {
        if (!latest.current.enabled || session.current) return;
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
          return;
        const target = event.target as Element;
        // The tile's own controls (Düzenle, Yeniden dene) keep their press.
        if (target.closest('[role="toolbar"], [data-no-drag]')) return;
        const li = target.closest<HTMLLIElement>("li[data-card-id]");
        const id = li?.dataset.cardId;
        const brandId = li?.dataset.brandId;
        if (!li || !id || !brandId || !ids.includes(id)) return;
        session.current = {
          group,
          id,
          brandId,
          ids: [...ids],
          shown: [...ids],
          startX: event.clientX,
          startY: event.clientY,
          pointerX: event.clientX,
          pointerY: event.clientY,
          started: false,
          slots: [],
          scrollTop0: 0,
          offsetX: 0,
          offsetY: 0,
          ghost: null,
          target: -1,
          frame: 0,
        };
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
        window.addEventListener("pointercancel", onCancel);
        window.addEventListener("keydown", onKey, true);
      },
      onClickCapture: (event: React.MouseEvent) => {
        if (!suppressClick.current) return;
        event.preventDefault();
        event.stopPropagation();
      },
    }),
    [],
  );

  /** The group's cards in the order shown (the drag's preview while one is on). */
  const ordered = useCallback(
    <T extends { id: string }>(group: string, cards: readonly T[]): readonly T[] => {
      if (!preview || preview.group !== group) return cards;
      const byId = new Map(cards.map((c) => [c.id, c]));
      const out = preview.ids.flatMap((id) => {
        const c = byId.get(id);
        return c ? [c] : [];
      });
      return out.length === cards.length ? out : cards;
    },
    [preview],
  );

  return useMemo(
    () => ({ preview, dragging: preview !== null, listProps, ordered }),
    [preview, listProps, ordered],
  );
}
