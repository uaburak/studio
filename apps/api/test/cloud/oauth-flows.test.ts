import { env, exports } from "cloudflare:workers";
import {
  OAUTH_CALLBACK_PATHS,
  type OAuthAppConfig,
  type OAuthFlow,
  type OAuthFlowStarted,
  type SocialAccount,
} from "@studio/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDb } from "../../src/db/client.ts";
import { sweepOAuthFlows } from "../../src/lib/oauth-flows.ts";
import { ageReauth, bearer, CLOUD_BASE, call, expectCode, signedIn } from "./cloud-helpers.ts";

/*
 * Cloud connect flow (routes/oauth-flows.ts): Facebook Login / LinkedIn OAuth come back to the
 * cloud API. Only the owner (step-up for start and confirm) starts and finishes it; the public
 * callback acts only on a live, single-use state; no token reaches the app.
 */

const APP_ID = "1688700000000000";
const APP_SECRET = "meta-app-secret-for-tests";
const LI_ID = "li-client-id";
const LI_SECRET = "linkedin-client-secret-for-tests";

beforeEach(async () => {
  await env.DB.prepare("delete from rate_limits").run();
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function brandOf(token: string): Promise<string> {
  const res = await call<{ id: string }>("POST", "/api/brands", bearer(token), {
    name: "Bağlantı Markası",
    slug: `baglanti-${crypto.randomUUID().slice(0, 8)}`,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id;
}

function stateOf(started: OAuthFlowStarted): string {
  return new URL(started.authorizeUrl).searchParams.get("state") ?? "";
}

/** The browser coming back (no bearer token, like a real redirect). */
function redirect(platform: "meta" | "linkedin", query: Record<string, string>, ip?: string) {
  const qs = new URLSearchParams(query).toString();
  return call(
    "GET",
    `${OAUTH_CALLBACK_PATHS[platform]}?${qs}`,
    ip ? { "CF-Connecting-IP": ip } : {},
  );
}

async function flowRow(id: string) {
  return env.DB.prepare(
    "select status, secret_ciphertext, token_ciphertext, state_hash, pages, error from oauth_flows where id = ?",
  )
    .bind(id)
    .first<{
      status: string;
      secret_ciphertext: string | null;
      token_ciphertext: string | null;
      state_hash: string;
      pages: string;
      error: string | null;
    }>();
}

/** A fake Graph API: code → short token → long token, permissions and one Page with Instagram. */
function fakeGraph(pageId: string, igUserId: string) {
  const seen: string[] = [];
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    seen.push(url.toString());
    if (url.pathname.endsWith("/oauth/access_token") && url.searchParams.has("code")) {
      expect(url.searchParams.get("client_secret")).toBe(APP_SECRET);
      expect(url.searchParams.get("redirect_uri")).toBe(
        `${CLOUD_BASE}${OAUTH_CALLBACK_PATHS.meta}`,
      );
      return Response.json({ access_token: "EAAshort-user-token", expires_in: 3600 });
    }
    if (url.pathname.endsWith("/oauth/access_token")) {
      expect(url.searchParams.get("grant_type")).toBe("fb_exchange_token");
      return Response.json({ access_token: "EAAlong-user-token-secret", expires_in: 5_184_000 });
    }
    if (url.pathname.endsWith("/me/permissions")) {
      return Response.json({
        data: [
          { permission: "pages_show_list", status: "granted" },
          { permission: "pages_manage_posts", status: "granted" },
        ],
      });
    }
    if (url.pathname.endsWith("/me/accounts")) {
      return Response.json({
        data: [
          {
            id: pageId,
            name: "Gituar",
            access_token: "EAApage-token-secret",
            tasks: ["CREATE_CONTENT", "MANAGE"],
            instagram_business_account: { id: igUserId, username: "gituar" },
          },
        ],
      });
    }
    return new Response("{}", { status: 404 });
  });
  return { spy, seen };
}

function fakeLinkedIn(sub: string) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.pathname === "/oauth/v2/accessToken") {
      const form = new URLSearchParams(String(init?.body ?? ""));
      expect(form.get("client_secret")).toBe(LI_SECRET);
      expect(form.get("redirect_uri")).toBe(`${CLOUD_BASE}${OAUTH_CALLBACK_PATHS.linkedin}`);
      return Response.json({ access_token: "AQVlinkedin-token-secret", expires_in: 5_184_000 });
    }
    if (url.pathname === "/v2/userinfo") {
      return Response.json({ sub, name: "Burak Koç" });
    }
    return new Response("{}", { status: 404 });
  });
}

