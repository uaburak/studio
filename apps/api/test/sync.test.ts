import { env } from "cloudflare:workers";
import {
  Asset,
  BrandProduct,
  type ContentList,
  type ContentVersion,
  ContentVersionBatch,
} from "@studio/contract";
import { describe, expect, it } from "vitest";
import { SYNC_OVERLAP_MS, SYNC_TOMBSTONE_RETENTION_MS, syncToken } from "../src/lib/sync.ts";
import { addVersion, api, BASE, createBrand, createContent, localFetch, uniq } from "./helpers.ts";

const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

async function upload(brandId: string) {
  const form = new FormData();
  form.set("brandId", brandId);
  form.set("file", new File([PNG], "photo.png", { type: "image/png" }));
  const res = await localFetch(`${BASE}/api/assets`, { method: "POST", body: form });
  expect(res.status).toBe(201);
  return Asset.parse(await res.json());
}

interface SyncList<T> {
  items: T[];
  nextCursor: string | null;
  syncToken?: string;
  deleted?: string[];
  reset?: boolean;
}

async function list<T = { id: string }>(path: string): Promise<SyncList<T>> {
  const res = await api<SyncList<T>>("GET", path);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
}

/** Make every row older than the overlap window, so a delta sees only what the test changes. */
async function age(table: string, column = "updated_at", by = SYNC_OVERLAP_MS * 4) {
  await env.DB.prepare(`update ${table} set ${column} = ${column} - ?`).bind(by).run();
}

const ids = (items: { id: string }[]) => items.map((i) => i.id).sort();

