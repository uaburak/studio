// Cloud mode in the page (shared/cloud-ipc.ts): the one place `reauth_required` and 401 are
// handled, the cloud WebSockets, the password dialog, and the local-only parts that are hidden.
import type { ApiClient } from "@studio/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type CloudBridge,
  type CloudView,
  DEV_RELAUNCH_MESSAGE,
} from "../../src/shared/cloud-ipc.ts";
import type { DesktopSettings, HostSnapshot } from "../../src/shared/ipc.ts";

const state = vi.hoisted(() => ({
  settings: null as unknown as DesktopSettings,
  host: null as unknown as HostSnapshot,
}));

vi.mock("../../src/renderer/state/studio.tsx", () => ({
  queryKeys: { brands: ["brands"], conversations: ["conversations"], accounts: ["accounts"] },
  isHostUp: () => true,
  useHost: () => state.host,
  useSettings: () => ({ settings: state.settings, update: vi.fn() }),
  useJobs: () => ({ jobs: [], presence: null, status: "open" }),
  useBrands: () => ({ data: [], isSuccess: true, isLoading: false }),
  useAccounts: () => ({ data: [], isSuccess: true, isError: false }),
}));

import { CloudBanner } from "../../src/renderer/components/shell/overlays.tsx";
import { ReauthDialog } from "../../src/renderer/features/cloud/prompts.tsx";
import { requestReauth, useCloudPrompts } from "../../src/renderer/features/cloud/store.ts";
import { PhonePane } from "../../src/renderer/features/devices/phone-pane.tsx";
import {
  CLOUD_HIDDEN_SECTIONS,
  sectionGroups,
} from "../../src/renderer/features/settings/catalog.ts";
import { cloudDetail } from "../../src/renderer/features/settings/sections/cloud.tsx";
import { SettingsSheet } from "../../src/renderer/features/settings/settings-sheet.tsx";
import {
  ApiContext,
  cloudAwareFetch,
  rewriteCloudSocketUrl,
  socketClassFor,
} from "../../src/renderer/lib/api.ts";
import {
  createFallbackBridge,
  fallbackSettings,
  setBridge,
} from "../../src/renderer/lib/bridge.ts";
import { localWorkerAuth } from "../../src/renderer/lib/worker-auth.ts";
import { useAppStore } from "../../src/renderer/state/app-store.ts";

const CLOUD = "https://studio.example.com";

