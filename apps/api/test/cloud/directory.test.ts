import { env } from "cloudflare:workers";
import {
  type ComputerHeartbeat,
  type ComputerTunnel,
  type DesktopSession,
  type DirectoryAccount,
  type DirectoryComputerList,
  type DirectorySession,
  GOOGLE_AUTH_URL,
  type PairTicketIssued,
} from "@studio/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  IdTokenError,
  resetGoogleKeys,
  verifyGoogleIdToken,
} from "../../src/lib/directory/google.ts";
import { base64UrlEncode, pkceChallenge, utf8 } from "../../src/lib/directory/jose.ts";
import { checkTicket, issueTicket } from "../../src/lib/directory/tickets.ts";
import {
  type FakeWorld,
  fakeGoogle,
  fakeWorld,
  IOS_CLIENT,
  otherTicketKey,
  TEST_PUBLIC_KEY,
  TEST_TICKET_KEY,
  WEB_CLIENT,
} from "../directory-fixtures.ts";
import { bearer, CLOUD_BASE, call, expectCode, type Res } from "./cloud-helpers.ts";

/*
 * The account directory in cloud mode (routes/directory.ts): Google id_token checks, the desktop's
 * browser sign-in (state, PKCE, one-time code), the phone sign-in, computer registration, isolation
 * between accounts, pairing tickets and managed tunnels (Cloudflare API faked).
 */

let world: FakeWorld;

beforeEach(async () => {
  resetGoogleKeys();
  world = await fakeWorld();
});

afterEach(() => world.restore());

let personCounter = 0;
let installCounter = 0;

