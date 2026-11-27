// The right panel's default (Ayrıntılar has no top-bar icon; the selected icon comes back to it),
// its compact Kullanım (Gemini API included) and Ortam rows, and Takvim: the page has no day
// section and drives the panel, which shows only the day there (no mini month) and the mini
// month everywhere else.
import type { AiSpendSummary, ApiClient, Content, WorkerPresence } from "@studio/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cloudLine,
  nextSchedule,
  RightPanel,
  whenText,
} from "../../src/renderer/components/panels/right-panel.tsx";
import { PanelHeader, PanelTools } from "../../src/renderer/components/shell/top-bar.tsx";
import { dayKey, dayTitle } from "../../src/renderer/features/calendar/calendar-model.ts";
import CalendarPage from "../../src/renderer/features/calendar/calendar-page.tsx";
import { useCalendarSelection } from "../../src/renderer/features/calendar/calendar-selection.ts";
import { postKeys } from "../../src/renderer/features/posts/data.ts";
import { ApiContext } from "../../src/renderer/lib/api.ts";
import { geminiSpendLine } from "../../src/renderer/lib/spend.ts";
import { claudeUsageText, productionLine } from "../../src/renderer/lib/usage.ts";
import { DEFAULT_PANE, useAppStore } from "../../src/renderer/state/app-store.ts";
import type { HostSnapshot } from "../../src/shared/ipc.ts";
import { presence as basePresence, T } from "./fixtures.ts";
import { contentFor, schedule, slide, version } from "./post-fixtures.ts";

const studioMock = vi.hoisted(() => ({
  host: null as unknown,
  presence: null as unknown,
}));

vi.mock("../../src/renderer/state/studio.tsx", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/renderer/state/studio.tsx")>();
  return {
    ...actual,
    isHostUp: () => true,
    useHost: () => studioMock.host,
    useSettings: () => ({
      settings: { remoteControlEnabled: false, lanEnabled: false, remoteHostname: "" },
      update: vi.fn(),
    }),
    useJobs: () => ({ jobs: [], presence: studioMock.presence, status: "open", controller: null }),
    useJobsSnapshot: () => ({ jobs: [], presence: studioMock.presence, status: "open" }),
    useBrands: () => ({
      data: [
        {
          id: "b1",
          name: "MTM Agro",
          slug: "mtm-agro",
          defaultLanguage: "tr",
          status: "active",
          createdAt: T,
          updatedAt: T,
        },
      ],
      isSuccess: true,
      isLoading: false,
    }),
    useAccounts: () => ({ data: [], isSuccess: true, isError: false }),
    useConversations: () => ({ data: [], isSuccess: true }),
    useAgentChoice: () => [{ model: "opus", effort: "medium" }, vi.fn()],
  };
});

const HOST = {
  status: { kind: "running" },
  apiPort: 8790,
  lanPort: 8791,
  instance: "inst",
  lanUrls: [],
  tunnelUrl: null,
  tunnelNote: null,
  services: {},
  ownsChildren: true,
} as unknown as HostSnapshot;

const totals = (costUsd: number, calls: number) => ({
  costUsd,
  calls,
  unpricedCalls: 0,
  inputTokens: 1000,
  outputTokens: 100,
  thoughtsTokens: 0,
});

function spendSummary(over: Partial<AiSpendSummary> = {}): AiSpendSummary {
  return {
    provider: "gemini",
    currency: "USD",
    today: totals(0.5, 1),
    month: totals(1.27, 18),
    byModel: [],
    byProvider: [{ provider: "gemini", ...totals(1.27, 18) }],
    budget: {
      monthlyUsd: 10,
      remainingUsd: 8.73,
      usedPercent: 12.7,
      warning: false,
      stopAtBudget: false,
      exhausted: false,
    },
    balance: { known: false, remainingUsd: null, billingUrl: "https://aistudio.google.com/usage" },
    pricingVersion: "2026-11-18",
    dayStart: T,
    monthStart: T,
    ...over,
  } as AiSpendSummary;
}

