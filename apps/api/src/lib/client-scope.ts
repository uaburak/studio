import { and, eq, inArray, isNull, type SQL, sql } from "drizzle-orm";
import type { Context, MiddlewareHandler } from "hono";
import type { Db } from "../db/client.ts";
import {
  assets,
  brands,
  clientShares,
  clientUploads,
  contents,
  contentVersionSlides,
} from "../db/schema.ts";
import { isClientSession, type UserPrincipal } from "../middleware/access.ts";
import { brandKitKey } from "../routes/brand-kits.ts";
import { ApiProblem, errorBody } from "./errors.ts";
import { requestLimiter } from "./rate-limit.ts";
import type { AppEnv } from "./router.ts";

/*
 * Brand scope of the customer surface (Aşama 5). A `client` session carries the brands it may see
 * (`user_brands`, read fresh on every request by resolveSession, so a scope change applies at
 * once). Every /api/client/* handler:
 *
 *   1. takes the scope with `clientScope(c)` (403 for anything but a client session: the owner and
 *      the worker have their own routes);
 *   2. narrows it with `scopedBrands(scope, brandId?)` (a brand outside the scope: 404, never 403,
 *      so a customer cannot even learn that another brand id exists);
 *   3. puts the brand list into the SQL itself (`inArray(... brandId, brands)`) together with the
 *      visibility rule below. Nothing is fetched first and filtered afterwards.
 *
 * Visible posts: a row in `client_shares` (the owner sent it), the post not in the trash, and both
 * the share's and the post's brand inside the scope. The version the customer sees is the shared
 * one, never `contents.current_version_id`.
 */

export interface ClientScope {
  userId: string;
  tenantId: string;
  sessionId: string;
  /** The session's brands (may be empty: then every list is empty). */
  brandIds: string[];
}

const NOT_CLIENT = "Bu uçlar müşteri hesapları içindir.";

/** The customer session behind the request (accessControl let only clients through). */
export function clientScope(c: Context<AppEnv>): ClientScope {
  const principal = c.get("principal");
  if (!isClientSession(principal)) throw new ApiProblem("forbidden", NOT_CLIENT);
  return scopeOf(principal);
}

function scopeOf(principal: UserPrincipal): ClientScope {
  return {
    userId: principal.userId,
    tenantId: principal.tenantId,
    sessionId: principal.sessionId,
    brandIds: principal.brandIds === "all" ? [] : [...principal.brandIds],
  };
}

/** Second lock after accessControl: every /api/client/* route answers 403 to non-clients. */
export const requireClient: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!isClientSession(c.get("principal"))) {
    return c.json(errorBody("forbidden", NOT_CLIENT), 403);
  }
  await next();
};

/** 404 that does not tell a foreign brand from a missing one. */
export function brandNotFound(): ApiProblem {
  return new ApiProblem("not_found", "Marka bulunamadı.");
}

export function contentNotFound(): ApiProblem {
  return new ApiProblem("not_found", "Post bulunamadı.");
}

export function mediaNotFound(): ApiProblem {
  return new ApiProblem("not_found", "Dosya bulunamadı.");
}

/** The brands a request may touch: one asked-for brand inside the scope, or the whole scope. */
export function scopedBrands(scope: ClientScope, brandId?: string | undefined): string[] {
  if (brandId === undefined) return scope.brandIds;
  if (!scope.brandIds.includes(brandId)) throw brandNotFound();
  return [brandId];
}

/** The SQL rule for posts a customer with `brandIds` may see (join `client_shares` on the post). */
export function visibleContentCondition(brandIds: string[]): SQL {
  return and(
    inArray(contents.brandId, brandIds),
    inArray(clientShares.brandId, brandIds),
    isNull(contents.deletedAt),
  ) as SQL;
}

/** One visible post with its share, or 404. */
export async function loadVisibleContent(db: Db, scope: ClientScope, contentId: string) {
  if (scope.brandIds.length === 0) throw contentNotFound();
  const [row] = await db
    .select({ content: contents, share: clientShares })
    .from(contents)
    .innerJoin(clientShares, eq(clientShares.contentId, contents.id))
    .where(and(eq(contents.id, contentId), visibleContentCondition(scope.brandIds)));
  if (!row) throw contentNotFound();
  return row;
}

