/**
 * Customer portal mirror (Faz 2): what the worker pushes to `/v1/portal/*`, what it never
 * pushes, and that unchanged rounds send nothing.
 */
import { createHash } from "node:crypto";
import type {
  Brand,
  Content,
  Plan,
  PortalPlanSync,
  PortalPostSync,
  Schedule,
} from "@studio/contract";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import type { StudioApi } from "../src/api.ts";
import { silentLogger } from "../src/log.ts";
import { PortalSync } from "../src/portal/sync.ts";

const CLOUD = "https://social.example.test";
const TOKEN = "portal-test-publisher-token";
const T = "2026-11-20T10:00:00.000Z";

async function png(width: number, height: number, color: string) {
  return new Uint8Array(
    await sharp({ create: { width, height, channels: 3, background: color } })
      .png()
      .toBuffer(),
  );
}

// --- fake cloud ----------------------------------------------------------------------------

function fakeCloud(linked: Set<string>) {
  const brands = new Map<string, { hash: string; name: string; logo: string | null }>();
  const plans = new Map<string, { brandId: string; body: PortalPlanSync }>();
  const posts = new Map<string, { brandId: string; body: PortalPostSync }>();
  const media = new Map<string, Uint8Array>(); // brandId:sha
  const calls: string[] = [];

  const missing = (brandId: string, shas: string[]) =>
    [...new Set(shas)].filter((s) => !media.has(`${brandId}:${s}`));

  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    if (headers.get("authorization") !== `Bearer ${TOKEN}`)
      return new Response(null, { status: 401 });
    const path = url.pathname.replace(/^\/v1\/portal/, "");
    calls.push(`${method} ${path}`);
    const json = (data: unknown) => Response.json(data);
    const body = () => JSON.parse(String(init?.body));
    const brandPath = path.match(/^\/brands\/([^/]+)$/);
    const indexPath = path.match(/^\/brands\/([^/]+)\/index$/);
    const itemPath = path.match(/^\/brands\/([^/]+)\/(plans|posts)\/([^/]+)$/);
    const mediaPath = path.match(/^\/brands\/([^/]+)\/media\/([0-9a-f]{64})$/);

    if (method === "GET" && path === "/brands") {
      return json({
        items: [...brands].map(([id, b]) => ({
          id,
          hash: b.hash,
          linked: linked.has(id),
          missingMedia: b.logo ? missing(id, [b.logo]) : [],
        })),
      });
    }
    if (brandPath && method === "PUT") {
      const id = brandPath[1] as string;
      const b = body();
      brands.set(id, { hash: b.hash, name: b.name, logo: b.logo?.sha256 ?? null });
      return json({ missingMedia: b.logo ? missing(id, [b.logo.sha256]) : [] });
    }
    if (indexPath) {
      const id = indexPath[1] as string;
      return json({
        plans: [...plans]
          .filter(([, p]) => p.brandId === id)
          .map(([pid, p]) => ({ id: pid, hash: p.body.hash })),
        posts: [...posts]
          .filter(([, p]) => p.brandId === id)
          .map(([pid, p]) => ({
            id: pid,
            hash: p.body.hash,
            missingMedia: missing(
              id,
              p.body.media.map((x) => x.sha256),
            ),
          })),
      });
    }
    if (itemPath) {
      const [, brandId, kind, id] = itemPath as unknown as [string, string, string, string];
      if (!linked.has(brandId))
        return Response.json({ error: { code: "conflict" } }, { status: 409 });
      const store = kind === "plans" ? plans : posts;
      if (method === "DELETE") {
        store.delete(id);
        return new Response(null, { status: 204 });
      }
      const b = body();
      (store as Map<string, { brandId: string; body: unknown }>).set(id, { brandId, body: b });
      return json({
        missingMedia:
          kind === "posts"
            ? missing(
                brandId,
                b.media.map((x: { sha256: string }) => x.sha256),
              )
            : [],
      });
    }
    if (mediaPath && method === "PUT") {
      const bytes = new Uint8Array(init?.body as Uint8Array);
      const sha = createHash("sha256").update(bytes).digest("hex");
      if (sha !== mediaPath[2]) return new Response(null, { status: 400 });
      expect(headers.get("content-type")).toBe("image/jpeg");
      media.set(`${mediaPath[1]}:${sha}`, bytes);
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 404 });
  };
  return { fetch, brands, plans, posts, media, calls };
}

// --- fake local API ------------------------------------------------------------------------

function brand(id: string, name: string, status: Brand["status"] = "active"): Brand {
  return { id, name, status } as Brand;
}

function content(
  id: string,
  brandId: string,
  status: Content["status"],
  extra: Partial<Content> = {},
): Content {
  return {
    id,
    brandId,
    type: "carousel",
    title: `Başlık ${id}`,
    brief: "GİZLİ ÜRETİM İSTEMİ: model şunu yapsın…",
    status,
    targetPlatforms: ["instagram"],
    caption: `Metin ${id}`,
    currentVersion: { id: `${id}-v1`, version: 1, contentHash: "a".repeat(64) },
    approval: null,
    createdAt: T,
    updatedAt: T,
    deletedAt: null,
    ...extra,
  } as Content;
}

