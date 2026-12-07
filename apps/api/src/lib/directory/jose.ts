/*
 * The little JOSE the account directory needs, with WebCrypto only (no library):
 * - base64url,
 * - RS256 JWT signature checks (Google id_tokens, keys from Google's JWKS),
 * - ES256 compact signatures of pairing tickets (P-256, IEEE P1363 r||s, which is what WebCrypto
 *   produces and checks in workerd, Node and browsers alike).
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Null for anything that is not base64url. */
export function base64UrlDecode(text: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return null;
  const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4);
  try {
    const binary = atob(padded);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

export function utf8(text: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(encoder.encode(text));
}

/** JSON object from base64url, or null. */
export function decodeJsonPart(part: string): Record<string, unknown> | null {
  const bytes = base64UrlDecode(part);
  if (!bytes) return null;
  try {
    const value: unknown = JSON.parse(decoder.decode(bytes));
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** base64url(SHA-256(text)): the RFC 7636 S256 challenge of a verifier. */
export async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", utf8(verifier));
  return base64UrlEncode(new Uint8Array(digest));
}

/** Constant-time comparison of two strings (lengths may leak). */
export function sameString(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export interface RsaJwk {
  kty: "RSA";
  kid: string;
  n: string;
  e: string;
  alg?: string;
  use?: string;
}

/** A compact JWS split into its parts, header and payload decoded (null: malformed). */
export function splitJws(token: string): {
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
  signed: string;
  signature: Uint8Array<ArrayBuffer>;
} | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [h, p, s] = parts as [string, string, string];
  const header = decodeJsonPart(h);
  const payload = decodeJsonPart(p);
  const signature = base64UrlDecode(s);
  if (!header || !payload || !signature) return null;
  return { header, payload, signed: `${h}.${p}`, signature };
}

/** RS256 (RSASSA-PKCS1-v1_5, SHA-256) check of `signed` with a public RSA JWK. */
export async function verifyRs256(
  jwk: RsaJwk,
  signed: string,
  signature: Uint8Array<ArrayBuffer>,
): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey(
      "jwk",
      { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    return await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, signature, utf8(signed));
  } catch {
    return false;
  }
}

export interface EcPublicJwk {
  kid: string;
  kty: "EC";
  crv: "P-256";
  x: string;
  y: string;
}

const ES256 = { name: "ECDSA", namedCurve: "P-256" } as const;

export async function importEcPrivate(jwk: EcPublicJwk & { d: string }): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "jwk",
    { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y, d: jwk.d, ext: false },
    ES256,
    false,
    ["sign"],
  );
}

export async function importEcPublic(jwk: EcPublicJwk): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "jwk",
    { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y, ext: true },
    ES256,
    false,
    ["verify"],
  );
}

/** `<base64url(JSON)>.<base64url(signature)>` with ES256. */
export async function signCompact(key: CryptoKey, payload: unknown): Promise<string> {
  const body = base64UrlEncode(utf8(JSON.stringify(payload)));
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, utf8(body));
  return `${body}.${base64UrlEncode(new Uint8Array(signature))}`;
}

/** The payload of a `signCompact` value when one of `keys` signed it (null otherwise). */
export async function verifyCompact(
  value: string,
  keyFor: (payload: Record<string, unknown>) => Promise<CryptoKey | null>,
): Promise<Record<string, unknown> | null> {
  const parts = value.split(".");
  if (parts.length !== 2) return null;
  const [body, sig] = parts as [string, string];
  const payload = decodeJsonPart(body);
  const signature = base64UrlDecode(sig);
  if (!payload || !signature || signature.length !== 64) return null;
  const key = await keyFor(payload);
  if (!key) return null;
  try {
    const ok = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      signature,
      utf8(body),
    );
    return ok ? payload : null;
  } catch {
    return null;
  }
}
