// Cloud mode on the Mac (shared/cloud-ipc.ts): the mode choice, signing in / out (the session and
// this Mac's worker keys), the link's state, the bearer that only the cloud origin gets, the CSP,
// the protocol's forwarding, step-up (`reauth_required`), and the host running only the worker.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ net: { fetch: vi.fn() }, protocol: { handle: vi.fn() } }));

const { createAccountsApi } = await import("../../src/main/accounts/api.ts");
const { MemorySecretStore } = await import("../../src/main/accounts/secrets.ts");
const { ActivityNotices } = await import("../../src/main/activity-notices.ts");
const { CloudAccount, inviteTokenFrom } = await import("../../src/main/cloud/account.ts");
const { CloudLink } = await import("../../src/main/cloud/link.ts");
const { writeCloudMarker } = await import("../../src/main/cloud/marker.ts");
const { ReauthBroker, withReauth } = await import("../../src/main/cloud/reauth.ts");
const { apiAuthHeaders, apiHttpUrl, apiWsUrl } = await import("../../src/main/cloud/target.ts");
const { cloudTargetUrl, needsCloudAuth, normalizeCloudUrl, widenCsp, widenPolicy } = await import(
  "../../src/main/cloud/url.ts"
);
const { buildSpecs, LocalHost } = await import("../../src/main/host/local-host.ts");
const { CLOUD_WATCHDOG_POLICY, HealthWatchdog } = await import("../../src/main/host/watchdog.ts");
const { forwardToCloud } = await import("../../src/main/protocol.ts");

import type { HostConfiguration, HostDeps } from "../../src/main/host/local-host.ts";
import type { ProcessLauncher, ProcessSpec, RunningProcess } from "../../src/main/host/process.ts";
import type { ProbeResult, WatchedService } from "../../src/main/host/watchdog.ts";
import type { ServicePhase } from "../../src/shared/ipc.ts";

const CLOUD = "https://studio.example.com";
const SESSION = `sus_${"s".repeat(43)}`;
const SESSION2 = `sus_${"t".repeat(43)}`;
const WORKER = `swt_${"w".repeat(43)}`;
const CANVAS = `swt_${"c".repeat(43)}`;
const TENANT = "00000000-0000-7000-8000-000000000001";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "studio-cloud-"));
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function error(status: number, code: string, message = code): Response {
  return json(status, { error: { code, message } });
}

interface Call {
  method: string;
  url: string;
  auth: string | null;
  body: unknown;
}

/** A fake cloud API: routes by "METHOD path", every call recorded. */
function fakeCloud(routes: Record<string, (call: Call) => Response | Promise<Response>>) {
  const calls: Call[] = [];
  const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const call: Call = {
      method: init?.method ?? "GET",
      url,
      auth: headers.get("authorization"),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
    };
    calls.push(call);
    const path = new URL(url).pathname;
    const handler = routes[`${call.method} ${path}`];
    if (!handler) return error(404, "not_found");
    return handler(call);
  }) as unknown as typeof fetch;
  return { calls, fetch: fetchFn };
}

const owner = {
  id: "u1",
  tenantId: TENANT,
  email: "sahip@example.com",
  name: "Sahip",
  role: "owner",
  status: "active",
  brandIds: [],
  createdAt: "2026-11-26T00:00:00.000Z",
  updatedAt: "2026-11-26T00:00:00.000Z",
};

function tokenIssued(id: string, token: string, name: string) {
  return {
    worker: {
      id,
      name,
      createdBy: "u1",
      createdAt: "2026-11-26T00:00:00.000Z",
      lastSeenAt: null,
      revokedAt: null,
      connected: false,
    },
    token,
  };
}

function standardRoutes(overrides: Record<string, (call: Call) => Response> = {}) {
  let minted = 0;
  return {
    "GET /api/health": () => json(200, { status: "ok", mode: "cloud" }),
    "POST /api/auth/login": () =>
      json(200, { token: SESSION, expiresAt: "2026-12-26T00:00:00.000Z", user: owner }),
    "POST /api/workers/tokens": (call: Call) => {
      minted += 1;
      const name = (call.body as { name: string }).name;
      return json(
        201,
        minted === 1 ? tokenIssued("wt1", WORKER, name) : tokenIssued("wt2", CANVAS, name),
      );
    },
    "POST /api/auth/logout": () => json(200, { ok: true }),
    "DELETE /api/workers/tokens/wt1": () => new Response(null, { status: 204 }),
    "DELETE /api/workers/tokens/wt2": () => new Response(null, { status: 204 }),
    ...overrides,
  };
}

function account(fetchFn: typeof fetch, stateDir = tempDir(), secrets = new MemorySecretStore()) {
  return {
    stateDir,
    secrets,
    account: new CloudAccount({
      stateDir,
      secrets,
      fetch: fetchFn,
      computerName: () => "Deniz'in MacBook'u",
    }),
  };
}

// --- mode choice ------------------------------------------------------------------------------

