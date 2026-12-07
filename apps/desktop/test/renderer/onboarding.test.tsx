import type { ApiClient, Brand, WorkerPresence } from "@studio/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DirectoryBridge, DirectoryView } from "../../src/shared/directory-ipc.ts";
import type { DesktopSettings, HostSnapshot, SettingsPatch } from "../../src/shared/ipc.ts";
import type { OutputFolderBridge } from "../../src/shared/output-folder.ts";

const T = "2026-11-17T10:00:00.000Z";

const state = vi.hoisted(() => {
  const localHost: HostSnapshot = {
    status: { kind: "running" },
    apiPort: 8790,
    lanPort: null,
    instance: "i",
    lanUrls: [],
    tunnelUrl: null,
    tunnelNote: null,
    services: {},
    ownsChildren: true,
  };
  const listeners = new Set<() => void>();
  const s = {
    settings: null as unknown as DesktopSettings,
    brands: [] as Brand[],
    presence: null as WorkerPresence | null,
    localHost,
    host: localHost,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** Like the main process: saves and broadcasts to the renderer. */
    setSettings(next: DesktopSettings) {
      s.settings = next;
      for (const l of listeners) l();
    },
    update: null as unknown as (patch: SettingsPatch) => void,
  };
  return s;
});

vi.mock("../../src/renderer/state/studio.tsx", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    queryKeys: { brands: ["brands"], conversations: ["conversations"], accounts: ["accounts"] },
    isHostUp: () => true,
    useHost: () => state.host,
    useSettings: () => ({
      settings: useSyncExternalStore(state.subscribe, () => state.settings),
      update: state.update,
    }),
    useJobs: () => ({ jobs: [], presence: state.presence, status: "open" }),
    useJobsSnapshot: () => ({ jobs: [], presence: state.presence, status: "open" }),
    useBrands: () => ({ data: state.brands, isSuccess: true, isLoading: false }),
    useAccounts: () => ({ data: [], isSuccess: true, isError: false }),
  };
});

import { resetDirectoryStore } from "../../src/renderer/features/directory/store.ts";
import {
  EMPTY_DRAFT,
  withName,
  withSlug,
} from "../../src/renderer/features/onboarding/brand-form.tsx";
import {
  aiReady,
  type ButtonContext,
  brandProblem,
  CLOSE_BLOCKED,
  canVisit,
  closedEarly,
  DEFAULT_ONBOARDING,
  displayPath,
  FOLDER_REASON,
  finished,
  flowSteps,
  folderGate,
  folderMissing,
  markStep,
  needsSetup,
  nextStep,
  normalizedHandle,
  type OnboardingStep,
  onboardingView,
  parseStep,
  previousStep,
  reminderItems,
  shouldAutoOpen,
  startStep,
  stepButtons,
  stepStatus,
  summaryLines,
  toolsReady,
} from "../../src/renderer/features/onboarding/model.ts";
import { OnboardingSheet } from "../../src/renderer/features/onboarding/onboarding-sheet.tsx";
import { SetupReminder } from "../../src/renderer/features/onboarding/setup-reminder.tsx";
import {
  openOnboarding,
  reopenOnboarding,
  useOnboardingSheet,
} from "../../src/renderer/features/onboarding/store.ts";
import {
  endTour,
  isTourActive,
  startTour,
  TourLayer,
  tourTiming,
} from "../../src/renderer/features/onboarding/tour.tsx";
import {
  placeCard,
  spotlightBox,
  TOUR_STEPS,
} from "../../src/renderer/features/onboarding/tour-model.ts";
import { ApiContext } from "../../src/renderer/lib/api.ts";
import {
  createFallbackBridge,
  fallbackSettings,
  setBridge,
} from "../../src/renderer/lib/bridge.ts";
import { useAppStore } from "../../src/renderer/state/app-store.ts";
import type { OnboardingState } from "../../src/shared/ipc.ts";

const FULL: OnboardingStep[] = [
  "welcome",
  "folder",
  "ai",
  "tools",
  "brand",
  "social",
  "phone",
  "done",
];

const progress = (patch: Partial<OnboardingState> = {}): OnboardingState => ({
  ...DEFAULT_ONBOARDING,
  ...patch,
});

const buttonCtx: ButtonContext = {
  mode: "full",
  ready: false,
  first: false,
  hasBrand: false,
  createdBrand: false,
  brandName: "",
  brandProblem: "Marka adını yaz.",
  creating: false,
};

// --- the steps ---------------------------------------------------------------------------------

