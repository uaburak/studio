import { abortAllDurableObjects } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  DEFAULT_TENANT_ID,
  type MirrorItem,
  placeholderEmail,
  type SessionIssued,
  type WebSession,
} from "@studio/contract";
import { beforeEach, describe, expect, it } from "vitest";
import { newId } from "../../src/lib/ids.ts";
import { hashPassword } from "../../src/lib/passwords.ts";
import { bearer, call, expectCode } from "./cloud-helpers.ts";
import { batch, mirrorToken } from "./mirror-fixtures.ts";

/*
 * Usernames in the cloud (2026-12-04): accounts made on the Mac with a username and a password
 * arrive through the mirror and sign in here (bearer and the web app's cookie); the newer password
 * of the two sides wins (`password_set_at`); a column the cloud does not know is ignored.
 */

const PAGE = "https://app.studio.test";
const fromPage = { "Sec-Fetch-Site": "same-origin", Origin: PAGE };

beforeEach(async () => {
  await abortAllDurableObjects();
  await env.DB.prepare("delete from rate_limits").run();
});

let counter = 0;
const uname = () => `Musteri_${Date.now().toString(36)}${counter++}`;

function brandRow(id: string, now: number): MirrorItem {
  return {
    op: "upsert",
    table: "brands",
    row: {
      id,
      name: "Gituar",
      slug: `gituar-${id.slice(-8)}`,
      default_language: "tr",
      status: "active",
      tenant_id: DEFAULT_TENANT_ID,
      created_at: now,
      updated_at: now,
    },
  };
}

function customerRow(
  id: string,
  username: string,
  passwordHash: string,
  at: number,
  extra: Record<string, string | number | null> = {},
): MirrorItem {
  return {
    op: "upsert",
    table: "users",
    row: {
      id,
      tenant_id: DEFAULT_TENANT_ID,
      email: placeholderEmail(id),
      name: "Müşteri",
      role: "client",
      password_hash: passwordHash,
      disabled_at: null,
      created_at: at,
      updated_at: at,
      username,
      password_set_at: at,
      ...extra,
    },
  };
}

function signIn(identifier: string, password: string) {
  return call<SessionIssued>(
    "POST",
    "/api/auth/login",
    {},
    { identifier, password, deviceName: "iPhone", platform: "ios" },
  );
}

async function macCustomer() {
  const { m } = await mirrorToken();
  const now = Date.now();
  const brandId = newId();
  const userId = newId();
  const username = uname();
  const first = await batch(m, [
    brandRow(brandId, now),
    customerRow(userId, username, await hashPassword("1234567s"), now),
    {
      op: "replace",
      table: "user_brands",
      parentId: userId,
      rows: [{ user_id: userId, brand_id: brandId, created_at: now }],
    },
  ]);
  expect(first.rejected).toEqual([]);
  return { m, userId, username, brandId, now };
}

describe("usernames in the cloud", () => {
  it("signs a mirrored username account in (bearer and web cookie), e-mail null", async () => {
    const { username } = await macCustomer();
    const res = await signIn(username.toLowerCase(), "1234567s");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.user).toMatchObject({ username, email: null, role: "client" });
    expect((await call("GET", "/api/client/brands", bearer(res.body.token))).status).toBe(200);

    const web = await call<WebSession>("POST", "/api/auth/web/login", fromPage, {
      identifier: username.toUpperCase(),
      password: "1234567s",
      deviceName: "Safari",
    });
    expect(web.status, JSON.stringify(web.body)).toBe(200);
    expect(web.body.user.username).toBe(username);
    expect(web.headers.get("Set-Cookie")).toContain("__Host-studio_session=");
    expect(JSON.stringify(web.body)).not.toContain("1234567s");

    const wrong = await call("POST", "/api/auth/web/login", fromPage, {
      identifier: username,
      password: "yanlis-parola",
      deviceName: "Safari",
    });
    expectCode(wrong, 401, "unauthorized");
  });

  it("keeps the newer password of the two sides", async () => {
    const { m, userId, username, now } = await macCustomer();
    // The owner sets a new password on the Mac: it reaches the cloud.
    const reset = now + 1;
    const pushed = await batch(m, [
      customerRow(userId, username, await hashPassword("mac-yeni-parola"), reset),
    ]);
    expect(pushed.rejected).toEqual([]);
    expectCode(await signIn(username, "1234567s"), 401, "unauthorized");
    const signedIn = await signIn(username, "mac-yeni-parola");
    expect(signedIn.status).toBe(200);

    // The customer changes it in the cloud.
    const changed = await call("POST", "/api/auth/password", bearer(signedIn.body.token), {
      currentPassword: "mac-yeni-parola",
      newPassword: "bulut-parolasi",
    });
    expect(changed.status, JSON.stringify(changed.body)).toBe(204);
    // A later copy from the Mac (a new name there, the Mac's older password) keeps the cloud's.
    const later = Date.now() + 5_000;
    const again = await batch(m, [
      customerRow(userId, username, await hashPassword("mac-yeni-parola"), later, {
        name: "Müşteri Hanım",
        password_set_at: reset,
      }),
    ]);
    expect(again.rejected).toEqual([]);
    const row = await env.DB.prepare("select name, username from users where id = ?")
      .bind(userId)
      .first<{ name: string; username: string }>();
    expect(row).toEqual({ name: "Müşteri Hanım", username });
    expect((await signIn(username, "bulut-parolasi")).status).toBe(200);
    expectCode(await signIn(username, "mac-yeni-parola"), 401, "unauthorized");
  });

  it("follows a username change made on the Mac and ignores columns it does not know", async () => {
    const { m, userId, username, now } = await macCustomer();
    const renamed = `${username}_yeni`;
    const res = await batch(m, [
      customerRow(userId, renamed, await hashPassword("1234567s"), now + 1_000, {
        password_set_at: now,
        // A column of a newer Mac: ignored, the row still goes in.
        future_column: "x",
      }),
    ]);
    expect(res.rejected).toEqual([]);
    expectCode(await signIn(username, "1234567s"), 401, "unauthorized");
    expect((await signIn(renamed, "1234567s")).status).toBe(200);
  });
});
