import { env, exports } from "cloudflare:workers";
import type { PortalPlanSync, PortalPostSync } from "@studio/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signMediaPath } from "../src/crypto.ts";
import { portalCleanup } from "../src/portal/api.ts";
import { signPortalMediaPath, verifyPortalMedia } from "../src/portal/media.ts";
import { AUTH, BASE, fakeJpeg, sha256Hex } from "./helpers.ts";
import {
  bootstrapAdmin,
  call,
  customer,
  db,
  expectPortalError,
  fakeTurnstile,
  resetPortal,
} from "./portal-helpers.ts";

const HASH = (n: number) => n.toString(16).padStart(64, "0");

async function v1(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = AUTH,
) {
  const res = await exports.default.fetch(`${BASE}/v1/portal${path}`, {
    method,
    headers: { ...headers, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return {
    status: res.status,
    text,
    body: (text && res.headers.get("content-type")?.includes("json")
      ? JSON.parse(text)
      : // biome-ignore lint/suspicious/noExplicitAny: test-only response bodies
        text) as any,
  };
}

async function upload(brandId: string, bytes: Uint8Array, sha?: string, type = "image/jpeg") {
  const digest = sha ?? (await sha256Hex(bytes));
  const res = await exports.default.fetch(`${BASE}/v1/portal/brands/${brandId}/media/${digest}`, {
    method: "PUT",
    headers: { ...AUTH, "content-type": type, "content-length": String(bytes.byteLength) },
    body: bytes,
  });
  return { status: res.status, text: await res.text() };
}

async function media(seed: number) {
  const bytes = fakeJpeg(seed);
  return {
    bytes,
    decl: {
      sha256: await sha256Hex(bytes),
      mimeType: "image/jpeg" as const,
      bytes: bytes.byteLength,
      width: 1080,
      height: 1350,
    },
  };
}

function plan(n = 1, items: PortalPlanSync["items"] = []): PortalPlanSync {
  return {
    hash: HASH(n),
    title: "Aralık planı",
    periodStart: "2026-12-01",
    periodEnd: "2026-12-31",
    items,
  };
}

function post(
  n: number,
  mediaList: PortalPostSync["media"],
  extra: Partial<PortalPostSync> = {},
): PortalPostSync {
  return {
    hash: HASH(n),
    type: "carousel",
    title: `Post ${n}`,
    caption: "Kış kampanyası başlıyor",
    status: "scheduled",
    platforms: ["instagram"],
    scheduledAt: "2026-12-05T09:00:00.000Z",
    publishedAt: null,
    permalink: null,
    planItemId: "item-1",
    media: mediaList,
    ...extra,
  };
}

const brandHeader = (
  n: number,
  name = "A Markası",
  logo: PortalPostSync["media"][number] | null = null,
) => ({
  hash: HASH(n),
  name,
  logo,
});

beforeEach(async () => {
  await resetPortal();
  await db().batch(
    ["DELETE FROM portal_plans", "DELETE FROM portal_posts", "DELETE FROM portal_media"].map((s) =>
      db().prepare(s),
    ),
  );
  fakeTurnstile();
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Admin + customer A linked to brand-a; brand-b mirrored but unlinked. */
async function linkedWorld() {
  const admin = await bootstrapAdmin();
  const a = await customer(admin, "a@example.com");
  expect((await v1("PUT", "/brands/brand-a", brandHeader(1))).status).toBe(200);
  expect((await v1("PUT", "/brands/brand-b", brandHeader(2, "B Markası"))).status).toBe(200);
  const link = await call("PUT", `/portal/api/admin/users/${a.userId}/brands/brand-a`, {
    token: admin,
  });
  expect(link.status, link.text).toBe(200);
  return { admin, a };
}

describe("/v1/portal auth", () => {
  it("needs the publisher bearer token; a portal session is not enough", async () => {
    const admin = await bootstrapAdmin();
    for (const headers of [
      {},
      { authorization: "Bearer wrong" },
      { cookie: `__Host-portal_session=${admin}` },
    ]) {
      const res = await v1("GET", "/brands", undefined, headers as Record<string, string>);
      expect(res.status).toBe(401);
    }
  });
});

describe("brand headers", () => {
  it("upserts, reports hashes and linked state, and asks for the missing logo", async () => {
    const logo = await media(1);
    const put = await v1("PUT", "/brands/brand-a", brandHeader(1, "A", logo.decl));
    expect(put.body).toEqual({ missingMedia: [logo.decl.sha256] });
    let index = await v1("GET", "/brands");
    expect(index.body.items).toEqual([
      { id: "brand-a", hash: HASH(1), linked: false, missingMedia: [logo.decl.sha256] },
    ]);
    // A logo may be uploaded for an unlinked brand (the header is mirrored for every brand).
    expect((await upload("brand-a", logo.bytes)).status).toBe(204);
    index = await v1("GET", "/brands");
    expect(index.body.items[0].missingMedia).toEqual([]);

    expect((await v1("PUT", "/brands/brand-a", brandHeader(2, "A2", logo.decl))).body).toEqual({
      missingMedia: [],
    });
    const row = await db()
      .prepare("SELECT name, sync_hash FROM portal_brands WHERE id = 'brand-a'")
      .first();
    expect(row).toEqual({ name: "A2", sync_hash: HASH(2) });
  });

  it("validates bodies strictly (no extra fields leave the Mac unnoticed)", async () => {
    const res = await v1("PUT", "/brands/brand-a", { ...brandHeader(1), brief: "gizli istem" });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("validation_error");
  });
});

describe("plans and posts", () => {
  it("are refused for a brand nobody is linked to", async () => {
    await linkedWorld();
    const p = await v1("PUT", "/brands/brand-b/plans/plan-1", plan());
    expect(p.status).toBe(409);
    const m = await media(1);
    expect((await v1("PUT", "/brands/brand-b/posts/post-1", post(1, [m.decl]))).status).toBe(409);
    expect((await upload("brand-b", m.bytes)).status).toBe(409);
    expect((await v1("PUT", "/brands/nope/plans/plan-1", plan())).status).toBe(404);
  });

  it("mirror idempotently, list missing media and show in the index", async () => {
    await linkedWorld();
    const m1 = await media(1);
    const m2 = await media(2);
    const items = [
      {
        id: "item-1",
        position: 0,
        date: "2026-12-05",
        platforms: ["instagram" as const],
        contentType: "carousel" as const,
        title: "Kış kampanyası",
        summary: "Soğuk sabahlara sıcak bir başlangıç",
        postId: "post-1",
      },
    ];
    expect((await v1("PUT", "/brands/brand-a/plans/plan-1", plan(1, items))).status).toBe(200);
    expect((await v1("PUT", "/brands/brand-a/plans/plan-1", plan(1, items))).status).toBe(200);
    const put = await v1("PUT", "/brands/brand-a/posts/post-1", post(1, [m1.decl, m2.decl]));
    expect(put.body.missingMedia).toEqual([m1.decl.sha256, m2.decl.sha256]);
    expect((await upload("brand-a", m1.bytes)).status).toBe(204);

    const index = await v1("GET", "/brands/brand-a/index");
    expect(index.body).toEqual({
      plans: [{ id: "plan-1", hash: HASH(1) }],
      posts: [{ id: "post-1", hash: HASH(1), missingMedia: [m2.decl.sha256] }],
    });
    const items2 = await db()
      .prepare("SELECT COUNT(*) AS n FROM portal_plan_items")
      .first<{ n: number }>();
    expect(items2?.n).toBe(1);
  });

  it("refuses an upload whose bytes do not match the SHA-256, or a wrong type / size", async () => {
    await linkedWorld();
    const m = await media(1);
    expect((await upload("brand-a", m.bytes, HASH(9))).status).toBe(400);
    expect((await upload("brand-a", m.bytes, undefined, "image/png")).status).toBe(415);
    const rows = await db()
      .prepare("SELECT COUNT(*) AS n FROM portal_media")
      .first<{ n: number }>();
    expect(rows?.n).toBe(0);
  });

  it("a post id of another brand cannot be taken over", async () => {
    const { admin } = await linkedWorld();
    const b = await customer(admin, "b@example.com");
    await call("PUT", `/portal/api/admin/users/${b.userId}/brands/brand-b`, { token: admin });
    expect((await v1("PUT", "/brands/brand-a/posts/post-1", post(1, []))).status).toBe(200);
    expect((await v1("PUT", "/brands/brand-b/posts/post-1", post(2, []))).status).toBe(409);
    expect((await v1("PUT", "/brands/brand-a/plans/plan-1", plan())).status).toBe(200);
    expect((await v1("PUT", "/brands/brand-b/plans/plan-1", plan(2))).status).toBe(409);
  });

  it("deletes plans and posts", async () => {
    await linkedWorld();
    await v1("PUT", "/brands/brand-a/plans/plan-1", plan());
    await v1("PUT", "/brands/brand-a/posts/post-1", post(1, []));
    expect((await v1("DELETE", "/brands/brand-a/plans/plan-1")).status).toBe(204);
    expect((await v1("DELETE", "/brands/brand-a/posts/post-1")).status).toBe(204);
    expect((await v1("GET", "/brands/brand-a/index")).body).toEqual({ plans: [], posts: [] });
  });
});

describe("customer view", () => {
  it("shows the customer's plans and fully uploaded posts with signed image URLs", async () => {
    const { a } = await linkedWorld();
    const m1 = await media(1);
    const m2 = await media(2);
    await v1("PUT", "/brands/brand-a/plans/plan-1", plan());
    await v1("PUT", "/brands/brand-a/posts/post-1", post(1, [m1.decl]));
    await v1("PUT", "/brands/brand-a/posts/post-2", post(2, [m2.decl]));
    await upload("brand-a", m1.bytes); // post-2's image is still missing

    const plans = await call("GET", "/portal/api/brands/brand-a/plans", { token: a.session });
    expect(plans.body.plans).toEqual([
      {
        id: "plan-1",
        title: "Aralık planı",
        periodStart: "2026-12-01",
        periodEnd: "2026-12-31",
        items: [],
      },
    ]);
    const posts = await call("GET", "/portal/api/brands/brand-a/posts", { token: a.session });
    expect(posts.body.posts.map((p: { id: string }) => p.id)).toEqual(["post-1"]);
    const [shown] = posts.body.posts;
    expect(shown).toMatchObject({
      title: "Post 1",
      status: "scheduled",
      caption: "Kış kampanyası başlıyor",
    });
    expect(posts.text).not.toContain("sha256");
    const url = new URL(shown.media[0].url);
    expect(url.pathname).toMatch(/^\/portal\/media\/brand-a\/[0-9a-f]{64}\/\d+\/[\w-]{43}$/);

    const image = await exports.default.fetch(url.toString());
    expect(image.status).toBe(200);
    expect(image.headers.get("content-type")).toBe("image/jpeg");
    expect(new Uint8Array(await image.arrayBuffer())).toEqual(m1.bytes);

    expectPortalError(
      await call("GET", "/portal/api/brands/brand-a/posts/post-2", { token: a.session }),
      404,
      "not_found",
    );
    expect(
      (await call("GET", "/portal/api/brands/brand-a/posts/post-1", { token: a.session })).body.post
        .id,
    ).toBe("post-1");
  });

  it("another brand's plans, posts and posts-by-id are 404", async () => {
    const { admin, a } = await linkedWorld();
    const b = await customer(admin, "b@example.com");
    await call("PUT", `/portal/api/admin/users/${b.userId}/brands/brand-b`, { token: admin });
    await v1("PUT", "/brands/brand-b/posts/post-b", post(1, []));
    for (const path of [
      "/portal/api/brands/brand-b",
      "/portal/api/brands/brand-b/plans",
      "/portal/api/brands/brand-b/posts",
      "/portal/api/brands/brand-b/posts/post-b",
    ]) {
      expectPortalError(await call("GET", path, { token: a.session }), 404, "not_found");
    }
    // A valid own brand in the path does not reach another brand's post.
    expectPortalError(
      await call("GET", "/portal/api/brands/brand-a/posts/post-b", { token: a.session }),
      404,
      "not_found",
    );
  });
});

describe("signed portal media", () => {
  it("rejects tampered, expired, cross-brand and publisher-style signatures", async () => {
    await linkedWorld();
    const m = await media(1);
    await v1("PUT", "/brands/brand-a/posts/post-1", post(1, [m.decl]));
    await upload("brand-a", m.bytes);
    const secret = env.MEDIA_URL_SECRET;
    const good = await signPortalMediaPath(secret, "brand-a", m.decl.sha256);
    expect((await exports.default.fetch(`${BASE}${good}`)).status).toBe(200);

    const parts = good.split("/"); // ["", "portal", "media", brand, sha, exp, sig]
    const tampered = [...parts];
    tampered[6] = `${(tampered[6] as string).slice(0, -2)}AA`;
    expect((await exports.default.fetch(`${BASE}${tampered.join("/")}`)).status).toBe(403);

    const otherBrand = [...parts];
    otherBrand[3] = "brand-b";
    expect((await exports.default.fetch(`${BASE}${otherBrand.join("/")}`)).status).toBe(403);

    const expired = await signPortalMediaPath(
      secret,
      "brand-a",
      m.decl.sha256,
      Date.now() - 3600_000,
    );
    expect((await exports.default.fetch(`${BASE}${expired}`)).status).toBe(410);

    // A publisher /media signature over the same ids is not a portal signature.
    const exp = Math.floor(Date.now() / 1000) + 600;
    const publisherPath = await signMediaPath(secret, "brand-a", m.decl.sha256, exp);
    const publisherSig = publisherPath.split("/")[4] as string;
    expect(
      await verifyPortalMedia(secret, "brand-a", m.decl.sha256, String(exp), publisherSig),
    ).toBe("invalid");
  });
});

describe("admin brand links", () => {
  it("lists brands with customers, links only customers, and purges on the last unlink", async () => {
    const { admin, a } = await linkedWorld();
    const list = await call("GET", "/portal/api/admin/brands", { token: admin });
    expect(list.body.brands).toEqual([
      {
        id: "brand-a",
        name: "A Markası",
        customers: [{ id: a.userId, name: "a", email: "a@example.com" }],
      },
      { id: "brand-b", name: "B Markası", customers: [] },
    ]);
    const me = await call("GET", "/portal/api/me", { token: admin });
    expectPortalError(
      await call("PUT", `/portal/api/admin/users/${me.body.user.id}/brands/brand-a`, {
        token: admin,
      }),
      409,
      "conflict",
    );
    expectPortalError(
      await call("PUT", `/portal/api/admin/users/${a.userId}/brands/nope`, { token: admin }),
      404,
      "not_found",
    );
    expectPortalError(
      await call("PUT", `/portal/api/admin/users/${a.userId}/brands/brand-b`, { token: a.session }),
      403,
      "forbidden",
    );

    const logo = await media(7);
    await v1("PUT", "/brands/brand-a", brandHeader(3, "A Markası", logo.decl));
    await upload("brand-a", logo.bytes);
    const m = await media(1);
    await v1("PUT", "/brands/brand-a/plans/plan-1", plan());
    await v1("PUT", "/brands/brand-a/posts/post-1", post(1, [m.decl]));
    await upload("brand-a", m.bytes);

    const unlink = await call("DELETE", `/portal/api/admin/users/${a.userId}/brands/brand-a`, {
      token: admin,
    });
    expect(unlink.body).toEqual({ ok: true, purged: true });
    expect((await v1("GET", "/brands/brand-a/index")).body).toEqual({ plans: [], posts: [] });
    // Post media are gone from D1 and R2; the logo (brand header) stays.
    const rows = await db().prepare("SELECT sha256 FROM portal_media").all<{ sha256: string }>();
    expect(rows.results.map((r) => r.sha256)).toEqual([logo.decl.sha256]);
    expect(await env.MEDIA.get(`portal/brand-a/${m.decl.sha256}`)).toBeNull();
    expect(await env.MEDIA.get(`portal/brand-a/${logo.decl.sha256}`)).not.toBeNull();
    // The customer no longer sees the brand.
    expectPortalError(
      await call("GET", "/portal/api/brands/brand-a", { token: a.session }),
      404,
      "not_found",
    );
  });
});

describe("cleanup", () => {
  it("collects media no post or logo references, but not fresh uploads", async () => {
    await linkedWorld();
    const kept = await media(1);
    const orphan = await media(2);
    await v1("PUT", "/brands/brand-a/posts/post-1", post(1, [kept.decl]));
    await upload("brand-a", kept.bytes);
    await upload("brand-a", orphan.bytes);

    await portalCleanup(env);
    expect(
      (await db().prepare("SELECT COUNT(*) AS n FROM portal_media").first<{ n: number }>())?.n,
    ).toBe(2);

    await db().prepare("UPDATE portal_media SET created_at = created_at - 7200000").run();
    await portalCleanup(env);
    const rows = await db().prepare("SELECT sha256 FROM portal_media").all<{ sha256: string }>();
    expect(rows.results.map((r) => r.sha256)).toEqual([kept.decl.sha256]);
    expect(await env.MEDIA.get(`portal/brand-a/${orphan.decl.sha256}`)).toBeNull();
  });
});