describe("cloud mode choice", () => {
  it("is local unless an address, a session and the worker key are all stored", async () => {
    const { account: a, stateDir, secrets } = account(fakeCloud({}).fetch);
    expect(a.active()).toBe(false);
    writeFileSync(
      join(stateDir, "cloud-account.json"),
      JSON.stringify({ url: CLOUD, email: "x@y.z", workerTokenId: "wt1", canvasTokenId: "wt2" }),
    );
    expect(a.active()).toBe(false); // address only
    await secrets.save("cloud-session", SESSION);
    expect(a.active()).toBe(false); // no worker key
    await secrets.save("cloud-worker-token", WORKER);
    expect(a.active()).toBe(true);
    expect(a.url()).toBe(CLOUD);
  });

  it("refuses an address that is not https (loopback http only for tests)", () => {
    expect(normalizeCloudUrl("studio.example.com")).toBe(CLOUD);
    expect(normalizeCloudUrl("https://studio.example.com/")).toBe(CLOUD);
    expect(normalizeCloudUrl("http://studio.example.com")).toBeNull();
    expect(normalizeCloudUrl("https://studio.example.com/api")).toBeNull();
    expect(normalizeCloudUrl("https://u:p@studio.example.com")).toBeNull();
    expect(normalizeCloudUrl("http://127.0.0.1:8787")).toBe("http://127.0.0.1:8787");
    expect(normalizeCloudUrl("")).toBeNull();
  });

  it("writes the dev server's marker only in cloud mode", () => {
    const dir = tempDir();
    writeCloudMarker(dir, CLOUD);
    expect(JSON.parse(readFileSync(join(dir, "cloud-mode.json"), "utf8"))).toEqual({ url: CLOUD });
    writeCloudMarker(dir, null);
    expect(() => readFileSync(join(dir, "cloud-mode.json"))).toThrow();
  });
});

// --- sign in / out ----------------------------------------------------------------------------

