import { env, exports } from "cloudflare:workers";
import {
  DEFAULT_TENANT_ID,
  WEB_CSRF_HEADER,
  WEB_SESSION_COOKIE,
  WebSession,
} from "@studio/contract";
import { beforeEach, describe, expect, it } from "vitest";
import { newId } from "../../src/lib/ids.ts";
import { hashPassword } from "../../src/lib/passwords.ts";
import {
  checkCookieRequest,
  csrfTokenFor,
  pageRequest,
  sessionCookieFrom,
} from "../../src/lib/web-session.ts";
import { ageReauth, bearer, call, expectCode, PASSWORD, type Res } from "./cloud-helpers.ts";

/*
 * The web app's cookie session (Aşama 6, lib/web-session.ts): the session token only in an
 * `HttpOnly; Secure; SameSite=Strict` `__Host-` cookie, the CSRF token in the body; the cookie
 * counts only for the page's own requests (Fetch Metadata, allowed Origin, CSRF header on unsafe
 * methods, Origin on WebSockets); a customer's cookie reaches its allow-list only, like its bearer.
 */

const PAGE = "https://app.studio.test"; // in STUDIO_WEB_ORIGINS of the cloud project
const OTHER_ALLOWED = "https://web.studio.test"; // also listed (cross-origin: no cookie, no CSRF)
const EVIL = "https://evil.example";

/** What the web app's page sends with its own fetches (same origin). */
const fromPage = { "Sec-Fetch-Site": "same-origin", Origin: PAGE };
/** A same-origin GET (browsers leave `Origin` out). */
const pageGet = { "Sec-Fetch-Site": "same-origin" };

beforeEach(async () => {
  await env.DB.prepare("delete from rate_limits").run();
});

let counter = 0;

async function account(role: "owner" | "member" | "client") {
  const id = newId();
  const email = `web-${Date.now().toString(36)}-${counter++}@example.com`;
  const now = Date.now();
  await env.DB.prepare(
    `insert into users (id, tenant_id, email, name, role, password_hash, disabled_at, created_at, updated_at)
     values (?, ?, ?, ?, ?, ?, null, ?, ?)`,
  )
    .bind(id, DEFAULT_TENANT_ID, email, "Web Kişi", role, await hashPassword(PASSWORD), now, now)
    .run();
  return { id, email };
}

function cookieOf(res: Res): string {
  const header = res.headers.get("Set-Cookie") ?? "";
  const match = new RegExp(`${WEB_SESSION_COOKIE}=([^;]*)`).exec(header);
  if (!match?.[1]) throw new Error(`no session cookie in ${header}`);
  return match[1];
}

