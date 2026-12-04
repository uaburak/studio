import { createRoute, z } from "@hono/zod-openapi";
import {
  AiSpendQuery,
  ApiErrorBody,
  AUTH_REAUTH_WINDOW_MS,
  BrandAiCapPut,
  BrandAiSpend,
  BrandUser,
  BrandUserCreate,
  BrandUserCreated,
  BrandUserList,
  BrandUserUpdate,
  BrandUserWithInvite,
  DEFAULT_TENANT_ID,
  EntityId,
  USER_ROLE_LABELS,
  type User,
  UserPasswordSet,
} from "@studio/contract";
import { and, asc, eq, inArray, ne } from "drizzle-orm";
import type { Context } from "hono";
import { createDb, type Db } from "../db/client.ts";
import { brands, userBrands, users } from "../db/schema.ts";
import {
  brandIdsOf,
  newAccountRow,
  newInvite,
  retireInvites,
  revokeSessions,
  setPasswordStatements,
  type UserRow,
  withBrands,
} from "../lib/accounts.ts";
import { brandScopeOf, isAdminSession } from "../lib/admin-scope.ts";
import { auditActor, auditStatement } from "../lib/audit.ts";
import { brandSpendSummary } from "../lib/brand-budget.ts";
import { ApiProblem, conflict, errorBody } from "../lib/errors.ts";
import { newId } from "../lib/ids.ts";
import { isCloud } from "../lib/mode.ts";
import { type AppEnv, createRouter, errors, json, jsonBody } from "../lib/router.ts";
import { isOwner, type Principal, sensitiveGate } from "../middleware/access.ts";
import { closeAccountStreams } from "./jobs.ts";

/*
 * A brand's users (marka ayrıntısı → "Kullanıcılar") and its AI cap (2026-11-27).
 *
 *   GET    /api/brands/{id}/users                  owner, or an Admin of the brand
 *   POST   /api/brands/{id}/users                  owner: Admin or Müşteri; Admin: Müşteri only
 *   PATCH  /api/brands/{id}/users/{userId}         role change: owner only (Admin ↔ Müşteri)
 *   DELETE /api/brands/{id}/users/{userId}         takes the account off the brand; an account
 *                                                  left without brands is disabled
 *   POST   /api/brands/{id}/users/{userId}/invite  new one-time invite (also a password reset)
 *   POST   /api/brands/{id}/users/{userId}/password  set a new password (same rules as invite)
 *   GET    /api/brands/{id}/ai-spend               owner, or an Admin of the brand (read only)
 *   PUT    /api/brands/{id}/ai-cap                 owner only
 *
 * An Admin manages CUSTOMERS of its own brands only: never another admin, never the owner, never
 * a role. Re-inviting a customer (whoever accepts takes the account over) is refused when the
 * customer also belongs to a brand outside the admin's brands. The lists show another account's
 * brands only as far as the caller may see them. Sensitive steps (re-invite, remove) need a recent
 * password check: cloud mode for the owner (`sensitiveGate`, as /api/users), both modes for an
 * Admin (`403 reauth_required`, then POST /api/auth/reauth).
 *
 * The owner's own /api/users stays as it was (every account, every brand).
 *
 * Since 2026-12-04 an account is usually added with a username and a password (`active` at once,
 * no invite); the invite (e-mail) stays as the other way.
 */

const tags = ["Accounts"];
const BrandParams = z.object({ id: EntityId });
const BrandUserParams = z.object({ id: EntityId, userId: EntityId });
const forbidden = json(ApiErrorBody, "Not the owner or an Admin of the brand.");

export const brandUserRoutes = createRouter();

type Actor = { kind: "owner" } | { kind: "admin"; userId: string; brandIds: string[] };

/** Who is asking: the owner or an Admin (whose brand lib/admin-scope.ts already checked). */
function actorOf(c: Context<AppEnv>): Actor {
  const principal = c.get("principal");
  if (isOwner(principal)) return { kind: "owner" };
  if (isAdminSession(principal)) {
    return { kind: "admin", userId: principal.userId, brandIds: brandScopeOf(c) ?? [] };
  }
  throw new ApiProblem("forbidden", "Bu işlemi yalnızca sahip ya da markanın admini yapabilir.");
}

function notFoundUser(): ApiProblem {
  return new ApiProblem("not_found", "Kullanıcı bulunamadı.");
}

