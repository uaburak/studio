// The web app's surfaces after the Mac-first plan (2026-12-04), end to end on the web platform
// over a fake cloud API (as web-app.test.tsx):
// - the owner gets only the "Mac'e bağlı değil" surface: the cloud's publish calendar (move,
//   cancel) and one cloud chat, plus Hesap; nothing of the full app;
// - a phone (narrow / touch screen) gets the iPhone's layout, the owner's MacGate and the
//   customer's drawer;
// - the customer's app reaches only `/api/auth` and `/api/client`, with Sonuçlar and Malzeme gönder;
// - the Mac app (not the web platform) is unchanged: no phone layout, no "Mac'e bağlı değil".
import type { AuthMe, Brand, Schedule, WebSession } from "@studio/contract";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppRoot, showsMacOffSurface } from "../../src/renderer/components/shell/app-root.tsx";
import { LiveAccessProvider } from "../../src/renderer/features/access/use-access.tsx";
import { resetWebAccountsForTests } from "../../src/renderer/features/accounts/use-accounts.ts";
import { clientPages } from "../../src/renderer/features/client/client-app.tsx";
import {
  buildCloudScheduleRows,
  isValidNewDate,
  MAC_OFF,
  MAC_OFF_CHAT_TITLE,
  macOffConversationKey,
  pickMacOffConversation,
  relativeDayTime,
  scheduleRowDetail,
} from "../../src/renderer/features/mac-off/mac-off-model.ts";
import { initialOwnerPage } from "../../src/renderer/features/mac-off/owner-web-app.tsx";
import { setAssetSource } from "../../src/renderer/lib/api.ts";
import { setBridge } from "../../src/renderer/lib/bridge.ts";
import { isWeb } from "../../src/renderer/lib/platform.ts";
import { currentWebLayout } from "../../src/renderer/lib/web-layout.ts";
import { resetOAuthReturnForTests } from "../../src/renderer/lib/web-oauth-return.ts";
import { createWebPlatform } from "../../src/renderer/lib/web-platform.ts";
import { useAppStore } from "../../src/renderer/state/app-store.ts";
import { StudioProvider } from "../../src/renderer/state/studio.tsx";
import { conversation } from "./fixtures.ts";
import { brand, FakeSocket, page } from "./live-harness.tsx";
import { content, schedule, T } from "./post-fixtures.ts";

const ORIGIN = window.location.origin;
const CSRF = "w".repeat(43);
const PASSWORD = "dogru-parola-123";
const USER_ID = "00000000-0000-7000-8000-0000000000aa";

type Role = "owner" | "member" | "client";

const EMAIL: Record<Role, string> = {
  owner: "sahip@example.com",
  member: "admin@example.com",
  client: "musteri@example.com",
};

function user(role: Role) {
  return {
    id: USER_ID,
    tenantId: "00000000-0000-7000-8000-000000000001",
    email: EMAIL[role],
    name: { owner: "Sahip", member: "Admin", client: "Müşteri" }[role],
    role,
    status: "active" as const,
    brandIds: role === "owner" ? [] : ["b1"],
    createdAt: T,
    updatedAt: T,
  };
}

function session(role: Role): WebSession {
  return { csrfToken: CSRF, expiresAt: "2027-01-03T10:00:00.000Z", user: user(role) };
}

function me(role: Role, brands: Brand[]): AuthMe {
  return {
    user: user(role),
    session: {
      id: "00000000-0000-7000-8000-0000000000bb",
      deviceName: "Safari",
      platform: "web",
      createdAt: T,
      lastSeenAt: T,
      expiresAt: "2027-01-03T10:00:00.000Z",
      current: true,
    },
    access:
      role === "owner"
        ? {
            role,
            roleLabel: "Süper admin",
            allBrands: true,
            brands: [],
            capabilities: ["owner.settings", "brands.create", "studio", "users.manage"],
          }
        : {
            role,
            roleLabel: role === "member" ? "Admin" : "Müşteri",
            allBrands: false,
            brands: brands.map((b) => ({ id: b.id, name: b.name })),
            capabilities: role === "member" ? ["studio", "brand.clients.manage"] : ["client"],
          },
  };
}

