/**
 * Admin: which customer sees which brand. Mounted at `/portal/api/admin` (requireUser +
 * requireRole("admin") already ran). Brands appear here once the Mac mirrored their header.
 *
 *   GET    /admin/brands                         every brand with its linked customers
 *   PUT    /admin/users/:userId/brands/:brandId  link (customers only)
 *   DELETE /admin/users/:userId/brands/:brandId  unlink; the last unlink purges the brand's
 *                                                mirrored plans, posts and media
 *
 * The Mac starts mirroring a brand's plans and posts on its next round after the first link.
 */

import { Hono } from "hono";
import { json, type PortalEnv, portalError } from "./http.ts";
import { purgeBrandMirror } from "./mirror.ts";
import { getUser } from "./users.ts";

export const portalAdminBrands = new Hono<PortalEnv>();

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

portalAdminBrands.get("/brands", async (c) => {
  const db = c.env.PORTAL_DB;
  const [brands, links] = await Promise.all([
    db
      .prepare("SELECT id, name FROM portal_brands ORDER BY name, id")
      .all<{ id: string; name: string }>(),
    db
      .prepare(
        `SELECT c.brand_id, u.id, u.name, u.email FROM portal_customers c
         JOIN portal_users u ON u.id = c.user_id ORDER BY u.name, u.id`,
      )
      .all<{ brand_id: string; id: string; name: string; email: string }>(),
  ]);
  const byBrand = new Map<string, { id: string; name: string; email: string }[]>();
  for (const l of links.results) {
    const list = byBrand.get(l.brand_id) ?? [];
    list.push({ id: l.id, name: l.name, email: l.email });
    byBrand.set(l.brand_id, list);
  }
  return json({
    brands: brands.results.map((b) => ({ ...b, customers: byBrand.get(b.id) ?? [] })),
  });
});

async function target(c: {
  env: Env;
  req: { param: (k: "userId" | "brandId") => string | undefined };
}) {
  const userId = c.req.param("userId") ?? "";
  const brandId = c.req.param("brandId") ?? "";
  if (!ID_RE.test(userId) || !ID_RE.test(brandId)) return null;
  const db = c.env.PORTAL_DB;
  const [user, brand] = await Promise.all([
    getUser(db, userId),
    db.prepare("SELECT id FROM portal_brands WHERE id = ?").bind(brandId).first<{ id: string }>(),
  ]);
  return user && brand ? { user, brandId } : null;
}

portalAdminBrands.put("/users/:userId/brands/:brandId", async (c) => {
  const t = await target(c);
  if (!t) return portalError("not_found", "Bulunamadı.");
  if (t.user.role !== "customer") {
    return portalError(
      "conflict",
      "Yalnızca müşteriler markaya bağlanır; adminler her markayı görür.",
    );
  }
  await c.env.PORTAL_DB.prepare(
    `INSERT INTO portal_customers (user_id, brand_id, created_at) VALUES (?, ?, ?)
     ON CONFLICT (user_id, brand_id) DO NOTHING`,
  )
    .bind(t.user.id, t.brandId, Date.now())
    .run();
  console.log(
    JSON.stringify({ event: "portal_brand_linked", userId: t.user.id, brandId: t.brandId }),
  );
  return json({ ok: true });
});

portalAdminBrands.delete("/users/:userId/brands/:brandId", async (c) => {
  const t = await target(c);
  if (!t) return portalError("not_found", "Bulunamadı.");
  const db = c.env.PORTAL_DB;
  await db
    .prepare("DELETE FROM portal_customers WHERE user_id = ? AND brand_id = ?")
    .bind(t.user.id, t.brandId)
    .run();
  const still = await db
    .prepare("SELECT 1 AS one FROM portal_customers WHERE brand_id = ? LIMIT 1")
    .bind(t.brandId)
    .first();
  if (!still) await purgeBrandMirror(c.env, t.brandId);
  console.log(
    JSON.stringify({
      event: "portal_brand_unlinked",
      userId: t.user.id,
      brandId: t.brandId,
      purged: !still,
    }),
  );
  return json({ ok: true, purged: !still });
});