describe("CloudAccount sign-in", () => {
  it("signs in as the owner, mints this Mac's two worker keys and seals everything", async () => {
    const cloud = fakeCloud(standardRoutes());
    const { account: a, secrets, stateDir } = account(cloud.fetch);
    const result = await a.login({
      url: "studio.example.com",
      identifier: "sahip@example.com",
      password: "parola-uzun-1",
    });
    expect(result.ok).toBe(true);
    const login = cloud.calls.find((c) => c.url.endsWith("/api/auth/login"));
    expect(login?.body).toMatchObject({
      identifier: "sahip@example.com",
      email: "sahip@example.com",
      platform: "macos",
    });
    const mints = cloud.calls.filter((c) => c.url.endsWith("/api/workers/tokens"));
    expect(mints.map((c) => (c.body as { name: string }).name)).toEqual([
      "Mac: Deniz'in MacBook'u",
      "Mac tuval: Deniz'in MacBook'u",
    ]);
    expect(mints.every((c) => c.auth === `Bearer ${SESSION}`)).toBe(true);
    expect(await secrets.load("cloud-session")).toBe(SESSION);
    expect(await secrets.load("cloud-worker-token")).toBe(WORKER);
    expect(await secrets.load("cloud-canvas-token")).toBe(CANVAS);
    // Nothing secret in the plain file.
    const file = readFileSync(join(stateDir, "cloud-account.json"), "utf8");
    expect(JSON.parse(file)).toEqual({
      url: CLOUD,
      email: "sahip@example.com",
      role: "owner",
      userId: "u1",
      workerTokenId: "wt1",
      canvasTokenId: "wt2",
    });
    expect(file).not.toContain("sus_");
    expect(file).not.toContain("swt_");
    expect(a.active()).toBe(true);
  });

  it("answers a reauth_required on minting with the same password once", async () => {
    let first = true;
    const routes = standardRoutes();
    const mint = routes["POST /api/workers/tokens"];
    const cloud = fakeCloud({
      ...routes,
      "POST /api/workers/tokens": (call) => {
        if (first) {
          first = false;
          return error(403, "reauth_required");
        }
        return mint(call);
      },
      "POST /api/auth/reauth": () =>
        json(200, {
          reauthenticatedAt: "2026-11-26T00:00:00.000Z",
          validUntil: "2026-11-26T00:10:00.000Z",
        }),
    });
    const { account: a } = account(cloud.fetch);
    expect((await a.login({ url: CLOUD, identifier: "a@b.co", password: "pw" })).ok).toBe(true);
    const reauth = cloud.calls.find((c) => c.url.endsWith("/api/auth/reauth"));
    expect(reauth?.body).toEqual({ password: "pw" });
    expect(reauth?.auth).toBe(`Bearer ${SESSION}`);
  });

  it("refuses a server that is not in cloud mode, wrong passwords and other tenants", async () => {
    const local = fakeCloud(
      standardRoutes({ "GET /api/health": () => json(200, { status: "ok", mode: "local" }) }),
    );
    const r1 = await account(local.fetch).account.login({
      url: CLOUD,
      identifier: "a@b.co",
      password: "x",
    });
    expect(r1).toMatchObject({ ok: false });
    expect(local.calls.some((c) => c.url.endsWith("/api/auth/login"))).toBe(false);

    const wrong = fakeCloud(
      standardRoutes({ "POST /api/auth/login": () => error(401, "unauthorized") }),
    );
    const r2 = await account(wrong.fetch).account.login({
      url: CLOUD,
      identifier: "a@b.co",
      password: "x",
    });
    expect(r2).toEqual({ ok: false, message: "Kullanıcı adı ya da parola hatalı." });

    const other = fakeCloud(
      standardRoutes({
        "POST /api/auth/login": () =>
          json(200, {
            token: SESSION,
            expiresAt: "x",
            user: { ...owner, tenantId: "00000000-0000-7000-8000-000000000002" },
          }),
      }),
    );
    const o = account(other.fetch);
    const r3 = await o.account.login({ url: CLOUD, identifier: "a@b.co", password: "x" });
    expect(r3.ok).toBe(false);
    // The session of another tenant is ended at once and nothing is kept.
    expect(other.calls.some((c) => c.url.endsWith("/api/auth/logout"))).toBe(true);
    expect(await o.secrets.has("cloud-session")).toBe(false);
    expect(o.account.active()).toBe(false);
  });

  it("an Admin or a customer signs in without worker keys; their Mac runs no worker", async () => {
    for (const role of ["member", "client"] as const) {
      const cloud = fakeCloud(
        standardRoutes({
          "POST /api/auth/login": () =>
            json(200, {
              token: SESSION,
              expiresAt: "x",
              user: { ...owner, id: `u-${role}`, role, brandIds: ["b1"] },
            }),
          "GET /api/auth/me": () => json(200, { ok: true }),
        }),
      );
      const ctx = account(cloud.fetch);
      // Keys another account left here are forgotten.
      await ctx.secrets.save("cloud-worker-token", WORKER);
      const result = await ctx.account.login({ url: CLOUD, identifier: "a@b.co", password: "x" });
      expect(result).toMatchObject({ ok: true, role });
      expect(cloud.calls.some((c) => c.url.endsWith("/api/workers/tokens"))).toBe(false);
      expect(await ctx.secrets.load("cloud-session")).toBe(SESSION);
      expect(await ctx.secrets.has("cloud-worker-token")).toBe(false);
      expect(ctx.account.role()).toBe(role);
      expect(ctx.account.config()).toMatchObject({
        role,
        userId: `u-${role}`,
        workerTokenId: null,
      });
      // Cloud mode without a worker key: only the owner needs one.
      expect(ctx.account.active()).toBe(true);
      // Their look at the cloud is `/me` (the worker keys' list is the owner's).
      expect(await ctx.account.probe()).toEqual({ kind: "connected", workerConnected: null });
      expect(cloud.calls.at(-1)?.url).toBe(`${CLOUD}/api/auth/me`);
    }
  });

  it("signs in with a username: `identifier` only, the username kept as the sign-in name", async () => {
    const cloud = fakeCloud(
      standardRoutes({
        "POST /api/auth/login": () =>
          json(200, {
            token: SESSION,
            expiresAt: "x",
            user: { ...owner, id: "u-m", role: "member", email: null, username: "Burak1" },
          }),
      }),
    );
    const ctx = account(cloud.fetch);
    const result = await ctx.account.login({ url: CLOUD, identifier: " Burak1 ", password: "x" });
    expect(result).toMatchObject({ ok: true, role: "member" });
    const login = cloud.calls.find((c) => c.url.endsWith("/api/auth/login"));
    expect(login?.body).toEqual({
      identifier: "Burak1",
      password: "x",
      deviceName: "Deniz'in MacBook'u",
      platform: "macos",
    });
    expect(ctx.account.config()?.email).toBe("Burak1");
    expect((await ctx.account.login({ url: CLOUD, identifier: " ", password: "x" })).ok).toBe(
      false,
    );
  });

  it("an invite code: who it is for, then the password and the session", async () => {
    const TOKEN = `sui_${"i".repeat(43)}`;
    const cloud = fakeCloud(
      standardRoutes({
        "POST /api/auth/invites/inspect": (call) =>
          (call.body as { token: string }).token === TOKEN
            ? json(200, {
                valid: true,
                name: "Deniz",
                email: "d***@example.com",
                expiresAt: "2026-11-30T00:00:00.000Z",
              })
            : json(200, { valid: false, name: null, email: null, expiresAt: null }),
        "POST /api/auth/invites/accept": () =>
          json(200, {
            token: SESSION,
            expiresAt: "x",
            user: { ...owner, id: "u2", role: "client", brandIds: ["b1"] },
          }),
      }),
    );
    const ctx = account(cloud.fetch);
    expect(inviteTokenFrom(`https://social.example.com/davet#${TOKEN}`)).toBe(TOKEN);
    expect(inviteTokenFrom(`studio://invite?token=${TOKEN}`)).toBe(TOKEN);
    expect(inviteTokenFrom("sui_kisa")).toBeNull();
    expect(await ctx.account.inspectInvite({ url: CLOUD, code: "yanlış" })).toMatchObject({
      ok: false,
    });
    expect(
      await ctx.account.inspectInvite({ url: CLOUD, code: `Davet: ${TOKEN} (72 saat)` }),
    ).toEqual({
      ok: true,
      name: "Deniz",
      email: "d***@example.com",
      expiresAt: "2026-11-30T00:00:00.000Z",
    });
    expect(
      await ctx.account.inspectInvite({ url: CLOUD, code: `sui_${"x".repeat(43)}` }),
    ).toMatchObject({ ok: false, message: expect.stringContaining("yeni bir davet") });
    // Too short a password never leaves the Mac.
    expect(
      await ctx.account.acceptInvite({ url: CLOUD, code: TOKEN, password: "kisa" }),
    ).toMatchObject({ ok: false });
    expect(cloud.calls.some((c) => c.url.endsWith("/invites/accept"))).toBe(false);
    const accepted = await ctx.account.acceptInvite({
      url: CLOUD,
      code: TOKEN,
      password: "uzun-parola-1",
    });
    expect(accepted).toMatchObject({ ok: true, role: "client" });
    const accept = cloud.calls.find((c) => c.url.endsWith("/invites/accept"));
    expect(accept?.body).toMatchObject({
      token: TOKEN,
      password: "uzun-parola-1",
      platform: "macos",
    });
    expect(await ctx.secrets.load("cloud-session")).toBe(SESSION);
    expect(ctx.account.active()).toBe(true);
  });

  it("signing in again on the same cloud keeps this Mac's worker keys", async () => {
    const cloud = fakeCloud(standardRoutes());
    const ctx = account(cloud.fetch);
    await ctx.account.login({ url: CLOUD, identifier: "a@b.co", password: "x" });
    const cloud2 = fakeCloud(
      standardRoutes({
        "POST /api/auth/login": () => json(200, { token: SESSION2, expiresAt: "x", user: owner }),
      }),
    );
    const again = account(cloud2.fetch, ctx.stateDir, ctx.secrets);
    expect(
      (await again.account.login({ url: CLOUD, identifier: "a@b.co", password: "x" })).ok,
    ).toBe(true);
    expect(cloud2.calls.some((c) => c.url.endsWith("/api/workers/tokens"))).toBe(false);
    expect(await ctx.secrets.load("cloud-session")).toBe(SESSION2);
    expect(await ctx.secrets.load("cloud-worker-token")).toBe(WORKER);
  });
});

