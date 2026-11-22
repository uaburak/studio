/**
 * What a signed-in user reads about a brand: profile header, plans and posts mirrored from the
 * Mac. Mounted inside portalApi (requireUser already ran); every route checks requireBrandAccess,
 * so another customer's brand is `404`. Image URLs are signed and short-lived (media.ts).
 * A post is shown only once all of its images have arrived.
 */

import type { PortalMedia } from "@studio/contract";
import { Hono } from "hono";
import { requireBrandAccess } from "./guard.ts";
import { json, type PortalEnv, portalError } from "./http.ts";
import { signPortalMediaPath } from "./media.ts";
import { parseMedia } from "./mirror.ts";

export const portalContent = new Hono<PortalEnv>();

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_POSTS = 200;

async function signed(env: Env, origin: string, brandId: string, media: PortalMedia) {
  return {
    url: `${origin}${await signPortalMediaPath(env.MEDIA_URL_SECRET, brandId, media.sha256)}`,
    width: media.width,
    height: media.height,
  };
}

portalContent.use("/brands/:brandId/*", requireBrandAccess("brandId"));
portalContent.use("/brands/:brandId", requireBrandAccess("brandId"));

portalContent.get("/brands/:brandId", async (c) => {
  const brandId = c.req.param("brandId");
  const brand = await c.env.PORTAL_DB.prepare(
    `SELECT b.id, b.name, b.logo_json,
            (SELECT 1 FROM portal_media m WHERE m.brand_id = b.id
               AND m.sha256 = json_extract(b.logo_json, '$.sha256')) AS logo_present
     FROM portal_brands b WHERE b.id = ?`,
  )
    .bind(brandId)
    .first<{ id: string; name: string; logo_json: string | null; logo_present: number | null }>();
  if (!brand) return portalError("not_found", "Bulunamadı.");
  const logo =
    brand.logo_json && brand.logo_present ? (JSON.parse(brand.logo_json) as PortalMedia) : null;
  const origin = new URL(c.req.url).origin;
  return json({
    brand: {
      id: brand.id,
      name: brand.name,
      logoUrl: logo ? (await signed(c.env, origin, brandId, logo)).url : null,
    },
  });
});

portalContent.get("/brands/:brandId/plans", async (c) => {
  const db = c.env.PORTAL_DB;
  const brandId = c.req.param("brandId");
  const [plans, items] = await Promise.all([
    db
      .prepare(
        `SELECT id, title, period_start, period_end FROM portal_plans
         WHERE brand_id = ? ORDER BY period_start DESC, id`,
      )
      .bind(brandId)
      .all<{ id: string; title: string; period_start: string; period_end: string }>(),
    db
      .prepare(
        `SELECT i.* FROM portal_plan_items i JOIN portal_plans p ON p.id = i.plan_id
         WHERE p.brand_id = ? ORDER BY i.plan_id, i.position`,
      )
      .bind(brandId)
      .all<{
        id: string;
        plan_id: string;
        position: number;
        date: string | null;
        platforms: string;
        content_type: string;
        title: string;
        summary: string | null;
        post_id: string | null;
      }>(),
  ]);
  const byPlan = new Map<string, unknown[]>();
  for (const i of items.results) {
    const list = byPlan.get(i.plan_id) ?? [];
    list.push({
      id: i.id,
      position: i.position,
      date: i.date,
      platforms: JSON.parse(i.platforms) as string[],
      contentType: i.content_type,
      title: i.title,
      summary: i.summary,
      postId: i.post_id,
    });
    byPlan.set(i.plan_id, list);
  }
  return json({
    plans: plans.results.map((p) => ({
      id: p.id,
      title: p.title,
      periodStart: p.period_start,
      periodEnd: p.period_end,
      items: byPlan.get(p.id) ?? [],
    })),
  });
});

interface PostRow {
  id: string;
  type: string;
  title: string;
  caption: string;
  status: string;
  platforms: string;
  scheduled_at: string | null;
  published_at: string | null;
  permalink: string | null;
  plan_item_id: string | null;
  media_json: string;
}

async function presentPosts(
  c: { env: Env; req: { url: string } },
  brandId: string,
  rows: PostRow[],
) {
  const have = await c.env.PORTAL_DB.prepare("SELECT sha256 FROM portal_media WHERE brand_id = ?")
    .bind(brandId)
    .all<{ sha256: string }>();
  const present = new Set(have.results.map((m) => m.sha256));
  const origin = new URL(c.req.url).origin;
  const out = [];
  for (const r of rows) {
    const media = parseMedia(r.media_json);
    if (!media.every((m) => present.has(m.sha256))) continue; // still uploading
    out.push({
      id: r.id,
      type: r.type,
      title: r.title,
      caption: r.caption,
      status: r.status,
      platforms: JSON.parse(r.platforms) as string[],
      scheduledAt: r.scheduled_at,
      publishedAt: r.published_at,
      permalink: r.permalink,
      planItemId: r.plan_item_id,
      media: await Promise.all(media.map((m) => signed(c.env, origin, brandId, m))),
    });
  }
  return out;
}

const POST_COLUMNS = `id, type, title, caption, status, platforms, scheduled_at, published_at,
  permalink, plan_item_id, media_json`;

portalContent.get("/brands/:brandId/posts", async (c) => {
  const brandId = c.req.param("brandId");
  const rows = await c.env.PORTAL_DB.prepare(
    `SELECT ${POST_COLUMNS} FROM portal_posts WHERE brand_id = ?
     ORDER BY COALESCE(published_at, scheduled_at) DESC, id LIMIT ${MAX_POSTS}`,
  )
    .bind(brandId)
    .all<PostRow>();
  return json({ posts: await presentPosts(c, brandId, rows.results) });
});

portalContent.get("/brands/:brandId/posts/:postId", async (c) => {
  const brandId = c.req.param("brandId");
  const postId = c.req.param("postId");
  if (!ID_RE.test(postId)) return portalError("not_found", "Bulunamadı.");
  // brand_id in the WHERE: a post of another brand is 404 even with a valid brand in the path.
  const row = await c.env.PORTAL_DB.prepare(
    `SELECT ${POST_COLUMNS} FROM portal_posts WHERE id = ? AND brand_id = ?`,
  )
    .bind(postId, brandId)
    .first<PostRow>();
  const [post] = row ? await presentPosts(c, brandId, [row]) : [];
  if (!post) return portalError("not_found", "Bulunamadı.");
  return json({ post });
});
