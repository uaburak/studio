/**
 * Faz I1–I2 in the worker: `instagram.import_history` against the fake Graph API (paging,
 * carousel children, videos and Reels, media Meta withholds, an expired CDN link, a long rate
 * limit) with an in-memory stand-in for `/api/worker/instagram-import/*` and the asset upload:
 * dedupe, resume after an interruption (uploaded files reused), the large-video rule, and the
 * statistics sync reading the imported posts' media.
 */
import {
  type Asset,
  type AssetUploadInput,
  type InstagramImportOutput,
  InstagramImportPayload,
  type WorkerInstagramImportItem,
} from "@studio/contract";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import {
  createFakeEnv,
  FAKE_IG_CDN,
  type FakeIgHistoryInput,
} from "../../../packages/publishers/src/testing/index.ts";
import type { StudioApi } from "../src/api.ts";
import { runInsightsSync } from "../src/engagement/sync.ts";
import { runInstagramImport } from "../src/instagram/import.ts";
import { silentLogger } from "../src/log.ts";

const PAGE = "100200300400500";
const PAGE_TOKEN = `EAApage${"B".repeat(40)}`;
const IG = "17841400000000001";
const ACCOUNT = "acc-ig";
const BRAND = "brand-1";
const DAY = 86_400_000;
const T0 = Date.parse("2024-01-01T09:00:00.000Z");

const jpeg = (w: number, h: number) =>
  sharp({ create: { width: w, height: h, channels: 3, background: "#2f5d2a" } })
    .jpeg()
    .toBuffer()
    .then((b) => new Uint8Array(b));
const png = (w: number, h: number) =>
  sharp({ create: { width: w, height: h, channels: 3, background: "#ffffff" } })
    .png()
    .toBuffer()
    .then((b) => new Uint8Array(b));
const MP4 = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);

/** The fake Graph API with an IG account and its CDN. */
function graph() {
  const env = createFakeEnv();
  env.fake.addPage(PAGE, PAGE_TOKEN, { igUserId: IG, name: "Gituar" });
  const cdn = (name: string, bytes: Uint8Array, contentType = "image/jpeg") => {
    const url = `${FAKE_IG_CDN}/${name}`;
    env.fake.cdn.set(url, { bytes, contentType });
    return url;
  };
  const add = (input: FakeIgHistoryInput) => env.fake.addIgHistoryMedia(IG, input);
  return { env, cdn, add };
}