describe("CloudAccount sign-out", () => {
  it("revokes both worker keys, ends the session and forgets them here", async () => {
    const cloud = fakeCloud(standardRoutes());
    const ctx = account(cloud.fetch);
    await ctx.account.login({ url: CLOUD, identifier: "a@b.co", password: "x" });
    cloud.calls.length = 0;
    const result = await ctx.account.logout();
    expect(result.ok).toBe(true);
    expect(result.message).toContain("iptal edildi");
    expect(cloud.calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      "DELETE /api/workers/tokens/wt1",
      "DELETE /api/workers/tokens/wt2",
      "POST /api/auth/logout",
    ]);
    expect(cloud.calls.every((c) => c.auth === `Bearer ${SESSION}`)).toBe(true);
    for (const name of ["cloud-session", "cloud-worker-token", "cloud-canvas-token"] as const) {
      expect(await ctx.secrets.has(name)).toBe(false);
    }
    expect(ctx.account.active()).toBe(false);
    // The address and e-mail stay for the next sign-in.
    expect(ctx.account.config()).toMatchObject({ url: CLOUD, workerTokenId: null });
  });

  it("still forgets everything here when the cloud cannot be reached, and says so", async () => {
    const cloud = fakeCloud(standardRoutes());
    const ctx = account(cloud.fetch);
    await ctx.account.login({ url: CLOUD, identifier: "a@b.co", password: "x" });
    const offline = account(
      vi.fn(async () => {
        throw new TypeError("fetch failed");
      }) as unknown as typeof fetch,
      ctx.stateDir,
      ctx.secrets,
    );
    const result = await offline.account.logout();
    expect(result.message).toContain("iptal edilemedi");
    expect(await ctx.secrets.has("cloud-session")).toBe(false);
    expect(offline.account.active()).toBe(false);
  });
});

