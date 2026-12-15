// Roles of 2026-11-27 in the Mac app: the access model, Marka → Kullanıcılar (owner / Admin,
// the one-time invite code, removing with a question, the step-up dialog), the brand's monthly
// AI cap, what an Admin does not see, the customer app (the owner's Profil tiles fed by the
// adapter, nothing to edit), the sign-in screen (two tabs, the invite flow) and customer
// conversations on the agency's side (the reply composer, the waiting badge).

import {
  type ApiClient,
  type AuthMe,
  type BrandAiSpend,
  type ClientContent,
  type ClientContentSummary,
  type ClientMessage,
  type Conversation,
  fullPermissions,
  type Role,
  type User,
} from "@studio/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudBridge } from "../../src/shared/cloud-ipc.ts";
import type { DesktopSettings, HostSnapshot } from "../../src/shared/ipc.ts";

const state = vi.hoisted(() => ({
  settings: null as unknown as DesktopSettings,
  host: null as unknown as HostSnapshot,
  brands: [] as unknown[],
}));

vi.mock("../../src/renderer/state/studio.tsx", () => ({
  queryKeys: { brands: ["brands"], conversations: ["conversations"], accounts: ["accounts"] },
  isHostUp: () => true,
  useHost: () => state.host,
  useSettings: () => ({ settings: state.settings, update: vi.fn() }),
  useOptionalSettings: () => ({ settings: state.settings, update: vi.fn() }),
  useJobs: () => ({ jobs: [], presence: null, status: "open" }),
  useJobsSnapshot: () => ({ jobs: [], presence: null, status: "open" }),
  useJobList: () => [],
  useBrands: () => ({ data: state.brands, isSuccess: true, isLoading: false, isPending: false }),
  useAccounts: () => ({ data: [], isSuccess: true, isError: false }),
  useConversations: () => ({ data: [], isLoading: false }),
  useConversationCache: () => null,
  useJobsController: () => null,
}));

import { UserBubble } from "../../src/renderer/components/chat/messages.tsx";
import { WaitingBadge } from "../../src/renderer/components/shell/sidebar.tsx";
import {
  type Access,
  accessOf,
  hiddenSections,
  LOCAL_ACCESS,
  scopeKey,
} from "../../src/renderer/features/access/access.ts";
import { AccessProvider, jobsScopeFor } from "../../src/renderer/features/access/use-access.tsx";
import { AccountsSection } from "../../src/renderer/features/accounts/accounts-section.tsx";
import BrandsPage from "../../src/renderer/features/brand/brands-page.tsx";
import {
  canSeeUsersTab,
  parseCap,
  spendLine,
} from "../../src/renderer/features/brand/users-data.ts";
import { BrandCapSection } from "../../src/renderer/features/brand/users-tab.tsx";
import { clientCard } from "../../src/renderer/features/client/adapter.ts";
import { ClientShell } from "../../src/renderer/features/client/client-app.tsx";
import {
  applyClientStream,
  EMPTY_CLIENT_CHAT,
} from "../../src/renderer/features/client/client-chat-model.ts";
import type { ClientPortalApi } from "../../src/renderer/features/client/portal-api.ts";
import { AgencyReplyComposer } from "../../src/renderer/features/client-chat/agency-reply.tsx";
import { waitingIds } from "../../src/renderer/features/client-chat/owner-client-chats.ts";
import { AuthScreen } from "../../src/renderer/features/cloud/auth-screen.tsx";
import { useCloudPrompts } from "../../src/renderer/features/cloud/store.ts";
import {
  CLOUD_HIDDEN_SECTIONS,
  WEB_HIDDEN_SECTIONS,
} from "../../src/renderer/features/settings/catalog.ts";
import { filterUsers, UsersSection } from "../../src/renderer/features/settings/sections/users.tsx";
import { SettingsSheet } from "../../src/renderer/features/settings/settings-sheet.tsx";
import { ApiContext, setAssetSource } from "../../src/renderer/lib/api.ts";
import {
  createFallbackBridge,
  fallbackSettings,
  setBridge,
} from "../../src/renderer/lib/bridge.ts";
import { thumbUrl } from "../../src/renderer/lib/thumbnail.ts";
import { buildTurns, turnsOf } from "../../src/renderer/lib/turns.ts";
import { useAppStore } from "../../src/renderer/state/app-store.ts";
import {
  CLIENT_CONVERSATION_KEY,
  LIVE_REFRESH,
  LiveRefresh,
} from "../../src/renderer/state/live-refresh.ts";
import { conversation, message, text } from "./fixtures.ts";

const CLOUD = "https://studio.example.com";
const T = "2026-11-27T10:00:00.000Z";
const HASH = "a".repeat(64);
const TOKEN = `sui_${"k".repeat(43)}`;

function cloudHost(role: "owner" | "member" | "client" = "owner"): HostSnapshot {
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

/** The Mac in local mode (no `cloud`): where accounts are created. */
function localHost(): HostSnapshot {
  const { cloud: _cloud, ...rest } = cloudHost();
  return { ...rest, apiPort: 8787 };
}

function me(role: "owner" | "member" | "client", capabilities: string[]): AuthMe {
  return {
    user: {
      id: `u-${role}`,
      tenantId: "00000000-0000-7000-8000-000000000001",
      email: `${role}@example.com`,
      name: role === "member" ? "Ece Admin" : role === "client" ? "Cem Müşteri" : "Sahip",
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
      roleLabel: { owner: "Süper admin", member: "Admin", client: "Müşteri" }[role],
      allBrands: role === "owner",
      brands: role === "owner" ? [] : [{ id: "b1", name: "MTM Agro" }],
      capabilities: capabilities as AuthMe["access"]["capabilities"],
    },
  };
}

const OWNER: Access = accessOf(
  me("owner", [
    "owner.settings",
    "brands.create",
    "studio",
    "users.manage",
    "brand.clients.manage",
    "brand.admins.manage",
    "brand.spend.read",
    "brand.spend.cap",
  ]),
  "owner",
);
const ADMIN: Access = accessOf(me("member", ["studio", "brand.spend.read"]), "member");

const brand = {
  id: "b1",
  name: "MTM Agro",
  slug: "mtm-agro",
  status: "active",
  defaultLanguage: "tr",
  createdAt: T,
  updatedAt: T,
};

function wrap(ui: ReactNode, api: unknown, access: Access = OWNER) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <ApiContext.Provider value={api as ApiClient}>
      <QueryClientProvider client={client}>
        <AccessProvider value={access}>{ui}</AccessProvider>
      </QueryClientProvider>
    </ApiContext.Provider>,
  );
}

