import type { ApiClient, Brand, Content } from "@studio/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactNode, useSyncExternalStore } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Lightbox } from "../../src/renderer/components/chat/lightbox.tsx";
import { type EditorApi, PostEditor } from "../../src/renderer/features/post-detail/editor.ts";
import { EditorView } from "../../src/renderer/features/post-detail/post-detail.tsx";
import { usePostActions } from "../../src/renderer/features/posts/actions.ts";
import { buildBoard } from "../../src/renderer/features/posts/board.ts";
import { ChatPostCell } from "../../src/renderer/features/posts/chat-post-card.tsx";
import { postKeys } from "../../src/renderer/features/posts/data.ts";
import { Board } from "../../src/renderer/features/posts/posts-page.tsx";
import { usePostsStore } from "../../src/renderer/features/posts/store.ts";
import { ApiContext } from "../../src/renderer/lib/api.ts";
import { buildTurns, type PostCell, turnsOf } from "../../src/renderer/lib/turns.ts";
import { useAppStore } from "../../src/renderer/state/app-store.ts";
import { message } from "./fixtures.ts";
import {
  content,
  contentFor,
  FakeContentApi,
  hashedVersion,
  job,
  schedule,
  slide,
  version,
} from "./post-fixtures.ts";

const NOW = new Date("2026-11-17T10:00:00.000Z");

const brands = [
  { id: "b1", name: "MTM Agro", status: "active" },
  { id: "b2", name: "Partner Agro", status: "active" },
] as Brand[];

function providers(ui: ReactNode, api: unknown = {}, seed?: (q: QueryClient) => void) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  seed?.(queryClient);
  return {
    queryClient,
    ...render(
      <QueryClientProvider client={queryClient}>
        <ApiContext.Provider value={api as ApiClient}>{ui}</ApiContext.Provider>
      </QueryClientProvider>,
    ),
  };
}

beforeEach(() => {
  usePostsStore.setState({
    month: null,
    filter: "all",
    query: "",
    selectedId: null,
    opened: null,
    deleting: null,
    allBrands: false,
  });
});

afterEach(() => {
  useAppStore.setState({ toasts: [], lightbox: null });
});

function cell(over: Partial<PostCell> = {}): PostCell {
  return {
    kind: "post",
    key: "post-p1",
    contentId: "p1",
    messageId: "m1",
    live: true,
    state: "done",
    job: null,
    stage: null,
    type: null,
    version: null,
    ...over,
  };
}