/** Signs in through the web route; the cookie and the CSRF token the page would hold. */
async function webSignIn(role: "owner" | "member" | "client" = "owner") {
  const { id, email } = await account(role);
  const res = await call<WebSession>("POST", "/api/auth/web/login", fromPage, {
    email,
    password: PASSWORD,
    deviceName: "Safari",
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const token = cookieOf(res);
  const body = WebSession.parse(res.body);
  const sessionId = (
    await env.DB.prepare("select id from user_sessions where user_id = ? order by created_at desc")
      .bind(id)
      .first<{ id: string }>()
  )?.id as string;
  return {
    userId: id,
    email,
    token,
    csrf: body.csrfToken,
    sessionId,
    cookie: { Cookie: `${WEB_SESSION_COOKIE}=${token}` },
    login: res,
  };
}

describe("web sign-in", () => {
  it("sets an HttpOnly, Secure, SameSite=Strict __Host- cookie and never returns the token", async () => {
    const web = await webSignIn();
    const setCookie = web.login.headers.get("Set-Cookie") ?? "";
    expect(setCookie.startsWith(`${WEB_SESSION_COOKIE}=sus_`)).toBe(true);
    for (const flag of ["HttpOnly", "Secure", "SameSite=Strict", "Path=/", "Max-Age="]) {
      expect(setCookie).toContain(flag);
    }
    expect(setCookie).not.toMatch(/Domain=/i);
    expect(JSON.stringify(web.login.body)).not.toContain(web.token);
    expect(web.login.body).not.toHaveProperty("token");
    expect(web.csrf).toBe(await csrfTokenFor(web.token));
    expect(web.login.headers.get("Cache-Control")).toBe("no-store");
    // Recorded as a web session whatever the page claimed.
    const row = await env.DB.prepare("select platform from user_sessions where id = ?")
      .bind(web.sessionId)
      .first<{ platform: string }>();
    expect(row?.platform).toBe("web");
  });

  it("answers wrong passwords like the bearer sign-in (401, no cookie)", async () => {
    const { email } = await account("owner");
    const res = await call("POST", "/api/auth/web/login", fromPage, {
      email,
      password: "yanlis-parola-123",
      deviceName: "Safari",
    });
    expectCode(res, 401, "unauthorized");
    expect(res.headers.get("Set-Cookie")).toBeNull();
  });

  it("only from the page itself: foreign, missing or cross-site origins are refused (login CSRF)", async () => {
    const { email } = await account("owner");
    const body = { email, password: PASSWORD, deviceName: "Safari" };
    const cases: Record<string, string>[] = [
      {}, // a native client: no Origin, no Fetch Metadata
      { Origin: PAGE }, // no Sec-Fetch-Site
      { "Sec-Fetch-Site": "same-origin" }, // no Origin
      { "Sec-Fetch-Site": "cross-site", Origin: PAGE },
      { "Sec-Fetch-Site": "same-site", Origin: PAGE },
      { "Sec-Fetch-Site": "same-origin", Origin: OTHER_ALLOWED.replace("web", "x") },
    ];
    for (const headers of cases) {
      const res = await call("POST", "/api/auth/web/login", headers, body);
      expect(res.status, JSON.stringify(headers)).toBe(403);
      expect(res.headers.get("Set-Cookie")).toBeNull();
    }
    // A foreign Origin is refused by CORS before anything else.
    const evil = await call("POST", "/api/auth/web/login", { ...fromPage, Origin: EVIL }, body);
    expectCode(evil, 403, "forbidden");
    expect(evil.headers.get("Set-Cookie")).toBeNull();
  });

  it("accepts an invite into a cookie session", async () => {
    const owner = await webSignIn("owner");
    const write = { ...owner.cookie, ...fromPage, [WEB_CSRF_HEADER]: owner.csrf };
    const brand = await call<{ id: string }>("POST", "/api/brands", write, {
      name: "Davet Marka",
      slug: `davet-${counter++}-${Date.now().toString(36)}`,
    });
    expect(brand.status, JSON.stringify(brand.body)).toBe(201);
    const created = await call<{ invite: { token: string } }>("POST", "/api/users", write, {
      name: "Davetli Müşteri",
      email: `davet-${counter++}@example.com`,
      role: "client",
      brandIds: [brand.body.id],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const accept = await call<WebSession>("POST", "/api/auth/web/invites/accept", fromPage, {
      token: created.body.invite.token,
      password: "yeni-parola-123",
      deviceName: "Chrome",
    });
    expect(accept.status, JSON.stringify(accept.body)).toBe(200);
    expect(accept.body.user.role).toBe("client");
    const token = cookieOf(accept);
    const me = await call("GET", "/api/auth/me", {
      Cookie: `${WEB_SESSION_COOKIE}=${token}`,
      ...pageGet,
    });
    expect(me.status).toBe(200);
    // Used once.
    const again = await call("POST", "/api/auth/web/invites/accept", fromPage, {
      token: created.body.invite.token,
      password: "yeni-parola-123",
      deviceName: "Chrome",
    });
    expectCode(again, 401, "unauthorized");
  });
});

describe("cookie requests", () => {
  it("lets the page read with the cookie (same-origin GET, no Origin, no CSRF needed)", async () => {
    const web = await webSignIn();
    const res = await call("GET", "/api/brands", { ...web.cookie, ...pageGet });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    // A typed address or a bookmark (`none`) may read too.
    const typed = await call("GET", "/api/brands", { ...web.cookie, "Sec-Fetch-Site": "none" });
    expect(typed.status).toBe(200);
  });

  it("refuses the cookie for anything that is not the page itself", async () => {
    const web = await webSignIn();
    const cases: Record<string, string>[] = [
      {}, // no Fetch Metadata: not a current browser
      { "Sec-Fetch-Site": "cross-site" }, // <img src> from another site
      { "Sec-Fetch-Site": "same-site" }, // a sibling sub-domain
    ];
    for (const headers of cases) {
      const res = await call("GET", "/api/brands", { ...web.cookie, ...headers });
      expectCode(res, 403, "forbidden");
      // The session stays: a foreign page cannot sign the owner out either.
      expect(res.headers.get("Set-Cookie")).toBeNull();
    }
    // `none` is a navigation: never for a write.
    const write = await call(
      "POST",
      "/api/brands",
      { ...web.cookie, "Sec-Fetch-Site": "none", [WEB_CSRF_HEADER]: web.csrf },
      { name: "Yok", slug: "yok-x" },
    );
    expectCode(write, 403, "forbidden");
  });

  it("needs the CSRF token on every unsafe method", async () => {
    const web = await webSignIn();
    const body = { name: "Web Marka", slug: `web-${counter++}-${Date.now().toString(36)}` };
    const missing = await call("POST", "/api/brands", { ...web.cookie, ...fromPage }, body);
    expectCode(missing, 403, "forbidden");
    expect(missing.headers.get(WEB_CSRF_HEADER)).toBe("invalid");
    const other = await webSignIn();
    const wrong = await call(
      "POST",
      "/api/brands",
      { ...web.cookie, ...fromPage, [WEB_CSRF_HEADER]: other.csrf },
      body,
    );
    expectCode(wrong, 403, "forbidden");
    expect(wrong.headers.get(WEB_CSRF_HEADER)).toBe("invalid");
    const ok = await call(
      "POST",
      "/api/brands",
      { ...web.cookie, ...fromPage, [WEB_CSRF_HEADER]: web.csrf },
      body,
    );
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    for (const method of ["PATCH", "DELETE"]) {
      const res = await call(method, "/api/brands/x", { ...web.cookie, ...fromPage }, {});
      expectCode(res, 403, "forbidden");
    }
  });

  it("refuses unsafe cookie requests without the page's Origin, even with the right token", async () => {
    const web = await webSignIn();
    const body = { name: "Kökensiz", slug: `kokensiz-${counter++}` };
    const noOrigin = await call(
      "POST",
      "/api/brands",
      { ...web.cookie, "Sec-Fetch-Site": "same-origin", [WEB_CSRF_HEADER]: web.csrf },
      body,
    );
    expectCode(noOrigin, 403, "forbidden");
    // A foreign origin never gets further than CORS.
    const evil = await call(
      "POST",
      "/api/brands",
      { ...web.cookie, ...fromPage, Origin: EVIL, [WEB_CSRF_HEADER]: web.csrf },
      body,
    );
    expectCode(evil, 403, "forbidden");
    expect(evil.headers.get("Access-Control-Allow-Origin")).toBeNull();
    // Another listed origin is cross-origin to the page: Fetch Metadata says so.
    const sibling = await call(
      "POST",
      "/api/brands",
      {
        ...web.cookie,
        "Sec-Fetch-Site": "same-site",
        Origin: OTHER_ALLOWED,
        [WEB_CSRF_HEADER]: web.csrf,
      },
      body,
    );
    expectCode(sibling, 403, "forbidden");
  });

  it("treats a request without credentials, or an ended session, as signed out", async () => {
    expectCode(await call("GET", "/api/brands", pageGet), 401, "unauthorized");
    const web = await webSignIn();
    await call("POST", "/api/auth/web/logout", {
      ...web.cookie,
      ...fromPage,
      [WEB_CSRF_HEADER]: web.csrf,
    });
    const after = await call("GET", "/api/brands", { ...web.cookie, ...pageGet });
    expectCode(after, 401, "unauthorized");
    // The dead cookie is cleared.
    expect(after.headers.get("Set-Cookie")).toMatch(
      new RegExp(`^${WEB_SESSION_COOKIE}=; Max-Age=0;`),
    );
    // A malformed cookie is no session at all.
    const junk = await call("GET", "/api/brands", {
      Cookie: `${WEB_SESSION_COOKIE}=not-a-token`,
      ...pageGet,
    });
    expectCode(junk, 401, "unauthorized");
  });

  it("lets Authorization win over the cookie (native apps are unchanged)", async () => {
    const web = await webSignIn("owner");
    // A wrong bearer with a good cookie: the bearer decides (401), the cookie is not used.
    const res = await call("GET", "/api/brands", {
      ...web.cookie,
      ...pageGet,
      Authorization: "Bearer sus_00000000000000000000000000000000000000000000",
    });
    expectCode(res, 401, "unauthorized");
  });

  it("is never accepted in two copies (cookie tossing)", async () => {
    const web = await webSignIn();
    const other = await webSignIn();
    const res = await call("GET", "/api/brands", {
      Cookie: `${WEB_SESSION_COOKIE}=${web.token}; ${WEB_SESSION_COOKIE}=${other.token}`,
      ...pageGet,
    });
    expectCode(res, 401, "unauthorized");
  });
});

describe("session, reauth and sign-out with the cookie", () => {
  it("GET /api/auth/web/session gives a fresh CSRF token and renews the cookie", async () => {
    const web = await webSignIn();
    const res = await call<WebSession>("GET", "/api/auth/web/session", {
      ...web.cookie,
      ...pageGet,
    });
    expect(res.status).toBe(200);
    expect(res.body.csrfToken).toBe(web.csrf);
    expect(cookieOf(res)).toBe(web.token);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    // Not for a bearer session (it has no cookie to protect).
    const native = await call("GET", "/api/auth/web/session", bearer(web.token));
    expectCode(native, 403, "forbidden");
    // No session: 401.
    expectCode(await call("GET", "/api/auth/web/session", pageGet), 401, "unauthorized");
  });

  it("step-up works through the cookie (reauth with CSRF, then the sensitive action)", async () => {
    const web = await webSignIn("owner");
    await ageReauth(web.sessionId, 11);
    const write = { ...web.cookie, ...fromPage, [WEB_CSRF_HEADER]: web.csrf };
    expectCode(
      await call("POST", "/api/workers/tokens", write, { name: "Web" }),
      403,
      "reauth_required",
    );
    // Reauth itself needs the CSRF token.
    expectCode(
      await call(
        "POST",
        "/api/auth/reauth",
        { ...web.cookie, ...fromPage },
        { password: PASSWORD },
      ),
      403,
      "forbidden",
    );
    const reauth = await call("POST", "/api/auth/reauth", write, { password: PASSWORD });
    expect(reauth.status, JSON.stringify(reauth.body)).toBe(200);
    const minted = await call("POST", "/api/workers/tokens", write, { name: "Web" });
    expect(minted.status, JSON.stringify(minted.body)).toBe(201);
  });

  it("sign-out ends the session and clears the cookie; it needs the CSRF token", async () => {
    const web = await webSignIn();
    const forged = await call("POST", "/api/auth/web/logout", { ...web.cookie, ...fromPage });
    expectCode(forged, 403, "forbidden");
    const res = await call("POST", "/api/auth/web/logout", {
      ...web.cookie,
      ...fromPage,
      [WEB_CSRF_HEADER]: web.csrf,
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("Set-Cookie")).toMatch(
      new RegExp(`^${WEB_SESSION_COOKIE}=; Max-Age=0;.*HttpOnly`),
    );
    const row = await env.DB.prepare("select revoked_at from user_sessions where id = ?")
      .bind(web.sessionId)
      .first<{ revoked_at: number | null }>();
    expect(row?.revoked_at).not.toBeNull();
  });
});

describe("roles through the cookie", () => {
  it("a customer's cookie reaches its allow-list only, never the owner's routes", async () => {
    const web = await webSignIn("client");
    expect((await call("GET", "/api/client/brands", { ...web.cookie, ...pageGet })).status).toBe(
      200,
    );
    expect((await call("GET", "/api/auth/me", { ...web.cookie, ...pageGet })).status).toBe(200);
    for (const path of [
      "/api/brands",
      "/api/contents",
      "/api/conversations",
      "/api/users",
      "/api/audit-log",
      "/api/assets",
      "/api/workers/tokens",
      "/api/ai/keys",
    ]) {
      expectCode(await call("GET", path, { ...web.cookie, ...pageGet }), 403, "forbidden");
    }
    const write = { ...web.cookie, ...fromPage, [WEB_CSRF_HEADER]: web.csrf };
    expectCode(
      await call("POST", "/api/brands", write, { name: "Müşteri", slug: "musteri-x" }),
      403,
      "forbidden",
    );
    expectCode(await call("POST", "/api/users", write, {}), 403, "forbidden");
    // The owner's job stream is closed to it too, WebSocket or not.
    const stream = await exports.default.fetch("https://api.studio.test/api/jobs/stream", {
      headers: {
        ...web.cookie,
        Origin: PAGE,
        Upgrade: "websocket",
        "CF-Connecting-IP": "203.0.113.7",
      },
    });
    expect(stream.status).toBe(403);
  });

  it("an Admin's cookie keeps the Admin's limits (no owner settings)", async () => {
    const web = await webSignIn("member");
    expectCode(
      await call("GET", "/api/audit-log", { ...web.cookie, ...pageGet }),
      403,
      "forbidden",
    );
    expectCode(await call("GET", "/api/users", { ...web.cookie, ...pageGet }), 403, "forbidden");
  });
});

describe("WebSockets with the cookie", () => {
  const open = (headers: Record<string, string>) =>
    exports.default.fetch("https://api.studio.test/api/jobs/stream", {
      headers: { Upgrade: "websocket", "CF-Connecting-IP": "203.0.113.8", ...headers },
    });

  it("opens the owner's job stream from the page's origin", async () => {
    const web = await webSignIn("owner");
    const res = await open({ ...web.cookie, Origin: PAGE, "Sec-Fetch-Site": "same-origin" });
    expect(res.status).toBe(101);
    res.webSocket?.accept();
    res.webSocket?.close(1000, "done");
    // Some browsers send no Fetch Metadata on the handshake: Origin is enough.
    const plain = await open({ ...web.cookie, Origin: PAGE });
    expect(plain.status).toBe(101);
    plain.webSocket?.accept();
    plain.webSocket?.close(1000, "done");
  });

  it("refuses cross-site WebSocket hijacking (foreign or missing Origin)", async () => {
    const web = await webSignIn("owner");
    expect((await open({ ...web.cookie, Origin: EVIL })).status).toBe(403);
    expect((await open({ ...web.cookie })).status).toBe(403);
    expect(
      (await open({ ...web.cookie, Origin: PAGE, "Sec-Fetch-Site": "cross-site" })).status,
    ).toBe(403);
  });
});

describe("CORS never allows credentials", () => {
  it("no Allow-Credentials, no wildcard, no CSRF header for other origins", async () => {
    const web = await webSignIn();
    const res = await call("GET", "/api/brands", { ...web.cookie, ...pageGet, Origin: PAGE });
    expect(res.status).toBe(200);
    expect(res.headers.get("Access-Control-Allow-Credentials")).toBeNull();
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(PAGE);
    const preflight = await call("OPTIONS", "/api/brands", {
      Origin: OTHER_ALLOWED,
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": `content-type, ${WEB_CSRF_HEADER.toLowerCase()}`,
    });
    expect(preflight.headers.get("Access-Control-Allow-Credentials")).toBeNull();
    expect(preflight.headers.get("Access-Control-Allow-Origin")).not.toBe("*");
    expect(preflight.headers.get("Access-Control-Allow-Headers")?.toLowerCase()).not.toContain(
      WEB_CSRF_HEADER.toLowerCase(),
    );
  });
});

describe("web-session helpers", () => {
  const token = `sus_${"a".repeat(43)}`;
  const req = (method: string, headers: Record<string, string>) => ({
    method,
    header: (name: string) =>
      Object.entries(headers).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1],
  });

  it("reads exactly one well-formed cookie", () => {
    expect(sessionCookieFrom(`a=b; ${WEB_SESSION_COOKIE}=${token}`)).toBe(token);
    expect(
      sessionCookieFrom(`${WEB_SESSION_COOKIE}=${token}; ${WEB_SESSION_COOKIE}=${token}`),
    ).toBe(null);
    expect(sessionCookieFrom(`studio_session=${token}`)).toBeNull();
    expect(sessionCookieFrom(`${WEB_SESSION_COOKIE}=swt_${"a".repeat(43)}`)).toBeNull();
    expect(sessionCookieFrom(undefined)).toBeNull();
  });

  it("checks Fetch Metadata, Origin and the CSRF token", async () => {
    const allowed = [PAGE];
    const csrf = await csrfTokenFor(token);
    expect(
      await checkCookieRequest(req("GET", { "Sec-Fetch-Site": "same-origin" }), token, allowed),
    ).toEqual({ ok: true });
    expect((await checkCookieRequest(req("GET", {}), token, allowed)).ok).toBe(false);
    expect(
      (
        await checkCookieRequest(
          req("POST", { "Sec-Fetch-Site": "same-origin", Origin: PAGE, [WEB_CSRF_HEADER]: csrf }),
          token,
          allowed,
        )
      ).ok,
    ).toBe(true);
    const noToken = await checkCookieRequest(
      req("POST", { "Sec-Fetch-Site": "same-origin", Origin: PAGE }),
      token,
      allowed,
    );
    expect(noToken).toMatchObject({ ok: false, csrf: true });
    expect(
      pageRequest(req("POST", { "Sec-Fetch-Site": "same-origin", Origin: PAGE }), allowed),
    ).toBe(true);
    expect(pageRequest(req("POST", { Origin: PAGE }), allowed)).toBe(false);
  });
});