function cloudHost(state: NonNullable<HostSnapshot["cloud"]>["state"] = "connected"): HostSnapshot {
  return {
    status: { kind: "running" },
    apiPort: null,
    lanPort: null,
    instance: null,
    lanUrls: [],
    tunnelUrl: null,
    tunnelNote: null,
    services: { worker: { kind: "running", pid: 1 } },
    ownsChildren: true,
    cloud: { url: CLOUD, state, email: "sahip@example.com", detail: null },
  };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function fakeCloudBridge(view: Partial<CloudView> = {}): CloudBridge {
  return {
    view: vi.fn(async () => ({
      mode: "cloud" as const,
      url: CLOUD,
      email: "sahip@example.com",
      signedIn: true,
      state: "connected" as const,
      detail: null,
      ...view,
    })),
    login: vi.fn(async () => ({ ok: true as const, message: "Giriş yapıldı." })),
    logout: vi.fn(async () => ({ ok: true as const, message: "Çıkış yapıldı." })),
    relaunch: vi.fn(async () => ({ ok: true as const, message: "Yeniden başlatılıyor…" })),
    check: vi.fn(async () => undefined),
    sessionLost: vi.fn(),
    onReauthRequest: vi.fn(() => () => undefined),
    reauthDone: vi.fn(),
  };
}

beforeEach(() => {
  state.settings = { ...fallbackSettings(), settingsSection: "advanced" };
  state.host = cloudHost();
  useCloudPrompts.setState({ reauthOpen: false, loginOpen: false, waiting: [] });
  useAppStore.setState({ settingsOpen: false });
});

afterEach(() => {
  setBridge(undefined);
});

// --- the one place: reauth_required and 401 --------------------------------------------------------

describe("cloudAwareFetch", () => {
  function setup(responses: Response[], active = true, reauthOk = true) {
    const base = vi.fn(async () => responses.shift() ?? json(200, {}));
    const reauth = vi.fn(async () => reauthOk);
    const unauthorized = vi.fn();
    const f = cloudAwareFetch({ active: () => active, reauth, unauthorized }, base);
    return { f, base, reauth, unauthorized };
  }
  const stepUp = () => json(403, { error: { code: "reauth_required", message: "Parola." } });

  it("reauth_required → the password dialog → the same request once more", async () => {
    const { f, base, reauth } = setup([stepUp(), json(200, { ok: true })]);
    const init = { method: "POST", body: JSON.stringify({ a: 1 }) };
    const res = await f("/api/social-accounts/meta/exchange", init);
    expect(res.status).toBe(200);
    expect(reauth).toHaveBeenCalledTimes(1);
    expect(base).toHaveBeenCalledTimes(2);
    expect(base.mock.calls[1]).toEqual(["/api/social-accounts/meta/exchange", init]);
  });

  it("a cancelled dialog returns the 403 (no retry); a second 403 is not asked again", async () => {
    const cancelled = setup([stepUp()], true, false);
    expect((await cancelled.f("/api/workers/tokens", { method: "POST" })).status).toBe(403);
    expect(cancelled.base).toHaveBeenCalledTimes(1);
    const twice = setup([stepUp(), stepUp()]);
    expect((await twice.f("/api/workers/tokens", { method: "POST" })).status).toBe(403);
    expect(twice.reauth).toHaveBeenCalledTimes(1);
    expect(twice.base).toHaveBeenCalledTimes(2);
  });

  it("401 → the main process is told (sign-in); a wrong password on reauth is not", async () => {
    const lost = setup([json(401, { error: { code: "unauthorized", message: "x" } })]);
    await lost.f("/api/brands");
    expect(lost.unauthorized).toHaveBeenCalledTimes(1);
    const wrong = setup([
      json(401, { error: { code: "unauthorized", message: "Parola hatalı." } }),
    ]);
    await wrong.f("/api/auth/reauth", { method: "POST" });
    expect(wrong.unauthorized).not.toHaveBeenCalled();
  });

  it("local mode: responses pass through untouched", async () => {
    const local = setup([stepUp()], false);
    expect((await local.f("/api/workers/tokens")).status).toBe(403);
    expect(local.reauth).not.toHaveBeenCalled();
  });
});

describe("cloud WebSockets", () => {
  it("connect to the cloud's origin; local mode keeps 127.0.0.1", () => {
    expect(rewriteCloudSocketUrl("ws://x/api/jobs/stream?after=3", CLOUD)).toBe(
      "wss://studio.example.com/api/jobs/stream?after=3",
    );
    const opened: string[] = [];
    const original = globalThis.WebSocket;
    globalThis.WebSocket = class {
      constructor(url: string) {
        opened.push(url);
      }
    } as unknown as typeof WebSocket;
    try {
      const Cloud = socketClassFor(
        () => 8790,
        () => CLOUD,
      );
      new Cloud("/api/jobs/stream");
      const Local = socketClassFor(() => 8790);
      new Local("/api/jobs/stream");
    } finally {
      globalThis.WebSocket = original;
    }
    expect(opened).toEqual([
      "wss://studio.example.com/api/jobs/stream",
      "ws://127.0.0.1:8790/api/jobs/stream",
    ]);
  });
});

describe("the password dialog", () => {
  function wrap(ui: ReactNode, api: Partial<ApiClient>) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
      <ApiContext.Provider value={api as ApiClient}>
        <QueryClientProvider client={client}>{ui}</QueryClientProvider>
      </ApiContext.Provider>,
    );
  }

  it("asks, posts /api/auth/reauth and answers every waiting request", async () => {
    let tries = 0;
    const reauth = vi.fn(async () => {
      tries += 1;
      if (tries === 1) throw Object.assign(new Error("Parola hatalı."), { status: 401 });
      return { reauthenticatedAt: "x", validUntil: "y" };
    });
    wrap(<ReauthDialog />, { auth: { reauth } } as unknown as ApiClient);
    let first!: Promise<boolean>;
    let second!: Promise<boolean>;
    act(() => {
      first = requestReauth();
      second = requestReauth();
    });
    const dialog = await screen.findByRole("dialog", { name: "Parolanı tekrar gir" });
    await userEvent.type(within(dialog).getByLabelText("Parola"), "yanlış");
    await userEvent.click(within(dialog).getByRole("button", { name: "Onayla" }));
    expect(await within(dialog).findByText("Parola hatalı.")).toBeInTheDocument();
    await userEvent.type(within(dialog).getByLabelText("Parola"), "doğru-parola");
    await userEvent.click(within(dialog).getByRole("button", { name: "Onayla" }));
    expect(await first).toBe(true);
    expect(await second).toBe(true);
    expect(reauth).toHaveBeenLastCalledWith({ password: "yanlışdoğru-parola" });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Parolanı tekrar gir" })).toBeNull(),
    );
  });

  it("Vazgeç answers false", async () => {
    wrap(<ReauthDialog />, { auth: { reauth: vi.fn() } } as unknown as ApiClient);
    let pending!: Promise<boolean>;
    act(() => {
      pending = requestReauth();
    });
    await userEvent.click(await screen.findByRole("button", { name: "Vazgeç" }));
    expect(await pending).toBe(false);
  });
});

