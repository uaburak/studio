import {
  allows,
  CLIENT_RUN_HEADER,
  DEFAULT_TENANT_ID,
  OAUTH_CALLBACK_PATHS,
  permissionOfRequest,
  ROLE_FORBIDDEN_MESSAGE,
} from "@studio/contract";
import { and, eq, inArray, isNull, type SQL, sql } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import type { Context, MiddlewareHandler } from "hono";
import { createDb, type Db } from "../db/client.ts";
import { agentRuns, conversations, userBrands, users } from "../db/schema.ts";
import type { Principal, UserPrincipal } from "../middleware/access.ts";
import { ApiProblem, errorBody } from "./errors.ts";
import { resolveRole } from "./roles.ts";
import type { AppEnv } from "./router.ts";

/*
 * ADMIN SCOPE (2026-11-27) — the "Admin" role (`member` in the database) and agent runs started by
 * an admin. An admin reaches the owner's surface (/api/*) but ONLY for the brands given to the
 * account (`user_brands`); everything else answers 403 (a route that is not brand data) or 404 (a
 * resource of another brand: never 403, so an admin cannot learn that another brand's id exists).
 *
 * THE TABLE: `ADMIN_ROUTES` names every owner route explicitly, as (method, path) → rule:
 *   - `forbidden`: the owner's own business (settings, keys, budget, accounts, devices, workers,
 *     audit log, maintenance, new brands…) or a route whose brand scoping is not certain yet;
 *   - `scoped`: every path parameter named in `params` must be an existing resource of a brand in
 *     the scope (looked up in the database, `brandOfEntity`); body fields in `body` likewise, and
 *     with `requireBrand` at least one of them must be present (a create without a brand is
 *     refused for an admin);
 *   - `list`: the handler puts the scope into its SQL (`scopeCondition`, never filtering after the
 *     fetch); a `brandId` filter outside the scope is 404 here;
 *   - `handler`: the handler enforces the scope itself (multipart uploads, brand users).
 * A route missing from the table answers 403 (DEFAULT DENY). On top of the rule, every id-looking
 * value of the query string and the JSON body is looked up in every brand-owned table
 * (`foreignIds`): one that belongs to another brand (or to no brand) makes the request 404. So a
 * body naming another brand's asset, template, product, content… is refused even when the route
 * forgot to name that field.
 *
 * AGENT RUNS: a message an admin sends starts a run with `agent_runs.scope_user_id` = the admin.
 * The worker names the run on every call of that turn (`X-Studio-Run`, apps/worker api.ts
 * `forRun`). `runScopeGuard` then gives those calls the brand scope of the run — the admin's
 * brands, and of those only the conversation's brand — and applies the same table to them, plus
 * the run's own turn API (/api/worker/runs/{runId}/…). Every other worker route is 403 for such a
 * call. The run's own turn API refuses calls WITHOUT the header for a scoped run (an older worker
 * that does not name the run cannot carry out an admin turn at all: fail closed).
 *
 * The owner, the Mac, paired devices, the worker outside scoped runs and customers are unchanged.
 */

// --- principal ---------------------------------------------------------------------------------

/** An Admin (`member`) session of the default tenant. */
export function isAdminSession(principal: Principal | undefined): principal is UserPrincipal {
  return (
    principal?.kind === "user" &&
    principal.role === "member" &&
    principal.tenantId === DEFAULT_TENANT_ID
  );
}

/** The brand scope of this request: null = unrestricted (owner, worker, Mac, device). */
export function brandScopeOf(c: Context<AppEnv>): string[] | null {
  return c.get("brandScope") ?? null;
}

/** The Admin a scoped request acts for (chat commands record it on the turns they start). */
export function scopeUserIdOf(c: Context<AppEnv>): string | null {
  return c.get("scopeUserId") ?? null;
}

/** SQL that limits `column` to the request's brands (undefined: no limit). */
export function scopeCondition(c: Context<AppEnv>, column: SQLiteColumn | SQL): SQL | undefined {
  const scope = brandScopeOf(c);
  if (scope === null) return undefined;
  if (scope.length === 0) return sql`0 = 1`;
  return inArray(column as SQLiteColumn, scope);
}

/** Pushes `scopeCondition` onto a list of conditions (lists). */
export function pushScope(c: Context<AppEnv>, where: SQL[], column: SQLiteColumn | SQL): void {
  const cond = scopeCondition(c, column);
  if (cond) where.push(cond);
}

export function outOfScope(what = "Kayıt"): ApiProblem {
  return new ApiProblem("not_found", `${what} bulunamadı.`);
}

/** 404 unless the request may touch `brandId` (no-op without a scope). Null = brandless. */
export function assertBrandInScope(c: Context<AppEnv>, brandId: string | null | undefined): void {
  const scope = brandScopeOf(c);
  if (scope === null) return;
  if (!brandId || !scope.includes(brandId)) throw outOfScope("Marka");
}

/** Whether the request may touch `brandId` (true without a scope). */
export function brandAllowed(c: Context<AppEnv>, brandId: string | null | undefined): boolean {
  const scope = brandScopeOf(c);
  if (scope === null) return true;
  return !!brandId && scope.includes(brandId);
}

// --- entities ----------------------------------------------------------------------------------

/** Resources whose brand the guard can look up by id. */
export type ScopedEntity =
  | "brand"
  | "content"
  | "version"
  | "conversation"
  | "message"
  | "run"
  | "alias"
  | "plan"
  | "planItem"
  | "job"
  | "asset"
  | "schedule"
  | "socialAccount"
  | "template"
  | "comment"
  | "approval"
  | "product"
  | "skill";

/**
 * id → brand per entity (`?` is the id). Rows with a null brand (a brandless conversation or job)
 * answer null: out of every admin scope.
 */
interface EntitySource {
  /** FROM clause (with joins). */
  from: string;
  /** The id column. */
  id: string;
  /** The brand column. */
  brand: string;
  /** Extra condition. */
  extra?: string;
}

const join = (table: string, alias: string, parent: string, palias: string, fk: string) =>
  `${table} ${alias} join ${parent} ${palias} on ${palias}.id = ${alias}.${fk}`;

