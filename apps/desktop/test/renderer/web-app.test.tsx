// The web app (apps/web) end to end in the renderer: the real providers and AppRoot on the web
// platform (lib/web-platform.ts) over a fake cloud API at the HTTP level. An Admin's sign-in → the
// brand list → a post's detail (no canvas editor: the Mac-only note), the password asked again for
// a sensitive write, and the customer's own app. The owner's "Mac'e bağlı değil" surface and the
// phone layouts: web-surfaces.test.tsx.
import type { ApiClient, AuthMe, Brand, ContentVersion, WebSession } from "@studio/contract";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppRoot } from "../../src/renderer/components/shell/app-root.tsx";
import { LiveAccessProvider } from "../../src/renderer/features/access/use-access.tsx";
import { resetWebAccountsForTests } from "../../src/renderer/features/accounts/use-accounts.ts";
import { usePostsStore } from "../../src/renderer/features/posts/store.ts";
import { setAssetSource, useApi } from "../../src/renderer/lib/api.ts";
import { setBridge } from "../../src/renderer/lib/bridge.ts";
import { resetOAuthReturnForTests } from "../../src/renderer/lib/web-oauth-return.ts";
import { createWebPlatform } from "../../src/renderer/lib/web-platform.ts";
import { useAppStore } from "../../src/renderer/state/app-store.ts";
import { StudioProvider } from "../../src/renderer/state/studio.tsx";
import { brand, FakeSocket, page } from "./live-harness.tsx";
import { contentFor, hashedVersion, summary, T } from "./post-fixtures.ts";

const ORIGIN = window.location.origin;
const CSRF = "w".repeat(43);
const PASSWORD = "dogru-parola-123";

type Role = "owner" | "member" | "client";

const EMAIL: Record<Role, string> = {
  owner: "sahip@example.com",
  member: "admin@example.com",
  client: "musteri@example.com",
};
const NAME: Record<Role, string> = { owner: "Sahip", member: "Admin", client: "Müşteri" };

function user(role: Role, brandIds: string[] = []) {
  return {
    id: "00000000-0000-7000-8000-0000000000aa",
    tenantId: "00000000-0000-7000-8000-000000000001",
    email: EMAIL[role],
    name: NAME[role],
    role,
    status: "active" as const,
    brandIds,
    createdAt: T,
    updatedAt: T,
  };
}

function session(role: Role, brandIds: string[] = []): WebSession {
  return { csrfToken: CSRF, expiresAt: "2027-01-03T10:00:00.000Z", user: user(role, brandIds) };
}

function me(role: Role, brands: Brand[]): AuthMe {
  return {
    user: user(role, role === "owner" ? [] : brands.map((b) => b.id)),
    session: {
      id: "00000000-0000-7000-8000-0000000000bb",
      deviceName: "Chrome",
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
            capabilities: [
              "owner.settings",
              "brands.create",
              "studio",
              "users.manage",
              "brand.clients.manage",
              "brand.admins.manage",
              "brand.spend.read",
              "brand.spend.cap",
            ],
          }
        : role === "member"
          ? {
              role,
              roleLabel: "Admin",
              allBrands: false,
              brands: brands.map((b) => ({ id: b.id, name: b.name })),
              capabilities: ["studio", "brand.clients.manage", "brand.spend.read"],
            }
          : {
              role,
              roleLabel: "Müşteri",
              allBrands: false,
              brands: brands.map((b) => ({ id: b.id, name: b.name })),
              capabilities: ["client"],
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
const unauthorized = () => json(401, { error: { code: "unauthorized", message: "Oturum yok." } });

/**
 * A cloud API with one account behind the web routes: signed out until the page signs in (the
 * "cookie" is this closure's flag; the page never sees a token).
 */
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
      const body = call.body as { password?: string };
      if (body.password !== PASSWORD) {
        return json(401, {
          error: { code: "unauthorized", message: "E-posta ya da parola hatalı." },
        });
      }
      signedIn = true;
      return json(200, session(role, role === "owner" ? [] : ["b1"]));
    }
    if (!signedIn) return unauthorized();
    if (path === "/api/auth/web/session") return json(200, session(role));
    if (path === "/api/auth/me") return json(200, me(role, [gituar]));
    const own = extra(call);
    if (own) return own;
    if (path === "/api/brands") return json(200, page([gituar]));
    if (path === "/api/brands/b1") return json(200, gituar);
    return call.method === "GET" ? json(200, page([])) : json(200, {});
  });
  return { network, calls, gituar };
}

/** The app's own API client (to make a request the way any view would). */
let appApi: ApiClient | null = null;
function GrabApi() {
  appApi = useApi();
  return null;
}

