/**
 * `/v1/portal/*`: the Mac's side of the customer portal mirror (packages/contract/src/portal.ts).
 * Mounted under `/v1`, so the publisher's bearer check (PUBLISHER_TOKEN) runs first.
 *
 *   GET    /v1/portal/brands                          brand hashes + which are linked
 *   PUT    /v1/portal/brands/:brandId                 brand header (name, logo)
 *   GET    /v1/portal/brands/:brandId/index           plan / post hashes, missing media
 *   PUT    /v1/portal/brands/:brandId/plans/:planId   accepted plan        (linked brands only)
 *   DELETE /v1/portal/brands/:brandId/plans/:planId
 *   PUT    /v1/portal/brands/:brandId/posts/:postId   post                 (linked brands only)
 *   DELETE /v1/portal/brands/:brandId/posts/:postId
 *   PUT    /v1/portal/brands/:brandId/media/:sha256   raw JPEG bytes (verified by R2)
 *
 * Plans, posts and media of a brand nobody is linked to are refused (409) and purged on unlink,
 * so the cloud never holds more than customers actually see.
 */

import {
  CLOUD_PUBLISHER_ERROR_STATUS,
  type CloudPublisherErrorCode,
  PORTAL_MAX_MEDIA_BYTES,
  type PortalBrandContentIndex,
  type PortalBrandIndex,
  PortalBrandSync,
  type PortalMedia,
  PortalPlanSync,
  PortalPostSync,
  type PortalSyncResult,
} from "@studio/contract";
import { Hono } from "hono";
import type { z } from "zod";
import { portalMediaKey } from "./media.ts";

export const portalMirror = new Hono<{ Bindings: Env }>();

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SHA_RE = /^[0-9a-f]{64}$/;

function fail(code: CloudPublisherErrorCode, message: string, issues?: z.core.$ZodIssue[]) {
  const body = {
    error: {
      code,
      message,
      ...(issues
        ? { issues: issues.map((i) => ({ path: i.path.join("."), message: i.message })) }
        : {}),
    },
  };
  return Response.json(body, { status: CLOUD_PUBLISHER_ERROR_STATUS[code] });
}

async function parse<S extends z.ZodType>(req: Request, schema: S) {
  let json: unknown;
  try {
    json = await req.json();
  } catch {
    return { ok: false as const, response: fail("validation_error", "body must be JSON") };
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    return {
      ok: false as const,
      response: fail("validation_error", "invalid body", parsed.error.issues),
    };
  }
  return { ok: true as const, data: parsed.data as z.infer<S> };
}

// --- queries shared with the portal API --------------------------------------------------

/** SHA-256s a brand's header and posts reference that are not uploaded yet. */
export async function missingMediaOf(db: D1Database, brandId: string, wanted: string[]) {
  if (wanted.length === 0) return [];
  const unique = [...new Set(wanted)];
  const rows = await db
    .prepare(
      `SELECT sha256 FROM portal_media WHERE brand_id = ? AND sha256 IN (${unique.map(() => "?").join(", ")})`,
    )
    .bind(brandId, ...unique)
    .all<{ sha256: string }>();
  const have = new Set(rows.results.map((r) => r.sha256));
  return unique.filter((s) => !have.has(s));
}

export const parseMedia = (json: string | null): PortalMedia[] =>
  json ? (JSON.parse(json) as PortalMedia[]) : [];

async function isLinked(db: D1Database, brandId: string) {
  const row = await db
    .prepare("SELECT 1 AS one FROM portal_customers WHERE brand_id = ? LIMIT 1")
    .bind(brandId)
    .first();
  return row !== null;
}