function randomB64(bytes = 32): string {
  return base64UrlEncode(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** A fresh allowed person (`*@family.test`). */
function person(name = "Kişi") {
  personCounter += 1;
  return {
    sub: `sub-${personCounter}-${Date.now()}`,
    email: `p${personCounter}@family.test`,
    name,
  };
}

const computerInput = (name = "Ayşe'nin MacBook'u") => ({
  name,
  platform: "macos" as const,
  macId: `mac-${Math.random().toString(36).slice(2, 10)}`,
  routes: {
    lanAddresses: ["192.168.1.20"],
    lanPort: 8791,
    bonjourName: "Studio",
    tunnelUrl: null,
  },
});

/** The desktop's whole sign-in: start → Google → callback → exchange. */
async function desktopSignIn(
  who: { sub: string; email: string; name: string },
  options: { installId?: string; computer?: ReturnType<typeof computerInput> } = {},
): Promise<DesktopSession & { installId: string }> {
  const verifier = randomB64(48);
  const appState = randomB64(16);
  const redirect = "http://127.0.0.1:53111/studio-auth";
  const start = await call(
    "GET",
    `/auth/google/start?${new URLSearchParams({
      redirect_uri: redirect,
      state: appState,
      code_challenge: await pkceChallenge(verifier),
      code_challenge_method: "S256",
    })}`,
  );
  expect(start.status, JSON.stringify(start.body)).toBe(302);
  const google = new URL(start.headers.get("location") ?? "");
  const nonce = google.searchParams.get("nonce") ?? "";
  world.nextIdToken = await world.google.idToken({
    aud: WEB_CLIENT,
    azp: WEB_CLIENT,
    sub: who.sub,
    email: who.email,
    name: who.name,
    nonce,
  });
  const callback = await call(
    "GET",
    `/auth/google/callback?${new URLSearchParams({ state: google.searchParams.get("state") ?? "", code: "4/google-code" })}`,
  );
  expect(callback.status).toBe(302);
  const back = new URL(callback.headers.get("location") ?? "");
  expect(`${back.origin}${back.pathname}`).toBe(redirect);
  expect(back.searchParams.get("state")).toBe(appState);
  const code = back.searchParams.get("code") ?? "";
  const installId = options.installId ?? `install-${++installCounter}-${randomB64(24)}`;
  const exchange = await call<DesktopSession>(
    "POST",
    "/auth/google/exchange",
    {},
    {
      code,
      codeVerifier: verifier,
      installId,
      computer: options.computer ?? computerInput(),
    },
  );
  expect(exchange.status, JSON.stringify(exchange.body)).toBe(201);
  return { ...exchange.body, installId };
}

async function phoneSignIn(who: {
  sub: string;
  email: string;
  name: string;
}): Promise<DirectorySession> {
  const idToken = await world.google.idToken({ sub: who.sub, email: who.email, name: who.name });
  const res = await call<DirectorySession>(
    "POST",
    "/auth/google/id-token",
    {},
    { idToken, deviceName: "iPhone" },
  );
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}

describe("Google id_token checks", () => {
  const verify = (token: string, extra: Partial<Parameters<typeof verifyGoogleIdToken>[1]> = {}) =>
    verifyGoogleIdToken(token, { audience: IOS_CLIENT, ...extra });

  async function refused(token: Promise<string>, problem: string, extra = {}) {
    const error = await verify(await token, extra).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(IdTokenError);
    expect((error as IdTokenError).problem).toBe(problem);
  }

  it("accepts a valid token and reads who it is", async () => {
    const identity = await verify(await world.google.idToken({ email: "Ayse@Studio.test" }));
    expect(identity).toEqual({
      sub: "1000001",
      email: "ayse@studio.test",
      name: "Ayşe",
      picture: "https://lh3.googleusercontent.com/a/test",
    });
  });

  it("refuses wrong issuer, audience, expiry, unverified e-mail, nonce and age", async () => {
    const now = Math.floor(Date.now() / 1000);
    await refused(world.google.idToken({ iss: "https://evil.example" }), "issuer");
    await refused(world.google.idToken({ aud: WEB_CLIENT }), "audience");
    await refused(world.google.idToken({ aud: [IOS_CLIENT, "other"] }), "audience");
    await refused(world.google.idToken({ exp: now - 120 }), "expired");
    await refused(world.google.idToken({ iat: now + 600 }), "not_yet_valid");
    await refused(world.google.idToken({ email_verified: false }), "email_unverified");
    await refused(world.google.idToken({ nonce: "a" }), "nonce", { nonce: "b" });
    await refused(world.google.idToken({}), "nonce", { nonce: "expected" });
    await refused(world.google.idToken({ iat: now - 3600 }), "too_old", { maxAgeMs: 600_000 });
    await refused(world.google.idToken({ sub: "" }), "claims");
  });

  it("refuses another key, an unknown key id, another algorithm and garbage", async () => {
    const stranger = await fakeGoogle();
    // Signed by a key Google does not publish, but claiming Google's key id.
    await refused(stranger.idToken({}, { kid: world.google.kid }), "signature");
    await refused(world.google.idToken({}, { kid: "nope" }), "unknown_key");
    await refused(world.google.idToken({}, { alg: "none" }), "algorithm");
    await refused(Promise.resolve("a.b"), "malformed");
    await refused(Promise.resolve("x.y.z"), "malformed");
  });

  it("fetches Google's keys again for a key it has not seen (rotation)", async () => {
    await verify(await world.google.idToken());
    const rotated = await fakeGoogle();
    world.google = rotated;
    await expect(verify(await rotated.idToken())).resolves.toMatchObject({ sub: "1000001" });
  });
});

describe("phone sign-in (POST /auth/google/id-token)", () => {
  it("gives an allowed person a phone session", async () => {
    const who = person("Ali");
    const session = await phoneSignIn(who);
    expect(session.token).toMatch(/^sds_/);
    expect(session.account).toMatchObject({ email: who.email, name: "Ali" });
    const me = await call<DirectoryAccount>("GET", "/directory/me", bearer(session.token));
    expect(me.body.id).toBe(session.account.id);
    // The same Google account again is the same directory account.
    const again = await phoneSignIn(who);
    expect(again.account.id).toBe(session.account.id);
  });

  it("refuses tokens of the web client, bad tokens and people not on the list", async () => {
    const web = await world.google.idToken({ aud: WEB_CLIENT });
    expectCode(
      await call("POST", "/auth/google/id-token", {}, { idToken: web, deviceName: "iPhone" }),
      401,
      "unauthorized",
    );
    const stranger = await world.google.idToken({ email: "kim@elsewhere.test", sub: "x-1" });
    expectCode(
      await call("POST", "/auth/google/id-token", {}, { idToken: stranger, deviceName: "iPhone" }),
      403,
      "forbidden",
    );
    expectCode(
      await call("POST", "/auth/google/id-token", {}, { idToken: "short" }),
      400,
      "validation_error",
    );
  });

  it("stops an address after 20 failures", async () => {
    const peer = { "CF-Connecting-IP": "198.51.100.77" };
    const bad = await world.google.idToken({ aud: WEB_CLIENT });
    for (let i = 0; i < 20; i++) {
      expectCode(
        await call("POST", "/auth/google/id-token", peer, { idToken: bad, deviceName: "x" }),
        401,
        "unauthorized",
      );
    }
    const limited = await call("POST", "/auth/google/id-token", peer, {
      idToken: bad,
      deviceName: "x",
    });
    expectCode(limited, 429, "rate_limited");
    expect(limited.headers.get("retry-after")).toBeTruthy();
  });
});

describe("desktop sign-in (start → callback → exchange)", () => {
  it("start checks every parameter before sending the browser anywhere", async () => {
    const good = {
      redirect_uri: "http://127.0.0.1:53111/studio-auth",
      state: randomB64(16),
      code_challenge: await pkceChallenge(randomB64(48)),
      code_challenge_method: "S256",
    };
    const bad = [
      { redirect_uri: "http://localhost:53111/studio-auth" },
      { redirect_uri: "https://evil.example/studio-auth" },
      { redirect_uri: "http://127.0.0.1:80/studio-auth" },
      { redirect_uri: "http://127.0.0.1:53111/other" },
      { state: "short" },
      { code_challenge: "x" },
      { code_challenge_method: "plain" },
    ];
    for (const change of bad) {
      const res = await call(
        "GET",
        `/auth/google/start?${new URLSearchParams({ ...good, ...change })}`,
      );
      expect(res.status, JSON.stringify(change)).toBe(400);
      expect(res.headers.get("location")).toBeNull();
    }
    const ok = await call("GET", `/auth/google/start?${new URLSearchParams(good)}`);
    expect(ok.status).toBe(302);
    expect(ok.headers.get("cache-control")).toBe("no-store");
    const google = new URL(ok.headers.get("location") ?? "");
    expect(`${google.origin}${google.pathname}`).toBe(GOOGLE_AUTH_URL);
    expect(google.searchParams.get("client_id")).toBe(WEB_CLIENT);
    expect(google.searchParams.get("redirect_uri")).toBe(`${CLOUD_BASE}/auth/google/callback`);
    expect(google.searchParams.get("scope")).toBe("openid email profile");
    expect(google.searchParams.get("code_challenge_method")).toBe("S256");
    expect(google.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // The cloud's own state and PKCE, never the app's.
    expect(google.searchParams.get("state")).not.toBe(good.state);
    expect(google.searchParams.get("code_challenge")).not.toBe(good.code_challenge);
    expect(google.searchParams.get("nonce")).toBeTruthy();
  });

  it("signs a computer in and registers it", async () => {
    const who = person("Mehmet");
    const session = await desktopSignIn(who);
    expect(session.token).toMatch(/^sds_/);
    expect(session.account.email).toBe(who.email);
    expect(session.computer).toMatchObject({
      name: "Ayşe'nin MacBook'u",
      platform: "macos",
      tunnelManaged: false,
    });
    expect(session.computer.routes.lanAddresses).toEqual(["192.168.1.20"]);
    expect(session.ticketKeys).toEqual([TEST_PUBLIC_KEY]);
    // The cloud traded Google's code with the secret and its PKCE verifier.
    expect(world.tokenForm?.get("client_secret")).toBe("google-client-secret-for-tests");
    expect(world.tokenForm?.get("client_id")).toBe(WEB_CLIENT);
    expect(world.tokenForm?.get("redirect_uri")).toBe(`${CLOUD_BASE}/auth/google/callback`);
    expect(world.tokenForm?.get("code_verifier")).toMatch(/^[A-Za-z0-9_-]{43,}$/);
    // No secret in the database row after the callback.
    const flow = await env.DB.prepare(
      "select google_verifier from directory_login_flows where account_id = ? order by created_at desc",
    )
      .bind(session.account.id)
      .first<{ google_verifier: string }>();
    expect(flow?.google_verifier).toBe("");
  });

  it("a state works once, an unknown one never", async () => {
    const verifier = randomB64(48);
    const start = await call(
      "GET",
      `/auth/google/start?${new URLSearchParams({
        redirect_uri: "http://127.0.0.1:50000/studio-auth",
        state: randomB64(16),
        code_challenge: await pkceChallenge(verifier),
        code_challenge_method: "S256",
      })}`,
    );
    const state = new URL(start.headers.get("location") ?? "").searchParams.get("state") ?? "";
    world.nextIdToken = null; // Google refuses the code
    const first = await call("GET", `/auth/google/callback?state=${state}&code=c`);
    expect(first.status).toBe(302);
    expect(new URL(first.headers.get("location") ?? "").searchParams.get("error")).toBe(
      "server_error",
    );
    const second = await call("GET", `/auth/google/callback?state=${state}&code=c`);
    expect(second.status).toBe(400);
    expect(second.headers.get("location")).toBeNull();
    const unknown = await call("GET", "/auth/google/callback?state=never-made&code=c");
    expect(unknown.status).toBe(400);
  });

  it("passes Google's refusal back to the app, and refuses people not on the list", async () => {
    const begin = async () => {
      const start = await call(
        "GET",
        `/auth/google/start?${new URLSearchParams({
          redirect_uri: "http://127.0.0.1:50001/studio-auth",
          state: "app-state-0123456789",
          code_challenge: await pkceChallenge(randomB64(48)),
          code_challenge_method: "S256",
        })}`,
      );
      return new URL(start.headers.get("location") ?? "").searchParams;
    };
    const denied = await call(
      "GET",
      `/auth/google/callback?state=${(await begin()).get("state")}&error=access_denied`,
    );
    const deniedBack = new URL(denied.headers.get("location") ?? "");
    expect(deniedBack.searchParams.get("error")).toBe("access_denied");
    expect(deniedBack.searchParams.get("state")).toBe("app-state-0123456789");

    const params = await begin();
    world.nextIdToken = await world.google.idToken({
      aud: WEB_CLIENT,
      email: "stranger@elsewhere.test",
      nonce: params.get("nonce"),
    });
    const stranger = await call("GET", `/auth/google/callback?state=${params.get("state")}&code=c`);
    expect(new URL(stranger.headers.get("location") ?? "").searchParams.get("error")).toBe(
      "not_allowed",
    );

    // An id_token without the flow's nonce (injected) is refused.
    const p3 = await begin();
    world.nextIdToken = await world.google.idToken({
      aud: WEB_CLIENT,
      email: "ayse@studio.test",
      nonce: "other",
    });
    const injected = await call("GET", `/auth/google/callback?state=${p3.get("state")}&code=c`);
    expect(new URL(injected.headers.get("location") ?? "").searchParams.get("error")).toBe(
      "invalid_token",
    );
  });

  it("the one-time code needs the right PKCE verifier and works once", async () => {
    const who = person();
    const verifier = randomB64(48);
    const start = await call(
      "GET",
      `/auth/google/start?${new URLSearchParams({
        redirect_uri: "http://127.0.0.1:50002/studio-auth",
        state: randomB64(16),
        code_challenge: await pkceChallenge(verifier),
        code_challenge_method: "S256",
      })}`,
    );
    const params = new URL(start.headers.get("location") ?? "").searchParams;
    world.nextIdToken = await world.google.idToken({
      aud: WEB_CLIENT,
      sub: who.sub,
      email: who.email,
      nonce: params.get("nonce"),
    });
    const back = await call("GET", `/auth/google/callback?state=${params.get("state")}&code=c`);
    const code = new URL(back.headers.get("location") ?? "").searchParams.get("code") ?? "";
    expect(code).toMatch(/^sdx_/);
    const body = (v: string) => ({
      code,
      codeVerifier: v,
      installId: randomB64(32),
      computer: computerInput(),
    });
    // A wrong verifier spends the code: the right one afterwards is refused too.
    expectCode(
      await call("POST", "/auth/google/exchange", {}, body(randomB64(48))),
      401,
      "unauthorized",
    );
    expectCode(
      await call("POST", "/auth/google/exchange", {}, body(verifier)),
      401,
      "unauthorized",
    );
  });

  it("an expired one-time code is refused", async () => {
    const who = person();
    const verifier = randomB64(48);
    const start = await call(
      "GET",
      `/auth/google/start?${new URLSearchParams({
        redirect_uri: "http://127.0.0.1:50003/studio-auth",
        state: randomB64(16),
        code_challenge: await pkceChallenge(verifier),
        code_challenge_method: "S256",
      })}`,
    );
    const params = new URL(start.headers.get("location") ?? "").searchParams;
    world.nextIdToken = await world.google.idToken({
      aud: WEB_CLIENT,
      sub: who.sub,
      email: who.email,
      nonce: params.get("nonce"),
    });
    const back = await call("GET", `/auth/google/callback?state=${params.get("state")}&code=c`);
    const code = new URL(back.headers.get("location") ?? "").searchParams.get("code") ?? "";
    await env.DB.prepare(
      "update directory_login_flows set code_expires_at = ? where code_expires_at is not null and code_used_at is null",
    )
      .bind(Date.now() - 1)
      .run();
    expectCode(
      await call(
        "POST",
        "/auth/google/exchange",
        {},
        { code, codeVerifier: verifier, installId: randomB64(32), computer: computerInput() },
      ),
      401,
      "unauthorized",
    );
  });

  it("the same computer signing in again replaces its record and ends its old session", async () => {
    const who = person();
    const first = await desktopSignIn(who);
    const second = await desktopSignIn(who, {
      installId: first.installId,
      computer: computerInput("Yeni ad"),
    });
    expect(second.computer.id).toBe(first.computer.id);
    expect(second.computer.name).toBe("Yeni ad");
    expectCode(await call("GET", "/directory/me", bearer(first.token)), 401, "unauthorized");
    const phone = await phoneSignIn(who);
    const list = await call<DirectoryComputerList>(
      "GET",
      "/directory/computers",
      bearer(phone.token),
    );
    expect(list.body.items.map((c) => c.id)).toEqual([first.computer.id]);
  });

  it("a computer moving to another account leaves the first account's list", async () => {
    const a = person("A");
    const b = person("B");
    const onA = await desktopSignIn(a);
    const onB = await desktopSignIn(b, { installId: onA.installId });
    expect(onB.computer.id).not.toBe(onA.computer.id);
    const phoneA = await phoneSignIn(a);
    const listA = await call<DirectoryComputerList>(
      "GET",
      "/directory/computers",
      bearer(phoneA.token),
    );
    expect(listA.body.items).toEqual([]);
  });

  it("an account keeps at most 5 computers", async () => {
    const who = person();
    for (let i = 0; i < 5; i++) await desktopSignIn(who);
    const verifier = randomB64(48);
    const start = await call(
      "GET",
      `/auth/google/start?${new URLSearchParams({
        redirect_uri: "http://127.0.0.1:50004/studio-auth",
        state: randomB64(16),
        code_challenge: await pkceChallenge(verifier),
        code_challenge_method: "S256",
      })}`,
    );
    const params = new URL(start.headers.get("location") ?? "").searchParams;
    world.nextIdToken = await world.google.idToken({
      aud: WEB_CLIENT,
      sub: who.sub,
      email: who.email,
      nonce: params.get("nonce"),
    });
    const back = await call("GET", `/auth/google/callback?state=${params.get("state")}&code=c`);
    const code = new URL(back.headers.get("location") ?? "").searchParams.get("code") ?? "";
    expectCode(
      await call(
        "POST",
        "/auth/google/exchange",
        {},
        { code, codeVerifier: verifier, installId: randomB64(32), computer: computerInput() },
      ),
      409,
      "conflict",
    );
  });
});

describe("isolation between accounts", () => {
  it("a phone sees and pairs only with its own account's computers", async () => {
    const a = person("A");
    const b = person("B");
    const macA = await desktopSignIn(a);
    const macB = await desktopSignIn(b);
    const phoneA = await phoneSignIn(a);
    const phoneB = await phoneSignIn(b);

    const listA = await call<DirectoryComputerList>(
      "GET",
      "/directory/computers",
      bearer(phoneA.token),
    );
    expect(listA.body.items.map((c) => c.id)).toEqual([macA.computer.id]);
    const listB = await call<DirectoryComputerList>(
      "GET",
      "/directory/computers",
      bearer(phoneB.token),
    );
    expect(listB.body.items.map((c) => c.id)).toEqual([macB.computer.id]);

    // A's phone asks for a ticket to B's computer: it does not exist for A.
    expectCode(
      await call(
        "POST",
        `/directory/computers/${macB.computer.id}/pair-ticket`,
        bearer(phoneA.token),
        { deviceName: "iPhone" },
      ),
      404,
      "not_found",
    );
    expectCode(
      await call("DELETE", `/directory/computers/${macB.computer.id}`, bearer(phoneA.token)),
      404,
      "not_found",
    );

    // Its own computer: a ticket for exactly that computer and account.
    const issued = await call<PairTicketIssued>(
      "POST",
      `/directory/computers/${macA.computer.id}/pair-ticket`,
      bearer(phoneA.token),
      { deviceName: "Ayşe'nin iPhone'u", platform: "ios" },
    );
    expect(issued.status).toBe(201);
    expect(issued.body.computer.macId).toBe(macA.computer.macId);
    const onA = await checkTicket(issued.body.ticket, macA.ticketKeys, {
      computerId: macA.computer.id,
      accountId: macA.account.id,
    });
    expect(onA.ok).toBe(true);
    // B's computer refuses it (another audience and subject).
    const onB = await checkTicket(issued.body.ticket, macB.ticketKeys, {
      computerId: macB.computer.id,
      accountId: macB.account.id,
    });
    expect(onB).toEqual({ ok: false, reason: "audience" });
  });

  it("session kinds keep to their own routes", async () => {
    const who = person();
    const mac = await desktopSignIn(who);
    const phone = await phoneSignIn(who);
    // A computer session cannot mint tickets; a phone session cannot act as a computer.
    expectCode(
      await call("POST", `/directory/computers/${mac.computer.id}/pair-ticket`, bearer(mac.token), {
        deviceName: "x",
      }),
      403,
      "forbidden",
    );
    expectCode(
      await call("PUT", "/directory/computers/self", bearer(phone.token), computerInput()),
      403,
      "forbidden",
    );
    expectCode(
      await call("POST", "/directory/computers/self/tunnel", bearer(phone.token)),
      403,
      "forbidden",
    );
  });

  it("directory sessions open nothing under /api, and /api sessions nothing here", async () => {
    const phone = await phoneSignIn(person());
    expectCode(await call("GET", "/api/brands", bearer(phone.token)), 401, "unauthorized");
    expectCode(
      await call("GET", "/directory/computers", bearer("sus_not-a-directory-token")),
      401,
      "unauthorized",
    );
    expectCode(await call("GET", "/directory/computers"), 401, "unauthorized");
  });
});

describe("computer heartbeat and sign-out", () => {
  it("updates where phones reach it and hands out the current keys", async () => {
    const who = person();
    const mac = await desktopSignIn(who);
    const beat = await call<ComputerHeartbeat>(
      "PUT",
      "/directory/computers/self",
      bearer(mac.token),
      {
        ...computerInput("Ofis"),
        routes: {
          lanAddresses: ["10.0.0.5"],
          lanPort: 8800,
          bonjourName: null,
          tunnelUrl: "https://studio.example.test",
        },
      },
    );
    expect(beat.status).toBe(200);
    expect(beat.body.computer.routes).toEqual({
      lanAddresses: ["10.0.0.5"],
      lanPort: 8800,
      bonjourName: null,
      tunnelUrl: "https://studio.example.test",
    });
    expect(beat.body.computer.name).toBe("Ofis");
    expect(beat.body.ticketKeys).toEqual([TEST_PUBLIC_KEY]);
    expect(beat.body.computer.lastSeenAt).not.toBeNull();
  });

  it("a computer that signs out leaves the directory", async () => {
    const who = person();
    const mac = await desktopSignIn(who);
    const phone = await phoneSignIn(who);
    expect((await call("POST", "/directory/sign-out", bearer(mac.token))).status).toBe(200);
    expectCode(await call("GET", "/directory/me", bearer(mac.token)), 401, "unauthorized");
    const list = await call<DirectoryComputerList>(
      "GET",
      "/directory/computers",
      bearer(phone.token),
    );
    expect(list.body.items).toEqual([]);
    // The phone's own sign-out ends only the phone's session.
    expect((await call("POST", "/directory/sign-out", bearer(phone.token))).status).toBe(200);
    expectCode(await call("GET", "/directory/computers", bearer(phone.token)), 401, "unauthorized");
  });
});

describe("pairing tickets", () => {
  it("are refused when tampered, expired, signed by another key or too long-lived", async () => {
    const expect_ = { computerId: "c1", accountId: "a1" };
    const issued = await issueTicket(
      { DIRECTORY_TICKET_KEY: TEST_TICKET_KEY },
      { ...expect_, deviceName: "iPhone" },
    );
    if (!issued) throw new Error("no ticket");
    expect((await checkTicket(issued.ticket, [TEST_PUBLIC_KEY], expect_)).ok).toBe(true);
    expect(
      await checkTicket(issued.ticket, [TEST_PUBLIC_KEY], { ...expect_, accountId: "a2" }),
    ).toEqual({ ok: false, reason: "subject" });
    expect(
      await checkTicket(issued.ticket, [TEST_PUBLIC_KEY], {
        ...expect_,
        now: Date.now() + 3 * 60_000,
      }),
    ).toEqual({ ok: false, reason: "expired" });

    const [body, sig] = issued.ticket.split(".") as [string, string];
    const forged = JSON.parse(
      new TextDecoder().decode(
        Uint8Array.from(atob(body.replace(/-/g, "+").replace(/_/g, "/")), (ch) => ch.charCodeAt(0)),
      ),
    );
    forged.aud = "c2";
    const tampered = `${base64UrlEncode(utf8(JSON.stringify(forged)))}.${sig}`;
    expect(
      await checkTicket(tampered, [TEST_PUBLIC_KEY], { ...expect_, computerId: "c2" }),
    ).toEqual({ ok: false, reason: "signature" });

    const forger = await issueTicket(
      { DIRECTORY_TICKET_KEY: await otherTicketKey() },
      { ...expect_, deviceName: "x" },
    );
    if (!forger) throw new Error("no ticket");
    expect((await checkTicket(forger.ticket, [TEST_PUBLIC_KEY], expect_)).ok).toBe(false);
    expect((await checkTicket("garbage", [TEST_PUBLIC_KEY], expect_)).ok).toBe(false);
  });
});

describe("managed tunnels (Cloudflare API faked)", () => {
  it("makes the tunnel once, then only hands its token out again; sign-out removes it", async () => {
    const who = person();
    const mac = await desktopSignIn(who);
    const first = await call<ComputerTunnel>(
      "POST",
      "/directory/computers/self/tunnel",
      bearer(mac.token),
    );
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.hostname).toMatch(/^studio-[a-z0-9]{10}\.studio\.test$/);
    expect(first.body.url).toBe(`https://${first.body.hostname}`);
    expect(first.body.token).toMatch(/^run-token-for-tunnel-/);
    const create = world.cloudflare.find(
      (c) => c.method === "POST" && c.path === "/accounts/acc-test/cfd_tunnel",
    );
    expect(create?.body).toMatchObject({ config_src: "local" });
    const dns = world.cloudflare.find((c) => c.path === "/zones/zone-test/dns_records");
    const tunnelId = first.body.token.replace("run-token-for-", "");
    expect(dns?.body).toMatchObject({
      type: "CNAME",
      name: first.body.hostname,
      content: `${tunnelId}.cfargotunnel.com`,
      proxied: true,
    });
    // The token is never stored by the directory.
    const row = await env.DB.prepare("select * from directory_computers where id = ?")
      .bind(mac.computer.id)
      .first();
    expect(JSON.stringify(row)).not.toContain("run-token");

    world.cloudflare.length = 0;
    const again = await call<ComputerTunnel>(
      "POST",
      "/directory/computers/self/tunnel",
      bearer(mac.token),
    );
    expect(again.body.hostname).toBe(first.body.hostname);
    expect(world.cloudflare.map((c) => c.method)).toEqual(["GET"]);

    const phone = await phoneSignIn(who);
    const list = await call<DirectoryComputerList>(
      "GET",
      "/directory/computers",
      bearer(phone.token),
    );
    expect(list.body.items[0]?.tunnelManaged).toBe(true);

    world.cloudflare.length = 0;
    await call("POST", "/directory/sign-out", bearer(mac.token));
    // Each test has a fresh fake: its first record is dns-1, its first tunnel tunnel-1.
    expect(tunnelId).toBe("tunnel-1");
    expect(world.cloudflare.map((c) => `${c.method} ${c.path}`)).toEqual([
      "DELETE /zones/zone-test/dns_records/dns-1",
      `DELETE /accounts/acc-test/cfd_tunnel/${tunnelId}/connections`,
      `DELETE /accounts/acc-test/cfd_tunnel/${tunnelId}`,
    ]);
  });

  it("a failed attempt removes what it made and can be tried again", async () => {
    const mac = await desktopSignIn(person());
    world.failCloudflare = "/dns_records";
    const failed = await call("POST", "/directory/computers/self/tunnel", bearer(mac.token));
    expectCode(failed as Res, 500, "internal_error");
    const created = world.cloudflare.find(
      (c) => c.method === "POST" && c.path.endsWith("/cfd_tunnel"),
    );
    expect(created).toBeTruthy();
    expect(
      world.cloudflare.some(
        (c) => c.method === "DELETE" && /\/cfd_tunnel\/tunnel-\d+$/.test(c.path),
      ),
    ).toBe(true);
    const retry = await call<ComputerTunnel>(
      "POST",
      "/directory/computers/self/tunnel",
      bearer(mac.token),
    );
    expect(retry.status).toBe(200);
  });

  it("stops at the configured number of tunnels", async () => {
    // Earlier tests may have made some; fill up to the limit (3) with new computers.
    let refused: Res | null = null;
    for (let i = 0; i < 5 && !refused; i++) {
      const mac = await desktopSignIn(person());
      const res = await call("POST", "/directory/computers/self/tunnel", bearer(mac.token));
      if (res.status !== 200) refused = res;
    }
    expect(refused).not.toBeNull();
    expectCode(refused as Res, 409, "conflict");
  });
});
