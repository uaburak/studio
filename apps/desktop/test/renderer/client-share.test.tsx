// Sending posts to the brand's customers from the Mac (2026-11-29): the labels and rules
// (client-share/model.ts), the tile menu's "Müşteriye gönder…" / "Sözlü onay kaydet…", the
// tile's coloured decision label, the bulk bar's send with its result (what went, what was left
// out), the send dialog's form, the schedule warning (never a gate), the verbal approval, the
// customer app's "Onay bekleyenler" rule and its "Ajans, sözlü onayı kaydetti" line.
import type {
  ApiClient,
  Brand,
  ClientContentSummary,
  Content,
  ContentClientShare,
} from "@studio/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  awaitingApproval,
  changesRequested,
  feedbackKindText,
  stateLabel,
} from "../../src/renderer/features/client/adapter.ts";
import { ClientShareDialogs } from "../../src/renderer/features/client-share/dialogs.tsx";
import {
  bulkSendable,
  clientScheduleWarning,
  clientShareLabel,
  clientShareMenuEntries,
  notesBadge,
  sendBlocker,
  staleLabel,
  tileShareLabel,
  verbalApprovalAllowed,
} from "../../src/renderer/features/client-share/model.ts";
import { useClientShareStore } from "../../src/renderer/features/client-share/store.ts";
import { buildBoard } from "../../src/renderer/features/posts/board.ts";
import { Board } from "../../src/renderer/features/posts/posts-page.tsx";
import { usePostsStore } from "../../src/renderer/features/posts/store.ts";
import { ApiContext } from "../../src/renderer/lib/api.ts";
import { useAppStore } from "../../src/renderer/state/app-store.ts";
import { content, contentFor, version } from "./post-fixtures.ts";

const NOW = new Date("2026-11-17T10:00:00.000Z");
const brands = [{ id: "b1", name: "MTM Agro", status: "active" }] as Brand[];

function share(over: Partial<ContentClientShare> = {}): ContentClientShare {
  return {
    mode: "approval",
    state: "pending",
    stale: false,
    sharedAt: "2026-11-16T10:00:00.000Z",
    decidedAt: null,
    decisionSource: null,
    visible: true,
    automatic: false,
    unansweredNotes: 0,
    ...over,
  };
}

function providers(ui: ReactNode, api: unknown = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <ApiContext.Provider value={api as ApiClient}>{ui}</ApiContext.Provider>
    </QueryClientProvider>,
  );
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
    view: "board",
  });
  useClientShareStore.setState({
    sending: null,
    verbal: null,
    withdrawing: null,
    notes: null,
    result: null,
  });
});

afterEach(() => {
  useAppStore.setState({ toasts: [], lightbox: null });
});