describe("who may connect", () => {
  it("refuses everyone but an owner session, and asks the owner for the password first", async () => {
    const owner = await signedIn("owner");
    const brandId = await brandOf(owner.token);
    const start = { platform: "meta", brandId, clientId: APP_ID, clientSecret: APP_SECRET };

    // No session.
    expectCode(
      await call("POST", "/api/social-accounts/oauth/start", {}, start),
      401,
      "unauthorized",
    );
    // An Admin, a customer.
    for (const role of ["member", "client"] as const) {
      const other = await signedIn(role);
      expectCode(
        await call("POST", "/api/social-accounts/oauth/start", bearer(other.token), start),
        403,
        "forbidden",
      );
    }
    // A worker token.
    const minted = await call<{ token: string }>(
      "POST",
      "/api/workers/tokens",
      bearer(owner.token),
      {
        name: "Mac",
      },
    );
    expect(minted.status).toBe(201);
    expectCode(
      await call("POST", "/api/social-accounts/oauth/start", bearer(minted.body.token), start),
      403,
      "forbidden",
    );
    // The owner without a recent password check.
    await ageReauth(owner.sessionId, 11);
    expectCode(
      await call("POST", "/api/social-accounts/oauth/start", bearer(owner.token), start),
      403,
      "reauth_required",
    );
    await ageReauth(owner.sessionId, 1);
    const ok = await call<OAuthFlowStarted>(
      "POST",
      "/api/social-accounts/oauth/start",
      bearer(owner.token),
      start,
    );
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    const id = ok.body.flow.id;

    // Following it: the owner who started it, and nobody else (not even another owner).
    expect(
      (await call("GET", `/api/social-accounts/oauth/${id}`, bearer(owner.token))).status,
    ).toBe(200);
    const second = await signedIn("owner");
    expectCode(
      await call("GET", `/api/social-accounts/oauth/${id}`, bearer(second.token)),
      404,
      "not_found",
    );
    expectCode(
      await call("POST", `/api/social-accounts/oauth/${id}/cancel`, bearer(second.token)),
      404,
      "not_found",
    );
    const admin = await signedIn("member");
    for (const [method, path, body] of [
      ["GET", `/api/social-accounts/oauth/${id}`, undefined],
      ["POST", `/api/social-accounts/oauth/${id}/confirm`, { selections: [{ pageId: "1" }] }],
      ["POST", `/api/social-accounts/oauth/${id}/cancel`, undefined],
    ] as const) {
      expectCode(await call(method, path, bearer(admin.token), body), 403, "forbidden");
      expectCode(await call(method, path, {}, body), 401, "unauthorized");
    }
    // Confirming writes tokens: step-up again.
    await ageReauth(owner.sessionId, 11);
    expectCode(
      await call("POST", `/api/social-accounts/oauth/${id}/confirm`, bearer(owner.token), {
        selections: [{ pageId: "1" }],
      }),
      403,
      "reauth_required",
    );
  });

  it("needs the app's secret for the code exchange", async () => {
    const owner = await signedIn("owner");
    const brandId = await brandOf(owner.token);
    for (const platform of ["meta", "linkedin"] as const) {
      expectCode(
        await call("POST", "/api/social-accounts/oauth/start", bearer(owner.token), {
          platform,
          brandId,
          clientId: platform === "meta" ? APP_ID : LI_ID,
        }),
        400,
        "validation_error",
      );
    }
    expectCode(
      await call("POST", "/api/social-accounts/oauth/start", bearer(owner.token), {
        platform: "meta",
        brandId: "00000000-0000-7000-8000-00000000dead",
        clientId: APP_ID,
        clientSecret: APP_SECRET,
      }),
      404,
      "not_found",
    );
  });
});

