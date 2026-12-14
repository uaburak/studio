import type { ApiClient, Brand, Content, GridOrder } from "@studio/contract";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildBoard } from "../../src/renderer/features/posts/board.ts";
import { postKeys } from "../../src/renderer/features/posts/data.ts";
import {
  applyGridPositions,
  edgeScrollSpeed,
  optimisticPositions,
  slotAt,
} from "../../src/renderer/features/posts/grid-reorder.ts";
import { Board } from "../../src/renderer/features/posts/posts-page.tsx";
import { usePostsStore } from "../../src/renderer/features/posts/store.ts";
import { ApiContext } from "../../src/renderer/lib/api.ts";
import { useAppStore } from "../../src/renderer/state/app-store.ts";
import { content, schedule } from "./post-fixtures.ts";

const NOW = new Date("2026-11-17T10:00:00.000Z");
const brands = [{ id: "b1", name: "MTM Agro", status: "active" }] as Brand[];

const post = (id: string, title: string, createdAt: string, over: Partial<Content> = {}) =>
  content({ id, title, createdAt, ...over });

describe("grid order on the board", () => {
  it("puts ordered posts first by their place, the rest as before (day, then creation)", () => {
    const contents = [
      post("boro", "Boro", "2026-11-02T09:00:00.000Z"),
      post("hierro", "Hierro", "2026-11-02T09:01:00.000Z"),
      post("zenfer", "Zenfer", "2026-11-02T09:02:00.000Z"),
      post("zinc", "Zinc", "2026-11-01T09:00:00.000Z"),
    ];
    // Before any ordering: the day (zinc has a schedule), then creation.
    const before = buildBoard({
      contents,
      schedules: [schedule({ contentId: "zinc", scheduledAt: "2026-11-05T10:00:00.000Z" })],
    });
    expect(before.map((c) => c.id)).toEqual(["zinc", "boro", "hierro", "zenfer"]);

    const ordered = buildBoard({
      contents: contents.map((c) =>
        c.id === "hierro"
          ? { ...c, gridPosition: 0 }
          : c.id === "boro"
            ? { ...c, gridPosition: 1 }
            : c,
      ),
    });
    expect(ordered.map((c) => c.id)).toEqual(["hierro", "boro", "zinc", "zenfer"]);
  });
});

describe("grid drag helpers", () => {
  const slots = [0, 1, 2, 3, 4, 5].map((i) => ({
    left: (i % 3) * 100,
    top: Math.floor(i / 3) * 130,
    width: 100,
    height: 130,
  }));

  it("finds the slot under the pointer, or the nearest one", () => {
    expect(slotAt(slots, 50, 60)).toBe(0);
    expect(slotAt(slots, 250, 200)).toBe(5);
    expect(slotAt(slots, 150, 140)).toBe(4);
    expect(slotAt(slots, 999, 999)).toBe(5);
    expect(slotAt(slots, -50, -50)).toBe(0);
    expect(slotAt([], 0, 0)).toBe(-1);
  });

  it("gives every post of the brand its new place", () => {
    const positions = optimisticPositions(["a", "b", "c", "d", "e"], ["d", "b"]);
    expect([...positions]).toEqual([
      ["a", 0],
      ["d", 1],
      ["c", 2],
      ["b", 3],
      ["e", 4],
    ]);
  });

  it("scrolls near the edges only", () => {
    expect(edgeScrollSpeed(500, 0, 1000)).toBe(0);
    expect(edgeScrollSpeed(10, 0, 1000)).toBeLessThan(0);
    expect(edgeScrollSpeed(990, 0, 1000)).toBeGreaterThan(0);
  });

  it("patches the cached post lists and single posts", () => {
    const queryClient = new QueryClient();
    const a = post("a", "A", "2026-11-02T09:00:00.000Z");
    const b = post("b", "B", "2026-11-02T09:01:00.000Z");
    queryClient.setQueryData(postKeys.contents("b1"), [a, b]);
    queryClient.setQueryData(postKeys.content("b"), b);
    applyGridPositions(
      queryClient,
      new Map([
        ["a", 1],
        ["b", 0],
      ]),
    );
    expect(
      queryClient.getQueryData<Content[]>(postKeys.contents("b1"))?.map((c) => c.gridPosition),
    ).toEqual([1, 0]);
    expect(queryClient.getQueryData<Content>(postKeys.content("b"))?.gridPosition).toBe(0);
  });
});

// --- drag and drop in the grid (jsdom: tiles get a 3-column layout from their DOM order) ---------

const realRect = HTMLElement.prototype.getBoundingClientRect;

function tileRect(li: Element): DOMRect {
  const index = Array.from(li.parentElement?.children ?? []).indexOf(li);
  const left = (index % 3) * 100;
  const top = Math.floor(index / 3) * 130;
  return {
    left,
    top,
    x: left,
    y: top,
    width: 100,
    height: 130,
    right: left + 100,
    bottom: top + 130,
    toJSON: () => ({}),
  } as DOMRect;
}

beforeEach(() => {
  usePostsStore.setState({
    month: null,
    filter: "all",
    query: "",
    selectedId: null,
    opened: null,
    picked: [],
    anchorId: null,
    trash: false,
    allBrands: false,
    profileTab: "grid",
  });
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    const li = this.closest("li[data-card-id]");
    return li ? tileRect(li) : realRect.call(this);
  };
});

