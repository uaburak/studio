/**
 * The profile grid's manual order (Instagram-like grid planner): `contents.gridPosition`.
 *
 * One rule for every surface (the Mac's grid, the iPhone, the API, the chat agent):
 *   1. posts with a position come first, by position;
 *   2. posts without one (never ordered: new posts) follow, as before ordering existed: by their
 *      day (schedule, else the plan item's date; undated last), then creation time.
 * The desktop and the iPhone then show this order per tab (posts / Reels / stories) and month.
 *
 * Writes go through `POST /api/brands/{id}/grid/reorder` (the listed posts take the slots they
 * hold now, in the given order: a filtered view reorders only what it shows) and
 * `POST /api/brands/{id}/grid/move` (one post before / after another). Both store a position for
 * every post of the brand, so the order no longer shifts when a post gets a date.
 */
import { z } from "zod";
import { EntityId } from "./common.ts";
import { ContentStatus, ContentType } from "./content.ts";

/** Most posts one reorder may name. */
export const MAX_GRID_REORDER = 1000;

export const GridOrderItem = z
  .object({
    id: EntityId,
    type: ContentType,
    title: z.string(),
    status: ContentStatus,
    /** The stored position (null: never ordered, placed by its day / creation time). */
    gridPosition: z.number().int().nullable(),
  })
  .meta({ id: "GridOrderItem" });
export type GridOrderItem = z.infer<typeof GridOrderItem>;

/** The brand's posts (trash left out) in grid order, first tile first. */
export const GridOrder = z
  .object({ brandId: EntityId, items: z.array(GridOrderItem) })
  .meta({ id: "GridOrder" });
export type GridOrder = z.infer<typeof GridOrder>;

export const GridReorder = z
  .object({
    /**
     * Posts of the brand in their new order. They take the grid slots they hold now (the others
     * stay where they are): the whole grid, or what a filtered view shows.
     */
    contentIds: z.array(EntityId).min(1).max(MAX_GRID_REORDER),
  })
  .refine((v) => new Set(v.contentIds).size === v.contentIds.length, {
    message: "a post is named twice",
    path: ["contentIds"],
  })
  .meta({ id: "GridReorder" });
export type GridReorder = z.input<typeof GridReorder>;

export const GridMove = z
  .object({
    contentId: EntityId,
    /** Put it right before this post (in grid order: the tile before it). */
    beforeId: EntityId.optional(),
    /** Put it right after this post. */
    afterId: EntityId.optional(),
  })
  .refine((v) => (v.beforeId === undefined) !== (v.afterId === undefined), {
    message: "give exactly one of beforeId / afterId",
  })
  .refine((v) => v.beforeId !== v.contentId && v.afterId !== v.contentId, {
    message: "a post cannot move next to itself",
  })
  .meta({ id: "GridMove" });
export type GridMove = z.input<typeof GridMove>;

/** What the grid order of one post depends on. */
export interface GridSortKey {
  id: string;
  gridPosition?: number | null | undefined;
  /** Its publication day (ms): the schedule, else the plan's date; null: undated. */
  day: number | null;
  /** Creation time (ms). */
  createdAt: number;
}

/** The grid's comparator (see the file comment). */
export function compareGridOrder(a: GridSortKey, b: GridSortKey): number {
  const x = a.gridPosition ?? null;
  const y = b.gridPosition ?? null;
  if (x !== null && y !== null && x !== y) return x - y;
  if (x !== null && y === null) return -1;
  if (x === null && y !== null) return 1;
  if (x === null) {
    if (a.day !== null && b.day !== null && a.day !== b.day) return a.day - b.day;
    if (a.day !== null && b.day === null) return -1;
    if (a.day === null && b.day !== null) return 1;
  }
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * `ids` take the slots they hold in `order`, in their new order; every other post stays put.
 * Ids not in `order` are ignored.
 */
export function reorderInSlots(order: readonly string[], ids: readonly string[]): string[] {
  const known = new Set(order);
  const moving = ids.filter((id) => known.has(id));
  const set = new Set(moving);
  const next = [...order];
  let k = 0;
  for (let i = 0; i < next.length; i++) {
    const id = next[i];
    if (id !== undefined && set.has(id)) next[i] = moving[k++] as string;
  }
  return next;
}

/** `id` moved right before `beforeId` or right after `afterId` (unknown ids: no change). */
export function moveInOrder(
  order: readonly string[],
  id: string,
  target: { beforeId?: string | undefined; afterId?: string | undefined },
): string[] {
  const anchor = target.beforeId ?? target.afterId;
  if (!anchor || anchor === id || !order.includes(id) || !order.includes(anchor)) return [...order];
  const rest = order.filter((x) => x !== id);
  const at = rest.indexOf(anchor) + (target.beforeId ? 0 : 1);
  rest.splice(at, 0, id);
  return rest;
}

/**
 * The visible list after dragging `id` to `toIndex` (the index it lands on in `visible`): what a
 * drop sends (`GridReorder` with the new visible list).
 */
export function dragTo(visible: readonly string[], id: string, toIndex: number): string[] {
  const from = visible.indexOf(id);
  if (from < 0) return [...visible];
  const rest = visible.filter((x) => x !== id);
  const at = Math.max(0, Math.min(rest.length, toIndex));
  rest.splice(at, 0, id);
  return rest;
}

/** Positions to store: index of each id in `order` (0-based). */
export function gridPositions(order: readonly string[]): Map<string, number> {
  return new Map(order.map((id, i) => [id, i]));
}
