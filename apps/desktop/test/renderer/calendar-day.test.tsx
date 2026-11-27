// The Takvim pane's selected day: one post shows as a card (picture, caption with hashtags,
// "Şimdi paylaş"); several show the list, a row opens the card in place and "‹ day" / Escape
// returns; nothing in the day scrolls; the caption fit and "Şimdi paylaş" (publish-now).
import type { ApiClient, Content } from "@studio/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildEntries,
  type CalendarEntry,
} from "../../src/renderer/features/calendar/calendar-model.ts";
import {
  CAPTION_LINE,
  captionFit,
  DayAgenda,
  MEDIA_MIN,
  usePublishEntryNow,
} from "../../src/renderer/features/calendar/day-post.tsx";
import { postKeys } from "../../src/renderer/features/posts/data.ts";
import { ApiContext } from "../../src/renderer/lib/api.ts";
import { useAppStore } from "../../src/renderer/state/app-store.ts";
import { contentFor, schedule, slide, version } from "./post-fixtures.ts";

afterEach(() => {
  useAppStore.setState({ toasts: [] });
});

const DAY = "2026-11-18";

const v1 = version("p1", 1, [slide({ renderedAssetId: "r1" })]);
const v2 = version("p2", 1, [slide({ renderedAssetId: "r2a" }), slide({ renderedAssetId: "r2b" })]);
const p1 = contentFor(v1, {
  status: "scheduled",
  title: "İlham",
  caption: "Hasat bitti ama iş bitmedi.\n\n#hasat #toprak",
});
const p2 = contentFor(v2, {
  id: "p2",
  type: "carousel",
  status: "scheduled",
  title: "Toprak rehberi",
  caption: "Kışa hazırlık",
});

function entriesFor(contents: Content[]): CalendarEntry[] {
  return buildEntries({
    schedules: contents.map((c, i) =>
      schedule({
        id: `s${i + 1}`,
        contentId: c.id,
        scheduledAt: new Date(`${DAY}T${10 + i}:00:00`).toISOString(),
      }),
    ),
    contents,
    plans: [],
  });
}

function setup(contents: Content[], api: Partial<ApiClient> = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(postKeys.version("p1", 1), v1);
  queryClient.setQueryData(postKeys.version("p2", 1), v2);
  const entries = entriesFor(contents);
  const props = {
    onOpen: vi.fn(),
    onCancel: vi.fn(),
    onPublishNow: vi.fn(),
  };
  const wrap = (ui: ReactNode) => (
    <QueryClientProvider client={queryClient}>
      <ApiContext.Provider value={api as ApiClient}>{ui}</ApiContext.Provider>
    </QueryClientProvider>
  );
  const view = render(
    wrap(
      <DayAgenda
        key={DAY}
        day={DAY}
        entries={entries}
        contentById={new Map(contents.map((c) => [c.id, c]))}
        {...props}
      />,
    ),
  );
  return { ...view, entries, props, queryClient };
}

const daySection = () => screen.getByRole("region", { name: "18 Kasım Çarşamba" });