afterEach(() => {
  // A ghost settles on the next frame; one left by a test is not the next test's.
  for (const ghost of document.querySelectorAll("[data-grid-ghost]")) ghost.remove();
  HTMLElement.prototype.getBoundingClientRect = realRect;
  document.body.style.userSelect = "";
  document.body.style.cursor = "";
});

function renderBoard(contents: Content[], api: Partial<ApiClient["contents"]>) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(postKeys.contents("b1"), contents);
  function Harness() {
    // The board follows the cached list, as useBoard does.
    const list = useQuery({
      queryKey: postKeys.contents("b1"),
      queryFn: () => contents,
      staleTime: Number.POSITIVE_INFINITY,
    });
    return (
      <Board
        cards={buildBoard({ contents: list.data ?? [] })}
        loading={false}
        error={null}
        onRetry={() => undefined}
        brands={brands}
        brandName={(id) => brands.find((b) => b.id === id)?.name}
        grouped={false}
        brandId="b1"
        now={NOW}
      />
    );
  }
  render(
    <QueryClientProvider client={queryClient}>
      <ApiContext.Provider value={{ contents: api } as unknown as ApiClient}>
        <Harness />
      </ApiContext.Provider>
    </QueryClientProvider>,
  );
  return { queryClient };
}

const order = () =>
  screen
    .getAllByRole("listitem")
    .map((li) => li.dataset.cardId)
    .filter(Boolean);
const tile = (id: string) =>
  screen.getAllByRole("listitem").find((li) => li.dataset.cardId === id) as HTMLElement;

const three = () => [
  post("boro", "Boro", "2026-11-02T09:00:00.000Z"),
  post("hierro", "Hierro", "2026-11-02T09:01:00.000Z"),
  post("zenfer", "Zenfer", "2026-11-02T09:02:00.000Z"),
];

describe("dragging a tile", () => {
  it("moves Hierro in front of Boro, stores the order and keeps it", async () => {
    const reorderGrid = vi.fn(
      async (brandId: string, _input: { contentIds: string[] }): Promise<GridOrder> => ({
        brandId,
        items: ["hierro", "boro", "zenfer"].map((id, i) => ({
          id,
          type: "post",
          title: id,
          status: "draft",
          gridPosition: i,
        })),
      }),
    );
    const { queryClient } = renderBoard(three(), { reorderGrid } as never);
    expect(order()).toEqual(["boro", "hierro", "zenfer"]);

    const lightbox = vi.spyOn(useAppStore.getState(), "openLightbox");
    const media = tile("hierro").querySelector("button") as HTMLElement;
    // Press Hierro (slot 1) and drag it to slot 0.
    fireEvent.pointerDown(media, { button: 0, clientX: 150, clientY: 60, pointerId: 1 });
    fireEvent.pointerMove(window, { clientX: 140, clientY: 60, pointerId: 1 });
    expect(document.querySelector("[data-grid-ghost]")).not.toBeNull();
    fireEvent.pointerMove(window, { clientX: 40, clientY: 60, pointerId: 1 });
    expect(order()).toEqual(["hierro", "boro", "zenfer"]);
    fireEvent.pointerUp(window, { clientX: 40, clientY: 60, pointerId: 1 });
    // The click that ends the drag does not open the viewer.
    fireEvent.click(media);
    expect(lightbox).not.toHaveBeenCalled();

    await waitFor(() => expect(reorderGrid).toHaveBeenCalledTimes(1));
    expect(reorderGrid).toHaveBeenCalledWith("b1", { contentIds: ["hierro", "boro", "zenfer"] });
    expect(order()).toEqual(["hierro", "boro", "zenfer"]);
    const cached = queryClient.getQueryData<Content[]>(postKeys.contents("b1")) ?? [];
    expect(Object.fromEntries(cached.map((c) => [c.id, c.gridPosition]))).toEqual({
      hierro: 0,
      boro: 1,
      zenfer: 2,
    });
    lightbox.mockRestore();
  });

  it("leaves a plain click, ⌘-click and Esc alone", async () => {
    const reorderGrid = vi.fn();
    renderBoard(three(), { reorderGrid } as never);
    const button = (id: string) => tile(id).querySelector("button") as HTMLElement;

    // ⌘-click picks; no drag starts even when the pointer moves.
    fireEvent.pointerDown(button("boro"), { button: 0, metaKey: true, clientX: 50, clientY: 60 });
    fireEvent.pointerMove(window, { clientX: 250, clientY: 60 });
    expect(document.querySelector("[data-grid-ghost]")).toBeNull();
    fireEvent.pointerUp(window, { clientX: 250, clientY: 60 });
    fireEvent.click(button("boro"), { metaKey: true });
    expect(usePostsStore.getState().picked).toEqual(["boro"]);

    // A drag put back with Esc changes nothing.
    fireEvent.pointerDown(button("zenfer"), { button: 0, clientX: 250, clientY: 60 });
    fireEvent.pointerMove(window, { clientX: 50, clientY: 60 });
    expect(order()).toEqual(["zenfer", "boro", "hierro"]);
    act(() => {
      fireEvent.keyDown(window, { key: "Escape" });
    });
    expect(order()).toEqual(["boro", "hierro", "zenfer"]);
    fireEvent.pointerUp(window, { clientX: 50, clientY: 60 });
    expect(reorderGrid).not.toHaveBeenCalled();
  });
});