describe("Meta", () => {
  it("login → redirect to the API → pick → connected, with no token leaving the server", async () => {
    const owner = await signedIn("owner");
    const brandId = await brandOf(owner.token);
    const started = await call<OAuthFlowStarted>(
      "POST",
      "/api/social-accounts/oauth/start",
      bearer(owner.token),
      { platform: "meta", brandId, clientId: APP_ID, clientSecret: APP_SECRET },
    );
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    const redirectUri = `${CLOUD_BASE}${OAUTH_CALLBACK_PATHS.meta}`;
    expect(started.body.redirectUri).toBe(redirectUri);
    const login = new URL(started.body.authorizeUrl);
    expect(login.origin + login.pathname).toBe("https://www.facebook.com/v27.0/dialog/oauth");
    expect(login.searchParams.get("client_id")).toBe(APP_ID);
    expect(login.searchParams.get("redirect_uri")).toBe(redirectUri);
    expect(login.searchParams.get("response_type")).toBe("code");
    expect(login.searchParams.get("scope")).toContain("instagram_content_publish");
    const state = stateOf(started.body);
    expect(state.length).toBeGreaterThanOrEqual(43);
    expect(started.body.flow).toMatchObject({ status: "pending", platform: "meta", brandId });

    // Stored: the state's hash, the secret sealed.
    const id = started.body.flow.id;
    const stored = await flowRow(id);
    expect(stored?.state_hash).not.toBe(state);
    expect(stored?.secret_ciphertext).toBeTruthy();
    expect(stored?.secret_ciphertext).not.toContain(APP_SECRET);

    const pageId = `${Math.floor(Math.random() * 1e14)}`;
    const igUserId = `1784${Math.floor(Math.random() * 1e11)}`;
    fakeGraph(pageId, igUserId);
    const back = await redirect("meta", { code: "CODE-1", state });
    expect(back.status, String(back.body)).toBe(200);
    expect(back.headers.get("content-type")).toContain("text/html");
    expect(back.headers.get("cache-control")).toBe("no-store");
    expect(String(back.body)).toContain("Facebook girişi tamamlandı");
    expect(String(back.body)).not.toContain("EAA");

    // The secret is gone; the user token sealed for the pick; the Pages listed without tokens.
    const ready = await flowRow(id);
    expect(ready).toMatchObject({ status: "ready", secret_ciphertext: null });
    expect(ready?.token_ciphertext).toBeTruthy();
    expect(ready?.token_ciphertext).not.toContain("EAAlong");
    expect(ready?.pages).not.toContain("EAApage");

    // The same redirect again does nothing.
    const again = await redirect("meta", { code: "CODE-1", state });
    expect(again.status).toBe(400);
    expect((await flowRow(id))?.status).toBe("ready");

    const followed = await call<OAuthFlow>(
      "GET",
      `/api/social-accounts/oauth/${id}`,
      bearer(owner.token),
    );
    expect(followed.status).toBe(200);
    expect(followed.body).toMatchObject({ status: "ready", longLived: true });
    expect(followed.body.pages).toEqual([
      {
        pageId,
        pageName: "Gituar",
        canPublish: true,
        instagram: { igUserId, username: "gituar" },
      },
    ]);
    expect(followed.body.missingScopes).toContain("instagram_content_publish");
    expect(JSON.stringify(followed.body)).not.toContain("EAA");

    const confirmed = await call<OAuthFlow>(
      "POST",
      `/api/social-accounts/oauth/${id}/confirm`,
      bearer(owner.token),
      { selections: [{ pageId, facebook: true, instagram: true }] },
    );
    expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200);
    expect(confirmed.body.status).toBe("connected");
    const platforms = confirmed.body.connectedAccounts.map((a: SocialAccount) => a.platform).sort();
    expect(platforms).toEqual(["facebook", "instagram"]);
    expect(JSON.stringify(confirmed.body)).not.toContain("EAA");
    const done = await flowRow(id);
    expect(done).toMatchObject({
      status: "connected",
      secret_ciphertext: null,
      token_ciphertext: null,
    });

    // Connected as the owner's act, with the tokens in the vault.
    const ig = confirmed.body.connectedAccounts.find(
      (a: SocialAccount) => a.platform === "instagram",
    );
    expect(ig).toMatchObject({
      brandId,
      externalId: igUserId,
      hasToken: true,
      status: "connected",
    });
    const audit = await env.DB.prepare(
      "select actor_kind, actor_id from audit_log where action = 'social_account.connect' and entity_id = ?",
    )
      .bind(ig?.id)
      .first<{ actor_kind: string; actor_id: string }>();
    expect(audit).toEqual({ actor_kind: "user", actor_id: owner.userId });

    // Once.
    expectCode(
      await call("POST", `/api/social-accounts/oauth/${id}/confirm`, bearer(owner.token), {
        selections: [{ pageId }],
      }),
      409,
      "conflict",
    );
  });

  it("a refused login, an unknown, expired or other platform's state never connects", async () => {
    const owner = await signedIn("owner");
    const brandId = await brandOf(owner.token);
    const start = async () => {
      const res = await call<OAuthFlowStarted>(
        "POST",
        "/api/social-accounts/oauth/start",
        bearer(owner.token),
        { platform: "meta", brandId, clientId: APP_ID, clientSecret: APP_SECRET },
      );
      expect(res.status).toBe(201);
      return res.body;
    };
    const graph = vi.spyOn(globalThis, "fetch");

    // Refused at Facebook: the flow fails with the reason, the secret is wiped.
    const refused = await start();
    const denied = await redirect("meta", {
      state: stateOf(refused),
      error: "access_denied",
      error_description: "Permissions+error",
    });
    expect(denied.status).toBe(400);
    expect(await flowRow(refused.flow.id)).toMatchObject({
      status: "failed",
      secret_ciphertext: null,
      error: "Giriş tamamlanmadı: Permissions error",
    });

    // Unknown state.
    expect((await redirect("meta", { code: "C", state: "uydurma-state" })).status).toBe(400);
    expect((await redirect("meta", { code: "C" })).status).toBe(400);

    // A Meta state on the LinkedIn redirect.
    const wrong = await start();
    expect((await redirect("linkedin", { code: "C", state: stateOf(wrong) })).status).toBe(400);
    expect((await flowRow(wrong.flow.id))?.status).toBe("pending");

    // Expired.
    const late = await start();
    await env.DB.prepare("update oauth_flows set expires_at = ? where id = ?")
      .bind(Date.now() - 1000, late.flow.id)
      .run();
    expect((await redirect("meta", { code: "C", state: stateOf(late) })).status).toBe(400);
    const followed = await call<OAuthFlow>(
      "GET",
      `/api/social-accounts/oauth/${late.flow.id}`,
      bearer(owner.token),
    );
    expect(followed.body.status).toBe("expired");
    // Following an expired flow wipes what it held.
    expect((await flowRow(late.flow.id))?.secret_ciphertext).toBeNull();

    // Nothing reached Meta.
    expect(graph).not.toHaveBeenCalled();
  });

  it("the hourly sweep wipes expired flows and deletes old ones", async () => {
    const owner = await signedIn("owner");
    const brandId = await brandOf(owner.token);
    const started = await call<OAuthFlowStarted>(
      "POST",
      "/api/social-accounts/oauth/start",
      bearer(owner.token),
      { platform: "linkedin", brandId, clientId: LI_ID, clientSecret: LI_SECRET },
    );
    const id = started.body.flow.id;
    const db = createDb(env.DB);
    await sweepOAuthFlows(db);
    expect((await flowRow(id))?.secret_ciphertext).toBeTruthy();
    await env.DB.prepare("update oauth_flows set expires_at = ? where id = ?")
      .bind(Date.now() - 1000, id)
      .run();
    await sweepOAuthFlows(db);
    expect(await flowRow(id)).toMatchObject({ status: "pending", secret_ciphertext: null });
    await env.DB.prepare("update oauth_flows set expires_at = ? where id = ?")
      .bind(Date.now() - 25 * 3_600_000, id)
      .run();
    await sweepOAuthFlows(db);
    expect(await flowRow(id)).toBeNull();
  });

  it("a new login cancels the older unfinished one; cancel wipes the flow", async () => {
    const owner = await signedIn("owner");
    const brandId = await brandOf(owner.token);
    const body = { platform: "meta", brandId, clientId: APP_ID, clientSecret: APP_SECRET };
    const first = await call<OAuthFlowStarted>(
      "POST",
      "/api/social-accounts/oauth/start",
      bearer(owner.token),
      body,
    );
    const second = await call<OAuthFlowStarted>(
      "POST",
      "/api/social-accounts/oauth/start",
      bearer(owner.token),
      body,
    );
    expect(await flowRow(first.body.flow.id)).toMatchObject({
      status: "cancelled",
      secret_ciphertext: null,
    });
    expect((await redirect("meta", { code: "C", state: stateOf(first.body) })).status).toBe(400);
    const cancelled = await call<OAuthFlow>(
      "POST",
      `/api/social-accounts/oauth/${second.body.flow.id}/cancel`,
      bearer(owner.token),
    );
    expect(cancelled.body.status).toBe("cancelled");
    expect(await flowRow(second.body.flow.id)).toMatchObject({ secret_ciphertext: null });
  });

  it("does not act for an owner who lost the role meanwhile", async () => {
    const owner = await signedIn("owner");
    // Another enabled owner, so the role can be taken (the last-owner rule).
    await signedIn("owner");
    const brandId = await brandOf(owner.token);
    const started = await call<OAuthFlowStarted>(
      "POST",
      "/api/social-accounts/oauth/start",
      bearer(owner.token),
      { platform: "meta", brandId, clientId: APP_ID, clientSecret: APP_SECRET },
    );
    await env.DB.prepare("update users set role = 'member' where id = ?").bind(owner.userId).run();
    const graph = vi.spyOn(globalThis, "fetch");
    const back = await redirect("meta", { code: "C", state: stateOf(started.body) });
    expect(back.status).toBe(400);
    expect(String(back.body)).toContain("artık yetkili değil");
    expect((await flowRow(started.body.flow.id))?.status).toBe("failed");
    expect(graph).not.toHaveBeenCalled();
  });

  it("counts unknown states per address", async () => {
    const ip = "198.51.100.77";
    for (let i = 0; i < 20; i++) {
      expect((await redirect("meta", { code: "C", state: `yok-${i}` }, ip)).status).toBe(400);
    }
    expect((await redirect("meta", { code: "C", state: "yok-son" }, ip)).status).toBe(429);
  });
});