const ENTITY_SOURCES: Record<ScopedEntity, EntitySource> = {
  brand: {
    from: "brands b",
    id: "b.id",
    brand: "b.id",
    extra: `b.tenant_id = '${DEFAULT_TENANT_ID}'`,
  },
  content: { from: "contents x", id: "x.id", brand: "x.brand_id" },
  version: {
    from: join("content_versions", "v", "contents", "c", "content_id"),
    id: "v.id",
    brand: "c.brand_id",
  },
  conversation: { from: "conversations x", id: "x.id", brand: "x.brand_id" },
  message: {
    from: join("messages", "m", "conversations", "c", "conversation_id"),
    id: "m.id",
    brand: "c.brand_id",
  },
  run: {
    from: join("agent_runs", "r", "conversations", "c", "conversation_id"),
    id: "r.id",
    brand: "c.brand_id",
  },
  alias: {
    from: join("conversation_aliases", "a", "conversations", "c", "conversation_id"),
    id: "a.id",
    brand: "c.brand_id",
  },
  plan: { from: "content_plans x", id: "x.id", brand: "x.brand_id" },
  planItem: {
    from: join("plan_items", "i", "content_plans", "p", "plan_id"),
    id: "i.id",
    brand: "p.brand_id",
  },
  job: { from: "jobs x", id: "x.id", brand: "x.brand_id" },
  asset: { from: "assets x", id: "x.id", brand: "x.brand_id" },
  schedule: { from: "schedules x", id: "x.id", brand: "x.brand_id" },
  socialAccount: { from: "social_accounts x", id: "x.id", brand: "x.brand_id" },
  template: { from: "content_templates x", id: "x.id", brand: "x.brand_id" },
  comment: { from: "post_comments x", id: "x.id", brand: "x.brand_id" },
  approval: { from: "approval_requests x", id: "x.id", brand: "x.brand_id" },
  product: { from: "brand_products x", id: "x.id", brand: "x.brand_id" },
  skill: { from: "brand_skills x", id: "x.id", brand: "x.brand_id" },
};

function entityQuery(source: EntitySource, idMatch: string): string {
  const extra = source.extra ? ` and ${source.extra}` : "";
  return `select ${source.id} as id, ${source.brand} as brand_id from ${source.from} where ${source.id} ${idMatch}${extra}`;
}

/** The brand of one resource: `undefined` when it does not exist, null when it has no brand. */
export async function brandOfEntity(
  db: D1Database,
  entity: ScopedEntity,
  id: string,
): Promise<string | null | undefined> {
  const row = await db
    .prepare(entityQuery(ENTITY_SOURCES[entity], "= ?"))
    .bind(id)
    .first<{ brand_id: string | null }>();
  if (!row) return undefined;
  return row.brand_id ?? null;
}

/**
 * Every id-looking string of a request (query values, comma lists, JSON body values at any depth)
 * that names a resource of a brand-owned table: id → brand (null = brandless). One batch: the
 * candidate list goes in once per table as a JSON array (`json_each`), so D1's bound-parameter
 * limit is never reached.
 */
export async function brandsOfIds(
  db: D1Database,
  ids: readonly string[],
): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  if (ids.length === 0) return out;
  const parts = Object.values(ENTITY_SOURCES).map((source) =>
    entityQuery(source, "in (select value from json_each(?))"),
  );
  const json = JSON.stringify(ids);
  // One round trip (D1 caps compound SELECTs, so one statement per table in a batch).
  const answers = await db.batch<{ id: string; brand_id: string | null }>(
    parts.map((q) => db.prepare(q).bind(json)),
  );
  for (const r of answers.flatMap((a) => a.results)) {
    const known = out.get(r.id);
    // An id found in two tables (never in practice): keep the more restrictive (null) answer.
    if (known === undefined) out.set(r.id, r.brand_id ?? null);
    else if (known !== (r.brand_id ?? null)) out.set(r.id, null);
  }
  return out;
}

const ID_LIKE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{2,127}$/;
const MAX_CANDIDATES = 400;

/** Keys whose values name resources (`brandId`, `assetIds`, `id`, `ids`, `content_id` …). */
const ID_KEY = /(^ids?$|Ids?$|_ids?$)/;

/**
 * Id-looking strings of a JSON value (depth-limited). `keyed`: only values under id-named keys
 * (at any depth) — the fallback for big bodies (a canvas document has thousands of short strings).
 */
export function collectIds(
  value: unknown,
  into: Set<string>,
  options: { keyed?: boolean; underIdKey?: boolean } = {},
  depth = 0,
): void {
  if (into.size > MAX_CANDIDATES || depth > 12) return;
  const take = !options.keyed || options.underIdKey;
  if (typeof value === "string") {
    if (!take) return;
    for (const piece of value.length <= 4096 ? value.split(",") : []) {
      const s = piece.trim();
      if (ID_LIKE.test(s)) into.add(s);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const v of value) collectIds(v, into, options, depth + 1);
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      collectIds(
        v,
        into,
        { ...options, underIdKey: options.underIdKey || ID_KEY.test(key) },
        depth + 1,
      );
    }
  }
}

// --- the table -----------------------------------------------------------------------------------

export type AdminRule =
  | { kind: "forbidden"; why: string }
  | {
      kind: "scoped";
      /** Path parameters → the resource they name (must exist, in scope). */
      params?: Record<string, ScopedEntity>;
      /** JSON body fields → the resource they name (when present: must exist, in scope). */
      body?: Record<string, ScopedEntity>;
      /** At least one `body` field must be present (creates). */
      requireBrand?: boolean;
    }
  | { kind: "list" }
  | { kind: "handler"; why: string };

export interface AdminRoute {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  rule: AdminRule;
}

const F = (why: string): AdminRule => ({ kind: "forbidden", why });
const OWNER = F("sahibin genel ayarı");
const p = (
  params: Record<string, ScopedEntity>,
  more: Omit<Extract<AdminRule, { kind: "scoped" }>, "kind" | "params"> = {},
): AdminRule => ({
  kind: "scoped",
  params,
  ...more,
});
const brandParam = (name = "brandId") => p({ [name]: "brand" });
const LIST: AdminRule = { kind: "list" };

/**
 * Every owner route (paths as in the route definitions). /api/auth/*, /api/health, /api/client/*
 * (customers) and /api/worker/* (worker token) are decided elsewhere and are not listed.
 */