describe("onboarding model: steps and order", () => {
  it("runs welcome → folder → ai → tools → brand → social → phone → done on the Mac", () => {
    expect(flowSteps({ folder: true, cloud: false })).toEqual(FULL);
    // The browser preview and the web app: no output folder to pick.
    expect(flowSteps({ folder: false, cloud: false })).not.toContain("folder");
    // Cloud mode: no folder and no pairing with this Mac.
    expect(flowSteps({ folder: false, cloud: true })).toEqual([
      "welcome",
      "ai",
      "tools",
      "brand",
      "social",
      "done",
    ]);
    expect(nextStep("welcome", FULL)).toBe("folder");
    expect(nextStep("phone", FULL)).toBe("done");
    expect(nextStep("done", FULL)).toBe("done");
    expect(previousStep("ai", FULL)).toBe("folder");
    expect(previousStep("welcome", FULL)).toBe("welcome");
  });

  it("reads the earlier guide's saved steps onto the new ones", () => {
    expect(parseStep("claude")).toBe("ai");
    expect(parseStep("server")).toBe("phone");
    expect(parseStep("brand")).toBe("brand");
    expect(parseStep("bogus")).toBe("welcome");
    expect(parseStep(undefined)).toBe("welcome");
  });

  it("resumes where it stopped, from the start after finishing, never past a missing folder", () => {
    const at = (saved: Partial<OnboardingState>, folder: boolean, requested?: OnboardingStep) =>
      startStep(progress(saved), FULL, { requested: requested ?? null, folderMissing: folder });
    expect(at({ step: "social" }, false)).toBe("social");
    expect(at({ step: "server", skipped: true }, false)).toBe("phone");
    expect(at({ step: "done", completed: true }, false)).toBe("welcome");
    expect(at({ step: "done", completed: true }, false, "tools")).toBe("tools");
    // The folder rule: a saved later step (or one asked for) waits behind the folder.
    expect(at({ step: "social" }, true)).toBe("folder");
    expect(at({ step: "welcome" }, true, "ai")).toBe("folder");
    expect(at({ step: "welcome" }, true)).toBe("welcome");
    // A step this guide does not have (cloud mode's phone) starts over.
    expect(
      startStep(progress({ step: "phone" }), flowSteps({ folder: false, cloud: true }), {
        requested: null,
        folderMissing: false,
      }),
    ).toBe("welcome");
  });

  it("the step list jumps anywhere, but not past a missing folder", () => {
    expect(canVisit("phone", FULL, false)).toBe(true);
    expect(canVisit("welcome", FULL, true)).toBe(true);
    expect(canVisit("folder", FULL, true)).toBe(true);
    expect(canVisit("ai", FULL, true)).toBe(false);
    expect(canVisit("done", FULL, true)).toBe(false);
    expect(canVisit("folder", ["welcome", "ai"], false)).toBe(false);
  });
});

describe("onboarding model: the folder rule", () => {
  it("applies to the Mac app's owner without a folder only", () => {
    expect(folderMissing({ folder: true, cloud: false }, "")).toBe(true);
    expect(folderMissing({ folder: true, cloud: false }, "   ")).toBe(true);
    expect(folderMissing({ folder: true, cloud: false }, "/Users/b/Documents/Studio")).toBe(false);
    expect(folderMissing({ folder: false, cloud: true }, "")).toBe(false);
  });

  it("a new owner gets the whole guide, one who finished (or skipped) gets the folder alone", () => {
    expect(folderGate(progress(), true)).toBe("full");
    expect(folderGate(progress({ completed: true, step: "done" }), true)).toBe("folder");
    // The earlier guide's "skipped" flag does not skip the folder.
    expect(folderGate(progress({ skipped: true, step: "brand" }), true)).toBe("folder");
    expect(folderGate(progress({ completed: true }), false)).toBeNull();
  });

  it("opens by itself (with a folder) only when something needs setting up, once", () => {
    expect(needsSetup(0, "signed_in")).toBe(true);
    expect(needsSetup(2, "signed_out")).toBe(true);
    expect(needsSetup(2, "signed_in")).toBe(false);
    expect(needsSetup(2, null)).toBe(false);
    expect(shouldAutoOpen(progress(), 0, null)).toBe(true);
    expect(shouldAutoOpen(progress({ skipped: true }), 0, null)).toBe(false);
    expect(shouldAutoOpen(progress({ completed: true }), 0, "signed_out")).toBe(false);
  });
});

describe("onboarding model: buttons", () => {
  it("the folder step's Devam stays off with its reason until a folder is chosen", () => {
    expect(stepButtons("folder", buttonCtx)).toMatchObject({
      primary: { title: "Devam", enabled: false, action: "advance" },
      secondary: null,
      back: true,
      reason: FOLDER_REASON,
    });
    expect(stepButtons("folder", { ...buttonCtx, ready: true })).toMatchObject({
      primary: { enabled: true },
      reason: null,
    });
    // The folder alone: no Geri, and Devam closes.
    expect(
      stepButtons("folder", { ...buttonCtx, mode: "folder", first: true, ready: true }),
    ).toMatchObject({ primary: { title: "Devam", action: "finish-folder" }, back: false });
  });

  it("an optional step offers “Şimdilik geç” until it is done", () => {
    for (const step of ["ai", "tools", "social", "phone"] as const) {
      expect(stepButtons(step, buttonCtx).primary).toMatchObject({
        title: "Şimdilik geç",
        kind: "secondary",
        enabled: true,
        action: "skip",
      });
      expect(stepButtons(step, { ...buttonCtx, ready: true }).primary).toMatchObject({
        title: "Devam",
        kind: "primary",
        action: "advance",
      });
    }
  });

  it("welcome, brand and the last page", () => {
    expect(stepButtons("welcome", { ...buttonCtx, first: true })).toMatchObject({
      primary: { title: "Başla", action: "advance" },
      back: false,
    });
    expect(stepButtons("brand", buttonCtx)).toMatchObject({
      primary: { title: "Markayı oluştur", enabled: false, action: "create-brand" },
      secondary: { title: "Şimdilik geç", action: "skip" },
    });
    expect(
      stepButtons("brand", { ...buttonCtx, brandName: "MTM", brandProblem: null }).primary.enabled,
    ).toBe(true);
    expect(stepButtons("brand", { ...buttonCtx, hasBrand: true }).primary).toMatchObject({
      title: "Devam",
      action: "advance",
    });
    expect(stepButtons("done", buttonCtx)).toMatchObject({
      primary: { title: "Studio'yu kullanmaya başla", action: "finish" },
      secondary: { title: "Turu başlat", action: "tour" },
    });
  });
});

