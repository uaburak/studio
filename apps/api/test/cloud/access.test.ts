import { env } from "cloudflare:workers";
import { HealthResponse } from "@studio/contract";
import { beforeEach, describe, expect, it } from "vitest";
import { bearer, CLOUD_BASE, call, expectCode, signedIn } from "./cloud-helpers.ts";

/*
 * Cloud mode (STUDIO_MODE=cloud): there is no Mac behind the API. The `local` principal never
 * exists (not even with the owner secret from a loopback peer), devices and pairing are gone, the
 * Mac-host routes answer 404, browser origins are an allow-list, and every authenticated request
 * counts against a per-session limit.
 */

const OWNER_SECRET = "test-owner-secret";
const LOOPBACK_AS_THE_MAC = { "CF-Connecting-IP": "127.0.0.1", "X-Studio-Owner": OWNER_SECRET };

beforeEach(async () => {
  await env.DB.prepare("delete from rate_limits").run();
});

describe("cloud mode: no Mac", () => {
  it("never treats a request as the Mac itself, owner secret and loopback included", async () => {
    for (const base of ["http://127.0.0.1:8790", "http://localhost:8790", CLOUD_BASE]) {
      const res = await call("GET", "/api/brands", LOOPBACK_AS_THE_MAC, undefined, base);
      expectCode(res, 401, "unauthorized");
      const write = await call(
        "POST",
        "/api/brands",
        LOOPBACK_AS_THE_MAC,
        {
          name: "Mac sandım",
          slug: "mac-sandim",
        },
        base,
      );
      expectCode(write, 401, "unauthorized");
    }
    // The loopback "Mac" gets the anonymous health summary only.
    const health = await call(
      "GET",
      "/api/health",
      LOOPBACK_AS_THE_MAC,
      undefined,
      "http://127.0.0.1:8790",
    );
    const body = HealthResponse.parse(health.body);
    expect(body.mode).toBe("cloud");
    expect(body.components).toBeUndefined();
  });

  it("reports the mode on /api/health and gives an owner session the details", async () => {
    const owner = await signedIn("owner");
    const res = await call("GET", "/api/health", bearer(owner.token));
    const body = HealthResponse.parse(res.body);
    expect(body).toMatchObject({ status: "ok", mode: "cloud" });
    expect(body.components?.length).toBeGreaterThan(0);
  });

  it("has no pairing, device or Mac-host routes (404, before authentication)", async () => {
    const owner = await signedIn("owner");
    const routes: [string, string][] = [
      ["POST", "/api/pairing/codes"],
      ["POST", "/api/pairing/claim"],
      ["GET", "/api/pairing/routes"],
      ["PUT", "/api/pairing/routes"],
      ["GET", "/api/devices"],
      ["POST", "/api/devices/self/revoke"],
      ["POST", "/api/devices/x/revoke"],
      ["GET", "/api/host/settings"],
      ["POST", "/api/host/settings/changes"],
      ["POST", "/api/host/settings/sync"],
      ["POST", "/api/workers/claude/login"],
      ["POST", "/api/workers/codex/login"],
      ["POST", "/api/workers/antigravity/login"],
    ];
    for (const [method, path] of routes) {
      for (const headers of [{}, bearer(owner.token), LOOPBACK_AS_THE_MAC]) {
        const res = await call(method, path, headers, method === "GET" ? undefined : {});
        expectCode(res, 404, "not_found");
      }
    }
  });

  it("does not accept a device token, even one stored as paired", async () => {
    const token = "device-token-0123456789abcdefghijklmnopqrstuvw";
    const { sha256Hex } = await import("../../src/lib/crypto.ts");
    await env.DB.prepare(
      "insert into devices (id, name, platform, token_hash, created_at) values (?, ?, 'ios', ?, ?)",
    )
      .bind(crypto.randomUUID(), "Eski iPhone", await sha256Hex(token), Date.now())
      .run();
    expectCode(await call("GET", "/api/brands", bearer(token)), 401, "unauthorized");
  });

  it("refuses the shared WORKER_TOKEN on the worker routes and the hub", async () => {
    const workerToken = "test-worker-token"; // still bound in this project, and ignored
    const route = await call("GET", "/api/worker/schedules/due", bearer(workerToken));
    expect(route.status).toBe(401);
    const hub = await call("GET", "/api/hub", { ...bearer(workerToken), Upgrade: "websocket" });
    expect(hub.status).toBe(401);
    expectCode(await call("GET", "/api/brands", bearer(workerToken)), 401, "unauthorized");
  });

  it("lets an owner session use the data routes", async () => {
    const owner = await signedIn("owner");
    const created = await call("POST", "/api/brands", bearer(owner.token), {
      name: "Bulut Marka",
      slug: `bulut-${Date.now().toString(36)}`,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect((await call("GET", "/api/brands", bearer(owner.token))).status).toBe(200);
    // A member (Admin) session without brands: the owner's settings are closed, lists are empty.
    const member = await signedIn("member");
    expectCode(await call("GET", "/api/audit-log", bearer(member.token)), 403, "forbidden");
    const list = await call("GET", "/api/brands", bearer(member.token));
    expect(list.status).toBe(200);
    expect((list.body as { items: unknown[] }).items).toEqual([]);
    expect((await call("GET", "/api/auth/me", bearer(member.token))).status).toBe(200);
  });
});

describe("cloud mode: browser origins", () => {
  it("allows only the configured origins, with CORS headers", async () => {
    const owner = await signedIn("owner");
    const ok = await call("GET", "/api/brands", {
      ...bearer(owner.token),
      Origin: "https://web.studio.test",
    });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("Access-Control-Allow-Origin")).toBe("https://web.studio.test");
    expect(ok.headers.get("Vary")).toContain("Origin");

    const preflight = await call("OPTIONS", "/api/brands", {
      Origin: "https://app.studio.test",
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "authorization, content-type",
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe("https://app.studio.test");
    expect(preflight.headers.get("Access-Control-Allow-Headers")).toContain("Authorization");

    for (const origin of [
      "https://evil.example",
      "studio://app",
      "http://127.0.0.1:5183",
      "null",
    ]) {
      const refused = await call("GET", "/api/brands", { ...bearer(owner.token), Origin: origin });
      expectCode(refused, 403, "forbidden");
      expect(refused.headers.get("Access-Control-Allow-Origin")).toBeNull();
      const pre = await call("OPTIONS", "/api/brands", { Origin: origin });
      expect(pre.status).toBe(403);
      expect(pre.headers.get("Access-Control-Allow-Origin")).toBeNull();
    }
    // Native clients send no Origin and are not affected.
    const native = await call("GET", "/api/brands", bearer(owner.token));
    expect(native.status).toBe(200);
    expect(native.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });
});

describe("cloud mode: request limit", () => {
  it("limits requests per session per minute (60 in this project) and not other sessions", async () => {
    const owner = await signedIn("owner");
    const other = await signedIn("owner");
    let last = 0;
    for (let i = 0; i < 60; i++) {
      last = (await call("GET", "/api/brands", bearer(owner.token))).status;
      expect(last).toBe(200);
    }
    const limited = await call("GET", "/api/brands", bearer(owner.token));
    expectCode(limited, 429, "rate_limited");
    expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect((await call("GET", "/api/brands", bearer(other.token))).status).toBe(200);
    // Public routes are not counted by it (they have their own failure limits).
    expect((await call("GET", "/api/health")).status).toBe(200);
  });

  it("counts in memory: no D1 row per request (sign-in counters stay in D1)", async () => {
    const owner = await signedIn("owner");
    for (let i = 0; i < 61; i++) await call("GET", "/api/brands", bearer(owner.token));
    expectCode(await call("GET", "/api/brands", bearer(owner.token)), 429, "rate_limited");
    const row = await env.DB.prepare(
      "select count(*) as n from rate_limits where key like 'req:%'",
    ).first<{ n: number }>();
    expect(row?.n).toBe(0);
  });

  it("does not count WebSocket upgrades", async () => {
    const owner = await signedIn("owner");
    for (let i = 0; i < 59; i++) {
      expect((await call("GET", "/api/brands", bearer(owner.token))).status).toBe(200);
    }
    const { exports } = await import("cloudflare:workers");
    for (let i = 0; i < 3; i++) {
      const res = await exports.default.fetch(`${CLOUD_BASE}/api/jobs/stream`, {
        headers: {
          ...bearer(owner.token),
          Upgrade: "websocket",
          "CF-Connecting-IP": "203.0.113.9",
        },
      });
      expect(res.status).toBe(101);
      res.webSocket?.accept();
      res.webSocket?.close(1000, "done");
    }
    expect((await call("GET", "/api/brands", bearer(owner.token))).status).toBe(200);
    expectCode(await call("GET", "/api/brands", bearer(owner.token)), 429, "rate_limited");
  });
});