export const ADMIN_ROUTES: readonly AdminRoute[] = [
  // --- AI: keys, budget, preferences = the owner's ----------------------------------------------
  { method: "GET", path: "/api/ai/keys", rule: OWNER },
  { method: "PUT", path: "/api/ai/keys/{provider}", rule: OWNER },
  { method: "POST", path: "/api/ai/keys/{provider}/check", rule: OWNER },
  { method: "DELETE", path: "/api/ai/keys/{provider}", rule: OWNER },
  {
    method: "GET",
    path: "/api/ai/spend",
    rule: F("genel harcama; marka harcaması /api/brands/{id}/ai-spend"),
  },
  { method: "PUT", path: "/api/ai/budget", rule: OWNER },
  { method: "GET", path: "/api/ai/preferences", rule: OWNER },
  { method: "PUT", path: "/api/ai/preferences", rule: OWNER },
  { method: "POST", path: "/api/ai/claude-limit/decision", rule: OWNER },
  // --- brand AI cap / spend ---------------------------------------------------------------------
  { method: "GET", path: "/api/brands/{id}/ai-spend", rule: brandParam("id") },
  {
    method: "PUT",
    path: "/api/brands/{id}/ai-cap",
    rule: F("marka tavanını yalnızca sahip ayarlar"),
  },
  // --- approvals --------------------------------------------------------------------------------
  { method: "GET", path: "/api/approvals", rule: LIST },
  { method: "GET", path: "/api/approvals/{id}", rule: p({ id: "approval" }) },
  { method: "POST", path: "/api/approvals/{id}/approve", rule: p({ id: "approval" }) },
  { method: "POST", path: "/api/approvals/{id}/reject", rule: p({ id: "approval" }) },
  { method: "POST", path: "/api/approvals/{id}/regenerate", rule: p({ id: "approval" }) },
  // --- assets -----------------------------------------------------------------------------------
  { method: "GET", path: "/api/assets/{id}/similar", rule: p({ id: "asset" }) },
  {
    method: "POST",
    path: "/api/assets/analysis/backfill",
    rule: F("tüm markaları tarayan bakım işi"),
  },
  {
    method: "POST",
    path: "/api/assets",
    rule: { kind: "handler", why: "multipart: marka alanını yükleme işleyicisi denetler" },
  },
  { method: "GET", path: "/api/assets", rule: LIST },
  { method: "GET", path: "/api/assets/{id}", rule: p({ id: "asset" }) },
  { method: "GET", path: "/api/assets/{id}/content", rule: p({ id: "asset" }) },
  { method: "GET", path: "/api/assets/{id}/usage", rule: p({ id: "asset" }) },
  { method: "DELETE", path: "/api/assets/{id}", rule: p({ id: "asset" }) },
  { method: "POST", path: "/api/assets/{id}/restore", rule: p({ id: "asset" }) },
  { method: "GET", path: "/api/assets/{id}/thumbnail", rule: p({ id: "asset" }) },
  // --- roles and permissions: the owner's ------------------------------------------------------
  { method: "GET", path: "/api/roles", rule: OWNER },
  { method: "PATCH", path: "/api/roles/{id}", rule: OWNER },
  // --- audit log --------------------------------------------------------------------------------
  { method: "GET", path: "/api/audit-log", rule: OWNER },
  // --- brand data -------------------------------------------------------------------------------
  { method: "GET", path: "/api/brands/{brandId}/kit", rule: brandParam() },
  { method: "PUT", path: "/api/brands/{brandId}/kit", rule: brandParam() },
  { method: "GET", path: "/api/brands/{brandId}/products", rule: brandParam() },
  { method: "POST", path: "/api/brands/{brandId}/products", rule: brandParam() },
  {
    method: "GET",
    path: "/api/brands/{brandId}/products/{productId}",
    rule: p({ brandId: "brand", productId: "product" }),
  },
  {
    method: "PATCH",
    path: "/api/brands/{brandId}/products/{productId}",
    rule: p({ brandId: "brand", productId: "product" }),
  },
  {
    method: "DELETE",
    path: "/api/brands/{brandId}/products/{productId}",
    rule: p({ brandId: "brand", productId: "product" }),
  },
  { method: "GET", path: "/api/brands/{brandId}/profiles/current", rule: brandParam() },
  { method: "GET", path: "/api/brands/{brandId}/profiles", rule: brandParam() },
  { method: "POST", path: "/api/brands/{brandId}/profiles", rule: brandParam() },
  { method: "GET", path: "/api/brands/{brandId}/profiles/{version}", rule: brandParam() },
  { method: "PATCH", path: "/api/brands/{brandId}/profiles/{version}", rule: brandParam() },
  { method: "POST", path: "/api/brands/{brandId}/profiles/{version}/approve", rule: brandParam() },
  { method: "GET", path: "/api/brands/{brandId}/skills", rule: brandParam() },
  { method: "POST", path: "/api/brands/{brandId}/skills", rule: brandParam() },
  {
    method: "GET",
    path: "/api/brands/{brandId}/skills/{skillId}",
    rule: p({ brandId: "brand", skillId: "skill" }),
  },
  {
    method: "PATCH",
    path: "/api/brands/{brandId}/skills/{skillId}",
    rule: p({ brandId: "brand", skillId: "skill" }),
  },
  {
    method: "DELETE",
    path: "/api/brands/{brandId}/skills/{skillId}",
    rule: p({ brandId: "brand", skillId: "skill" }),
  },
  {
    method: "GET",
    path: "/api/brands/{brandId}/skills/{skillId}/versions",
    rule: p({ brandId: "brand", skillId: "skill" }),
  },
  {
    method: "GET",
    path: "/api/brands/{brandId}/skills/{skillId}/versions/{version}",
    rule: p({ brandId: "brand", skillId: "skill" }),
  },
  {
    method: "POST",
    path: "/api/brands/{brandId}/skills/{skillId}/versions/{version}/restore",
    rule: p({ brandId: "brand", skillId: "skill" }),
  },
  { method: "GET", path: "/api/brands", rule: LIST },
  { method: "POST", path: "/api/brands", rule: F("yeni marka açmak sahibin işi") },
  { method: "GET", path: "/api/brands/{id}", rule: brandParam("id") },
  { method: "PATCH", path: "/api/brands/{id}", rule: brandParam("id") },
  { method: "GET", path: "/api/brands/{brandId}/mention-candidates", rule: brandParam() },
  { method: "GET", path: "/api/brands/{brandId}/check-settings", rule: brandParam() },
  { method: "PUT", path: "/api/brands/{brandId}/check-settings", rule: brandParam() },
  { method: "GET", path: "/api/brands/{brandId}/planning-settings", rule: brandParam() },
  { method: "PUT", path: "/api/brands/{brandId}/planning-settings", rule: brandParam() },
  { method: "GET", path: "/api/brands/{brandId}/planning-context", rule: brandParam() },
  { method: "GET", path: "/api/brands/{brandId}/series-profile", rule: brandParam() },
  { method: "PUT", path: "/api/brands/{brandId}/series-profile", rule: brandParam() },
  { method: "PUT", path: "/api/brands/{brandId}/series-settings", rule: brandParam() },
  { method: "POST", path: "/api/brands/{brandId}/series-profile/refresh", rule: brandParam() },
  { method: "GET", path: "/api/brands/{brandId}/templates", rule: brandParam() },
  { method: "GET", path: "/api/brands/{id}/publish-locations", rule: brandParam("id") },
  // The profile grid's order: the ids in the body are checked by `foreignIds` (another brand: 404).
  { method: "GET", path: "/api/brands/{id}/grid", rule: brandParam("id") },
  { method: "POST", path: "/api/brands/{id}/grid/reorder", rule: brandParam("id") },
  { method: "POST", path: "/api/brands/{id}/grid/move", rule: brandParam("id") },
  { method: "POST", path: "/api/brands/{id}/publish-locations", rule: brandParam("id") },
  {
    method: "DELETE",
    path: "/api/brands/{id}/publish-locations/{locationId}",
    rule: brandParam("id"),
  },
  { method: "GET", path: "/api/brands/{id}/performance", rule: brandParam("id") },
  { method: "GET", path: "/api/brands/{id}/best-times", rule: brandParam("id") },
  { method: "GET", path: "/api/brands/{id}/performance-summary", rule: brandParam("id") },
  // --- brand users ("Kullanıcılar" tab) ---------------------------------------------------------
  { method: "GET", path: "/api/brands/{id}/users", rule: brandParam("id") },
  {
    method: "POST",
    path: "/api/brands/{id}/users",
    rule: { kind: "handler", why: "rol kuralı işleyicide (admin yalnızca müşteri ekler)" },
  },
  {
    method: "PATCH",
    path: "/api/brands/{id}/users/{userId}",
    rule: { kind: "handler", why: "rol kuralı işleyicide" },
  },
  {
    method: "DELETE",
    path: "/api/brands/{id}/users/{userId}",
    rule: { kind: "handler", why: "rol kuralı işleyicide" },
  },
  {
    method: "POST",
    path: "/api/brands/{id}/users/{userId}/invite",
    rule: { kind: "handler", why: "rol kuralı işleyicide" },
  },
  {
    method: "POST",
    path: "/api/brands/{id}/users/{userId}/password",
    rule: { kind: "handler", why: "rol kuralı işleyicide (admin yalnızca kendi müşterisine)" },
  },
  // --- bulk / maintenance -----------------------------------------------------------------------
  { method: "POST", path: "/api/contents/revise", rule: { kind: "scoped" } },
  { method: "POST", path: "/api/jobs/{id}/retry", rule: p({ id: "job" }) },
  { method: "GET", path: "/api/estimates/generation", rule: { kind: "scoped" } },
  { method: "POST", path: "/api/maintenance/purge", rule: OWNER },
  // --- customer shares (agency side) ------------------------------------------------------------
  { method: "POST", path: "/api/contents/{id}/client-share", rule: p({ id: "content" }) },
  { method: "GET", path: "/api/contents/{id}/client-share", rule: p({ id: "content" }) },
  { method: "DELETE", path: "/api/contents/{id}/client-share", rule: p({ id: "content" }) },
  {
    method: "POST",
    path: "/api/contents/{id}/client-share/verbal-approval",
    rule: p({ id: "content" }),
  },
  { method: "POST", path: "/api/contents/{id}/client-feedback", rule: p({ id: "content" }) },
  { method: "GET", path: "/api/client-feedback", rule: LIST },
  // --- comments ---------------------------------------------------------------------------------
  { method: "GET", path: "/api/comments", rule: LIST },
  { method: "GET", path: "/api/comments/summary", rule: LIST },
  { method: "POST", path: "/api/comments/read", rule: LIST },
  {
    // An Admin: only with `brandId` of its own brand (the worker then reads only that brand's
    // accounts; without a brand the job would read every account).
    method: "POST",
    path: "/api/comments/sync",
    rule: p({}, { body: { brandId: "brand" }, requireBrand: true }),
  },
  { method: "GET", path: "/api/comments/{id}", rule: p({ id: "comment" }) },
  { method: "POST", path: "/api/comments/{id}/reply", rule: p({ id: "comment" }) },
  { method: "POST", path: "/api/comments/{id}/moderate", rule: p({ id: "comment" }) },
  { method: "POST", path: "/api/comments/{id}/retry", rule: p({ id: "comment" }) },
  { method: "POST", path: "/api/comments/{id}/suggest", rule: p({ id: "comment" }) },
  // --- content checks ---------------------------------------------------------------------------
  { method: "GET", path: "/api/contents/{id}/checks", rule: p({ id: "content" }) },
  { method: "POST", path: "/api/contents/{id}/checks", rule: p({ id: "content" }) },
  // --- contents ---------------------------------------------------------------------------------
  { method: "GET", path: "/api/contents", rule: LIST },
  { method: "GET", path: "/api/content-versions", rule: { kind: "scoped" } },
  {
    method: "POST",
    path: "/api/contents",
    rule: p({}, { body: { brandId: "brand" }, requireBrand: true }),
  },
  { method: "GET", path: "/api/contents/{id}", rule: p({ id: "content" }) },
  { method: "PATCH", path: "/api/contents/{id}", rule: p({ id: "content" }) },
  { method: "DELETE", path: "/api/contents/{id}", rule: p({ id: "content" }) },
  { method: "POST", path: "/api/contents/{id}/restore", rule: p({ id: "content" }) },
  { method: "POST", path: "/api/contents/{id}/approve", rule: p({ id: "content" }) },
  { method: "POST", path: "/api/contents/{id}/transition", rule: p({ id: "content" }) },
  { method: "GET", path: "/api/contents/{id}/versions", rule: p({ id: "content" }) },
  { method: "POST", path: "/api/contents/{id}/versions", rule: p({ id: "content" }) },
  { method: "GET", path: "/api/contents/{id}/versions/{version}", rule: p({ id: "content" }) },
  { method: "PATCH", path: "/api/contents/{id}/versions/{version}", rule: p({ id: "content" }) },
  {
    method: "POST",
    path: "/api/contents/{id}/versions/{version}/restore",
    rule: p({ id: "content" }),
  },
  {
    method: "POST",
    path: "/api/contents/{id}/versions/{version}/html-edit",
    rule: p({ id: "content" }),
  },
  { method: "POST", path: "/api/contents/{id}/duplicate", rule: p({ id: "content" }) },
  // --- conversations ----------------------------------------------------------------------------
  { method: "GET", path: "/api/conversations/{id}/stream", rule: p({ id: "conversation" }) },
  { method: "GET", path: "/api/conversations/client-summary", rule: LIST },
  { method: "POST", path: "/api/conversations/{id}/agency-reply", rule: p({ id: "conversation" }) },
  { method: "POST", path: "/api/conversations/{id}/client-read", rule: p({ id: "conversation" }) },
  { method: "GET", path: "/api/conversations", rule: LIST },
  {
    method: "POST",
    path: "/api/conversations",
    rule: p({}, { body: { brandId: "brand" }, requireBrand: true }),
  },
  { method: "GET", path: "/api/conversations/{id}", rule: p({ id: "conversation" }) },
  { method: "PATCH", path: "/api/conversations/{id}", rule: p({ id: "conversation" }) },
  { method: "GET", path: "/api/conversations/{id}/messages", rule: p({ id: "conversation" }) },
  { method: "POST", path: "/api/conversations/{id}/messages", rule: p({ id: "conversation" }) },
  {
    method: "POST",
    path: "/api/conversations/{id}/messages/{messageId}/answer",
    rule: p({ id: "conversation", messageId: "message" }),
  },
  {
    method: "POST",
    path: "/api/conversations/{id}/messages/{messageId}/answers",
    rule: p({ id: "conversation", messageId: "message" }),
  },
  {
    method: "POST",
    path: "/api/conversations/{id}/messages/{messageId}/consent",
    rule: p({ id: "conversation", messageId: "message" }),
  },
  { method: "GET", path: "/api/conversations/{id}/aliases", rule: p({ id: "conversation" }) },
  {
    method: "PATCH",
    path: "/api/conversations/{id}/aliases/{aliasId}",
    rule: p({ id: "conversation", aliasId: "alias" }),
  },
  { method: "GET", path: "/api/conversations/{id}/runs", rule: p({ id: "conversation" }) },
  // --- devices / pairing / host / tools / workers / tokens / users = the owner's -----------------
  { method: "POST", path: "/api/pairing/codes", rule: OWNER },
  { method: "DELETE", path: "/api/pairing/codes", rule: OWNER },
  { method: "GET", path: "/api/pairing/routes", rule: OWNER },
  { method: "PUT", path: "/api/pairing/routes", rule: OWNER },
  // Mac only (requireMacHost): an admin is refused before the table.
  { method: "PUT", path: "/api/pairing/directory", rule: OWNER },
  { method: "DELETE", path: "/api/pairing/directory", rule: OWNER },
  { method: "GET", path: "/api/devices", rule: OWNER },
  { method: "POST", path: "/api/devices/self/revoke", rule: OWNER },
  { method: "POST", path: "/api/devices/{id}/revoke", rule: OWNER },
  { method: "GET", path: "/api/host/settings", rule: OWNER },
  { method: "POST", path: "/api/host/settings/changes", rule: OWNER },
  { method: "POST", path: "/api/host/settings/sync", rule: OWNER },
  {
    method: "GET",
    path: "/api/workers/presence",
    rule: {
      kind: "handler",
      why: "Admin'e kısıtlı görünüm: çevrimiçi mi, hangi modeller hazır (hub.ts scopedPresence)",
    },
  },
  { method: "GET", path: "/api/workers/claude", rule: OWNER },
  { method: "POST", path: "/api/workers/claude/login", rule: OWNER },
  { method: "POST", path: "/api/workers/claude/status", rule: OWNER },
  { method: "GET", path: "/api/workers/gemini", rule: OWNER },
  { method: "POST", path: "/api/workers/gemini/status", rule: OWNER },
  { method: "GET", path: "/api/workers/providers", rule: OWNER },
  { method: "POST", path: "/api/workers/providers/status", rule: OWNER },
  { method: "POST", path: "/api/workers/codex/login", rule: OWNER },
  { method: "POST", path: "/api/workers/antigravity/login", rule: OWNER },
  {
    method: "GET",
    path: "/api/hub/canvas",
    rule: {
      kind: "handler",
      why: "telefonun tuval worker'ı yalnızca kapsamdaki markaların tuval işlerini alır (hub.ts /device-worker)",
    },
  },
  { method: "GET", path: "/api/workers/tokens", rule: OWNER },
  { method: "POST", path: "/api/workers/tokens", rule: OWNER },
  { method: "DELETE", path: "/api/workers/tokens/{id}", rule: OWNER },
  // --- Mac → cloud mirroring (Aşama 4–5) ---------------------------------------------------------
  { method: "GET", path: "/api/mirror-tokens", rule: OWNER },
  { method: "POST", path: "/api/mirror-tokens", rule: OWNER },
  { method: "DELETE", path: "/api/mirror-tokens/{id}", rule: OWNER },
  { method: "PUT", path: "/api/publishing/mirror", rule: OWNER },
  { method: "DELETE", path: "/api/publishing/mirror", rule: OWNER },
  { method: "GET", path: "/api/tools", rule: OWNER },
  { method: "POST", path: "/api/tools/refresh", rule: OWNER },
  { method: "POST", path: "/api/tools/{id}/install", rule: OWNER },
  { method: "POST", path: "/api/tools/{id}/uninstall", rule: OWNER },
  {
    method: "GET",
    path: "/api/users",
    rule: F("tüm hesaplar; marka kullanıcıları /api/brands/{id}/users"),
  },
  { method: "POST", path: "/api/users", rule: OWNER },
  { method: "PATCH", path: "/api/users/{id}", rule: OWNER },
  { method: "POST", path: "/api/users/{id}/invite", rule: OWNER },
  { method: "POST", path: "/api/users/{id}/password", rule: OWNER },
  { method: "DELETE", path: "/api/users/{id}", rule: OWNER },
  // --- insights ---------------------------------------------------------------------------------
  { method: "GET", path: "/api/contents/{id}/performance", rule: p({ id: "content" }) },
  {
    // An Admin: only for its own brand or one of its posts (`brandId` / `contentId` required).
    method: "POST",
    path: "/api/insights/sync",
    rule: p({}, { body: { brandId: "brand", contentId: "content" }, requireBrand: true }),
  },
  // --- instagram import -------------------------------------------------------------------------
  {
    method: "POST",
    path: "/api/social-accounts/{id}/instagram-import",
    rule: p({ id: "socialAccount" }),
  },
  {
    method: "GET",
    path: "/api/social-accounts/{id}/instagram-import",
    rule: p({ id: "socialAccount" }),
  },
  // --- jobs -------------------------------------------------------------------------------------
  {
    method: "GET",
    path: "/api/jobs/stream",
    rule: { kind: "handler", why: "akış yalnızca kapsamdaki tek marka ya da iş için açılır" },
  },
  { method: "GET", path: "/api/jobs", rule: LIST },
  {
    method: "POST",
    path: "/api/jobs",
    rule: p({}, { body: { brandId: "brand", contentId: "content" }, requireBrand: true }),
  },
  { method: "GET", path: "/api/jobs/{id}", rule: p({ id: "job" }) },
  { method: "POST", path: "/api/jobs/{id}/cancel", rule: p({ id: "job" }) },
  // --- music library (lib/music-library.ts) -----------------------------------------------------
  // Tracks are not in ENTITY_SOURCES on purpose: a general track has no brand, and an admin may
  // still pick it for its reels. The handlers apply the rules (general: read only; another
  // brand's track: 404).
  { method: "GET", path: "/api/music/tracks", rule: LIST },
  {
    method: "POST",
    path: "/api/music/tracks",
    rule: { kind: "handler", why: "multipart: marka ve genel kütüphane kuralı işleyicide" },
  },
  {
    method: "GET",
    path: "/api/music/tracks/{id}",
    rule: { kind: "handler", why: "genel parça herkese açık, marka parçası kapsamda (işleyici)" },
  },
  {
    method: "PATCH",
    path: "/api/music/tracks/{id}",
    rule: { kind: "handler", why: "genel parça yalnızca sahibin (işleyici)" },
  },
  {
    method: "DELETE",
    path: "/api/music/tracks/{id}",
    rule: { kind: "handler", why: "genel parça yalnızca sahibin (işleyici)" },
  },
  {
    method: "GET",
    path: "/api/music/tracks/{id}/content",
    rule: { kind: "handler", why: "genel parça dinlenebilir, marka parçası kapsamda (işleyici)" },
  },
  {
    method: "POST",
    path: "/api/music/generate",
    rule: p({}, { body: { brandId: "brand" }, requireBrand: true }),
  },
  // --- planning ---------------------------------------------------------------------------------
  { method: "GET", path: "/api/special-days", rule: { kind: "scoped" } },
  { method: "GET", path: "/api/special-days/overrides", rule: OWNER },
  { method: "PUT", path: "/api/special-days/overrides", rule: OWNER },
  // --- plans / runs -----------------------------------------------------------------------------
  { method: "GET", path: "/api/agent-runs/{id}", rule: p({ id: "run" }) },
  { method: "POST", path: "/api/agent-runs/{id}/cancel", rule: p({ id: "run" }) },
  { method: "GET", path: "/api/plans", rule: LIST },
  { method: "GET", path: "/api/plans/{id}", rule: p({ id: "plan" }) },
  { method: "PATCH", path: "/api/plans/{id}", rule: p({ id: "plan" }) },
  { method: "POST", path: "/api/plans/{id}/accept", rule: p({ id: "plan" }) },
  { method: "POST", path: "/api/plans/{id}/reject", rule: p({ id: "plan" }) },
  { method: "POST", path: "/api/plans/{id}/generate", rule: p({ id: "plan" }) },
  // Plan → calendar: the plan and every named account must be the admin's brand (body ids are
  // looked up like every request's; another brand's account is 404).
  { method: "POST", path: "/api/plans/{id}/schedule", rule: p({ id: "plan" }) },
  { method: "POST", path: "/api/plans/{id}/items", rule: p({ id: "plan" }) },
  {
    method: "PATCH",
    path: "/api/plans/{id}/items/{itemId}",
    rule: p({ id: "plan", itemId: "planItem" }),
  },
  {
    method: "DELETE",
    path: "/api/plans/{id}/items/{itemId}",
    rule: p({ id: "plan", itemId: "planItem" }),
  },
  // --- publish details --------------------------------------------------------------------------
  { method: "PUT", path: "/api/contents/{id}/publish-details", rule: p({ id: "content" }) },
  // --- publishing (cloud publisher, lateness, sync) = the owner's ---------------------------------
  { method: "GET", path: "/api/publishing/status", rule: OWNER },
  { method: "PUT", path: "/api/publishing/cloud", rule: OWNER },
  { method: "DELETE", path: "/api/publishing/cloud", rule: OWNER },
  { method: "PATCH", path: "/api/publishing/settings", rule: OWNER },
  { method: "POST", path: "/api/publishing/sync", rule: OWNER },
  { method: "GET", path: "/api/publish-logs", rule: LIST },
  // --- schedules --------------------------------------------------------------------------------
  { method: "GET", path: "/api/schedules", rule: LIST },
  {
    method: "POST",
    path: "/api/schedules",
    rule: p({}, { body: { contentId: "content" }, requireBrand: true }),
  },
  {
    method: "POST",
    path: "/api/schedules/preflight",
    rule: p({}, { body: { contentId: "content" }, requireBrand: true }),
  },
  {
    method: "POST",
    path: "/api/schedules/publish-now",
    rule: p({}, { body: { contentId: "content" }, requireBrand: true }),
  },
  { method: "PATCH", path: "/api/schedules/{id}", rule: p({ id: "schedule" }) },
  { method: "GET", path: "/api/schedules/{id}", rule: p({ id: "schedule" }) },
  { method: "POST", path: "/api/schedules/{id}/cancel", rule: p({ id: "schedule" }) },
  { method: "GET", path: "/api/schedules/{id}/logs", rule: p({ id: "schedule" }) },
  // --- social accounts --------------------------------------------------------------------------
  { method: "GET", path: "/api/social-accounts", rule: LIST },
  {
    method: "POST",
    path: "/api/social-accounts",
    rule: p({}, { body: { brandId: "brand" }, requireBrand: true }),
  },
  {
    method: "POST",
    path: "/api/social-accounts/meta/discover",
    rule: F("hesap bağlama (OAuth) şimdilik yalnızca sahipte"),
  },
  {
    method: "POST",
    path: "/api/social-accounts/linkedin/connect",
    rule: F("hesap bağlama (OAuth) şimdilik yalnızca sahipte"),
  },
  { method: "GET", path: "/api/social-accounts/{id}", rule: p({ id: "socialAccount" }) },
  { method: "PATCH", path: "/api/social-accounts/{id}", rule: p({ id: "socialAccount" }) },
  {
    method: "PUT",
    path: "/api/social-accounts/{id}/token",
    rule: F("erişim belirteci yazmak şimdilik yalnızca sahipte"),
  },
  { method: "POST", path: "/api/social-accounts/{id}/check", rule: p({ id: "socialAccount" }) },
  {
    method: "POST",
    path: "/api/social-accounts/{id}/disconnect",
    rule: p({ id: "socialAccount" }),
  },
  {
    method: "POST",
    path: "/api/social-accounts/meta/exchange",
    rule: F("hesap bağlama (OAuth) şimdilik yalnızca sahipte"),
  },
  {
    method: "POST",
    path: "/api/social-accounts/linkedin/oauth",
    rule: F("hesap bağlama (OAuth) şimdilik yalnızca sahipte"),
  },
  // The cloud connect flow (routes/oauth-flows.ts): the owner's alone, like the Mac's flow.
  {
    method: "GET",
    path: "/api/social-accounts/oauth/config",
    rule: F("hesap bağlama (OAuth) yalnızca sahipte"),
  },
  {
    method: "POST",
    path: "/api/social-accounts/oauth/start",
    rule: F("hesap bağlama (OAuth) yalnızca sahipte"),
  },
  {
    method: "GET",
    path: "/api/social-accounts/oauth/{id}",
    rule: F("hesap bağlama (OAuth) yalnızca sahipte"),
  },
  {
    method: "POST",
    path: "/api/social-accounts/oauth/{id}/confirm",
    rule: F("hesap bağlama (OAuth) yalnızca sahipte"),
  },
  {
    method: "POST",
    path: "/api/social-accounts/oauth/{id}/cancel",
    rule: F("hesap bağlama (OAuth) yalnızca sahipte"),
  },
  // --- templates --------------------------------------------------------------------------------
  {
    method: "POST",
    path: "/api/templates",
    rule: p({}, { body: { brandId: "brand" }, requireBrand: true }),
  },
  { method: "GET", path: "/api/templates/{id}", rule: p({ id: "template" }) },
  { method: "PATCH", path: "/api/templates/{id}", rule: p({ id: "template" }) },
  { method: "DELETE", path: "/api/templates/{id}", rule: p({ id: "template" }) },
  { method: "POST", path: "/api/templates/{id}/use", rule: p({ id: "template" }) },
  { method: "POST", path: "/api/contents/repurpose", rule: { kind: "scoped" } },
  { method: "POST", path: "/api/contents/{id}/repurpose", rule: p({ id: "content" }) },
];