describe("LinkedIn", () => {
  it("is connected at the redirect, as the owner, with the secret wiped", async () => {
    const owner = await signedIn("owner");
    const brandId = await brandOf(owner.token);
    const started = await call<OAuthFlowStarted>(
      "POST",
      "/api/social-accounts/oauth/start",
      bearer(owner.token),
      { platform: "linkedin", brandId, clientId: LI_ID, clientSecret: LI_SECRET },
    );
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    const login = new URL(started.body.authorizeUrl);
    expect(login.origin + login.pathname).toBe("https://www.linkedin.com/oauth/v2/authorization");
    expect(login.searchParams.get("redirect_uri")).toBe(
      `${CLOUD_BASE}${OAUTH_CALLBACK_PATHS.linkedin}`,
    );
    expect(login.searchParams.get("scope")).toBe("openid profile w_member_social");

    const sub = `sub-${crypto.randomUUID().slice(0, 8)}`;
    fakeLinkedIn(sub);
    const back = await redirect("linkedin", { code: "LI-CODE", state: stateOf(started.body) });
    expect(back.status, String(back.body)).toBe(200);
    expect(String(back.body)).toContain("Burak Koç");
    expect(String(back.body)).not.toContain("AQV");

    const followed = await call<OAuthFlow>(
      "GET",
      `/api/social-accounts/oauth/${started.body.flow.id}`,
      bearer(owner.token),
    );
    expect(followed.body.status).toBe("connected");
    expect(followed.body.connectedAccounts[0]).toMatchObject({
      platform: "linkedin",
      brandId,
      externalId: `urn:li:person:${sub}`,
      hasToken: true,
    });
    expect(await flowRow(started.body.flow.id)).toMatchObject({
      secret_ciphertext: null,
      token_ciphertext: null,
    });
  });
});

