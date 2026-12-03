import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import app from "../../src/index.ts";
import { sha256Hex } from "../../src/lib/crypto.ts";
import { WEB_BINDING_PROPS, WEB_CLIENT_IP_HEADER } from "../../src/middleware/access.ts";
import { CLOUD_BASE } from "./cloud-helpers.ts";

/*
 * The client address behind the per-address limits (sign-in, invites, bootstrap, OAuth redirects).
 * Straight from the internet it is Cloudflare's `CF-Connecting-IP`; through the web app's Worker
 * (app.burakkoc.net → service binding) it is `X-Studio-Client-IP`, believed only when the binding's
 * `ctx.props` say so — a forged header sent straight to the API changes nothing.
 */

const WRONG_LOGIN = {
  email: "yok@example.com",
  password: "yanlis-parola-123",
  deviceName: "Test",
};

beforeEach(async () => {
  await env.DB.prepare("delete from rate_limits").run();
});

/** Which client addresses the sign-in counter has seen. */
async function counted(...addresses: string[]): Promise<Record<string, boolean>> {
  const out: Record<string, boolean> = {};
  for (const address of addresses) {
    const row = await env.DB.prepare("select count from rate_limits where key = ?")
      .bind(`login:client:${await sha256Hex(address)}`)
      .first<{ count: number }>();
    out[address] = (row?.count ?? 0) > 0;
  }
  return out;
}

function login(headers: Record<string, string>): Request {
  return new Request(`${CLOUD_BASE}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(WRONG_LOGIN),
  });
}

/** A call as the runtime makes it through a service binding: `ctx.props` from the caller's config. */
async function throughBinding(request: Request, props: unknown): Promise<Response> {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (p: Promise<unknown>) => void pending.push(p.catch(() => undefined)),
    passThroughOnException: () => undefined,
    props,
  };
  const res = await app.fetch(request, env, ctx as unknown as ExecutionContext);
  await Promise.all(pending);
  return res;
}

describe("the client address of the per-address limits", () => {
  it("straight to the API: Cloudflare's CF-Connecting-IP, a forged X-Studio-Client-IP is ignored", async () => {
    const res = await exports.default.fetch(
      login({ "CF-Connecting-IP": "203.0.113.10", [WEB_CLIENT_IP_HEADER]: "198.51.100.10" }),
    );
    expect(res.status).toBe(401);
    expect(await counted("203.0.113.10", "198.51.100.10")).toEqual({
      "203.0.113.10": true,
      "198.51.100.10": false,
    });
  });

  it("through the web app's binding (its props): the address that Worker wrote", async () => {
    const res = await throughBinding(
      login({ "CF-Connecting-IP": "203.0.113.20", [WEB_CLIENT_IP_HEADER]: "198.51.100.20" }),
      { ...WEB_BINDING_PROPS },
    );
    expect(res.status).toBe(401);
    expect(await counted("198.51.100.20", "203.0.113.20")).toEqual({
      "198.51.100.20": true,
      "203.0.113.20": false,
    });
  });

  it("other props, or none, do not make the header believable", async () => {
    for (const [i, props] of [{ via: "baska" }, {}, undefined, "studio-web"].entries()) {
      const res = await throughBinding(
        login({
          "CF-Connecting-IP": `203.0.113.${30 + i}`,
          [WEB_CLIENT_IP_HEADER]: "198.51.100.30",
        }),
        props,
      );
      expect(res.status).toBe(401);
      expect(await counted(`203.0.113.${30 + i}`)).toEqual({ [`203.0.113.${30 + i}`]: true });
    }
    expect(await counted("198.51.100.30")).toEqual({ "198.51.100.30": false });
  });
});
