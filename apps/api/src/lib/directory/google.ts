import {
  GOOGLE_IOS_CLIENT_ID,
  GOOGLE_ISSUERS,
  GOOGLE_JWKS_URL,
  GOOGLE_TOKEN_URL,
  GOOGLE_WEB_CLIENT_ID,
} from "@studio/contract";
import { type RsaJwk, sameString, splitJws, verifyRs256 } from "./jose.ts";

/*
 * Google sign-in for the account directory (cloud mode). Two clients of the owner's Google Cloud
 * project, both asking only for `openid email profile`:
 *
 * - the WEB client: the desktop's sign-in runs through the cloud (/auth/google/start →
 *   /auth/google/callback). The cloud trades the code with the client secret (`GOOGLE_CLIENT_SECRET`,
 *   a Worker secret) and its own PKCE verifier, then checks the id_token (audience = web client,
 *   the nonce it sent);
 * - the iOS client: the phone runs PKCE itself with `ASWebAuthenticationSession` (no secret) and
 *   sends the id_token; the cloud checks it (audience = iOS client, issued within the last
 *   GOOGLE_ID_TOKEN_MAX_AGE_MS).
 *
 * An id_token is accepted only with: an RS256 signature by one of Google's current keys (JWKS,
 * cached per isolate as long as Google's `Cache-Control` allows, refetched once for an unknown
 * `kid`), `iss` Google's, `aud` the expected client, `exp` in the future, `iat` not in the future,
 * `email_verified` true, `sub` and `email` present.
 */

export interface GoogleEnv {
  GOOGLE_WEB_CLIENT_ID?: string | undefined;
  GOOGLE_IOS_CLIENT_ID?: string | undefined;
  GOOGLE_CLIENT_SECRET?: string | undefined;
}

export function webClientId(env: GoogleEnv): string {
  return env.GOOGLE_WEB_CLIENT_ID?.trim() || GOOGLE_WEB_CLIENT_ID;
}

export function iosClientId(env: GoogleEnv): string {
  return env.GOOGLE_IOS_CLIENT_ID?.trim() || GOOGLE_IOS_CLIENT_ID;
}

export interface GoogleIdentity {
  sub: string;
  email: string;
  name: string;
  picture: string | null;
}

export type IdTokenProblem =
  | "malformed"
  | "algorithm"
  | "unknown_key"
  | "signature"
  | "issuer"
  | "audience"
  | "expired"
  | "not_yet_valid"
  | "too_old"
  | "nonce"
  | "email_unverified"
  | "claims"
  | "keys_unavailable";