/** Deletes a brand's mirrored plans, posts and media (rows and R2 objects). */
export async function purgeBrandMirror(env: Pick<Env, "PORTAL_DB" | "MEDIA">, brandId: string) {
  const db = env.PORTAL_DB;
  const media = await db
    .prepare("SELECT sha256 FROM portal_media WHERE brand_id = ?")
    .bind(brandId)
    .all<{ sha256: string }>();
  await db.batch([
    db.prepare("DELETE FROM portal_plans WHERE brand_id = ?").bind(brandId),
    db.prepare("DELETE FROM portal_posts WHERE brand_id = ?").bind(brandId),
    // The logo stays (the header is mirrored for every brand); only post media go.
    db
      .prepare(
        `DELETE FROM portal_media WHERE brand_id = ?1 AND sha256 IS NOT
           (SELECT json_extract(logo_json, '$.sha256') FROM portal_brands WHERE id = ?1)`,
      )
      .bind(brandId),
  ]);
  const logo = await db
    .prepare("SELECT json_extract(logo_json, '$.sha256') AS sha FROM portal_brands WHERE id = ?")
    .bind(brandId)
    .first<{ sha: string | null }>();
  const keys = media.results
    .filter((m) => m.sha256 !== logo?.sha)
    .map((m) => portalMediaKey(brandId, m.sha256));
  for (let i = 0; i < keys.length; i += 1000) await env.MEDIA.delete(keys.slice(i, i + 1000));
}

/**
 * Cron: drops media no post or brand header references any more (older than an hour, so an
 * upload racing its post's PUT is never collected).
 */
export async function collectPortalMedia(env: Pick<Env, "PORTAL_DB" | "MEDIA">, now = Date.now()) {
  const db = env.PORTAL_DB;
  const rows = await db
    .prepare(
      `SELECT m.brand_id, m.sha256 FROM portal_media m
       WHERE m.created_at < ?
         AND NOT EXISTS (
           SELECT 1 FROM portal_posts p, json_each(p.media_json) j
           WHERE p.brand_id = m.brand_id AND json_extract(j.value, '$.sha256') = m.sha256)
         AND NOT EXISTS (
           SELECT 1 FROM portal_brands b
           WHERE b.id = m.brand_id AND json_extract(b.logo_json, '$.sha256') = m.sha256)
       LIMIT 500`,
    )
    .bind(now - 3600_000)
    .all<{ brand_id: string; sha256: string }>();
  if (rows.results.length === 0) return 0;
  await env.MEDIA.delete(rows.results.map((r) => portalMediaKey(r.brand_id, r.sha256)));
  await db.batch(
    rows.results.map((r) =>
      db
        .prepare("DELETE FROM portal_media WHERE brand_id = ? AND sha256 = ?")
        .bind(r.brand_id, r.sha256),
    ),
  );
  return rows.results.length;
}

// --- routes ------------------------------------------------------------------------------

portalMirror.use("/brands/:brandId/*", async (c, next) => {
  if (!ID_RE.test(c.req.param("brandId"))) return fail("not_found", "brand not found");
  await next();
});

portalMirror.get("/brands", async (c) => {
  const db = c.env.PORTAL_DB;
  const rows = await db
    .prepare(
      `SELECT b.id, b.sync_hash, json_extract(b.logo_json, '$.sha256') AS logo_sha,
              EXISTS (SELECT 1 FROM portal_customers c WHERE c.brand_id = b.id) AS linked,
              (SELECT 1 FROM portal_media m WHERE m.brand_id = b.id
                 AND m.sha256 = json_extract(b.logo_json, '$.sha256')) AS logo_present
       FROM portal_brands b ORDER BY b.id`,
    )
    .all<{
      id: string;
      sync_hash: string | null;
      logo_sha: string | null;
      linked: number;
      logo_present: number | null;
    }>();
  const body: PortalBrandIndex = {
    items: rows.results.map((r) => ({
      id: r.id,
      hash: r.sync_hash,
      linked: r.linked === 1,
      missingMedia: r.logo_sha && !r.logo_present ? [r.logo_sha] : [],
    })),
  };
  return Response.json(body);
});

portalMirror.put("/brands/:brandId", async (c) => {
  const brandId = c.req.param("brandId");
  if (!ID_RE.test(brandId)) return fail("validation_error", "invalid brand id");
  const body = await parse(c.req.raw, PortalBrandSync);
  if (!body.ok) return body.response;
  const { hash, name, logo } = body.data;
  const now = Date.now();
  await c.env.PORTAL_DB.prepare(
    `INSERT INTO portal_brands (id, name, logo_json, sync_hash, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?5)
     ON CONFLICT (id) DO UPDATE SET name = ?2, logo_json = ?3, sync_hash = ?4, updated_at = ?5`,
  )
    .bind(brandId, name, logo ? JSON.stringify(logo) : null, hash, now)
    .run();
  const result: PortalSyncResult = {
    missingMedia: await missingMediaOf(c.env.PORTAL_DB, brandId, logo ? [logo.sha256] : []),
  };
  return Response.json(result);
});