beforeEach(() => {
  state.settings = { ...fallbackSettings(), settingsSection: "brands" };
  state.host = cloudHost();
  state.brands = [brand];
  useCloudPrompts.setState({ reauthOpen: false, loginOpen: false, waiting: [] });
  useAppStore.setState({ settingsOpen: false, toasts: [] });
});

afterEach(() => {
  setBridge(undefined);
  setAssetSource("owner");
  vi.unstubAllGlobals();
});

// --- the access model ---------------------------------------------------------------------------

describe("access", () => {
  it("local mode is the owner; cloud mode follows /me, the start role until it answers", () => {
    expect(LOCAL_ACCESS.role).toBe("owner");
    expect(scopeKey(LOCAL_ACCESS)).toBe("local");
    const early = accessOf(null, "member");
    expect(early).toMatchObject({ ready: false, role: "member", roleLabel: "Admin" });
    expect(scopeKey(early)).toBeNull();
    expect(ADMIN).toMatchObject({ ready: true, role: "member", brandIds: ["b1"] });
    expect(scopeKey(ADMIN)).toBe("u-member|member|b1");
    expect(scopeKey(OWNER)).toBe("u-owner|owner|*");
  });

  it("an Admin's settings: no AI, usage, publishing, devices or Gelişmiş; Hesap instead", () => {
    expect([...hiddenSections(ADMIN)].sort()).toEqual(
      [
        "advanced",
        "ai",
        "devices",
        // The Mac's output folder (Genel) is the owner's.
        "general",
        "google",
        "publishing",
        "usage",
        "users",
        "workerTokens",
      ].sort(),
    );
    expect([...hiddenSections(OWNER)]).toEqual(["account"]);
  });

  it("the job stream: every job (owner), the current brand (Admin), none (customer)", () => {
    expect(jobsScopeFor(OWNER, null)).toEqual({ kind: "all" });
    expect(jobsScopeFor(ADMIN, null)).toEqual({ kind: "brand", brandId: "b1" });
    expect(jobsScopeFor(ADMIN, "b-other")).toEqual({ kind: "brand", brandId: "b1" });
    expect(jobsScopeFor(accessOf(me("client", ["client"]), "client"), "b1")).toEqual({
      kind: "none",
    });
  });
});

// --- Marka → Erişim: no users section ---------------------------------------------------------

describe("the brand page's Erişim", () => {
  it("has no users section: accounts are managed in Kullanıcılar ve roller only", () => {
    expect(canSeeUsersTab(OWNER)).toBe(true);
    expect(canSeeUsersTab(ADMIN)).toBe(false);
  });
});

// --- Ayarlar → Kullanıcılar ---------------------------------------------------------------------