export class IdTokenError extends Error {
  constructor(readonly problem: IdTokenProblem) {
    super(`google id_token refused: ${problem}`);
    this.name = "IdTokenError";
  }
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Allowed clock difference with Google (seconds). */
const SKEW_S = 60;
const DEFAULT_KEYS_TTL_MS = 3600_000;

let jwksCache: { keys: RsaJwk[]; until: number } | null = null;

/** Tests: forget Google's keys. */
export function resetGoogleKeys(): void {
  jwksCache = null;
}

async function googleKeys(fetchImpl: FetchLike, force: boolean, now: number): Promise<RsaJwk[]> {
  if (!force && jwksCache && jwksCache.until > now) return jwksCache.keys;
  const res = await fetchImpl(GOOGLE_JWKS_URL, { headers: { accept: "application/json" } });
  if (!res.ok) throw new IdTokenError("keys_unavailable");
  const body = (await res.json().catch(() => null)) as { keys?: unknown } | null;
  const keys = Array.isArray(body?.keys)
    ? (body.keys as unknown[]).filter(
        (k): k is RsaJwk =>
          typeof k === "object" &&
          k !== null &&
          (k as RsaJwk).kty === "RSA" &&
          typeof (k as RsaJwk).kid === "string" &&
          typeof (k as RsaJwk).n === "string" &&
          typeof (k as RsaJwk).e === "string",
      )
    : [];
  if (keys.length === 0) throw new IdTokenError("keys_unavailable");
  const maxAge = /max-age=(\d+)/.exec(res.headers.get("cache-control") ?? "")?.[1];
  const ttl = maxAge ? Math.min(Number(maxAge) * 1000, 24 * 3600_000) : DEFAULT_KEYS_TTL_MS;
  jwksCache = { keys, until: now + ttl };
  return keys;
}

export interface VerifyOptions {
  audience: string;
  /** The nonce the auth request carried (desktop flow); checked when given. */
  nonce?: string;
  /** Refuse tokens issued longer ago than this (the phone's replay window). */
  maxAgeMs?: number;
  now?: number;
  fetch?: FetchLike;
}

export async function verifyGoogleIdToken(
  idToken: string,
  options: VerifyOptions,
): Promise<GoogleIdentity> {
  const now = options.now ?? Date.now();
  const fetchImpl: FetchLike = options.fetch ?? ((input, init) => fetch(input, init));
  const jws = splitJws(idToken.trim());
  if (!jws) throw new IdTokenError("malformed");
  const { header, payload } = jws;
  if (header.alg !== "RS256") throw new IdTokenError("algorithm");
  const kid = typeof header.kid === "string" ? header.kid : null;
  if (!kid) throw new IdTokenError("unknown_key");

  let key = (await googleKeys(fetchImpl, false, now)).find((k) => k.kid === kid);
  if (!key) key = (await googleKeys(fetchImpl, true, now)).find((k) => k.kid === kid);
  if (!key) throw new IdTokenError("unknown_key");
  if (!(await verifyRs256(key, jws.signed, jws.signature))) throw new IdTokenError("signature");

  if (
    typeof payload.iss !== "string" ||
    !(GOOGLE_ISSUERS as readonly string[]).includes(payload.iss)
  ) {
    throw new IdTokenError("issuer");
  }
  // `aud` is a string for Google; an array is accepted only when it names the client alone.
  const aud = payload.aud;
  const audOk =
    aud === options.audience ||
    (Array.isArray(aud) && aud.length === 1 && aud[0] === options.audience);
  if (!audOk) throw new IdTokenError("audience");
  const nowS = Math.floor(now / 1000);
  if (typeof payload.exp !== "number" || payload.exp + SKEW_S <= nowS) {
    throw new IdTokenError("expired");
  }
  if (typeof payload.iat !== "number" || payload.iat - SKEW_S > nowS) {
    throw new IdTokenError("not_yet_valid");
  }
  if (options.maxAgeMs !== undefined && (nowS - payload.iat) * 1000 > options.maxAgeMs) {
    throw new IdTokenError("too_old");
  }
  if (options.nonce !== undefined) {
    if (typeof payload.nonce !== "string" || !sameString(payload.nonce, options.nonce)) {
      throw new IdTokenError("nonce");
    }
  }
  const verified = payload.email_verified === true || payload.email_verified === "true";
  if (!verified) throw new IdTokenError("email_unverified");
  if (typeof payload.sub !== "string" || payload.sub.length === 0 || payload.sub.length > 255) {
    throw new IdTokenError("claims");
  }
  if (typeof payload.email !== "string" || !payload.email.includes("@")) {
    throw new IdTokenError("claims");
  }
  const picture =
    typeof payload.picture === "string" && payload.picture.startsWith("https://")
      ? payload.picture.slice(0, 2_000)
      : null;
  return {
    sub: payload.sub,
    email: payload.email.trim().toLowerCase().slice(0, 320),
    name: typeof payload.name === "string" ? payload.name.trim().slice(0, 200) : "",
    picture,
  };
}

/** The web client's authorization code → its id_token (with the secret and PKCE verifier). */
export async function exchangeGoogleCode(
  env: GoogleEnv,
  input: { code: string; verifier: string; redirectUri: string },
  fetchImpl: FetchLike = (i, init) => fetch(i, init),
): Promise<string> {
  const secret = env.GOOGLE_CLIENT_SECRET?.trim();
  if (!secret) throw new Error("GOOGLE_CLIENT_SECRET is not set");
  const res = await fetchImpl(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: input.code,
      client_id: webClientId(env),
      client_secret: secret,
      code_verifier: input.verifier,
      redirect_uri: input.redirectUri,
    }).toString(),
  });
  const body = (await res.json().catch(() => null)) as { id_token?: unknown } | null;
  if (!res.ok || typeof body?.id_token !== "string") {
    throw new Error(`google token exchange failed (${res.status})`);
  }
  return body.id_token;
}

/**
 * Who may use the directory: `DIRECTORY_ALLOWED_EMAILS` (a Worker secret, comma-separated
 * addresses, `*@example.com` for a whole domain, `*` for every verified Google account). Empty
 * or unset: nobody (fails closed). Each account only ever sees its own computers, so `*` opens
 * sign-in, not anyone's data; tunnels stay capped per account and in total.
 */
export function emailAllowed(
  env: { DIRECTORY_ALLOWED_EMAILS?: string | undefined },
  email: string,
): boolean {
  const list = (env.DIRECTORY_ALLOWED_EMAILS ?? "")
    .split(/[,\s]+/)
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  const wanted = email.trim().toLowerCase();
  return list.some((entry) =>
    entry === "*"
      ? true
      : entry.startsWith("*@")
        ? wanted.endsWith(entry.slice(1))
        : entry === wanted,
  );
}