describe("onboarding model: progress, summary and the reminder", () => {
  const live = {
    folder: true,
    ai: false,
    tools: true,
    brand: false,
    social: false,
    phone: undefined,
  };

  it("marks steps done or skipped, one list each", () => {
    let s = markStep(progress(), "ai", "skipped");
    expect(s.skippedSteps).toEqual(["ai"]);
    s = markStep(s, "ai", "done");
    expect(s).toMatchObject({ doneSteps: ["ai"], skippedSteps: [] });
  });

  it("closing early keeps the step and counts what is not done as skipped", () => {
    const s = closedEarly(progress({ doneSteps: ["folder"] }), "tools", FULL, live);
    expect(s).toMatchObject({ skipped: true, completed: false, step: "tools" });
    expect(s.doneSteps).toEqual(expect.arrayContaining(["folder", "tools"]));
    expect(s.skippedSteps).toEqual(expect.arrayContaining(["ai", "brand", "social", "phone"]));
    const done = finished(s, FULL, { ...live, ai: true });
    expect(done).toMatchObject({ completed: true, skipped: false, step: "done" });
    expect(done.doneSteps).toContain("ai");
    expect(done.skippedSteps).not.toContain("ai");
  });

  it("the step list shows what holds now, else what the guide saw", () => {
    const s = progress({ doneSteps: ["tools"], skippedSteps: ["ai"] });
    expect(stepStatus("folder", live, s)).toBe("done");
    expect(stepStatus("ai", live, s)).toBe("skipped");
    expect(stepStatus("tools", { tools: undefined }, s)).toBe("done");
    expect(stepStatus("social", live, s)).toBe("pending");
    const lines = summaryLines(FULL, live, s);
    expect(lines.map((l) => l.step)).toEqual(["folder", "ai", "tools", "brand", "social", "phone"]);
    expect(lines[1]).toMatchObject({
      status: "skipped",
      text: "Yapay zekâ bağlanmadı: bağlamadan üretim yapılamaz",
      later: "Ayarlar → Yapay zekâ",
    });
    expect(lines[0]).toMatchObject({ status: "done", later: null });
  });

  it("reminds only of skipped important steps that are still missing", () => {
    const skipped = progress({
      completed: true,
      skippedSteps: ["ai", "tools", "brand", "social", "phone"],
    });
    expect(reminderItems(skipped, live).map((i) => i.step)).toEqual(["ai", "brand"]);
    // Accounts belong to a brand: with one, the account reminder shows too.
    expect(reminderItems(skipped, { ...live, brand: true }).map((i) => i.step)).toEqual([
      "ai",
      "social",
    ]);
    // Unknown (the worker not up yet) says nothing.
    expect(reminderItems(skipped, { ...live, ai: undefined }).map((i) => i.step)).toEqual([
      "brand",
    ]);
    expect(reminderItems({ ...skipped, reminderDismissed: true }, live)).toEqual([]);
    // Never during the guide, nor for an owner whose earlier guide kept no list.
    expect(reminderItems({ ...skipped, completed: false }, live)).toEqual([]);
    expect(reminderItems(progress({ completed: true }), live)).toEqual([]);
  });

  it("fills a short or old saved value", () => {
    expect(onboardingView({ completed: true } as Partial<OnboardingState>)).toEqual({
      ...DEFAULT_ONBOARDING,
      completed: true,
    });
    expect(onboardingView(null)).toEqual(DEFAULT_ONBOARDING);
  });

  it("knows when an AI or the tools are ready, and shows home as ~", () => {
    expect(aiReady({ claude: "signed_in" })).toBe(true);
    expect(aiReady({ claude: "signed_out", gemini: "ready" })).toBe(true);
    expect(aiReady({ claude: "signed_out", providers: [{ state: "ready" }] })).toBe(true);
    expect(aiReady({ claude: "signed_out", gemini: "not_configured", providers: [] })).toBe(false);
    expect(toolsReady([])).toBeUndefined();
    expect(
      toolsReady([
        { optional: false, state: "installed" },
        { optional: true, state: "missing" },
      ]),
    ).toBe(true);
    expect(toolsReady([{ optional: false, state: "missing" }])).toBe(false);
    expect(displayPath("/Users/burak/Documents/Studio")).toBe("~/Documents/Studio");
    expect(displayPath("/Volumes/Disk/Studio")).toBe("/Volumes/Disk/Studio");
    expect(displayPath("C:\\Users\\burak\\Documents")).toBe("~\\Documents");
  });

  it("brand form: short name follows the name until edited, and is checked", () => {
    const named = withName(EMPTY_DRAFT, "Çiftçi Şükrü Ağa");
    expect(named.slug).toBe("ciftci-sukru-aga");
    const edited = withSlug(named, "kisa");
    expect(withName(edited, "Başka").slug).toBe("kisa");
    expect(brandProblem("", "")).toBe("Marka adını yaz.");
    expect(brandProblem("X", "Bad Slug")).toContain("küçük harf");
    expect(brandProblem("MTM", "mtm")).toBeNull();
    expect(normalizedHandle(" mtmagro ")).toBe("@mtmagro");
    expect(normalizedHandle("")).toBe("");
  });
});

