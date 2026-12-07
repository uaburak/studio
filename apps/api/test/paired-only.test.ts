import { exports } from "cloudflare:workers";
import type { Device, PairingCode, PairingResult } from "@studio/contract";
import { describe, expect, it } from "vitest";
import { BASE, LOCAL, localFetch, OWNER_SECRET } from "./helpers.ts";

/*
 * Mac öncelikli plan, Aşama 2 ("Şifreli bağlantı yok; eşleme şart"): with "Aynı Wi-Fi" or
 * "Uzaktan erişim" on, everything outside this Mac comes through the LAN gateway
 * (scripts/lan-gateway.mjs), which stamps `X-Studio-Gateway` and the real peer address. A device
 * that was never paired gets no route of the API: every documented route answers 401 without a
 * paired device's bearer token, the owner secret does not help, and a revoked or made-up token is
 * refused the same way. The only exceptions are the credential exchanges themselves (`/api/health`,
 * `POST /api/pairing/claim` with a code the Mac shows, the account sign-in with a password) and
 * none of them hands out data.
 *
 * The three ways in, as the gateway forwards them:
 *  - LAN: a phone on the same Wi-Fi (peer 192.168.x.y),
 *  - tunnel: cloudflared on this Mac with Cloudflare's client address (`cf-ray` present),
 *  - tunnel without `cf-ray`: the gateway then says 127.0.0.1 (still marked as gatewayed).
 */
const VIA = {
  lan: { "CF-Connecting-IP": "192.168.1.77", "X-Studio-Gateway": "1" },
  tunnel: { "CF-Connecting-IP": "203.0.113.9", "X-Studio-Gateway": "1" },
  tunnelLoopback: { "CF-Connecting-IP": "127.0.0.1", "X-Studio-Gateway": "1" },
} as const;

/** Public by design (src/middleware/access.ts `PUBLIC_PATHS`); each needs its own credential. */
const PUBLIC = new Set([
  "GET /api/health",
  "POST /api/pairing/claim",
  "POST /api/pairing/ticket",
  "POST /api/auth/login",
  "POST /api/auth/invites/inspect",
  "POST /api/auth/invites/accept",
  // Cloud mode only: 404 here.
  "POST /api/auth/bootstrap",
  "POST /api/auth/web/login",
  "POST /api/auth/web/invites/accept",
  // OAuth returns: the single-use `state` of a flow the owner started is the credential.
  "GET /api/oauth/meta/callback",
  "GET /api/oauth/linkedin/callback",
]);

async function documentedRoutes(): Promise<{ method: string; path: string }[]> {
  const res = await localFetch(`${BASE}/api/openapi.json`);
  expect(res.status).toBe(200);
  const doc = (await res.json()) as { paths: Record<string, Record<string, unknown>> };
  const routes: { method: string; path: string }[] = [];
  for (const [path, ops] of Object.entries(doc.paths)) {
    for (const method of Object.keys(ops)) {
      if (!["get", "post", "put", "patch", "delete"].includes(method)) continue;
      routes.push({ method: method.toUpperCase(), path });
    }
  }
  // Not in the document, but reachable: the document itself and the WebSocket hub.
  routes.push({ method: "GET", path: "/api/openapi.json" }, { method: "GET", path: "/api/hub" });
  return routes;
}

/** A concrete URL for a documented path (`{id}` → a made-up id). */
const concrete = (path: string) => path.replace(/\{[^}]+\}/g, "unpaired-test-id");

async function status(method: string, path: string, headers: Record<string, string>) {
  const res = await exports.default.fetch(`${BASE}${concrete(path)}`, {
    method,
    headers: {
      ...headers,
      ...(method === "GET" || method === "DELETE" ? {} : { "content-type": "application/json" }),
    },
    ...(method === "GET" || method === "DELETE" ? {} : { body: "{}" }),
  });
  await res.body?.cancel();
  return res.status;
}

async function pairPhone(): Promise<PairingResult> {
  const offer = await localFetch(`${BASE}/api/pairing/codes`, { method: "POST" });
  expect(offer.status).toBe(201);
  const { secret } = (await offer.json()) as PairingCode;
  const res = await exports.default.fetch(`${BASE}/api/pairing/claim`, {
    method: "POST",
    headers: { ...VIA.lan, "content-type": "application/json" },
    body: JSON.stringify({ secret, deviceName: "Test iPhone", platform: "ios" }),
  });
  expect(res.status).toBe(201);
  return (await res.json()) as PairingResult;
}