interface CompiledRoute extends AdminRoute {
  re: RegExp;
  names: string[];
}

const compiled: CompiledRoute[] = ADMIN_ROUTES.map((r) => {
  const names: string[] = [];
  const re = new RegExp(
    `^${r.path.replace(/\{([^}]+)\}/g, (_, name: string) => {
      names.push(name);
      return "([^/]+)";
    })}$`,
  );
  return { ...r, re, names };
});

/** The table row for `method path` and its path parameters (literal segments win). */
export function matchAdminRoute(
  method: string,
  path: string,
): { route: AdminRoute; params: Record<string, string> } | null {
  const m = method.toUpperCase() === "HEAD" ? "GET" : method.toUpperCase();
  let best: { route: CompiledRoute; params: Record<string, string>; literal: number } | null = null;
  for (const r of compiled) {
    if (r.method !== m) continue;
    const hit = r.re.exec(path);
    if (!hit) continue;
    const params: Record<string, string> = {};
    r.names.forEach((n, i) => {
      params[n] = decodeURIComponent(hit[i + 1] ?? "");
    });
    // `/api/devices/self/revoke` over `/api/devices/{id}/revoke`: fewer parameters win.
    const literal = -r.names.length;
    if (!best || literal > best.literal) best = { route: r, params, literal };
  }
  return best ? { route: best.route, params: best.params } : null;
}