describe("delta sync (updatedSince)", () => {
  it("leaves old clients' lists exactly as they were", async () => {
    const brand = await createBrand();
    await createContent(brand.id);
    const body = await list(`/api/contents?brandId=${brand.id}`);
    expect(Object.keys(body).sort()).toEqual(["items", "nextCursor"]);
    for (const path of [
      `/api/assets?brandId=${brand.id}`,
      `/api/schedules?brandId=${brand.id}`,
      `/api/plans?brandId=${brand.id}`,
      `/api/conversations?brandId=${brand.id}`,
      `/api/brands`,
      `/api/brands/${brand.id}/products`,
      `/api/approvals?brandId=${brand.id}`,
    ]) {
      expect(Object.keys(await list(path)).sort(), path).toEqual(["items", "nextCursor"]);
    }
  });

  it("sends only new, changed and trashed posts, then nothing", async () => {
    const brand = await createBrand();
    const [kept, edited, trashed] = await Promise.all([
      createContent(brand.id, { title: "Kalan" }),
      createContent(brand.id, { title: "Düzenlenen" }),
      createContent(brand.id, { title: "Silinen" }),
    ]);
    const first = await list(`/api/contents?brandId=${brand.id}&updatedSince=0`);
    expect(ids(first.items)).toEqual(ids([kept, edited, trashed]));
    expect(first.syncToken).toMatch(/^s1\./);
    expect(first.deleted).toEqual([]);
    expect(first.reset).toBeUndefined();

    await age("contents");
    const token = syncToken(new Date());
    expect((await api("PATCH", `/api/contents/${edited.id}`, { caption: "yeni" })).status).toBe(
      200,
    );
    expect((await api("DELETE", `/api/contents/${trashed.id}`)).status).toBe(204);
    const added = await createContent(brand.id, { title: "Yeni" });

    const delta = await list<{ id: string; deletedAt: string | null }>(
      `/api/contents?brandId=${brand.id}&updatedSince=${token}`,
    );
    expect(ids(delta.items)).toEqual(ids([edited, trashed, added]));
    expect(delta.items.find((i) => i.id === trashed.id)?.deletedAt).not.toBeNull();
    expect(delta.deleted).toEqual([]);

    // The trash and status filters do not hide what left them (the client drops it itself).
    const filtered = await list(
      `/api/contents?brandId=${brand.id}&status=approved&updatedSince=${token}`,
    );
    expect(ids(filtered.items)).toEqual(ids([edited, trashed, added]));

    // Nothing changed since the newest token (rows older than the overlap).
    await age("contents");
    const quiet = await list(`/api/contents?brandId=${brand.id}&updatedSince=${delta.syncToken}`);
    expect(quiet.items).toEqual([]);
  });

  it("catches a row written in the same millisecond as the token (overlap, dedup by id)", async () => {
    const brand = await createBrand();
    const content = await createContent(brand.id);
    const row = await env.DB.prepare("select updated_at as at from contents where id = ?")
      .bind(content.id)
      .first<{ at: number }>();
    const sameMs = syncToken(new Date(row?.at ?? 0));
    expect(
      ids((await list(`/api/contents?brandId=${brand.id}&updatedSince=${sameMs}`)).items),
    ).toEqual([content.id]);
    // A token a little past the write still overlaps it.
    const later = syncToken(new Date((row?.at ?? 0) + SYNC_OVERLAP_MS - 1));
    expect(
      ids((await list(`/api/contents?brandId=${brand.id}&updatedSince=${later}`)).items),
    ).toEqual([content.id]);
  });

  it("pages a delta: every page has a token, removals only on the first", async () => {
    const brand = await createBrand();
    const made = await Promise.all([1, 2, 3].map(() => createContent(brand.id)));
    const one = await list(`/api/contents?brandId=${brand.id}&updatedSince=0&limit=2`);
    expect(one.items).toHaveLength(2);
    expect(one.nextCursor).not.toBeNull();
    expect(one.deleted).toEqual([]);
    const two = await list(
      `/api/contents?brandId=${brand.id}&updatedSince=0&limit=2&cursor=${one.nextCursor}`,
    );
    expect(two.syncToken).toMatch(/^s1\./);
    expect(ids([...one.items, ...two.items])).toEqual(ids(made));
  });

  it("answers an unreadable or too old token with the whole list (reset)", async () => {
    const brand = await createBrand();
    const content = await createContent(brand.id);
    for (const token of [
      "bozuk",
      syncToken(new Date(Date.now() - SYNC_TOMBSTONE_RETENTION_MS - 60_000)),
    ]) {
      const body = await list(`/api/contents?brandId=${brand.id}&updatedSince=${token}`);
      expect(body.reset).toBe(true);
      expect(ids(body.items)).toEqual([content.id]);
    }
  });

  it("lists posts removed for good (tombstones)", async () => {
    const brand = await createBrand();
    const content = await createContent(brand.id);
    const token = syncToken(new Date());
    expect((await api("DELETE", `/api/contents/${content.id}`)).status).toBe(204);
    expect((await api("DELETE", `/api/contents/${content.id}?permanent=true`)).status).toBe(204);
    const delta = await list(`/api/contents?brandId=${brand.id}&updatedSince=${token}`);
    expect(delta.deleted).toEqual([content.id]);
    // Another brand's removals are not this list's.
    const other = await createBrand();
    expect((await list(`/api/contents?brandId=${other.id}&updatedSince=${token}`)).deleted).toEqual(
      [],
    );
  });

  it("sends a post again when its current version gets its renders", async () => {
    const brand = await createBrand();
    const content = await createContent(brand.id);
    const version = await addVersion(content.id);
    const before = await list<ContentList["items"][number]>(`/api/contents?brandId=${brand.id}`);
    expect(before.items[0]?.currentVersion?.updatedAt).toBe(version.updatedAt);
    await age("contents");
    await age("content_versions");
    const token = syncToken(new Date());
    const render = await upload(brand.id);
    const patched = await api<ContentVersion>("PATCH", `/api/contents/${content.id}/versions/1`, {
      renderedAssetIds: [render.id],
    });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    const delta = await list<ContentList["items"][number]>(
      `/api/contents?brandId=${brand.id}&updatedSince=${token}`,
    );
    expect(ids(delta.items)).toEqual([content.id]);
    expect(delta.items[0]?.currentVersion?.updatedAt).toBe(patched.body.updatedAt);
  });

  it("files: trash and restore move updated_at, so a delta sees them; removals are listed", async () => {
    const brand = await createBrand();
    const photo = await upload(brand.id);
    const stamp = async () =>
      (
        await env.DB.prepare("select updated_at as at from assets where id = ?")
          .bind(photo.id)
          .first<{ at: number }>()
      )?.at ?? 0;
    expect(await stamp()).toBeGreaterThan(0);
    await age("assets");
    const token = syncToken(new Date());
    const aged = await stamp();
    expect((await api("DELETE", `/api/assets/${photo.id}`)).status).toBe(204);
    expect(await stamp()).toBeGreaterThan(aged);
    const trashed = await list<{ id: string; deletedAt: string | null }>(
      `/api/assets?brandId=${brand.id}&updatedSince=${token}`,
    );
    expect(trashed.items.map((i) => [i.id, i.deletedAt !== null])).toEqual([[photo.id, true]]);

    await age("assets");
    const token2 = syncToken(new Date());
    expect((await api("POST", `/api/assets/${photo.id}/restore`)).status).toBe(200);
    const restored = await list<{ id: string; deletedAt: string | null }>(
      `/api/assets?brandId=${brand.id}&updatedSince=${token2}`,
    );
    expect(restored.items.map((i) => [i.id, i.deletedAt])).toEqual([[photo.id, null]]);
  });

  it("products: changed ones and deleted ids", async () => {
    const brand = await createBrand();
    const path = `/api/brands/${brand.id}/products`;
    const a = BrandProduct.parse((await api("POST", path, { name: "Tohum" })).body);
    const b = BrandProduct.parse((await api("POST", path, { name: "Gübre" })).body);
    await age("brand_products");
    const token = syncToken(new Date());
    expect((await api("PATCH", `${path}/${a.id}`, { name: "Tohum 2" })).status).toBe(200);
    expect((await api("DELETE", `${path}/${b.id}`)).status).toBe(204);
    const delta = await list(`${path}?updatedSince=${token}`);
    expect(ids(delta.items)).toEqual([a.id]);
    expect(delta.deleted).toEqual([b.id]);
  });

  it("plans: a plan whose item changed comes again", async () => {
    const brand = await createBrand();
    const now = Date.now() - SYNC_OVERLAP_MS * 4;
    const planId = uniq("plan");
    const conversation = await api<{ id: string }>("POST", "/api/conversations", {
      brandId: brand.id,
    });
    expect(conversation.status, JSON.stringify(conversation.body)).toBe(201);
    await env.DB.prepare(
      `insert into content_plans (id, brand_id, conversation_id, title, period_start, period_end, status, revision, created_at, updated_at)
       values (?, ?, ?, 'Plan', '2026-12-01', '2026-12-31', 'draft', 1, ?, ?)`,
    )
      .bind(planId, brand.id, conversation.body.id, now, now)
      .run();
    const itemId = uniq("item");
    await env.DB.prepare(
      `insert into plan_items (id, plan_id, position, date, platforms, content_type, title, created_at, updated_at)
       values (?, ?, 0, '2026-12-01', '["instagram"]', 'post', 'Kalem', ?, ?)`,
    )
      .bind(itemId, planId, now, now)
      .run();
    const token = syncToken(new Date());
    expect((await list(`/api/plans?brandId=${brand.id}&updatedSince=${token}`)).items).toEqual([]);
    await env.DB.prepare("update plan_items set updated_at = ? where id = ?")
      .bind(Date.now(), itemId)
      .run();
    expect(ids((await list(`/api/plans?brandId=${brand.id}&updatedSince=${token}`)).items)).toEqual(
      [planId],
    );
  });

  it("brands and approvals keep the delta contract", async () => {
    const brand = await createBrand();
    const first = await list(`/api/brands?updatedSince=0`);
    expect(first.syncToken).toMatch(/^s1\./);
    await age("brands");
    const token = syncToken(new Date());
    expect((await api("PATCH", `/api/brands/${brand.id}`, { name: "Yeni ad" })).status).toBe(200);
    expect(ids((await list(`/api/brands?updatedSince=${token}`)).items)).toEqual([brand.id]);
    const approvals = await list(`/api/approvals?brandId=${brand.id}&updatedSince=${token}`);
    expect(approvals.items).toEqual([]);
    expect(approvals.syncToken).toMatch(/^s1\./);
  });
});

describe("GET /api/content-versions", () => {
  it("returns several versions with slides in the order asked; unknown ids are left out", async () => {
    const brand = await createBrand();
    const [a, b] = await Promise.all([createContent(brand.id), createContent(brand.id)]);
    const va = await addVersion(a.id);
    const vb = await addVersion(b.id);
    const res = await api("GET", `/api/content-versions?ids=${vb.id},nope,${va.id},${vb.id}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const body = ContentVersionBatch.parse(res.body);
    expect(body.items.map((v) => v.id)).toEqual([vb.id, va.id]);
    expect(body.items[0]?.slides).toHaveLength(1);
    expect(body.items[0]).toEqual(vb);
  });

  it("refuses more than 50 ids", async () => {
    const many = Array.from({ length: 51 }, (_, i) => `v${i}`).join(",");
    expect((await api("GET", `/api/content-versions?ids=${many}`)).status).toBe(400);
  });
});
