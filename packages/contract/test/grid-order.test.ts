import { describe, expect, it } from "vitest";
import {
  compareGridOrder,
  dragTo,
  GridMove,
  GridReorder,
  type GridSortKey,
  moveInOrder,
  reorderInSlots,
} from "../src/grid-order.ts";

const key = (id: string, over: Partial<GridSortKey> = {}): GridSortKey => ({
  id,
  gridPosition: null,
  day: null,
  createdAt: 0,
  ...over,
});

describe("grid order", () => {
  it("puts positioned posts first, the rest by day (undated last) then creation", () => {
    const keys = [
      key("new", { createdAt: 50 }),
      key("dated-late", { day: 200, createdAt: 1 }),
      key("second", { gridPosition: 1, day: 10 }),
      key("dated-early", { day: 100, createdAt: 9 }),
      key("first", { gridPosition: 0, createdAt: 99 }),
      key("old", { createdAt: 5 }),
    ];
    expect([...keys].sort(compareGridOrder).map((k) => k.id)).toEqual([
      "first",
      "second",
      "dated-early",
      "dated-late",
      "old",
      "new",
    ]);
  });

  it("reorders the named posts in the slots they hold", () => {
    expect(reorderInSlots(["a", "b", "c", "d", "e"], ["e", "c", "a"])).toEqual([
      "e",
      "b",
      "c",
      "d",
      "a",
    ]);
    expect(reorderInSlots(["boro", "hierro", "zenfer"], ["hierro", "boro"])).toEqual([
      "hierro",
      "boro",
      "zenfer",
    ]);
    expect(reorderInSlots(["a", "b"], ["x", "b", "a"])).toEqual(["b", "a"]);
  });

  it("moves one post before / after another", () => {
    const order = ["a", "b", "c", "d"];
    expect(moveInOrder(order, "d", { beforeId: "b" })).toEqual(["a", "d", "b", "c"]);
    expect(moveInOrder(order, "a", { afterId: "c" })).toEqual(["b", "c", "a", "d"]);
    expect(moveInOrder(order, "a", { afterId: "zz" })).toEqual(order);
  });

  it("drags a tile to an index of the visible list", () => {
    expect(dragTo(["a", "b", "c", "d"], "a", 2)).toEqual(["b", "c", "a", "d"]);
    expect(dragTo(["a", "b", "c", "d"], "d", 0)).toEqual(["d", "a", "b", "c"]);
    expect(dragTo(["a", "b"], "a", 99)).toEqual(["b", "a"]);
  });

  it("validates reorder and move bodies", () => {
    expect(GridReorder.safeParse({ contentIds: ["a", "a"] }).success).toBe(false);
    expect(GridReorder.safeParse({ contentIds: [] }).success).toBe(false);
    expect(GridMove.safeParse({ contentId: "a" }).success).toBe(false);
    expect(GridMove.safeParse({ contentId: "a", beforeId: "a" }).success).toBe(false);
    expect(GridMove.safeParse({ contentId: "a", afterId: "b" }).success).toBe(true);
  });
});