describe("Ayarlar → Kullanıcılar ve roller (the owner on the Mac)", () => {
  const account = (over: Partial<User> = {}): User => ({
    id: "u1",
    tenantId: "00000000-0000-7000-8000-000000000001",
    email: null,
    username: "Burak1",
    name: "Burak",
    role: "member",
    status: "active",
    brandIds: ["b1"],
    createdAt: T,
    updatedAt: T,
    ...over,
  });
  const role = (over: Partial<Role> = {}): Role => ({
    id: "role-admin",
    name: "Admin",
    description: "",
    kind: "member",
    system: true,
    permissions: fullPermissions("member"),
    userCount: 1,
    createdAt: T,
    updatedAt: T,
    ...over,
  });
  const ROLES = [
    role(),
    role({
      id: "role-client",
      name: "Müşteri",
      kind: "client",
      permissions: fullPermissions("client"),
    }),
  ];

  function usersApi(over: Record<string, unknown> = {}) {
    return {
      users: {
        list: vi.fn(async () => ({
          items: [
            account(),
            account({
              id: "u2",
              name: "Eski Hesap",
              username: null,
              email: "eski@example.com",
              role: "client",
            }),
          ],
        })),
        create: vi.fn(async (input: { name: string; username: string }) => ({
          user: account({ id: "u9", name: input.name, username: input.username }),
          invite: null,
        })),
        update: vi.fn(async () => account()),
        setPassword: vi.fn(async () => account()),
        invite: vi.fn(async () => ({
          user: account({ id: "u2", name: "Eski Hesap", role: "client" }),
          invite: { token: TOKEN, expiresAt: "2026-11-30T07:00:00.000Z" },
        })),
        delete: vi.fn(async () => undefined),
        ...over,
      },
      roles: {
        list: vi.fn(async () => ({ items: ROLES })),
        update: vi.fn(async (id: string, input: { permissions: Role["permissions"] }) => ({
          ...(ROLES.find((r) => r.id === id) ?? role()),
          permissions: input.permissions,
        })),
      },
    };
  }

  const pickRole = async (scope: HTMLElement, name: string) => {
    await userEvent.click(within(scope).getByRole("button", { name: "Rol" }));
    await userEvent.click(await screen.findByRole("menuitem", { name }));
  };

  it("is the owner's, on the Mac only: hidden for an Admin, in cloud mode and on the web", () => {
    expect(hiddenSections(ADMIN).has("users")).toBe(true);
    expect(hiddenSections(OWNER).has("users")).toBe(false);
    expect(CLOUD_HIDDEN_SECTIONS.has("users")).toBe(true);
    expect(WEB_HIDDEN_SECTIONS.has("users")).toBe(true);
    state.host = cloudHost();
    const { container } = wrap(<UsersSection />, usersApi(), OWNER);
    expect(container).toBeEmptyDOMElement();
  });

  it("one page: the accounts table, then one permissions table", async () => {
    state.host = localHost();
    const api = usersApi();
    wrap(<UsersSection />, api, OWNER);
    const table = await screen.findByRole("table", { name: "Kullanıcılar" });
    await within(table).findByText("Burak");
    const row = (id: string) => table.querySelector(`[data-settings-row="user:${id}"]`);
    expect(row("u1")?.textContent).toContain("Burak1");
    expect(row("u1")?.textContent).toContain("MTM Agro");
    expect(row("u1")?.textContent).toContain("Admin");
    expect(row("u2")?.textContent).toContain("Müşteri");

    const permissions = await screen.findByRole("table", { name: "Yetkiler" });
    const header = within(permissions)
      .getAllByRole("columnheader")
      .map((h) => h.textContent);
    expect(header).toEqual(["Yetki", "Süper admin", "Admin", "Müşteri"]);
    // Süper admin: always everything.
    const owner = within(permissions).getByRole("checkbox", {
      name: "Süper admin: Onaylama, zamanlama, yayınlama",
    });
    expect(owner).toBeChecked();
    expect(owner).toBeDisabled();
    // A permission a role does not have: "—".
    const brandRow = permissions.querySelector('[data-permission="brand"]');
    expect(brandRow?.textContent).toContain("—");
    expect(
      within(permissions).queryByRole("checkbox", { name: "Müşteri: Marka ayarları" }),
    ).toBeNull();
    // A tick is saved at once.
    const publish = await within(permissions).findByRole("checkbox", {
      name: "Admin: Onaylama, zamanlama, yayınlama",
    });
    expect(publish).toBeChecked();
    await userEvent.click(publish);
    await waitFor(() =>
      expect(api.roles.update).toHaveBeenCalledWith("role-admin", {
        permissions: expect.objectContaining({ posts: ["view", "create", "edit", "delete"] }),
      }),
    );
    await waitFor(() => expect(publish).not.toBeChecked());
    await userEvent.click(
      within(permissions).getByRole("checkbox", { name: "Müşteri: Değişiklik isteme" }),
    );
    await waitFor(() =>
      expect(api.roles.update).toHaveBeenLastCalledWith("role-client", {
        permissions: expect.objectContaining({ posts: ["view", "publish"] }),
      }),
    );
  });

  it("creates an account with a username and a password", async () => {
    state.host = localHost();
    const api = usersApi();
    wrap(<UsersSection />, api, OWNER);
    await screen.findByRole("table", { name: "Kullanıcılar" });
    await userEvent.click(screen.getByRole("button", { name: "Yeni kullanıcı" }));
    const dialog = screen.getByRole("dialog", { name: "Hesap oluştur" });
    await userEvent.type(within(dialog).getByLabelText("Ad"), "Burak");
    await userEvent.type(within(dialog).getByLabelText("Kullanıcı adı"), "Burak1");
    await userEvent.type(within(dialog).getByLabelText("Parola"), "1234567s");
    await pickRole(dialog, "Müşteri");
    await userEvent.click(within(dialog).getByRole("button", { name: "Oluştur" }));
    expect(within(dialog).getByRole("alert")).toHaveTextContent("en az bir markaya");
    await userEvent.click(within(dialog).getByRole("checkbox", { name: "MTM Agro" }));
    await userEvent.click(within(dialog).getByRole("button", { name: "Oluştur" }));
    expect(api.users.create).toHaveBeenCalledWith({
      name: "Burak",
      username: "Burak1",
      password: "1234567s",
      role: "client",
      brandIds: ["b1"],
    });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Hesap oluştur" })).toBeNull());
  });

  it("gives an older account a username, sets a new password and turns an account off", async () => {
    state.host = localHost();
    const api = usersApi();
    wrap(<UsersSection />, api, OWNER);
    await userEvent.click(await screen.findByRole("button", { name: "Eski Hesap: düzenle" }));
    const dialog = screen.getByRole("dialog", { name: "Eski Hesap" });
    await userEvent.type(within(dialog).getByLabelText("Kullanıcı adı"), "eski.hesap");
    await userEvent.click(within(dialog).getByRole("button", { name: "Kaydet" }));
    await waitFor(() =>
      expect(api.users.update).toHaveBeenCalledWith("u2", { username: "eski.hesap" }),
    );
    await userEvent.type(within(dialog).getByLabelText("Yeni parola"), "kisa");
    await userEvent.click(within(dialog).getByRole("button", { name: "Parolayı değiştir" }));
    expect(within(dialog).getByRole("alert")).toHaveTextContent("en az 8 karakter");
    expect(api.users.setPassword).not.toHaveBeenCalled();
    await userEvent.type(within(dialog).getByLabelText("Yeni parola"), "-ama-uzun");
    await userEvent.click(within(dialog).getByRole("button", { name: "Parolayı değiştir" }));
    await waitFor(() =>
      expect(api.users.setPassword).toHaveBeenCalledWith("u2", { password: "kisa-ama-uzun" }),
    );
    await userEvent.click(within(dialog).getByRole("button", { name: "Devre dışı bırak" }));
    await waitFor(() => expect(api.users.update).toHaveBeenCalledWith("u2", { disabled: true }));
  });

  it("narrows the list to a brand, a role or a search", () => {
    const partner = { ...brand, id: "b2", name: "Partner Agro", slug: "partner-agro" };
    const all = [
      account(),
      account({ id: "u2", name: "Murat", role: "client", brandIds: ["b1", "b2"] }),
      account({ id: "u3", name: "Pelin", role: "client", brandIds: ["b2"] }),
      account({ id: "u4", name: "Sahip", role: "owner", brandIds: [] }),
    ];
    const brands = [brand, partner] as never[];
    const ids = (f: Parameters<typeof filterUsers>[2]) =>
      filterUsers(all, brands, f).map((u) => u.id);
    expect(ids({ query: "", brandId: null, role: null })).toEqual(["u1", "u2", "u3", "u4"]);
    // A super admin sees every brand, so it stays in every brand's list.
    expect(ids({ query: "", brandId: "b2", role: null })).toEqual(["u2", "u3", "u4"]);
    expect(ids({ query: "", brandId: "b2", role: "client" })).toEqual(["u2", "u3"]);
    expect(ids({ query: "", brandId: null, role: "member" })).toEqual(["u1"]);
    expect(ids({ query: "partner", brandId: null, role: null })).toEqual(["u2", "u3"]);
    expect(ids({ query: "pelin", brandId: null, role: null })).toEqual(["u3"]);
  });

  it("invites by e-mail and shows the one-time code", async () => {
    state.host = localHost();
    const api = usersApi({
      create: vi.fn(async (input: { name: string; email: string }) => ({
        user: account({ id: "u9", name: input.name, email: input.email, username: null }),
        invite: { token: TOKEN, expiresAt: "2026-11-30T07:00:00.000Z" },
      })),
    });
    wrap(<UsersSection />, api, OWNER);
    await screen.findByRole("table", { name: "Kullanıcılar" });
    await userEvent.click(screen.getByRole("button", { name: "Yeni kullanıcı" }));
    const dialog = screen.getByRole("dialog", { name: "Hesap oluştur" });
    await userEvent.click(within(dialog).getByRole("radio", { name: "E-posta daveti" }));
    await userEvent.type(within(dialog).getByLabelText("Ad"), "Murat");
    await userEvent.type(within(dialog).getByLabelText("E-posta"), "murat@example.com");
    await pickRole(dialog, "Müşteri");
    await userEvent.click(within(dialog).getByRole("checkbox", { name: "MTM Agro" }));
    await userEvent.click(within(dialog).getByRole("button", { name: "Davet oluştur" }));
    await waitFor(() =>
      expect(api.users.create).toHaveBeenCalledWith({
        name: "Murat",
        email: "murat@example.com",
        role: "client",
        brandIds: ["b1"],
      }),
    );
    const invite = await screen.findByRole("dialog", { name: "Davet kodu" });
    expect(invite.querySelector("[data-invite-code]")?.textContent).toBe(TOKEN);
  });

  it("gives an account more brands and another role, a new invite, and deletes it", async () => {
    state.host = localHost();
    const partner = { ...brand, id: "b2", name: "Partner Agro", slug: "partner-agro" };
    state.brands = [brand, partner];
    const api = usersApi();
    wrap(<UsersSection />, api, OWNER);
    await userEvent.click(await screen.findByRole("button", { name: "Eski Hesap: düzenle" }));
    const dialog = screen.getByRole("dialog", { name: "Eski Hesap" });
    const save = within(dialog).getByRole("button", { name: "Yetkileri kaydet" });
    expect(save).toBeDisabled();
    // A customer of both brands (the client panel switches between them).
    await userEvent.click(within(dialog).getByRole("checkbox", { name: "Partner Agro" }));
    await userEvent.click(save);
    await waitFor(() =>
      expect(api.users.update).toHaveBeenCalledWith("u2", { brandIds: ["b1", "b2"] }),
    );
    // A customer never without a brand (the list still has it on MTM Agro alone).
    await waitFor(() =>
      expect(within(dialog).getByRole("checkbox", { name: "Partner Agro" })).not.toBeChecked(),
    );
    await userEvent.click(within(dialog).getByRole("checkbox", { name: "MTM Agro" }));
    await userEvent.click(within(dialog).getByRole("button", { name: "Yetkileri kaydet" }));
    expect(within(dialog).getByRole("alert")).toHaveTextContent("en az bir markaya");
    // Admin of MTM Agro instead.
    await pickRole(dialog, "Admin");
    await userEvent.click(within(dialog).getByRole("checkbox", { name: "MTM Agro" }));
    await userEvent.click(within(dialog).getByRole("button", { name: "Yetkileri kaydet" }));
    await waitFor(() =>
      expect(api.users.update).toHaveBeenCalledWith("u2", { role: "member", brandIds: ["b1"] }),
    );
    // An e-mail account: a new invite code.
    await userEvent.click(within(dialog).getByRole("button", { name: "Yeni davet kodu" }));
    await waitFor(() => expect(api.users.invite).toHaveBeenCalledWith("u2"));
    await screen.findByRole("dialog", { name: "Davet kodu" });
    await userEvent.click(
      within(screen.getByRole("dialog", { name: "Davet kodu" })).getByRole("button", {
        name: "Tamam",
      }),
    );
    // Deleting asks first.
    await userEvent.click(within(dialog).getByRole("button", { name: "Hesabı sil" }));
    const confirm = await screen.findByRole("dialog", { name: "Hesap silinsin mi?" });
    await userEvent.click(within(confirm).getByRole("button", { name: "Hesabı sil" }));
    await waitFor(() => expect(api.users.delete).toHaveBeenCalledWith("u2"));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Eski Hesap" })).toBeNull());
  });
});

