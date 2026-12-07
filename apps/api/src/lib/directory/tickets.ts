import {
  PAIR_TICKET_TTL_MS,
  PairTicketPayload,
  TicketKey,
  type TicketKey as TicketKeyValue,
} from "@studio/contract";
import { randomToken } from "../crypto.ts";
import {
  type EcPublicJwk,
  importEcPrivate,
  importEcPublic,
  signCompact,
  verifyCompact,
} from "./jose.ts";

/*
 * PAIRING TICKETS — how a phone pairs with its owner's computer without a code.
 *
 * The directory (cloud) signs a short ticket for one phone session of account A and one of A's
 * computers: `{ v, typ, kid, aud: computerId, sub: accountId, jti, iat, exp, dev }`, ES256 with
 * the private key `DIRECTORY_TICKET_KEY` (a Worker secret: a P-256 JWK with `kid`; an optional
 * `DIRECTORY_TICKET_KEY_PREVIOUS` keeps tickets of the previous key checkable while computers
 * learn the new one). The computer keeps only the PUBLIC keys (they come with its sign-in and
 * every heartbeat) and checks, offline, on its own API (`POST /api/pairing/ticket`):
 * signature, `aud` = its own directory id, `sub` = the account it is linked to, not expired,
 * lifetime ≤ 5 minutes, `jti` never seen (single use). Nothing secret is stored on the computer,
 * a leaked directory database cannot forge tickets, and one computer's link cannot be used for
 * another.
 *
 * Why a signed ticket and not "the cloud asks the computer": the computer sits behind NAT and
 * the cloud cannot reach it (only the phone can, on the LAN or through the tunnel); polling for
 * requests would cost requests all day. The ticket rides with the phone to where it can reach.
 */

export interface TicketEnv {
  DIRECTORY_TICKET_KEY?: string | undefined;
  DIRECTORY_TICKET_KEY_PREVIOUS?: string | undefined;
}

interface SigningKey {
  kid: string;
  privateKey: CryptoKey;
  publicJwk: TicketKeyValue;
}

const keyCache = new Map<string, Promise<SigningKey | null>>();

async function parseKey(raw: string | undefined): Promise<SigningKey | null> {
  const text = raw?.trim();
  if (!text) return null;
  let cached = keyCache.get(text);
  if (!cached) {
    cached = (async () => {
      try {
        const jwk = JSON.parse(text) as Partial<EcPublicJwk & { d: string }>;
        if (typeof jwk.d !== "string") return null;
        const publicJwk = TicketKey.parse({
          kid: jwk.kid,
          kty: jwk.kty,
          crv: jwk.crv,
          x: jwk.x,
          y: jwk.y,
        });
        const privateKey = await importEcPrivate({ ...publicJwk, d: jwk.d });
        return { kid: publicJwk.kid, privateKey, publicJwk };
      } catch {
        return null;
      }
    })();
    keyCache.set(text, cached);
  }
  return cached;
}

/** The signing key, or null when `DIRECTORY_TICKET_KEY` is missing or not a P-256 private JWK. */
export function signingKey(env: TicketEnv): Promise<SigningKey | null> {
  return parseKey(env.DIRECTORY_TICKET_KEY);
}

/** The public keys a computer should trust now (current first, then the previous one). */
export async function publicTicketKeys(env: TicketEnv): Promise<TicketKeyValue[]> {
  const keys: TicketKeyValue[] = [];
  for (const raw of [env.DIRECTORY_TICKET_KEY, env.DIRECTORY_TICKET_KEY_PREVIOUS]) {
    const key = await parseKey(raw);
    if (key && !keys.some((k) => k.kid === key.kid)) keys.push(key.publicJwk);
  }
  return keys;
}

export async function issueTicket(
  env: TicketEnv,
  input: { computerId: string; accountId: string; deviceName: string; now?: number },
): Promise<{ ticket: string; expiresAt: Date } | null> {
  const key = await signingKey(env);
  if (!key) return null;
  const now = input.now ?? Date.now();
  const iat = Math.floor(now / 1000);
  const exp = Math.floor((now + PAIR_TICKET_TTL_MS) / 1000);
  const payload: PairTicketPayload = {
    v: 1,
    typ: "studio-pair",
    kid: key.kid,
    aud: input.computerId,
    sub: input.accountId,
    jti: randomToken(18),
    iat,
    exp,
    dev: input.deviceName.slice(0, 80),
  };
  return { ticket: await signCompact(key.privateKey, payload), expiresAt: new Date(exp * 1000) };
}

/** The longest lifetime a computer accepts (a ticket claiming more was not made by us). */
const MAX_LIFETIME_S = 5 * 60;
const SKEW_S = 60;

export type TicketCheck =
  | { ok: true; payload: PairTicketPayload }
  | {
      ok: false;
      reason: "malformed" | "signature" | "audience" | "subject" | "expired" | "lifetime";
    };

/** The computer's offline check (no single-use here: the caller records `jti`). */
export async function checkTicket(
  ticket: string,
  keys: readonly TicketKeyValue[],
  expect: { computerId: string; accountId: string; now?: number },
): Promise<TicketCheck> {
  const imported = new Map<string, Promise<CryptoKey | null>>();
  const payload = await verifyCompact(ticket.trim(), async (claims) => {
    const kid = typeof claims.kid === "string" ? claims.kid : "";
    const jwk = keys.find((k) => k.kid === kid);
    if (!jwk) return null;
    let key = imported.get(kid);
    if (!key) {
      key = importEcPublic(jwk).catch(() => null);
      imported.set(kid, key);
    }
    return key;
  });
  if (!payload) {
    // Tell a bad shape from a bad signature only for the logs; the caller answers alike.
    return { ok: false, reason: ticket.split(".").length === 2 ? "signature" : "malformed" };
  }
  const parsed = PairTicketPayload.safeParse(payload);
  if (!parsed.success) return { ok: false, reason: "malformed" };
  const claims = parsed.data;
  if (claims.aud !== expect.computerId) return { ok: false, reason: "audience" };
  if (claims.sub !== expect.accountId) return { ok: false, reason: "subject" };
  const nowS = Math.floor((expect.now ?? Date.now()) / 1000);
  if (claims.exp <= nowS) return { ok: false, reason: "expired" };
  if (claims.iat - SKEW_S > nowS || claims.exp - claims.iat > MAX_LIFETIME_S) {
    return { ok: false, reason: "lifetime" };
  }
  return { ok: true, payload: claims };
}
