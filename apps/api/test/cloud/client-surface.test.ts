import { env } from "cloudflare:workers";
import {
  type Brand,
  ClientBrandList,
  ClientContent,
  ClientContentList,
  type ClientShareStatus,
  type Content,
  type ContentVersion,
  type UserWithInvite,
} from "@studio/contract";
import { describe, expect, it } from "vitest";
import { app } from "../../src/app.ts";
import { CLIENT_ROUTES, clientMayReach, isMacHostPath } from "../../src/middleware/access.ts";
import { ageReauth, bearer, call, expectCode, signedIn } from "./cloud-helpers.ts";

/*
 * The customer surface in cloud mode (the deployed single source of truth): a client session gets
 * its allow-list, scoped to its brands; every other route is 403 (Mac-host routes 404, as for
 * everyone); owner sessions keep their routes; re-inviting or deleting an account needs a fresh
 * password check.
 */

const ID = "00000000-0000-7000-8000-00000000abcd";

async function cloudWorld() {
  const owner = await signedIn("owner");
  const o = bearer(owner.token);
  const brand = async (name: string) => {
    const res = await call<Brand>("POST", "/api/brands", o, {
      name,
      slug: `${name.toLowerCase().replace(/\W/g, "")}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body;
  };
  const a = await brand("Bulut A");
  const b = await brand("Bulut B");
  const post = async (brandId: string) => {
    const content = await call<Content>("POST", "/api/contents", o, {
      brandId,
      type: "post",
      title: "Gizli iç başlık",
      targetPlatforms: ["instagram"],
    });
    expect(content.status).toBe(201);
    const version = await call<ContentVersion>(
      "POST",
      `/api/contents/${content.body.id}/versions`,
      o,
      {
        origin: "generated",
        slides: [{ html: "<html><body>x</body></html>", width: 1080, height: 1350 }],
      },
    );
    expect(version.status).toBe(201);
    const shared = await call<ClientShareStatus>(
      "POST",
      `/api/contents/${content.body.id}/client-share`,
      o,
      { title: "Müşteri başlığı" },
    );
    expect(shared.status, JSON.stringify(shared.body)).toBe(200);
    return { content: content.body, version: version.body };
  };
  const postA = await post(a.id);
  const postB = await post(b.id);
  const client = await signedIn("client");
  await env.DB.prepare("insert into user_brands (user_id, brand_id, created_at) values (?, ?, ?)")
    .bind(client.userId, a.id, Date.now())
    .run();
  return { owner, o, a, b, postA, postB, client, c: bearer(client.token) };
}

describe("client surface in cloud mode", () => {
  it("serves the customer's own brand and 404s another brand", async () => {
    const { a, b, postA, postB, c } = await cloudWorld();
    const brands = ClientBrandList.parse((await call("GET", "/api/client/brands", c)).body);
    expect(brands.items.map((x) => x.id)).toEqual([a.id]);
    const list = ClientContentList.parse((await call("GET", "/api/client/contents", c)).body);
    expect(list.items.map((x) => [x.id, x.title])).toEqual([[postA.content.id, "Müşteri başlığı"]]);
    expect(JSON.stringify(list)).not.toContain("Gizli iç başlık");
    const detail = await call("GET", `/api/client/contents/${postA.content.id}`, c);
    expect(detail.status).toBe(200);
    expect(ClientContent.parse(detail.body).state).toBe("awaiting_approval");
    expectCode(await call("GET", `/api/client/contents/${postB.content.id}`, c), 404, "not_found");
    expectCode(await call("GET", `/api/client/contents?brandId=${b.id}`, c), 404, "not_found");
    const approved = await call("POST", `/api/client/contents/${postA.content.id}/approve`, c, {
      contentHash: postA.version.contentHash,
    });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expectCode(
      await call("POST", `/api/client/contents/${postB.content.id}/approve`, c, {
        contentHash: postB.version.contentHash,
      }),
      404,
      "not_found",
    );
  });

  it("answers 401 without a session on every client route", async () => {
    for (const route of CLIENT_ROUTES) {
      expectCode(
        await call(route.method, route.path.replace(/\{[^}]+\}/g, ID)),
        401,
        "unauthorized",
      );
    }
  });

  it("answers 403 to a client session on every other route (Mac-host routes 404)", {
    timeout: 60_000,
  }, async () => {
    const { c } = await cloudWorld();
    const seen = new Set<string>();
    let checked = 0;
    for (const route of app.routes) {
      if (route.method === "ALL") continue;
      const path = route.path.replace(/:[^/]+/g, ID).replace(/\*/g, "x");
      const key = `${route.method} ${path}`;
      if (seen.has(key) || !path.startsWith("/api/")) continue;
      seen.add(key);
      if (
        path === "/api/health" ||
        path === "/api/pairing/claim" ||
        path.startsWith("/api/auth/") ||
        // Public browser redirects of the connect flow (no session; the state is the credential).
        path.startsWith("/api/oauth/") ||
        clientMayReach(route.method, path)
      ) {
        continue;
      }
      const res = await call(
        route.method,
        path,
        c,
        ["POST", "PUT", "PATCH"].includes(route.method) ? {} : undefined,
      );
      expect(res.status, `${key}: ${JSON.stringify(res.body)}`).toBe(
        isMacHostPath(path) ? 404 : 403,
      );
      checked++;
    }
    expect(checked).toBeGreaterThan(150);
  });

  it("keeps owner sessions on their routes and asks for the password before a re-invite", async () => {
    const { owner, o, a } = await cloudWorld();
    expect((await call("GET", "/api/contents", o)).status).toBe(200);
    expectCode(await call("GET", "/api/client/brands", o), 403, "forbidden");
    const created = await call<UserWithInvite>("POST", "/api/users", o, {
      name: "Yeni Müşteri",
      email: `yeni-${Date.now().toString(36)}@example.com`,
      role: "client",
      brandIds: [a.id],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    await ageReauth(owner.sessionId, 30);
    expectCode(
      await call("POST", `/api/users/${created.body.user.id}/invite`, o),
      403,
      "reauth_required",
    );
    expectCode(
      await call("DELETE", `/api/users/${created.body.user.id}`, o),
      403,
      "reauth_required",
    );
    await ageReauth(owner.sessionId, 1);
    expect((await call("POST", `/api/users/${created.body.user.id}/invite`, o)).status).toBe(201);
    expect((await call("DELETE", `/api/users/${created.body.user.id}`, o)).status).toBe(204);
  });
});
