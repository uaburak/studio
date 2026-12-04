// Ayarlar → Worker anahtarları: the owner only; the list (name, made, last used, connected,
// revoked); minting with the step-up (`403 reauth_required` → password dialog → the same request
// again); the `swt_…` value shown once, never cached or logged, gone after "Tamam" and on close;
// revoking after a question.
import type { WorkerToken } from "@studio/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
  useOptionalSettings: () => ({ settings: state.settings, update: vi.fn() }),
  useJobs: () => ({ jobs: [], presence: null, status: "open" }),
  useBrands: () => ({ data: [], isSuccess: true, isLoading: false, isPending: false }),
  useAccounts: () => ({ data: [], isSuccess: true, isError: false }),
}));

import type { ApiClient, AuthMe } from "@studio/contract";
import {
  type Access,
  accessOf,
  hiddenSections,
} from "../../src/renderer/features/access/access.ts";
import { AccessProvider } from "../../src/renderer/features/access/use-access.tsx";
import { ReauthDialog } from "../../src/renderer/features/cloud/prompts.tsx";
import { requestReauth, useCloudPrompts } from "../../src/renderer/features/cloud/store.ts";
import { sectionGroups } from "../../src/renderer/features/settings/catalog.ts";
import {
  WorkerTokensSection,
  workerTokenDetail,
} from "../../src/renderer/features/settings/sections/worker-tokens.tsx";
import { SettingsSheet } from "../../src/renderer/features/settings/settings-sheet.tsx";
import { ApiContext, createStudioClient } from "../../src/renderer/lib/api.ts";
import {
  createFallbackBridge,
  fallbackSettings,
  setBridge,
} from "../../src/renderer/lib/bridge.ts";
import { useAppStore } from "../../src/renderer/state/app-store.ts";

const CLOUD = "https://studio.example.com";
const T = "2026-12-04T10:00:00.000Z";
const SECRET = `swt_${"Q".repeat(43)}`;

function cloudHost(role: "owner" | "member"): HostSnapshot {
  return {
    status: { kind: "running" },
    apiPort: null,
    lanPort: null,
    instance: null,
    lanUrls: [],
    tunnelUrl: null,
    tunnelNote: null,
    services: {},
    ownsChildren: true,
    cloud: { url: CLOUD, state: "connected", email: "a@example.com", detail: null, role },
  };
}

function me(role: "owner" | "member"): AuthMe {
  return {
    user: {
      id: `u-${role}`,
      tenantId: "00000000-0000-7000-8000-000000000001",
      email: `${role}@example.com`,
      name: role === "owner" ? "Sahip" : "Ece Admin",
      role,
      status: "active",
      brandIds: role === "owner" ? [] : ["b1"],
      createdAt: T,
      updatedAt: T,
    },
    session: {
      id: "s1",
      deviceName: "Mac",
      platform: "macos",
      createdAt: T,
      lastSeenAt: T,
      expiresAt: T,
      current: true,
    },
    access: {
      role,
      roleLabel: role === "owner" ? "Süper admin" : "Admin",
      allBrands: role === "owner",
      brands: role === "owner" ? [] : [{ id: "b1", name: "MTM Agro" }],
      capabilities: (role === "owner"
        ? ["owner.settings", "studio", "users.manage"]
        : ["studio"]) as AuthMe["access"]["capabilities"],
    },
  };
}

const OWNER: Access = accessOf(me("owner"), "owner");
const ADMIN: Access = accessOf(me("member"), "member");

function token(over: Partial<WorkerToken> = {}): WorkerToken {
  return {
    id: "w1",
    name: "Mac: Burak",
    createdBy: null,
    createdAt: "2026-12-01T10:00:00.000Z",
    lastSeenAt: "2026-12-04T09:58:00.000Z",
    revokedAt: null,
    connected: true,
    ...over,
  };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A fake cloud API behind the app's real client (step-up included). */
function fakeCloud(options: { reauthFirst?: boolean } = {}) {
  const calls: string[] = [];
  let tokens: WorkerToken[] = [
    token(),
    token({
      id: "w0",
      name: "Eski worker",
      lastSeenAt: null,
      revokedAt: "2026-12-02T10:00:00.000Z",
      connected: false,
    }),
  ];
  let posts = 0;
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), "http://x").pathname;
    const method = init?.method ?? "GET";
    calls.push(`${method} ${path}`);
    if (path === "/api/workers/tokens" && method === "GET") return json(200, { items: tokens });
    if (path === "/api/workers/tokens" && method === "POST") {
      posts += 1;
      if (options.reauthFirst && posts === 1) {
        return json(403, { error: { code: "reauth_required", message: "Parolanı yeniden gir." } });
      }
      const name = (JSON.parse(String(init?.body)) as { name: string }).name;
      const minted = token({ id: "w2", name, lastSeenAt: null, connected: false, createdAt: T });
      tokens = [minted, ...tokens];
      return json(201, { worker: minted, token: SECRET });
    }
    if (path === "/api/workers/tokens/w1" && method === "DELETE") {
      tokens = tokens.map((t) => (t.id === "w1" ? { ...t, revokedAt: T, connected: false } : t));
      return new Response(null, { status: 204 });
    }
    if (path === "/api/auth/reauth") return json(200, { reauthenticatedAt: T, validUntil: T });
    return json(404, { error: { code: "not_found", message: "yok" } });
  });
  vi.stubGlobal("fetch", fetch);
  const api = createStudioClient(() => null, { cloudUrl: () => CLOUD, reauth: requestReauth });
  return { api, calls, fetch };
}