describe("customer share rules", () => {
  it("names the decision with its colour", () => {
    expect(clientShareLabel(null)).toBeNull();
    expect(clientShareLabel(share())).toEqual({ text: "Müşteri onayı bekliyor", tone: "accent" });
    expect(clientShareLabel(share({ state: "approved", decisionSource: "client" }))).toEqual({
      text: "Müşteri onayladı",
      tone: "success",
    });
    expect(clientShareLabel(share({ state: "approved", decisionSource: "agency" }))?.text).toBe(
      "Müşteri onayladı (sözlü)",
    );
    expect(clientShareLabel(share({ state: "changes_requested" }))).toEqual({
      text: "Müşteri revize istedi",
      tone: "danger",
    });
    expect(clientShareLabel(share({ mode: "info" }))?.text).toBe("Müşteriye bilgi için gönderildi");
    // A post the customers only see automatically has no tile label.
    expect(tileShareLabel(share({ mode: "info", automatic: true }))).toBeNull();
    expect(staleLabel(share({ stale: true }))?.text).toBe("Yeni sürüm müşteriye gitmedi");
    expect(staleLabel(share({ stale: true, visible: false }))).toBeNull();
    expect(notesBadge(share({ unansweredNotes: 2 }))).toBe("2 not");
  });

  it("says why a post cannot be sent, and when a verbal approval applies", () => {
    const ref = { id: "v1", version: 1, contentHash: "0".repeat(64) };
    expect(sendBlocker(content())).toMatch(/sürümü yok/);
    expect(sendBlocker(content({ currentVersion: ref }), true)).toMatch(/üretiliyor/);
    expect(
      sendBlocker(content({ currentVersion: ref, deletedAt: "2026-11-17T00:00:00Z" })),
    ).toMatch(/silinmiş/);
    expect(sendBlocker(content({ currentVersion: ref }))).toBeNull();
    expect(verbalApprovalAllowed(content({ currentVersion: ref }))).toBe(true);
    expect(
      verbalApprovalAllowed(
        content({
          currentVersion: ref,
          clientShare: share({ state: "approved", decisionSource: "client" }),
        }),
      ),
    ).toBe(false);
    // An approval of an older version: a verbal approval of the new one is possible.
    expect(
      verbalApprovalAllowed(
        content({ currentVersion: ref, clientShare: share({ state: "approved", stale: true }) }),
      ),
    ).toBe(true);
  });

  it("builds the menu entries: send / send again, verbal approval, notes, withdraw", () => {
    const ref = { id: "v1", version: 1, contentHash: "0".repeat(64) };
    const handlers = { send: vi.fn(), verbal: vi.fn(), withdraw: vi.fn(), notes: vi.fn() };
    const labels = (c: Content) =>
      clientShareMenuEntries(c, handlers).map((e) => ("label" in e ? e.label : "—"));
    expect(labels(content({ currentVersion: ref }))).toEqual([
      "Müşteriye gönder…",
      "Sözlü onay kaydet…",
    ]);
    expect(labels(content({ currentVersion: ref, clientShare: share({ stale: true }) }))).toEqual([
      "Müşteriye tekrar gönder…",
      "Sözlü onay kaydet…",
      "Müşteri notları",
      "Müşteriden geri çek…",
    ]);
    expect(
      labels(
        content({
          currentVersion: ref,
          clientShare: share({ state: "approved", decisionSource: "agency", visible: false }),
        }),
      ),
    ).toEqual(["Müşteriye gönder…", "Müşteri notları", "Sözlü onay kaydını kaldır…"]);
    const [send] = clientShareMenuEntries(content(), handlers);
    expect(send).toMatchObject({ disabled: true, detail: expect.stringMatching(/sürümü yok/) });
  });

  it("warns before scheduling a post the customer has not approved, never blocks", () => {
    expect(clientScheduleWarning([content({ clientShare: share() })])).toMatch(
      /Müşteri henüz onaylamadı; yine de devam edebilirsin/,
    );
    expect(
      clientScheduleWarning([content({ clientShare: share({ state: "changes_requested" }) })]),
    ).toMatch(/Müşteri revize istedi/);
    expect(
      clientScheduleWarning([
        content({ clientShare: share({ state: "approved", decisionSource: "agency" }) }),
      ]),
    ).toBeNull();
    expect(clientScheduleWarning([content({ clientShare: share({ mode: "info" }) })])).toBeNull();
    expect(clientScheduleWarning([content()])).toBeNull();
    const many = clientScheduleWarning([
      content({ title: "A", clientShare: share() }),
      content({ title: "B", clientShare: share({ state: "changes_requested" }) }),
      content({ title: "C" }),
    ]);
    expect(many).toBe(
      "Müşteri henüz onaylamadı: A; müşteri revize istedi: B. Yine de devam edebilirsin.",
    );
  });

  it("splits a bulk send into posts that go and posts left out with the reason", () => {
    const ref = { id: "v1", version: 1, contentHash: "0".repeat(64) };
    const cards = [
      { content: content({ id: "a", title: "A", currentVersion: ref }), busy: false },
      { content: content({ id: "b", title: "B" }), busy: false },
      { content: content({ id: "c", title: "C", currentVersion: ref }), busy: true },
    ];
    const { take, skip } = bulkSendable(cards, (c) => c.busy);
    expect(take.map((c) => c.content.id)).toEqual(["a"]);
    expect(skip.map((s) => [s.title, s.reason])).toEqual([
      ["B", "Postun henüz bir sürümü yok; önce üret."],
      ["C", "Post üretiliyor; bitince gönderebilirsin."],
    ]);
  });
});