/** `/api/worker/instagram-import/*` and the asset upload, in memory, with the API's rules. */
function fakeApi() {
  const assets = new Map<string, Asset & { bytes: Uint8Array }>();
  const items = new Map<string, WorkerInstagramImportItem>();
  /** Media Studio published itself on the account (known by its schedule). */
  const published = new Set<string>();
  const calls = { uploads: 0, items: 0 };
  let n = 0;
  let failItemAfter: number | null = null;
  const api = {
    baseUrl: "http://api.test",
    downloadAsset: async () => {
      throw new Error("unused");
    },
    client: {
      workerInstagramImport: {
        context: async (id: string) => ({
          socialAccountId: id,
          brandId: BRAND,
          igUserId: IG,
          handle: "@gituar",
          accessToken: PAGE_TOKEN,
        }),
        check: async (_id: string, input: { mediaIds: string[] }) => {
          expect(input.mediaIds.length).toBeLessThanOrEqual(200);
          const known = input.mediaIds.filter((m) => items.has(m) || published.has(m));
          const uploaded = [...assets.values()]
            .filter((a) => a.originalFilename?.startsWith("instagram-"))
            .filter((a) =>
              input.mediaIds.some((m) => a.originalFilename?.startsWith(`instagram-${m}-`)),
            )
            .filter((a) => !known.some((m) => a.originalFilename?.startsWith(`instagram-${m}-`)))
            .map((a) => ({ filename: a.originalFilename as string, assetId: a.id }));
          return { known, uploaded };
        },
        item: async (_id: string, item: WorkerInstagramImportItem) => {
          calls.items++;
          if (failItemAfter !== null && calls.items > failItemAfter) {
            throw new Error("connection reset (Mac kapandı)");
          }
          for (const s of item.slides) {
            expect(assets.has(s.imageAssetId)).toBe(true);
            if (s.videoAssetId) expect(assets.get(s.videoAssetId)?.kind).toBe("video");
          }
          if (items.has(item.mediaId) || published.has(item.mediaId))
            return { status: "duplicate", contentId: null, scheduleId: null };
          items.set(item.mediaId, item);
          return {
            status: "imported",
            contentId: `c-${item.mediaId}`,
            scheduleId: `s-${item.mediaId}`,
          };
        },
      },
      assets: {
        upload: async (input: AssetUploadInput) => {
          calls.uploads++;
          expect(input.source).toBe("ingested");
          expect(input.brandId).toBe(BRAND);
          const bytes = new Uint8Array(await input.file.arrayBuffer());
          if (input.file.type === "image/jpeg") expect([bytes[0], bytes[1]]).toEqual([0xff, 0xd8]);
          const id = `asset-${++n}`;
          const asset = {
            id,
            brandId: BRAND,
            kind: input.kind ?? "image",
            source: "ingested",
            objectKey: id,
            mimeType: input.file.type,
            bytes,
            sha256: "",
            width: input.width ?? null,
            height: input.height ?? null,
            durationMs: null,
            originalFilename: input.filename ?? null,
            createdAt: new Date().toISOString(),
          } as unknown as Asset & { bytes: Uint8Array };
          assets.set(id, asset);
          return asset;
        },
        get: async (id: string) => {
          const a = assets.get(id);
          if (!a) throw new Error("not found");
          return a;
        },
      },
    },
  } as unknown as StudioApi;
  return {
    api,
    assets,
    items,
    published,
    calls,
    failItemsAfter: (k: number | null) => {
      failItemAfter = k;
    },
  };
}

function job(over: { signal?: AbortSignal } = {}) {
  const progress: { value: number; message?: string | undefined }[] = [];
  return {
    progress,
    ctx: {
      jobId: "job-1",
      signal: over.signal ?? new AbortController().signal,
      progress: (value: number, message?: string) => progress.push({ value, message }),
    },
  };
}

const payload = InstagramImportPayload.parse({ socialAccountId: ACCOUNT });