describe("Takvim pane: the selected day", () => {
  it("shows a day's only post as a card: picture, caption with hashtags, share", async () => {
    const { props, entries } = setup([p1]);
    const section = daySection();
    const img = within(section).getByRole("img", { name: "İlham" });
    expect(img.getAttribute("src")).toContain("r1");
    expect(img.className).toContain("object-contain");
    expect(section).toHaveTextContent("Hasat bitti ama iş bitmedi.");
    const tags = section.querySelectorAll("[data-hashtag]");
    expect([...tags].map((t) => t.textContent)).toEqual(["#hasat #toprak"]);
    expect(within(section).getByText("10:00")).toBeInTheDocument();
    expect(within(section).getByText("Zamanlandı")).toBeInTheDocument();
    // No back control for a day's only post.
    expect(within(section).queryByRole("button", { name: /listesine dön/ })).toBeNull();
    await userEvent.click(within(section).getByRole("button", { name: "Şimdi paylaş" }));
    expect(props.onPublishNow).toHaveBeenCalledWith(entries[0], p1);
    await userEvent.click(within(section).getByRole("button", { name: "Zamanlamayı iptal et" }));
    expect(props.onCancel).toHaveBeenCalledWith(entries[0]);
    await userEvent.click(within(section).getByRole("button", { name: "Postu aç" }));
    expect(props.onOpen).toHaveBeenCalledWith(entries[0], expect.anything());
  });

  it("offers no share for a published post, only opening it", () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(postKeys.version("p1", 1), v1);
    const entries = buildEntries({
      schedules: [schedule({ status: "published", contentId: "p1" })],
      contents: [p1],
      plans: [],
    });
    render(
      <QueryClientProvider client={queryClient}>
        <ApiContext.Provider value={{} as ApiClient}>
          <DayAgenda
            day={entries[0]?.day ?? DAY}
            entries={entries}
            contentById={new Map([[p1.id, p1]])}
            onOpen={vi.fn()}
            onCancel={vi.fn()}
            onPublishNow={vi.fn()}
          />
        </ApiContext.Provider>
      </QueryClientProvider>,
    );
    expect(screen.queryByRole("button", { name: "Şimdi paylaş" })).toBeNull();
    expect(screen.getByRole("button", { name: "Postu aç" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Zamanlamayı iptal et" })).toBeNull();
  });

  it("lists several posts; a row opens its card in place, back and Escape return", async () => {
    setup([p1, p2]);
    const section = daySection();
    expect(section.querySelector("[data-post-card]")).toBeNull();
    expect(within(section).getAllByRole("button", { name: /İlham|Toprak rehberi/ })).toHaveLength(
      2,
    );

    await userEvent.click(within(section).getByRole("button", { name: /Toprak rehberi/ }));
    expect(section.querySelector("[data-post-card]")).not.toBeNull();
    const back = within(section).getByRole("button", { name: "18 Kasım Çarşamba listesine dön" });
    expect(back).toHaveFocus();
    expect(
      within(section).getByRole("img", { name: "Toprak rehberi" }).getAttribute("src"),
    ).toContain("r2a");
    expect(section).toHaveTextContent("Kışa hazırlık");
    // A carousel: the next slide.
    await userEvent.click(within(section).getByRole("button", { name: "Sonraki görsel" }));
    expect(
      within(section).getByRole("img", { name: "Toprak rehberi" }).getAttribute("src"),
    ).toContain("r2b");

    await userEvent.click(back);
    expect(section.querySelector("[data-post-card]")).toBeNull();
    expect(within(section).getByRole("button", { name: /Toprak rehberi/ })).toHaveFocus();

    await userEvent.click(within(section).getByRole("button", { name: /İlham/ }));
    expect(section.querySelector("[data-post-card]")).not.toBeNull();
    await userEvent.keyboard("{Escape}");
    expect(section.querySelector("[data-post-card]")).toBeNull();
  });

  it("never scrolls inside the day: no scroll container, the picture fits the room", () => {
    setup([p1]);
    const section = daySection();
    for (const el of [section, ...section.querySelectorAll<HTMLElement>("*")]) {
      expect(el.getAttribute("class") ?? "").not.toMatch(/overflow-(y-)?(auto|scroll)|scroll-area/);
    }
    // The card fills the room under the month (flex, min-height 0) and the picture is sized to it.
    expect(section.className).toMatch(/\bflex-1\b/);
    expect(section.className).toMatch(/\bmin-h-0\b/);
    const card = section.querySelector<HTMLElement>("[data-post-card]");
    expect(card?.className).toMatch(/\bmin-h-0\b.*\bflex-1\b|\bflex-1\b.*\bmin-h-0\b/);
    const img = within(section).getByRole("img", { name: "İlham" });
    expect(img.className).toMatch(/max-h-full/);
    expect(img.className).toMatch(/max-w-full/);
  });

  it("an empty day says so", () => {
    setup([]);
    expect(daySection()).toHaveTextContent("Bu gün için paylaşım yok.");
  });
});

describe("caption fit", () => {
  it("shrinks the picture first, then clamps the caption with room for “devamı”", () => {
    // Not laid out yet (tests, first paint): nothing is clamped.
    expect(captionFit(0, 10, false)).toEqual({ maxLines: null, clipped: false });
    // 400 px: the picture can give up to 400 − 160 − 10 = 230 px = 12 lines.
    expect(captionFit(400, 12, false)).toEqual({ maxLines: null, clipped: false });
    expect(captionFit(400, 13, false)).toEqual({ maxLines: 11, clipped: true });
    // Unfolded: the picture shrinks to 72 px and "daha az" keeps a line.
    expect(captionFit(400, 13, true)).toEqual({ maxLines: null, clipped: false });
    expect(captionFit(400, 40, true)).toEqual({ maxLines: 16, clipped: true });
    // A tiny room still shows two lines.
    expect(captionFit(MEDIA_MIN + CAPTION_LINE, 5, false)).toEqual({ maxLines: 2, clipped: true });
  });
});

describe("Şimdi paylaş", () => {
  function Harness({ entry, content }: { entry: CalendarEntry; content: Content }) {
    const share = usePublishEntryNow();
    return (
      <>
        <button type="button" onClick={() => share.ask(entry, content)}>
          paylaş
        </button>
        {share.dialog}
      </>
    );
  }

  it("confirms, then publishes now on the schedule's account", async () => {
    const entry = entriesFor([p1])[0] as CalendarEntry;
    const publishNow = vi.fn().mockResolvedValue({ schedules: [] });
    const get = vi.fn().mockResolvedValue({ ...p1, status: "publishing" });
    const requestSync = vi.fn().mockResolvedValue(undefined);
    const api = {
      schedules: { publishNow },
      contents: { get },
      publishing: { requestSync },
    } as unknown as ApiClient;
    const queryClient = new QueryClient();
    render(
      <QueryClientProvider client={queryClient}>
        <ApiContext.Provider value={api}>
          <Harness entry={entry} content={p1} />
        </ApiContext.Provider>
      </QueryClientProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "paylaş" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Şimdi paylaşılsın mı?");
    expect(dialog).toHaveTextContent("geri alınamaz");
    expect(publishNow).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole("button", { name: "Paylaş" }));
    await waitFor(() =>
      expect(publishNow).toHaveBeenCalledWith({ contentId: "p1", socialAccountIds: ["a1"] }),
    );
    await waitFor(() =>
      expect(useAppStore.getState().toasts.map((t) => t.message)).toContain("Yayın başladı."),
    );
  });
});
