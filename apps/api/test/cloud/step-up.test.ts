import { env } from "cloudflare:workers";
import type { ReauthResult, SocialAccount, UserWithInvite } from "@studio/contract";
import { beforeEach, describe, expect, it } from "vitest";
import { ageReauth, bearer, call, expectCode, PASSWORD, signedIn } from "./cloud-helpers.ts";

/*
 * Step-up: in cloud mode the sensitive actions (`requireLocal` in local mode) are open to an
 * `owner` session whose password was checked in the last 10 minutes; `403 reauth_required`
 * otherwise, until POST /api/auth/reauth.
 */

beforeEach(async () => {
  await env.DB.prepare("delete from rate_limits").run();
});

async function brandAndAccount(token: string) {
  const brand = await call<{ id: string }>("POST", "/api/brands", bearer(token), {
    name: "Adım Marka",
    slug: `adim-${crypto.randomUUID().slice(0, 8)}`,
  });
  expect(brand.status).toBe(201);
  const account = await call<SocialAccount>("POST", "/api/social-accounts", bearer(token), {
    brandId: brand.body.id,
    platform: "instagram",
    handle: "@adim",
  });
  expect(account.status, JSON.stringify(account.body)).toBe(201);
  return account.body;
}

describe("step-up", () => {
  it("opens the sensitive actions to an owner session right after sign-in", async () => {
    const owner = await signedIn("owner");
    const minted = await call("POST", "/api/workers/tokens", bearer(owner.token), { name: "Mac" });
    expect(minted.status, JSON.stringify(minted.body)).toBe(201);
    const account = await brandAndAccount(owner.token);
    const put = await call("PUT", `/api/social-accounts/${account.id}/token`, bearer(owner.token), {
      accessToken: "EAAG-step-up-token",
    });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    // Recorded as the owner's act, not the Mac's.
    const audit = await env.DB.prepare(
      "select actor_kind, actor_id from audit_log where action = 'social_account.connect' and entity_id = ?",
    )
      .bind(account.id)
      .first<{ actor_kind: string; actor_id: string }>();
    expect(audit).toEqual({ actor_kind: "user", actor_id: owner.userId });
  });

  it("asks for the password again when the last check is older than 10 minutes", async () => {
    const owner = await signedIn("owner");
    const account = await brandAndAccount(owner.token);
    await ageReauth(owner.sessionId, 11);

    const sensitive: [string, string, unknown][] = [
      ["POST", "/api/workers/tokens", { name: "Mac" }],
      ["PUT", `/api/social-accounts/${account.id}/token`, { accessToken: "EAAG-x" }],
      ["PUT", "/api/publishing/cloud", { url: "https://publisher.example", token: "x".repeat(40) }],
      ["DELETE", "/api/publishing/cloud", undefined],
      ["POST", "/api/social-accounts/meta/discover", {}],
      ["POST", "/api/social-accounts/linkedin/connect", {}],
      ["POST", "/api/users", { name: "İkinci Sahip", email: "ikinci@example.com", role: "owner" }],
    ];
    for (const [method, path, payload] of sensitive) {
      const res = await call(method, path, bearer(owner.token), payload);
      expectCode(res, 403, "reauth_required");
    }
    // Owner settings that are not sensitive need no step-up.
    expect((await call("GET", "/api/workers/tokens", bearer(owner.token))).status).toBe(200);
    expect((await call("GET", "/api/brands", bearer(owner.token))).status).toBe(200);
    // Member accounts are still created without step-up (only `owner` accounts are sensitive).
    const member = await call<UserWithInvite>("POST", "/api/users", bearer(owner.token), {
      name: "Ekip",
      email: `ekip-${crypto.randomUUID().slice(0, 8)}@example.com`,
      role: "member",
    });
    expect(member.status, JSON.stringify(member.body)).toBe(201);

    // A wrong password does not help; the right one opens them for 10 minutes.
    expectCode(
      await call("POST", "/api/auth/reauth", bearer(owner.token), { password: "yanlis-parola" }),
      401,
      "unauthorized",
    );
    expectCode(
      await call("POST", "/api/workers/tokens", bearer(owner.token), { name: "Mac" }),
      403,
      "reauth_required",
    );
    const reauth = await call<ReauthResult>("POST", "/api/auth/reauth", bearer(owner.token), {
      password: PASSWORD,
    });
    expect(reauth.status, JSON.stringify(reauth.body)).toBe(200);
    expect(Date.parse(reauth.body.validUntil) - Date.parse(reauth.body.reauthenticatedAt)).toBe(
      10 * 60_000,
    );
    expect(
      (await call("POST", "/api/workers/tokens", bearer(owner.token), { name: "Mac" })).status,
    ).toBe(201);
    const owner2 = await call<UserWithInvite>("POST", "/api/users", bearer(owner.token), {
      name: "İkinci Sahip",
      email: `sahip2-${crypto.randomUUID().slice(0, 8)}@example.com`,
      role: "owner",
    });
    expect(owner2.status, JSON.stringify(owner2.body)).toBe(201);

    // And closes again once the window has passed.
    await ageReauth(owner.sessionId, 10.5);
    expectCode(
      await call("POST", "/api/workers/tokens", bearer(owner.token), { name: "Mac" }),
      403,
      "reauth_required",
    );
  });

  it("is per session: reauth on one session does not open another", async () => {
    const owner = await signedIn("owner");
    const second = await call<{ token: string }>(
      "POST",
      "/api/auth/login",
      {},
      {
        email: owner.email,
        password: PASSWORD,
        deviceName: "iPhone",
        platform: "ios",
      },
    );
    expect(second.status).toBe(200);
    await ageReauth(owner.sessionId, 30);
    expectCode(
      await call("POST", "/api/workers/tokens", bearer(owner.token), { name: "Mac" }),
      403,
      "reauth_required",
    );
    expect(
      (await call("POST", "/api/workers/tokens", bearer(second.body.token), { name: "iPhone" }))
        .status,
    ).toBe(201);
  });

  it("never opens them to a member, however recent its password check", async () => {
    const member = await signedIn("member");
    expectCode(
      await call("POST", "/api/workers/tokens", bearer(member.token), { name: "Mac" }),
      403,
      "forbidden",
    );
    const reauth = await call("POST", "/api/auth/reauth", bearer(member.token), {
      password: PASSWORD,
    });
    expect(reauth.status).toBe(200);
    expectCode(
      await call("POST", "/api/workers/tokens", bearer(member.token), { name: "Mac" }),
      403,
      "forbidden",
    );
  });

  it("counts wrong reauth passwords towards the sign-in limit", async () => {
    const owner = await signedIn("owner");
    for (let i = 0; i < 10; i++) {
      expectCode(
        await call("POST", "/api/auth/reauth", bearer(owner.token), { password: `yanlis-${i}` }),
        401,
        "unauthorized",
      );
    }
    expectCode(
      await call("POST", "/api/auth/reauth", bearer(owner.token), { password: PASSWORD }),
      429,
      "rate_limited",
    );
  });
});
