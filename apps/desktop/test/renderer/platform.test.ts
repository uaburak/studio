// The platform layer (lib/platform.ts) and its two real implementations: the Mac app's bridge
// (`window.studio` from the preload) and the web app's (lib/web-platform.ts: cookie session,
// CSRF token in memory only, cloud mode without a main process).
import { WEB_CSRF_HEADER, type WebSession } from "@studio/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridge, createFallbackBridge, setBridge } from "../../src/renderer/lib/bridge.ts";
import { cloudLoginNote } from "../../src/renderer/lib/cloud-mode.ts";
import { isWeb, MAC_ONLY, platform, platformKind } from "../../src/renderer/lib/platform.ts";
import { takeInviteFromLocation } from "../../src/renderer/lib/web-invite.ts";
import {
  browserName,
  createWebPlatform,
  csrfFetch,
  WEB_SETTINGS_KEY,
} from "../../src/renderer/lib/web-platform.ts";
import type { HostSnapshot, StudioBridge } from "../../src/shared/ipc.ts";

const ORIGIN = "https://app.studio.test";
const CSRF = "c".repeat(43);
const CSRF2 = "d".repeat(43);
const T = "2026-12-04T10:00:00.000Z";
const INVITE = `sui_${"i".repeat(43)}`;

function user(role: "owner" | "member" | "client" = "owner") {
  return {
    id: "00000000-0000-7000-8000-000000000011",
    tenantId: "00000000-0000-7000-8000-000000000001",
    email: "sahip@example.com",
    name: "Sahip",
    role,
    status: "active" as const,
    brandIds: [],
    createdAt: T,
    updatedAt: T,
  };
}

function webSession(csrfToken = CSRF, role: "owner" | "client" = "owner"): WebSession {
  return { csrfToken, expiresAt: "2027-01-03T10:00:00.000Z", user: user(role) };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
const unauthorized = () => json(401, { error: { code: "unauthorized", message: "yok" } });

/** localStorage-shaped memory (records every write, to prove no secret is stored). */
function memoryStorage() {
  const items = new Map<string, string>();
  return {
    items,
    getItem: (k: string) => items.get(k) ?? null,
    setItem: (k: string, v: string) => void items.set(k, v),
    removeItem: (k: string) => void items.delete(k),
    clear: () => items.clear(),
    key: (i: number) => [...items.keys()][i] ?? null,
    get length() {
      return items.size;
    },
  } as Storage & { items: Map<string, string> };
}

interface Call {
  method: string;
  path: string;
  headers: Headers;
  body: unknown;
}

/** A fake cloud API at the HTTP level (what the browser's fetch would reach). */
function fakeNetwork(route: (call: Call) => Response | undefined) {
  const calls: Call[] = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input), ORIGIN);
    const call: Call = {
      method: (init?.method ?? "GET").toUpperCase(),
      path: url.pathname,
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    return route(call) ?? json(404, { error: { code: "not_found", message: call.path } });
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, calls };
}

afterEach(() => {
  setBridge(undefined);
  delete (window as { studio?: StudioBridge }).studio;
  delete document.documentElement.dataset.theme;
  vi.unstubAllGlobals();
});

// --- the Mac app's implementation ---------------------------------------------------------------

describe("platform: the Mac app (Electron)", () => {
  it("uses the preload's bridge and keeps every Mac part", () => {
    const studio = { ...createFallbackBridge(), platform: "darwin" } as StudioBridge;
    (window as { studio?: StudioBridge }).studio = studio;
    setBridge(undefined);
    expect(bridge()).toBe(studio);
    expect(platformKind()).toBe("electron");
    expect(platform()).toEqual({ kind: "electron", mac: true, canvasEditor: true });
    expect(isWeb()).toBe(false);
    // The Mac's own words stay as they were.
    expect(cloudLoginNote("claude auth login")).toMatch(/^Bulut kipinde bu giriş buradan/);
  });

  it("the plain browser stand-in (gallery, tests) keeps today's views", () => {
    setBridge(createFallbackBridge());
    expect(platform()).toEqual({ kind: "browser", mac: true, canvasEditor: true });
  });
});

// --- the web app's implementation ---------------------------------------------------------------

