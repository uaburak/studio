import { createRoute } from "@hono/zod-openapi";
import {
  ApiErrorBody,
  Device,
  DeviceList,
  DeviceSelfRevokeResult,
  DirectoryLink,
  DirectoryLinkResult,
  MacRoutes,
  MacRoutesInput,
  PAIRING_CODE_LENGTH,
  PAIRING_CODE_TTL_MS,
  PAIRING_MAX_CODE_TRIES,
  PAIRING_MAX_FAILURES_PER_CLIENT,
  PAIRING_MAX_FAILURES_TOTAL,
  PAIRING_RATE_WINDOW_MS,
  PAIRING_SECRET_TTL_MS,
  PairingClaim,
  PairingCode,
  PairingResult,
  PairingTicketClaim,
} from "@studio/contract";
import { and, count, desc, eq, gt, gte, isNull, lt, min } from "drizzle-orm";
import type { Context } from "hono";
import { createDb, type Db } from "../db/client.ts";
import {
  appMeta,
  devices,
  pairingCodes,
  pairingFailures,
  pairingTicketUses,
} from "../db/schema.ts";
import { auditActor, auditStatement, deviceActor } from "../lib/audit.ts";
import { randomDigits, randomToken, sha256Hex } from "../lib/crypto.ts";
import { checkTicket } from "../lib/directory/tickets.ts";
import { errorBody, notFound } from "../lib/errors.ts";
import { newId } from "../lib/ids.ts";
import { type RateRule, release, reserve } from "../lib/rate-limit.ts";
import { type AppEnv, createRouter, errors, IdParams, json, jsonBody } from "../lib/router.ts";
import { clientAddress, requireMacHost, requireOwner } from "../middleware/access.ts";
import { hubStub } from "./jobs.ts";

/*
 * Device pairing (task L1, QR pairing). The Mac app creates a pairing offer
 * (POST /api/pairing/codes, Mac only): a 6-digit code it can show as text and
 * a 32-byte secret it puts in a QR code. The phone trades either one for a
 * device token (POST /api/pairing/claim, public); either one uses up the
 * whole offer. Wrong, expired and reused codes or secrets look the same to the
 * caller (401).
 *
 * Guessing (G9): only codes can be guessed (1 000 000 values); the QR secret
 * (32 random bytes) cannot, so secret claims are never counted or limited and
 * nobody can lock the QR path out. Every code claim first records an attempt
 * and counts in the same D1 batch (a transaction), so concurrent claims are
 * serialized and each sees all earlier ones:
 *  - the active offer's code dies after PAIRING_MAX_CODE_TRIES attempts (its
 *    QR secret keeps working); at most that many guesses ever reach the
 *    comparison, bursts included;
 *  - a client address with PAIRING_MAX_FAILURES_PER_CLIENT failures, or all
 *    clients together with PAIRING_MAX_FAILURES_TOTAL (loose), get 429 until
 *    the window passes. Behind the tunnel the LAN gateway passes the real
 *    client address on, so tunnel clients are told apart too.
 * A successful claim removes its own attempt again.
 *
 * Routes (where phones reach this Mac) are published by the Mac app and kept
 * in `app_meta` under ROUTES_KEY; phones read them after every connect.
 */

const ROUTES_KEY = "mac_routes";
/** Unclaimed offers older than this are deleted when a new one is made. */
const OFFER_KEEP_MS = 24 * 60 * 60 * 1000;

const tags = ["Devices"];

type DeviceRow = typeof devices.$inferSelect;

function toDevice(r: DeviceRow): Device {
  return {
    id: r.id,
    name: r.name,
    platform: r.platform,
    createdAt: r.createdAt.toISOString(),
    lastSeenAt: r.lastSeenAt ? r.lastSeenAt.toISOString() : null,
    revokedAt: r.revokedAt ? r.revokedAt.toISOString() : null,
  };
}

