import { createRoute } from "@hono/zod-openapi";
import {
  ApiErrorBody,
  DEFAULT_TENANT_ID,
  isPlaceholderEmail,
  User,
  UserCreate,
  UserCreated,
  UserList,
  UserListQuery,
  UserPasswordSet,
  type UserRole,
  UserUpdate,
  UserWithInvite,
} from "@studio/contract";
import { and, asc, eq, inArray } from "drizzle-orm";
import type { Context } from "hono";
import { createDb, type Db } from "../db/client.ts";
import { brands, userBrands, users } from "../db/schema.ts";
import {
  brandIdsOf,
  hasOtherEnabledOwner,
  isLastEnabledOwner,
  LAST_OWNER_MESSAGE,
  newAccountRow,
  newInvite,
  otherEnabledOwnerExists,
  retireInvites,
  revokeSessions,
  setPasswordStatements,
  USERNAME_TAKEN_MESSAGE,
  type UserRow,
  usernameTaken,
  withBrands,
} from "../lib/accounts.ts";
import { auditActor, auditStatement } from "../lib/audit.ts";
import { badRequest, conflict, errorBody, notFound } from "../lib/errors.ts";
import { newId } from "../lib/ids.ts";
import { isCloud } from "../lib/mode.ts";
import { type AppEnv, createRouter, errors, IdParams, json, jsonBody } from "../lib/router.ts";
import { requireOwner, sensitiveGate } from "../middleware/access.ts";
import { closeAccountStreams } from "./jobs.ts";

/*
 * Account management (paket 1.1), for the owner: the Mac itself (`local`), a paired phone
 * (`device`) or an `owner` session (paket 1.3); never the worker or a member / client session.
 * Accounts with the `owner` role are created, changed, re-invited and deleted only from the Mac
 * itself: a paired phone or an account session must not be able to mint or take over an owner. (The customer panel branch let any
 * admin reset another admin; that is the flaw this rule closes.)
 *
 * There is no e-mail yet: the owner passes the invite token (shown once) on as an app link. Since
 * 2026-12-04 the usual way is a username and a password instead (`active` at once, no invite;
 * `POST /api/users/{id}/password` sets a new one). Mac-first (MAC-ONCELIKLI-PLAN.md): the apps
 * offer this on the Mac (and a phone connected to it) only; the routes behave the same in cloud
 * mode as before.
 */

const tags = ["Accounts"];

const forbidden = json(ApiErrorBody, "Not the owner, or an `owner` account from a phone.");

export const userRoutes = createRouter();
userRoutes.use("/api/users", requireOwner);
userRoutes.use("/api/users/*", requireOwner);

/**
 * `owner` accounts are the Mac's alone (see above). Cloud mode has no Mac: an `owner` session with
 * a recent password check manages them (`sensitiveGate`, 403 `reauth_required` otherwise).
 */
function ownerAccountRefused(c: Context<AppEnv>, ...roles: (UserRole | undefined)[]) {
  if (!roles.includes("owner")) return null;
  const gate = sensitiveGate(c.env, c.get("principal"));
  if (gate.ok) return null;
  if (!isCloud(c.env)) {
    return c.json(
      errorBody("forbidden", "Sahip hesapları yalnızca Mac'in kendisinden yönetilebilir."),
      403,
    );
  }
  return c.json(errorBody(gate.code, gate.message), 403);
}

/**
 * Cloud mode: re-inviting an account (a password reset: whoever holds the new invite takes the
 * account over) and deleting one need an owner session with a recent password check, whatever the
 * role (`sensitiveGate`, 403 `reauth_required`). Local mode: unchanged (the owner's devices).
 */
function cloudStepUpRefused(c: Context<AppEnv>) {
  if (!isCloud(c.env)) return null;
  const gate = sensitiveGate(c.env, c.get("principal"));
  return gate.ok ? null : c.json(errorBody(gate.code, gate.message), 403);
}

/** A customer account belongs to at least one brand (its whole surface is brand-scoped). */
function assertClientBrands(role: UserRole, brandIds: string[] | undefined) {
  if (role === "client" && brandIds !== undefined && brandIds.length === 0) {
    throw badRequest("Müşteri hesabı en az bir markaya bağlı olmalı.", [
      { path: "brandIds", message: "a client account needs at least one brand" },
    ]);
  }
}

async function requireUserRow(db: Db, id: string): Promise<UserRow> {
  const row = await db.query.users.findFirst({ where: eq(users.id, id) });
  if (!row) throw notFound("user", id);
  return row;
}