describe("instagram.import_history (worker)", () => {
  it("reads every page, brings pictures, carousel items, Reels and their covers over, oldest first", async () => {
    const { env, cdn, add } = graph();
    // 60 single images: more than one Graph page (50 per page).
    for (let i = 0; i < 60; i++) {
      add({
        id: `1790000000000${String(i).padStart(3, "0")}`,
        caption: `Post ${i}`,
        at: T0 + i * DAY,
        mediaType: "IMAGE",
        mediaUrl: cdn(`img-${i}.jpg`, await jpeg(12, 15)),
      });
    }
    // A carousel: a PNG (converted to JPEG) and a video item with its cover.
    add({
      id: "17900000000001000",
      caption: "Akor kâğıdı\n#gitar",
      at: T0 + 70 * DAY,
      mediaType: "CAROUSEL_ALBUM",
      mediaUrl: null,
      children: [
        { id: "c1", mediaType: "IMAGE", mediaUrl: cdn("c1.png", await png(10, 10), "image/png") },
        {
          id: "c2",
          mediaType: "VIDEO",
          mediaUrl: cdn("c2.mp4", MP4, "video/mp4"),
          thumbnailUrl: cdn("c2.jpg", await jpeg(10, 10)),
        },
      ],
    });
    // A Reel, and a Reel whose files Meta withholds altogether (skipped, reported).
    add({
      id: "17900000000002000",
      caption: "Ton değiştirme",
      at: T0 + 71 * DAY,
      mediaType: "VIDEO",
      productType: "REELS",
      mediaUrl: cdn("r.mp4", MP4, "video/mp4"),
      thumbnailUrl: cdn("r.jpg", await jpeg(9, 16)),
    });
    add({
      id: "17900000000003000",
      caption: "Telifli müzik",
      at: T0 + 72 * DAY,
      mediaType: "VIDEO",
      productType: "REELS",
      mediaUrl: null,
      thumbnailUrl: null,
    });

    const studio = fakeApi();
    const { ctx, progress } = job();
    const out: InstagramImportOutput = await runInstagramImport(
      {
        api: studio.api,
        logger: silentLogger,
        publisherFetch: env.fake.fetch,
        sleep: async () => {},
      },
      payload,
      ctx,
    );

    expect(out).toMatchObject({
      socialAccountId: ACCOUNT,
      handle: "@gituar",
      found: 63,
      imported: 62,
      alreadyInStudio: 0,
      skipped: 1,
      videosWithoutFile: 0,
      summary: "62 paylaşım çekildi, 1 atlandı",
    });
    expect(out.skippedItems).toEqual([
      expect.objectContaining({
        mediaId: "17900000000003000",
        reason: expect.stringContaining("Instagram"),
      }),
    ]);
    // Paging: two pages of /media with the history fields.
    const lists = env.fake.routeCalls("ig.media.list");
    expect(lists).toHaveLength(2);
    expect(lists[0]?.query.fields).toContain("children{id,media_type,media_url,thumbnail_url}");
    expect(lists[1]?.query.after).toBeTruthy();

    // Oldest first, with the original time and the caption.
    const order = [...studio.items.keys()];
    expect(order[0]).toBe("1790000000000000");
    expect(order.at(-1)).toBe("17900000000002000");
    const first = studio.items.get("1790000000000000");
    expect(first).toMatchObject({
      mediaType: "IMAGE",
      productType: "FEED",
      caption: "Post 0",
      timestamp: new Date(T0).toISOString(),
      permalink: "https://www.instagram.com/p/HIST1790000000000000/",
      jobId: "job-1",
    });
    expect(first?.slides).toEqual([{ imageAssetId: expect.any(String), width: 12, height: 15 }]);

    const carousel = studio.items.get("17900000000001000");
    expect(carousel?.mediaType).toBe("CAROUSEL_ALBUM");
    expect(carousel?.slides).toHaveLength(2);
    const png0 = studio.assets.get(carousel?.slides[0]?.imageAssetId as string);
    expect(png0?.mimeType).toBe("image/jpeg");
    expect(png0?.originalFilename).toBe("instagram-17900000000001000-1.jpg");
    const video = studio.assets.get(carousel?.slides[1]?.videoAssetId as string);
    expect(video?.kind).toBe("video");
    expect(video?.originalFilename).toBe("instagram-17900000000001000-2-video.mp4");

    const reel = studio.items.get("17900000000002000");
    expect(reel?.productType).toBe("REELS");
    expect(reel?.slides).toEqual([
      { imageAssetId: expect.any(String), width: 9, height: 16, videoAssetId: expect.any(String) },
    ]);

    // Turkish progress, ending on the summary.
    expect(progress.some((p) => p.message === "63 paylaşım bulundu")).toBe(true);
    expect(progress.some((p) => p.message === "1/63 paylaşım çekiliyor")).toBe(true);
    expect(progress.at(-1)).toEqual({ value: 1, message: "62 paylaşım çekildi, 1 atlandı" });

    // A second run imports nothing new and downloads nothing.
    const downloads = env.fake.cdnRequests.length;
    const again = await runInstagramImport(
      {
        api: studio.api,
        logger: silentLogger,
        publisherFetch: env.fake.fetch,
        sleep: async () => {},
      },
      payload,
      job().ctx,
    );
    expect(again).toMatchObject({ found: 63, imported: 0, alreadyInStudio: 62, skipped: 1 });
    expect(env.fake.cdnRequests.length).toBe(downloads);

    // A new post on Instagram, and one Studio published itself: only the new one comes in.
    add({
      id: "17900000000004000",
      caption: "Yeni",
      at: T0 + 80 * DAY,
      mediaType: "IMAGE",
      mediaUrl: cdn("n.jpg", await jpeg(8, 8)),
    });
    add({
      id: "17900000000005000",
      caption: "Studio'dan",
      at: T0 + 81 * DAY,
      mediaType: "IMAGE",
      mediaUrl: cdn("s.jpg", await jpeg(8, 8)),
    });
    studio.published.add("17900000000005000");
    const third = await runInstagramImport(
      {
        api: studio.api,
        logger: silentLogger,
        publisherFetch: env.fake.fetch,
        sleep: async () => {},
      },
      payload,
      job().ctx,
    );
    expect(third).toMatchObject({ found: 65, imported: 1, alreadyInStudio: 63, skipped: 1 });
    expect(studio.items.has("17900000000005000")).toBe(false);
  });

  it("resumes after an interruption: committed posts are skipped, uploaded files reused", async () => {
    const { env, cdn, add } = graph();
    for (let i = 0; i < 5; i++) {
      add({
        id: `1791000000000000${i}`,
        caption: `P${i}`,
        at: T0 + i * DAY,
        mediaType: "IMAGE",
        mediaUrl: cdn(`p${i}.jpg`, await jpeg(10, 10)),
      });
    }
    const studio = fakeApi();
    // The Mac goes away while the third post is being written (its picture is uploaded).
    studio.failItemsAfter(2);
    const deps = {
      api: studio.api,
      logger: silentLogger,
      publisherFetch: env.fake.fetch,
      sleep: async () => {},
    };
    await expect(runInstagramImport(deps, payload, job().ctx)).rejects.toThrow(/connection reset/);
    expect(studio.items.size).toBe(2);
    expect(studio.calls.uploads).toBe(3);

    studio.failItemsAfter(null);
    const downloads = env.fake.cdnRequests.length;
    const out = await runInstagramImport(deps, payload, job().ctx);
    expect(out).toMatchObject({ found: 5, imported: 3, alreadyInStudio: 2, skipped: 0 });
    // The third picture was not downloaded or uploaded again.
    expect(studio.calls.uploads).toBe(5);
    expect(env.fake.cdnRequests.length).toBe(downloads + 2);
    expect(studio.items.get("17910000000000002")?.slides[0]?.imageAssetId).toBe("asset-3");
  });

  it("keeps only the cover of a video above the limit, and refreshes an expired CDN link", async () => {
    const { env, cdn, add } = graph();
    add({
      id: "17920000000000001",
      caption: "Uzun video",
      at: T0,
      mediaType: "VIDEO",
      productType: "REELS",
      mediaUrl: cdn("big.mp4", new Uint8Array(4096), "video/mp4"),
      thumbnailUrl: cdn("big.jpg", await jpeg(9, 16)),
    });
    // The listed link is stale (403 on the CDN); reading the media again gives a working one.
    const fresh = cdn("fresh.jpg", await jpeg(10, 10));
    const media = add({
      id: "17920000000000002",
      caption: "Eski link",
      at: T0 + DAY,
      mediaType: "IMAGE",
      mediaUrl: `${FAKE_IG_CDN}/expired.jpg`,
    });
    const realFetch = env.fake.fetch;
    let listed = false;
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes(`/${IG}/media`)) listed = true;
      // After the list was read, Meta's node read hands out the fresh link.
      if (listed && url.includes("/17920000000000002?")) media.mediaUrl = fresh;
      if (url === `${FAKE_IG_CDN}/expired.jpg`) return new Response("", { status: 403 });
      return realFetch(input, init);
    }) as typeof globalThis.fetch;

    const studio = fakeApi();
    const out = await runInstagramImport(
      {
        api: studio.api,
        logger: silentLogger,
        publisherFetch: fetch,
        sleep: async () => {},
        maxVideoBytes: 1024,
      },
      payload,
      job().ctx,
    );
    expect(out).toMatchObject({ imported: 2, skipped: 0, videosWithoutFile: 1 });
    expect(out.summary).toBe("2 paylaşım çekildi, 1 videonun yalnızca kapağı alındı");
    const reel = studio.items.get("17920000000000001");
    expect(reel?.slides).toEqual([
      { imageAssetId: expect.any(String), width: 9, height: 16, videoAssetId: null },
    ]);
    expect(reel?.note).toContain("yalnızca kapağı alındı");
    expect(studio.items.get("17920000000000002")?.slides).toHaveLength(1);
    // The stale link was refreshed by reading the media again.
    expect(env.fake.calls.filter((c) => c.path === "/17920000000000002")).toHaveLength(1);
    expect(env.fake.cdnRequests).toContain(fresh);
  });

  it("waits out Meta's rate limit, and stops with a Turkish message on a broken token", async () => {
    const { env, cdn, add } = graph();
    add({
      id: "17930000000000001",
      caption: "A",
      at: T0,
      mediaType: "IMAGE",
      mediaUrl: cdn("a.jpg", await jpeg(8, 8)),
    });
    // Code 4 with Meta's estimate of 20 minutes: too long to wait inline.
    env.fake.failNext("ig.media.list", {
      code: 4,
      message: "(#4) Application request limit reached",
      headers: {
        "x-business-use-case-usage": JSON.stringify({
          [IG]: [{ type: "instagram", estimated_time_to_regain_access: 20 }],
        }),
      },
    });
    const waits: number[] = [];
    const studio = fakeApi();
    const { ctx, progress } = job();
    const out = await runInstagramImport(
      {
        api: studio.api,
        logger: silentLogger,
        publisherFetch: env.fake.fetch,
        sleep: async (ms) => {
          waits.push(ms);
        },
      },
      payload,
      ctx,
    );
    expect(out.imported).toBe(1);
    expect(waits).toContain(20 * 60_000);
    expect(
      progress.some((p) => p.message === "Meta istek sınırına ulaşıldı; 20 dakika bekleniyor"),
    ).toBe(true);

    // An expired token: the job fails, saying to reconnect.
    env.fake.expireToken(PAGE_TOKEN);
    await expect(
      runInstagramImport(
        {
          api: fakeApi().api,
          logger: silentLogger,
          publisherFetch: env.fake.fetch,
          sleep: async () => {},
        },
        payload,
        job().ctx,
      ),
    ).rejects.toThrow(/yeniden bağlayın/);
  });

  it("I2: the statistics sync reads the imported posts' media like Studio's own", async () => {
    const { env, cdn, add } = graph();
    add({
      id: "17940000000000001",
      caption: "A",
      at: T0,
      mediaType: "IMAGE",
      mediaUrl: cdn("a.jpg", await jpeg(8, 8)),
    });
    env.fake.likes.set("17940000000000001", 41);
    env.fake.insights.set("17940000000000001", {
      reach: 900,
      saved: 12,
      shares: 3,
      views: 1500,
      total_interactions: 60,
    });
    const studio = fakeApi();
    await runInstagramImport(
      {
        api: studio.api,
        logger: silentLogger,
        publisherFetch: env.fake.fetch,
        sleep: async () => {},
      },
      payload,
      job().ctx,
    );
    const item = studio.items.get("17940000000000001");
    expect(item).toBeTruthy();

    // The API hands the imported post out as an insights target (see apps/api's test).
    const reports: unknown[] = [];
    const engagementApi = {
      baseUrl: "http://api.test",
      downloadAsset: async () => {
        throw new Error("unused");
      },
      client: {
        workerEngagement: {
          targets: async () => ({
            accounts: [
              {
                socialAccountId: ACCOUNT,
                brandId: BRAND,
                platform: "instagram",
                externalId: IG,
                handle: "@gituar",
                accessToken: PAGE_TOKEN,
                followersDue: false,
              },
            ],
            posts: [
              {
                scheduleId: "s-17940000000000001",
                contentId: "c-17940000000000001",
                brandId: BRAND,
                socialAccountId: ACCOUNT,
                platform: "instagram",
                externalPostId: item?.mediaId,
                contentType: "post",
                publishedAt: item?.timestamp,
                commentCount: null,
                missCount: 0,
              },
            ],
            actions: [],
          }),
          reportInsights: async (input: unknown) => {
            reports.push(input);
            return { posts: 1, snapshots: 1 };
          },
        },
      },
    } as unknown as StudioApi;
    await runInsightsSync(
      { api: engagementApi, logger: silentLogger, publisherFetch: env.fake.fetch },
      {},
      { signal: new AbortController().signal, progress: () => {} },
    );
    expect(reports[0]).toMatchObject({
      posts: [
        {
          scheduleId: "s-17940000000000001",
          status: "ok",
          metrics: expect.objectContaining({ likes: 41, reach: 900, saves: 12 }),
        },
      ],
    });
  });
});