describe("chat post cell", () => {
  it("is the post's cover in its own frame, its title over it on hover; both open the post", async () => {
    const v = version("p1", 2, [
      slide({ renderedAssetId: "r1" }),
      slide({ renderedAssetId: "r2" }),
    ]);
    const c = contentFor(v);
    providers(<ChatPostCell cell={cell()} cardKey="t-u1:post-p1" single />, {}, (q) => {
      q.setQueryData(postKeys.content("p1"), c);
      q.setQueryData(postKeys.version("p1", 2), v);
    });
    const frame = screen.getByRole("button", { name: "Post: Hasat sonrası toprak bakımı" });
    expect(frame.style.aspectRatio).toBe("4 / 5");
    // The original file, loaded lazily (one file per picture: no thumbnail copies).
    const img = frame.querySelector("img");
    expect(img).toHaveAttribute("src", "/api/assets/r1/content");
    expect(img).toHaveAttribute("loading", "lazy");
    expect(img).toHaveAttribute("decoding", "async");
    // Its title over the cover, as on every picture; a carousel says how many slides it has.
    const caption = screen.getByTestId("picture-name");
    expect(caption.textContent).toBe("Hasat sonrası toprak bakımı · 2 slayt");
    expect(screen.queryByText(/Onay bekliyor|Üretiliyor/)).toBeNull();
    // No chat viewer around it: the cover opens the post.
    await userEvent.click(frame);
    expect(usePostsStore.getState().opened?.contentId).toBe("p1");
    usePostsStore.getState().close();
    await userEvent.click(
      screen.getByRole("button", { name: "Post menüsü: Hasat sonrası toprak bakımı" }),
    );
    await userEvent.click(await screen.findByRole("menuitem", { name: /Postu aç/ }));
    expect(usePostsStore.getState().opened?.contentId).toBe("p1");
  });

  it("while being made is the frame alone, in its shape; a story is never called a post", () => {
    providers(<ChatPostCell cell={cell({ state: "making", type: "story" })} cardKey="k" single />);
    const frame = screen.getByRole("button", { name: "Story üretiliyor" });
    expect(frame.style.aspectRatio).toBe("9 / 16");
    expect(frame.dataset.generating).toBe("true");
    expect(frame.querySelector("img")).toBeNull();
    expect(frame.closest("[data-post-content]")?.textContent).toBe("");
  });

  it("failed, is red with one line and 'Yeniden dene'", async () => {
    const retry = vi.fn(async () => ({}));
    const failed = job({
      id: "g9",
      type: "content.generate",
      status: "failed",
      error: "Zaman aşımı",
    });
    providers(<ChatPostCell cell={cell({ state: "failed", job: failed })} cardKey="k" single />, {
      jobs: { retry },
    });
    const frame = screen.getByRole("button", { name: "Post üretilemedi" });
    expect(frame.dataset.tone).toBe("stuck");
    expect(screen.getByText("Zaman aşımı")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Yeniden dene" }));
    expect(retry).toHaveBeenCalledWith("g9");
  });

  it("says when the post is gone, and only waits while the server is down", () => {
    const first = providers(<ChatPostCell cell={cell({ contentId: "nope" })} cardKey="k" single />);
    // No host: not "gone" (A10).
    expect(screen.getByText("Post, sunucu açılınca görünecek")).toBeInTheDocument();
    first.unmount();
    providers(<ChatPostCell cell={cell({ contentId: "nope" })} cardKey="k" single />, {}, (q) => {
      q.getQueryCache()
        .build(q, { queryKey: postKeys.content("nope") })
        .setState({
          status: "error",
          fetchStatus: "idle",
          error: Object.assign(new Error("not found"), { status: 404 }),
        } as never);
    });
    expect(screen.getByText("Post bulunamadı")).toBeInTheDocument();
  });

  it("comes from a content_ref part of a reply, as a product of its turn", () => {
    const [turn] = turnsOf(
      buildTurns({
        hasState: true,
        messages: [
          message("m1", "assistant", [
            { type: "content_ref", contentId: "p1", version: 3, note: "Hazır" },
          ]),
        ],
      }),
    );
    expect(turn?.replies).toEqual([]);
    expect(turn?.products.cells).toEqual([cell({ messageId: "m1", job: null, version: null })]);
  });
});

describe("posts board", () => {
  const v1 = version("p1", 1);
  const v2 = version("p2", 1);
  const cards = buildBoard({
    contents: [
      contentFor(v1, { title: "Hasat sonrası", createdAt: "2026-11-02T09:00:00.000Z" }),
      contentFor(v2, { id: "p2", title: "Bayi ağı", status: "scheduled", caption: "" }),
      content({ id: "p3", title: "Damla sulama", createdAt: "2026-11-05T09:00:00.000Z" }),
    ],
    versions: new Map([
      ["p1", v1],
      ["p2", v2],
    ]),
    schedules: [schedule({ contentId: "p2", scheduledAt: "2026-11-20T10:30:00.000Z" })],
    jobs: [job({ contentId: "p3", type: "content.generate", status: "running" })],
  });

  function renderBoard(api: unknown = {}, truncated = false) {
    return providers(
      <Board
        truncated={truncated}
        cards={cards}
        loading={false}
        error={null}
        onRetry={() => undefined}
        brands={brands}
        brandName={(id) => brands.find((b) => b.id === id)?.name}
        grouped={false}
        brandId="b1"
        now={NOW}
      />,
      api,
    );
  }

  it("says when the post list stopped at its cap (the oldest posts are not shown)", () => {
    renderBoard({}, true);
    expect(screen.getByText(/En eski postlar gösterilmiyor/)).toBeInTheDocument();
  });

  it("shows no cap line while every post is listed", () => {
    renderBoard();
    expect(screen.queryByText(/En eski postlar gösterilmiyor/)).toBeNull();
  });

  it("shows the profile header, the month, the count, the filters with counts and the tiles", () => {
    renderBoard();
    // Like an Instagram profile: the brand, its counts and what waits for the owner.
    expect(screen.getByRole("heading", { name: "MTM Agro" })).toBeInTheDocument();
    expect(screen.getByText("3 gönderi · 0 reels · 0 hikâye")).toBeInTheDocument();
    expect(screen.getByText("1 post seni bekliyor (onay ya da görsel)")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sohbette üret" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Takvim" })).toBeInTheDocument();
    const tabs = screen.getByRole("tablist", { name: "Profil sekmeleri" });
    expect(within(tabs).getByRole("tab", { name: "Gönderiler" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.getByText("Kasım 2026")).toBeInTheDocument();
    expect(screen.getByText("3 post")).toBeInTheDocument();
    const filters = screen.getByRole("radiogroup", { name: "Durum" });
    expect(within(filters).getByRole("radio", { name: /^Tümü/ })).toHaveTextContent("Tümü3");
    expect(within(filters).getByRole("radio", { name: /^Taslak/ })).toHaveTextContent("Taslak1");
    expect(within(filters).getByRole("radio", { name: /^Zamanlandı/ })).toHaveTextContent(
      "Zamanlandı1",
    );
    const items = screen.getAllByRole("listitem");
    expect(items.map((li) => li.dataset.cardId)).toEqual(["p2", "p1", "p3"]);
    expect(within(items[0] as HTMLElement).getByText("Zamanlandı")).toBeInTheDocument();
    expect(
      within(items[0] as HTMLElement).getByText("Instagram · 20 Kas 13:30"),
    ).toBeInTheDocument();
    expect(within(items[2] as HTMLElement).getAllByText("Üretiliyor").length).toBeGreaterThan(0);
  });

  it("lists Reels and stories on their own tabs", async () => {
    renderBoard();
    await userEvent.click(screen.getByRole("tab", { name: "Reels" }));
    expect(usePostsStore.getState().profileTab).toBe("reels");
    expect(screen.queryAllByRole("listitem")).toHaveLength(0);
    expect(screen.getByText("Kasım 2026 için Reels yok")).toBeInTheDocument();
    act(() => usePostsStore.getState().setProfileTab("grid"));
  });

  it("filters by status and searches", async () => {
    renderBoard();
    await userEvent.click(screen.getByRole("radio", { name: /^Zamanlandı/ }));
    expect(screen.getAllByRole("listitem").map((li) => li.dataset.cardId)).toEqual(["p2"]);
    await userEvent.click(screen.getByRole("radio", { name: /^Tümü/ }));
    await userEvent.type(screen.getByRole("searchbox", { name: "Postlarda ara" }), "damla");
    expect(screen.getAllByRole("listitem").map((li) => li.dataset.cardId)).toEqual(["p3"]);
    await userEvent.clear(screen.getByRole("searchbox", { name: "Postlarda ara" }));
    await userEvent.type(screen.getByRole("searchbox", { name: "Postlarda ara" }), "yok böyle");
    expect(screen.getByText("Sonuç yok")).toBeInTheDocument();
  });

  it("moves the selection with the arrows, opens with ↩ and moves to the trash with undo", async () => {
    const remove = vi.fn(async () => undefined);
    const restore = vi.fn(async () => content({ id: "p1" }));
    renderBoard({ contents: { delete: remove, restore } });
    const region = screen.getByRole("region", { name: "Profil" });
    region.focus();
    fireEvent.keyDown(region, { key: "ArrowRight" });
    expect(usePostsStore.getState().selectedId).toBe("p2");
    fireEvent.keyDown(region, { key: "ArrowDown" });
    expect(usePostsStore.getState().selectedId).toBe("p1");
    expect(screen.getAllByRole("listitem")[1]).toHaveAttribute("data-selected", "true");
    fireEvent.keyDown(region, { key: "Enter" });
    expect(usePostsStore.getState().opened?.contentId).toBe("p1");
    // ⌫: to the trash at once (no question), the toast offers "Geri al" for 10 s.
    fireEvent.keyDown(region, { key: "Backspace" });
    await waitFor(() => expect(remove).toHaveBeenCalledWith("p1"));
    await waitFor(() =>
      expect(useAppStore.getState().toasts.at(-1)?.message).toMatch(/Silinenler'e taşındı/),
    );
    const undo = useAppStore.getState().toasts.at(-1);
    expect(undo?.durationMs).toBe(10_000);
    expect(undo?.action?.label).toBe("Geri al");
    expect(usePostsStore.getState().opened).toBeNull();
    undo?.action?.run();
    await waitFor(() => expect(restore).toHaveBeenCalledWith("p1"));
    // A scheduled post cannot be deleted: a toast says why.
    act(() => usePostsStore.getState().select("p1"));
    fireEvent.keyDown(region, { key: "ArrowUp" });
    fireEvent.keyDown(region, { key: "Delete" });
    expect(remove).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().toasts.at(-1)?.message).toMatch(/Zamanlanmış post silinemez/);
    fireEvent.keyDown(region, { key: "Escape" });
    expect(usePostsStore.getState().selectedId).toBeNull();
  });

  it("keeps only Düzenle on the tile; İndir and the rest are in its right-click menu", async () => {
    const duplicate = vi.fn(async () => content({ id: "p9", title: "Hasat sonrası (kopya)" }));
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const remove = vi.fn(async () => undefined);
    renderBoard({ contents: { duplicate, delete: remove } });
    const first = () => screen.getAllByRole("listitem")[1] as HTMLElement; // p1
    const tools = () => within(first()).getByRole("toolbar", { name: "Post işlemleri" });
    expect(
      within(tools())
        .getAllByRole("button")
        .map((b) => b.getAttribute("aria-label")),
    ).toEqual(["Düzenle"]);
    const menu = async (item: string | RegExp) => {
      fireEvent.contextMenu(first());
      await userEvent.click(await screen.findByRole("menuitem", { name: item }));
    };
    // İndir moved from the tile into its right-click menu.
    fireEvent.contextMenu(first());
    expect(await screen.findByRole("menuitem", { name: /^İndir/ })).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await menu(/^Hızlı bakış/);
    // The viewer over the visible posts (p2, p1; p3 has no picture), opened on p1.
    expect(useAppStore.getState().lightbox?.images.map((i) => i.assetId)).toEqual(["r1", "r1"]);
    expect(useAppStore.getState().lightbox?.index).toBe(1);
    act(() => useAppStore.getState().closeLightbox());
    await menu("Açıklamayı kopyala");
    expect(writeText).toHaveBeenCalledWith("Hasat bitti ama iş bitmedi.\n\n#hasat #toprak");
    await menu(/^Çoğalt/);
    await waitFor(() => expect(duplicate).toHaveBeenCalledWith("p1"));
    // Seçim, çoğaltma sözü çözülünce değişir; hemen bakmak yük altında yarışıyordu.
    await waitFor(() => expect(usePostsStore.getState().selectedId).toBe("p9"));
    await menu(/^Sil/);
    await waitFor(() => expect(remove).toHaveBeenCalledWith("p1"));
  });

  it("takes an approval back from the tile's menu, and says why a scheduled one can't", async () => {
    const approved = version("a1", 1);
    const scheduledV = version("s1", 1);
    const local = buildBoard({
      contents: [
        contentFor(approved, { id: "a1", title: "Onaylı", status: "approved" }),
        contentFor(scheduledV, { id: "s1", title: "Zamanlı", status: "scheduled" }),
      ],
      versions: new Map([
        ["a1", approved],
        ["s1", scheduledV],
      ]),
      schedules: [schedule({ contentId: "s1", scheduledAt: "2026-11-20T10:30:00.000Z" })],
    });
    providers(
      <Board
        cards={local}
        loading={false}
        error={null}
        onRetry={() => undefined}
        brands={brands}
        brandName={(id) => brands.find((b) => b.id === id)?.name}
        grouped={false}
        brandId="b1"
        now={NOW}
      />,
    );
    const tile = (id: string) =>
      screen.getAllByRole("listitem").find((li) => li.dataset.cardId === id) as HTMLElement;
    fireEvent.contextMenu(tile("s1"));
    const blocked = await screen.findByRole("menuitem", { name: /Onayı geri al/ });
    expect(blocked).toHaveAttribute("aria-disabled", "true");
    expect(blocked).toHaveTextContent("Önce zamanlamayı iptal et");
    // The reason is a short second line (and the tooltip), not inline: the menu stays narrow.
    expect(blocked.querySelector("[data-menu-detail]")).toHaveTextContent(
      "Önce zamanlamayı iptal et",
    );
    expect(blocked.getAttribute("title")).toMatch(/Önce zamanlamayı iptal et/);
    const menu = screen.getByRole("menu");
    expect(menu.style.maxWidth).toBe("280px");
    expect(menu.style.minWidth).toBe("220px");
    const remove = screen.getByRole("menuitem", { name: /^Sil/ });
    expect(remove.querySelector("[data-menu-detail]")).toHaveTextContent(
      /Zamanlanmış post silinemez/,
    );
    await userEvent.keyboard("{Escape}");
    fireEvent.contextMenu(tile("a1"));
    await userEvent.click(await screen.findByRole("menuitem", { name: /Onayı geri al/ }));
    expect(usePostsStore.getState().revoking?.content.id).toBe("a1");
    act(() => usePostsStore.getState().askRevoke(null));
  });

  it("shows an empty month with a way to the nearest posts", async () => {
    usePostsStore.setState({ month: "2026-12" });
    renderBoard();
    expect(screen.getByText("Aralık 2026 için post yok")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "‹ Kasım" }));
    expect(usePostsStore.getState().month).toBe("2026-11");
  });
});