/** All of `ids` must be existing brands (of the default tenant for now). */
async function assertBrands(db: Db, ids: string[]): Promise<string[]> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return unique;
  const found = await db
    .select({ id: brands.id, tenantId: brands.tenantId })
    .from(brands)
    .where(inArray(brands.id, unique));
  const known = new Set(found.filter((b) => b.tenantId === DEFAULT_TENANT_ID).map((b) => b.id));
  const missing = unique.filter((id) => !known.has(id));
  if (missing.length > 0) {
    throw badRequest(
      "Bilinmeyen marka.",
      missing.map((id) => ({ path: "brandIds", message: `brand ${id} not found` })),
    );
  }
  return unique;
}

function brandLinks(db: Db, userId: string, brandIds: string[], now: number) {
  return brandIds.map((brandId) =>
    db.insert(userBrands).values({ userId, brandId, createdAt: new Date(now) }),
  );
}

async function one(db: Db, id: string) {
  const [user] = await withBrands(db, [await requireUserRow(db, id)]);
  if (!user) throw notFound("user", id);
  return user;
}

userRoutes.openapi(
  createRoute({
    method: "get",
    path: "/api/users",
    tags,
    summary: "List accounts (owner)",
    description: "`role` and `brandId` narrow the list (e.g. a brand's customer accounts).",
    request: { query: UserListQuery },
    responses: { 200: json(UserList, "Oldest first."), 400: errors[400], 403: forbidden },
  }),
  async (c) => {
    const { role, brandId } = c.req.valid("query");
    const db = createDb(c.env.DB);
    const rows = await db
      .select()
      .from(users)
      .where(
        and(
          role ? eq(users.role, role) : undefined,
          brandId
            ? inArray(
                users.id,
                db
                  .select({ id: userBrands.userId })
                  .from(userBrands)
                  .where(eq(userBrands.brandId, brandId)),
              )
            : undefined,
        ),
      )
      .orderBy(asc(users.createdAt), asc(users.id));
    return c.json(UserList.parse({ items: await withBrands(db, rows) }), 200);
  },
);

userRoutes.openapi(
  createRoute({
    method: "post",
    path: "/api/users",
    tags,
    summary: "Create an account: with a username and password, or with an invite (owner)",
    description:
      "With `password` (and a `username` or an `email`) the account is `active` at once and `invite` is null. Without a password it needs an `email` and gets an invite: no password until it is accepted; the invite token (`sui_…`, 72 hours, single use) is returned only in this response. A taken e-mail or username (any case): 409. `owner` accounts: the Mac itself only.",
    request: { body: jsonBody(UserCreate) },
    responses: {
      201: json(UserCreated, "Created."),
      400: errors[400],
      403: forbidden,
      409: errors[409],
    },
  }),
  async (c) => {
    const input = c.req.valid("json");
    const refused = ownerAccountRefused(c, input.role);
    if (refused) return refused;
    const db = createDb(c.env.DB);
    const now = Date.now();
    const id = newId();
    const row = await newAccountRow(db, id, input, now);
    assertClientBrands(input.role, input.brandIds);
    const brandIds = input.role === "owner" ? [] : await assertBrands(db, input.brandIds);
    // A password now: active at once. Otherwise the invite sets it (e-mail accounts only).
    const invite = row.passwordHash ? null : await newInvite(db, id, null, now);
    const actor = await auditActor(db, c.get("principal"));
    await db.batch([
      db.insert(users).values(row),
      ...brandLinks(db, id, brandIds, now),
      ...(invite ? [invite.insert] : []),
      auditStatement(
        db,
        actor,
        {
          action: "user.create",
          entityType: "user",
          entityId: id,
          detail: {
            name: input.name,
            role: input.role,
            brandIds,
            ...(input.username !== undefined ? { username: input.username } : {}),
            via: invite ? "invite" : "password",
          },
        },
        { at: new Date(now) },
      ),
    ]);
    return c.json(
      UserCreated.parse({
        user: await one(db, id),
        invite: invite ? { token: invite.token, expiresAt: invite.expiresAt.toISOString() } : null,
      }),
      201,
    );
  },
);