// --- the brand's monthly AI cap -----------------------------------------------------------------

describe("the brand's monthly AI cap", () => {
  const totals = (costUsd: number) => ({
    costUsd,
    calls: 3,
    unpricedCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    thoughtsTokens: 0,
  });
  function spend(over: Partial<BrandAiSpend> = {}): BrandAiSpend {
    return {
      brandId: "b1",
      currency: "USD",
      today: totals(1),
      month: totals(42),
      monthlyCapUsd: 50,
      remainingUsd: 8,
      usedPercent: 84,
      warning: true,
      exhausted: false,
      dayStart: T,
      monthStart: T,
      ...over,
    };
  }

  it("reads and parses the cap", () => {
    expect(spendLine(spend())).toBe("Bu ay $42,00 / $50,00 · %84");
    expect(spendLine(spend({ monthlyCapUsd: null, usedPercent: null }))).toBe(
      "Bu ay $42,00 · tavan yok",
    );
    expect(parseCap("$75,5")).toBe(75.5);
    expect(parseCap("")).toBeNull();
    expect(parseCap("abc")).toBeUndefined();
  });

  it("the owner sets and removes it", async () => {
    const setAiCap = vi.fn(async (_id: string, input: { monthlyUsd: number | null }) =>
      spend({ monthlyCapUsd: input.monthlyUsd }),
    );
    const api = { brandUsers: { aiSpend: vi.fn(async () => spend()), setAiCap } };
    wrap(<BrandCapSection brandId="b1" />, api, OWNER);
    expect(await screen.findByText("Bu ay $42,00 / $50,00 · %84")).toBeInTheDocument();
    expect(screen.getByText("Tavanın %80'i aşıldı.")).toBeInTheDocument();
    const field = screen.getByLabelText("Aylık tavan (USD)");
    await userEvent.clear(field);
    await userEvent.type(field, "75");
    await userEvent.click(screen.getByRole("button", { name: "Kaydet" }));
    expect(setAiCap).toHaveBeenCalledWith("b1", { monthlyUsd: 75 });
    await userEvent.click(await screen.findByRole("button", { name: "Kaldır" }));
    expect(setAiCap).toHaveBeenLastCalledWith("b1", { monthlyUsd: null });
  });

  it("an Admin sees this month's spend and the cap, nothing to change", async () => {
    const api = {
      brandUsers: { aiSpend: vi.fn(async () => spend({ exhausted: true })), setAiCap: vi.fn() },
    };
    wrap(<BrandCapSection brandId="b1" />, api, ADMIN);
    expect(await screen.findByText("Bu ay $42,00 / $50,00 · %84")).toBeInTheDocument();
    expect(screen.getByText(/Tavan doldu/)).toBeInTheDocument();
    expect(screen.getByText("Tavanı Süper admin belirler.")).toBeInTheDocument();
    expect(screen.queryByLabelText("Aylık tavan (USD)")).toBeNull();
  });
});