describe("CloudAccount.probe", () => {
  async function signedIn(routes: Record<string, (call: Call) => Response>) {
    const ctx = account(fakeCloud(standardRoutes()).fetch);
    await ctx.account.login({ url: CLOUD, identifier: "a@b.co", password: "x" });
    return account(fakeCloud(standardRoutes(routes)).fetch, ctx.stateDir, ctx.secrets).account;
  }

  it("connected, with this Mac's worker key's hub socket", async () => {
    const a = await signedIn({
      "GET /api/workers/tokens": () =>
        json(200, {
          items: [
            { ...tokenIssued("wt2", CANVAS, "c").worker, connected: true },
            { ...tokenIssued("wt1", WORKER, "w").worker, connected: false },
          ],
        }),
    });
    expect(await a.probe()).toEqual({ kind: "connected", workerConnected: false });
  });

  it("401 → sign-in needed; network or 5xx → unreachable", async () => {
    const a401 = await signedIn({ "GET /api/workers/tokens": () => error(401, "unauthorized") });
    expect(await a401.probe()).toEqual({ kind: "auth_required" });
    const a503 = await signedIn({ "GET /api/workers/tokens": () => error(503, "internal_error") });
    expect((await a503.probe()).kind).toBe("unreachable");
  });
});

// --- the link -----------------------------------------------------------------------------------

describe("CloudLink", () => {
  function link(
    results: Array<() => Promise<import("../../src/main/cloud/account.ts").CloudProbe>>,
  ) {
    const timers: { fn: () => void; ms: number }[] = [];
    const probe = vi.fn(async () => {
      const next = results.shift();
      return next ? next() : { kind: "connected" as const, workerConnected: true };
    });
    const l = new CloudLink({
      url: CLOUD,
      email: () => "a@b.co",
      probe,
      setTimer: (fn, ms) => {
        timers.push({ fn, ms });
        return timers.length;
      },
      clearTimer: () => undefined,
    });
    return { l, probe, timers };
  }

  it("connected / unreachable / auth_required, with a status for the band", async () => {
    const { l, timers } = link([
      async () => ({ kind: "unreachable", detail: "Bulut sunucusuna ulaşılamadı." }),
      async () => ({ kind: "connected", workerConnected: true }),
      async () => ({ kind: "auth_required" }),
    ]);
    expect(l.status()).toMatchObject({ url: CLOUD, state: "connecting", email: "a@b.co" });
    await l.check();
    expect(l.status()).toMatchObject({
      state: "unreachable",
      detail: "Bulut sunucusuna ulaşılamadı.",
    });
    // Only while unreachable it looks again on its own, from one minute.
    expect(timers.map((t) => t.ms)).toEqual([60_000]);
    await l.check();
    expect(l.state).toBe("connected");
    expect(l.workerConnected).toBe(true);
    await l.check();
    expect(l.state).toBe("auth_required");
    expect(timers).toHaveLength(1);
  });

  it("backs off to five minutes while unreachable", async () => {
    const down = async () => ({ kind: "unreachable" as const, detail: "x" });
    const { l, timers } = link([down, down, down, down, down]);
    for (let i = 0; i < 5; i++) {
      await l.check();
      timers.at(-1)?.fn();
      await Promise.resolve();
    }
    expect(timers.map((t) => t.ms).slice(0, 4)).toEqual([60_000, 120_000, 240_000, 300_000]);
  });

  it("the page's traffic: answers are free while connected; a 401 is checked first", async () => {
    const { l, probe } = link([]);
    await l.check();
    probe.mockClear();
    l.note("ok");
    l.note("ok");
    expect(probe).not.toHaveBeenCalled();
    l.note("unauthorized");
    expect(probe).toHaveBeenCalledTimes(1);
  });
});

// --- the bearer, the CSP, the protocol ----------------------------------------------------------