// --- the status band ----------------------------------------------------------------------------

describe("the cloud status band", () => {
  it("connected: nothing; unreachable: Yeniden dene; auth_required: Giriş yap", async () => {
    const cloud = fakeCloudBridge();
    setBridge({ ...createFallbackBridge(), cloud });
    const { rerender, container } = render(
      <CloudBanner cloud={{ url: CLOUD, state: "connected", email: "", detail: null }} />,
    );
    expect(container).toBeEmptyDOMElement();
    rerender(
      <CloudBanner cloud={{ url: CLOUD, state: "unreachable", email: "", detail: "HTTP 503" }} />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("Bulut sunucusuna ulaşılamıyor");
    await userEvent.click(screen.getByRole("button", { name: "Yeniden dene" }));
    expect(cloud.check).toHaveBeenCalled();
    rerender(
      <CloudBanner cloud={{ url: CLOUD, state: "auth_required", email: "", detail: null }} />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Giriş yap" }));
    expect(useCloudPrompts.getState().loginOpen).toBe(true);
  });
});

// --- hidden in cloud mode -----------------------------------------------------------------------

describe("local-only parts are hidden in cloud mode", () => {
  const api = {
    publishing: {
      status: async () => ({
        cloud: { configured: false, url: null, lastSyncAt: null, lastSyncOk: null },
        vaultReady: true,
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

  it("the sidebar has no Cihazlar section", () => {
    const titles = sectionGroups(CLOUD_HIDDEN_SECTIONS)
      .flat()
      .map((s) => s.id);
    expect(titles).not.toContain("devices");
    expect(
      sectionGroups()
        .flat()
        .map((s) => s.id),
    ).toContain("devices");
  });

  it("Gelişmiş: Bulut + sign-out; no LAN, tunnel, backup or server switch", async () => {
    setBridge({ ...createFallbackBridge(), cloud: fakeCloudBridge() });
    useAppStore.setState({ settingsOpen: true });
    wrap(<SettingsSheet />);
    const dialog = screen.getByRole("dialog", { name: "Ayarlar" });
    expect(within(dialog).queryByRole("button", { name: "Cihazlar" })).toBeNull();
    expect(await within(dialog).findByRole("button", { name: "Çıkış yap" })).toBeInTheDocument();
    expect(within(dialog).getByText(/Bulut kipi · Bağlı/)).toBeInTheDocument();
    for (const gone of ["Yerel ağdan erişim", "Uzaktan erişim", "Studio sunucusu"]) {
      expect(within(dialog).queryByText(gone)).toBeNull();
    }
    expect(within(dialog).queryByRole("button", { name: "Yedekle" })).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "Geri yükle" })).toBeNull();
    expect(
      within(dialog).getByText(/yedekleme ve geri yükleme bu Mac'ten yapılmaz/),
    ).toBeInTheDocument();
  });

  it("a remembered Cihazlar opens Gelişmiş instead", () => {
    state.settings = { ...state.settings, settingsSection: "devices" };
    setBridge({ ...createFallbackBridge(), cloud: fakeCloudBridge() });
    useAppStore.setState({ settingsOpen: true });
    wrap(<SettingsSheet />);
    expect(screen.getByRole("button", { name: "Gelişmiş" })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("Yayın: no cloud publisher setup in cloud mode", async () => {
    state.settings = { ...state.settings, settingsSection: "publishing" };
    setBridge({ ...createFallbackBridge(), cloud: fakeCloudBridge() });
    useAppStore.setState({ settingsOpen: true });
    wrap(<SettingsSheet />);
    expect(
      await screen.findByText(/bulut sunucusu tarafında ayrıca ele alınacak/),
    ).toBeInTheDocument();
    expect(screen.queryByLabelText("PUBLISHER_TOKEN")).toBeNull();
    expect(screen.queryByRole("button", { name: "Kaydet ve dene" })).toBeNull();
  });

  it("Yapay zekâ: without this Mac's worker channel, no CLI sign-in buttons (the note)", async () => {
    state.settings = { ...state.settings, settingsSection: "ai" };
    setBridge({ ...createFallbackBridge(), cloud: fakeCloudBridge() });
    const at = new Date().toISOString();
    const claudeLogin = vi.fn();
    const codexLogin = vi.fn();
    const workers = {
      claude: async () => ({
        online: true,
        sent: 0,
        account: {
          status: "signed_out",
          email: null,
          plan: null,
          cliVersion: null,
          loginUrl: null,
          detail: null,
          checkedAt: at,
        },
      }),
      providers: async () => ({
        online: true,
        sent: 0,
        providers: (["codex", "antigravity"] as const).map((provider) => ({
          provider,
          state: "signed_out",
          account: null,
          cliVersion: null,
          defaultModel: null,
          models: [],
          loginUrl: null,
          tools: false,
          detail: null,
          checkedAt: at,
        })),
      }),
      claudeLogin,
      codexLogin,
      antigravityLogin: codexLogin,
    };
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    useAppStore.setState({ settingsOpen: true });
    render(
      <ApiContext.Provider value={{ ...api, workers } as unknown as ApiClient}>
        <QueryClientProvider client={client}>
          <SettingsSheet />
        </QueryClientProvider>
      </ApiContext.Provider>,
    );
    expect(await screen.findByText(/`claude auth login` ile yapılır/)).toBeInTheDocument();
    expect(await screen.findByText(/`codex login` ile yapılır/)).toBeInTheDocument();
    expect(screen.getByText(/`agy acp --login` ile yapılır/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Giriş yap" })).toBeNull();
    expect(claudeLogin).not.toHaveBeenCalled();
    expect(codexLogin).not.toHaveBeenCalled();
  });

  describe("Yapay zekâ on the Mac: sign-in and sign-out through this Mac's worker", () => {
    const at = new Date().toISOString();
    const claudeAccount = (status: "signed_in" | "signed_out" | "signing_in") => ({
      status,
      email: status === "signed_in" ? "sahip@example.com" : null,
      plan: status === "signed_in" ? "Claude Max" : null,
      cliVersion: "2.1.292",
      loginUrl: null,
      detail: null,
      checkedAt: at,
    });
    const providerRow = (
      provider: "codex" | "antigravity",
      state: "ready" | "signed_out" | "signing_in",
    ) => ({
      provider,
      state,
      account: state === "ready" ? "ChatGPT hesabı" : null,
      cliVersion: null,
      defaultModel: null,
      models: [],
      loginUrl: null,
      tools: provider === "codex",
      detail: null,
      checkedAt: at,
    });
    function setup(role?: "owner" | "member") {
      state.settings = { ...state.settings, settingsSection: "ai" };
      const base = cloudHost();
      state.host = {
        ...base,
        cloud: { ...(base.cloud as NonNullable<HostSnapshot["cloud"]>), ...(role ? { role } : {}) },
      };
      const run = vi.fn(async (provider: string, action: string) => {
        if (provider === "claude") {
          return {
            ok: true,
            message: "ok",
            claude: claudeAccount(action === "login" ? "signing_in" : "signed_out"),
          };
        }
        return {
          ok: true,
          message: "ok",
          providers: [
            providerRow(
              "codex",
              provider === "codex" && action === "logout" ? "signed_out" : "ready",
            ),
            providerRow("antigravity", provider === "antigravity" ? "signing_in" : "signed_out"),
          ],
        };
      });
      setBridge({ ...createFallbackBridge(), cloud: fakeCloudBridge(), workerAuth: { run } });
      const apiLogin = vi.fn();
      const workers = {
        claude: async () => ({ online: true, sent: 0, account: claudeAccount("signed_in") }),
        providers: async () => ({
          online: true,
          sent: 0,
          providers: [providerRow("codex", "ready"), providerRow("antigravity", "signed_out")],
        }),
        claudeLogin: apiLogin,
        codexLogin: apiLogin,
        antigravityLogin: apiLogin,
      };
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      useAppStore.setState({ settingsOpen: true });
      const view = render(
        <ApiContext.Provider value={{ ...api, workers } as unknown as ApiClient}>
          <QueryClientProvider client={client}>
            <SettingsSheet />
          </QueryClientProvider>
        </ApiContext.Provider>,
      );
      const rowOf = (id: string) =>
        view.container.querySelector(`[data-settings-row="${id}"]`) as HTMLElement;
      return { run, apiLogin, rowOf };
    }

    it("Giriş yap / Hesabı değiştir / Çıkış yap ask the worker, never the cloud API", async () => {
      const { run, apiLogin, rowOf } = setup();
      // Claude: signed in → "Çıkış yap" (confirmed first) and "Hesabı değiştir".
      await screen.findByText(/Giriş yapıldı: sahip@example.com/);
      const claude = within(rowOf("ai.claude"));
      expect(screen.queryByText(/`claude auth login` ile yapılır/)).toBeNull();
      await userEvent.click(claude.getByRole("button", { name: "Çıkış yap" }));
      const confirm = await screen.findByRole("alertdialog");
      expect(confirm).toHaveTextContent("Claude Code'dan çıkılsın mı?");
      await userEvent.click(within(confirm).getByRole("button", { name: "Çıkış yap" }));
      expect(run).toHaveBeenLastCalledWith("claude", "logout");
      expect(await claude.findByText(/Giriş yapılmadı/)).toBeInTheDocument();
      await userEvent.click(claude.getByRole("button", { name: "Giriş yap" }));
      expect(run).toHaveBeenLastCalledWith("claude", "login");
      expect(await claude.findByText(/Tarayıcıda giriş bekleniyor…/)).toBeInTheDocument();

      // Codex: ready → "Çıkış yap" after the confirmation.
      const codex = within(rowOf("ai.codex"));
      await userEvent.click(await codex.findByRole("button", { name: "Çıkış yap" }));
      await userEvent.click(
        within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Çıkış yap" }),
      );
      expect(run).toHaveBeenLastCalledWith("codex", "logout");

      // Antigravity: signed out → "Giriş yap" opens its Terminal sign-in through the worker.
      const agy = within(rowOf("ai.antigravity"));
      expect(screen.queryByText(/`agy acp --login` ile yapılır/)).toBeNull();
      await userEvent.click(await agy.findByRole("button", { name: "Giriş yap" }));
      expect(run).toHaveBeenLastCalledWith("antigravity", "login");
      expect(await agy.findByText(/Tarayıcıda giriş bekleniyor…/)).toBeInTheDocument();
      expect(apiLogin).not.toHaveBeenCalled();
    });

    it("the worker's reason shows in the row; Vazgeç signs nothing out", async () => {
      const { run, rowOf } = setup();
      run.mockResolvedValueOnce({
        ok: false,
        message: "Bu Mac'in worker'ı çalışmıyor; Studio hazır olunca tekrar dene.",
      } as never);
      await screen.findByText(/Giriş yapıldı: sahip@example.com/);
      const claude = within(rowOf("ai.claude"));
      await userEvent.click(claude.getByRole("button", { name: "Çıkış yap" }));
      await userEvent.click(
        within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Vazgeç" }),
      );
      expect(run).not.toHaveBeenCalled();
      await userEvent.click(claude.getByRole("button", { name: "Hesabı değiştir" }));
      expect(await claude.findByText(/worker'ı çalışmıyor/)).toBeInTheDocument();
    });

    it("an Admin's or a customer's start (no worker on this Mac) gets none of it", async () => {
      const { run, rowOf } = setup("member");
      // Yapay zekâ is not among an Admin's sections at all (access.ts ADMIN_HIDDEN_SECTIONS)…
      await screen.findByRole("dialog", { name: "Ayarlar" });
      expect(rowOf("ai.claude")).toBeNull();
      expect(rowOf("ai.codex")).toBeNull();
      expect(run).not.toHaveBeenCalled();
      // …and the bridge is not offered to it anywhere else either.
      expect(localWorkerAuth(state.host)).toBeNull();
      const withRole = (role?: "owner" | "member" | "client"): HostSnapshot => {
        const base = cloudHost();
        const cloud = base.cloud as NonNullable<HostSnapshot["cloud"]>;
        return { ...base, cloud: role ? { ...cloud, role } : cloud };
      };
      expect(localWorkerAuth(withRole("client"))).toBeNull();
      expect(localWorkerAuth(withRole("member"))).toBeNull();
      expect(localWorkerAuth(withRole("owner"))).not.toBeNull();
      // Absent from an older main process: the owner.
      expect(localWorkerAuth(withRole())).not.toBeNull();
      // Local mode keeps its API path; the web app (no Mac under it) keeps the note.
      const { cloud: _cloud, ...local } = cloudHost();
      expect(localWorkerAuth(local)).toBeNull();
      setBridge({ ...createFallbackBridge(), platform: "web", workerAuth: { run } });
      expect(localWorkerAuth(withRole("owner"))).toBeNull();
    });
  });

  it("the iPhone pane explains instead of offering a pairing code", () => {
    wrap(<PhonePane />);
    expect(screen.getByText(/iPhone bu Mac'le eşleştirilmez/)).toBeInTheDocument();
  });

  it("local mode: the Bulut rows offer the sign-in (and say a restart follows)", async () => {
    state.host = { ...cloudHost(), cloud: undefined, apiPort: 8790 } as HostSnapshot;
    delete (state.host as { cloud?: unknown }).cloud;
    const cloud = fakeCloudBridge({
      mode: "local",
      signedIn: false,
      state: null,
      url: "",
      email: "",
    });
    setBridge({ ...createFallbackBridge(), cloud });
    useAppStore.setState({ settingsOpen: true });
    wrap(<SettingsSheet />);
    const dialog = screen.getByRole("dialog", { name: "Ayarlar" });
    // The sheet focuses its search field on the next frame: let that happen first.
    await act(() => new Promise((resolve) => requestAnimationFrame(() => resolve(undefined))));
    expect(within(dialog).getByText("Yerel ağdan erişim")).toBeInTheDocument();
    await userEvent.type(await within(dialog).findByLabelText("Bulut adresi"), CLOUD);
    await userEvent.type(within(dialog).getByLabelText("E-posta"), "sahip@example.com");
    await userEvent.type(within(dialog).getByLabelText("Parola"), "parola-uzun-1");
    await userEvent.click(within(dialog).getByRole("button", { name: "Giriş yap" }));
    expect(cloud.login).toHaveBeenCalledWith({
      url: CLOUD,
      email: "sahip@example.com",
      password: "parola-uzun-1",
    });
    expect(
      await screen.findByText("Studio bulut kipinde yeniden başlasın mı?"),
    ).toBeInTheDocument();
  });

  it("Yeniden başlat under pnpm dev: the app stays and says to rerun pnpm dev", async () => {
    state.host = { ...cloudHost(), apiPort: 8790 } as HostSnapshot;
    delete (state.host as { cloud?: unknown }).cloud;
    const cloud = fakeCloudBridge({ mode: "local", state: null });
    cloud.relaunch = vi.fn(async () => ({ ok: false as const, message: DEV_RELAUNCH_MESSAGE }));
    setBridge({ ...createFallbackBridge(), cloud });
    useAppStore.setState({ settingsOpen: true });
    wrap(<SettingsSheet />);
    const dialog = screen.getByRole("dialog", { name: "Ayarlar" });
    // The Bulut row's restart sits next to its "Çıkış yap" (the server row has its own).
    const signOut = await within(dialog).findByRole("button", { name: "Çıkış yap" });
    const footer = signOut.parentElement as HTMLElement;
    await userEvent.click(within(footer).getByRole("button", { name: "Yeniden başlat" }));
    expect(cloud.relaunch).toHaveBeenCalledTimes(1);
    expect(await within(dialog).findByText(DEV_RELAUNCH_MESSAGE)).toBeInTheDocument();
  });

  it("cloudDetail says where the link stands", () => {
    expect(
      cloudDetail({
        mode: "cloud",
        url: CLOUD,
        email: "a@b.co",
        signedIn: true,
        state: "unreachable",
        detail: "HTTP 503",
      }),
    ).toContain("Bulut sunucusuna ulaşılamıyor");
    expect(
      cloudDetail({
        mode: "local",
        url: CLOUD,
        email: "a@b.co",
        signedIn: true,
        state: null,
        detail: null,
      }),
    ).toContain("yeniden başlayınca bulut kipinde açılır");
  });
});