// --- what an Admin does not see -----------------------------------------------------------------

describe("an Admin's app", () => {
  it("Ayarlar: no owner sections; Hesap with the role and brands", async () => {
    state.host = cloudHost("member");
    setBridge({ ...createFallbackBridge() });
    useAppStore.setState({ settingsOpen: true });
    const api = { devices: { list: vi.fn() } };
    wrap(<SettingsSheet />, api, ADMIN);
    const nav = screen.getByRole("navigation", { name: "Ayarlar bölümleri" });
    for (const gone of ["Yapay zekâ", "Kullanım", "Yayın", "Cihazlar", "Gelişmiş"]) {
      expect(within(nav).queryByRole("button", { name: gone })).toBeNull();
    }
    await userEvent.click(within(nav).getByRole("button", { name: "Hesap" }));
    const content = screen.getByTestId("settings-content");
    expect(within(content).getByText("Ece Admin")).toBeInTheDocument();
    expect(within(content).getByText("Admin")).toBeInTheDocument();
    expect(within(content).getByText(/Markalar: MTM Agro/)).toBeInTheDocument();
    expect(api.devices.list).not.toHaveBeenCalled();
  });

  it("no Yeni marka on the brands page", () => {
    wrap(<BrandsPage />, {}, ADMIN);
    expect(screen.queryByRole("button", { name: "Yeni marka" })).toBeNull();
    wrap(<BrandsPage />, {}, OWNER);
    expect(screen.getByRole("button", { name: "Yeni marka" })).toBeInTheDocument();
  });

  it("accounts: a note instead of the OAuth connect buttons", () => {
    setBridge({ ...createFallbackBridge() });
    wrap(<AccountsSection />, {}, ADMIN);
    expect(screen.queryByRole("button", { name: "Hesap ekle" })).toBeNull();
    expect(screen.getByText(/Bu bağlantıyı sahibin yapması gerekiyor/)).toBeInTheDocument();
    expect(screen.queryByRole("radio", { name: "Uygulamalar" })).toBeNull();
  });
});

// --- the customer app ---------------------------------------------------------------------------

function summary(over: Partial<ClientContentSummary> = {}): ClientContentSummary {
  return {
    id: "p1",
    brandId: "b1",
    type: "carousel",
    title: "Hasat kampanyası",
    caption: "Bereketli bir sezon",
    state: "awaiting_approval",
    mode: "approval",
    version: 2,
    contentHash: HASH,
    slideCount: 2,
    coverAssetId: "a1",
    sharedAt: T,
    decidedAt: null,
    scheduledAt: null,
    publishedAt: null,
    ...over,
  };
}