const unauthorized = json(ApiErrorBody, "Wrong, expired or already used code (`unauthorized`).");
const rateLimited = json(ApiErrorBody, "Too many failed attempts (`rate_limited`, Retry-After).");
const forbidden = json(ApiErrorBody, "Not called from the Mac itself (`forbidden`).");

export const deviceRoutes = createRouter();

deviceRoutes.use("/api/pairing/codes", requireMacHost);
// The owner may see and revoke paired devices from the phone too (iOS Ayarlar → Cihazlar).
deviceRoutes.use("/api/devices", requireOwner);
deviceRoutes.use("/api/devices/*", requireOwner);

deviceRoutes.openapi(
  createRoute({
    method: "post",
    path: "/api/pairing/codes",
    tags,
    summary: "Create a pairing offer: code and QR secret (Mac only)",
    description: `A ${PAIRING_CODE_LENGTH}-digit code valid for ${PAIRING_CODE_TTL_MS / 1000} s and a QR secret valid for ${PAIRING_SECRET_TTL_MS / 1000} s; claiming with either uses up both. Invalidates the previous unused offer.`,
    responses: { 201: json(PairingCode, "The new code."), 403: forbidden },
  }),
  async (c) => {
    const db = createDb(c.env.DB);
    const now = Date.now();
    const code = randomDigits(PAIRING_CODE_LENGTH);
    const secret = randomToken(32);
    const expiresAt = new Date(now + PAIRING_CODE_TTL_MS);
    const secretExpiresAt = new Date(now + PAIRING_SECRET_TTL_MS);
    await db.batch([
      db
        .update(pairingCodes)
        .set({ usedAt: new Date(now) })
        .where(isNull(pairingCodes.usedAt)),
      // The Mac renews the QR offer while it is on screen; old unclaimed offers are noise.
      db
        .delete(pairingCodes)
        .where(
          and(
            isNull(pairingCodes.deviceId),
            lt(pairingCodes.createdAt, new Date(now - OFFER_KEEP_MS)),
          ),
        ),
      db.insert(pairingCodes).values({
        id: newId(),
        codeHash: await sha256Hex(code),
        expiresAt,
        secretHash: await sha256Hex(secret),
        secretExpiresAt,
        createdAt: new Date(now),
      }),
    ]);
    return c.json(
      PairingCode.parse({
        code,
        expiresAt: expiresAt.toISOString(),
        secret,
        secretExpiresAt: secretExpiresAt.toISOString(),
      }),
      201,
    );
  },
);

deviceRoutes.openapi(
  createRoute({
    method: "delete",
    path: "/api/pairing/codes",
    tags,
    summary: "Withdraw the pairing offer on screen (Mac only)",
    description:
      "The Mac closed its pairing window: the unused offer's code and QR secret stop working at once instead of at their expiry. Idempotent.",
    responses: { 204: { description: "No offer can be claimed any more." }, 403: forbidden },
  }),
  async (c) => {
    const db = createDb(c.env.DB);
    await db.update(pairingCodes).set({ usedAt: new Date() }).where(isNull(pairingCodes.usedAt));
    return c.body(null, 204);
  },
);