describe("the board", () => {
  function board(contents: Content[], api: unknown = {}) {
    const versions = new Map(
      contents.flatMap((c) => (c.currentVersion ? [[c.id, version(c.id, 1)] as const] : [])),
    );
    const cards = buildBoard({ contents, versions });
    providers(
      <>
        <Board
          cards={cards}
          loading={false}
          error={null}
          onRetry={() => undefined}
          brands={brands}
          brandName={() => "MTM Agro"}
          grouped={false}
          brandId="b1"
          now={NOW}
        />
        <ClientShareDialogs />
      </>,
      api,
    );
  }
  const tile = (id: string) =>
    screen.getAllByRole("listitem").find((li) => li.dataset.cardId === id) as HTMLElement;

  it("shows the customer's decision on the tile, in colour, with the stale and notes marks", () => {
    const v = version("p1", 1);
    board([
      contentFor(v, {
        title: "Onaylı",
        createdAt: "2026-11-05T09:00:00.000Z",
        clientShare: share({ state: "approved", decisionSource: "agency", stale: true }),
      }),
      contentFor(version("p2", 1), {
        id: "p2",
        title: "Revize",
        createdAt: "2026-11-06T09:00:00.000Z",
        clientShare: share({ state: "changes_requested", unansweredNotes: 2 }),
      }),
    ]);
    const first = tile("p1");
    expect(
      within(first).getByText("Müşteri onayladı (sözlü)").closest("[data-client-share-label]"),
    ).toHaveAttribute("data-client-share-label", "success");
    expect(within(first).getByText("Yeni sürüm müşteriye gitmedi")).toBeInTheDocument();
    const second = tile("p2");
    expect(within(second).getByText("Müşteri revize istedi · 2 not")).toBeInTheDocument();
    expect(
      within(second)
        .getByText("Müşteri revize istedi · 2 not")
        .closest("[data-client-share-label]"),
    ).toHaveAttribute("data-client-share-label", "danger");
  });

  it("sends from the tile's menu with a mode, a title and a note", async () => {
    const send = vi.fn(async () => ({}));
    const users = vi.fn(async () => ({ items: [] }));
    const v = version("p1", 1);
    board(
      [
        contentFor(v, { title: "Hasat", createdAt: "2026-11-05T09:00:00.000Z" }),
        content({ id: "p3", title: "Taslak", createdAt: "2026-11-06T09:00:00.000Z" }),
      ],
      {
        clientShares: { send },
        brandUsers: { list: users },
        contents: { get: vi.fn() },
      },
    );
    // No version: disabled with the reason.
    fireEvent.contextMenu(tile("p3"));
    const blocked = await screen.findByRole("menuitem", { name: /Müşteriye gönder/ });
    expect(blocked).toHaveAttribute("aria-disabled", "true");
    expect(blocked).toHaveTextContent("Postun henüz bir sürümü yok");
    await userEvent.keyboard("{Escape}");

    fireEvent.contextMenu(tile("p1"));
    await userEvent.click(await screen.findByRole("menuitem", { name: /^Müşteriye gönder/ }));
    const dialog = await screen.findByRole("dialog", { name: /müşteriye gönderilsin/ });
    // No customer account in the brand: said, but sending still works.
    expect(
      await within(dialog).findByText(
        /Bu markada müşteri yok; Ayarlar → Kullanıcılar ve roller'den ekle/,
      ),
    ).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("radio", { name: "Bilgi için" }));
    await userEvent.type(
      within(dialog).getByRole("textbox", { name: "Müşterinin göreceği başlık" }),
      "Hasat duyurusu",
    );
    await userEvent.type(
      within(dialog).getByRole("textbox", { name: "Müşteriye not" }),
      "Bakar mısın?",
    );
    await userEvent.click(within(dialog).getByRole("button", { name: "Gönder" }));
    await waitFor(() =>
      expect(send).toHaveBeenCalledWith("p1", {
        mode: "info",
        title: "Hasat duyurusu",
        message: "Bakar mısın?",
      }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(useAppStore.getState().toasts.at(-1)?.message).toBe("Müşteriye bilgi için gönderildi.");
  });

  it("records a verbal approval from the tile's menu", async () => {
    const verbalApproval = vi.fn(async () => ({}));
    board([contentFor(version("p1", 1), { title: "Hasat" })], {
      clientShares: { verbalApproval },
      contents: { get: vi.fn() },
    });
    fireEvent.contextMenu(tile("p1"));
    await userEvent.click(await screen.findByRole("menuitem", { name: /Sözlü onay kaydet/ }));
    const dialog = await screen.findByRole("dialog", { name: "Müşteri sözlü onayladı" });
    expect(dialog).toHaveTextContent("Post müşteriye gönderilmez, yalnızca kayıt tutulur.");
    await userEvent.type(
      within(dialog).getByRole("textbox", { name: "Sözlü onay notu" }),
      "telefonda onayladı",
    );
    await userEvent.click(within(dialog).getByRole("button", { name: "Kaydet" }));
    await waitFor(() =>
      expect(verbalApproval).toHaveBeenCalledWith("p1", { note: "telefonda onayladı" }),
    );
  });

  it("sends the picked posts from the bulk bar and lists what was left out", async () => {
    const send = vi.fn(async () => ({}));
    board(
      [
        contentFor(version("p1", 1), { title: "Hasat", createdAt: "2026-11-05T09:00:00.000Z" }),
        content({ id: "p3", title: "Taslak", createdAt: "2026-11-06T09:00:00.000Z" }),
      ],
      {
        clientShares: { send },
        brandUsers: { list: async () => ({ items: [{ role: "client", status: "active" }] }) },
      },
    );
    act(() => usePostsStore.getState().setPicked(["p1", "p3"]));
    const bar = screen.getByRole("toolbar", { name: "Seçili postlar" });
    await userEvent.click(within(bar).getByRole("button", { name: "Müşteriye gönder" }));
    const dialog = await screen.findByRole("dialog", { name: "1 post müşteriye gönderilsin" });
    expect(dialog).toHaveTextContent("1 post gönderilmeyecek");
    // Bulk: no single title for many posts.
    expect(
      within(dialog).queryByRole("textbox", { name: "Müşterinin göreceği başlık" }),
    ).toBeNull();
    await userEvent.click(within(dialog).getByRole("button", { name: "Gönder" }));
    const result = await screen.findByRole("dialog", { name: "Müşteriye gönderim" });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith("p1", { mode: "approval" });
    expect(result).toHaveTextContent("Müşteriye onay için gönderildi.");
    const skipped = within(result).getByRole("list", { name: "Atlanan postlar" });
    expect(skipped).toHaveTextContent("Taslak");
    expect(skipped).toHaveTextContent("Postun henüz bir sürümü yok");
    expect(usePostsStore.getState().picked).toEqual([]);
  });
});

describe("the customer app", () => {
  const item = (over: Partial<ClientContentSummary>): ClientContentSummary => ({
    id: "c1",
    brandId: "b1",
    type: "post",
    title: null,
    caption: "",
    state: "awaiting_approval",
    mode: "approval",
    version: 1,
    contentHash: "0".repeat(64),
    slideCount: 1,
    coverAssetId: null,
    sharedAt: "2026-11-16T10:00:00.000Z",
    decidedAt: null,
    scheduledAt: null,
    publishedAt: null,
    ...over,
  });

  it("waits only for posts sent for approval; change requests apart; verbal ones say so", () => {
    const list = [
      item({ id: "w" }),
      item({ id: "i", state: "shared", mode: "info" }),
      item({ id: "r", state: "changes_requested" }),
      item({ id: "s", state: "scheduled", mode: "info" }),
    ];
    expect(awaitingApproval(list).map((i) => i.id)).toEqual(["w"]);
    expect(changesRequested(list).map((i) => i.id)).toEqual(["r"]);
    expect(stateLabel(item({ state: "approved", decisionSource: "agency" }))).toBe(
      "Onaylandı (sözlü)",
    );
    expect(stateLabel(item({ state: "approved", decisionSource: "client" }))).toBe("Onaylandı");
    expect(feedbackKindText({ kind: "approved", author: { kind: "agency", name: "Ajans" } })).toBe(
      "Ajans, sözlü onayı kaydetti",
    );
    expect(feedbackKindText({ kind: "approved", author: { kind: "client", name: "Ayşe" } })).toBe(
      "Onayladı",
    );
  });
});
