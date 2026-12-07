import { z } from "zod";
import { EntityId, Timestamp } from "./common.ts";
import { DevicePlatform } from "./device.ts";

/*
 * ACCOUNT DIRECTORY (Google sign-in, 2026-12-07). Studio runs on each person's own computer with
 * that person's own data; the cloud API (`studio-api.burakkoc.net`, cloud mode) only keeps a small
 * directory: Google accounts, the computers each account signed in on (name, platform, where a
 * phone can reach it) and directory sessions. No content and no brand data ever reaches it.
 *
 * Its routes live OUTSIDE /api (they never meet the single-tenant principals of
 * middleware/access.ts) and exist in cloud mode only (local mode: 404):
 *
 *   public  GET  /auth/google/start      the desktop's sign-in page in the system browser
 *                                        (redirect_uri = http://127.0.0.1:<port>/studio-auth,
 *                                        state, code_challenge S256) → Google
 *   public  GET  /auth/google/callback   Google → the cloud trades the code (client secret, PKCE),
 *                                        checks the id_token, → 127.0.0.1 with a one-time code
 *   public  POST /auth/google/exchange   desktop: one-time code + PKCE verifier + this computer
 *                                        → computer session (`sds_…`), the computer's directory
 *                                        record and the keys that check pairing tickets
 *   public  POST /auth/google/id-token   iPhone: an id_token of the iOS client (PKCE, no secret)
 *                                        → phone session (`sds_…`)
 *   session GET  /directory/me                       the account
 *   session POST /directory/sign-out                 ends this session (a computer's also leaves
 *                                                    the directory, with its tunnel)
 *   session GET  /directory/computers                the account's computers (only its own)
 *   session DELETE /directory/computers/{id}         removes one of the account's computers
 *   computer PUT /directory/computers/self           where phones reach it now (heartbeat)
 *   computer POST /directory/computers/self/tunnel   its own tunnel (made once, Cloudflare API)
 *   phone   POST /directory/computers/{id}/pair-ticket   a signed, single-use pairing ticket
 *
 * The phone then hands the ticket to the computer itself (LAN or tunnel):
 *   public  POST /api/pairing/ticket   (the computer's local API) → device token, like a code
 * The computer checks the signature with the directory's public keys (ES256), its own computer id
 * as the audience, its linked account as the subject, the expiry and single use. A phone of
 * another account can neither list nor get a ticket for the computer, and a ticket made for one
 * computer is refused by every other.
 */

export const DIRECTORY_SESSION_PREFIX = "sds_";
/** The one-time code the cloud hands the desktop through its loopback redirect. */
export const DIRECTORY_EXCHANGE_CODE_PREFIX = "sdx_";

export const DIRECTORY_SESSION_TOKEN_RE = /^sds_[A-Za-z0-9_-]{43}$/;
export const DIRECTORY_EXCHANGE_CODE_RE = /^sdx_[A-Za-z0-9_-]{43}$/;

/** The cloud API (the directory) when nothing else is configured. */
export const DEFAULT_DIRECTORY_URL = "https://studio-api.burakkoc.net";

/** Google OAuth clients of the owner's Google Cloud project (client ids are not secret). */
export const GOOGLE_WEB_CLIENT_ID =
  "235195246557-9pga648lhnjhjr84bc1ps15em4obb5cn.apps.googleusercontent.com";
export const GOOGLE_IOS_CLIENT_ID =
  "235195246557-g9bqgs5s4fectpn3pdjuq71dkhvkgfkf.apps.googleusercontent.com";
/** The iOS client's redirect scheme (its id reversed); `ASWebAuthenticationSession` catches it. */
export const GOOGLE_IOS_REDIRECT_SCHEME =
  "com.googleusercontent.apps.235195246557-g9bqgs5s4fectpn3pdjuq71dkhvkgfkf";
export const GOOGLE_SCOPES = "openid email profile";
export const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
export const GOOGLE_ISSUERS = ["https://accounts.google.com", "accounts.google.com"] as const;

/** The desktop's loopback path the cloud sends the browser back to. */
export const DESKTOP_AUTH_PATH = "/studio-auth";
/** `http://127.0.0.1:<port>/studio-auth` only (RFC 8252 loopback redirect, any free port). */
export const DESKTOP_REDIRECT_RE = /^http:\/\/127\.0\.0\.1:([0-9]{4,5})\/studio-auth$/;

