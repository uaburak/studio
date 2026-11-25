import { env, exports } from "cloudflare:workers";
import type { PairingCode, PairingResult } from "@studio/contract";
import { describe, expect, it } from "vitest";
import { BASE, LOCAL } from "./helpers.ts";

/*
 * Paket 1.1 must be safe to load onto a host whose database has not reached migration 0031:
 * `local`, `device` and `worker` requests never read the account tables, only `sus_` tokens do.
 * Proof: hide every table the migration adds and use the API as the Mac, a phone and the worker.
 */

const ACCOUNT_TABLES = [
  "user_sessions",
  "user_invites",
  "user_brands",
  "users",
  "tenants",
  "rate_limits",
] as const;

const lan = { "CF-Connecting-IP": "10.77.0.1", "X-Studio-Gateway": "1" };

async function call(method: string, path: string, headers: Record<string, string>, body?: unknown) {
  const res = await exports.default.fetch(`${BASE}${path}`, {
    method,
    headers: { ...headers, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return {
    status: res.status,
    body: res.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text,
  };
}

async function rename(from: (t: string) => string, to: (t: string) => string) {
  for (const table of ACCOUNT_TABLES) {
    await env.DB.prepare(`alter table ${from(table)} rename to ${to(table)}`).run();
  }
}

describe("requests without a session token never touch the account tables", () => {
  it("works for the Mac, a paired phone and the worker with those tables gone", async () => {
    // Pair first: pairing itself must not need the tables either, but do it before hiding them
    // too, so a failure points at the right place.
    const code = await call("POST", "/api/pairing/codes", LOCAL);
    const hidden = (t: string) => `hidden_${t}`;
    await rename((t) => t, hidden);
    try {
      const missing = await env.DB.prepare(
        "select count(*) as n from sqlite_master where type = 'table' and name in ('users', 'user_sessions', 'tenants', 'rate_limits')",
      ).first<{ n: number }>();
      expect(missing?.n).toBe(0);

      const claimed = await call("POST", "/api/pairing/claim", lan, {
        code: (code.body as PairingCode).code,
        deviceName: "iPhone",
        platform: "ios",
      });
      expect(claimed.status, JSON.stringify(claimed.body)).toBe(201);
      const device = { ...lan, Authorization: `Bearer ${(claimed.body as PairingResult).token}` };

      const brand = await call("POST", "/api/brands", LOCAL, {
        name: "Tablosuz",
        slug: "tablosuz-marka",
      });
      expect(brand.status, JSON.stringify(brand.body)).toBe(201);
      expect((await call("GET", "/api/brands", LOCAL)).status).toBe(200);
      expect((await call("GET", "/api/brands", device)).status).toBe(200);
      expect((await call("GET", "/api/devices", device)).status).toBe(200);
      expect(
        (await call("GET", "/api/jobs", { ...lan, Authorization: "Bearer test-worker-token" }))
          .status,
      ).toBe(200);
      expect((await call("GET", "/api/health", device)).status).toBe(200);
      expect(
        (await call("GET", "/api/brands", { ...lan, Authorization: "Bearer sdt_nope" })).status,
      ).toBe(401);
      expect((await call("GET", "/api/brands", lan)).status).toBe(401);
    } finally {
      await rename(hidden, (t) => t);
    }
    // And the tables are back for everyone else.
    expect((await call("GET", "/api/users", LOCAL)).status).toBe(200);
  });
});