/**
 * The asset a customer may download, or 404. Allowed only when the asset is of a brand in the
 * scope AND it is one of:
 *   - a rendered slide of a shared version of a visible post,
 *   - a reel's video or cover named in such a slide,
 *   - a file a customer uploaded to the brand (not in the trash),
 *   - a logo in the brand kit.
 * Every other asset id (another brand's, an internal render, a canvas bundle, a library photo)
 * answers 404.
 */
export async function loadVisibleAsset(
  db: Db,
  bucket: R2Bucket,
  scope: ClientScope,
  assetId: string,
) {
  if (scope.brandIds.length === 0) throw mediaNotFound();
  const row = await db.query.assets.findFirst({
    where: and(eq(assets.id, assetId), inArray(assets.brandId, scope.brandIds)),
  });
  if (!row) throw mediaNotFound();
  const brandIds = scope.brandIds;
  // `instr`, not LIKE: D1 refuses long LIKE patterns.
  const attr = (name: string) => `${name}="${row.id}"`;
  const viaShare = await db
    .select({ one: sql<number>`1` })
    .from(contentVersionSlides)
    .innerJoin(clientShares, eq(clientShares.versionId, contentVersionSlides.versionId))
    .innerJoin(contents, eq(contents.id, clientShares.contentId))
    .where(
      and(
        visibleContentCondition(brandIds),
        sql`(${contentVersionSlides.renderedAssetId} = ${row.id}
          or instr(${contentVersionSlides.html}, ${attr("data-video-asset-id")}) > 0
          or instr(${contentVersionSlides.html}, ${attr("data-cover-asset-id")}) > 0)`,
      ),
    )
    .limit(1);
  if (viaShare.length > 0) return row;
  if (row.deletedAt === null) {
    const viaUpload = await db
      .select({ one: sql<number>`1` })
      .from(clientUploads)
      .where(and(eq(clientUploads.assetId, row.id), inArray(clientUploads.brandId, brandIds)))
      .limit(1);
    if (viaUpload.length > 0) return row;
  }
  const logos = await brandLogoIds(bucket, row.brandId);
  if (logos.includes(row.id)) return row;
  throw mediaNotFound();
}

/** The logo asset ids of a brand's kit (first = primary); [] without a kit. */
export async function brandLogoIds(bucket: R2Bucket, brandId: string): Promise<string[]> {
  try {
    const object = await bucket.get(brandKitKey(brandId));
    if (!object) return [];
    const kit = (await object.json()) as { logos?: { assetId?: unknown }[] };
    return (kit.logos ?? [])
      .map((l) => l.assetId)
      .filter((id): id is string => typeof id === "string");
  } catch {
    return [];
  }
}

/** The scope's brands (of the session's tenant), oldest first. */
export async function scopeBrands(db: Db, scope: ClientScope) {
  if (scope.brandIds.length === 0) return [];
  return db
    .select({ id: brands.id, name: brands.name })
    .from(brands)
    .where(and(inArray(brands.id, scope.brandIds), eq(brands.tenantId, scope.tenantId)))
    .orderBy(brands.createdAt, brands.id);
}

/** Customer writes per account and minute (comments, decisions); uploads per hour. */
const WRITE_RULE = { name: "client:write", limit: 30, windowMs: 60_000 };
const UPLOAD_RULE = { name: "client:upload", limit: 60, windowMs: 3_600_000 };

/** In-memory limit on customer writes (both modes); 429 with Retry-After when used up. */
export function limitClientWrite(scope: ClientScope, kind: "write" | "upload" = "write"): void {
  const slot = requestLimiter.hit(kind === "upload" ? UPLOAD_RULE : WRITE_RULE, scope.userId);
  if (!slot.ok) {
    throw new ApiProblem(
      "rate_limited",
      `Çok fazla istek. ${slot.retryAfterSeconds} saniye sonra yeniden deneyin.`,
    );
  }
}