async function requireBrandRow(db: Db, actor: Actor, brandId: string) {
  if (actor.kind === "admin" && !actor.brandIds.includes(brandId)) {
    throw new ApiProblem("not_found", "Marka bulunamadı.");
  }
  const row = await db.query.brands.findFirst({
    where: and(eq(brands.id, brandId), eq(brands.tenantId, DEFAULT_TENANT_ID)),
  });
  if (!row) throw new ApiProblem("not_found", "Marka bulunamadı.");
  return row;
}

/** A member / client account linked to the brand (owners and other brands' accounts: 404). */
async function requireBrandUser(db: Db, brandId: string, userId: string): Promise<UserRow> {
  const [row] = await db
    .select({ user: users })
    .from(users)
    .innerJoin(userBrands, eq(userBrands.userId, users.id))
    .where(
      and(
        eq(users.id, userId),
        eq(userBrands.brandId, brandId),
        ne(users.role, "owner"),
        eq(users.tenantId, DEFAULT_TENANT_ID),
      ),
    )
    .limit(1);
  if (!row) throw notFoundUser();
  return row.user;
}

/** An account as the caller may see it: another account's brands only within the caller's own. */
function view(user: User, actor: Actor) {
  const brandIds =
    actor.kind === "admin"
      ? user.brandIds.filter((id) => actor.brandIds.includes(id))
      : user.brandIds;
  return { ...user, brandIds, roleLabel: USER_ROLE_LABELS[user.role] };
}

async function oneView(db: Db, row: UserRow, actor: Actor) {
  const [user] = await withBrands(db, [row]);
  if (!user) throw notFoundUser();
  return view(user, actor);
}

/** Admins manage customers only (never another admin or the owner). */
function assertManageable(actor: Actor, target: UserRow): void {
  if (actor.kind === "admin" && target.role !== "client") {
    throw new ApiProblem(
      "forbidden",
      "Admin yalnızca müşteri hesaplarını yönetebilir; adminleri süper admin yönetir.",
    );
  }
}

/**
 * Re-invite / new password (whoever holds it takes the account over): an Admin only for customers
 * whose every brand is one of the admin's.
 */
async function assertAdminOwnsAllBrands(db: Db, actor: Actor, userId: string): Promise<void> {
  if (actor.kind !== "admin") return;
  const theirs = await brandIdsOf(db, userId);
  if (theirs.some((b) => !actor.brandIds.includes(b))) {
    throw new ApiProblem(
      "forbidden",
      "Bu müşteri başka markalara da bağlı; bunu yalnızca süper admin yapabilir.",
    );
  }
}

/** Re-invite / new password / remove: a recent password check (see the header). */
function stepUpRefused(c: Context<AppEnv>, actor: Actor, now = Date.now()) {
  const principal = c.get("principal") as Principal | undefined;
  if (actor.kind === "owner") {
    if (!isCloud(c.env)) return null;
    const gate = sensitiveGate(c.env, principal);
    return gate.ok ? null : c.json(errorBody(gate.code, gate.message), 403);
  }
  const reauthAt = principal?.kind === "user" ? principal.reauthAt : null;
  if (reauthAt === null || now - reauthAt > AUTH_REAUTH_WINDOW_MS) {
    return c.json(
      errorBody(
        "reauth_required",
        "Bu işlem için parolanızı yeniden girin (POST /api/auth/reauth).",
      ),
      403,
    );
  }
  return null;
}

brandUserRoutes.openapi(
  createRoute({
    method: "get",
    path: "/api/brands/{id}/users",
    tags,
    summary: "The brand's admin and customer accounts (owner, or an Admin of the brand)",
    request: { params: BrandParams },
    responses: { 200: json(BrandUserList, "Oldest first."), 403: forbidden, 404: errors[404] },
  }),
  async (c) => {
    const actor = actorOf(c);
    const { id } = c.req.valid("param");
    const db = createDb(c.env.DB);
    await requireBrandRow(db, actor, id);
    const rows = await db
      .select({ user: users })
      .from(users)
      .innerJoin(userBrands, eq(userBrands.userId, users.id))
      .where(
        and(
          eq(userBrands.brandId, id),
          inArray(users.role, ["member", "client"]),
          eq(users.tenantId, DEFAULT_TENANT_ID),
        ),
      )
      .orderBy(asc(users.createdAt), asc(users.id));
    const list = await withBrands(
      db,
      rows.map((r) => r.user),
    );
    return c.json(BrandUserList.parse({ items: list.map((u) => view(u, actor)) }), 200);
  },
);