function wrap(ui: ReactNode, api: unknown, access: Access) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <ApiContext.Provider value={api as ApiClient}>
      <QueryClientProvider client={client}>
        <AccessProvider value={access}>
          {ui}
          <ReauthDialog />
        </AccessProvider>
      </QueryClientProvider>
    </ApiContext.Provider>,
  );
  return { ...view, client };
}

/** The list is in and the sheet's first focus (the search field, next frame) has happened. */
async function sheetReady() {
  await screen.findByText("Mac: Burak");
  await waitFor(() => expect(screen.getByRole("searchbox")).toHaveFocus());
}

function openSheetAt(role: "owner" | "member") {
  state.host = cloudHost(role);
  state.settings = { ...fallbackSettings(), settingsSection: "workerTokens" };
  useAppStore.setState({ settingsOpen: true });
}

beforeEach(() => {
  state.settings = { ...fallbackSettings(), settingsSection: "" };
  state.host = cloudHost("owner");
  setBridge({ ...createFallbackBridge() });
  useCloudPrompts.setState({ reauthOpen: false, loginOpen: false, waiting: [] });
  useAppStore.setState({ settingsOpen: false });
});

afterEach(() => {
  setBridge(undefined);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Worker anahtarları: who sees it", () => {
  it("sits in the owner's sidebar after Gelişmiş; an Admin's sidebar has no such section", () => {
    const titles = (access: Access) =>
      sectionGroups(hiddenSections(access)).flatMap((g) => g.map((s) => s.title));
    expect(titles(OWNER)).toEqual(
      expect.arrayContaining(["Gelişmiş", "Worker anahtarları", "Hakkında"]),
    );
    expect(titles(OWNER).indexOf("Worker anahtarları")).toBe(titles(OWNER).indexOf("Gelişmiş") + 1);
    expect(titles(ADMIN)).not.toContain("Worker anahtarları");
  });

  it("an Admin neither sees the section nor asks for the list", () => {
    const { api, calls } = fakeCloud();
    openSheetAt("member");
    wrap(<SettingsSheet />, api, ADMIN);
    const nav = screen.getByRole("navigation", { name: "Ayarlar bölümleri" });
    expect(within(nav).queryByRole("button", { name: "Worker anahtarları" })).toBeNull();
    // Even when mounted directly, the pane renders nothing for an Admin.
    wrap(<WorkerTokensSection />, api, ADMIN);
    expect(screen.queryByText("Anahtar üret")).toBeNull();
    expect(calls).not.toContain("GET /api/workers/tokens");
  });
});