userRoutes.openapi(
  createRoute({
    method: "patch",
    path: "/api/users/{id}",
    tags,
    summary: "Change an account (owner)",
    description:
      "Name, username, role, brands (replaces the set) and disabled. A username taken by another account (any case): 409; removing it (null) only from an account with an e-mail (400). Disabling ends every session and open invite of the account at once. Anything about an `owner` account, or making one: the Mac itself only. The last enabled owner keeps its role and stays enabled (409).",
    request: { params: IdParams, body: jsonBody(UserUpdate) },
    responses: {
      200: json(User, "The account."),
      400: errors[400],
      403: forbidden,
      404: errors[404],
      409: errors[409],
    },
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const input = c.req.valid("json");
    const db = createDb(c.env.DB);
    const current = await requireUserRow(db, id);
    const refused = ownerAccountRefused(c, current.role, input.role);
    if (refused) return refused;
    const now = Date.now();
    const role = input.role ?? current.role;
    if (role === "client") {
      // Becoming a client, or a client's new brand set: never without a brand.
      const next =
        input.brandIds ?? (current.role === "client" ? undefined : await brandIdsOf(db, id));
      assertClientBrands(role, next);
    }
    const brandIds =
      role === "owner"
        ? []
        : input.brandIds !== undefined
          ? await assertBrands(db, input.brandIds)
          : undefined;

    const disable = input.disabled === true && !current.disabledAt;
    const enable = input.disabled === false && current.disabledAt !== null;
    // The last enabled owner keeps its role and stays enabled (lib/accounts.ts, son sahip).
    const leavesOwners =
      current.role === "owner" && !current.disabledAt && (role !== "owner" || disable);
    if (leavesOwners && (await isLastEnabledOwner(db, current))) {
      throw conflict(LAST_OWNER_MESSAGE);
    }

    // The username: given, changed (another account's, any case: 409) or removed (only when the
    // account has a real e-mail to sign in with).
    const username = input.username === undefined ? current.username : input.username;
    if (username !== current.username) {
      if (username === null && isPlaceholderEmail(current.email)) {
        throw badRequest("E-postası olmayan hesabın kullanıcı adı kaldırılamaz.", [
          { path: "username", message: "the account signs in with its username only" },
        ]);
      }
      if (username !== null && (await usernameTaken(db, username, id))) {
        throw conflict(USERNAME_TAKEN_MESSAGE);
      }
    }

    // What the audit log records: changed fields only (the e-mail and secrets never).
    const actor = await auditActor(db, c.get("principal"));
    const at = new Date(now);
    const changes: Record<string, unknown> = {};
    if (input.name !== undefined && input.name !== current.name) {
      changes.name = { from: current.name, to: input.name };
    }
    if (username !== current.username) {
      changes.username = { from: current.username, to: username };
    }
    if (role !== current.role) changes.role = { from: current.role, to: role };
    if (brandIds !== undefined) {
      const before = [...(await brandIdsOf(db, id))].sort();
      const after = [...brandIds].sort();
      if (before.join(",") !== after.join(",")) changes.brandIds = { from: before, to: after };
    }
    // Right after the account's own update and chained with `whenChanged`: when the last-owner
    // guard below stops the update (a concurrent request took the other owner away), nothing is
    // recorded that did not happen.
    const fact = (action: "user.update" | "user.disable" | "user.enable", detail = {}) =>
      auditStatement(
        db,
        actor,
        { action, entityType: "user", entityId: id, detail: { name: current.name, ...detail } },
        { at, whenChanged: leavesOwners },
      );
    const audits = [
      ...(Object.keys(changes).length > 0 ? [fact("user.update", changes)] : []),
      ...(disable ? [fact("user.disable")] : []),
      ...(enable ? [fact("user.enable")] : []),
    ];

    await db.batch([
      db
        .update(users)
        .set({
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(username !== current.username ? { username } : {}),
          role,
          ...(disable ? { disabledAt: new Date(now) } : {}),
          ...(enable ? { disabledAt: null } : {}),
          updatedAt: new Date(now),
        })
        .where(
          and(
            eq(users.id, id),
            leavesOwners ? otherEnabledOwnerExists(id, current.tenantId) : undefined,
          ),
        ),
      ...audits,
      ...(brandIds !== undefined
        ? [
            db.delete(userBrands).where(eq(userBrands.userId, id)),
            ...brandLinks(db, id, brandIds, now),
          ]
        : []),
      ...(disable ? [revokeSessions(db, id, now), retireInvites(db, id, now)] : []),
    ]);
    if (leavesOwners) {
      // The guard held the update back: the account is still an enabled owner (its sessions may
      // have been ended with it, which only asks for a new sign-in).
      const after = await requireUserRow(db, id);
      if (after.role === "owner" && !after.disabledAt) throw conflict(LAST_OWNER_MESSAGE);
    }
    // Streams opened by its sessions authenticated at upgrade: a disabled account, one whose
    // role changed, or one that lost (or gained) a brand must not keep them (paket 1.3): an
    // Admin's job / conversation stream of a brand taken away would keep sending its events.
    if (disable || role !== current.role || changes.brandIds !== undefined) {
      await closeAccountStreams(c.env, { userId: id });
    }
    return c.json(await one(db, id), 200);
  },
);

userRoutes.openapi(
  createRoute({
    method: "post",
    path: "/api/users/{id}/invite",
    tags,
    summary: "New invite for an account: also a password reset (owner)",
    description:
      "Earlier unused invites of the account stop working. Accepting it sets a new password and ends the account's sessions. The token is returned only here. Refused for a disabled account (409).",
    request: { params: IdParams },
    responses: {
      201: json(UserWithInvite, "The invite."),
      403: forbidden,
      404: errors[404],
      409: errors[409],
    },
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const db = createDb(c.env.DB);
    const current = await requireUserRow(db, id);
    const refused = ownerAccountRefused(c, current.role) ?? cloudStepUpRefused(c);
    if (refused) return refused;
    if (current.disabledAt) throw conflict("Hesap devre dışı; önce etkinleştirin.");
    const invite = await newInvite(db, id, null);
    const actor = await auditActor(db, c.get("principal"));
    await db.batch([
      invite.retire,
      invite.insert,
      auditStatement(db, actor, {
        action: "user.invite",
        entityType: "user",
        entityId: id,
        detail: { name: current.name, expiresAt: invite.expiresAt.toISOString() },
      }),
    ]);
    return c.json(
      UserWithInvite.parse({
        user: await one(db, id),
        invite: { token: invite.token, expiresAt: invite.expiresAt.toISOString() },
      }),
      201,
    );
  },
);

userRoutes.openapi(
  createRoute({
    method: "post",
    path: "/api/users/{id}/password",
    tags,
    summary: "Set an account's password (owner)",
    description:
      "The owner sets a new password (at least 8 characters): the account becomes `active`, every session of it ends and its open invites stop working. The password is never returned or recorded. `owner` accounts: the Mac itself only; cloud mode: a recent password check (`403 reauth_required`). Disabled account: 409.",
    request: { params: IdParams, body: jsonBody(UserPasswordSet) },
    responses: {
      200: json(User, "The account."),
      400: errors[400],
      403: forbidden,
      404: errors[404],
      409: errors[409],
    },
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const { password } = c.req.valid("json");
    const db = createDb(c.env.DB);
    const current = await requireUserRow(db, id);
    const refused = ownerAccountRefused(c, current.role) ?? cloudStepUpRefused(c);
    if (refused) return refused;
    if (current.disabledAt) throw conflict("Hesap devre dışı; önce etkinleştirin.");
    const now = Date.now();
    const actor = await auditActor(db, c.get("principal"));
    await db.batch([
      ...(await setPasswordStatements(db, id, password, now)),
      auditStatement(
        db,
        actor,
        {
          action: "user.password_set",
          entityType: "user",
          entityId: id,
          detail: { name: current.name, role: current.role },
        },
        { at: new Date(now) },
      ),
    ]);
    await closeAccountStreams(c.env, { userId: id });
    return c.json(await one(db, id), 200);
  },
);

userRoutes.openapi(
  createRoute({
    method: "delete",
    path: "/api/users/{id}",
    tags,
    summary: "Delete an account for good (owner)",
    description:
      "Deletes the account, its sessions, invites and brand links (account deletion for KVKK / App Store). Content it worked on stays (it belongs to the brand). An `owner` account only while another enabled owner stays (409).",
    request: { params: IdParams },
    responses: {
      204: { description: "Deleted." },
      403: forbidden,
      404: errors[404],
      409: errors[409],
    },
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const db = createDb(c.env.DB);
    const current = await requireUserRow(db, id);
    const refused = ownerAccountRefused(c, current.role) ?? cloudStepUpRefused(c);
    if (refused) return refused;
    // An owner goes only while another enabled owner stays (lib/accounts.ts, son sahip): in the
    // statement itself, so two owners deleting each other at once cannot both succeed.
    const ownerGuard =
      current.role === "owner" ? otherEnabledOwnerExists(id, current.tenantId) : undefined;
    if (ownerGuard && !(await hasOtherEnabledOwner(db, id, current.tenantId))) {
      throw conflict(LAST_OWNER_MESSAGE);
    }
    const actor = await auditActor(db, c.get("principal"));
    await db.batch([
      db.delete(users).where(and(eq(users.id, id), ownerGuard)),
      auditStatement(
        db,
        actor,
        {
          action: "user.delete",
          entityType: "user",
          entityId: id,
          detail: { name: current.name, role: current.role },
        },
        { whenChanged: true },
      ),
    ]);
    if (ownerGuard) {
      const still = await db.query.users.findFirst({
        columns: { id: true },
        where: eq(users.id, id),
      });
      if (still) throw conflict(LAST_OWNER_MESSAGE);
    }
    await closeAccountStreams(c.env, { userId: id });
    return c.body(null, 204);
  },
);