const presence: WorkerPresence = {
  ...basePresence,
  usage: {
    windows: [
      { kind: "five_hour", usedPercent: 45, limited: false },
      { kind: "weekly", usedPercent: 12, limited: false },
    ],
    source: "claude-cli",
    observedAt: T,
  },
};

// A post today at noon, a second one the next day.
const today = dayKey(new Date());
const noon = new Date();
noon.setHours(12, 0, 0, 0);
const tomorrowNoon = new Date(noon.getTime() + 24 * 3_600_000);
const tomorrow = dayKey(tomorrowNoon);
const v1 = version("p1", 1, [slide({ renderedAssetId: "r1" })]);
const v2 = version("p2", 1, [slide({ renderedAssetId: "r2" })]);
const p1 = contentFor(v1, {
  status: "scheduled",
  title: "Hasat sonrası",
  caption: "Hasat bitti.\n\n#hasat",
});
const p2 = contentFor(v2, { id: "p2", status: "scheduled", title: "Toprak rehberi" });
const schedules = [
  schedule({ id: "s1", contentId: "p1", scheduledAt: noon.toISOString() }),
  schedule({ id: "s2", contentId: "p2", scheduledAt: tomorrowNoon.toISOString() }),
];

function apiFor(): ApiClient {
  const page = <X,>(items: X[]) => vi.fn(async () => ({ items, nextCursor: null }));
  return {
    schedules: { list: page(schedules) },
    contents: {
      list: page<Content>([p1, p2]),
      get: vi.fn(async (id: string) => (id === "p1" ? p1 : p2)),
    },
    plans: { list: page([]) },
    publishing: { status: vi.fn(async () => ({ mode: "local" })) },
    planning: { specialDays: vi.fn(async () => ({ days: [] })) },
    approvals: { list: vi.fn(async () => ({ items: [], nextCursor: null })) },
    ai: { spend: vi.fn(async () => spendSummary()) },
  } as unknown as ApiClient;
}

function wrap(ui: ReactNode, api: ApiClient = apiFor()) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(postKeys.version("p1", 1), v1);
  queryClient.setQueryData(postKeys.version("p2", 1), v2);
  // The posts screens' copies (their queries read the real host state in this setup).
  queryClient.setQueryData(postKeys.schedules("b1"), schedules);
  queryClient.setQueryData(postKeys.content("p1"), p1);
  queryClient.setQueryData(postKeys.content("p2"), p2);
  return render(
    <QueryClientProvider client={queryClient}>
      <ApiContext.Provider value={api}>{ui}</ApiContext.Provider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  studioMock.host = HOST;
  studioMock.presence = presence;
  useAppStore.setState({
    route: { kind: "new" },
    currentBrandId: "b1",
    panelPresented: true,
    panelPane: DEFAULT_PANE,
    panelWidth: 357,
    panelExpanded: false,
  });
  useCalendarSelection.setState({ brandId: null, day: null, entryId: null, labels: [] });
});

afterEach(() => {
  useAppStore.setState({ toasts: [] });
});

describe("Ayrıntılar is the panel's default", () => {
  it("has no top-bar icon; the other tools are there", () => {
    render(<PanelTools />);
    const bar = screen.getByRole("toolbar", { name: "Sağ panel" });
    expect(within(bar).queryByRole("button", { name: /Ayrıntılar/ })).toBeNull();
    for (const name of ["Arka plan işleri", "Takvim", "Medya", "Marka", "iPhone"]) {
      expect(within(bar).getByRole("button", { name })).toBeInTheDocument();
    }
  });

  it("clicking the selected icon deselects it and the panel shows Ayrıntılar", async () => {
    useAppStore.setState({ panelPresented: false });
    render(<PanelTools />);
    const takvim = screen.getByRole("button", { name: "Takvim" });
    await userEvent.click(takvim);
    expect(useAppStore.getState()).toMatchObject({ panelPresented: true, panelPane: "calendar" });
    await userEvent.click(takvim);
    expect(useAppStore.getState()).toMatchObject({ panelPresented: true, panelPane: "details" });
  });

  it("a closed panel opens on Ayrıntılar from its top-bar icon, which is gone while open", async () => {
    useAppStore.setState({ panelPresented: false, panelPane: "calendar" });
    const { unmount } = render(<PanelTools />);
    await userEvent.click(screen.getByRole("button", { name: /Paneli aç/ }));
    expect(useAppStore.getState()).toMatchObject({ panelPresented: true, panelPane: "details" });
    expect(screen.queryByRole("button", { name: /Paneli aç/ })).toBeNull();
    unmount();
    // Open: the header's panel icon (where the × was) closes it.
    render(<PanelHeader />);
    await userEvent.click(screen.getByRole("button", { name: /Paneli kapat/ }));
    expect(useAppStore.getState().panelPresented).toBe(false);
  });

  it("is what the store starts on", () => {
    expect(DEFAULT_PANE).toBe("details");
  });
});

