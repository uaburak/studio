// The desktop app's sign-in screen in local mode (features/directory/sign-in-screen.tsx, the gate
// in components/shell/app-root.tsx): no Google account on this computer → the screen, full
// window, nothing of the app; signed in → the app, and the setup guide when there is something to
// set up (Giriş → Kurulum → Tur); a saved account opens the app even offline; "Çıkış yap" goes
// back to the screen. Cloud mode, the web app and the browser stand-in have no such screen.
// The owner's name follows "Adın" → the Google account (never the Claude account's in local mode).
//
// The shell is a stand-in here (the real one needs the whole live app): it renders the real setup
// guide, as app-shell.tsx does, so the order sign-in → guide is the app's own.
import type { ApiClient, Brand, WorkerPresence } from "@studio/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudBridge } from "../../src/shared/cloud-ipc.ts";
import type {
  DirectoryBridge,
  DirectoryResult,
  DirectoryView,
} from "../../src/shared/directory-ipc.ts";
import type { DesktopSettings, HostSnapshot, SettingsPatch } from "../../src/shared/ipc.ts";
import type { OutputFolderBridge } from "../../src/shared/output-folder.ts";

const T = "2026-12-07T10:00:00.000Z";

const state = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const s = {
    settings: null as unknown as DesktopSettings,
    brands: [] as Brand[],
    presence: null as WorkerPresence | null,
    host: null as HostSnapshot | null,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setSettings(next: DesktopSettings) {
      s.settings = next;
      for (const l of listeners) l();
    },
    update: null as unknown as (patch: SettingsPatch) => void,
  };
  return s;
});

vi.mock("../../src/renderer/state/studio.tsx", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/renderer/state/studio.tsx")>();
  const { useSyncExternalStore } = await import("react");
  return {
    ...actual,
    isHostUp: () => true,
    useHost: () => state.host,
    useSettings: () => ({
      settings: useSyncExternalStore(state.subscribe, () => state.settings),
      update: state.update,
    }),
    useJobs: () => ({ jobs: [], presence: state.presence, status: "open" }),
    useJobsSnapshot: () => ({ jobs: [], presence: state.presence, status: "open", logs: {} }),
    useBrands: () => ({ data: state.brands, isSuccess: true, isLoading: false }),
    useAccounts: () => ({ data: [], isSuccess: true, isError: false }),
  };
});

// The app behind the gate: a marker and the real setup guide (app-shell.tsx mounts it so).
vi.mock("../../src/renderer/components/shell/app-shell.tsx", async () => {
  const { OnboardingSheet } = await import(
    "../../src/renderer/features/onboarding/onboarding-sheet.tsx"
  );
  return {
    AppShell: () => (
      <>
        <div data-testid="app-shell">Uygulama</div>
        <OnboardingSheet />
      </>
    ),
  };
});

import { AppRoot } from "../../src/renderer/components/shell/app-root.tsx";
import { useCloudPrompts } from "../../src/renderer/features/cloud/store.ts";
import { signedInNote } from "../../src/renderer/features/directory/google-account.tsx";
import {
  SIGN_IN_CANCELLED,
  SIGN_IN_OFFLINE,
  SIGN_IN_PRIVACY_NOTE,
  SIGN_IN_WAITING,
} from "../../src/renderer/features/directory/sign-in-screen.tsx";
import {
  type DirectorySnapshot,
  hasGoogleAccountMode,
  resetDirectoryStore,
  signInBlocksApp,
  signInGate,
} from "../../src/renderer/features/directory/store.ts";
import { welcomeTitle } from "../../src/renderer/features/onboarding/onboarding-sheet.tsx";
import { useOnboardingSheet } from "../../src/renderer/features/onboarding/store.ts";
import { ApiContext } from "../../src/renderer/lib/api.ts";
import {
  createFallbackBridge,
  fallbackSettings,
  setBridge,
} from "../../src/renderer/lib/bridge.ts";
import { useAppStore } from "../../src/renderer/state/app-store.ts";
import { ownerName, useOwnerIdentity } from "../../src/renderer/state/owner-name.ts";