portalMirror.get("/brands/:brandId/index", async (c) => {
  const db = c.env.PORTAL_DB;
  const brandId = c.req.param("brandId");
  const brand = await db
    .prepare("SELECT 1 AS one FROM portal_brands WHERE id = ?")
    .bind(brandId)
    .first();
  if (!brand) return fail("not_found", "brand not found");
  const [plans, posts, media] = await Promise.all([
    db
      .prepare("SELECT id, sync_hash FROM portal_plans WHERE brand_id = ? ORDER BY id")
      .bind(brandId)
      .all<{ id: string; sync_hash: string }>(),
    db
      .prepare("SELECT id, sync_hash, media_json FROM portal_posts WHERE brand_id = ? ORDER BY id")
      .bind(brandId)
      .all<{ id: string; sync_hash: string; media_json: string }>(),
    db
      .prepare("SELECT sha256 FROM portal_media WHERE brand_id = ?")
      .bind(brandId)
      .all<{ sha256: string }>(),
  ]);
  const have = new Set(media.results.map((m) => m.sha256));
  const body: PortalBrandContentIndex = {
    plans: plans.results.map((p) => ({ id: p.id, hash: p.sync_hash })),
    posts: posts.results.map((p) => ({
      id: p.id,
      hash: p.sync_hash,
      missingMedia: [
        ...new Set(
          parseMedia(p.media_json)
            .map((m) => m.sha256)
            .filter((s) => !have.has(s)),
        ),
      ],
    })),
  };
  return Response.json(body);
});

/** Plans / posts / media need an existing, linked brand. */
async function linkedBrandGate(env: Env, brandId: string): Promise<Response | null> {
  const brand = await env.PORTAL_DB.prepare("SELECT 1 AS one FROM portal_brands WHERE id = ?")
    .bind(brandId)
    .first();
  if (!brand) return fail("not_found", "brand not found");
  if (!(await isLinked(env.PORTAL_DB, brandId))) {
    return fail("conflict", "no customer is linked to this brand; nothing is mirrored");
  }
  return null;
}