// --- the sheet ----------------------------------------------------------------------------------

const SUGGESTED = "/Users/burak/Documents/Studio";

function folderBridge(options: { picked?: string | null } = {}) {
  const saveFolder = (path: string) => {
    state.setSettings({ ...state.settings, outputFolder: path });
    return { ok: true as const, path };
  };
  const group: OutputFolderBridge = {
    suggested: vi.fn(async () => SUGGESTED),
    createSuggested: vi.fn(async () => saveFolder(SUGGESTED)),
    select: vi.fn(async (path: string) => saveFolder(path)),
    reveal: vi.fn(async () => ({ ok: true as const, path: state.settings.outputFolder })),
  };
  const choose = vi.fn(async () => options.picked ?? null);
  setBridge({ ...createFallbackBridge(), outputFolder: group, chooseOutputFolder: choose });
  return { group, choose };
}

const api = {
  workers: {
    claude: async () => ({ account: null, online: true, sent: 0 }),
    gemini: async () => ({ account: null, online: true, sent: 0 }),
    providers: async () => ({ providers: [], online: true, sent: 0 }),
  },
  ai: { keys: async () => ({ items: [], vaultReady: true }) },
  tools: { list: async () => ({ tools: [], online: false }) },
  brands: {
    create: vi.fn(async (input: { name: string; slug?: string; defaultLanguage?: string }) => ({
      id: "new",
      name: input.name,
      slug: input.slug ?? "x",
      defaultLanguage: input.defaultLanguage ?? "tr",
      status: "active",
      createdAt: T,
      updatedAt: T,
    })),
  },
  pairing: {
    createCode: vi.fn(async () => ({
      code: "123456",
      expiresAt: "2099-01-01T00:00:00.000Z",
      secret: "s".repeat(43),
      secretExpiresAt: "2099-01-01T00:00:00.000Z",
    })),
    routes: async () => ({
      macName: "Mac",
      macId: "i",
      lanAddresses: ["192.168.1.5"],
      lanPort: 8791,
      bonjourName: null,
      tunnelUrl: null,
      updatedAt: T,
    }),
  },
  devices: { list: async () => ({ items: [] }) },
} as unknown as ApiClient;

function wrap(ui: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <ApiContext.Provider value={api}>
      <QueryClientProvider client={client}>{ui}</QueryClientProvider>
    </ApiContext.Provider>,
  );
}

function lastOnboarding(): OnboardingState {
  const calls = vi.mocked(state.update).mock.calls.filter((c) => c[0].onboarding);
  return calls.at(-1)?.[0].onboarding as OnboardingState;
}

beforeEach(() => {
  state.host = state.localHost;
  state.presence = null;
  state.brands = [];
  state.settings = fallbackSettings();
  state.update = vi.fn((patch: SettingsPatch) => {
    state.setSettings({
      ...state.settings,
      ...patch,
      onboarding: { ...state.settings.onboarding, ...patch.onboarding },
    } as DesktopSettings);
  });
  setBridge(undefined);
  useOnboardingSheet.setState({
    open: false,
    mode: "full",
    requested: null,
    resumeAfterSettings: null,
    folderGate: null,
  });
  useAppStore.setState({ settingsOpen: false, panelPresented: false, sidebarPresented: true });
});

afterEach(() => {
  endTour();
  setBridge(undefined);
});