/** How long a started desktop sign-in may take in the browser. */
export const DIRECTORY_LOGIN_TTL_MS = 10 * 60_000;
/** The one-time code's lifetime (the app trades it at once). */
export const DIRECTORY_EXCHANGE_CODE_TTL_MS = 2 * 60_000;
/** Directory sessions (computer and phone); used ones are not extended. */
export const DIRECTORY_SESSION_TTL_MS = 180 * 24 * 3600_000;
/** A pairing ticket's lifetime: the phone uses it right away. */
export const PAIR_TICKET_TTL_MS = 2 * 60_000;
/** A Google id_token older than this is refused by the phone sign-in (replay window). */
export const GOOGLE_ID_TOKEN_MAX_AGE_MS = 10 * 60_000;
/** Computers one account may keep in the directory. */
export const DIRECTORY_MAX_COMPUTERS = 5;

const Base64Url = (min: number, max: number) =>
  z
    .string()
    .min(min)
    .max(max)
    .regex(/^[A-Za-z0-9_-]+$/, "base64url");

export const ComputerPlatform = z
  .enum(["macos", "windows", "linux"])
  .meta({ id: "ComputerPlatform" });
export type ComputerPlatform = z.infer<typeof ComputerPlatform>;

export const DirectoryAccount = z
  .object({
    id: EntityId,
    email: z.string(),
    name: z.string(),
    /** Google's profile picture (https), null when the account has none. */
    pictureUrl: z.string().nullable(),
  })
  .meta({ id: "DirectoryAccount" });
export type DirectoryAccount = z.infer<typeof DirectoryAccount>;

/** Where phones reach a computer (the subset of MacRoutes the directory keeps). */
export const ComputerRoutes = z
  .object({
    lanAddresses: z.array(z.ipv4()).max(8).default([]),
    lanPort: z.number().int().min(1).max(65535).nullable().default(null),
    bonjourName: z.string().min(1).max(63).nullable().default(null),
    tunnelUrl: z
      .url({ protocol: /^https$/ })
      .max(2_000)
      .nullable()
      .default(null),
  })
  .meta({ id: "ComputerRoutes" });
export type ComputerRoutes = z.infer<typeof ComputerRoutes>;

export const DirectoryComputer = z
  .object({
    id: EntityId,
    name: z.string(),
    platform: ComputerPlatform,
    /** The computer's host id (`HealthResponse.instance`): phones skip addresses of another one. */
    macId: z.string().nullable(),
    routes: ComputerRoutes,
    /** The directory made its tunnel (`studio-<id>.<zone>`). */
    tunnelManaged: z.boolean(),
    lastSeenAt: Timestamp.nullable(),
    createdAt: Timestamp,
  })
  .meta({ id: "DirectoryComputer" });
export type DirectoryComputer = z.infer<typeof DirectoryComputer>;

export const DirectoryComputerList = z
  .object({ items: z.array(DirectoryComputer) })
  .meta({ id: "DirectoryComputerList" });
export type DirectoryComputerList = z.infer<typeof DirectoryComputerList>;

/** What a computer says about itself (sign-in and heartbeat). */
export const ComputerInput = z
  .object({
    name: z.string().trim().min(1).max(120),
    platform: ComputerPlatform,
    macId: z.string().min(1).max(128).nullable().default(null),
    routes: ComputerRoutes.default({
      lanAddresses: [],
      lanPort: null,
      bonjourName: null,
      tunnelUrl: null,
    }),
  })
  .meta({ id: "ComputerInput" });
export type ComputerInput = z.input<typeof ComputerInput>;

/**
 * A public key that checks pairing tickets (ES256, P-256, JWK without `d`). The computer keeps
 * the list it got at sign-in and refreshes it with every heartbeat (key rotation by `kid`).
 */
export const TicketKey = z
  .object({
    kid: z.string().min(1).max(64),
    kty: z.literal("EC"),
    crv: z.literal("P-256"),
    x: Base64Url(43, 43),
    y: Base64Url(43, 43),
  })
  .meta({ id: "TicketKey" });
export type TicketKey = z.infer<typeof TicketKey>;

/** `POST /auth/google/exchange` (the desktop, after the loopback redirect). */
export const DesktopExchange = z
  .object({
    code: z.string().regex(DIRECTORY_EXCHANGE_CODE_RE),
    /** RFC 7636 verifier of the `code_challenge` the desktop sent to /auth/google/start. */
    codeVerifier: Base64Url(43, 128),
    /**
     * A random id the computer keeps sealed (never its public host id): the same computer signing
     * in again replaces its own record instead of adding one.
     */
    installId: Base64Url(32, 128),
    computer: ComputerInput,
  })
  .meta({ id: "DesktopExchange" });
export type DesktopExchange = z.input<typeof DesktopExchange>;

export const DesktopSession = z
  .object({
    token: z.string().regex(DIRECTORY_SESSION_TOKEN_RE),
    expiresAt: Timestamp,
    account: DirectoryAccount,
    computer: DirectoryComputer,
    ticketKeys: z.array(TicketKey).min(1),
  })
  .meta({ id: "DesktopSession" });