function plan(id: string, brandId: string, contentId: string | null): Plan {
  return {
    id,
    brandId,
    conversationId: null,
    runId: null,
    title: "Aralık",
    periodStart: "2026-12-01",
    periodEnd: "2026-12-31",
    status: "accepted",
    summary: "Ajan notu: bunu buluta gönderme",
    revision: 1,
    decidedAt: T,
    rejectionReason: null,
    items: [
      {
        id: `${id}-i1`,
        planId: id,
        position: 0,
        date: "2026-12-05",
        platforms: ["instagram"],
        contentType: "carousel",
        title: "Kış kampanyası",
        brief: "ÜRETİM BRİFİ: ürün fotoğrafını kullan, istem…",
        pillar: "Kampanya",
        hook: "Soğuk sabahlara sıcak bir başlangıç",
        imageSlot: "none",
        imageBrief: "görsel istemi",
        productIds: [],
        imageView: null,
        status: "accepted",
        similar: [],
        contentId,
        generation: null,
        createdAt: T,
        updatedAt: T,
      },
    ],
    createdAt: T,
    updatedAt: T,
  } as unknown as Plan;
}

interface LocalState {
  brands: Brand[];
  plans: Plan[];
  contents: Content[];
  schedules: Schedule[];
  logos: Record<string, string>;
  slides: Record<string, string[]>;
  assets: Record<string, Uint8Array>;
}

function fakeApi(state: LocalState, cloud: { url: string; token: string } | null) {
  const page = <T>(items: T[]) => ({ items, nextCursor: null });
  const reads: string[] = [];
  const api = {
    baseUrl: "http://127.0.0.1:8790",
    client: {
      workerPublishing: { config: async () => ({ cloud, syncRequestedAt: null }) },
      brands: { list: async () => page(state.brands) },
      brandKits: {
        get: async (brandId: string) => ({
          brandId,
          logos: state.logos[brandId] ? [{ assetId: state.logos[brandId], background: "any" }] : [],
        }),
      },
      plans: {
        list: async (q: { brandId: string; status: string }) =>
          page(state.plans.filter((p) => p.brandId === q.brandId && p.status === q.status)),
      },
      contents: {
        list: async (q: { brandId: string }) =>
          page(state.contents.filter((c) => c.brandId === q.brandId)),
        versions: {
          get: async (contentId: string) => {
            reads.push(`version ${contentId}`);
            return { slides: (state.slides[contentId] ?? []).map((a) => ({ renderedAssetId: a })) };
          },
        },
      },
      schedules: {
        list: async (q: { brandId: string }) =>
          page(state.schedules.filter((s) => s.brandId === q.brandId)),
      },
    },
    downloadAsset: async (assetId: string) => {
      reads.push(`asset ${assetId}`);
      const bytes = state.assets[assetId];
      if (!bytes) throw new Error(`no asset ${assetId}`);
      return { bytes, contentType: "image/png" };
    },
  } as unknown as StudioApi;
  return { api, reads };
}

async function world() {
  const linked = new Set<string>();
  const cloud = fakeCloud(linked);
  const state: LocalState = {
    brands: [
      brand("brand-a", "A Markası"),
      brand("brand-b", "B Markası"),
      brand("old", "Eski", "archived"),
    ],
    plans: [plan("plan-1", "brand-a", "post-1"), plan("plan-b", "brand-b", null)],
    contents: [
      content("post-1", "brand-a", "scheduled"),
      content("draft-1", "brand-a", "draft"),
      content("trash-1", "brand-a", "approved", { deletedAt: T }),
      content("post-b", "brand-b", "approved"),
    ],
    schedules: [
      {
        id: "s1",
        contentId: "post-1",
        brandId: "brand-a",
        platform: "instagram",
        socialAccountId: "acc-secret-id",
        versionId: "post-1-v1",
        contentHash: "a".repeat(64),
        scheduledAt: "2026-12-05T09:00:00.000Z",
        status: "pending",
      } as Schedule,
    ],
    logos: { "brand-a": "logo-a" },
    slides: { "post-1": ["slide-1", "slide-2"], "draft-1": ["slide-d"], "post-b": ["slide-b"] },
    assets: {
      "logo-a": await png(400, 400, "#ff0000"),
      "slide-1": await png(2160, 2700, "#336699"),
      "slide-2": await png(1080, 1350, "#993366"),
      "slide-d": await png(100, 100, "#000000"),
      "slide-b": await png(100, 100, "#00ff00"),
    },
  };
  const { api, reads } = fakeApi(state, { url: CLOUD, token: TOKEN });
  const sync = new PortalSync({
    api,
    settings: { parentEnv: {} } as never,
    logger: silentLogger,
    publisherFetch: cloud.fetch,
  });
  return { linked, cloud, state, sync, reads };
}