interface Call {
  method: string;
  path: string;
  headers: Headers;
  body: unknown;
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function fakeCloud(role: Role, extra: (c: Call) => Response | undefined = () => undefined) {
  const gituar = brand("b1", "Gituar");
  let signedIn = false;
  const calls: Call[] = [];
  const network = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input), ORIGIN);
    const call: Call = {
      method: (init?.method ?? "GET").toUpperCase(),
      path: `${url.pathname}${url.search}`,
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    const path = url.pathname;
    if (path === "/api/auth/web/login") {
      signedIn = (call.body as { password?: string }).password === PASSWORD;
      return signedIn
        ? json(200, session(role))
        : json(401, { error: { code: "unauthorized", message: "Hatalı." } });
    }
    if (!signedIn) return json(401, { error: { code: "unauthorized", message: "Oturum yok." } });
    if (path === "/api/auth/web/session") return json(200, session(role));
    if (path === "/api/auth/me") return json(200, me(role, [gituar]));
    const own = extra(call);
    if (own) return own;
    if (path === "/api/brands") return json(200, page([gituar]));
    if (path === "/api/brands/b1") return json(200, gituar);
    return call.method === "GET" ? json(200, page([])) : json(200, {});
  });
  return { network, calls };
}

/** A phone (`mobile`) or a desktop browser, as `matchMedia` answers the layout's query. */
function stubScreen(kind: "mobile" | "desktop") {
  vi.stubGlobal("matchMedia", (media: string) => ({
    matches: kind === "mobile",
    media,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  }));
}

function renderWebApp(network: typeof fetch) {
  FakeSocket.all = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  const web = createWebPlatform({ origin: ORIGIN, fetch: network, storage: null });
  vi.stubGlobal("fetch", web.fetch);
  setBridge(web.bridge);
  void web.start();
  return render(
    <StudioProvider>
      <LiveAccessProvider>
        <AppRoot />
      </LiveAccessProvider>
    </StudioProvider>,
  );
}

async function signIn(email: string) {
  await screen.findByRole("heading", { name: "Studio" });
  await userEvent.type(screen.getByLabelText("Kullanıcı adı"), email);
  await userEvent.type(screen.getByLabelText("Şifre"), PASSWORD);
  await userEvent.click(screen.getByRole("button", { name: "Giriş Yap" }));
  await waitFor(() => expect(screen.queryByText("Hesabına giriş yap")).toBeNull());
}

/** One post at one time on two platforms (one row), plus a cancelled and a past one. */
function upcoming(): Schedule[] {
  const at = new Date(Date.now() + 2 * 86_400_000).toISOString();
  return [
    schedule({ id: "s1", platform: "instagram", scheduledAt: at }),
    schedule({ id: "s2", platform: "facebook", socialAccountId: "a2", scheduledAt: at }),
    schedule({ id: "s3", scheduledAt: at, contentId: "p2", cancelledAt: T, status: "cancelled" }),
  ];
}

function ownerCloud() {
  const created = conversation({ id: "c9", brandId: null, title: MAC_OFF_CHAT_TITLE });
  return fakeCloud("owner", (c) => {
    const path = c.path.split("?")[0];
    if (path === "/api/schedules" && c.method === "GET") {
      return json(200, page(c.path.includes("brandId=b1") ? upcoming() : []));
    }
    if (path === "/api/contents/p1" && c.method === "GET") return json(200, content());
    if (/^\/api\/schedules\/s\d$/.test(path ?? "") && c.method === "PATCH") {
      return json(200, schedule({ id: path?.split("/").pop() ?? "s1" }));
    }
    if (/^\/api\/schedules\/s\d\/cancel$/.test(path ?? "")) {
      return json(200, schedule({ status: "cancelled", cancelledAt: T }));
    }
    if (path === "/api/conversations" && c.method === "POST") return json(201, created);
    if (path === "/api/conversations/c9") return json(200, created);
    return undefined;
  });
}

afterEach(() => {
  resetOAuthReturnForTests();
  resetWebAccountsForTests();
  useAppStore.getState().setSettingsOpen(false);
  window.history.replaceState(null, "", "/");
  setAssetSource("owner");
  setBridge(undefined);
  vi.unstubAllGlobals();
  FakeSocket.all = [];
  localStorage.clear();
  delete document.documentElement.dataset.webLayout;
});