describe("the session's bearer goes only to the cloud", () => {
  it("needsCloudAuth: the cloud origin (https / wss) and the dev renderer's /api/ only", () => {
    const dev = "http://127.0.0.1:5183";
    expect(needsCloudAuth(`${CLOUD}/api/brands`, CLOUD, null)).toBe(true);
    expect(needsCloudAuth("wss://studio.example.com/api/jobs/stream", CLOUD, null)).toBe(true);
    expect(needsCloudAuth("http://studio.example.com/api/brands", CLOUD, null)).toBe(false);
    expect(needsCloudAuth("https://evil.example.com/api/brands", CLOUD, null)).toBe(false);
    expect(needsCloudAuth("https://studio.example.com.evil.com/api", CLOUD, null)).toBe(false);
    expect(needsCloudAuth("https://fonts.googleapis.com/css", CLOUD, null)).toBe(false);
    expect(needsCloudAuth("http://127.0.0.1:8790/api/brands", CLOUD, null)).toBe(false);
    expect(needsCloudAuth(`${dev}/api/brands`, CLOUD, dev)).toBe(true);
    expect(needsCloudAuth(`${dev}/index.html`, CLOUD, dev)).toBe(false);
    expect(needsCloudAuth(`${dev}/api/brands`, CLOUD, null)).toBe(false);
  });

  it("forwardToCloud: bearer added, Origin / owner secret / cookies removed, link told", async () => {
    const seen: { url: string; headers: Headers }[] = [];
    const notes: string[] = [];
    const doFetch = async (url: string, init: RequestInit) => {
      seen.push({ url, headers: new Headers(init.headers) });
      return json(200, { items: [] });
    };
    const request = new Request("studio://app/api/brands?limit=100", {
      headers: { origin: "studio://app", "x-studio-owner": "own", cookie: "a=b", accept: "*/*" },
    });
    const res = await forwardToCloud(
      request,
      { url: CLOUD, token: () => SESSION, note: (o) => notes.push(o) },
      doFetch,
    );
    expect(res.status).toBe(200);
    expect(seen[0]?.url).toBe(`${CLOUD}/api/brands?limit=100`);
    expect(seen[0]?.headers.get("authorization")).toBe(`Bearer ${SESSION}`);
    expect(seen[0]?.headers.get("origin")).toBeNull();
    expect(seen[0]?.headers.get("x-studio-owner")).toBeNull();
    expect(seen[0]?.headers.get("cookie")).toBeNull();
    expect(notes).toEqual(["ok"]);
  });

  it("forwardToCloud: 401 and network failures are noted; no session → 401 without a request", async () => {
    const notes: string[] = [];
    const cloud = { url: CLOUD, token: () => SESSION, note: (o: string) => notes.push(o) };
    await forwardToCloud(new Request("studio://app/api/brands"), cloud, async () =>
      error(401, "unauthorized"),
    );
    const down = await forwardToCloud(new Request("studio://app/api/brands"), cloud, async () => {
      throw new TypeError("fetch failed");
    });
    expect(down.status).toBe(503);
    expect(notes).toEqual(["unauthorized", "network"]);
    const doFetch = vi.fn();
    const none = await forwardToCloud(
      new Request("studio://app/api/brands"),
      { ...cloud, token: () => null },
      doFetch,
    );
    expect(none.status).toBe(401);
    expect(doFetch).not.toHaveBeenCalled();
    expect(cloudTargetUrl("studio://app/index.html", CLOUD)).toBeNull();
  });

  it("main-process targets: the cloud gets the bearer, the local API the owner secret", () => {
    const cloud = { cloud: CLOUD, token: SESSION };
    const local = { port: 8790, ownerSecret: "own" };
    expect(apiHttpUrl(cloud, "/api/health")).toBe(`${CLOUD}/api/health`);
    expect(apiWsUrl(cloud, "/api/jobs/stream")).toBe("wss://studio.example.com/api/jobs/stream");
    expect(apiAuthHeaders(cloud)).toEqual({ Authorization: `Bearer ${SESSION}` });
    expect(apiWsUrl(local, "/api/jobs/stream")).toBe("ws://127.0.0.1:8790/api/jobs/stream");
    expect(apiAuthHeaders(local)).toEqual({ "X-Studio-Owner": "own" });
  });
});

describe("the pages' CSP", () => {
  const html = readFileSync(join(import.meta.dirname, "../../src/renderer/index.html"), "utf8");

  it("is widened only by the cloud's WebSocket origin", () => {
    const widened = widenCsp(html, CLOUD);
    const policy = /content="([^"]*)"/.exec(widened)?.[1] ?? "";
    const connect = policy.split(";").find((p) => p.trim().startsWith("connect-src")) ?? "";
    expect(connect).toContain("wss://studio.example.com");
    expect(connect).not.toContain("https://studio.example.com");
    // Nothing else changes.
    expect(widened.replace(" wss://studio.example.com", "")).toBe(html);
    expect(widenPolicy("connect-src 'self' wss://x", "wss://x")).toBe("connect-src 'self' wss://x");
  });

  it("local mode serves the HTML policy unchanged (no cloud origin in it)", () => {
    expect(html).not.toContain("wss://");
    const runner = readFileSync(
      join(import.meta.dirname, "../../src/renderer/canvas-runner.html"),
      "utf8",
    );
    expect(widenCsp(runner, CLOUD)).toContain("wss://studio.example.com");
  });
});

// --- step-up ------------------------------------------------------------------------------------