describe("platform: the web app", () => {
  let storage: ReturnType<typeof memoryStorage>;
  beforeEach(() => {
    storage = memoryStorage();
  });

  it("is a web platform without the Mac's parts", () => {
    const net = fakeNetwork(() => unauthorized());
    const web = createWebPlatform({ origin: ORIGIN, fetch: net.fetch, storage });
    setBridge(web.bridge);
    expect(platform()).toEqual({ kind: "web", mac: false, canvasEditor: false });
    const b = web.bridge;
    for (const part of [
      b.accounts,
      b.system,
      b.fonts,
      b.drafts,
      b.postFiles,
      b.packaging,
      b.wecraFiles,
      b.lifecycle,
      b.canvasRunner,
    ]) {
      expect(part).toBeUndefined();
    }
    expect(cloudLoginNote("claude auth login")).toContain(MAC_ONLY);
  });

  it("starts signed out when the cookie has no session (no polling afterwards)", async () => {
    const net = fakeNetwork(() => unauthorized());
    const web = createWebPlatform({ origin: ORIGIN, fetch: net.fetch, storage });
    const seen: HostSnapshot[] = [];
    web.bridge.host.onChange((s) => seen.push(s));
    expect((await web.bridge.host.get()).cloud?.state).toBe("connecting");
    await web.start();
    const host = await web.bridge.host.get();
    expect(host.cloud).toMatchObject({ url: ORIGIN, state: "auth_required", email: "" });
    expect(host.status.kind).toBe("attached");
    expect(seen.at(-1)?.cloud?.state).toBe("auth_required");
    expect(net.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /api/auth/web/session"]);
    expect(web.csrfToken()).toBeNull();
  });

  it("signs in through the cookie route: the role, the CSRF token in memory, nothing stored", async () => {
    let signedIn = false;
    const net = fakeNetwork((c) => {
      if (c.path === "/api/auth/web/session") {
        return signedIn ? json(200, webSession()) : unauthorized();
      }
      if (c.path === "/api/auth/web/login") {
        signedIn = true;
        return json(200, webSession(CSRF, "client"));
      }
      return undefined;
    });
    const web = createWebPlatform({
      origin: ORIGIN,
      fetch: net.fetch,
      storage,
      userAgent: "Mozilla/5.0 (Macintosh) AppleWebKit Version/19 Safari/605",
    });
    await web.start();
    const result = await web.bridge.cloud?.login({
      url: "ignored",
      identifier: " sahip@example.com ",
      password: "dogru-parola-123",
    });
    expect(result).toEqual({ ok: true, message: "Giriş yapıldı.", role: "client" });
    const login = net.calls.find((c) => c.path === "/api/auth/web/login");
    // An e-mail goes as `identifier` and, for a cloud from before usernames, as `email` too.
    expect(login?.body).toEqual({
      identifier: "sahip@example.com",
      email: "sahip@example.com",
      password: "dogru-parola-123",
      deviceName: "Safari",
      platform: "web",
    });
    // No CSRF token before a session exists.
    expect(login?.headers.get(WEB_CSRF_HEADER)).toBeNull();
    expect((await web.bridge.host.get()).cloud).toMatchObject({
      state: "connected",
      role: "client",
      email: "sahip@example.com",
    });
    expect(web.csrfToken()).toBe(CSRF);
    // A username goes as `identifier` only.
    await web.bridge.cloud?.login({ url: "", identifier: " Burak1 ", password: "1234567s" });
    const byName = net.calls.filter((c) => c.path === "/api/auth/web/login").at(-1);
    expect(byName?.body).toEqual({
      identifier: "Burak1",
      password: "1234567s",
      deviceName: "Safari",
      platform: "web",
    });
    // Nothing about the session in storage (only plain settings, if any).
    for (const value of storage.items.values()) {
      expect(value).not.toContain(CSRF);
      expect(value).not.toContain("sus_");
    }
    expect((await web.bridge.cloud?.view())?.signedIn).toBe(true);
  });

  it("says why a sign-in failed, in Turkish", async () => {
    const net = fakeNetwork((c) =>
      c.path === "/api/auth/web/login"
        ? json(401, {
            error: { code: "unauthorized", message: "Kullanıcı adı ya da parola hatalı." },
          })
        : unauthorized(),
    );
    const web = createWebPlatform({ origin: ORIGIN, fetch: net.fetch, storage });
    const wrong = await web.bridge.cloud?.login({ url: "", identifier: "Burak1", password: "x" });
    expect(wrong).toEqual({ ok: false, message: "Kullanıcı adı ya da parola hatalı." });
    const limited = createWebPlatform({
      origin: ORIGIN,
      fetch: fakeNetwork(() => json(429, { error: { code: "rate_limited", message: "x" } })).fetch,
      storage,
    });
    expect(
      (await limited.bridge.cloud?.login({ url: "", identifier: "a@b.co", password: "x" }))
        ?.message,
    ).toMatch(/Çok fazla deneme/);
    const offline = createWebPlatform({
      origin: ORIGIN,
      fetch: (async () => {
        throw new TypeError("Failed to fetch");
      }) as unknown as typeof fetch,
      storage,
    });
    await offline.start();
    expect((await offline.bridge.host.get()).cloud).toMatchObject({
      state: "unreachable",
      detail: "Studio sunucusuna ulaşılamadı.",
    });
  });

  it("signs out: the session ends on the server (with the CSRF token), the route is forgotten", async () => {
    const net = fakeNetwork((c) => {
      if (c.path === "/api/auth/web/session") return json(200, webSession());
      if (c.path === "/api/auth/web/logout") return new Response(null, { status: 204 });
      return undefined;
    });
    const reload = vi.fn();
    const web = createWebPlatform({ origin: ORIGIN, fetch: net.fetch, storage, reload });
    await web.start();
    await web.bridge.settings.update({ session: { route: "c:abc", currentBrandId: "b1" } });
    const out = await web.bridge.cloud?.logout();
    expect(out?.ok).toBe(true);
    const logout = net.calls.find((c) => c.path === "/api/auth/web/logout");
    expect(logout?.method).toBe("POST");
    expect(logout?.headers.get(WEB_CSRF_HEADER)).toBe(CSRF);
    expect((await web.bridge.host.get()).cloud?.state).toBe("auth_required");
    expect(web.csrfToken()).toBeNull();
    const saved = JSON.parse(storage.getItem(WEB_SETTINGS_KEY) ?? "{}");
    expect(saved.session).toMatchObject({ route: "new", currentBrandId: null });
    await web.bridge.cloud?.relaunch();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("checks the session again only when a request lost it", async () => {
    let live = true;
    const net = fakeNetwork((c) =>
      c.path === "/api/auth/web/session"
        ? live
          ? json(200, webSession())
          : unauthorized()
        : undefined,
    );
    const web = createWebPlatform({ origin: ORIGIN, fetch: net.fetch, storage });
    await web.start();
    live = false;
    web.bridge.cloud?.sessionLost();
    await vi.waitFor(async () =>
      expect((await web.bridge.host.get()).cloud?.state).toBe("auth_required"),
    );
    expect(net.calls.filter((c) => c.path === "/api/auth/web/session")).toHaveLength(2);
  });

  it("reads an invite from a pasted link and accepts it into a cookie session", async () => {
    const net = fakeNetwork((c) => {
      if (c.path === "/api/auth/invites/inspect") {
        return json(200, { valid: true, name: "Müşteri", email: "m***@example.com", expiresAt: T });
      }
      if (c.path === "/api/auth/web/invites/accept") return json(200, webSession(CSRF, "client"));
      return unauthorized();
    });
    const web = createWebPlatform({ origin: ORIGIN, fetch: net.fetch, storage });
    const cloud = web.bridge.cloud;
    expect(await cloud?.inspectInvite?.({ url: "", code: "merhaba" })).toMatchObject({ ok: false });
    const inspected = await cloud?.inspectInvite?.({
      url: "",
      code: `https://app.studio.test/davet#${INVITE}`,
    });
    expect(inspected).toEqual({
      ok: true,
      name: "Müşteri",
      email: "m***@example.com",
      expiresAt: T,
    });
    expect(net.calls.find((c) => c.path === "/api/auth/invites/inspect")?.body).toEqual({
      token: INVITE,
    });
    const accepted = await cloud?.acceptInvite?.({
      url: "",
      code: INVITE,
      password: "yeni-parola-123",
    });
    expect(accepted).toMatchObject({ ok: true, role: "client" });
    expect(net.calls.find((c) => c.path === "/api/auth/web/invites/accept")?.body).toMatchObject({
      token: INVITE,
      platform: "web",
    });
    expect(web.csrfToken()).toBe(CSRF);
  });

  it("keeps the settings in this browser and applies the theme", async () => {
    const net = fakeNetwork(() => unauthorized());
    const first = createWebPlatform({ origin: ORIGIN, fetch: net.fetch, storage });
    await first.bridge.settings.update({ appearance: "dark", session: { sidebarWidth: 300 } });
    expect(document.documentElement.dataset.theme).toBe("dark");
    const again = createWebPlatform({ origin: ORIGIN, fetch: net.fetch, storage });
    const settings = await again.bridge.settings.get();
    expect(settings.appearance).toBe("dark");
    expect(settings.session.sidebarWidth).toBe(300);
    // The Mac's first-run guide is not the web app's.
    expect(settings.onboarding.completed).toBe(true);
    await again.bridge.settings.update({ appearance: "system" });
    expect(document.documentElement.dataset.theme).toBeUndefined();
  });

  it("opens only web links, and has no window chrome", async () => {
    const opened: string[] = [];
    const web = createWebPlatform({
      origin: ORIGIN,
      fetch: fakeNetwork(() => unauthorized()).fetch,
      storage,
      openWindow: (url) => opened.push(url),
    });
    await web.bridge.openExternal("https://www.instagram.com/p/x");
    await web.bridge.openExternal("javascript:alert(1)");
    await web.bridge.openExternal("file:///etc/passwd");
    expect(opened).toEqual(["https://www.instagram.com/p/x"]);
    const states: unknown[] = [];
    const off = web.bridge.onWindowState((s) => states.push(s));
    off();
    expect(states[0]).toMatchObject({ fullScreen: true });
  });

  it("names the browser of the session", () => {
    expect(browserName("Mozilla/5.0 Chrome/140 Safari/537.36")).toBe("Chrome");
    expect(browserName("Mozilla/5.0 Chrome/140 Safari/537.36 Edg/140")).toBe("Edge");
    expect(browserName("Mozilla/5.0 Gecko/20100101 Firefox/150")).toBe("Firefox");
    expect(browserName("Mozilla/5.0 Version/19 Safari/605.1.15")).toBe("Safari");
    expect(browserName("")).toBe("Tarayıcı");
  });

  it("takes an invite out of the address bar", () => {
    window.history.replaceState(null, "", `/davet#${INVITE}`);
    expect(takeInviteFromLocation()).toBe(INVITE);
    expect(window.location.hash).toBe("");
    expect(window.location.pathname).toBe("/davet");
    expect(takeInviteFromLocation()).toBeNull();
    window.history.replaceState(null, "", "/");
  });
});

describe("csrfFetch", () => {
  function setup(responses: Response[] = []) {
    const base = vi.fn(async () => responses.shift() ?? json(200, {}));
    let token: string | null = CSRF;
    const refresh = vi.fn(async () => {
      token = CSRF2;
      return token;
    });
    const f = csrfFetch(base as unknown as typeof fetch, {
      origin: ORIGIN,
      token: () => token,
      refresh,
    });
    const header = (i: number) =>
      new Headers((base.mock.calls[i] as unknown as [unknown, RequestInit])[1]?.headers).get(
        WEB_CSRF_HEADER,
      );
    return { f, base, refresh, header };
  }

  it("adds the token to this origin's unsafe /api/ requests only", async () => {
    const { f, header } = setup();
    await f("/api/brands", { method: "POST", body: "{}" });
    await f(`${ORIGIN}/api/contents/p1`, { method: "PATCH" });
    await f("/api/brands/x", { method: "delete" });
    await f("/api/brands");
    await f("/api/assets/a/content", { method: "GET" });
    await f("https://evil.example/api/brands", { method: "POST" });
    await f("/index.html", { method: "POST" });
    expect([0, 1, 2].map(header)).toEqual([CSRF, CSRF, CSRF]);
    expect([3, 4, 5, 6].map(header)).toEqual([null, null, null, null]);
  });

  it("reads a fresh token once when the server says it is stale, then sends again", async () => {
    const stale = json(
      403,
      { error: { code: "forbidden", message: "x" } },
      {
        [WEB_CSRF_HEADER]: "invalid",
      },
    );
    const { f, base, refresh, header } = setup([stale, json(201, { ok: true })]);
    const res = await f("/api/brands", { method: "POST", body: JSON.stringify({ a: 1 }) });
    expect(res.status).toBe(201);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(base).toHaveBeenCalledTimes(2);
    expect(header(0)).toBe(CSRF);
    expect(header(1)).toBe(CSRF2);
  });

  it("does not retry other 403s", async () => {
    const plain = json(403, { error: { code: "forbidden", message: "rol" } });
    const { f, base, refresh } = setup([plain]);
    expect((await f("/api/users", { method: "POST" })).status).toBe(403);
    expect(refresh).not.toHaveBeenCalled();
    expect(base).toHaveBeenCalledTimes(1);
  });
});