brandUserRoutes.openapi(
  createRoute({
    method: "post",
    path: "/api/brands/{id}/users",
    tags,
    summary: "Add an Admin or a customer to the brand (username and password, or an invite)",
    description:
      "The owner adds `member` (Admin) or `client` (Müşteri); an Admin of the brand adds customers " +
      "only. With `password` (and a `username` or an `email`) the account is `active` at once and " +
      "`invite` is null. Without one it needs an `email` and is created without a password; the " +
      "invite token (`sui_…`, single use) is returned only here. A taken e-mail or username (any " +
      "case): 409.",
    request: { params: BrandParams, body: jsonBody(BrandUserCreate) },
    responses: {
      201: json(BrandUserCreated, "Created."),
      400: errors[400],
      403: forbidden,
      404: errors[404],
      409: errors[409],
    },
  }),
  async (c) => {
    const actor = actorOf(c);
    const { id: brandId } = c.req.valid("param");
    const input = c.req.valid("json");
    if (actor.kind === "admin" && input.role !== "client") {
      throw new ApiProblem(
        "forbidden",
        "Admin yalnızca müşteri ekleyebilir; yeni admini süper admin ekler.",
      );
    }
    const db = createDb(c.env.DB);
    await requireBrandRow(db, actor, brandId);
    const now = Date.now();
    const userId = newId();
    const values = await newAccountRow(db, userId, input, now);
    const actorRow = await auditActor(db, c.get("principal"));
    // A password now: active at once. Otherwise the invite sets it (e-mail accounts only).
    const invite = values.passwordHash
      ? null
      : await newInvite(db, userId, actor.kind === "admin" ? actor.userId : null, now);
    await db.batch([
      db.insert(users).values(values),
      db.insert(userBrands).values({ userId, brandId, createdAt: new Date(now) }),
      ...(invite ? [invite.insert] : []),
      auditStatement(
        db,
        actorRow,
        {
          action: "user.create",
          entityType: "user",
          entityId: userId,
          brandId,
          detail: {
            name: input.name,
            role: input.role,
            brandIds: [brandId],
            ...(input.username !== undefined ? { username: input.username } : {}),
            via: invite ? "invite" : "password",
          },
        },
        { at: new Date(now) },
      ),
    ]);
    const row = await db.query.users.findFirst({ where: eq(users.id, userId) });
    if (!row) throw notFoundUser();
    return c.json(
      BrandUserCreated.parse({
        user: await oneView(db, row, actor),
        invite: invite ? { token: invite.token, expiresAt: invite.expiresAt.toISOString() } : null,
      }),
      201,
    );
  },
);

brandUserRoutes.openapi(
  createRoute({
    method: "patch",
    path: "/api/brands/{id}/users/{userId}",
    tags,
    summary: "Change an account's role: Admin ↔ Müşteri (owner only)",
    description:
      "The role is the account's (it applies to every brand it has). Owner only: an Admin cannot " +
      "change roles. Open streams of the account are closed.",
    request: { params: BrandUserParams, body: jsonBody(BrandUserUpdate) },
    responses: {
      200: json(BrandUser, "The account."),
      400: errors[400],
      403: forbidden,
      404: errors[404],
    },
  }),
  async (c) => {
    const actor = actorOf(c);
    const { id: brandId, userId } = c.req.valid("param");
    const input = c.req.valid("json");
    const db = createDb(c.env.DB);
    await requireBrandRow(db, actor, brandId);
    const current = await requireBrandUser(db, brandId, userId);
    if (actor.kind !== "owner") {
      throw new ApiProblem("forbidden", "Rolü yalnızca süper admin (sahip) değiştirebilir.");
    }
    if (input.role !== current.role) {
      const now = new Date();
      const actorRow = await auditActor(db, c.get("principal"));
      await db.batch([
        db.update(users).set({ role: input.role, updatedAt: now }).where(eq(users.id, userId)),
        auditStatement(
          db,
          actorRow,
          {
            action: "user.update",
            entityType: "user",
            entityId: userId,
            brandId,
            detail: { name: current.name, role: { from: current.role, to: input.role } },
          },
          { at: now },
        ),
      ]);
      await closeAccountStreams(c.env, { userId });
    }
    const row = await db.query.users.findFirst({ where: eq(users.id, userId) });
    if (!row) throw notFoundUser();
    return c.json(await oneView(db, row, actor), 200);
  },
);