describe("the owner's web app: only the calendar and the cloud chat", () => {
  it("shows the Mac's look with two pages, the cloud's pending publishes, move and cancel", async () => {
    stubScreen("desktop");
    const cloud = ownerCloud();
    renderWebApp(cloud.network as unknown as typeof fetch);
    await signIn("sahip@example.com");

    const sidebar = await screen.findByRole("complementary", { name: "Kenar çubuğu" });
    const pages = within(within(sidebar).getByRole("navigation", { name: "Bölümler" }));
    expect(pages.getAllByRole("button").map((b) => b.textContent)).toEqual(["Takvim", "Sohbet"]);
    expect(within(sidebar).getByRole("region", { name: "Durum" })).toHaveTextContent(MAC_OFF.title);
    expect(within(sidebar).getByRole("button", { name: "Hesap" })).toBeInTheDocument();
    // Nothing of the full app.
    for (const name of ["Yeni sohbet", "Profil", "Medya", "Ara"]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
    expect(document.documentElement.dataset.webLayout).toBe("desktop");

    // The calendar: one row for the post on both platforms; the cancelled one is not listed.
    const list = await screen.findByRole("list", { name: MAC_OFF.scheduleTitle });
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent("Hasat sonrası toprak bakımı");
    expect(rows[0]).toHaveTextContent("Gituar · Instagram, Facebook");

    // Tarihi değiştir: every platform of the row moves, with the CSRF token.
    await userEvent.click(
      within(rows[0] as HTMLElement).getByRole("button", { name: "Tarihi değiştir" }),
    );
    const dialog = await screen.findByRole("dialog", { name: "Yeni yayın tarihi" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Kaydet" }));
    await waitFor(() =>
      expect(cloud.calls.filter((c) => c.method === "PATCH").map((c) => c.path)).toEqual([
        "/api/schedules/s1",
        "/api/schedules/s2",
      ]),
    );
    for (const call of cloud.calls.filter((c) => c.method === "PATCH")) {
      expect(call.headers.get("X-Studio-CSRF")).toBe(CSRF);
      expect(Date.parse((call.body as { scheduledAt: string }).scheduledAt)).toBeGreaterThan(
        Date.now(),
      );
    }

    // İptal et: asked first, then every platform of the row.
    const again = await screen.findByRole("list", { name: MAC_OFF.scheduleTitle });
    await userEvent.click(within(again).getByRole("button", { name: "İptal et" }));
    const confirm = await screen.findByRole("dialog", { name: "Yayın iptal edilsin mi?" });
    await userEvent.click(within(confirm).getByRole("button", { name: "Yayını iptal et" }));
    await waitFor(() =>
      expect(cloud.calls.filter((c) => c.path.endsWith("/cancel")).map((c) => c.path)).toEqual([
        "/api/schedules/s1/cancel",
        "/api/schedules/s2/cancel",
      ]),
    );

    // Nothing of the cloud's post lists or media was asked for.
    for (const call of cloud.calls) {
      expect(call.path).not.toMatch(/^\/api\/(contents|assets|plans|approvals)(\?|$)/);
    }
  });

  it("opens the one cloud chat: made with its title once, then found again by its kept id", async () => {
    stubScreen("desktop");
    const cloud = ownerCloud();
    renderWebApp(cloud.network as unknown as typeof fetch);
    await signIn("sahip@example.com");
    await userEvent.click(await screen.findByRole("button", { name: "Sohbet" }));
    await waitFor(() =>
      expect(cloud.calls.some((c) => c.path === "/api/conversations" && c.method === "POST")).toBe(
        true,
      ),
    );
    const made = cloud.calls.find((c) => c.path === "/api/conversations" && c.method === "POST");
    expect(made?.body).toEqual({ title: MAC_OFF_CHAT_TITLE });
    expect(made?.headers.get("X-Studio-CSRF")).toBe(CSRF);
    expect(await screen.findByRole("note")).toHaveTextContent(MAC_OFF.chatNote);
    await waitFor(() => expect(FakeSocket.find("/api/conversations/c9/stream")).toBeDefined());
    expect(localStorage.getItem(macOffConversationKey(window.location.host, USER_ID))).toBe("c9");
  });

  it("Hesap: the account and signing out of this browser", async () => {
    stubScreen("desktop");
    renderWebApp(ownerCloud().network as unknown as typeof fetch);
    await signIn("sahip@example.com");
    await userEvent.click(await screen.findByRole("button", { name: "Hesap" }));
    expect(await screen.findByRole("heading", { name: "Hesap" })).toBeInTheDocument();
    expect(screen.getByText("sahip@example.com")).toBeInTheDocument();
    expect(screen.getByText(MAC_OFF.accountFooter)).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Çıkış yap" }).length).toBeGreaterThan(0);
  });
});

describe("a phone: the iPhone's layout", () => {
  it("the owner gets the MacGate home, the drawer and the cloud surfaces", async () => {
    stubScreen("mobile");
    renderWebApp(ownerCloud().network as unknown as typeof fetch);
    await signIn("sahip@example.com");
    expect(await screen.findByRole("heading", { name: MAC_OFF.title })).toBeInTheDocument();
    expect(screen.getByText(MAC_OFF.message)).toBeInTheDocument();
    expect(document.documentElement.dataset.webLayout).toBe("mobile");
    const cloudSurfaces = screen.getByRole("region", { name: MAC_OFF.cloudHeader });
    expect(
      within(cloudSurfaces)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual([
      `${MAC_OFF.scheduleTitle}${MAC_OFF.scheduleDetail}`,
      `${MAC_OFF.chatTitle}${MAC_OFF.chatDetail}`,
    ]);

    // The drawer: the two cloud surfaces and "Durum"; no "Yeni sohbet".
    const toggle = screen.getByRole("button", { name: "Kenar çubuğunu aç" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(toggle);
    const drawer = screen.getByRole("complementary", { name: "Kenar çubuğu" });
    expect(drawer).toHaveAttribute("aria-hidden", "false");
    const rows = within(within(drawer).getByRole("navigation", { name: "Bölümler" }));
    expect(rows.getByRole("button", { name: MAC_OFF.scheduleTitle })).toBeInTheDocument();
    expect(rows.getByRole("button", { name: MAC_OFF.chatTitle })).toBeInTheDocument();
    expect(rows.getByText("Durum")).toBeInTheDocument();
    expect(within(drawer).queryByRole("button", { name: /Yeni sohbet/ })).toBeNull();

    // Yayın takvimi: the grouped list; a row's actions open the sheet.
    await userEvent.click(rows.getByRole("button", { name: MAC_OFF.scheduleTitle }));
    expect(drawer).toHaveAttribute("aria-hidden", "true");
    const list = await screen.findByRole("list", { name: MAC_OFF.scheduleTitle });
    await userEvent.click(
      within(list).getByRole("button", { name: "Hasat sonrası toprak bakımı: işlemler" }),
    );
    const sheet = screen.getByRole("dialog", { name: "Hasat sonrası toprak bakımı" });
    expect(within(sheet).getByRole("button", { name: "Tarihi değiştir" })).toBeInTheDocument();
    expect(within(sheet).getByRole("button", { name: "Yayını iptal et" })).toBeInTheDocument();
  });

  it("the customer gets the drawer with the iPhone's pages, Sonuçlar and Malzeme gönder", async () => {
    stubScreen("mobile");
    const cloud = fakeCloud("client", (c) => {
      const path = c.path.split("?")[0];
      if (path === "/api/client/brands") {
        return json(200, { items: [{ id: "b1", name: "Gituar", logoAssetId: null }] });
      }
      if (path === "/api/client/performance") {
        return json(200, {
          from: "2026-11-04T00:00:00.000Z",
          to: "2026-12-04T00:00:00.000Z",
          posts: 3,
          totals: { reach: 1200, views: null, likes: 80, comments: 4, saves: 2, shares: 1 },
          top: [],
        });
      }
      if (path === "/api/client/uploads") return json(200, page([]));
      return undefined;
    });
    const view = renderWebApp(cloud.network as unknown as typeof fetch);
    await signIn("musteri@example.com");
    await waitFor(() =>
      expect(view.container.querySelector('[data-surface="client-mobile"]')).not.toBeNull(),
    );
    await userEvent.click(screen.getByRole("button", { name: "Kenar çubuğunu aç" }));
    const drawer = screen.getByRole("complementary", { name: "Kenar çubuğu" });
    const nav = within(within(drawer).getByRole("navigation", { name: "Bölümler" }));
    for (const name of ["Profil", "Onay bekleyenler", "Takvim", "Sonuçlar", "Malzeme gönder"]) {
      expect(nav.getByRole("button", { name })).toBeInTheDocument();
    }
    expect(nav.getByText("Sohbetler")).toBeInTheDocument();
    expect(within(drawer).getByRole("button", { name: /Yeni sohbet/ })).toBeInTheDocument();
    expect(within(drawer).getByRole("button", { name: "Hesap" })).toBeInTheDocument();

    await userEvent.click(nav.getByRole("button", { name: "Sonuçlar" }));
    expect(await screen.findByText("1.200")).toBeInTheDocument();
    // A total no post reported.
    expect(screen.getByText("—")).toBeInTheDocument();
    expect(cloud.calls.some((c) => c.path.startsWith("/api/client/performance?"))).toBe(true);

    await userEvent.click(screen.getByRole("button", { name: "Kenar çubuğunu aç" }));
    await userEvent.click(nav.getByRole("button", { name: "Malzeme gönder" }));
    expect(await screen.findByText("Henüz bir şey gönderilmedi.")).toBeInTheDocument();

    // Only the customer's own routes.
    for (const call of cloud.calls) {
      expect(call.path, call.path).toMatch(/^\/api\/(auth|client)\//);
    }
  });
});

describe("an Admin on a phone: the app, as on the iPhone", () => {
  it("keeps the app (no Mac-off surface); the sidebar is a drawer over the page", async () => {
    stubScreen("mobile");
    const cloud = fakeCloud("member");
    renderWebApp(cloud.network as unknown as typeof fetch);
    await signIn("admin@example.com");
    // The app's top bar with the sidebar button; the sidebar starts closed, no right panel.
    const open = await screen.findByRole("button", { name: "Kenar çubuğu" });
    expect(screen.queryByRole("complementary", { name: "Kenar çubuğu" })).toBeNull();
    expect(screen.queryByText(MAC_OFF.title)).toBeNull();
    await userEvent.click(open);
    const sidebar = await screen.findByRole("complementary", { name: "Kenar çubuğu" });
    expect(within(sidebar).getByText("Yeni sohbet")).toBeInTheDocument();
    // Moving to a page closes the drawer.
    await userEvent.click(within(sidebar).getByText("Takvim"));
    await waitFor(() =>
      expect(screen.queryByRole("complementary", { name: "Kenar çubuğu" })).toBeNull(),
    );
    expect(useAppStore.getState().route.kind).toBe("calendar");
  });
});

describe("the customer's web app on a desktop", () => {
  it("keeps the Mac's sidebar, with Sonuçlar and Malzeme gönder added", async () => {
    stubScreen("desktop");
    const cloud = fakeCloud("client", (c) => {
      if (c.path.split("?")[0] === "/api/client/brands") {
        return json(200, { items: [{ id: "b1", name: "Gituar", logoAssetId: null }] });
      }
      return undefined;
    });
    renderWebApp(cloud.network as unknown as typeof fetch);
    await signIn("musteri@example.com");
    const sidebar = await screen.findByRole("complementary", { name: "Kenar çubuğu" });
    const nav = within(within(sidebar).getByRole("navigation", { name: "Bölümler" }));
    expect(nav.getAllByRole("button").map((b) => b.textContent)).toEqual([
      "Profil",
      "Onay bekleyenler",
      "Takvim",
      "Sonuçlar",
      "Malzeme gönder",
      "Sohbet",
      "Hesap",
    ]);
    expect(screen.queryByRole("button", { name: "Kenar çubuğunu aç" })).toBeNull();
  });
});

describe("the Mac app is unchanged", () => {
  it("never takes the phone layout nor the Mac-off surface outside the web app", () => {
    stubScreen("mobile");
    setBridge(undefined);
    expect(isWeb()).toBe(false);
    expect(currentWebLayout()).toBe("desktop");
    expect(showsMacOffSurface(isWeb(), "owner")).toBe(false);
    expect(showsMacOffSurface(true, "owner")).toBe(true);
    expect(showsMacOffSurface(true, "member")).toBe(false);
    expect(showsMacOffSurface(true, "client")).toBe(false);
    // The Mac's customer window keeps its five pages.
    expect(clientPages(false).map((p) => p.label)).toEqual([
      "Profil",
      "Onay bekleyenler",
      "Takvim",
      "Sohbet",
      "Hesap",
    ]);
  });
});

describe("the Mac-off model (the iPhone's StudioKit MacGate)", () => {
  const now = new Date(2026, 11, 4, 10, 0);

  it("groups a post's platforms at one time, drops cancelled, past and other states", () => {
    const at = (h: number, d = 4) => new Date(2026, 11, d, h, 0).toISOString();
    const rows = buildCloudScheduleRows(
      [
        schedule({ id: "a", platform: "facebook", scheduledAt: at(14) }),
        schedule({ id: "b", platform: "instagram", scheduledAt: at(14) }),
        schedule({ id: "c", contentId: "p2", scheduledAt: at(9, 5) }),
        schedule({ id: "d", contentId: "p3", scheduledAt: at(8) }),
        schedule({ id: "e", contentId: "p4", scheduledAt: at(15), status: "published" }),
        schedule({ id: "f", contentId: "p5", scheduledAt: at(16), cancelledAt: T }),
      ],
      new Map([
        ["p1", "  Hasat  "],
        ["p2", ""],
      ]),
      new Map([["b1", "Gituar"]]),
      now,
    );
    expect(rows.map((r) => [r.id, r.scheduleIds, r.title, r.platforms])).toEqual([
      ["a", ["a", "b"], "Hasat", ["facebook", "instagram"]],
      ["c", ["c"], "Adsız post", ["instagram"]],
    ]);
    expect(scheduleRowDetail(rows[0] as (typeof rows)[number], now)).toBe(
      "Bugün 14:00 · Gituar · Facebook, Instagram",
    );
  });

  it("says Bugün / Yarın / the day, and wants a new date at least a minute ahead", () => {
    expect(relativeDayTime(new Date(2026, 11, 4, 14, 5).toISOString(), now)).toBe("Bugün 14:05");
    expect(relativeDayTime(new Date(2026, 11, 5, 9, 30).toISOString(), now)).toBe("Yarın 09:30");
    expect(relativeDayTime(new Date(2026, 11, 8, 10, 0).toISOString(), now)).toBe("8 Ara 10:00");
    expect(isValidNewDate(new Date(now.getTime() + 30_000), now)).toBe(false);
    expect(isValidNewDate(new Date(now.getTime() + 120_000), now)).toBe(true);
  });

  it("picks the kept chat, else the newest active one with the title, never a customer's", () => {
    const a = conversation({
      id: "a",
      title: "Mac kapalı",
      lastActivityAt: "2026-12-01T10:00:00Z",
    });
    const b = conversation({
      id: "b",
      title: "Mac kapalı ",
      lastActivityAt: "2026-12-03T10:00:00Z",
    });
    const archived = conversation({ id: "x", title: "Mac kapalı", status: "archived" });
    const customer = conversation({ id: "y", title: "Mac kapalı", audience: "client" });
    const other = conversation({ id: "o", title: "Kasım" });
    expect(pickMacOffConversation([a, b, archived, customer, other], null)?.id).toBe("b");
    expect(pickMacOffConversation([a, b], "a")?.id).toBe("a");
    expect(pickMacOffConversation([a, b], "x")?.id).toBe("b");
    expect(pickMacOffConversation([other, archived, customer], null)).toBeNull();
  });

  it("opens on the gate on a phone and on the calendar on a desktop", () => {
    expect(initialOwnerPage("mobile")).toBe("home");
    expect(initialOwnerPage("desktop")).toBe("calendar");
  });
});