export type DesktopSession = z.infer<typeof DesktopSession>;

/** `POST /auth/google/id-token` (the iPhone, after its own PKCE flow with the iOS client). */
export const PhoneSignIn = z
  .object({
    idToken: z.string().min(20).max(8_000),
    deviceName: z.string().trim().min(1).max(80),
  })
  .meta({ id: "PhoneSignIn" });
export type PhoneSignIn = z.input<typeof PhoneSignIn>;

export const DirectorySession = z
  .object({
    token: z.string().regex(DIRECTORY_SESSION_TOKEN_RE),
    expiresAt: Timestamp,
    account: DirectoryAccount,
  })
  .meta({ id: "DirectorySession" });
export type DirectorySession = z.infer<typeof DirectorySession>;

/** `PUT /directory/computers/self` answer: the record and the current ticket keys. */
export const ComputerHeartbeat = z
  .object({ computer: DirectoryComputer, ticketKeys: z.array(TicketKey).min(1) })
  .meta({ id: "ComputerHeartbeat" });
export type ComputerHeartbeat = z.infer<typeof ComputerHeartbeat>;

/** `POST /directory/computers/self/tunnel`: the computer's own named tunnel. */
export const ComputerTunnel = z
  .object({
    hostname: z.string(),
    url: z.url({ protocol: /^https$/ }),
    /** `cloudflared tunnel run` token (sealed on the computer; never kept by the directory). */
    token: z.string().min(1),
  })
  .meta({ id: "ComputerTunnel" });
export type ComputerTunnel = z.infer<typeof ComputerTunnel>;

/** `POST /directory/computers/{id}/pair-ticket` (a phone session). */
export const PairTicketRequest = z
  .object({
    deviceName: z.string().trim().min(1).max(80),
    platform: DevicePlatform.default("ios"),
  })
  .meta({ id: "PairTicketRequest" });
export type PairTicketRequest = z.input<typeof PairTicketRequest>;

export const PairTicketIssued = z
  .object({
    ticket: z.string().min(20).max(4_000),
    expiresAt: Timestamp,
    computer: DirectoryComputer,
  })
  .meta({ id: "PairTicketIssued" });
export type PairTicketIssued = z.infer<typeof PairTicketIssued>;

/**
 * The ticket's signed body (`<base64url(JSON)>.<base64url(ES256 r||s)>`). `aud` is the computer's
 * directory id, `sub` the account's; `jti` makes it single-use on the computer.
 */
export const PairTicketPayload = z.object({
  v: z.literal(1),
  typ: z.literal("studio-pair"),
  kid: z.string().min(1).max(64),
  aud: EntityId,
  sub: EntityId,
  jti: Base64Url(16, 64),
  /** Seconds since the epoch. */
  iat: z.number().int(),
  exp: z.number().int(),
  dev: z.string().max(80),
});
export type PairTicketPayload = z.infer<typeof PairTicketPayload>;

/** `POST /api/pairing/ticket` on the computer itself (public, like the code claim). */
export const PairingTicketClaim = z
  .object({
    ticket: z.string().min(20).max(4_000),
    deviceName: z.string().trim().min(1).max(80),
    platform: DevicePlatform.default("other"),
    /** As in `PairingClaim`: the phone's earlier token on this computer, retired on success. */
    replacesToken: z.string().min(1).max(512).optional(),
  })
  .meta({ id: "PairingTicketClaim" });
export type PairingTicketClaim = z.input<typeof PairingTicketClaim>;

/**
 * `PUT /api/pairing/directory` (the desktop app on its own API, Mac only): which directory account
 * and computer this host belongs to, and the public keys that check tickets. Nothing secret.
 */
export const DirectoryLink = z
  .object({
    computerId: EntityId,
    accountId: EntityId,
    email: z.string().max(320),
    keys: z.array(TicketKey).min(1).max(8),
  })
  .meta({ id: "DirectoryLink" });
export type DirectoryLink = z.infer<typeof DirectoryLink>;

export const DirectoryLinkResult = z
  .object({
    ok: z.literal(true),
    /** Phones paired through another account that this change retired. */
    revokedDevices: z.number().int().min(0),
  })
  .meta({ id: "DirectoryLinkResult" });
export type DirectoryLinkResult = z.infer<typeof DirectoryLinkResult>;

/** The base64url SHA-256 PKCE challenge must look like this (43 characters). */
export const PKCE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
/** The app's `state` through the browser. */
export const APP_STATE_RE = /^[A-Za-z0-9_-]{16,128}$/;