brandUserRoutes.openapi(
  createRoute({
    method: "delete",
    path: "/api/brands/{id}/users/{userId}",
    tags,
    summary: "Take an account off the brand",
    description:
      "Removes the account's link to this brand. An account left without any brand is disabled " +
      "(its sessions end, its open invites stop working); the owner can delete it for good in " +
      "/api/users. An Admin removes customers only. Needs a recent password check (403 " +
      "`reauth_required`).",
    request: { params: BrandUserParams },
    responses: { 204: { description: "Removed." }, 403: forbidden, 404: errors[404] },
  }),
  async (c) => {
    const actor = actorOf(c);
    const { id: brandId, userId } = c.req.valid("param");
    const db = createDb(c.env.DB);
    await requireBrandRow(db, actor, brandId);
    const current = await requireBrandUser(db, brandId, userId);
    assertManageable(actor, current);
    const refused = stepUpRefused(c, actor);
    if (refused) return refused;
    const now = Date.now();
    const remaining = (await brandIdsOf(db, userId)).filter((b) => b !== brandId);
    const disable = remaining.length === 0 && !current.disabledAt;
    const actorRow = await auditActor(db, c.get("principal"));
    await db.batch([
      db
        .delete(userBrands)
        .where(and(eq(userBrands.userId, userId), eq(userBrands.brandId, brandId))),
      ...(disable
        ? [
            db
              .update(users)
              .set({ disabledAt: new Date(now), updatedAt: new Date(now) })
              .where(eq(users.id, userId)),
            revokeSessions(db, userId, now),
            retireInvites(db, userId, now),
          ]
        : []),
      auditStatement(
        db,
        actorRow,
        {
          action: "user.brand_remove",
          entityType: "user",
          entityId: userId,
          brandId,
          detail: { name: current.name, role: current.role, disabled: disable },
        },
        { at: new Date(now) },
      ),
    ]);
    // Streams opened before keep their brand otherwise; close the account's sockets.
    await closeAccountStreams(c.env, { userId });
    return c.body(null, 204);
  },
);

brandUserRoutes.openapi(
  createRoute({
    method: "post",
    path: "/api/brands/{id}/users/{userId}/invite",
    tags,
    summary: "New one-time invite for an account of the brand (also a password reset)",
    description:
      "Earlier unused invites stop working; accepting sets a new password and ends the account's " +
      "sessions. An Admin re-invites customers only, and only customers whose every brand is one " +
      "of the admin's. Needs a recent password check (403 `reauth_required`). Disabled account: 409.",
    request: { params: BrandUserParams },
    responses: {
      201: json(BrandUserWithInvite, "The invite."),
      403: forbidden,
      404: errors[404],
      409: errors[409],
    },
  }),
  async (c) => {
    const actor = actorOf(c);
    const { id: brandId, userId } = c.req.valid("param");
    const db = createDb(c.env.DB);
    await requireBrandRow(db, actor, brandId);
    const current = await requireBrandUser(db, brandId, userId);
    assertManageable(actor, current);
    await assertAdminOwnsAllBrands(db, actor, userId);
    const refused = stepUpRefused(c, actor);
    if (refused) return refused;
    if (current.disabledAt) throw conflict("Hesap devre dışı; önce etkinleştirilmesi gerekir.");
    const invite = await newInvite(db, userId, actor.kind === "admin" ? actor.userId : null);
    const actorRow = await auditActor(db, c.get("principal"));
    await db.batch([
      invite.retire,
      invite.insert,
      auditStatement(db, actorRow, {
        action: "user.invite",
        entityType: "user",
        entityId: userId,
        brandId,
        detail: { name: current.name, expiresAt: invite.expiresAt.toISOString() },
      }),
    ]);
    return c.json(
      BrandUserWithInvite.parse({
        user: await oneView(db, current, actor),
        invite: { token: invite.token, expiresAt: invite.expiresAt.toISOString() },
      }),
      201,
    );
  },
);