function detail(over: Partial<ClientContent> = {}): ClientContent {
  return {
    ...summary(),
    message: "Bakıp onaylar mısın?",
    slides: [
      { index: 0, width: 1080, height: 1350, imageAssetId: "a1", videoAssetId: null },
      { index: 1, width: 1080, height: 1350, imageAssetId: "a2", videoAssetId: null },
    ],
    schedules: [],
    ...over,
  };
}

function portal(over: Partial<ClientPortalApi> = {}): ClientPortalApi {
  return {
    me: vi.fn(async () => me("client", ["client"])),
    brands: vi.fn(async () => ({ items: [{ id: "b1", name: "MTM Agro", logoAssetId: null }] })),
    contents: vi.fn(async () => ({
      items: [
        summary(),
        summary({ id: "p2", title: "Yayında olan", state: "published", mode: "info" }),
      ],
      nextCursor: null,
    })),
    content: vi.fn(async (id: string) => detail({ id })),
    feedback: vi.fn(async () => ({ items: [] })),
    approve: vi.fn(async () => detail({ state: "approved" })),
    requestChanges: vi.fn(async () => detail({ state: "changes_requested" })),
    comment: vi.fn(async () => ({ items: [] })),
    calendar: vi.fn(async () => ({ from: T, to: T, items: [] })),
    conversations: {
      list: vi.fn(async () => ({ items: [], nextCursor: null })),
      create: vi.fn(),
      get: vi.fn(),
      messages: vi.fn(),
      send: vi.fn(),
      streamPath: (id: string) => `/api/client/conversations/${id}/stream`,
    },
    changePassword: vi.fn(async () => undefined),
    ...over,
  } as ClientPortalApi;
}