function renderWebApp(network: typeof fetch) {
  FakeSocket.all = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  const web = createWebPlatform({ origin: ORIGIN, fetch: network, storage: null });
  // As apps/web installs it: every request of the renderer goes through the CSRF-aware fetch.
  vi.stubGlobal("fetch", web.fetch);
  setBridge(web.bridge);
  void web.start();
  const view = render(
    <StudioProvider>
      <LiveAccessProvider>
        <AppRoot />
        <GrabApi />
      </LiveAccessProvider>
    </StudioProvider>,
  );
  return { web, view };
}

async function signIn(email: string) {
  await screen.findByRole("heading", { name: "Studio" });
  await userEvent.type(screen.getByLabelText("Kullanıcı adı"), email);
  await userEvent.type(screen.getByLabelText("Şifre"), PASSWORD);
  await userEvent.click(screen.getByRole("button", { name: "Giriş Yap" }));
}

beforeEach(() => {
  useAppStore.getState().navigate({ kind: "new" }, { replace: true });
  usePostsStore.getState().close();
});

afterEach(() => {
  resetOAuthReturnForTests();
  resetWebAccountsForTests();
  useAppStore.getState().setSettingsOpen(false);
  window.history.replaceState(null, "", "/");
  usePostsStore.getState().close();
  setAssetSource("owner");
  setBridge(undefined);
  vi.unstubAllGlobals();
  FakeSocket.all = [];
});