describe("reauth_required in the main process", () => {
  it("withReauth asks once and retries once; a cancelled dialog keeps the error", async () => {
    const failure = Object.assign(new Error("reauth"), { code: "reauth_required" });
    let calls = 0;
    const call = async () => {
      calls += 1;
      if (calls === 1) throw failure;
      return "ok";
    };
    expect(await withReauth(call, async () => true)).toBe("ok");
    expect(calls).toBe(2);
    calls = 0;
    await expect(withReauth(call, async () => false)).rejects.toBe(failure);
    expect(calls).toBe(1);
  });

  it("ReauthBroker: the page's answer resolves the waiting request; no page → false", async () => {
    const asked: number[] = [];
    const broker = new ReauthBroker((id) => {
      asked.push(id);
      return true;
    });
    const pending = broker.request();
    broker.done(asked[0] as number, true);
    expect(await pending).toBe(true);
    const nobody = new ReauthBroker(() => false);
    expect(await nobody.request()).toBe(false);
  });

  it("account connect calls go to the cloud with the session and pass the step-up", async () => {
    let first = true;
    const seen: { url: string; auth: string | null; owner: string | null }[] = [];
    const doFetch = vi.fn(async (url: string, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      seen.push({ url, auth: h.get("authorization"), owner: h.get("x-studio-owner") });
      if (first) {
        first = false;
        return error(403, "reauth_required", "Parolanı tekrar gir.");
      }
      return json(200, { items: [] });
    }) as unknown as typeof fetch;
    const reauth = vi.fn(async () => true);
    const api = createAccountsApi(
      () => null,
      () => "own",
      doFetch,
      {
        target: () => ({ cloud: CLOUD, token: SESSION }),
        reauth,
      },
    );
    expect(await api.listAccounts("b1")).toEqual([]);
    expect(reauth).toHaveBeenCalledTimes(1);
    expect(seen).toHaveLength(2);
    expect(seen.every((s) => s.url.startsWith(`${CLOUD}/api/social-accounts`))).toBe(true);
    expect(seen.every((s) => s.auth === `Bearer ${SESSION}` && s.owner === null)).toBe(true);
    // No session: no request at all.
    const none = createAccountsApi(
      () => 8790,
      () => "own",
      doFetch,
      {
        target: () => null,
        reauth,
      },
    );
    await expect(none.listAccounts("b1")).rejects.toMatchObject({ status: 401 });
  });
});

// --- notices ------------------------------------------------------------------------------------

describe("activity notices in cloud mode", () => {
  it("follow the cloud's job stream with the session's bearer", () => {
    const sockets: { url: string; headers: Record<string, string> }[] = [];
    const notices = new ActivityNotices({
      target: () => ({ cloud: CLOUD, token: SESSION }),
      socket: (url, headers) => {
        sockets.push({ url, headers });
        return { close: () => undefined };
      },
      getJson: async () => null,
      post: () => undefined,
      windowFocused: () => false,
      setTimer: () => 0,
      clearTimer: () => undefined,
    });
    notices.start();
    expect(sockets[0]).toEqual({
      url: "wss://studio.example.com/api/jobs/stream",
      headers: { Authorization: `Bearer ${SESSION}` },
    });
    notices.stop();
  });
});

// --- the host: only the worker --------------------------------------------------------------------

class Proc implements RunningProcess {
  private done!: (code: number) => void;
  private readonly exited = new Promise<number>((r) => {
    this.done = r;
  });
  constructor(
    readonly pid: number,
    readonly spec: ProcessSpec,
  ) {}
  waitForExit() {
    return this.exited;
  }
  async terminate() {
    this.done(143);
  }
}

class Launcher implements ProcessLauncher {
  started: Proc[] = [];
  launch(spec: ProcessSpec): RunningProcess {
    const p = new Proc(2000 + this.started.length, spec);
    this.started.push(p);
    return p;
  }
}

const hosts: InstanceType<typeof LocalHost>[] = [];
afterEach(async () => {
  for (const h of hosts.splice(0)) await h.stop();
});

function cloudHost(overrides: Partial<HostDeps> = {}, worker = true) {
  const stateDir = tempDir();
  const launcher = new Launcher();
  const advertiser = { isAdvertising: false, start: vi.fn(), stop: vi.fn() };
  const deps: HostDeps = {
    stateDir,
    launcher,
    advertiser,
    ownPid: 4242,
    cipher: null,
    ownerSecret: () => "own",
    health: vi.fn(async () => null),
    ownerCheck: vi.fn(async () => true),
    isAlive: () => false,
    stopLeftovers: vi.fn(async () => undefined),
    snapshotDatabase: vi.fn(),
    loginShellPath: () => "/usr/bin",
    which: (tool) => (tool === "node" ? "/opt/homebrew/bin/node" : null),
    fileExists: () => true,
    isPortFree: vi.fn(async () => true),
    freePort: vi.fn(async () => 50000),
    lanAddresses: () => ["192.168.1.20"],
    computerName: () => "Mac",
    checkRepoAccess: async () => ({ kind: "readable" }),
    readTunnelToken: vi.fn(async () => "tunnel"),
    publishRoutes: vi.fn(async () => true),
    tail: () => "",
    rotate: () => undefined,
    sleep: async () => undefined,
    now: () => 0,
    supervisor: { sleep: async () => undefined },
    cloudWorkerToken: async () => WORKER,
    watchdog: { pollMs: 0 },
    ...overrides,
  };
  const configuration: HostConfiguration = {
    hostEnabled: true,
    repoPath: "/repo",
    lanEnabled: true,
    remoteControlEnabled: true,
    remoteHostname: "studio.example.net",
    preferredAPIPort: 8790,
    preferredLANPort: 8791,
    cloud: worker ? { apiUrl: CLOUD } : { apiUrl: CLOUD, worker: false },
  };
  const host = new LocalHost(deps, () => configuration);
  hosts.push(host);
  return { host, deps, launcher, advertiser };
}