describe("the customer app", () => {
  const CUSTOMER = accessOf(me("client", ["client"]), "client");

  it("the adapter: the customer's post as the owner's card, pictures from the customer routes", () => {
    const card = clientCard(summary({ state: "changes_requested" }));
    expect(card.stateText).toBe("Revize istendi");
    expect(card.content.title).toBe("Hasat kampanyası");
    expect(card.version?.slides[0]?.renderedAssetId).toBe("a1");
    expect(card.version?.slides).toHaveLength(2);
    expect(clientCard(detail()).version?.slides.map((s) => s.renderedAssetId)).toEqual([
      "a1",
      "a2",
    ]);
    setAssetSource("client");
    expect(thumbUrl("a1", 320)).toMatch(/^\/api\/client\/media\/a1\/thumbnail\?w=\d+$/);
    setAssetSource("owner");
    expect(thumbUrl("a1", 320)).toMatch(/^\/api\/assets\/a1\/thumbnail/);
  });

  it("Profil: the owner's tiles with the customer's state labels, nothing to edit", async () => {
    state.host = cloudHost("client");
    const api = portal();
    wrap(<ClientShell api={api} />, {}, CUSTOMER);
    const grid = await screen.findByRole("list", { name: "Postlar" });
    const tiles = grid.querySelectorAll("li[data-card-id]");
    expect(tiles).toHaveLength(2);
    expect(grid.querySelector('[data-state-label="ready"]')).toHaveTextContent("Onay bekliyor");
    expect(grid.querySelector('[data-state-label="published"]')).toHaveTextContent("Yayında");
    // The same tile component (the owner's "Post işlemleri" toolbar) without its edit tool.
    expect(within(grid).queryByRole("toolbar", { name: "Post işlemleri" })).toBeNull();
    expect(within(grid).queryByRole("button", { name: "Düzenle" })).toBeNull();
    // The sidebar counts what waits for the customer.
    expect(screen.getByRole("status", { name: "1 post onay bekliyor" })).toBeInTheDocument();
  });

  it("a post opens its Gönderi page: caption, Onayla (with the hash), Revize iste, back", async () => {
    state.host = cloudHost("client");
    const api = portal();
    wrap(<ClientShell api={api} />, {}, CUSTOMER);
    const grid = await screen.findByRole("list", { name: "Postlar" });
    await userEvent.click(within(grid).getByRole("button", { name: /Postu önizle: Hasat/ }));
    // A page in place of the grid, never the image viewer or a dialog.
    expect(await screen.findByRole("button", { name: "Geri" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Gönderi" })).toBeNull();
    expect(useAppStore.getState().lightbox).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    const post = await screen.findByRole("article", { name: "Hasat kampanyası" });
    expect(await within(post).findByText("Bakıp onaylar mısın?")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Sil|Zamanla|Düzenle/ })).toBeNull();
    // "Revize iste" with nothing written asks what should change; nothing is sent yet.
    await userEvent.click(screen.getByRole("button", { name: "Revize iste" }));
    expect(screen.getByRole("textbox", { name: "Revize isteği" })).toHaveFocus();
    expect(api.requestChanges).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Onayla" }));
    await waitFor(() => expect(api.approve).toHaveBeenCalledWith("p1", { contentHash: HASH }));
    await userEvent.click(screen.getByRole("button", { name: "Geri" }));
    expect(await screen.findByRole("list", { name: "Postlar" })).toBeVisible();
  });

  it("a customer of several brands switches them from the profile's name", async () => {
    state.host = cloudHost("client");
    const api = portal({
      brands: vi.fn(async () => ({
        items: [
          { id: "b1", name: "MTM Agro", logoAssetId: null },
          { id: "b2", name: "Partner Agro", logoAssetId: null },
        ],
      })),
    });
    wrap(<ClientShell api={api} />, {}, CUSTOMER);
    await screen.findByRole("list", { name: "Postlar" });
    await userEvent.click(screen.getByRole("button", { name: /^Marka değiştir/ }));
    await userEvent.click(await screen.findByRole("menuitem", { name: /Partner Agro/ }));
    await waitFor(() =>
      expect(api.contents).toHaveBeenCalledWith(expect.objectContaining({ brandId: "b2" })),
    );
  });

  it("Onay bekleyenler lists only what waits", async () => {
    state.host = cloudHost("client");
    wrap(<ClientShell api={portal()} />, {}, CUSTOMER);
    await screen.findByRole("list", { name: "Postlar" });
    await userEvent.click(screen.getByRole("button", { name: /Onay bekleyenler/ }));
    const grid = await screen.findByRole("list", { name: "Postlar" });
    expect(grid.querySelectorAll("li[data-card-id]")).toHaveLength(1);
  });

  it("the conversation stream: snapshot, deltas and hidden events keep the seq", () => {
    const msg: ClientMessage = {
      id: "m1",
      conversationId: "c1",
      author: "assistant",
      status: "streaming",
      parts: [{ type: "text", text: "Mer" }],
      createdAt: T,
    };
    let s = applyClientStream(EMPTY_CLIENT_CHAT, {
      type: "conversation.snapshot",
      seq: 3,
      conversation: {
        id: "c1",
        brandId: "b1",
        title: "",
        status: "active",
        agentBusy: true,
        lastSeq: 3,
        lastActivityAt: T,
        createdAt: T,
      },
      messages: [msg],
      hasMoreMessages: false,
      online: true,
    });
    s = applyClientStream(s, {
      type: "text.delta",
      seq: 4,
      messageId: "m1",
      index: 0,
      text: "haba",
    });
    s = applyClientStream(s, { type: "event.hidden", seq: 5 });
    expect(s.messages[0]?.parts[0]).toEqual({ type: "text", text: "Merhaba" });
    expect(s.lastSeq).toBe(5);
  });
});

// --- the sign-in screen -------------------------------------------------------------------------

describe("the sign-in screen", () => {
  function cloudBridge(over: Partial<CloudBridge> = {}): CloudBridge {
    return {
      view: vi.fn(),
      login: vi.fn(async () => ({
        ok: true as const,
        message: "Giriş yapıldı.",
        role: "owner" as const,
      })),
      logout: vi.fn(async () => ({ ok: true as const, message: "" })),
      relaunch: vi.fn(async () => ({ ok: true as const, message: "" })),
      check: vi.fn(async () => undefined),
      sessionLost: vi.fn(),
      onReauthRequest: vi.fn(() => () => undefined),
      reauthDone: vi.fn(),
      inspectInvite: vi.fn(async () => ({
        ok: true as const,
        name: "Deniz",
        email: "d***@example.com",
        expiresAt: T,
      })),
      acceptInvite: vi.fn(async () => ({
        ok: true as const,
        message: "Giriş yapıldı.",
        role: "client" as const,
      })),
      ...over,
    } as CloudBridge;
  }

  it("Giriş Yap: logo, two tabs, glass fields, the capsule; no Apple, Google or guest", async () => {
    const cloud = cloudBridge();
    setBridge({ ...createFallbackBridge(), cloud });
    render(<AuthScreen mode="setup" onClose={vi.fn()} />);
    expect(screen.getByRole("heading", { name: "Studio" })).toBeInTheDocument();
    const tabs = screen.getByRole("radiogroup", { name: "Giriş türü" });
    expect(
      within(tabs)
        .getAllByRole("radio")
        .map((r) => r.textContent),
    ).toEqual(["Giriş Yap", "Davet kodum var"]);
    for (const gone of [/Apple/, /Google/, /Misafir/, /Hesap Oluştur/]) {
      expect(screen.queryByRole("button", { name: gone })).toBeNull();
    }
    const field = screen.getByLabelText("Kullanıcı adı");
    expect(field).toHaveAttribute("type", "text");
    expect(field).toHaveAttribute("autocomplete", "username");
    expect(field).toHaveAttribute("autocapitalize", "none");
    await userEvent.type(field, " Burak1 ");
    await userEvent.type(screen.getByLabelText("Şifre"), "1234567s");
    await userEvent.click(screen.getByRole("button", { name: "Giriş Yap" }));
    expect(cloud.login).toHaveBeenCalledWith({
      url: "https://studio-api.burakkoc.net",
      identifier: "Burak1",
      password: "1234567s",
    });
    // Local mode: a restart into cloud mode follows.
    expect(
      await screen.findByRole("button", { name: "Studio'yu yeniden başlat" }),
    ).toBeInTheDocument();
  });

  it("Şifremi unuttum explains the new invite; Sunucu reveals the address", async () => {
    setBridge({ ...createFallbackBridge(), cloud: cloudBridge() });
    render(<AuthScreen mode="setup" onClose={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "Şifremi unuttum" }));
    expect(screen.getByText(/Ajansından yeni bir şifre iste/)).toBeInTheDocument();
    expect(screen.queryByLabelText("Sunucu adresi")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Sunucu" }));
    expect(screen.getByLabelText("Sunucu adresi")).toHaveValue("https://studio-api.burakkoc.net");
  });

  it("Davet kodum var: the code, the name it is for, a new password (8+), then signed in", async () => {
    const cloud = cloudBridge();
    setBridge({ ...createFallbackBridge(), cloud });
    render(<AuthScreen mode="relogin" url={CLOUD} />);
    await userEvent.click(screen.getByRole("radio", { name: "Davet kodum var" }));
    await userEvent.type(
      screen.getByLabelText("Davet kodu ya da bağlantısı"),
      `https://social.example.com/davet#${TOKEN}`,
    );
    await userEvent.click(screen.getByRole("button", { name: "Devam" }));
    expect(cloud.inspectInvite).toHaveBeenCalledWith({
      url: CLOUD,
      code: `https://social.example.com/davet#${TOKEN}`,
    });
    expect(await screen.findByText("Deniz")).toBeInTheDocument();
    expect(screen.getByText("d***@example.com")).toBeInTheDocument();
    const activate = screen.getByRole("button", { name: "Hesabı etkinleştir" });
    await userEvent.type(screen.getByLabelText(/Yeni şifre \(en az 8/), "kisa");
    await userEvent.type(screen.getByLabelText("Yeni şifre (tekrar)"), "kisa");
    expect(activate).toBeDisabled();
    await userEvent.type(screen.getByLabelText(/Yeni şifre \(en az 8/), "-ama-uzun");
    await userEvent.type(screen.getByLabelText("Yeni şifre (tekrar)"), "-ama-uzun");
    await userEvent.click(activate);
    expect(cloud.acceptInvite).toHaveBeenCalledWith({
      url: CLOUD,
      code: `https://social.example.com/davet#${TOKEN}`,
      password: "kisa-ama-uzun",
    });
  });

  it("a wrong password shows the main process's message; an older account's e-mail still goes", async () => {
    const cloud = cloudBridge({
      login: vi.fn(async () => ({
        ok: false as const,
        message: "Kullanıcı adı ya da parola hatalı.",
      })),
    });
    setBridge({ ...createFallbackBridge(), cloud });
    render(<AuthScreen mode="relogin" url={CLOUD} email="ece@example.com" />);
    expect(screen.getByLabelText("Kullanıcı adı")).toHaveValue("ece@example.com");
    await userEvent.type(screen.getByLabelText("Şifre"), "yanlış");
    await userEvent.click(screen.getByRole("button", { name: "Giriş Yap" }));
    expect(cloud.login).toHaveBeenCalledWith({
      url: CLOUD,
      identifier: "ece@example.com",
      password: "yanlış",
    });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Kullanıcı adı ya da parola hatalı.",
    );
  });
});

// --- customer conversations, the agency's side --------------------------------------------------

describe("customer conversations (the agency)", () => {
  const customerChat = (over: Partial<Conversation> = {}) =>
    conversation({ audience: "client", clientWaitingSince: T, ...over });

  it("the composer is “Müşteriye cevap”: agency-reply, never the agent; opening marks it read", async () => {
    const agencyReply = vi.fn(async () => message("m9", "user", [text("Yarın göndeririz.")]));
    const clientRead = vi.fn(async () => customerChat({ clientWaitingSince: null }));
    const api = { conversations: { agencyReply, clientRead, messages: { send: vi.fn() } } };
    wrap(<AgencyReplyComposer conversation={customerChat()} />, api, OWNER);
    await waitFor(() => expect(clientRead).toHaveBeenCalledWith("c1"));
    const field = screen.getByLabelText("Müşteriye cevap");
    await userEvent.type(field, "Yarın göndeririz.{Enter}");
    expect(agencyReply).toHaveBeenCalledWith("c1", {
      text: "Yarın göndeririz.",
      clientMessageId: expect.stringMatching(/^agency-/),
    });
    expect(api.conversations.messages.send).not.toHaveBeenCalled();
    await waitFor(() => expect(field).toHaveValue(""));
  });

  it("customer, agency and agent messages look different", () => {
    const items = buildTurns({
      hasState: true,
      connectionTrouble: false,
      messages: [
        message("m1", "user", [text("Logo büyük olsun")], { authorKind: "client" }),
        message("m2", "user", [text("Tamam, düzeltiyoruz")], { authorKind: "agency" }),
      ],
      plans: [],
      aliases: [],
      activeRun: null,
      runWaitingForMac: false,
      isOnline: true,
      expandedSteps: new Set(),
      busyPlans: new Set(),
      busyQuestions: new Set(),
      busyConsents: new Set(),
      planErrors: {},
      queue: [],
      stepStarts: {},
    } as never);
    const users = turnsOf(items).map((t) => t.user);
    expect(users.map((u) => u?.authorKind)).toEqual(["client", "agency"]);
    const { container } = render(
      <>
        <UserBubble
          text="Logo büyük olsun"
          mentions={[]}
          images={[]}
          aliases={[]}
          onMention={() => undefined}
          author="client"
        />
        <UserBubble
          text="Tamam"
          mentions={[]}
          images={[]}
          aliases={[]}
          onMention={() => undefined}
          author="agency"
        />
      </>,
    );
    expect(container.querySelector('[data-author="client"]')).toHaveTextContent("Müşteri");
    expect(container.querySelector('[data-author="client"]')).toHaveClass("items-start");
    expect(container.querySelector('[data-author="agency"]')).toHaveTextContent("Ajans (sen)");
  });

  it("the waiting badge counts client-summary; a conversations nudge refreshes it", async () => {
    expect([
      ...waitingIds({
        waitingCount: 1,
        waiting: [{ conversationId: "c1", brandId: "b1", title: "", since: T }],
      }),
    ]).toEqual(["c1"]);
    render(<WaitingBadge count={2} />);
    expect(
      screen.getByRole("status", { name: "2 müşteri mesajı cevap bekliyor" }),
    ).toHaveTextContent("2");
    vi.useFakeTimers();
    try {
      const queryClient = new QueryClient();
      const spy = vi.spyOn(queryClient, "invalidateQueries");
      const refresh = new LiveRefresh({
        queryClient,
        conversationsKey: ["conversations"],
        firstConversationPage: vi.fn(),
      });
      refresh.changed(["conversations"]);
      await vi.advanceTimersByTimeAsync(LIVE_REFRESH.debounceMs + 10);
      expect(spy.mock.calls.map((c) => JSON.stringify(c[0]?.queryKey))).toContain(
        JSON.stringify(CLIENT_CONVERSATION_KEY),
      );
    } finally {
      vi.useRealTimers();
    }
  });
});
