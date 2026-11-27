// The Takvim pane's selected day: one post shows as a card (picture, one-line caption without
// hashtags, "Şimdi paylaş"); several show the list, a row opens the card in place and "‹ day" /
// Escape returns; the picture keeps its proportions; "Şimdi paylaş" (publish-now).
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
  captionLine,
  DayAgenda,
  pictureWidth,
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
  it("shows a day's only post as a card: picture, one-line caption without hashtags, share", async () => {
    const { props, entries } = setup([p1]);
    const section = daySection();
    const img = within(section).getByRole("img", { name: "İlham" });
    expect(img.getAttribute("src")).toContain("r1");
    expect(img.className).toContain("object-contain");
    // One line, cut with an ellipsis, the hashtags left out.
    const caption = section.querySelector<HTMLElement>("[data-caption-line]");
    expect(caption?.textContent).toBe("Hasat bitti ama iş bitmedi.");
    expect(caption?.className).toMatch(/\btruncate\b/);
    expect(caption?.className).toMatch(/\bwhitespace-nowrap\b/);
    expect(section).not.toHaveTextContent("#hasat");
    expect(section.querySelector("[data-hashtag]")).toBeNull();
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

  it("the picture is as wide as the panel in its own proportions (never cropped); no fitting", () => {
    setup([p1]);
    const section = daySection();
    const img = within(section).getByRole("img", { name: "İlham" });
    expect(img.className).toMatch(/\bw-full\b/);
    expect(img.className).toMatch(/\bh-auto\b/);
    expect(img.className).not.toMatch(/max-h-full|object-cover/);
    // Its width / height attributes keep the proportions before the picture loads.
    expect(img.getAttribute("width")).toBeTruthy();
    expect(img.getAttribute("height")).toBeTruthy();
    // The old no-scroll fitting is gone: the panel scrolls instead.
    expect(section.querySelector("[data-fit-room]")).toBeNull();
    expect(within(section).queryByRole("button", { name: "devamı" })).toBeNull();
  });

  it("shows the day's special days under its title and can start on a picked post", () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(postKeys.version("p1", 1), v1);
    queryClient.setQueryData(postKeys.version("p2", 1), v2);
    const entries = entriesFor([p1, p2]);
    render(
      <QueryClientProvider client={queryClient}>
        <ApiContext.Provider value={{} as ApiClient}>
          <DayAgenda
            day={DAY}
            entries={entries}
            labels={[
              { key: "k1", text: "Dünya Toprak Günü", title: "Dünya Toprak Günü", tone: "other" },
            ]}
            initialOpenId={entries[1]?.id ?? null}
            contentById={new Map([p1, p2].map((c) => [c.id, c]))}
            onOpen={vi.fn()}
            onCancel={vi.fn()}
            onPublishNow={vi.fn()}
          />
        </ApiContext.Provider>
      </QueryClientProvider>,
    );
    const section = daySection();
    expect(section).toHaveTextContent("Dünya Toprak Günü");
    // The picked post's card, with the way back to the day's list.
    expect(within(section).getByRole("img", { name: "Toprak rehberi" })).toBeInTheDocument();
    expect(
      within(section).getByRole("button", { name: "18 Kasım Çarşamba listesine dön" }),
    ).toBeInTheDocument();
  });

  it("an empty day says so", () => {
    setup([]);
    expect(daySection()).toHaveTextContent("Bu gün için paylaşım yok.");
  });
});

describe("caption line", () => {
  it("is one line without hashtags", () => {
    expect(captionLine("Hasat bitti ama iş bitmedi.\n\n#hasat #toprak")).toBe(
      "Hasat bitti ama iş bitmedi.",
    );
    expect(captionLine("Bu #hasat zamanı\nyeni sezon #tarım #2026")).toBe(
      "Bu hasat zamanı yeni sezon",
    );
    expect(captionLine("#yalnız #etiket")).toBe("");
    expect(captionLine("  Satır  bir\n\nSatır iki  ")).toBe("Satır bir Satır iki");
  });

  it("asks for a bigger thumbnail on a wider panel", () => {
    expect(pictureWidth(357)).toBe(320);
    expect(pictureWidth(520)).toBe(520);
    expect(pictureWidth(720)).toBe(720);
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