portalMirror.put("/brands/:brandId/plans/:planId", async (c) => {
  const { brandId, planId } = c.req.param();
  if (!ID_RE.test(planId)) return fail("validation_error", "invalid plan id");
  const body = await parse(c.req.raw, PortalPlanSync);
  if (!body.ok) return body.response;
  const gate = await linkedBrandGate(c.env, brandId);
  if (gate) return gate;
  const db = c.env.PORTAL_DB;
  const owner = await db
    .prepare("SELECT brand_id FROM portal_plans WHERE id = ?")
    .bind(planId)
    .first<{ brand_id: string }>();
  if (owner && owner.brand_id !== brandId) return fail("conflict", "plan belongs to another brand");
  const plan = body.data;
  const now = Date.now();
  await db.batch([
    db
      .prepare(
        `INSERT INTO portal_plans (id, brand_id, title, period_start, period_end, sync_hash, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT (id) DO UPDATE SET title = ?3, period_start = ?4, period_end = ?5,
           sync_hash = ?6, updated_at = ?7`,
      )
      .bind(planId, brandId, plan.title, plan.periodStart, plan.periodEnd, plan.hash, now),
    db.prepare("DELETE FROM portal_plan_items WHERE plan_id = ?").bind(planId),
    ...plan.items.map((item) =>
      db
        .prepare(
          `INSERT INTO portal_plan_items
             (id, plan_id, position, date, platforms, content_type, title, summary, post_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          item.id,
          planId,
          item.position,
          item.date,
          JSON.stringify(item.platforms),
          item.contentType,
          item.title,
          item.summary,
          item.postId,
        ),
    ),
  ]);
  return Response.json({ missingMedia: [] } satisfies PortalSyncResult);
});

portalMirror.delete("/brands/:brandId/plans/:planId", async (c) => {
  const { brandId, planId } = c.req.param();
  await c.env.PORTAL_DB.prepare("DELETE FROM portal_plans WHERE id = ? AND brand_id = ?")
    .bind(planId, brandId)
    .run();
  return new Response(null, { status: 204 });
});

portalMirror.put("/brands/:brandId/posts/:postId", async (c) => {
  const { brandId, postId } = c.req.param();
  if (!ID_RE.test(postId)) return fail("validation_error", "invalid post id");
  const body = await parse(c.req.raw, PortalPostSync);
  if (!body.ok) return body.response;
  const gate = await linkedBrandGate(c.env, brandId);
  if (gate) return gate;
  const db = c.env.PORTAL_DB;
  const owner = await db
    .prepare("SELECT brand_id FROM portal_posts WHERE id = ?")
    .bind(postId)
    .first<{ brand_id: string }>();
  if (owner && owner.brand_id !== brandId) return fail("conflict", "post belongs to another brand");
  const post = body.data;
  await db
    .prepare(
      `INSERT INTO portal_posts (id, brand_id, type, title, caption, status, platforms, scheduled_at,
         published_at, permalink, plan_item_id, media_json, sync_hash, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
       ON CONFLICT (id) DO UPDATE SET type = ?3, title = ?4, caption = ?5, status = ?6,
         platforms = ?7, scheduled_at = ?8, published_at = ?9, permalink = ?10,
         plan_item_id = ?11, media_json = ?12, sync_hash = ?13, updated_at = ?14`,
    )
    .bind(
      postId,
      brandId,
      post.type,
      post.title,
      post.caption,
      post.status,
      JSON.stringify(post.platforms),
      post.scheduledAt,
      post.publishedAt,
      post.permalink,
      post.planItemId,
      JSON.stringify(post.media),
      post.hash,
      Date.now(),
    )
    .run();
  const result: PortalSyncResult = {
    missingMedia: await missingMediaOf(
      db,
      brandId,
      post.media.map((m) => m.sha256),
    ),
  };
  return Response.json(result);
});

portalMirror.delete("/brands/:brandId/posts/:postId", async (c) => {
  const { brandId, postId } = c.req.param();
  await c.env.PORTAL_DB.prepare("DELETE FROM portal_posts WHERE id = ? AND brand_id = ?")
    .bind(postId, brandId)
    .run();
  return new Response(null, { status: 204 });
});

portalMirror.put("/brands/:brandId/media/:sha256", async (c) => {
  const { brandId, sha256 } = c.req.param();
  if (!SHA_RE.test(sha256)) return fail("validation_error", "invalid sha256");
  const db = c.env.PORTAL_DB;
  const brand = await db
    .prepare("SELECT json_extract(logo_json, '$.sha256') AS logo FROM portal_brands WHERE id = ?")
    .bind(brandId)
    .first<{ logo: string | null }>();
  if (!brand) return fail("not_found", "brand not found");
  // The logo may be uploaded for any brand; post media only for linked brands.
  if (brand.logo !== sha256 && !(await isLinked(db, brandId))) {
    return fail("conflict", "no customer is linked to this brand; nothing is mirrored");
  }
  const contentType = (c.req.header("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
  if (contentType !== "image/jpeg")
    return fail("unsupported_media_type", "content-type must be image/jpeg");
  const length = Number(c.req.header("content-length"));
  if (!Number.isInteger(length) || length <= 0)
    return fail("validation_error", "Content-Length is required");
  if (length > PORTAL_MAX_MEDIA_BYTES) return fail("payload_too_large", "file too large");
  if (!c.req.raw.body) return fail("validation_error", "empty body");
  try {
    // R2 verifies the SHA-256 server-side and rejects the write on mismatch.
    await c.env.MEDIA.put(portalMediaKey(brandId, sha256), c.req.raw.body, {
      sha256,
      httpMetadata: { contentType: "image/jpeg" },
    });
  } catch {
    return fail("validation_error", "upload does not match the sha256");
  }
  await db
    .prepare(
      `INSERT INTO portal_media (brand_id, sha256, mime_type, bytes, created_at)
       VALUES (?, ?, 'image/jpeg', ?, ?) ON CONFLICT (brand_id, sha256) DO NOTHING`,
    )
    .bind(brandId, sha256, length, Date.now())
    .run();
  return new Response(null, { status: 204 });
});