// --- the cloud's own app settings and the way back to the app ----------------------------------------

/** The vitest `cloud` project's bindings (vitest.config.ts): test-only values. */
const CLOUD_META_ID = "1999000000000001";
const CLOUD_LI_ID = "cloud-li-client-id";

/** The redirect without following it (a `studio://` Location cannot be followed). */
async function redirectManual(platform: "meta" | "linkedin", query: Record<string, string>) {
  const qs = new URLSearchParams(query).toString();
  return exports.default.fetch(`${CLOUD_BASE}${OAUTH_CALLBACK_PATHS[platform]}?${qs}`, {
    headers: { "CF-Connecting-IP": "203.0.113.200" },
    redirect: "manual",
  });
}

describe("the cloud's app settings", () => {
  it("gives the owner the IDs and whether a secret is there, never the secret", async () => {
    const owner = await signedIn("owner");
    // Reading needs no recent password check.
    await ageReauth(owner.sessionId, 30);
    const res = await call<OAuthAppConfig>(
      "GET",
      "/api/social-accounts/oauth/config",
      bearer(owner.token),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({
      meta: { appId: CLOUD_META_ID, secretConfigured: false },
      linkedin: { clientId: CLOUD_LI_ID, secretConfigured: true },
    });
    expect(JSON.stringify(res.body)).not.toContain(LI_SECRET);

    expectCode(await call("GET", "/api/social-accounts/oauth/config"), 401, "unauthorized");
    for (const role of ["member", "client"] as const) {
      const other = await signedIn(role);
      expectCode(
        await call("GET", "/api/social-accounts/oauth/config", bearer(other.token)),
        403,
        "forbidden",
      );
    }
    await ageReauth(owner.sessionId, 1);
    const minted = await call<{ token: string }>(
      "POST",
      "/api/workers/tokens",
      bearer(owner.token),
      { name: "Mac" },
    );
    expect(minted.status).toBe(201);
    expectCode(
      await call("GET", "/api/social-accounts/oauth/config", bearer(minted.body.token)),
      403,
      "forbidden",
    );
  });

  it("starts with the cloud's ID and secret when the app sends none", async () => {
    const owner = await signedIn("owner");
    const brandId = await brandOf(owner.token);
    const started = await call<OAuthFlowStarted>(
      "POST",
      "/api/social-accounts/oauth/start",
      bearer(owner.token),
      { platform: "linkedin", brandId, clientId: CLOUD_LI_ID },
    );
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    // Nothing sealed on the row: the cloud's secret is read at the redirect.
    expect((await flowRow(started.body.flow.id))?.secret_ciphertext).toBeNull();
    fakeLinkedIn(`sub-${crypto.randomUUID().slice(0, 8)}`);
    const back = await redirect("linkedin", { code: "LI-CODE", state: stateOf(started.body) });
    expect(back.status, String(back.body)).toBe(200);
    expect((await flowRow(started.body.flow.id))?.status).toBe("connected");
    // The Meta App ID alone (no secret in the cloud) still needs the app's secret.
    expectCode(
      await call("POST", "/api/social-accounts/oauth/start", bearer(owner.token), {
        platform: "meta",
        brandId,
        clientId: CLOUD_META_ID,
      }),
      400,
      "validation_error",
    );
  });
});

describe("back to the app after the redirect", () => {
  it("sends the browser to studio://oauth-done with only the flow and its status", async () => {
    const owner = await signedIn("owner");
    const brandId = await brandOf(owner.token);
    const started = await call<OAuthFlowStarted>(
      "POST",
      "/api/social-accounts/oauth/start",
      bearer(owner.token),
      { platform: "meta", brandId, clientId: APP_ID, clientSecret: APP_SECRET, returnTo: "app" },
    );
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    const id = started.body.flow.id;
    fakeGraph(`${Math.floor(Math.random() * 1e14)}`, `1784${Math.floor(Math.random() * 1e11)}`);
    const state = stateOf(started.body);
    const back = await redirectManual("meta", { code: "CODE-APP", state });
    expect(back.status).toBe(303);
    expect(back.headers.get("cache-control")).toBe("no-store");
    expect(back.headers.get("referrer-policy")).toBe("no-referrer");
    const location = new URL(back.headers.get("location") ?? "");
    expect(`${location.protocol}//${location.host}${location.pathname}`).toBe(
      "studio://oauth-done",
    );
    expect([...location.searchParams.entries()]).toEqual([
      ["flow", id],
      ["status", "ready"],
    ]);
    for (const leak of ["CODE-APP", state, "EAA", APP_SECRET])
      expect(location.toString()).not.toContain(leak);
    expect((await flowRow(id))?.status).toBe("ready");
  });

  it("web: this origin's fixed page; a refused login comes back as failed", async () => {
    const owner = await signedIn("owner");
    const brandId = await brandOf(owner.token);
    const start = (returnTo: string) =>
      call<OAuthFlowStarted>("POST", "/api/social-accounts/oauth/start", bearer(owner.token), {
        platform: "linkedin",
        brandId,
        clientId: LI_ID,
        clientSecret: LI_SECRET,
        returnTo,
      });
    const web = await start("web");
    expect(web.status, JSON.stringify(web.body)).toBe(201);
    fakeLinkedIn(`sub-${crypto.randomUUID().slice(0, 8)}`);
    const back = await redirectManual("linkedin", { code: "LI-WEB", state: stateOf(web.body) });
    expect(back.status).toBe(303);
    expect(back.headers.get("location")).toBe(
      `${CLOUD_BASE}/oauth-done?flow=${web.body.flow.id}&status=connected`,
    );

    const denied = await start("app");
    const refused = await redirectManual("linkedin", {
      error: "user_cancelled_login",
      error_description: "The+user+cancelled",
      state: stateOf(denied.body),
    });
    expect(refused.status).toBe(303);
    expect(refused.headers.get("location")).toBe(
      `studio://oauth-done?flow=${denied.body.flow.id}&status=failed`,
    );
    // An unknown state: no flow to go back to, the page as before.
    const unknown = await redirectManual("linkedin", { code: "X", state: "bilinmeyen" });
    expect(unknown.status).toBe(400);
    expect(unknown.headers.get("location")).toBeNull();
  });

  it("refuses anything but the fixed places; a URL of the request's own is never used", async () => {
    const owner = await signedIn("owner");
    const brandId = await brandOf(owner.token);
    const start = { platform: "linkedin", brandId, clientId: LI_ID, clientSecret: LI_SECRET };
    for (const returnTo of [
      "https://evil.example/steal",
      "studio://oauth-done",
      "//evil.example",
      "APP",
      "",
    ]) {
      expectCode(
        await call("POST", "/api/social-accounts/oauth/start", bearer(owner.token), {
          ...start,
          returnTo,
        }),
        400,
        "validation_error",
      );
    }
    // A made-up field is not a way in either: the flow ends on the result page.
    const started = await call<OAuthFlowStarted>(
      "POST",
      "/api/social-accounts/oauth/start",
      bearer(owner.token),
      { ...start, returnUrl: "https://evil.example", redirect: "https://evil.example" },
    );
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    fakeLinkedIn(`sub-${crypto.randomUUID().slice(0, 8)}`);
    const back = await redirectManual("linkedin", { code: "LI", state: stateOf(started.body) });
    expect(back.status).toBe(200);
    expect(back.headers.get("location")).toBeNull();
    expect(back.headers.get("content-type")).toContain("text/html");
  });
});
