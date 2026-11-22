import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ADMIN,
  BASE,
  bootstrapAdmin,
  call,
  customer,
  expectPortalError,
  fakeTurnstile,
  linkBrand,
  resetPortal,
  seedBrand,
  TURNSTILE_OK,
} from "./portal-helpers.ts";

beforeEach(async () => {
  await resetPortal();
  fakeTurnstile();
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Admin, two customers (A sees brand-a, B sees brand-b), and an unlinked brand-c. */
async function world() {
  const admin = await bootstrapAdmin();
  const a = await customer(admin, "a@example.com");
  const b = await customer(admin, "b@example.com");
  await seedBrand("brand-a", "A Markası");
  await seedBrand("brand-b", "B Markası");
  await seedBrand("brand-c", "C Markası");
  await linkBrand(a.userId, "brand-a");
  await linkBrand(b.userId, "brand-b");
  return { admin, a, b };
}

describe("roles", () => {
  it("customers cannot reach admin routes", async () => {
    const { a, b } = await world();
    expectPortalError(
      await call("GET", "/portal/api/admin/users", { token: a.session }),
      403,
      "forbidden",
    );
    for (const action of ["invite", "disable", "enable"]) {
      expectPortalError(
        await call("POST", `/portal/api/admin/users/${b.userId}/${action}`, { token: a.session }),
        403,
        "forbidden",
      );
    }
    expectPortalError(
      await call("POST", "/portal/api/admin/users", {
        token: a.session,
        body: { email: "x@example.com", name: "X", role: "admin" },
      }),
      403,
      "forbidden",
    );
    // B is still enabled and signed in.
    expect((await call("GET", "/portal/api/me", { token: b.session })).status).toBe(200);
  });

  it("signed-out requests get 401 on every protected route", async () => {
    for (const [method, path] of [
      ["GET", "/portal/api/me"],
      ["GET", "/portal/api/brands"],
      ["GET", "/portal/api/brands/brand-a"],
      ["GET", "/portal/api/admin/users"],
      ["POST", "/portal/api/admin/users"],
      ["POST", "/portal/api/auth/logout"],
      ["POST", "/portal/api/auth/logout-all"],
    ] as const) {
      expectPortalError(await call(method, path), 401, "unauthorized");
    }
  });
});

describe("brand isolation (IDOR)", () => {
  it("a customer sees only their own brands", async () => {
    const { a } = await world();
    const me = await call("GET", "/portal/api/me", { token: a.session });
    expect(me.body.brands).toEqual([{ id: "brand-a", name: "A Markası" }]);
    const list = await call("GET", "/portal/api/brands", { token: a.session });
    expect(list.body.brands).toEqual([{ id: "brand-a", name: "A Markası" }]);
    const own = await call("GET", "/portal/api/brands/brand-a", { token: a.session });
    expect(own.body.brand).toEqual({ id: "brand-a", name: "A Markası", logoUrl: null });
  });

  it("someone else's brand is 404, exactly like a brand that does not exist", async () => {
    const { a } = await world();
    const other = await call("GET", "/portal/api/brands/brand-b", { token: a.session });
    const unlinked = await call("GET", "/portal/api/brands/brand-c", { token: a.session });
    const missing = await call("GET", "/portal/api/brands/no-such-brand", { token: a.session });
    expectPortalError(other, 404, "not_found");
    expect(unlinked.body).toEqual(other.body);
    expect(missing.body).toEqual(other.body);
    expect(other.text).not.toContain("B Markası");
  });

  it("a brand id in the query or body does not widen access", async () => {
    const { a } = await world();
    const res = await call("GET", "/portal/api/brands?brandId=brand-b&brand_id=brand-b", {
      token: a.session,
    });
    expect(res.body.brands).toEqual([{ id: "brand-a", name: "A Markası" }]);
  });

  it("a customer with no linked brand sees nothing", async () => {
    const { admin } = await world();
    const lonely = await customer(admin, "lonely@example.com");
    expect(
      (await call("GET", "/portal/api/brands", { token: lonely.session })).body.brands,
    ).toEqual([]);
    expectPortalError(
      await call("GET", "/portal/api/brands/brand-a", { token: lonely.session }),
      404,
      "not_found",
    );
  });

  it("admins see every brand", async () => {
    const { admin } = await world();
    const list = await call("GET", "/portal/api/brands", { token: admin });
    expect(list.body.brands.map((b: { id: string }) => b.id)).toEqual([
      "brand-a",
      "brand-b",
      "brand-c",
    ]);
    expect((await call("GET", "/portal/api/brands/brand-b", { token: admin })).status).toBe(200);
  });
});

describe("CSRF", () => {
  const loginBody = { email: ADMIN.email, password: ADMIN.password, turnstileToken: TURNSTILE_OK };

  it("rejects state-changing requests without a same-origin Origin", async () => {
    await bootstrapAdmin();
    expectPortalError(
      await call("POST", "/portal/api/auth/login", { body: loginBody, origin: null }),
      403,
      "csrf_failed",
    );
    expectPortalError(
      await call("POST", "/portal/api/auth/login", {
        body: loginBody,
        origin: "https://evil.test",
      }),
      403,
      "csrf_failed",
    );
    expectPortalError(
      await call("POST", "/portal/api/auth/login", { body: loginBody, origin: "null" }),
      403,
      "csrf_failed",
    );
  });

  it("rejects state-changing requests without the custom header", async () => {
    await bootstrapAdmin();
    expectPortalError(
      await call("POST", "/portal/api/auth/login", { body: loginBody, csrfHeader: false }),
      403,
      "csrf_failed",
    );
  });

  it("a cross-site request with a valid cookie changes nothing", async () => {
    const { admin, a } = await world();
    for (const opts of [{ origin: "https://evil.test" }, { csrfHeader: false }, { origin: null }]) {
      expectPortalError(
        await call("POST", `/portal/api/admin/users/${a.userId}/disable`, {
          token: admin,
          ...opts,
        }),
        403,
        "csrf_failed",
      );
      expectPortalError(
        await call("POST", "/portal/api/auth/logout", { token: admin, ...opts }),
        403,
        "csrf_failed",
      );
    }
    expect((await call("GET", "/portal/api/me", { token: a.session })).status).toBe(200);
    expect((await call("GET", "/portal/api/me", { token: admin })).status).toBe(200);
  });

  it("safe reads need no CSRF header", async () => {
    const { a } = await world();
    const res = await call("GET", "/portal/api/me", {
      token: a.session,
      origin: null,
      csrfHeader: false,
    });
    expect(res.status).toBe(200);
  });
});

describe("portal surface", () => {
  it("serves public config without secrets", async () => {
    const res = await call("GET", "/portal/api/config");
    expect(res.body).toEqual({ turnstileSiteKey: "test-turnstile-site-key" });
    expect(res.text).not.toContain("test-turnstile-secret");
  });

  it("unknown portal routes are JSON 404s and responses are not cached", async () => {
    const res = await call("GET", "/portal/api/nope");
    expectPortalError(res, 404, "not_found");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("serves the web app at / and /app/*", async () => {
    // exports.default.fetch calls the Worker directly; the static-asset layer is env.ASSETS.
    // In production /v1/*, /media/*, /health and /portal/* go to the Worker first
    // (wrangler.jsonc "run_worker_first"); everything else is served from public/.
    for (const path of ["/", "/app", "/app/davet"]) {
      const res = await env.ASSETS.fetch(`${BASE}${path}`, {
        headers: { accept: "text/html", "sec-fetch-mode": "navigate" },
      });
      expect(res.status, path).toBe(200);
      expect(await res.text(), path).toContain("Müşteri Paneli");
    }
  });
});

describe("publisher routes are unchanged", () => {
  it("/health, /v1 auth and signed /media still answer as before", async () => {
    const health = await exports.default.fetch(`${BASE}/health`);
    expect(await health.json()).toEqual({ ok: true });

    const v1 = await exports.default.fetch(`${BASE}/v1/orders`);
    expect(v1.status).toBe(401);
    expect(await v1.json()).toMatchObject({ error: { code: "unauthorized" } });

    // A portal session is not a publisher credential.
    const admin = await bootstrapAdmin();
    const withCookie = await exports.default.fetch(`${BASE}/v1/orders`, {
      headers: { cookie: `__Host-portal_session=${admin}` },
    });
    expect(withCookie.status).toBe(401);

    const media = await exports.default.fetch(`${BASE}/media/o1/9999999999/bad/m1`);
    expect(media.status).toBe(403);
  });
});