// --- the computer's Google sign-in, as the main process answers it ---------------------------------

const SIGNED_OUT: DirectoryView = {
  available: true,
  state: "signed_out",
  account: null,
  computerName: null,
  managedTunnel: null,
  detail: null,
};

const ACCOUNT = { email: "ayse@studio.test", name: "Ayşe Yılmaz", picture: null };

const SIGNED_IN: DirectoryView = {
  ...SIGNED_OUT,
  state: "signed_in",
  account: ACCOUNT,
  computerName: "Ayşe'nin bilgisayarı",
};

const UNAVAILABLE: DirectoryView = { ...SIGNED_OUT, available: false };

/** The directory bridge of the main process: `signIn` waits until the test finishes it. */
function fakeDirectory(
  initial: DirectoryView,
  options: { view?: () => Promise<DirectoryView> } = {},
) {
  let current = initial;
  const listeners = new Set<(view: DirectoryView) => void>();
  let pending: ((result: DirectoryResult) => void) | null = null;
  const emit = (view: DirectoryView) => {
    current = view;
    for (const listener of listeners) listener(view);
  };
  const finish = (result: DirectoryResult, view: DirectoryView) => {
    emit(view);
    pending?.(result);
    pending = null;
  };
  const directory: DirectoryBridge = {
    view: vi.fn(options.view ?? (async () => current)),
    signIn: vi.fn(() => {
      emit({ ...current, state: "signing_in", detail: null });
      return new Promise<DirectoryResult>((resolve) => {
        pending = resolve;
      });
    }),
    cancel: vi.fn(async () => {
      finish({ ok: false, message: "Giriş iptal edildi." }, { ...current, state: "signed_out" });
    }),
    signOut: vi.fn(async () => {
      emit(SIGNED_OUT);
      return { ok: true as const, view: SIGNED_OUT };
    }),
    onChange: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return {
    directory,
    emit,
    succeed: () => finish({ ok: true, view: SIGNED_IN }, SIGNED_IN),
    fail: (message: string) => finish({ ok: false, message }, { ...SIGNED_OUT, detail: message }),
  };
}

const cloudStub = {
  view: vi.fn(),
  login: vi.fn(),
  logout: vi.fn(),
  relaunch: vi.fn(),
  check: vi.fn(),
  sessionLost: vi.fn(),
  onReauthRequest: () => () => undefined,
  reauthDone: vi.fn(),
} as unknown as CloudBridge;

const folderGroup: OutputFolderBridge = {
  suggested: async () => "/Users/ayse/Documents/Studio",
  createSuggested: async () => ({ ok: true as const, path: "/Users/ayse/Documents/Studio" }),
  select: async (path: string) => ({ ok: true as const, path }),
  reveal: async () => ({ ok: true as const, path: "" }),
};

function useBridge(directory: DirectoryBridge | undefined) {
  setBridge({
    ...createFallbackBridge(),
    ...(directory ? { directory } : {}),
    cloud: cloudStub,
    outputFolder: folderGroup,
  });
}

// --- the app around the gate ---------------------------------------------------------------------

const LOCAL_HOST: HostSnapshot = {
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

const api = {
  workers: {
    claude: async () => ({ account: null, online: true, sent: 0 }),
    gemini: async () => ({ account: null, online: true, sent: 0 }),
    providers: async () => ({ providers: [], online: true, sent: 0 }),
  },
  ai: { keys: async () => ({ items: [], vaultReady: true }) },
  tools: { list: async () => ({ tools: [], online: false }) },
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

const brand = (patch: Partial<Brand> = {}): Brand =>
  ({
    id: "b1",
    name: "MTM Agro",
    slug: "mtm-agro",
    defaultLanguage: "tr",
    status: "active",
    createdAt: T,
    updatedAt: T,
    ...patch,
  }) as Brand;

/** An owner who finished the guide before: a folder, a brand, the guide done. */
function finishedOwner() {
  state.settings = {
    ...fallbackSettings(),
    outputFolder: "/Users/ayse/Documents/Studio",
    onboarding: { ...fallbackSettings().onboarding, completed: true, step: "done" },
  };
  state.brands = [brand()];
}

const shell = () => screen.queryByTestId("app-shell");
const signInButton = () => screen.queryByRole("button", { name: /Google ile giriş yap/ });

beforeEach(() => {
  resetDirectoryStore();
  state.host = LOCAL_HOST;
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
  useOnboardingSheet.setState({
    open: false,
    mode: "full",
    requested: null,
    resumeAfterSettings: null,
    folderGate: null,
  });
  useCloudPrompts.setState({ loginOpen: false });
  useAppStore.setState({ settingsOpen: false, searchOpen: false });
});

afterEach(() => {
  vi.restoreAllMocks();
  setBridge(undefined);
  resetDirectoryStore();
});

// --- the rules -----------------------------------------------------------------------------------

const snap = (patch: Partial<DirectorySnapshot>): DirectorySnapshot => ({
  present: true,
  status: "ready",
  view: SIGNED_OUT,
  ...patch,
});
const LOCAL = { web: false, cloud: false };

describe("sign-in gate: when the screen comes", () => {
  it("only in local mode of the desktop app, with no account on this computer", () => {
    expect(signInGate(snap({}), LOCAL)).toBe("required");
    expect(signInGate(snap({ view: { ...SIGNED_OUT, state: "signing_in" } }), LOCAL)).toBe(
      "required",
    );
    // Not known yet: neither the screen nor the app.
    expect(signInGate(snap({ status: "loading", view: null }), LOCAL)).toBe("loading");
    // Cloud mode, the web app, the stand-in, a main process without the directory: no gate.
    expect(signInGate(snap({}), { web: false, cloud: true })).toBe("none");
    expect(signInGate(snap({}), { web: true, cloud: false })).toBe("none");
    expect(signInGate(snap({ present: false, view: null }), LOCAL)).toBe("none");
    expect(signInGate(snap({ view: UNAVAILABLE }), LOCAL)).toBe("none");
  });

  it("never locks out a computer that was signed in: offline, expired or no answer", () => {
    expect(signInGate(snap({ view: SIGNED_IN }), LOCAL)).toBe("open");
    // The session could not be refreshed (offline: the state stays signed in, with a note).
    expect(
      signInGate(snap({ view: { ...SIGNED_IN, detail: "Studio sunucusuna ulaşılamadı." } }), LOCAL),
    ).toBe("open");
    expect(signInGate(snap({ view: { ...SIGNED_IN, state: "expired" } }), LOCAL)).toBe("open");
    // A sign-in started again from Ayarlar keeps the account.
    expect(signInGate(snap({ view: { ...SIGNED_IN, state: "signing_in" } }), LOCAL)).toBe("open");
    // The main process never answered: the data is this computer's, the app opens.
    expect(signInGate(snap({ status: "failed", view: null }), LOCAL)).toBe("none");
  });

  it("the app's commands wait while the screen is up or not known yet", () => {
    expect(signInBlocksApp("required")).toBe(true);
    expect(signInBlocksApp("loading")).toBe(true);
    expect(signInBlocksApp("open")).toBe(false);
    expect(signInBlocksApp("none")).toBe(false);
  });
});

describe("owner name: Adın → Google account (A10)", () => {
  it("in local mode: Ayarlar, then the Google account; nothing else stands in", () => {
    const google = { googleMode: true, claude: "Claude Adı", mac: "Mac Adı" };
    expect(ownerName({ setting: " Ayşe ", google: "Ayşe Yılmaz", ...google })).toBe("Ayşe");
    expect(ownerName({ setting: "", google: "Ayşe Yılmaz", ...google })).toBe("Ayşe Yılmaz");
    // Not signed in: no name at all (never the Claude account's or the Mac user's).
    expect(ownerName({ setting: "", google: null, ...google })).toBe("");
    // Where there is no Google account: the earlier stand-ins.
    expect(ownerName({ setting: "", google: null, claude: "Claude Adı", mac: "Mac Adı" })).toBe(
      "Claude Adı",
    );
    expect(ownerName({ setting: "", claude: null, mac: "Mac Adı" })).toBe("Mac Adı");
  });

  it("knows which modes have a Google account", () => {
    expect(hasGoogleAccountMode(snap({}), LOCAL)).toBe(true);
    // Before the answer: no other name either (nothing flashes up).
    expect(hasGoogleAccountMode(snap({ status: "loading", view: null }), LOCAL)).toBe(true);
    expect(hasGoogleAccountMode(snap({ view: UNAVAILABLE }), LOCAL)).toBe(false);
    expect(hasGoogleAccountMode(snap({ present: false, view: null }), LOCAL)).toBe(false);
    expect(hasGoogleAccountMode(snap({}), { web: false, cloud: true })).toBe(false);
    expect(hasGoogleAccountMode(snap({}), { web: true, cloud: false })).toBe(false);
    // Local mode whose main process did not answer: still no Claude / Mac name.
    expect(hasGoogleAccountMode(snap({ status: "failed", view: null }), LOCAL)).toBe(true);
  });

  it("the sidebar and the greeting get the Google account's name and picture", async () => {
    state.presence = {
      online: true,
      claude: { status: "signed_in", displayName: "Claude Adı" },
    } as unknown as WorkerPresence;
    const picture = "data:image/png;base64,AAAA";
    const { directory, emit } = fakeDirectory({ ...SIGNED_IN, account: { ...ACCOUNT, picture } });
    useBridge(directory);
    function Probe() {
      const owner = useOwnerIdentity();
      return <output>{`${owner.name}|${owner.picture ?? "-"}|${owner.fallback}`}</output>;
    }
    wrap(<Probe />);
    expect(await screen.findByText(`Ayşe Yılmaz|${picture}|Ayşe Yılmaz`)).toBeInTheDocument();
    // "Adın" wins; the picture stays the account's.
    act(() => state.setSettings({ ...state.settings, ownerName: "Ayşe" }));
    expect(screen.getByText(`Ayşe|${picture}|Ayşe Yılmaz`)).toBeInTheDocument();
    // Signed out: no name at all, never the Claude account's.
    act(() => state.setSettings({ ...state.settings, ownerName: "" }));
    act(() => emit(SIGNED_OUT));
    expect(screen.getByText("|-|")).toBeInTheDocument();
  });

  it("cloud mode keeps the Claude account's name", async () => {
    state.host = {
      ...LOCAL_HOST,
      cloud: { state: "connected", url: "https://studio.test", email: "a@b.c", role: "owner" },
    } as HostSnapshot;
    state.presence = {
      online: true,
      claude: { status: "signed_in", displayName: "Claude Adı" },
    } as unknown as WorkerPresence;
    const { directory } = fakeDirectory(UNAVAILABLE);
    useBridge(directory);
    function Probe() {
      return <output>{useOwnerIdentity().name}</output>;
    }
    wrap(<Probe />);
    expect(await screen.findByText("Claude Adı")).toBeInTheDocument();
  });

  it("the guide greets by name; its phone step says which account the iPhone uses", () => {
    expect(welcomeTitle("Ayşe Yılmaz")).toBe("Studio'ya hoş geldin, Ayşe Yılmaz");
    expect(welcomeTitle(" ")).toBe("Studio'ya hoş geldin");
    expect(signedInNote("ayse@studio.test")).toBe(
      "ayse@studio.test ile giriş yapıldı. iPhone'da aynı hesapla giriş yapınca bu bilgisayar kendiliğinden bulunur.",
    );
  });
});

// --- on screen -----------------------------------------------------------------------------------

describe("sign-in screen: no account on this computer", () => {
  it("covers the whole window instead of the app; the focus starts on the button", async () => {
    const { directory } = fakeDirectory(SIGNED_OUT);
    useBridge(directory);
    wrap(<AppRoot />);
    const button = await screen.findByRole("button", { name: /Google ile giriş yap/ });
    expect(screen.getByRole("main", { name: "Studio" })).toBeInTheDocument();
    expect(screen.getByText(SIGN_IN_PRIVACY_NOTE)).toBeInTheDocument();
    await waitFor(() => expect(button).toHaveFocus());
    // Nothing of the app: no shell, no guide, no way past (no skip).
    expect(shell()).toBeNull();
    expect(screen.queryByRole("dialog", { name: "Kurulum" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Atla|Geç|Sonra/ })).toBeNull();
    // The only other way: a Studio server (cloud mode's own sign-in screen over this one).
    await userEvent.click(screen.getByRole("button", { name: "Bir Studio sunucusuna bağlan" }));
    expect(useCloudPrompts.getState().loginOpen).toBe(true);
    expect(await screen.findByText("Hesabına giriş yap")).toBeInTheDocument();
  });

  it("shows neither the screen nor the app until the main process answered", async () => {
    let answer: (view: DirectoryView) => void = () => undefined;
    const { directory } = fakeDirectory(SIGNED_OUT, {
      view: () =>
        new Promise<DirectoryView>((resolve) => {
          answer = resolve;
        }),
    });
    useBridge(directory);
    wrap(<AppRoot />);
    await waitFor(() => expect(directory.view).toHaveBeenCalled());
    expect(signInButton()).toBeNull();
    expect(shell()).toBeNull();
    expect(screen.getByText("Yükleniyor…")).toBeInTheDocument();
    act(() => answer(SIGNED_OUT));
    expect(await screen.findByRole("button", { name: /Google ile giriş yap/ })).toBeInTheDocument();
  });

  it("signs in through the browser, then the app opens with the setup guide (Giriş → Kurulum)", async () => {
    const fake = fakeDirectory(SIGNED_OUT);
    useBridge(fake.directory);
    wrap(<AppRoot />);
    await userEvent.click(await screen.findByRole("button", { name: /Google ile giriş yap/ }));
    expect(fake.directory.signIn).toHaveBeenCalledTimes(1);
    // The browser is open: said (and read out), "Vazgeç" has the focus.
    expect(await screen.findByRole("status")).toHaveTextContent(SIGN_IN_WAITING);
    await waitFor(() => expect(screen.getByRole("button", { name: "Vazgeç" })).toHaveFocus());
    expect(shell()).toBeNull();

    act(() => fake.succeed());
    expect(await screen.findByTestId("app-shell")).toBeInTheDocument();
    expect(screen.queryByRole("main", { name: "Studio" })).toBeNull();
    // A new owner (no output folder yet): the guide is up at once, greeting by name.
    expect(await screen.findByRole("dialog", { name: "Kurulum" })).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "Studio'ya hoş geldin, Ayşe Yılmaz" }),
    ).toBeInTheDocument();
  });

  it("an owner who finished the setup before goes straight into the app", async () => {
    finishedOwner();
    const fake = fakeDirectory(SIGNED_OUT);
    useBridge(fake.directory);
    wrap(<AppRoot />);
    await userEvent.click(await screen.findByRole("button", { name: /Google ile giriş yap/ }));
    act(() => fake.succeed());
    expect(await screen.findByTestId("app-shell")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(useOnboardingSheet.getState().open).toBe(false);
  });

  it("a problem says so in Turkish; “Yeniden dene” starts again", async () => {
    const fake = fakeDirectory(SIGNED_OUT);
    useBridge(fake.directory);
    wrap(<AppRoot />);
    await userEvent.click(await screen.findByRole("button", { name: /Google ile giriş yap/ }));
    const message = "Studio sunucusuna ulaşılamadı. İnternet bağlantını kontrol edip yeniden dene.";
    act(() => fake.fail(message));
    expect(await screen.findByRole("alert")).toHaveTextContent(message);
    const retry = screen.getByRole("button", { name: "Yeniden dene" });
    await waitFor(() => expect(retry).toHaveFocus());
    expect(shell()).toBeNull();
    await userEvent.click(retry);
    expect(fake.directory.signIn).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("“Vazgeç” stops the browser sign-in; it is not an error", async () => {
    const fake = fakeDirectory(SIGNED_OUT);
    useBridge(fake.directory);
    wrap(<AppRoot />);
    await userEvent.click(await screen.findByRole("button", { name: /Google ile giriş yap/ }));
    await userEvent.click(await screen.findByRole("button", { name: "Vazgeç" }));
    expect(fake.directory.cancel).toHaveBeenCalledTimes(1);
    expect(await screen.findByRole("button", { name: "Yeniden dene" })).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(SIGN_IN_CANCELLED);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(shell()).toBeNull();
  });

  it("without a network it says so and does not open the browser", async () => {
    vi.spyOn(window.navigator, "onLine", "get").mockReturnValue(false);
    const fake = fakeDirectory(SIGNED_OUT);
    useBridge(fake.directory);
    wrap(<AppRoot />);
    await userEvent.click(await screen.findByRole("button", { name: /Google ile giriş yap/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent(SIGN_IN_OFFLINE);
    expect(fake.directory.signIn).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Yeniden dene" })).toBeInTheDocument();
  });
});

describe("sign-in screen: a computer that is signed in", () => {
  it("opens the app at once, also when the session could not be refreshed (offline)", async () => {
    finishedOwner();
    const { directory } = fakeDirectory({
      ...SIGNED_IN,
      detail: "Studio sunucusuna ulaşılamadı. İnternet bağlantını kontrol edip yeniden dene.",
    });
    useBridge(directory);
    wrap(<AppRoot />);
    expect(await screen.findByTestId("app-shell")).toBeInTheDocument();
    expect(signInButton()).toBeNull();
  });

  it("an ended session (expired) does not lock the owner out of this computer's data", async () => {
    finishedOwner();
    const { directory } = fakeDirectory({ ...SIGNED_IN, state: "expired" });
    useBridge(directory);
    wrap(<AppRoot />);
    expect(await screen.findByTestId("app-shell")).toBeInTheDocument();
  });

  it("a main process that cannot answer does not lock the owner out either", async () => {
    finishedOwner();
    const { directory } = fakeDirectory(SIGNED_OUT, {
      view: () => Promise.reject(new Error("No handler registered for 'directory:view'")),
    });
    useBridge(directory);
    wrap(<AppRoot />);
    expect(await screen.findByTestId("app-shell")).toBeInTheDocument();
  });

  it("“Çıkış yap” takes the window back to the sign-in screen and closes what was open", async () => {
    finishedOwner();
    const fake = fakeDirectory(SIGNED_IN);
    useBridge(fake.directory);
    wrap(<AppRoot />);
    expect(await screen.findByTestId("app-shell")).toBeInTheDocument();
    act(() => useAppStore.getState().setSettingsOpen(true));
    await act(async () => {
      await fake.directory.signOut();
    });
    expect(await screen.findByRole("button", { name: /Google ile giriş yap/ })).toBeInTheDocument();
    expect(shell()).toBeNull();
    expect(useAppStore.getState().settingsOpen).toBe(false);
  });
});

describe("sign-in screen: where it never comes", () => {
  it("cloud mode (its own sign-in screen) and the browser stand-in", async () => {
    finishedOwner();
    state.host = {
      ...LOCAL_HOST,
      cloud: { state: "connected", url: "https://studio.test", email: "a@b.c", role: "owner" },
    } as HostSnapshot;
    const cloud = fakeDirectory(UNAVAILABLE);
    useBridge(cloud.directory);
    const first = wrap(<AppRoot />);
    expect(await screen.findByTestId("app-shell")).toBeInTheDocument();
    expect(signInButton()).toBeNull();
    first.unmount();

    // The browser stand-in (and an older main process): no directory, the app as before.
    state.host = LOCAL_HOST;
    resetDirectoryStore();
    useBridge(undefined);
    wrap(<AppRoot />);
    expect(screen.getByTestId("app-shell")).toBeInTheDocument();
    expect(signInButton()).toBeNull();
  });
});