/** Paths outside the table on purpose (decided elsewhere). */
export function adminTableExempt(path: string): boolean {
  return (
    path === "/api/health" ||
    path === "/api/pairing/claim" ||
    path === "/api/pairing/ticket" ||
    path.startsWith("/api/auth/") ||
    path.startsWith("/api/client/") ||
    path === "/api/client" ||
    path.startsWith("/api/worker/") ||
    // The cloud's mirror endpoints: the mirror token only (access.ts MIRROR).
    path.startsWith("/api/mirror/") ||
    path === "/api/hub" ||
    path === "/api/openapi.json" ||
    path.startsWith("/api/dev/") ||
    // Public browser redirects of the cloud connect flow (no session; access.ts PUBLIC_PATHS).
    path === OAUTH_CALLBACK_PATHS.meta ||
    path === OAUTH_CALLBACK_PATHS.linkedin
  );
}

// --- the check ---------------------------------------------------------------------------------

const FORBIDDEN_MESSAGE = "Bu bölüm yalnızca süper admin (sahip) içindir.";
const NOT_FOUND_MESSAGE = "Bulunamadı.";

type Verdict = { ok: true } | { ok: false; status: 403 | 404; message: string };

const deny = (status: 403 | 404, message: string): Verdict => ({ ok: false, status, message });