describe("the host in cloud mode", () => {
  it("starts only the worker, pointed at the cloud with this Mac's key and the Mac profile", async () => {
    const { host, deps, launcher, advertiser } = cloudHost();
    await host.start();
    expect(host.status.kind).toBe("running");
    expect(launcher.started.map((p) => p.spec.name)).toEqual(["worker"]);
    const env = launcher.started[0]?.spec.env ?? {};
    expect(env.STUDIO_API_URL).toBe(CLOUD);
    expect(env.STUDIO_HUB_URL).toBe("wss://studio.example.com/api/hub");
    expect(env.STUDIO_WORKER_PROFILE).toBe("mac");
    expect(env.STUDIO_WORKER_TOKEN).toBe(WORKER);
    // No local API, database, LAN gateway, Bonjour, tunnel or routes.
    expect(host.apiPort).toBeNull();
    expect(deps.snapshotDatabase).not.toHaveBeenCalled();
    expect(deps.isPortFree).not.toHaveBeenCalled();
    expect(deps.readTunnelToken).not.toHaveBeenCalled();
    expect(deps.publishRoutes).not.toHaveBeenCalled();
    expect(advertiser.start).not.toHaveBeenCalled();
    expect(host.snapshot().services).toEqual({
      worker: expect.objectContaining({ kind: "running" }),
    });
    // Secrets never reach the command line.
    expect(launcher.started[0]?.spec.args.join(" ")).not.toContain("swt_");
    // The app's own channel to its worker (the AI CLIs' sign-ins, main/worker-auth.ts).
    expect(launcher.started[0]?.spec.ipc).toBe(true);
    expect(host.workerProcess()).toBe(launcher.started[0]);
    await host.stop();
    expect(host.workerProcess()).toBeNull();
  });

  it("an Admin's or a customer's Mac (no worker key) starts nothing and is not an error", async () => {
    const cloudWorkerToken = vi.fn(async () => null);
    const { host, launcher } = cloudHost({ cloudWorkerToken }, false);
    await host.start();
    expect(host.status.kind).toBe("running");
    expect(launcher.started).toHaveLength(0);
    expect(cloudWorkerToken).not.toHaveBeenCalled();
  });

  it("fails clearly when this Mac's worker key cannot be read", async () => {
    const { host, launcher } = cloudHost({ cloudWorkerToken: async () => null });
    await host.start();
    expect(host.status.kind).toBe("error");
    expect(launcher.started).toHaveLength(0);
  });

  it("buildSpecs: local mode's worker still uses this Mac's hub (unchanged)", () => {
    const specs = buildSpecs({
      node: "/n",
      repo: "/repo",
      stateDir: "/s",
      base: {},
      token: "t",
      vaultKey: "v",
      ownerSecret: "o",
      instance: "i",
      apiPort: 8790,
    });
    expect(specs.worker.env.STUDIO_HUB_URL).toBe("ws://127.0.0.1:8790/api/hub");
    expect(specs.worker.env.STUDIO_API_URL).toBeUndefined();
    expect(specs.worker.env.STUDIO_WORKER_PROFILE).toBeUndefined();
    // No IPC channel: local mode starts its worker exactly as before.
    expect(specs.worker.ipc).toBeUndefined();
  });
});

describe("the watchdog in cloud mode", () => {
  function dog(probe: () => ProbeResult) {
    const clock = { t: 10_000_000 };
    const restarts: WatchedService[] = [];
    const phases: Record<WatchedService, ServicePhase | undefined> = {
      api: undefined,
      worker: { kind: "running", pid: 20 },
    };
    const d = new HealthWatchdog(
      {
        active: () => true,
        phase: (s) => phases[s],
        probe: async () => probe(),
        restart: async (s) => {
          restarts.push(s);
          phases[s] = { kind: "running", pid: 21 };
        },
        log: () => undefined,
      },
      () => clock.t,
      CLOUD_WATCHDOG_POLICY,
    );
    const run = async (n: number) => {
      for (let i = 0; i < n; i++) {
        clock.t += CLOUD_WATCHDOG_POLICY.pollMs;
        await d.check();
      }
    };
    return { run, restarts };
  }

  it("looks at most every 5 minutes and never tries to restart the remote API", async () => {
    expect(CLOUD_WATCHDOG_POLICY.pollMs).toBeGreaterThanOrEqual(5 * 60_000);
    expect(CLOUD_WATCHDOG_POLICY.restartApi).toBe(false);
    const { run, restarts } = dog(() => ({ apiOk: false, worker: "unknown" }));
    await run(50);
    expect(restarts).toEqual([]);
  });

  it("restarts this Mac's worker after it stayed disconnected from the cloud", async () => {
    const { run, restarts } = dog(() => ({ apiOk: true, worker: "down" }));
    await run(3);
    expect(restarts).toEqual([]);
    await run(1);
    expect(restarts).toEqual(["worker"]);
  });
});