describe("Ayrıntılar: Kullanım and Ortam", () => {
  it("lists one compact line per provider, Gemini API's spend included", async () => {
    studioMock.presence = {
      ...presence,
      providers: [
        {
          provider: "codex",
          state: "ready",
          account: "ChatGPT hesabı",
          cliVersion: null,
          defaultModel: null,
          models: [],
          loginUrl: null,
          tools: true,
          detail: null,
          checkedAt: T,
        },
      ],
    };
    wrap(<RightPanel width={357} />);
    const usage = screen.getByRole("heading", { name: "Kullanım" }).closest("section");
    expect(usage).not.toBeNull();
    const section = usage as HTMLElement;
    const claude = section.querySelector("[data-usage-line='Claude']");
    expect(claude).toHaveTextContent("5 sa %45 · Hafta %12");
    await waitFor(() =>
      expect(section.querySelector("[data-usage-line='Gemini API']")).toHaveTextContent(
        "$1.27 bu ay · 18 çağrı",
      ),
    );
    expect(section.querySelector("[data-usage-line='Codex']")).toHaveTextContent(
      "Hazır · ChatGPT hesabı",
    );
    // Antigravity was not reported: no line for it.
    expect(section.querySelector("[data-usage-line='Antigravity']")).toBeNull();
    // Compact: no per-window blocks with their own titles any more.
    expect(section).not.toHaveTextContent("5 saatlik limit");
  });

  it("does not list providers that cannot work (signed out, no key, not installed)", async () => {
    studioMock.presence = {
      ...presence,
      usage: undefined,
      claude: { ...presence.claude, status: "signed_out" },
      providers: [
        {
          provider: "codex",
          state: "signed_out",
          account: null,
          cliVersion: null,
          defaultModel: null,
          models: [],
          loginUrl: null,
          tools: true,
          detail: null,
          checkedAt: T,
        },
      ],
    } as typeof presence;
    wrap(<RightPanel width={357} />);
    await waitFor(() =>
      expect(document.querySelector("[data-usage-line='Gemini API']")).not.toBeNull(),
    );
    expect(document.querySelector("[data-usage-line='Claude']")).toBeNull();
    expect(document.querySelector("[data-usage-line='Codex']")).toBeNull();
  });

  it("says where production runs and the brand's next post", async () => {
    wrap(<RightPanel width={357} />);
    expect(screen.getByText("Üretim")).toBeInTheDocument();
    expect(screen.getByText("Mac açık · üretim Mac'te")).toBeInTheDocument();
    // The posts board's cached schedules and the post's title (no request of its own here).
    expect(await screen.findByText(/^(Bugün|Yarın) \d\d:00 · /)).toBeInTheDocument();
  });

  it("shows the cloud link in cloud mode", () => {
    studioMock.host = {
      ...HOST,
      cloud: { url: "https://studio.example.com", state: "connected", email: "", detail: null },
    };
    wrap(<RightPanel width={357} />);
    expect(screen.getByText("Bulut")).toBeInTheDocument();
    expect(screen.getByText("Bağlı · studio.example.com")).toBeInTheDocument();
    expect(screen.queryByText("Bu Mac")).toBeNull();
  });

  it("words the lines", () => {
    expect(claudeUsageText(presence)).toBe("5 sa %45 · Hafta %12");
    expect(claudeUsageText({ ...basePresence, online: false })).toBe("Mac çevrimdışı");
    expect(productionLine({ ...basePresence, online: false, queueLength: 2 }).text).toBe(
      "Mac kapalı · 2 iş bekliyor",
    );
    expect(productionLine(basePresence)).toEqual({
      text: "Mac açık · üretim Mac'te",
      online: true,
    });
    expect(geminiSpendLine(spendSummary())).toEqual({
      text: "$1.27 bu ay · 18 çağrı",
      percent: 12.7,
      warning: false,
    });
    expect(geminiSpendLine(spendSummary({ byProvider: [] })).text).toBe("Bu ay harcama yok");
    expect(
      cloudLine({ url: "https://x.example.com", state: "unreachable", email: "", detail: null }),
    ).toEqual({ text: "Ulaşılamıyor", tone: "danger" });
    const now = new Date(noon.getTime() - 3_600_000);
    expect(nextSchedule(schedules, now.getTime())?.id).toBe("s1");
    expect(nextSchedule(schedules, noon.getTime())?.id).toBe("s2");
    expect(whenText(noon.toISOString(), now)).toBe("Bugün 12:00");
    expect(whenText(tomorrowNoon.toISOString(), now)).toBe("Yarın 12:00");
  });
});