describe("unpaired devices get nothing through the gateway (LAN and tunnel)", () => {
  it("every documented route answers 401 without a device token", async () => {
    const routes = await documentedRoutes();
    expect(routes.length).toBeGreaterThan(100);
    const leaks: string[] = [];
    const publicSeen = new Set<string>();
    for (const { method, path } of routes) {
      const key = `${method} ${path}`;
      if (PUBLIC.has(key)) {
        publicSeen.add(key);
        continue;
      }
      for (const [via, headers] of Object.entries(VIA)) {
        const code = await status(method, path, headers);
        if (code !== 401) leaks.push(`${via}: ${key} → ${code}`);
      }
    }
    expect(leaks).toEqual([]);
    // The exception list only names routes that exist (and none was missed by the sweep).
    for (const key of PUBLIC) {
      if (!key.includes("/oauth/") && !key.includes("/auth/web/") && !key.endsWith("bootstrap")) {
        expect(publicSeen.has(key), key).toBe(true);
      }
    }
  });

  it("the public credential exchanges hand out nothing without their credential", async () => {
    for (const headers of Object.values(VIA)) {
      // A claim without a code or secret, a sign-in without a password: refused.
      expect(await status("POST", "/api/pairing/claim", headers)).toBe(400);
      expect(await status("POST", "/api/auth/login", headers)).toBe(400);
      // A made-up secret looks like any wrong code.
      const claim = await exports.default.fetch(`${BASE}/api/pairing/claim`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({
          secret: "A".repeat(43),
          deviceName: "Yabancı telefon",
          platform: "ios",
        }),
      });
      expect(claim.status).toBe(401);
    }
  });

  it("the owner secret, a made-up token or a revoked device's token are refused too", async () => {
    for (const headers of Object.values(VIA)) {
      const withSecret = { ...headers, "X-Studio-Owner": OWNER_SECRET };
      expect(await status("GET", "/api/brands", withSecret)).toBe(401);
      expect(await status("POST", "/api/pairing/codes", withSecret)).toBe(401);
      const madeUp = { ...headers, Authorization: `Bearer ${"x".repeat(43)}` };
      expect(await status("GET", "/api/brands", madeUp)).toBe(401);
      expect(await status("GET", "/api/pairing/routes", madeUp)).toBe(401);
    }

    const paired = await pairPhone();
    for (const headers of Object.values(VIA)) {
      const auth = { ...headers, Authorization: `Bearer ${paired.token}` };
      expect(await status("GET", "/api/brands", auth)).toBe(200);
      expect(await status("GET", "/api/devices", auth)).toBe(200);
      // Still never the Mac itself: a paired phone cannot make pairing offers.
      expect(await status("POST", "/api/pairing/codes", auth)).toBe(403);
    }

    const revoked = await localFetch(`${BASE}/api/devices/${paired.device.id}/revoke`, {
      method: "POST",
    });
    expect(revoked.status).toBe(200);
    expect(((await revoked.json()) as Device).revokedAt).not.toBeNull();
    for (const headers of Object.values(VIA)) {
      const auth = { ...headers, Authorization: `Bearer ${paired.token}` };
      expect(await status("GET", "/api/brands", auth)).toBe(401);
    }
  });
});

describe("closing the Mac's pairing window (DELETE /api/pairing/codes)", () => {
  it("withdraws the offer on screen: its QR secret and code stop working at once", async () => {
    const offer = await localFetch(`${BASE}/api/pairing/codes`, { method: "POST" });
    const { secret, code } = (await offer.json()) as PairingCode;
    const closed = await localFetch(`${BASE}/api/pairing/codes`, { method: "DELETE" });
    expect(closed.status).toBe(204);
    for (const body of [{ secret }, { code }]) {
      const res = await exports.default.fetch(`${BASE}/api/pairing/claim`, {
        method: "POST",
        headers: { ...VIA.lan, "content-type": "application/json" },
        body: JSON.stringify({ ...body, deviceName: "Geç kalan telefon", platform: "ios" }),
      });
      expect(res.status, JSON.stringify(body)).toBe(401);
    }
    // Idempotent, and only the Mac may do it.
    expect((await localFetch(`${BASE}/api/pairing/codes`, { method: "DELETE" })).status).toBe(204);
    expect(await status("DELETE", "/api/pairing/codes", VIA.lan)).toBe(401);
    expect(
      await status("DELETE", "/api/pairing/codes", { ...LOCAL, "X-Studio-Gateway": "1" }),
    ).toBe(401);
  });
});