/** JSON body of the request (cached by Hono for the handler), or undefined. */
async function jsonBodyOf(c: Context<AppEnv>): Promise<unknown> {
  const type = c.req.header("content-type") ?? "";
  if (!type.toLowerCase().includes("json")) return undefined;
  try {
    return await c.req.json();
  } catch {
    // Unreadable JSON: the handler answers 400 (the scope check has nothing to look at).
    return undefined;
  }
}

/**
 * Applies `ADMIN_ROUTES` with `scope` to the request (see the header). `extra` lets a scoped
 * agent run reach paths outside the table (its own turn API).
 */
export async function checkScopedRequest(
  c: Context<AppEnv>,
  scope: readonly string[],
): Promise<Verdict> {
  const path = c.req.path;
  const match = matchAdminRoute(c.req.method, path);
  if (!match) return deny(403, FORBIDDEN_MESSAGE);
  const { route, params } = match;
  const rule = route.rule;
  if (rule.kind === "forbidden") return deny(403, FORBIDDEN_MESSAGE);
  const d1 = c.env.DB;
  const allowed = (brand: string | null | undefined) => !!brand && scope.includes(brand);

  // Path parameters named by the rule: must exist and be in scope.
  if (rule.kind === "scoped") {
    for (const [name, entity] of Object.entries(rule.params ?? {})) {
      const id = params[name];
      if (!id) return deny(404, NOT_FOUND_MESSAGE);
      if (!allowed(await brandOfEntity(d1, entity, id))) return deny(404, NOT_FOUND_MESSAGE);
    }
  }

  // Every id-looking value of the query and the JSON body.
  const body = await jsonBodyOf(c);
  if (rule.kind === "scoped" && rule.body) {
    const record = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    let present = 0;
    for (const [field, entity] of Object.entries(rule.body)) {
      const value = record[field];
      if (value === undefined || value === null) continue;
      if (typeof value !== "string") continue; // the handler's validation answers 400
      present++;
      if (!allowed(await brandOfEntity(d1, entity, value))) return deny(404, NOT_FOUND_MESSAGE);
    }
    if (rule.requireBrand && present === 0) {
      return deny(404, "Marka bulunamadı: bu işlem için kendi markanızı seçin (brandId).");
    }
  }
  let candidates = new Set<string>();
  const url = new URL(c.req.url);
  const fixed = new Set<string>();
  for (const [, value] of url.searchParams) collectIds(value, fixed);
  for (const value of Object.values(params)) collectIds(value, fixed);
  candidates = new Set(fixed);
  if (body !== undefined) collectIds(body, candidates);
  if (candidates.size > MAX_CANDIDATES && body !== undefined) {
    // A big body (a canvas document, many slides): the values under id-named keys only.
    candidates = new Set(fixed);
    collectIds(body, candidates, { keyed: true });
  }
  if (candidates.size > MAX_CANDIDATES) {
    return deny(403, "İstek çok fazla kimlik içeriyor; daha küçük parçalara bölün.");
  }
  if (candidates.size > 0) {
    const found = await brandsOfIds(d1, [...candidates]);
    for (const brand of found.values()) {
      if (!allowed(brand)) return deny(404, NOT_FOUND_MESSAGE);
    }
  }
  return { ok: true };
}

