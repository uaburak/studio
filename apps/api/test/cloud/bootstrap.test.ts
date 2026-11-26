import { env } from "cloudflare:workers";
import { DEFAULT_TENANT_ID, type SessionIssued } from "@studio/contract";
import { beforeAll, describe, expect, it } from "vitest";
import { BOOTSTRAP_TOKEN, bearer, call, expectCode, PASSWORD } from "./cloud-helpers.ts";

/*
 * POST /api/auth/bootstrap: the first owner of a fresh cloud deployment, once, with the
 * deployment's STUDIO_BOOTSTRAP_TOKEN. (Local mode answers 404: test/cloud-prep.test.ts.)
 */

const body = (overrides: Record<string, unknown> = {}) => ({
  bootstrapToken: BOOTSTRAP_TOKEN,
  email: "sahip@example.com",
  name: "Burak",
  password: PASSWORD,
  deviceName: "Kurulum",
  platform: "macos",
  ...overrides,
});

beforeAll(async () => {
  // A fresh deployment: no owner yet.
  await env.DB.prepare("delete from users where role = 'owner'").run();
  await env.DB.prepare("delete from rate_limits").run();
});

describe("bootstrap", () => {
  it("refuses a wrong or missing token, then creates the first owner once", async () => {
    expectCode(
      await call("POST", "/api/auth/bootstrap", {}, body({ bootstrapToken: "yanlis" })),
      401,
      "unauthorized",
    );
    expectCode(
      await call(
        "POST",
        "/api/auth/bootstrap",
        {},
        body({ bootstrapToken: `${BOOTSTRAP_TOKEN}x` }),
      ),
      401,
      "unauthorized",
    );
    expect(
      (await call("POST", "/api/auth/bootstrap", {}, body({ bootstrapToken: "" }))).status,
    ).toBe(400);
    const owners = await env.DB.prepare(
      "select count(*) as n from users where role = 'owner'",
    ).first<{
      n: number;
    }>();
    expect(owners?.n).toBe(0);

    const first = await call<SessionIssued>("POST", "/api/auth/bootstrap", {}, body());
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.user).toMatchObject({
      email: "sahip@example.com",
      name: "Burak",
      role: "owner",
      tenantId: DEFAULT_TENANT_ID,
      status: "active",
    });
    expect(first.body.token).toMatch(/^sus_/);

    // The session works and may do the sensitive actions right away (fresh password check).
    expect((await call("GET", "/api/auth/me", bearer(first.body.token))).status).toBe(200);
    const minted = await call("POST", "/api/workers/tokens", bearer(first.body.token), {
      name: "Bulut worker",
    });
    expect(minted.status, JSON.stringify(minted.body)).toBe(201);

    // The owner signs in with the password set here.
    const login = await call<SessionIssued>(
      "POST",
      "/api/auth/login",
      {},
      {
        email: "sahip@example.com",
        password: PASSWORD,
        deviceName: "iPhone",
        platform: "ios",
      },
    );
    expect(login.status).toBe(200);

    // Recorded in the audit log as the new owner's own act.
    const audit = await env.DB.prepare(
      "select actor_kind, actor_label from audit_log where action = 'user.create' and entity_id = ?",
    )
      .bind(first.body.user.id)
      .first<{ actor_kind: string; actor_label: string }>();
    expect(audit).toEqual({ actor_kind: "user", actor_label: "Burak" });
  });

  it("answers 409 as soon as an owner exists, whatever the token", async () => {
    for (const token of [BOOTSTRAP_TOKEN, "yanlis"]) {
      expectCode(
        await call(
          "POST",
          "/api/auth/bootstrap",
          {},
          body({ bootstrapToken: token, email: "ikinci@example.com" }),
        ),
        409,
        "conflict",
      );
    }
    const owners = await env.DB.prepare(
      "select count(*) as n from users where role = 'owner'",
    ).first<{
      n: number;
    }>();
    expect(owners?.n).toBe(1);
  });

  it("rate-limits wrong tokens per client address", async () => {
    await env.DB.prepare("delete from users where role = 'owner'").run();
    await env.DB.prepare("delete from rate_limits").run();
    const peer = { "CF-Connecting-IP": "198.51.100.77" };
    for (let i = 0; i < 10; i++) {
      expectCode(
        await call("POST", "/api/auth/bootstrap", peer, body({ bootstrapToken: `yanlis-${i}` })),
        401,
        "unauthorized",
      );
    }
    const limited = await call("POST", "/api/auth/bootstrap", peer, body());
    expectCode(limited, 429, "rate_limited");
    expect(limited.headers.get("Retry-After")).toBeTruthy();
    // Another address is not affected.
    expect((await call("POST", "/api/auth/bootstrap", {}, body())).status).toBe(200);
  });
});