describe("profile tiles: viewer, Düzenle, state label, narrow filters", () => {
  const carousel = version("p1", 1, [
    slide({ renderedAssetId: "a1" }),
    slide({ renderedAssetId: "a2" }),
  ]);
  const single = version("p2", 1, [slide({ renderedAssetId: "b1" })]);
  const reel = version("p3", 1, [slide({ renderedAssetId: "cv", width: 1080, height: 1920 })]);
  const cards = buildBoard({
    contents: [
      contentFor(carousel, { title: "Karusel", type: "carousel" }),
      contentFor(single, { id: "p2", title: "Tekli", status: "approved" }),
      contentFor(reel, { id: "p3", title: "Kısa video", type: "reel" }),
    ],
    versions: new Map([
      ["p1", carousel],
      ["p2", single],
      ["p3", reel],
    ]),
    schedules: [],
    jobs: [],
  });
  const tile = (title: string) =>
    screen.getByRole("button", { name: `Postu önizle: ${title}` }).closest("li") as HTMLElement;

  function renderProfile() {
    return providers(
      <>
        <Board
          cards={cards}
          loading={false}
          error={null}
          onRetry={() => undefined}
          brands={brands}
          brandName={(id) => brands.find((b) => b.id === id)?.name}
          grouped={false}
          brandId="b1"
          now={NOW}
        />
        <Lightbox />
      </>,
    );
  }

  const realObserver = globalThis.ResizeObserver;
  afterEach(() => {
    globalThis.ResizeObserver = realObserver;
  });
  /** The filter row is `width` px wide (its ResizeObserver reports it). */
  function rowWidth(width: number) {
    globalThis.ResizeObserver = class {
      constructor(private callback: ResizeObserverCallback) {}
      observe(target: Element) {
        this.callback(
          [{ target, contentRect: { width } } as unknown as ResizeObserverEntry],
          this as unknown as ResizeObserver,
        );
      }
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }

  it("a click opens the image viewer (not the editor); its Düzenle opens the post", async () => {
    renderProfile();
    await userEvent.click(screen.getByRole("button", { name: "Postu önizle: Karusel" }));
    expect(usePostsStore.getState().opened).toBeNull();
    const request = useAppStore.getState().lightbox;
    expect(request).not.toBeNull();
    const ids = request?.images.map((i) => i.assetId) ?? [];
    // Every visible post, a carousel's slides in a row; opened on the clicked post.
    expect([...ids].sort()).toEqual(["a1", "a2", "b1"]);
    expect(ids.indexOf("a2")).toBe(ids.indexOf("a1") + 1);
    expect(request?.images[request.index]?.assetId).toBe("a1");
    const first = request?.images[request.index];
    expect(first?.group).toEqual({ id: "p1", index: 0, count: 2 });
    // The grid's own thumbnail stands in until the full picture arrives.
    expect(first?.preview).toBe("/api/assets/a1/thumbnail?w=320");
    const dialog = screen.getByRole("dialog", { name: "Görsel" });
    expect(within(dialog).getByText("Karusel · 1 / 2")).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("button", { name: "Düzenle" }));
    expect(usePostsStore.getState().opened?.contentId).toBe("p1");
    expect(useAppStore.getState().lightbox).toBeNull();
  });

  it("shows a reel's cover with a play button that opens the reel", async () => {
    renderProfile();
    await userEvent.click(screen.getByRole("tab", { name: "Reels" }));
    await userEvent.click(screen.getByRole("button", { name: "Postu önizle: Kısa video" }));
    const request = useAppStore.getState().lightbox;
    expect(request?.images.map((i) => [i.assetId, i.playable])).toEqual([["cv", true]]);
    await userEvent.click(screen.getByRole("button", { name: "Oynat: Düzenle" }));
    expect(usePostsStore.getState().opened?.contentId).toBe("p3");
    act(() => usePostsStore.getState().setProfileTab("grid"));
  });

  it("Düzenle on the tile opens the editor directly", async () => {
    renderProfile();
    const tools = within(tile("Tekli")).getByRole("toolbar", { name: "Post işlemleri" });
    await userEvent.click(within(tools).getByRole("button", { name: "Düzenle" }));
    expect(usePostsStore.getState().opened?.contentId).toBe("p2");
    expect(useAppStore.getState().lightbox).toBeNull();
  });

  it("shows the state as a text label at the top left, with no coloured dot", () => {
    renderProfile();
    const label = tile("Tekli").querySelector("[data-state-label]");
    expect(label).toHaveAttribute("data-state-label", "approved");
    expect(label).toHaveTextContent("Onaylandı");
    expect(tile("Karusel").querySelector("[data-state-label]")).toHaveTextContent("Onay bekliyor");
    for (const title of ["Karusel", "Tekli"]) {
      expect(tile(title).querySelector('[style*="--status"], [style*="--accent"]')).toBeNull();
    }
  });

  it("keeps the full status control while it fits, hiding empty states", () => {
    rowWidth(900);
    renderProfile();
    const filters = screen.getByRole("radiogroup", { name: "Durum" });
    expect(
      within(filters)
        .getAllByRole("radio")
        .map((r) => r.textContent),
    ).toEqual(["Tümü2", "Onay bekliyor1", "Onaylandı1"]);
    expect(screen.getByRole("button", { name: "Tümünü seç" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Silinenler/ })).toBeInTheDocument();
  });

  it("folds the status filter into a menu when the row narrows", async () => {
    rowWidth(450);
    renderProfile();
    expect(screen.queryByRole("radiogroup", { name: "Durum" })).toBeNull();
    expect(screen.getByRole("button", { name: "Tümünü seç" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Durum: Tümü" }));
    const items = screen.getAllByRole("menuitem");
    expect(items.map((i) => i.textContent)).toEqual([
      "Tümü2",
      "Taslak0",
      "Onay bekliyor1",
      "Onaylandı1",
      "Zamanlandı0",
      "Yayınlandı0",
      "Hata0",
    ]);
    // Empty states are muted.
    expect(screen.getByRole("menuitem", { name: /^Hata/ })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await userEvent.click(screen.getByRole("menuitem", { name: /^Onaylandı/ }));
    expect(usePostsStore.getState().filter).toBe("approved");
    expect(screen.getAllByRole("listitem").map((li) => li.dataset.cardId)).toEqual(["p2"]);
  });

  it("moves Tümünü seç and Silinenler into “…” when the row is narrowest", async () => {
    rowWidth(300);
    renderProfile();
    expect(screen.queryByRole("radiogroup", { name: "Durum" })).toBeNull();
    expect(screen.getByRole("button", { name: "Durum: Tümü" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Tümünü seç" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Diğer" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Tümünü seç" }));
    expect(usePostsStore.getState().picked).toHaveLength(2);
    act(() => usePostsStore.getState().clearPicked());
    await userEvent.click(screen.getByRole("button", { name: "Diğer" }));
    await userEvent.click(screen.getByRole("menuitem", { name: /^Silinenler/ }));
    expect(usePostsStore.getState().trash).toBe(true);
    act(() => usePostsStore.getState().setTrash(false));
  });
});

describe("taking an approval back", () => {
  function Harness({ post, onDone }: { post: Content; onDone(fresh: Content | null): void }) {
    const actions = usePostActions();
    return (
      <button type="button" onClick={async () => onDone(await actions.revokeApproval(post))}>
        geri al
      </button>
    );
  }

  it("moves an approved post back to draft through the transition", async () => {
    const draft = content({ id: "a1", title: "Onaylı", status: "draft" });
    const transition = vi.fn(async () => draft);
    const onDone = vi.fn();
    providers(
      <Harness post={content({ id: "a1", title: "Onaylı", status: "approved" })} onDone={onDone} />,
      { contents: { transition } },
    );
    await userEvent.click(screen.getByRole("button", { name: "geri al" }));
    await waitFor(() => expect(onDone).toHaveBeenCalledWith(draft));
    expect(transition).toHaveBeenCalledWith("a1", "draft");
    expect(useAppStore.getState().toasts.at(-1)?.message).toMatch(/onayı geri alındı/);
  });

  it("refuses a scheduled post (its schedule is cancelled first)", async () => {
    const transition = vi.fn();
    const onDone = vi.fn();
    providers(<Harness post={content({ status: "scheduled" })} onDone={onDone} />, {
      contents: { transition },
    });
    await userEvent.click(screen.getByRole("button", { name: "geri al" }));
    await waitFor(() => expect(onDone).toHaveBeenCalledWith(null));
    expect(transition).not.toHaveBeenCalled();
    expect(useAppStore.getState().toasts.at(-1)?.message).toBe("Önce zamanlamayı iptal et");
  });
});

describe("opened post", () => {
  function EditorHarness({ editor }: { editor: PostEditor }) {
    const snapshot = useSyncExternalStore(editor.subscribe, editor.getSnapshot);
    return <EditorView editor={editor} snapshot={snapshot} />;
  }

  async function openEditor(versions = 2) {
    const fake = new FakeContentApi();
    const list = [];
    for (let n = 1; n <= versions; n++) list.push(await hashedVersion("p1", n));
    const current = list.at(-1);
    if (!current) throw new Error("no version");
    const c = contentFor(current, { targetPlatforms: ["instagram"] });
    fake.add(c, list);
    const editor = new PostEditor(fake.api as unknown as EditorApi, c, current, { pollMs: 0 });
    usePostsStore.getState().open("p1");
    // The current version's checks passed (approving reads them: E7).
    const passed = {
      id: "run1",
      contentId: "p1",
      brandId: "b1",
      version: current.version,
      versionId: current.id,
      trigger: "render",
      jobId: null,
      strictness: "standard",
      summary: { pass: 1, warn: 0, fail: 0, fixed: 0, skipped: 0 },
      blocking: 0,
      results: [],
      model: null,
      fromVersion: null,
      fixedVersion: null,
      note: "",
      createdAt: current.createdAt,
    };
    const view = providers(<EditorHarness editor={editor} />, {
      ...fake.api,
      contents: {
        ...fake.api.contents,
        checks: { list: async () => ({ items: [passed], nextCursor: null }) },
      },
      jobs: { ...fake.api.jobs, list: async () => ({ items: [], nextCursor: null }) },
      brandCheckSettings: {
        get: async () => ({
          brandId: "b1",
          disabledChecks: [],
          bannedWords: [],
          strictness: "standard",
          autoFix: true,
          updatedAt: null,
        }),
      },
      schedules: { list: vi.fn() },
      publishing: { status: vi.fn() },
    });
    await act(async () => {
      await editor.load();
    });
    return { fake, editor, view };
  }

  it("shows title, status, caption and meta, and approves with the verified hash", async () => {
    const { fake, editor } = await openEditor();
    expect(
      screen.getByRole("heading", { name: "Hasat sonrası toprak bakımı" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Onay bekliyor")).toBeInTheDocument();
    // The version tag and the Sürüm row.
    expect(screen.getAllByText("v2")).toHaveLength(2);
    expect(screen.getByText("Hasat bitti ama iş bitmedi.")).toBeInTheDocument();
    expect(screen.getByText("#hasat #toprak")).toBeInTheDocument();
    expect(screen.getByText("Tek görsel · 4:5")).toBeInTheDocument();
    const approve = screen.getByRole("button", { name: "Onayla" });
    await waitFor(() => expect(approve).toBeEnabled());
    await userEvent.click(approve);
    await waitFor(() => expect(fake.approveCalls).toHaveLength(1));
    expect(fake.approveCalls[0]?.hash).toBe(
      editor.getSnapshot().content.currentVersion?.contentHash,
    );
    // The checks passed: no acknowledgement sent.
    expect(fake.approveCalls[0]).not.toHaveProperty("acknowledgeChecks");
    expect(await screen.findByText("Onaylandı.")).toBeInTheDocument();
  });

  it("switches versions from the Sürümler tab and offers the restore", async () => {
    const { editor } = await openEditor(3);
    await userEvent.click(screen.getByRole("radio", { name: /^Sürümler/ }));
    const list = screen.getByRole("listbox", { name: "Sürümler" });
    expect(
      within(list)
        .getAllByRole("option")
        .map((o) => o.textContent?.slice(0, 2)),
    ).toEqual(["v3", "v2", "v1"]);
    await userEvent.click(within(list).getAllByRole("option")[2] as HTMLElement);
    await waitFor(() => expect(editor.getSnapshot().displayed?.version).toBe(1));
    expect(screen.getByText("v1 · eski sürüm")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Bu sürümü geri yükle" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Onayla" })).toBeDisabled();
  });

  // The detail (reels; posts with slides open on the canvas, post-workspace.test.tsx) keeps its
  // own Düzenle tab.
  it("edits a text layer from the detail's Düzenle tab", async () => {
    const { fake } = await openEditor(1);
    await userEvent.click(screen.getByRole("radio", { name: /^Düzenle/ }));
    const layers = screen.getByRole("listbox", { name: "Katmanlar" });
    await userEvent.click(within(layers).getByText("Hasat bitti, toprak hazır mı?"));
    const text = screen.getByRole("textbox", { name: "Metin" });
    await userEvent.clear(text);
    await userEvent.type(text, "Kış geliyor");
    await userEvent.click(screen.getByRole("button", { name: "Metni uygula" }));
    // Applied at once and saved (one render job) after a short pause.
    await waitFor(() => expect(fake.createdJobs).toHaveLength(1), { timeout: 5000 });
    expect(fake.createdJobs[0]?.payload.patches).toEqual([
      { slide: 0, op: "setText", layer: "headline", text: "Kış geliyor" },
    ]);
  });
});