brandUserRoutes.openapi(
  createRoute({
    method: "post",
    path: "/api/brands/{id}/users/{userId}/password",
    tags,
    summary: "Set a new password for an account of the brand",
    description:
      "The same rules as a new invite: an Admin sets customers' passwords only, and only of " +
      "customers whose every brand is one of the admin's; a recent password check (403 " +
      "`reauth_required`); a disabled account: 409. The account becomes `active`, its sessions end " +
      "and its open invites stop working. The password is never returned or recorded.",
    request: { params: BrandUserParams, body: jsonBody(UserPasswordSet) },
    responses: {
      200: json(BrandUser, "The account."),
      400: errors[400],
      403: forbidden,
      404: errors[404],
      409: errors[409],
    },
  }),
  async (c) => {
    const actor = actorOf(c);
    const { id: brandId, userId } = c.req.valid("param");
    const { password } = c.req.valid("json");
    const db = createDb(c.env.DB);
    await requireBrandRow(db, actor, brandId);
    const current = await requireBrandUser(db, brandId, userId);
    assertManageable(actor, current);
    await assertAdminOwnsAllBrands(db, actor, userId);
    const refused = stepUpRefused(c, actor);
    if (refused) return refused;
    if (current.disabledAt) throw conflict("Hesap devre dışı; önce etkinleştirilmesi gerekir.");
    const now = Date.now();
    const actorRow = await auditActor(db, c.get("principal"));
    await db.batch([
      ...(await setPasswordStatements(db, userId, password, now)),
      auditStatement(
        db,
        actorRow,
        {
          action: "user.password_set",
          entityType: "user",
          entityId: userId,
          brandId,
          detail: { name: current.name, role: current.role },
        },
        { at: new Date(now) },
      ),
    ]);
    await closeAccountStreams(c.env, { userId });
    const row = await db.query.users.findFirst({ where: eq(users.id, userId) });
    if (!row) throw notFoundUser();
    return c.json(await oneView(db, row, actor), 200);
  },
);

// --- the brand's AI cap and spend ------------------------------------------------------------------

brandUserRoutes.openapi(
  createRoute({
    method: "get",
    path: "/api/brands/{id}/ai-spend",
    tags: ["AI"],
    summary: "The brand's AI spend this month and its cap (owner, or an Admin of the brand)",
    request: { params: BrandParams, query: AiSpendQuery },
    responses: { 200: json(BrandAiSpend, "Spend and cap."), 403: forbidden, 404: errors[404] },
  }),
  async (c) => {
    const actor = actorOf(c);
    const { id } = c.req.valid("param");
    const { tzOffset } = c.req.valid("query");
    const db = createDb(c.env.DB);
    await requireBrandRow(db, actor, id);
    return c.json(BrandAiSpend.parse(await brandSpendSummary(db, id, tzOffset)), 200);
  },
);

brandUserRoutes.openapi(
  createRoute({
    method: "put",
    path: "/api/brands/{id}/ai-cap",
    tags: ["AI"],
    summary: "Set or remove the brand's monthly AI cap (owner only)",
    request: { params: BrandParams, body: jsonBody(BrandAiCapPut), query: AiSpendQuery },
    responses: {
      200: json(BrandAiSpend, "Spend and the new cap."),
      403: forbidden,
      404: errors[404],
    },
  }),
  async (c) => {
    const actor = actorOf(c);
    if (actor.kind !== "owner") {
      throw new ApiProblem("forbidden", "Marka tavanını yalnızca süper admin (sahip) ayarlar.");
    }
    const { id } = c.req.valid("param");
    const { monthlyUsd } = c.req.valid("json");
    const { tzOffset } = c.req.valid("query");
    const db = createDb(c.env.DB);
    const brand = await requireBrandRow(db, actor, id);
    const now = new Date();
    const actorRow = await auditActor(db, c.get("principal"));
    await db.batch([
      db.update(brands).set({ aiMonthlyCapUsd: monthlyUsd }).where(eq(brands.id, id)),
      auditStatement(
        db,
        actorRow,
        {
          action: "brand.ai_cap",
          entityType: "brand",
          entityId: id,
          brandId: id,
          detail: { name: brand.name, from: brand.aiMonthlyCapUsd ?? null, to: monthlyUsd },
        },
        { at: now },
      ),
    ]);
    return c.json(BrandAiSpend.parse(await brandSpendSummary(db, id, tzOffset)), 200);
  },
);
