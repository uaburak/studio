import { env, exports } from "cloudflare:workers";
import {
  HealthResponse,
  type PairingCode,
  type PairingResult,
  type SessionIssued,
  type UserWithInvite,
  type WorkerTokenIssued,
} from "@studio/contract";
import { beforeEach, describe, expect, it } from "vitest";
import { api, BASE, expectError, LOCAL, uniq } from "./helpers.ts";

/*
 * The cloud preparation seen from local mode (STUDIO_MODE unset): nothing about today's API
 * changes. Bootstrap does not exist, the Mac stays the only one for the sensitive actions, the
 * shared WORKER_TOKEN keeps working, and worker tokens (`swt_…`) work next to it.
 */

const lan = () => ({ "CF-Connecting-IP": "10.44.0.7", "X-Studio-Gateway": "1" });
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

async function call(method: string, path: string, headers: Record<string, string>, body?: unknown) {
  const res = await exports.default.fetch(`${BASE}${path}`, {
    method,
    headers: { ...headers, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    body: (res.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text) as unknown,
  };
}

beforeEach(async () => {
  await env.DB.prepare("delete from rate_limits").run();
  await env.DB.prepare("delete from pairing_failures").run();
});

describe("local mode stays as it was", () => {
  it("reports mode local on /api/health", async () => {
    const res = await api("GET", "/api/health");
    expect(HealthResponse.parse(res.body).mode).toBe("local");
  });

  it("has no bootstrap route (404), even with a token", async () => {
    const res = await call("POST", "/api/auth/bootstrap", lan(), {
      bootstrapToken: "anything",
      email: "x@example.com",
      name: "X",
      password: "dogru-parola-123",
      deviceName: "Mac",
    });
    expect(res.status).toBe(404);
    expect((await api("POST", "/api/auth/bootstrap", {})).status).toBe(404);
  });

  it("sends no CORS headers and keeps the old origin rule", async () => {
    const res = await call("GET", "/api/brands", { ...LOCAL, Origin: "studio://app" });
    expect(res.status).toBe(200);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
    // A web page with the owner secret is still not the Mac.
    const web = await call("GET", "/api/brands", { ...LOCAL, Origin: "https://evil.example" });
    expect(web.status).toBe(401);
  });

  it("keeps an owner session away from the sensitive actions, however fresh its sign-in", async () => {
    const created = await call("POST", "/api/users", LOCAL, {
      name: "Sahip",
      email: `${uniq("o")}@example.com`,
      role: "owner",
    });
    expect(created.status).toBe(201);
    const accepted = await call("POST", "/api/auth/invites/accept", lan(), {
      token: (created.body as UserWithInvite).invite.token,
      password: "dogru-parola-123",
      deviceName: "iPhone",
      platform: "ios",
    });
    const token = (accepted.body as SessionIssued).token;
    // Reauth works in local mode too, but opens nothing: the Mac itself is the only one.
    expect(
      (
        await call(
          "POST",
          "/api/auth/reauth",
          { ...lan(), ...bearer(token) },
          {
            password: "dogru-parola-123",
          },
        )
      ).status,
    ).toBe(200);
    const mint = await call(
      "POST",
      "/api/workers/tokens",
      { ...lan(), ...bearer(token) },
      {
        name: "Mac",
      },
    );
    expect(mint.status).toBe(403);
    expect((mint.body as { error: { code: string } }).error.code).toBe("forbidden");
    const owner = await call(
      "POST",
      "/api/users",
      { ...lan(), ...bearer(token) },
      {
        name: "İkinci",
        email: `${uniq("o")}@example.com`,
        role: "owner",
      },
    );
    expect(owner.status).toBe(403);
    expect((owner.body as { error: { message: string } }).error.message).toContain("Mac");
    // Pairing codes stay the Mac's.
    expectError(
      {
        ...(await call("POST", "/api/pairing/codes", { ...lan(), ...bearer(token) })),
        headers: new Headers(),
      },
      403,
      "forbidden",
    );
  });
});

describe("worker tokens in local mode", () => {
  it("are minted by the Mac only and work next to the shared WORKER_TOKEN", async () => {
    // A paired phone may list and revoke but not mint.
    const code = await call("POST", "/api/pairing/codes", LOCAL);
    const paired = await call("POST", "/api/pairing/claim", lan(), {
      code: (code.body as PairingCode).code,
      deviceName: "iPhone",
      platform: "ios",
    });
    const device = (paired.body as PairingResult).token;
    expect(
      (await call("POST", "/api/workers/tokens", { ...lan(), ...bearer(device) }, { name: "x" }))
        .status,
    ).toBe(403);
    expect((await call("GET", "/api/workers/tokens", { ...lan(), ...bearer(device) })).status).toBe(
      200,
    );

    const minted = await api<WorkerTokenIssued>("POST", "/api/workers/tokens", { name: "Mac" });
    expect(minted.status, JSON.stringify(minted.body)).toBe(201);
    const audit = await env.DB.prepare(
      "select actor_kind from audit_log where entity_id = ? and action = 'worker_token.create'",
    )
      .bind(minted.body.worker.id)
      .first<{ actor_kind: string }>();
    expect(audit?.actor_kind).toBe("local");

    const shared = await call("GET", "/api/worker/schedules/due", {
      ...lan(),
      ...bearer(env.WORKER_TOKEN),
    });
    expect(shared.status).toBe(200);
    const own = await call("GET", "/api/worker/schedules/due", {
      ...lan(),
      ...bearer(minted.body.token),
    });
    expect(own.status).toBe(200);

    // Revoked: the token stops; the shared one goes on.
    expect(
      (
        await call("DELETE", `/api/workers/tokens/${minted.body.worker.id}`, {
          ...lan(),
          ...bearer(device),
        })
      ).status,
    ).toBe(204);
    expect(
      (await call("GET", "/api/worker/schedules/due", { ...lan(), ...bearer(minted.body.token) }))
        .status,
    ).toBe(401);
    expect(
      (await call("GET", "/api/worker/schedules/due", { ...lan(), ...bearer(env.WORKER_TOKEN) }))
        .status,
    ).toBe(200);
  });
});
