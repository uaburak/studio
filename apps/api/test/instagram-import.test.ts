/**
 * Faz I1–I2 on the API: the Instagram history import is queued right after an Instagram account
 * is connected (and from "Geçmiş paylaşımları çek", one at a time per account); the worker's
 * context / check / items; an imported media becomes a published post with a version of its
 * pictures and a published schedule carrying the media id, exactly once; posts Studio published
 * itself count as known; and the statistics sync picks the imported posts up.
 */
import { env } from "cloudflare:workers";
import {
  Content,
  ContentVersion,
  type InstagramImportStart,
  InstagramImportStatus,
  type Job,
  type Schedule,
  WorkerEngagementTargets,
  WorkerInstagramImportContext,
  WorkerInstagramImportItemResult,
  type WorkerInstagramImportKnown,
} from "@studio/contract";
import { and, eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/client.ts";
import { instagramImports, jobs, postInsights } from "../src/db/schema.ts";
import { api, BASE, createAccount, createBrand, localFetch, uniq } from "./helpers.ts";
import { solidPng, uploadFile } from "./lifecycle-helpers.ts";

const AUTH = () => ({ Authorization: `Bearer ${env.WORKER_TOKEN}` });

async function worker<T>(method: string, path: string, body?: unknown) {
  const res = await localFetch(`${BASE}${path}`, {
    method,
    headers: { ...AUTH(), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as T };
}

/** An Instagram account connected the way the Mac does it (metadata, then the token). */
async function connectInstagram(brandId: string) {
  const externalId = `1784${Math.floor(Math.random() * 1e11)}`;
  const account = await createAccount(brandId, {
    platform: "instagram",
    handle: "@gituar",
    externalId,
  });
  const token = `EAAtoken${uniq("x")}`;
  const res = await api("PUT", `/api/social-accounts/${account.id}/token`, {
    accessToken: token,
    externalId,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return { ...account, externalId, token };
}

async function importJobs(accountId: string): Promise<Job[]> {
  const rows = await createDb(env.DB)
    .select()
    .from(jobs)
    .where(eq(jobs.type, "instagram.import_history"));
  return rows
    .filter((j) => (j.payload as { socialAccountId?: string }).socialAccountId === accountId)
    .map((j) => ({ ...j }) as unknown as Job);
}

async function picture(brandId: string, mediaId: string, n = 1) {
  return uploadFile(brandId, await solidPng(8, 10), "image/png", `instagram-${mediaId}-${n}.jpg`);
}

describe("Instagram history import (Faz I1–I2)", () => {
  it("is queued right after an Instagram account is connected, one at a time", async () => {
    const brand = await createBrand();
    const account = await connectInstagram(brand.id);
    const queued = await importJobs(account.id);
    expect(queued).toHaveLength(1);
    expect(queued[0]?.status).toBe("queued");
    expect(queued[0]?.brandId).toBe(brand.id);
    expect(queued[0]?.payload).toMatchObject({ socialAccountId: account.id, reason: "connect" });

    // Connecting again while it waits does not queue a second one; neither does the button.
    await api("PUT", `/api/social-accounts/${account.id}/token`, { accessToken: account.token });
    const again = await api<InstagramImportStart>(
      "POST",
      `/api/social-accounts/${account.id}/instagram-import`,
    );
    expect(again.status).toBe(202);
    expect(again.body).toEqual({ jobId: queued[0]?.id, created: false });
    expect(await importJobs(account.id)).toHaveLength(1);

    // Once it ended, the button queues a new one.
    await createDb(env.DB)
      .update(jobs)
      .set({ status: "succeeded" })
      .where(eq(jobs.id, queued[0]?.id as string));
    const fresh = await api<InstagramImportStart>(
      "POST",
      `/api/social-accounts/${account.id}/instagram-import`,
    );
    expect(fresh.body.created).toBe(true);
    expect(fresh.body.jobId).not.toBe(queued[0]?.id);
  });

  it("is queued when Meta login connects an Instagram account (discover with autoConnect)", async () => {
    const brand = await createBrand();
    const igUserId = `1784${Math.floor(Math.random() * 1e11)}`;
    const pageId = `${Math.floor(Math.random() * 1e14)}`;
    const graph = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.includes("/me/accounts")) return new Response("{}", { status: 404 });
      return Response.json({
        data: [
          {
            id: pageId,
            name: "Gituar",
            access_token: `EAApage${uniq("p")}`,
            tasks: ["CREATE_CONTENT", "MANAGE"],
            instagram_business_account: { id: igUserId, username: "gituar" },
          },
        ],
      });
    });
    try {
      const res = await api<{ connectedAccounts: { id: string; platform: string }[] }>(
        "POST",
        "/api/social-accounts/meta/discover",
        {
          brandId: brand.id,
          userAccessToken: `EAAuser${uniq("u")}`,
          userTokenExpiresAt: null,
          autoConnect: true,
        },
      );
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const ig = res.body.connectedAccounts.find((a) => a.platform === "instagram");
      const fb = res.body.connectedAccounts.find((a) => a.platform === "facebook");
      expect(ig).toBeTruthy();
      const queued = await importJobs(ig?.id as string);
      expect(queued).toHaveLength(1);
      expect(queued[0]?.payload).toMatchObject({ reason: "connect" });
      expect(await importJobs(fb?.id as string)).toHaveLength(0);
    } finally {
      graph.mockRestore();
    }
  });

  it("is not queued for other platforms and refused for them by the button", async () => {
    const brand = await createBrand();
    const fb = await createAccount(brand.id, {
      platform: "facebook",
      handle: "Gituar",
      externalId: `${Math.floor(Math.random() * 1e12)}`,
    });
    await api("PUT", `/api/social-accounts/${fb.id}/token`, { accessToken: `EAA${uniq("f")}` });
    expect(await importJobs(fb.id)).toHaveLength(0);
    const res = await api("POST", `/api/social-accounts/${fb.id}/instagram-import`);
    expect(res.status).toBe(409);
    // Only the API creates the job.
    const direct = await api("POST", "/api/jobs", {
      type: "instagram.import_history",
      brandId: brand.id,
      payload: { socialAccountId: fb.id },
    });
    expect(direct.status).toBe(400);
  });

  it("hands the worker the account, writes each media once as a published post, and the statistics sync reads them", async () => {
    const brand = await createBrand();
    const account = await connectInstagram(brand.id);
    const path = `/api/worker/instagram-import/${account.id}`;

    // The worker token is required.
    const anon = await localFetch(`${BASE}${path}`, { headers: { authorization: "Bearer nope" } });
    expect(anon.status).toBe(401);

    const ctx = await worker<WorkerInstagramImportContext>("GET", path);
    expect(ctx.status).toBe(200);
    expect(WorkerInstagramImportContext.parse(ctx.body)).toMatchObject({
      socialAccountId: account.id,
      brandId: brand.id,
      igUserId: account.externalId,
      handle: "@gituar",
      accessToken: account.token,
    });

    // An interrupted run uploaded the first picture of m1 already: the check hands it back.
    const base = `179${Math.floor(Math.random() * 1e10)}`;
    const [m1, m2, m3] = [`${base}01`, `${base}02`, `${base}03`] as [string, string, string];
    const p1 = await picture(brand.id, m1);
    const check = await worker<WorkerInstagramImportKnown>("POST", `${path}/check`, {
      mediaIds: [m1, m2, m3],
    });
    expect(check.status).toBe(200);
    expect(check.body.known).toEqual([]);
    expect(check.body.uploaded).toEqual([{ filename: `instagram-${m1}-1.jpg`, assetId: p1.id }]);

    // m1: one picture.
    const ts1 = "2024-03-12T09:30:00.000Z";
    const item1 = {
      jobId: "job-1",
      mediaId: m1,
      mediaType: "IMAGE",
      productType: "FEED",
      caption: "Bu haftanın şarkısı: Yağmur\n\n#gitar #akor",
      permalink: `https://www.instagram.com/p/${m1}/`,
      timestamp: ts1,
      slides: [{ imageAssetId: p1.id, width: 1080, height: 1350 }],
    };
    const r1 = await worker<{ status: string; contentId: string; scheduleId: string }>(
      "POST",
      `${path}/items`,
      item1,
    );
    expect(r1.status, JSON.stringify(r1.body)).toBe(200);
    expect(WorkerInstagramImportItemResult.parse(r1.body).status).toBe("imported");

    const content = Content.parse((await api("GET", `/api/contents/${r1.body.contentId}`)).body);
    expect(content).toMatchObject({
      brandId: brand.id,
      type: "post",
      status: "published",
      title: "Bu haftanın şarkısı: Yağmur",
      caption: item1.caption,
      targetPlatforms: ["instagram"],
    });
    expect(content.currentVersion?.version).toBe(1);
    expect(content.approval?.versionId).toBe(content.currentVersion?.id);

    const version = ContentVersion.parse(
      (await api("GET", `/api/contents/${content.id}/versions/1`)).body,
    );
    expect(version.origin).toBe("manual_edit");
    expect(version.note).toContain("Instagram'dan çekildi (@gituar");
    expect(version.slides).toHaveLength(1);
    expect(version.slides[0]).toMatchObject({ width: 1080, height: 1350, renderedAssetId: p1.id });
    expect(version.slides[0]?.html).toContain(`src="/media/${p1.id}.jpg"`);
    expect(version.slides[0]?.html).toContain(
      `<meta name="studio:instagram-media" content="${m1}">`,
    );

    const schedules = (
      await api<{ items: Schedule[] }>("GET", `/api/schedules?contentId=${content.id}`)
    ).body.items;
    expect(schedules).toHaveLength(1);
    expect(schedules[0]).toMatchObject({
      id: r1.body.scheduleId,
      platform: "instagram",
      socialAccountId: account.id,
      status: "published",
      permalink: item1.permalink,
      scheduledAt: ts1,
    });

    // The same media again (a resumed or second import) writes nothing.
    const dup = await worker<{ status: string }>("POST", `${path}/items`, item1);
    expect(dup.body).toEqual({ status: "duplicate", contentId: null, scheduleId: null });

    // m2: a carousel (one item a video with its cover); m3: a Reel with its video.
    const c1 = await picture(brand.id, m2, 1);
    const c2 = await picture(brand.id, m2, 2);
    const video = await uploadFile(
      brand.id,
      new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]),
      "video/mp4",
      `instagram-${m2}-2-video.mp4`,
    );
    const r2 = await worker<{ status: string; contentId: string }>("POST", `${path}/items`, {
      mediaId: m2,
      mediaType: "CAROUSEL_ALBUM",
      productType: "FEED",
      caption: "",
      permalink: null,
      timestamp: "2024-03-14T18:00:00.000Z",
      slides: [
        { imageAssetId: c1.id, width: 1080, height: 1080 },
        { imageAssetId: c2.id, width: 1080, height: 1080, videoAssetId: video.id },
      ],
    });
    expect(r2.body.status).toBe("imported");
    const carousel = Content.parse((await api("GET", `/api/contents/${r2.body.contentId}`)).body);
    expect(carousel.type).toBe("carousel");
    expect(carousel.title).toBe("Instagram · 14 Mart 2024");

    const cover = await picture(brand.id, m3, 1);
    const reelVideo = await uploadFile(
      brand.id,
      new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]),
      "video/mp4",
      `instagram-${m3}-1-video.mp4`,
    );
    const r3 = await worker<{ status: string; contentId: string }>("POST", `${path}/items`, {
      mediaId: m3,
      mediaType: "VIDEO",
      productType: "REELS",
      caption: "Ton değiştirme",
      permalink: `https://www.instagram.com/reel/${m3}/`,
      timestamp: "2024-03-16T18:00:00.000Z",
      slides: [{ imageAssetId: cover.id, width: 1080, height: 1920, videoAssetId: reelVideo.id }],
    });
    expect(r3.body.status).toBe("imported");
    const reel = ContentVersion.parse(
      (await api("GET", `/api/contents/${r3.body.contentId}/versions/1`)).body,
    );
    expect(reel.slides[0]?.html).toContain('data-reel="1"');
    expect(reel.slides[0]?.html).toContain(`data-video-asset-id="${reelVideo.id}"`);
    expect(reel.slides[0]?.html).toContain(`data-cover-asset-id="${cover.id}"`);
    expect(Content.parse((await api("GET", `/api/contents/${r3.body.contentId}`)).body).type).toBe(
      "reel",
    );

    // Now all three are known; a media Studio published itself is known by its schedule too.
    const db = createDb(env.DB);
    await db
      .delete(instagramImports)
      .where(
        and(eq(instagramImports.socialAccountId, account.id), eq(instagramImports.mediaId, m1)),
      );
    const known = await worker<WorkerInstagramImportKnown>("POST", `${path}/check`, {
      mediaIds: [m1, m2, m3, "999"],
    });
    expect(known.body.known.sort()).toEqual([m1, m2, m3].sort());
    expect(known.body.uploaded).toEqual([]);

    // I2: the statistics rows exist and the past posts are due now (not ahead of fresh posts).
    const rows = await db.select().from(postInsights).where(eq(postInsights.brandId, brand.id));
    expect(rows).toHaveLength(3);
    for (const r of rows) {
      expect(r.status).toBe("pending");
      expect(r.nextSyncAt?.getTime()).toBeGreaterThan(Date.now() - 60_000);
    }
    const targets = await worker<WorkerEngagementTargets>(
      "GET",
      `/api/worker/engagement/targets?kind=insights&brandId=${brand.id}&limit=150`,
    );
    const t = WorkerEngagementTargets.parse(targets.body);
    expect(t.posts.map((p) => p.externalPostId).sort()).toEqual([m1, m2, m3].sort());
    expect(t.posts.find((p) => p.externalPostId === m3)?.contentType).toBe("reel");
    expect(t.accounts.map((a) => a.socialAccountId)).toContain(account.id);
    // The existing per-sync limit applies.
    const limited = await worker<WorkerEngagementTargets>(
      "GET",
      `/api/worker/engagement/targets?kind=insights&brandId=${brand.id}&limit=2`,
    );
    expect(limited.body.posts).toHaveLength(2);

    // The status the Mac's account row and the manager read.
    const status = InstagramImportStatus.parse(
      (await api("GET", `/api/social-accounts/${account.id}/instagram-import`)).body,
    );
    expect(status.importedCount).toBe(2); // m1's ledger row was removed above
    expect(status.jobStatus).toBe("queued");
    expect(status.message).toBe("Sırada bekliyor");
  });

  it("refuses files of another brand and slides of an unknown asset", async () => {
    const brand = await createBrand();
    const other = await createBrand();
    const account = await connectInstagram(brand.id);
    const foreign = await picture(other.id, "1");
    const res = await worker("POST", `/api/worker/instagram-import/${account.id}/items`, {
      mediaId: "17900000000000001",
      mediaType: "IMAGE",
      productType: "FEED",
      caption: "",
      permalink: null,
      timestamp: "2024-01-01T10:00:00.000Z",
      slides: [{ imageAssetId: foreign.id, width: 1080, height: 1080 }],
    });
    expect(res.status).toBe(400);
    const missing = await worker("POST", `/api/worker/instagram-import/${account.id}/items`, {
      mediaId: "17900000000000002",
      mediaType: "IMAGE",
      productType: "FEED",
      caption: "",
      permalink: null,
      timestamp: "2024-01-01T10:00:00.000Z",
      slides: [{ imageAssetId: "no-such-asset", width: 1080, height: 1080 }],
    });
    expect(missing.status).toBe(404);
    expect(
      (
        await createDb(env.DB)
          .select()
          .from(instagramImports)
          .where(eq(instagramImports.brandId, brand.id))
      ).length,
    ).toBe(0);
  });
});