describe("OnboardingSheet: a new owner on the Mac", () => {
  it("opens by itself for the folder, walks every step in order and keeps the progress", async () => {
    const { group } = folderBridge();
    wrap(<OnboardingSheet />);
    // No folder: the guide is up without being asked.
    const dialog = screen.getByRole("dialog", { name: "Kurulum" });
    const steps = within(screen.getByRole("navigation", { name: "Kurulum adımları" }));
    expect(steps.getAllByRole("listitem")).toHaveLength(8);
    expect(steps.getByRole("button", { name: /^Çıktı klasörü\s*Zorunlu/ })).toBeEnabled();
    // Nothing past the folder can be reached yet.
    expect(steps.getByRole("button", { name: /^Yapay zekâ/ })).toBeDisabled();
    expect(screen.getByRole("heading", { name: "Studio'ya hoş geldin" })).toBeInTheDocument();
    expect(screen.getByText("Adım 1 / 8")).toBeInTheDocument();
    // No ✕ while the folder is missing.
    expect(within(dialog).queryByRole("button", { name: "Kurulumu kapat" })).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Başla" }));
    const heading = screen.getByRole("heading", { name: "Çıktı klasörü" });
    // The page says it is required (the step list does too).
    expect(within(heading.parentElement as HTMLElement).getByText("Zorunlu")).toBeInTheDocument();
    expect(screen.getByRole("figure", { name: "Çıktı klasörünün düzeni" })).toHaveTextContent(
      "Postlar · Reels · Story · Görseller",
    );
    expect(lastOnboarding()).toMatchObject({ step: "folder", completed: false });
    const devam = screen.getByRole("button", { name: "Devam" });
    expect(devam).toBeDisabled();
    expect(devam).toHaveAccessibleDescription(FOLDER_REASON);

    // Esc cannot close it now; it says why.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByRole("alert")).toHaveTextContent(CLOSE_BLOCKED);
    expect(useOnboardingSheet.getState().open).toBe(true);

    await userEvent.click(screen.getByRole("button", { name: "Önerileni kullan" }));
    expect(group.createSuggested).toHaveBeenCalledTimes(1);
    expect(await screen.findByText("Seçilen klasör")).toBeInTheDocument();
    expect(screen.getByText("~/Documents/Studio")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "Devam" })).toBeEnabled();
    await userEvent.click(screen.getByRole("button", { name: "Devam" }));

    expect(screen.getByRole("heading", { name: "Yapay zekâ" })).toBeInTheDocument();
    expect(lastOnboarding()).toMatchObject({ step: "ai", doneSteps: ["folder"] });
    expect(
      screen.getByText("Şimdilik geçebilirsin; ama bir yapay zekâ bağlamadan üretim yapılamaz."),
    ).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Şimdilik geç" }));
    expect(lastOnboarding().skippedSteps).toEqual(["ai"]);

    expect(screen.getByRole("heading", { name: "Araçlar" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Şimdilik geç" }));

    expect(screen.getByRole("heading", { name: "İlk marka" })).toBeInTheDocument();
    await userEvent.type(screen.getByRole("textbox", { name: "Marka adı" }), "MTM Agro");
    await userEvent.click(screen.getByRole("button", { name: "Markayı oluştur" }));
    expect(api.brands.create).toHaveBeenCalledWith({
      name: "MTM Agro",
      slug: "mtm-agro",
      defaultLanguage: "tr",
    });

    expect(await screen.findByRole("heading", { name: "Sosyal hesaplar" })).toBeInTheDocument();
    expect(lastOnboarding().doneSteps).toEqual(["folder", "brand"]);
    expect(screen.getByText("Henüz bağlı hesap yok")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Şimdilik geç" }));

    expect(screen.getByRole("heading", { name: "iPhone ve uzaktan erişim" })).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Aynı Wi-Fi" })).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Uzaktan erişim" })).toBeInTheDocument();
    expect(await screen.findByRole("region", { name: "iPhone'u bağla" })).toBeInTheDocument();
    // Geri goes back a step (nothing is lost) …
    await userEvent.click(screen.getByRole("button", { name: "Geri" }));
    expect(screen.getByRole("heading", { name: "Sosyal hesaplar" })).toBeInTheDocument();
    // … and the step list jumps forward again.
    await userEvent.click(
      within(screen.getByRole("navigation", { name: "Kurulum adımları" })).getByRole("button", {
        name: /^iPhone ve uzaktan erişim/,
      }),
    );
    await userEvent.click(screen.getByRole("button", { name: "Şimdilik geç" }));

    expect(screen.getByRole("heading", { name: "Hazırsın" })).toBeInTheDocument();
    const summary = within(screen.getByRole("list", { name: "Kurulum özeti" }));
    expect(summary.getByText(/Çıktı klasörü seçildi/)).toHaveTextContent("~/Documents/Studio");
    expect(summary.getByText(/Yapay zekâ bağlanmadı/)).toHaveTextContent("geçildi");
    expect(summary.getByText(/İlk marka hazır/)).toHaveTextContent("MTM Agro");
    await userEvent.click(screen.getByRole("button", { name: "Studio'yu kullanmaya başla" }));
    const saved = lastOnboarding();
    expect(saved).toMatchObject({ completed: true, skipped: false, step: "done" });
    expect(saved.doneSteps).toEqual(expect.arrayContaining(["folder", "brand"]));
    expect(saved.skippedSteps).toEqual(expect.arrayContaining(["ai", "tools", "social", "phone"]));
    expect(useOnboardingSheet.getState().open).toBe(false);
    // With the folder saved, the guide stays closed.
    expect(useOnboardingSheet.getState().folderGate).toBeNull();
  });

  it("a folder Studio cannot use is not saved; the reason shows and Devam stays off", async () => {
    const { group } = folderBridge({ picked: "/Volumes/Salt" });
    vi.mocked(group.select).mockResolvedValueOnce({
      ok: false,
      message:
        "Bu klasör salt okunur bir diskte; Studio buraya dosya kaydedemez. Başka bir klasör seç.",
    });
    state.settings = { ...state.settings, onboarding: progress({ step: "folder" }) };
    wrap(<OnboardingSheet />);
    expect(screen.getByRole("heading", { name: "Çıktı klasörü" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Klasör seç…" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("salt okunur");
    expect(screen.getByRole("button", { name: "Devam" })).toBeDisabled();
    expect(state.settings.outputFolder).toBe("");
  });

  it("resumes at the saved step after a restart", () => {
    folderBridge();
    state.settings = {
      ...state.settings,
      outputFolder: SUGGESTED,
      onboarding: progress({ step: "social", doneSteps: ["folder"] }),
    };
    openOnboarding();
    wrap(<OnboardingSheet />);
    expect(screen.getByRole("heading", { name: "Sosyal hesaplar" })).toBeInTheDocument();
    expect(screen.getByText("Adım 6 / 8")).toBeInTheDocument();
    // No brand yet: the step explains instead of offering a button.
    expect(screen.getByText(/Hesaplar bir markaya bağlanır/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Ayarlar → Hesaplar'da bağla" })).toBeNull();
  });

  it("with a folder, Esc and ✕ close it; what was not done counts as skipped", async () => {
    folderBridge();
    state.settings = {
      ...state.settings,
      outputFolder: SUGGESTED,
      onboarding: progress({ step: "tools", doneSteps: ["folder"] }),
    };
    openOnboarding();
    wrap(<OnboardingSheet />);
    expect(screen.getByRole("button", { name: "Kurulumu kapat" })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(useOnboardingSheet.getState().open).toBe(false);
    expect(lastOnboarding()).toMatchObject({ skipped: true, completed: false, step: "tools" });
    expect(lastOnboarding().skippedSteps).toEqual(
      expect.arrayContaining(["ai", "tools", "brand", "social", "phone"]),
    );
    // Yardım → Kurulumu yeniden göster: back at the same step.
    act(() => reopenOnboarding());
    expect(screen.getByRole("heading", { name: "Araçlar" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Kurulumu kapat" }));
    expect(useOnboardingSheet.getState().open).toBe(false);
  });
});

describe("OnboardingSheet: after the sign-in screen (local mode)", () => {
  const signedIn: DirectoryView = {
    available: true,
    state: "signed_in",
    account: { email: "ayse@studio.test", name: "Ayşe Yılmaz", picture: null },
    computerName: "Ayşe'nin bilgisayarı",
    managedTunnel: null,
    detail: null,
  };

  afterEach(() => resetDirectoryStore());

  function signedInBridge() {
    const directory: DirectoryBridge = {
      view: async () => signedIn,
      signIn: async () => ({ ok: true, view: signedIn }),
      cancel: async () => undefined,
      signOut: async () => ({
        ok: true,
        view: { ...signedIn, state: "signed_out", account: null },
      }),
      onChange: () => () => undefined,
    };
    setBridge({ ...createFallbackBridge(), outputFolder: folderBridge().group, directory });
  }

  it("greets the signed-in account by name", async () => {
    signedInBridge();
    openOnboarding();
    wrap(<OnboardingSheet />);
    expect(
      await screen.findByRole("heading", { name: "Studio'ya hoş geldin, Ayşe Yılmaz" }),
    ).toBeInTheDocument();
  });

  it("the phone step says which account the iPhone uses; no sign-in button, no phone yet", async () => {
    signedInBridge();
    state.settings = {
      ...state.settings,
      outputFolder: SUGGESTED,
      onboarding: progress({ step: "phone", doneSteps: ["folder"] }),
    };
    openOnboarding();
    wrap(<OnboardingSheet />);
    expect(screen.getByRole("heading", { name: "iPhone ve uzaktan erişim" })).toBeInTheDocument();
    expect(
      await screen.findByText(
        "ayse@studio.test ile giriş yapıldı. iPhone'da aynı hesapla giriş yapınca bu bilgisayar kendiliğinden bulunur.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Google ile giriş yap/ })).toBeNull();
    // Being signed in is not a paired phone: the step can still be passed, not "done".
    expect(await screen.findByRole("button", { name: "Şimdilik geç" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Devam" })).toBeNull();
  });
});

describe("OnboardingSheet: an owner who set up before the output folder existed", () => {
  it("gets the folder step alone; it cannot be closed until a folder is chosen", async () => {
    const { group, choose } = folderBridge({ picked: "/Volumes/Arşiv/Studio" });
    state.settings = {
      ...state.settings,
      onboarding: progress({ completed: true, step: "done" }),
    };
    wrap(<OnboardingSheet />);
    const dialog = screen.getByRole("dialog", { name: "Çıktı klasörü" });
    expect(screen.queryByRole("navigation", { name: "Kurulum adımları" })).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "Geri" })).toBeNull();
    expect(screen.getByText(/Studio artık onayladığın içerikleri/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Devam" })).toBeDisabled();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByRole("alert")).toHaveTextContent(CLOSE_BLOCKED);

    await userEvent.click(screen.getByRole("button", { name: "Klasör seç…" }));
    expect(choose).toHaveBeenCalled();
    expect(group.select).toHaveBeenCalledWith("/Volumes/Arşiv/Studio");
    expect(await screen.findByText("/Volumes/Arşiv/Studio")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Devam" }));
    expect(useOnboardingSheet.getState().open).toBe(false);
    // The earlier guide stays finished; the folder is marked done.
    expect(lastOnboarding()).toMatchObject({ completed: true, doneSteps: ["folder"] });
  });

  it("the earlier guide's “skipped” flag does not skip the folder", () => {
    folderBridge();
    state.settings = {
      ...state.settings,
      onboarding: progress({ skipped: true, step: "brand" }),
    };
    wrap(<OnboardingSheet />);
    expect(screen.getByRole("dialog", { name: "Çıktı klasörü" })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(useOnboardingSheet.getState().open).toBe(true);
    // The menu's "Kurulumu yeniden göster" and the tour wait for the folder too.
    act(() => startTour());
    expect(isTourActive()).toBe(false);
  });
});

describe("OnboardingSheet: where there is no output folder step", () => {
  it("never opens by itself in the browser preview", () => {
    wrap(<OnboardingSheet />);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("the browser preview: seven steps, no folder", () => {
    openOnboarding();
    wrap(<OnboardingSheet />);
    expect(screen.getByText("Adım 1 / 7")).toBeInTheDocument();
    const steps = within(screen.getByRole("navigation", { name: "Kurulum adımları" }));
    expect(steps.queryByRole("button", { name: /^Çıktı klasörü/ })).toBeNull();
  });

  it("cloud mode: no folder and no phone pairing", () => {
    folderBridge();
    state.host = {
      ...state.localHost,
      apiPort: null,
      instance: null,
      cloud: {
        url: "https://studio.example.com",
        state: "connected",
        email: "sahip@example.com",
        detail: null,
      },
    };
    openOnboarding();
    wrap(<OnboardingSheet />);
    expect(screen.getByText("Adım 1 / 6")).toBeInTheDocument();
    const steps = within(screen.getByRole("navigation", { name: "Kurulum adımları" }));
    expect(steps.queryByRole("button", { name: /^Çıktı klasörü/ })).toBeNull();
    expect(steps.queryByRole("button", { name: /^iPhone/ })).toBeNull();
    expect(screen.getByText(/Verilerin Studio bulutunda/)).toBeInTheDocument();
  });
});

describe("Kurulumu tamamla", () => {
  const presence = {
    online: true,
    claude: { status: "signed_out" },
    gemini: { status: "not_configured" },
    providers: [],
    tools: [],
  } as unknown as WorkerPresence;

  it("lists the skipped steps still missing; a button finishes one, ✕ hides the list", async () => {
    state.presence = presence;
    state.settings = {
      ...state.settings,
      onboarding: progress({
        completed: true,
        step: "done",
        skippedSteps: ["ai", "brand", "social"],
      }),
    };
    wrap(<SetupReminder />);
    const card = within(screen.getByRole("region", { name: "Kurulumu tamamla" }));
    expect(
      card.getByText("Yapay zekâ bağlanmadı: bağlamadan üretim yapılamaz."),
    ).toBeInTheDocument();
    expect(card.getByText(/Henüz marka yok/)).toBeInTheDocument();
    // No brand: the account reminder waits for one.
    expect(card.queryByText(/Sosyal hesap/)).toBeNull();
    await userEvent.click(card.getByRole("button", { name: "Bağla" }));
    expect(useOnboardingSheet.getState()).toMatchObject({ open: true, requested: "ai" });
    await userEvent.click(card.getByRole("button", { name: "Hatırlatmayı kapat" }));
    expect(lastOnboarding()).toMatchObject({ reminderDismissed: true, completed: true });
    expect(screen.queryByRole("region", { name: "Kurulumu tamamla" })).toBeNull();
  });

  it("nothing for an owner whose earlier guide kept no list, or before anything is known", () => {
    state.settings = { ...state.settings, onboarding: progress({ completed: true }) };
    wrap(<SetupReminder />);
    expect(screen.queryByRole("region", { name: "Kurulumu tamamla" })).toBeNull();
    state.settings = {
      ...state.settings,
      onboarding: progress({ completed: true, skippedSteps: ["ai"] }),
    };
    wrap(<SetupReminder />);
    // The worker's presence not in yet: the AI's state is unknown, so no claim.
    expect(screen.queryByRole("region", { name: "Kurulumu tamamla" })).toBeNull();
  });
});

// --- the tour --------------------------------------------------------------------------------

describe("app tour: placing the card", () => {
  const viewport = { width: 1200, height: 800 };
  const card = { width: 320, height: 180 };

  it("sits on the step's side when it fits, else the other side, always inside the window", () => {
    const sidebarRow = { top: 100, left: 10, width: 240, height: 32 };
    expect(placeCard(sidebarRow, card, viewport, "right")).toMatchObject({
      side: "right",
      left: 264,
    });
    const panel = { top: 0, left: 1150, width: 50, height: 800 };
    expect(placeCard(panel, card, viewport, "right").side).toBe("left");
    const composer = { top: 700, left: 300, width: 600, height: 90 };
    const above = placeCard(composer, card, viewport, "top");
    expect(above.side).toBe("top");
    expect(above.top).toBe(700 - 14 - 180);
    // A part as big as the window: the card is clamped inside it.
    const whole = placeCard({ top: 0, left: 0, width: 1200, height: 800 }, card, viewport, "top");
    expect(whole.top).toBeGreaterThanOrEqual(12);
    expect(whole.left + card.width).toBeLessThanOrEqual(1200 - 12);
  });

  it("the lit hole has air around the part and stays inside the window", () => {
    expect(spotlightBox({ top: 100, left: 100, width: 50, height: 20 }, viewport)).toEqual({
      top: 94,
      left: 94,
      width: 62,
      height: 32,
    });
    expect(spotlightBox({ top: 0, left: 0, width: 1200, height: 800 }, viewport)).toEqual({
      top: 4,
      left: 4,
      width: 1192,
      height: 792,
    });
  });

  it("points at the sidebar, the composer, the panel and Ayarlar, in Turkish", () => {
    expect(TOUR_STEPS.map((s) => s.target)).toEqual([
      "composer",
      "model",
      "brands",
      "chats",
      "posts",
      "calendar",
      "media",
      "panel",
      "mac-switches",
      "settings",
    ]);
  });
});

describe("app tour: on screen", () => {
  let rect: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    tourTiming.waitMs = 0;
    rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      const on = this.hasAttribute("data-tour");
      return {
        top: 100,
        left: 20,
        width: on ? 200 : 0,
        height: on ? 30 : 0,
        right: 220,
        bottom: 130,
        x: 20,
        y: 100,
        toJSON: () => ({}),
      } as DOMRect;
    });
  });

  afterEach(() => {
    rect.mockRestore();
    tourTiming.waitMs = 500;
  });

  /** A screen with only some of the tour's parts (the others are skipped). */
  function Screen() {
    return (
      <div>
        <div data-tour="composer">Sohbet</div>
        <div data-tour="brands">Markalar</div>
        <button type="button" data-tour="settings">
          Ayarlar
        </button>
        <TourLayer />
      </div>
    );
  }

  it("skips missing parts, goes back and forth, ends on the last one and puts the panel back", async () => {
    wrap(<Screen />);
    act(() => startTour());
    expect(isTourActive()).toBe(true);
    expect(await screen.findByRole("heading", { name: "Sohbet kutusu" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Geri" })).toBeNull();
    // "Model seçimi" has no part here: straight to Markalar.
    await userEvent.click(screen.getByRole("button", { name: "İleri" }));
    expect(await screen.findByRole("heading", { name: "Markalar" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Geri" }));
    expect(await screen.findByRole("heading", { name: "Sohbet kutusu" })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(await screen.findByRole("heading", { name: "Markalar" })).toBeInTheDocument();
    // The panel steps open the right panel; there is no panel here, so they are skipped too.
    await userEvent.click(screen.getByRole("button", { name: "İleri" }));
    expect(await screen.findByRole("heading", { name: "Ayarlar" })).toBeInTheDocument();
    expect(useAppStore.getState().panelPresented).toBe(true);
    await userEvent.click(screen.getByRole("button", { name: "Bitir" }));
    expect(isTourActive()).toBe(false);
    expect(screen.queryByRole("dialog")).toBeNull();
    // The panel the tour opened is closed again.
    expect(useAppStore.getState().panelPresented).toBe(false);
  });

  it("Esc and “Turu bitir” end it; Ayarlar opening ends it", async () => {
    wrap(<Screen />);
    act(() => startTour());
    expect(await screen.findByRole("heading", { name: "Sohbet kutusu" })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(isTourActive()).toBe(false);
    act(() => startTour());
    expect(await screen.findByRole("heading", { name: "Sohbet kutusu" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Turu bitir" }));
    expect(isTourActive()).toBe(false);
    act(() => startTour());
    expect(await screen.findByRole("heading", { name: "Sohbet kutusu" })).toBeInTheDocument();
    act(() => useAppStore.getState().setSettingsOpen(true));
    expect(isTourActive()).toBe(false);
  });

  it("ends by itself when nothing of it is on screen", async () => {
    wrap(<TourLayer />);
    act(() => startTour());
    await vi.waitFor(() => expect(isTourActive()).toBe(false));
  });
});