/** The admin session's scope (its brands), for `accessControl`. */
export function adminScopeOf(principal: UserPrincipal): string[] {
  return principal.brandIds === "all" ? [] : [...principal.brandIds];
}

// --- agent runs ----------------------------------------------------------------------------------

export interface RunScope {
  runId: string;
  scopeUserId: string;
  brandIds: string[];
}

/**
 * The scope of a run started by an admin: the admin's current brands, of those only the
 * conversation's brand ([] when the account is gone, disabled, no longer an admin or lost the
 * brand). null for an unscoped run (owner) or an unknown run.
 */
export async function runScope(db: Db, runId: string): Promise<RunScope | null | "unknown"> {
  const [row] = await db
    .select({ scopeUserId: agentRuns.scopeUserId, brandId: conversations.brandId })
    .from(agentRuns)
    .innerJoin(conversations, eq(conversations.id, agentRuns.conversationId))
    .where(eq(agentRuns.id, runId))
    .limit(1);
  if (!row) return "unknown";
  if (!row.scopeUserId) return null;
  const scope: RunScope = { runId, scopeUserId: row.scopeUserId, brandIds: [] };
  if (!row.brandId) return scope;
  const [link] = await db
    .select({ brandId: userBrands.brandId })
    .from(userBrands)
    .innerJoin(users, eq(users.id, userBrands.userId))
    .where(
      and(
        eq(userBrands.userId, row.scopeUserId),
        eq(userBrands.brandId, row.brandId),
        eq(users.role, "member"),
        eq(users.tenantId, DEFAULT_TENANT_ID),
        isNull(users.disabledAt),
      ),
    )
    .limit(1);
  if (link) scope.brandIds = [link.brandId];
  return scope;
}

