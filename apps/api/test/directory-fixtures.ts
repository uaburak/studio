import { GOOGLE_JWKS_URL, GOOGLE_TOKEN_URL, type TicketKey } from "@studio/contract";
import { vi } from "vitest";
import { base64UrlEncode, utf8 } from "../src/lib/directory/jose.ts";

/*
 * Test doubles of the account directory: the ticket key vitest.config.ts binds in the `cloud`
 * project, a fake Google (its own RSA key, JWKS and token endpoint) and a fake Cloudflare API.
 * Every outside call goes through `globalThis.fetch`, which the tests replace; nothing reaches
 * Google or Cloudflare.
 */

/** The same throwaway key as vitest.config.ts's DIRECTORY_TICKET_KEY. */
export const TEST_TICKET_KEY = JSON.stringify({
  kid: "test-key-1",
  kty: "EC",
  crv: "P-256",
  x: "TbR3qlearjo1ygOqaDw1k9C-dxjTHbfhley1iD-dywo",
  y: "0rtPGJkwToSzGXU7wkdIvm3mx6hVnYMG0zWiutftXQ4",
  d: "fcoHgELORfTik8uBi4xt-RAXrIxhARDn2HJiRUx6TI8",
});

export const TEST_PUBLIC_KEY: TicketKey = {
  kid: "test-key-1",
  kty: "EC",
  crv: "P-256",
  x: "TbR3qlearjo1ygOqaDw1k9C-dxjTHbfhley1iD-dywo",
  y: "0rtPGJkwToSzGXU7wkdIvm3mx6hVnYMG0zWiutftXQ4",
};

/** Another P-256 key (a forger's), private JWK with kid "test-key-1" too. */
export async function otherTicketKey(kid = "test-key-1"): Promise<string> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey;
  return JSON.stringify({ kid, kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y, d: jwk.d });
}

export const WEB_CLIENT =
  "235195246557-9pga648lhnjhjr84bc1ps15em4obb5cn.apps.googleusercontent.com";
export const IOS_CLIENT =
  "235195246557-g9bqgs5s4fectpn3pdjuq71dkhvkgfkf.apps.googleusercontent.com";

export interface FakeGoogle {
  kid: string;
  jwks: { keys: JsonWebKey[] };
  /** A signed id_token; `claims` override the defaults (a valid token of `email`). */
  idToken(
    claims?: Record<string, unknown>,
    options?: { kid?: string; alg?: string },
  ): Promise<string>;
}

let googleCounter = 0;

export async function fakeGoogle(): Promise<FakeGoogle> {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const publicJwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  const kid = `google-test-${++googleCounter}`;
  return {
    kid,
    jwks: { keys: [{ ...publicJwk, kid, alg: "RS256", use: "sig" } as JsonWebKey] },
    async idToken(claims = {}, options = {}) {
      const now = Math.floor(Date.now() / 1000);
      const header = { alg: options.alg ?? "RS256", kid: options.kid ?? kid, typ: "JWT" };
      const payload = {
        iss: "https://accounts.google.com",
        aud: IOS_CLIENT,
        azp: IOS_CLIENT,
        sub: "1000001",
        email: "ayse@studio.test",
        email_verified: true,
        name: "Ayşe",
        picture: "https://lh3.googleusercontent.com/a/test",
        iat: now,
        exp: now + 3600,
        ...claims,
      };
      const signed = `${base64UrlEncode(utf8(JSON.stringify(header)))}.${base64UrlEncode(utf8(JSON.stringify(payload)))}`;
      const signature = await crypto.subtle.sign(
        "RSASSA-PKCS1-v1_5",
        pair.privateKey,
        utf8(signed),
      );
      return `${signed}.${base64UrlEncode(new Uint8Array(signature))}`;
    },
  };
}

export interface CloudflareCall {
  method: string;
  path: string;
  body: unknown;
}

export interface FakeWorld {
  google: FakeGoogle;
  /** What Google's token endpoint answers next (the id_token of the desktop flow). */
  nextIdToken: string | null;
  /** The form the token endpoint received last. */
  tokenForm: URLSearchParams | null;
  cloudflare: CloudflareCall[];
  /** Make the next Cloudflare call to a path containing this fail with 500. */
  failCloudflare: string | null;
  restore(): void;
}

/** Replaces `fetch`: Google's JWKS and token endpoints, and the Cloudflare API (cloudflare.invalid). */
export async function fakeWorld(): Promise<FakeWorld> {
  const world: FakeWorld = {
    google: await fakeGoogle(),
    nextIdToken: null,
    tokenForm: null,
    cloudflare: [],
    failCloudflare: null,
    restore: () => spy.mockRestore(),
  };
  let tunnels = 0;
  let records = 0;
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === GOOGLE_JWKS_URL) {
      return Response.json(world.google.jwks, {
        headers: { "cache-control": "public, max-age=60" },
      });
    }
    if (url === GOOGLE_TOKEN_URL) {
      world.tokenForm = new URLSearchParams(String(init?.body ?? ""));
      if (!world.nextIdToken) return Response.json({ error: "invalid_grant" }, { status: 400 });
      return Response.json({ id_token: world.nextIdToken, access_token: "ya29.test" });
    }
    if (url.startsWith("https://cloudflare.invalid/client/v4/")) {
      const path = url.slice("https://cloudflare.invalid/client/v4".length);
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      world.cloudflare.push({ method, path, body });
      if (world.failCloudflare && path.includes(world.failCloudflare)) {
        world.failCloudflare = null;
        return Response.json({ success: false, errors: [{ message: "boom" }] }, { status: 500 });
      }
      if (method === "POST" && /^\/accounts\/acc-test\/cfd_tunnel$/.test(path)) {
        tunnels += 1;
        return Response.json({
          success: true,
          result: { id: `tunnel-${tunnels}`, name: body?.name },
        });
      }
      if (method === "GET" && /\/cfd_tunnel\/[^/]+\/token$/.test(path)) {
        return Response.json({ success: true, result: `run-token-for-${path.split("/")[4]}` });
      }
      if (method === "POST" && path === "/zones/zone-test/dns_records") {
        records += 1;
        return Response.json({ success: true, result: { id: `dns-${records}` } });
      }
      if (method === "DELETE") return Response.json({ success: true, result: {} });
      return Response.json({ success: false, errors: [{ message: "unknown" }] }, { status: 404 });
    }
    return new Response("not mocked", { status: 599 });
  });
  return world;
}