describe("portal sync", () => {
  it("does nothing without a cloud publisher", async () => {
    const { api } = fakeApi(
      { brands: [], plans: [], contents: [], schedules: [], logos: {}, slides: {}, assets: {} },
      null,
    );
    const sync = new PortalSync({
      api,
      settings: { parentEnv: {} } as never,
      logger: silentLogger,
    });
    expect((await sync.tick()).skipped).toBe("no_cloud");
  });

  it("pushes only brand headers while no customer is linked", async () => {
    const { cloud, sync } = await world();
    const report = await sync.tick();
    expect(report.errors).toEqual([]);
    expect([...cloud.brands.keys()].sort()).toEqual(["brand-a", "brand-b"]); // archived brand skipped
    expect(cloud.brands.get("brand-a")?.name).toBe("A Markası");
    expect(cloud.plans.size).toBe(0);
    expect(cloud.posts.size).toBe(0);
    // Only the logo was uploaded.
    expect([...cloud.media.keys()].map((k) => k.split(":")[0])).toEqual(["brand-a"]);
  });

  it("mirrors a linked brand's accepted plans and visible posts, with JPEG media", async () => {
    const { cloud, sync, linked } = await world();
    await sync.tick();
    linked.add("brand-a");
    const report = await sync.tick();
    expect(report.errors).toEqual([]);

    expect([...cloud.posts.keys()]).toEqual(["post-1"]); // no draft, no trashed post, no brand-b
    const post = cloud.posts.get("post-1")?.body as PortalPostSync;
    expect(post).toMatchObject({
      type: "carousel",
      title: "Başlık post-1",
      caption: "Metin post-1",
      status: "scheduled",
      platforms: ["instagram"],
      scheduledAt: "2026-12-05T09:00:00.000Z",
      publishedAt: null,
      permalink: null,
      planItemId: "plan-1-i1",
    });
    expect(post.media).toHaveLength(2);
    expect(post.media[0]).toMatchObject({ mimeType: "image/jpeg", width: 864, height: 1080 });
    for (const m of post.media) {
      const bytes = cloud.media.get(`brand-a:${m.sha256}`);
      expect(bytes, m.sha256).toBeDefined();
      expect((await sharp(bytes as Uint8Array).metadata()).format).toBe("jpeg");
    }

    const mirroredPlan = cloud.plans.get("plan-1")?.body as PortalPlanSync;
    expect(mirroredPlan.items).toEqual([
      {
        id: "plan-1-i1",
        position: 0,
        date: "2026-12-05",
        platforms: ["instagram"],
        contentType: "carousel",
        title: "Kış kampanyası",
        summary: "Soğuk sabahlara sıcak bir başlangıç",
        postId: "post-1",
      },
    ]);
    expect(cloud.plans.has("plan-b")).toBe(false);

    // Nothing private crosses: briefs, agent notes, account ids, image prompts.
    const sent = JSON.stringify([
      ...cloud.plans.values(),
      ...cloud.posts.values(),
      ...cloud.brands.values(),
    ]);
    for (const secret of [
      "GİZLİ",
      "BRİF",
      "Ajan notu",
      "acc-secret-id",
      "görsel istemi",
      "Kampanya",
    ]) {
      expect(sent).not.toContain(secret);
    }
  });

  it("sends nothing on an unchanged round and re-reads no slides", async () => {
    const { cloud, sync, linked, reads } = await world();
    linked.add("brand-a");
    await sync.tick();
    await sync.tick();
    cloud.calls.length = 0;
    reads.length = 0;
    const report = await sync.tick();
    expect(report).toMatchObject({ pushed: 0, deleted: 0, uploaded: 0, errors: [] });
    expect(cloud.calls.every((c) => c.startsWith("GET "))).toBe(true);
    expect(
      reads.filter(
        (r) => r.startsWith("version") || (r.startsWith("asset ") && !r.includes("logo")),
      ),
    ).toEqual([]);
  });

  it("updates changed posts and deletes posts that went back to draft", async () => {
    const { cloud, sync, linked, state } = await world();
    linked.add("brand-a");
    await sync.tick();
    await sync.tick();

    state.contents[0] = {
      ...(state.contents[0] as Content),
      caption: "Yeni metin",
      updatedAt: "2026-11-21T10:00:00.000Z",
    };
    await sync.tick();
    expect(cloud.posts.get("post-1")?.body.caption).toBe("Yeni metin");

    state.contents[0] = {
      ...(state.contents[0] as Content),
      status: "draft",
      updatedAt: "2026-11-22T10:00:00.000Z",
    };
    const report = await sync.tick();
    expect(cloud.posts.has("post-1")).toBe(false);
    expect(report.deleted).toBeGreaterThanOrEqual(1);
    // The plan item no longer points at a post the customer cannot see.
    const mirrored = cloud.plans.get("plan-1")?.body as PortalPlanSync;
    expect(mirrored.items[0]?.postId).toBeNull();
  });

  it("re-uploads media the cloud lost", async () => {
    const { cloud, sync, linked } = await world();
    linked.add("brand-a");
    await sync.tick();
    await sync.tick();
    const [key] = [...cloud.media.keys()].filter(
      (k) => !k.endsWith(cloud.brands.get("brand-a")?.logo ?? "x"),
    );
    cloud.media.delete(key as string);
    const report = await sync.tick();
    expect(report.uploaded).toBe(1);
    expect(cloud.media.has(key as string)).toBe(true);
  });
});