describe("Takvim: the page drives the panel", () => {
  it("the page has no day section; a day or a post chip shows in the panel, no mini month", async () => {
    useAppStore.setState({ route: { kind: "calendar" }, panelPane: "details" });
    const view = wrap(
      <>
        <CalendarPage />
        <RightPanel width={357} />
      </>,
    );
    // No list under the month any more.
    expect(screen.queryByRole("radio", { name: "Seçili gün" })).toBeNull();
    expect(screen.queryByRole("radio", { name: "Tüm ay" })).toBeNull();
    const grid = await screen.findByRole("grid");
    await within(grid).findAllByText("Hasat sonrası");

    // A day: the panel opens on Takvim with that day, and no mini month.
    const cell = view.container.querySelector<HTMLElement>(`[data-day="${tomorrow}"]`);
    expect(cell).not.toBeNull();
    await userEvent.click(cell as HTMLElement);
    expect(useAppStore.getState()).toMatchObject({ panelPresented: true, panelPane: "calendar" });
    const panel = screen.getByRole("complementary", { name: "Takvim" });
    expect(panel.querySelector("[data-page-day]")).not.toBeNull();
    expect(panel.querySelector("[data-mini-month-pane]")).toBeNull();
    expect(within(panel).queryByRole("button", { name: "Önceki ay" })).toBeNull();
    await waitFor(() =>
      expect(within(panel).getByRole("region", { name: dayTitle(tomorrow) })).toBeInTheDocument(),
    );
    expect(await within(panel).findByRole("img", { name: "Toprak rehberi" })).toBeInTheDocument();

    // A post chip of another day: its card in the panel.
    const chip = within(grid).getAllByText("Hasat sonrası")[0]?.closest("[data-entry]");
    await userEvent.click(chip as HTMLElement);
    expect(useCalendarSelection.getState().day).toBe(today);
    await waitFor(() =>
      expect(within(panel).getByRole("region", { name: dayTitle(today) })).toBeInTheDocument(),
    );
    expect(await within(panel).findByRole("img", { name: "Hasat sonrası" })).toBeInTheDocument();
    expect(panel.querySelector("[data-caption-line]")).toHaveTextContent("Hasat bitti.");
  });

  it("elsewhere the Takvim panel keeps its mini month", async () => {
    useAppStore.setState({ route: { kind: "new" }, panelPane: "calendar" });
    wrap(<RightPanel width={357} />);
    const panel = screen.getByRole("complementary", { name: "Takvim" });
    expect(panel.querySelector("[data-mini-month-pane]")).not.toBeNull();
    expect(panel.querySelector("[data-page-day]")).toBeNull();
    expect(within(panel).getByRole("button", { name: "Önceki ay" })).toBeInTheDocument();
    await act(async () => undefined);
  });
});