describe("web app: sign-in → brands → post detail", () => {
  it("runs an Admin's app on the cookie session, with the CSRF token on writes", async () => {
    let version: ContentVersion | null = null;
    let approvedWith: { hash?: string; csrf: string | null } | null = null;
    const cloud = fakeCloud("member", (c) => {
      if (!version) return undefined;
      const content = contentFor(version, { brandId: "b1" });
      const path = c.path.split("?")[0];
      if (path === "/api/contents/p1" && c.method === "GET") return json(200, content);
      if (path === "/api/contents/p1/versions") return json(200, page([summary(version)]));
      if (path === `/api/contents/p1/versions/${version.version}`) return json(200, version);
      // The version's checks passed (approving reads them: E7).
      if (path === "/api/contents/p1/checks") {
        return json(
          200,
          page([
            {
              id: "run1",
              contentId: "p1",
              brandId: "b1",
              version: version.version,
              versionId: version.id,
              trigger: "render",
              jobId: null,
              strictness: "standard",
              summary: { pass: 1, warn: 0, fail: 0, fixed: 0, skipped: 0 },
              blocking: 0,
              results: [],
              model: null,
              fromVersion: null,
              fixedVersion: null,
              note: "",
              createdAt: version.createdAt,
            },
          ]),
        );
      }
      if (path === "/api/contents/p1/approve") {
        approvedWith = {
          hash: (c.body as { hash?: string }).hash,
          csrf: c.headers.get("X-Studio-CSRF"),
        };
        return json(200, {
          ...content,
          status: "approved",
          approval: { versionId: version.id, contentHash: version.contentHash, approvedAt: T },
        });
      }
      return undefined;
    });
    version = await hashedVersion("p1", 1);
    renderWebApp(cloud.network as unknown as typeof fetch);

    // 1. Signed out: the sign-in screen, the web's words, no "sign out of this Mac".
    expect(await screen.findByText("Hesabına giriş yap")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Bu Mac'ten çıkış yap" })).toBeNull();
    await signIn("admin@example.com");
    const login = cloud.calls.find((c) => c.path === "/api/auth/web/login");
    expect(login?.body).toMatchObject({
      identifier: "admin@example.com",
      email: "admin@example.com",
      platform: "web",
    });

    // 2. Signed in: the app; the live job stream on this origin (cookie, no token in the URL).
    await waitFor(() => expect(screen.queryByText("Hesabına giriş yap")).toBeNull());
    await waitFor(() => expect(FakeSocket.find("/api/jobs/stream")).toBeDefined());
    const socket = FakeSocket.find("/api/jobs/stream");
    expect(socket?.url.startsWith(ORIGIN.replace(/^http/, "ws"))).toBe(true);
    expect(socket?.url).not.toMatch(/sus_|token=/);

    // 3. The brand list.
    act(() => useAppStore.getState().navigate({ kind: "brands" }));
    expect(await screen.findByText("Gituar")).toBeInTheDocument();

    // 4. A post's detail: the rendered slide, the caption, Onayla; no canvas editor.
    act(() => usePostsStore.getState().open("p1"));
    expect(
      await screen.findByRole("heading", { name: "Hasat sonrası toprak bakımı" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Hasat bitti ama iş bitmedi.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Düzenle" })).toBeNull();
    const detail = screen.getByRole("dialog", { name: /Açık post/ });
    await userEvent.click(within(detail).getByRole("radio", { name: "Düzenle" }));
    expect(within(detail).getByRole("note")).toHaveTextContent("Bu özellik Mac uygulamasında.");

    // 5. Approving is a write: it carries the page's CSRF token (never a bearer).
    await userEvent.click(within(detail).getByRole("radio", { name: "Post" }));
    const approve = await within(detail).findByRole("button", { name: "Onayla" });
    await waitFor(() => expect(approve).toBeEnabled());
    await userEvent.click(approve);
    await waitFor(() => expect(approvedWith).not.toBeNull());
    expect(approvedWith).toEqual({ hash: version.contentHash, csrf: CSRF });
    for (const call of cloud.calls) {
      expect(call.headers.get("authorization")).toBeNull();
      if (call.method === "GET") expect(call.headers.get("X-Studio-CSRF")).toBeNull();
    }
  });

  it("a wrong password stays on the sign-in screen with the server's message", async () => {
    const cloud = fakeCloud("owner");
    renderWebApp(cloud.network as unknown as typeof fetch);
    await screen.findByRole("heading", { name: "Studio" });
    await userEvent.type(screen.getByLabelText("Kullanıcı adı"), "sahip@example.com");
    await userEvent.type(screen.getByLabelText("Şifre"), "yanlis-parola-1");
    await userEvent.click(screen.getByRole("button", { name: "Giriş Yap" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("E-posta ya da parola hatalı.");
    expect(screen.getByText("Hesabına giriş yap")).toBeInTheDocument();
  });
});

describe("web app: the password again (step-up)", () => {
  it("a sensitive write asks for the password, checks it with the CSRF token, then goes again", async () => {
    let checked = false;
    const reauths: Call[] = [];
    const cloud = fakeCloud("owner", (c) => {
      const path = c.path.split("?")[0];
      if (path === "/api/auth/reauth") {
        reauths.push(c);
        checked = true;
        return json(200, { reauthenticatedAt: T, validUntil: T });
      }
      if (path === "/api/brands" && c.method === "POST") {
        return checked
          ? json(201, brand("b2", "Yeni Marka"))
          : json(403, { error: { code: "reauth_required", message: "Parolanı gir." } });
      }
      return undefined;
    });
    renderWebApp(cloud.network as unknown as typeof fetch);
    await signIn("sahip@example.com");
    await waitFor(() => expect(screen.queryByText("Hesabına giriş yap")).toBeNull());
    const api = appApi;
    if (!api) throw new Error("no API client");
    const created = api.brands.create({ name: "Yeni Marka", slug: "yeni-marka" });
    const dialog = await screen.findByRole("dialog", { name: "Parolanı tekrar gir" });
    await userEvent.type(within(dialog).getByLabelText("Parola"), PASSWORD);
    await userEvent.click(within(dialog).getByRole("button", { name: "Onayla" }));
    expect((await created).id).toBe("b2");
    expect(reauths).toHaveLength(1);
    expect(reauths[0]?.body).toEqual({ password: PASSWORD });
    expect(reauths[0]?.headers.get("X-Studio-CSRF")).toBe(CSRF);
    const writes = cloud.calls.filter((c) => c.path === "/api/brands" && c.method === "POST");
    expect(writes).toHaveLength(2);
    for (const write of writes) expect(write.headers.get("X-Studio-CSRF")).toBe(CSRF);
  });
});

describe("web app: the customer's view", () => {
  it("a customer signs in to the customer app and reaches only /api/auth and /api/client", async () => {
    const cloud = fakeCloud("client", (c) => {
      const path = c.path.split("?")[0];
      if (path === "/api/client/brands") {
        return json(200, { items: [{ id: "b1", name: "Gituar", logoAssetId: null }] });
      }
      if (path === "/api/client/me") {
        return json(200, { name: "Müşteri", email: "musteri@example.com", brands: [] });
      }
      return undefined;
    });
    renderWebApp(cloud.network as unknown as typeof fetch);
    await signIn("musteri@example.com");
    // The customer's own app (features/client), not the owner's shell.
    expect(await screen.findByRole("complementary", { name: "Kenar çubuğu" })).toBeInTheDocument();
    expect(await screen.findByText("Onay bekleyenler")).toBeInTheDocument();
    await waitFor(() =>
      expect(cloud.calls.some((c) => c.path.startsWith("/api/client/"))).toBe(true),
    );
    // Nothing of the owner's surface was asked for, and no job stream was opened.
    const reached = cloud.calls.map((c) => c.path.split("?")[0] ?? "");
    for (const path of reached) {
      expect(path, path).toMatch(/^\/api\/(auth|client)\//);
    }
    expect(FakeSocket.find("/api/jobs/stream")).toBeUndefined();
    expect(screen.queryByRole("button", { name: "Yeni sohbet" })).toBeNull();
  });
});

describe("web app: back from Facebook Login (/oauth-done)", () => {
  const FLOW = "0193a5b2-7c1d-7e2f-8a3b-4c5d6e7f8a9b";
  const readyFlow = {
    id: FLOW,
    platform: "meta",
    brandId: "b1",
    status: "ready",
    expiresAt: "2027-01-03T10:00:00.000Z",
    pages: [
      {
        pageId: "p1",
        pageName: "Gituar",
        canPublish: true,
        tasks: ["CREATE_CONTENT"],
        instagram: { igUserId: "ig1", username: "gituar" },
      },
    ],
    missingScopes: ["instagram_manage_comments"],
    longLived: true,
    connectedAccounts: [],
    error: null,
  };

  it("shows the result read from the API, then the Page picker in Hesaplar", async () => {
    let confirmed: { body: unknown; csrf: string | null } | null = null;
    const cloud = fakeCloud("member", (c) => {
      const path = c.path.split("?")[0];
      if (path === `/api/social-accounts/oauth/${FLOW}` && c.method === "GET") {
        return json(200, readyFlow);
      }
      if (path === "/api/social-accounts/oauth/config") {
        return json(200, {
          meta: { appId: "1688", secretConfigured: true },
          linkedin: { clientId: null, secretConfigured: false },
        });
      }
      if (path === `/api/social-accounts/oauth/${FLOW}/confirm`) {
        confirmed = { body: c.body, csrf: c.headers.get("X-Studio-CSRF") };
        return json(200, {
          ...readyFlow,
          status: "connected",
          pages: [],
          connectedAccounts: [
            {
              id: "a1",
              brandId: "b1",
              platform: "instagram",
              handle: "@gituar",
              externalId: "ig1",
              status: "connected",
              createdAt: T,
              updatedAt: T,
            },
          ],
        });
      }
      return undefined;
    });
    // The API's 303: only the flow's id and a status word in the address.
    window.history.replaceState(null, "", `/oauth-done?flow=${FLOW}&status=ready`);
    renderWebApp(cloud.network as unknown as typeof fetch);
    await signIn("admin@example.com");
    // The address is clean (apps/web reads it before anything else: installWebPlatform).
    expect(window.location.pathname).toBe("/");
    expect(window.location.search).toBe("");

    // (The app's providers settle on the new session first; the screen may mount twice.)
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: "Facebook girişi tamamlandı" })).toBeVisible(),
    );
    expect(screen.getByText(/1 Sayfa bulundu/)).toBeInTheDocument();
    const missing = screen.getByRole("region", { name: "Verilmeyen izinler" });
    expect(missing).toHaveTextContent("Instagram yorumlarını yönetme");
    // Read from the API with the cookie session: no token anywhere in the requests.
    const read = cloud.calls.find((c) => c.path === `/api/social-accounts/oauth/${FLOW}`);
    expect(read?.method).toBe("GET");

    await userEvent.click(screen.getByRole("button", { name: "Hesapları seç" }));
    expect(
      await screen.findByRole("heading", { name: "Gituar için bağlanacak hesapları seç" }),
    ).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /Seçilenleri bağla/ }));
    await waitFor(() => expect(confirmed).not.toBeNull());
    expect(confirmed).toEqual({
      body: { selections: [{ pageId: "p1", facebook: true, instagram: true }] },
      csrf: CSRF,
    });
    expect(await screen.findByText("Bağlandı: Instagram · @gituar.")).toBeInTheDocument();
    for (const call of cloud.calls) {
      expect(call.headers.get("authorization")).toBeNull();
      expect(call.path).not.toMatch(/code=|access_token|secret/i);
    }
  });

  it("a flow it cannot read says so and goes back to Hesaplar", async () => {
    const cloud = fakeCloud("member", (c) => {
      if (c.path.startsWith("/api/social-accounts/oauth/")) {
        return json(404, { error: { code: "not_found", message: "connect flow not found" } });
      }
      return undefined;
    });
    window.history.replaceState(null, "", `/oauth-done?flow=${FLOW}&status=failed`);
    renderWebApp(cloud.network as unknown as typeof fetch);
    await signIn("admin@example.com");
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: "Bağlantı tamamlanamadı" })).toBeVisible(),
    );
    await userEvent.click(screen.getByRole("button", { name: "Hesaplara dön" }));
    await waitFor(() => expect(useAppStore.getState().settingsOpen).toBe(true));
  });
});