describe("Worker anahtarları: the owner", () => {
  it("lists the tokens: name, made, last used, connected; revoked ones dimmed", async () => {
    const { api } = fakeCloud();
    openSheetAt("owner");
    wrap(<SettingsSheet />, api, OWNER);
    const nav = screen.getByRole("navigation", { name: "Ayarlar bölümleri" });
    expect(within(nav).getByRole("button", { name: "Worker anahtarları" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    const row = (await screen.findByText("Mac: Burak")).closest("[data-settings-row]");
    expect(row).toHaveTextContent("Bağlı");
    expect(row).toHaveTextContent(/Oluşturuldu .* · Son kullanım/);
    const old = screen.getByText("Eski worker").closest("[data-settings-row]");
    expect(old).toHaveTextContent("İptal edildi");
    expect(within(old as HTMLElement).queryByRole("button")).toBeNull();
  });

  it("the detail line", () => {
    const now = new Date(T);
    expect(workerTokenDetail(token(), now)).toBe("Oluşturuldu 1 Ara · Son kullanım 2dk önce");
    expect(workerTokenDetail(token({ lastSeenAt: null }), now)).toBe(
      "Oluşturuldu 1 Ara · Henüz kullanılmadı",
    );
  });

  it("reauth_required asks the password, mints again and shows the value once", async () => {
    const { api, calls } = fakeCloud({ reauthFirst: true });
    const log = vi.spyOn(console, "log");
    const info = vi.spyOn(console, "info");
    const warn = vi.spyOn(console, "warn");
    openSheetAt("owner");
    const { client } = wrap(<SettingsSheet />, api, OWNER);
    await sheetReady();
    await userEvent.type(screen.getByLabelText("Anahtarın adı"), "Bulut worker");
    await userEvent.click(screen.getByRole("button", { name: "Anahtar üret" }));

    const ask = await screen.findByRole("dialog", { name: "Parolanı tekrar gir" });
    await userEvent.type(within(ask).getByLabelText("Parola"), "parola-uzun-1");
    await userEvent.click(within(ask).getByRole("button", { name: "Onayla" }));

    const shown = await screen.findByRole("dialog", { name: "Yeni worker anahtarı" });
    expect(shown.querySelector("[data-worker-token]")?.textContent).toBe(SECRET);
    expect(shown).toHaveTextContent("bir daha gösterilmeyecek");
    expect(within(shown).getByRole("button", { name: "Kopyala" })).toBeInTheDocument();
    expect(calls).toEqual(
      expect.arrayContaining([
        "POST /api/workers/tokens",
        "POST /api/auth/reauth",
        "POST /api/workers/tokens",
      ]),
    );
    expect(calls.filter((c) => c === "POST /api/workers/tokens")).toHaveLength(2);
    // The new token joins the list (by name only); the value is nowhere but the dialog.
    expect(await screen.findByText("Bulut worker", { selector: "div *" })).toBeInTheDocument();
    expect(screen.getAllByText(SECRET)).toHaveLength(1);
    const cached = JSON.stringify([
      client
        .getQueryCache()
        .getAll()
        .map((q) => q.state.data),
      client
        .getMutationCache()
        .getAll()
        .map((m) => m.state.data),
    ]);
    expect(cached).not.toContain(SECRET);
    for (const spy of [log, info, warn]) {
      expect(JSON.stringify(spy.mock.calls)).not.toContain(SECRET);
    }
    expect(JSON.stringify(state.settings)).not.toContain(SECRET);

    // "Tamam": gone for good.
    await userEvent.click(within(shown).getByRole("button", { name: "Tamam" }));
    expect(screen.queryByRole("dialog", { name: "Yeni worker anahtarı" })).toBeNull();
    expect(screen.queryByText(SECRET)).toBeNull();
  });

  it("closing Ayarlar drops the value; opening again does not show it", async () => {
    const { api } = fakeCloud();
    openSheetAt("owner");
    const { rerender, client } = wrap(<SettingsSheet />, api, OWNER);
    await sheetReady();
    await userEvent.type(screen.getByLabelText("Anahtarın adı"), "Bulut worker{Enter}");
    await screen.findByRole("dialog", { name: "Yeni worker anahtarı" });
    act(() => useAppStore.setState({ settingsOpen: false }));
    const again = (
      <ApiContext.Provider value={api}>
        <QueryClientProvider client={client}>
          <AccessProvider value={OWNER}>
            <SettingsSheet />
          </AccessProvider>
        </QueryClientProvider>
      </ApiContext.Provider>
    );
    rerender(again);
    expect(screen.queryByText(SECRET)).toBeNull();
    act(() => useAppStore.setState({ settingsOpen: true }));
    rerender(again);
    await sheetReady();
    expect(screen.queryByRole("dialog", { name: "Yeni worker anahtarı" })).toBeNull();
    expect(screen.queryByText(SECRET)).toBeNull();
  });

  it("a cancelled password dialog mints nothing and says why", async () => {
    const { api, calls } = fakeCloud({ reauthFirst: true });
    openSheetAt("owner");
    wrap(<SettingsSheet />, api, OWNER);
    await sheetReady();
    await userEvent.type(screen.getByLabelText("Anahtarın adı"), "Bulut worker");
    await userEvent.click(screen.getByRole("button", { name: "Anahtar üret" }));
    const ask = await screen.findByRole("dialog", { name: "Parolanı tekrar gir" });
    await userEvent.click(within(ask).getByRole("button", { name: "Vazgeç" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/parolanı yeniden/i);
    expect(screen.queryByRole("dialog", { name: "Yeni worker anahtarı" })).toBeNull();
    expect(calls.filter((c) => c === "POST /api/workers/tokens")).toHaveLength(1);
  });

  it("an empty name is not sent", async () => {
    const { api, calls } = fakeCloud();
    openSheetAt("owner");
    wrap(<SettingsSheet />, api, OWNER);
    await sheetReady();
    await userEvent.click(screen.getByRole("button", { name: "Anahtar üret" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Anahtara bir ad ver");
    expect(calls).not.toContain("POST /api/workers/tokens");
  });

  it("revoking asks first, then the token shows as revoked", async () => {
    const { api, calls } = fakeCloud();
    openSheetAt("owner");
    wrap(<SettingsSheet />, api, OWNER);
    await sheetReady();
    await userEvent.click(screen.getByRole("button", { name: "Mac: Burak: iptal et" }));
    expect(calls).not.toContain("DELETE /api/workers/tokens/w1");
    const ask = await screen.findByRole("alertdialog");
    expect(ask).toHaveTextContent("anahtarı iptal edilsin mi");
    await userEvent.click(within(ask).getByRole("button", { name: "İptal et" }));
    await waitFor(() => expect(calls).toContain("DELETE /api/workers/tokens/w1"));
    await waitFor(() =>
      expect(screen.getByText("Mac: Burak").closest("[data-settings-row]")).toHaveTextContent(
        "İptal edildi",
      ),
    );
  });
});