deviceRoutes.openapi(
  createRoute({
    method: "post",
    path: "/api/pairing/claim",
    tags,
    summary: "Trade a pairing code or QR secret for a device token (public)",
    request: { body: jsonBody(PairingClaim) },
    responses: {
      201: json(PairingResult, "Paired. The token is shown only here."),
      400: errors[400],
      401: unauthorized,
      429: rateLimited,
    },
  }),
  async (c) => {
    const input = c.req.valid("json");
    const db = createDb(c.env.DB);
    const now = Date.now();
    const wrong = () =>
      c.json(errorBody("unauthorized", "pairing code is wrong, expired or already used"), 401);

    let codeId: string | undefined;
    if (input.secret !== undefined) {
      // Single use: the conditional update is the claim (within the secret's lifetime).
      const claimed = await db
        .update(pairingCodes)
        .set({ usedAt: new Date(now) })
        .where(
          and(
            eq(pairingCodes.secretHash, await sha256Hex(input.secret)),
            gt(pairingCodes.secretExpiresAt, new Date(now)),
            isNull(pairingCodes.usedAt),
          ),
        )
        .returning({ id: pairingCodes.id });
      codeId = claimed[0]?.id;
      if (!codeId) return wrong();
    } else {
      const attempt = await reserveCodeAttempt(db, clientAddress(c), now);
      if (attempt.kind === "limited") {
        return c.json(
          errorBody("rate_limited", "too many failed pairing attempts; wait and retry"),
          429,
          { "Retry-After": String(attempt.retryAfterSeconds) },
        );
      }
      if (attempt.kind === "codeDead") return wrong();
      const claimed = await db
        .update(pairingCodes)
        .set({ usedAt: new Date(now) })
        .where(
          and(
            eq(pairingCodes.codeHash, await sha256Hex(input.code ?? "")),
            gt(pairingCodes.expiresAt, new Date(now)),
            isNull(pairingCodes.usedAt),
          ),
        )
        .returning({ id: pairingCodes.id });
      codeId = claimed[0]?.id;
      if (!codeId) {
        // The attempt row stays as the failure. The offer's last allowed try kills its code.
        if (attempt.offerId && attempt.offerTries >= PAIRING_MAX_CODE_TRIES) {
          await killCode(db, attempt.offerId, now);
        }
        return wrong();
      }
      await db.delete(pairingFailures).where(eq(pairingFailures.id, attempt.attemptId));
    }

    const result = await finishPairing(c.env, db, now, input, { codeId });
    return c.json(result, 201);
  },
);

/**
 * The device record, its token and the audit line of a successful claim (code, QR secret or
 * directory ticket); retires the phone's earlier device when it sent its old token.
 */
async function finishPairing(
  env: Env,
  db: Db,
  now: number,
  input: { deviceName: string; platform: Device["platform"]; replacesToken?: string | undefined },
  via: { codeId: string } | { directoryAccountId: string },
): Promise<PairingResult> {
  const token = `sdt_${randomToken(32)}`;
  const id = newId();
  const actor = deviceActor({ id, name: input.deviceName });
  const directoryAccountId = "directoryAccountId" in via ? via.directoryAccountId : null;
  const insert = db
    .insert(devices)
    .values({
      id,
      name: input.deviceName,
      platform: input.platform,
      tokenHash: await sha256Hex(token),
      createdAt: new Date(now),
      directoryAccountId,
    })
    .returning();
  const audit = auditStatement(db, actor, {
    action: "device.pair",
    entityType: "device",
    entityId: id,
    detail: {
      name: input.deviceName,
      platform: input.platform,
      ...(directoryAccountId ? { via: "google" } : {}),
    },
  });
  const [row] =
    "codeId" in via
      ? await db.batch([
          insert,
          db.update(pairingCodes).set({ deviceId: id }).where(eq(pairingCodes.id, via.codeId)),
          audit,
        ])
      : await db.batch([insert, audit]);
  const device = row[0];
  if (!device) throw new Error("device insert returned nothing");
  // Re-pairing the same phone: retire the device its previous token belonged to.
  if (input.replacesToken) {
    const old = await db.query.devices.findFirst({
      where: and(
        eq(devices.tokenHash, await sha256Hex(input.replacesToken)),
        isNull(devices.revokedAt),
      ),
    });
    if (old) {
      await db.batch([
        db
          .update(devices)
          .set({ revokedAt: new Date(now) })
          .where(and(eq(devices.id, old.id), isNull(devices.revokedAt))),
        auditStatement(
          db,
          actor,
          {
            action: "device.revoke",
            entityType: "device",
            entityId: old.id,
            detail: { name: old.name, reason: "re-paired" },
          },
          { whenChanged: true },
        ),
      ]);
      await closeDeviceStreams(env, old.id);
    }
  }
  const routes = await readRoutes(db);
  return PairingResult.parse({ device: toDevice(device), token, routes });
}