const RUN_FORBIDDEN = "Bu sohbet turu yalnızca kendi markasıyla çalışabilir.";
const OWN_TURN_RE = /^\/api\/worker\/runs\/([^/]+)(\/|$)/;

/**
 * The agent of a run an admin started (see AGENT RUNS above). Worker requests only; every other
 * principal passes unchanged.
 */
export const runScopeGuard: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (c.get("principal")?.kind !== "worker") return next();
  const header = c.req.header(CLIENT_RUN_HEADER)?.trim();
  const own = OWN_TURN_RE.exec(c.req.path)?.[1];
  const db = createDb(c.env.DB);

  // The turn API of a scoped run only with the header naming that same run (fail closed).
  if (own && own !== header) {
    const scope = await runScope(db, own);
    if (scope !== null && scope !== "unknown") {
      return c.json(errorBody("forbidden", RUN_FORBIDDEN), 403);
    }
  }
  if (!header) return next();
  const scope = await runScope(db, header);
  // Unknown runs are refused by clientRunGuard; unscoped runs (the owner's) pass.
  if (scope === null || scope === "unknown") return next();
  if (own === header) {
    c.set("brandScope", scope.brandIds);
    c.set("scopeUserId", scope.scopeUserId);
    return next();
  }
  if (c.req.path.startsWith("/api/worker/") || c.req.path === "/api/hub") {
    return c.json(errorBody("forbidden", RUN_FORBIDDEN), 403);
  }
  const verdict = await checkScopedRequest(c, scope.brandIds);
  if (!verdict.ok) {
    return c.json(
      errorBody(verdict.status === 404 ? "not_found" : "forbidden", verdict.message),
      verdict.status,
    );
  }
  // The run acts for the Admin: what their role does not allow, the agent cannot do either.
  const need = permissionOfRequest("member", c.req.method, c.req.path);
  if (need) {
    const [holder] = await db
      .select({ roleId: users.roleId, tenantId: users.tenantId })
      .from(users)
      .where(eq(users.id, scope.scopeUserId))
      .limit(1);
    const role = holder
      ? await resolveRole(db, "member", holder.roleId, holder.tenantId)
      : { permissions: {} };
    if (!allows(role.permissions, need.area, need.action)) {
      return c.json(errorBody("forbidden", ROLE_FORBIDDEN_MESSAGE), 403);
    }
  }
  c.set("brandScope", scope.brandIds);
  c.set("scopeUserId", scope.scopeUserId);
  return next();
};

/** Admin sessions: the table with the session's brands (called by accessControl). */
export async function adminGate(
  c: Context<AppEnv>,
  principal: UserPrincipal,
): Promise<Response | null> {
  const scope = adminScopeOf(principal);
  const verdict = await checkScopedRequest(c, scope);
  if (!verdict.ok) {
    return c.json(
      errorBody(verdict.status === 404 ? "not_found" : "forbidden", verdict.message),
      verdict.status,
    );
  }
  c.set("brandScope", scope);
  c.set("scopeUserId", principal.userId);
  return null;
}