// --- Pairing with a directory ticket (Google sign-in, 0160) -------------------------------------
//
// The desktop app links this host to its directory account and computer (`PUT
// /api/pairing/directory`, Mac only; public keys only, nothing secret). A phone of the same Google
// account then brings a ticket the directory signed for THIS computer (`POST /api/pairing/ticket`,
// public): lib/directory/tickets.ts checks it offline; `jti` makes it single-use here. Linking to
// another account (or unlinking: "Çıkış yap") revokes the phones paired through the previous one.

const LINK_KEY = "directory_link";
const TICKET_RULE: RateRule = {
  name: "pairing:ticket",
  limit: 20,
  windowMs: PAIRING_RATE_WINDOW_MS,
};

async function readLink(db: Db): Promise<DirectoryLink | null> {
  const row = await db.query.appMeta.findFirst({ where: eq(appMeta.key, LINK_KEY) });
  if (!row) return null;
  try {
    const parsed = DirectoryLink.safeParse(JSON.parse(row.value));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Revokes the live devices a directory account paired (another account took this computer). */
async function revokeAccountDevices(
  c: Context<AppEnv>,
  db: Db,
  accountId: string,
  reason: string,
): Promise<number> {
  const rows = await db
    .select()
    .from(devices)
    .where(and(eq(devices.directoryAccountId, accountId), isNull(devices.revokedAt)));
  if (rows.length === 0) return 0;
  const actor = await auditActor(db, c.get("principal"));
  const now = new Date();
  for (const row of rows) {
    await db.batch([
      db
        .update(devices)
        .set({ revokedAt: now })
        .where(and(eq(devices.id, row.id), isNull(devices.revokedAt))),
      auditStatement(
        db,
        actor,
        {
          action: "device.revoke",
          entityType: "device",
          entityId: row.id,
          detail: { name: row.name, reason },
        },
        { whenChanged: true },
      ),
    ]);
    await closeDeviceStreams(c.env, row.id);
  }
  return rows.length;
}

deviceRoutes.use("/api/pairing/directory", requireMacHost);

deviceRoutes.openapi(
  createRoute({
    method: "put",
    path: "/api/pairing/directory",
    tags,
    summary: "Link this host to its Google directory account and computer (Mac only)",
    description:
      "The desktop app calls this after a Google sign-in and with every key refresh. Phones paired through a previously linked, different account are revoked.",
    request: { body: jsonBody(DirectoryLink) },
    responses: { 200: json(DirectoryLinkResult, "Linked."), 400: errors[400], 403: forbidden },
  }),
  async (c) => {
    const input = c.req.valid("json");
    const db = createDb(c.env.DB);
    const previous = await readLink(db);
    const now = new Date();
    await db
      .insert(appMeta)
      .values({ key: LINK_KEY, value: JSON.stringify(input), updatedAt: now })
      .onConflictDoUpdate({
        target: appMeta.key,
        set: { value: JSON.stringify(input), updatedAt: now },
      });
    const revoked =
      previous && previous.accountId !== input.accountId
        ? await revokeAccountDevices(c, db, previous.accountId, "account-changed")
        : 0;
    return c.json(DirectoryLinkResult.parse({ ok: true, revokedDevices: revoked }), 200);
  },
);

deviceRoutes.openapi(
  createRoute({
    method: "delete",
    path: "/api/pairing/directory",
    tags,
    summary: "Unlink this host from its Google account (Mac only)",
    description:
      "Google sign-out on this computer: tickets stop working and the phones paired through that account are revoked (they pair again on their own after the next sign-in). Idempotent.",
    responses: { 200: json(DirectoryLinkResult, "Unlinked."), 403: forbidden },
  }),
  async (c) => {
    const db = createDb(c.env.DB);
    const previous = await readLink(db);
    await db.delete(appMeta).where(eq(appMeta.key, LINK_KEY));
    const revoked = previous
      ? await revokeAccountDevices(c, db, previous.accountId, "signed-out")
      : 0;
    return c.json(DirectoryLinkResult.parse({ ok: true, revokedDevices: revoked }), 200);
  },
);

deviceRoutes.openapi(
  createRoute({
    method: "post",
    path: "/api/pairing/ticket",
    tags,
    summary: "Trade a directory pairing ticket for a device token (public)",
    description:
      "A phone signed in with the same Google account as this computer brings a ticket the directory signed for this computer. Wrong, expired, reused or foreign tickets look the same (401).",
    request: { body: jsonBody(PairingTicketClaim) },
    responses: {
      201: json(PairingResult, "Paired. The token is shown only here."),
      400: errors[400],
      401: unauthorized,
      404: json(ApiErrorBody, "This computer is not signed in with Google (`not_found`)."),
      429: rateLimited,
    },
  }),
  async (c) => {
    const input = c.req.valid("json");
    const db = createDb(c.env.DB);
    const now = Date.now();
    const link = await readLink(db);
    if (!link) {
      return c.json(
        errorBody(
          "not_found",
          "Bu bilgisayar bir Google hesabına bağlı değil. Bilgisayardaki Studio'da Google ile giriş yap.",
        ),
        404,
      );
    }
    const ip = clientAddress(c);
    const slot = await reserve(db, TICKET_RULE, ip, now);
    if (!slot.ok) {
      return c.json(
        errorBody("rate_limited", "too many failed pairing attempts; wait and retry"),
        429,
        { "Retry-After": String(slot.retryAfterSeconds) },
      );
    }
    const wrong = () =>
      c.json(errorBody("unauthorized", "pairing ticket is wrong, expired or already used"), 401);
    const check = await checkTicket(input.ticket, link.keys, {
      computerId: link.computerId,
      accountId: link.accountId,
      now,
    });
    if (!check.ok) {
      console.warn(`api: pairing ticket refused (${check.reason})`);
      return wrong();
    }
    // Single use: the first insert of this jti wins.
    await db.delete(pairingTicketUses).where(lt(pairingTicketUses.expiresAt, new Date(now)));
    const used = await db
      .insert(pairingTicketUses)
      .values({ jti: check.payload.jti, expiresAt: new Date(check.payload.exp * 1000) })
      .onConflictDoNothing()
      .returning({ jti: pairingTicketUses.jti });
    if (used.length === 0) return wrong();
    await release(db, TICKET_RULE, ip);
    const result = await finishPairing(c.env, db, now, input, {
      directoryAccountId: link.accountId,
    });
    return c.json(result, 201);
  },
);

type CodeAttempt =
  | { kind: "limited"; retryAfterSeconds: number }
  | { kind: "codeDead" }
  | { kind: "go"; attemptId: string; offerId: string | null; offerTries: number };

/**
 * Records a code attempt and counts, in one D1 batch (a transaction): the attempt itself, the
 * client's and everybody's failures in the window, and the tries on the active offer (all code
 * attempts since it was made: only one offer is active at a time). Over a rate limit the attempt
 * is taken back (it compared nothing); over the offer's tries its code is killed.
 */
async function reserveCodeAttempt(db: Db, ip: string, now: number): Promise<CodeAttempt> {
  const since = new Date(now - PAIRING_RATE_WINDOW_MS);
  const offer = await db
    .select({ id: pairingCodes.id, createdAt: pairingCodes.createdAt })
    .from(pairingCodes)
    .where(and(isNull(pairingCodes.usedAt), gt(pairingCodes.expiresAt, new Date(now))))
    .orderBy(desc(pairingCodes.createdAt))
    .limit(1)
    .then((rows) => rows[0] ?? null);
  const attemptId = newId();
  const failures = (client?: string) =>
    db
      .select({ n: count(), oldest: min(pairingFailures.createdAt) })
      .from(pairingFailures)
      .where(
        client === undefined
          ? gte(pairingFailures.createdAt, since)
          : and(eq(pairingFailures.clientIp, client), gte(pairingFailures.createdAt, since)),
      );
  const [, , mine, all, onOffer] = await db.batch([
    db.delete(pairingFailures).where(lt(pairingFailures.createdAt, since)),
    db.insert(pairingFailures).values({ id: attemptId, clientIp: ip, createdAt: new Date(now) }),
    failures(ip),
    failures(),
    db
      .select({ n: count() })
      .from(pairingFailures)
      .where(gte(pairingFailures.createdAt, offer?.createdAt ?? new Date(now + 1))),
  ]);
  // The counts include this attempt: n - 1 failures came before it.
  const limited =
    (mine[0]?.n ?? 0) > PAIRING_MAX_FAILURES_PER_CLIENT
      ? mine[0]
      : (all[0]?.n ?? 0) > PAIRING_MAX_FAILURES_TOTAL
        ? all[0]
        : undefined;
  if (limited) {
    await db.delete(pairingFailures).where(eq(pairingFailures.id, attemptId));
    const oldest = limited.oldest ? new Date(limited.oldest).getTime() : now;
    return {
      kind: "limited",
      retryAfterSeconds: Math.max(1, Math.ceil((oldest + PAIRING_RATE_WINDOW_MS - now) / 1000)),
    };
  }
  const offerTries = offer ? (onOffer[0]?.n ?? 0) : 0;
  if (offer && offerTries > PAIRING_MAX_CODE_TRIES) {
    await killCode(db, offer.id, now);
    return { kind: "codeDead" };
  }
  return { kind: "go", attemptId, offerId: offer?.id ?? null, offerTries };
}

/** The offer's code stops working; its QR secret keeps its own lifetime. */
async function killCode(db: Db, offerId: string, now: number): Promise<void> {
  await db
    .update(pairingCodes)
    .set({ expiresAt: new Date(now) })
    .where(and(eq(pairingCodes.id, offerId), gt(pairingCodes.expiresAt, new Date(now))));
}

/** A revoked device's open streams authenticated only at upgrade: close them now (G8). */
async function closeDeviceStreams(env: Env, deviceId: string): Promise<void> {
  try {
    await hubStub(env).closeDeviceSockets(deviceId);
  } catch (error) {
    console.warn(`api: could not close the streams of revoked device ${deviceId}`, error);
  }
}

/** Saved routes, or null when the Mac app has not published any (or they no longer parse). */
export async function readRoutes(db: Db): Promise<MacRoutes | null> {
  const row = await db.query.appMeta.findFirst({ where: eq(appMeta.key, ROUTES_KEY) });
  if (!row) return null;
  try {
    const parsed = MacRoutes.safeParse(JSON.parse(row.value));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

deviceRoutes.openapi(
  createRoute({
    method: "get",
    path: "/api/pairing/routes",
    tags,
    summary: "Where phones can reach this Mac",
    description:
      "LAN addresses, Bonjour name and tunnel URL as the Mac app last published them. Paired phones refresh their saved routes with it after every connect.",
    responses: { 200: json(MacRoutes, "The routes."), 404: errors[404] },
  }),
  async (c) => {
    const routes = await readRoutes(createDb(c.env.DB));
    if (!routes) throw notFound("routes", ROUTES_KEY);
    return c.json(routes, 200);
  },
);

deviceRoutes.openapi(
  createRoute({
    method: "put",
    path: "/api/pairing/routes",
    tags,
    summary: "Publish where phones can reach this Mac (Mac only)",
    description:
      "The Mac app calls this whenever its LAN addresses, the gateway port or the tunnel change. `macId` is replaced with this API's host id when it has one.",
    request: { body: jsonBody(MacRoutesInput) },
    responses: { 200: json(MacRoutes, "The saved routes."), 400: errors[400], 403: forbidden },
  }),
  async (c) => {
    if (c.get("principal")?.kind !== "local") {
      return c.json(errorBody("forbidden", "only the Mac itself can publish its routes"), 403);
    }
    const input = c.req.valid("json");
    const now = new Date();
    const routes = MacRoutes.parse({
      ...input,
      macId: c.env.STUDIO_INSTANCE_ID || input.macId,
      updatedAt: now.toISOString(),
    });
    await createDb(c.env.DB)
      .insert(appMeta)
      .values({ key: ROUTES_KEY, value: JSON.stringify(routes), updatedAt: now })
      .onConflictDoUpdate({
        target: appMeta.key,
        set: { value: JSON.stringify(routes), updatedAt: now },
      });
    return c.json(routes, 200);
  },
);

deviceRoutes.openapi(
  createRoute({
    method: "get",
    path: "/api/devices",
    tags,
    summary: "List paired devices (owner)",
    responses: { 200: json(DeviceList, "Newest first, revoked ones included."), 403: forbidden },
  }),
  async (c) => {
    const rows = await createDb(c.env.DB)
      .select()
      .from(devices)
      .orderBy(desc(devices.createdAt), desc(devices.id));
    const principal = c.get("principal");
    return c.json(
      {
        items: rows.map(toDevice),
        currentDeviceId: principal?.kind === "device" ? principal.deviceId : null,
      },
      200,
    );
  },
);

/** Revoke a device and record it, in one batch (a second revoke changes nothing, records nothing). */
async function revokeDevice(
  c: Context<AppEnv>,
  id: string,
  reason: "owner" | "self",
): Promise<DeviceRow | undefined> {
  const db = createDb(c.env.DB);
  const actor = await auditActor(db, c.get("principal"));
  const before = await db.query.devices.findFirst({ where: eq(devices.id, id) });
  if (!before) return undefined;
  await db.batch([
    db
      .update(devices)
      .set({ revokedAt: new Date() })
      .where(and(eq(devices.id, id), isNull(devices.revokedAt))),
    auditStatement(
      db,
      actor,
      {
        action: "device.revoke",
        entityType: "device",
        entityId: id,
        detail: { name: before.name, reason },
      },
      { whenChanged: true },
    ),
  ]);
  await closeDeviceStreams(c.env, id);
  return db.query.devices.findFirst({ where: eq(devices.id, id) });
}

// Registered before /api/devices/{id}/revoke so "self" is not taken for an id.
deviceRoutes.openapi(
  createRoute({
    method: "post",
    path: "/api/devices/self/revoke",
    tags,
    summary: "End this device's own pairing (paired device only)",
    description:
      "The calling phone's token stops working immediately and its open live streams close " +
      "(iPhone: Ayarlar → Mac → Bağlantıyı kaldır). Only a device token may call it; the Mac " +
      "and account sessions get 403.",
    responses: {
      200: json(DeviceSelfRevokeResult, "Revoked."),
      403: json(ApiErrorBody, "Not a paired device (`forbidden`)."),
    },
  }),
  async (c) => {
    const principal = c.get("principal");
    if (principal?.kind !== "device") {
      return c.json(errorBody("forbidden", "only a paired device can revoke itself"), 403);
    }
    await revokeDevice(c, principal.deviceId, "self");
    return c.json(DeviceSelfRevokeResult.parse({ ok: true }), 200);
  },
);

deviceRoutes.openapi(
  createRoute({
    method: "post",
    path: "/api/devices/{id}/revoke",
    tags,
    summary: "Revoke a paired device (owner)",
    description:
      "Its token stops working immediately and its open live streams (jobs, conversations) are closed. Revoking twice is a no-op. A phone cannot revoke itself (409; it forgets the Mac instead).",
    request: { params: IdParams },
    responses: {
      200: json(Device, "The revoked device."),
      403: forbidden,
      404: errors[404],
      409: errors[409],
    },
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const principal = c.get("principal");
    if (principal?.kind === "device" && principal.deviceId === id) {
      return c.json(
        errorBody(
          "conflict",
          "Bu iPhone kendini buradan kaldıramaz. Ayarlar → Mac → Bağlantıyı kaldır'ı kullan ya da Mac'te kaldır.",
        ),
        409,
      );
    }
    const row = await revokeDevice(c, id, "owner");
    if (!row) throw notFound("device", id);
    return c.json(toDevice(row), 200);
  },
);
