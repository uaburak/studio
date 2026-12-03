import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import type { Asset, Content, ContentVersion, Schedule, SocialAccount } from "@studio/contract";
import { createFakeEnv, FakeClock, type FakeEnvOptions } from "@studio/publishers/testing";
import { expect } from "vitest";
import type { PublisherDeps } from "../../src/publisher/driver.ts";
import type { Publisher } from "../../src/publisher/object.ts";
import { bearer, CLOUD_BASE, call, publicPeer, signedIn } from "../cloud/cloud-helpers.ts";
import { solidPng } from "../lifecycle-helpers.ts";

/*
 * Cloud mode with the API publishing itself (the `cloud-direct` Vitest project:
 * STUDIO_DIRECT_PUBLISH=1). The Publisher object gets a fake Graph API, a fake LinkedIn and a fake
 * clock; no worker is ever connected ("the Mac is off"). Real platforms are never reached.
 */

// Shaped like Meta tokens.
export const USER_TOKEN = `EAAuser${"A".repeat(40)}`;
export const PAGE_TOKEN = `EAApage${"B".repeat(40)}`;
export const IG = "17841400000000001";
export const PAGE = "100200300400500";
export const LINKEDIN_URN = "urn:li:person:abc123";
export const LINKEDIN_TOKEN = "AQXlinkedin-token-0123456789";
export const HOUR = 3600_000;
export const MIN = 60_000;

export const publisherStub = () => env.PUBLISHER.getByName("main");

export interface Harness extends ReturnType<typeof createFakeEnv> {
  deps: PublisherDeps;
  hooks: { beforePersist?: (info: { scheduleId: string; status: string }) => void };
  /** Calls the publisher made to the (fake) separate cloud publisher. */
  cloudCalls: { method: string; path: string }[];
  /** The fake cloud publisher's answers, by order id. */
  cloudOrders: Map<string, { cancel: number; order?: unknown }>;
}

/**
 * Points the Publisher object at fakes (fresh per test) and clears its alarm. The clock starts at
 * the real time (the routes check "in the future" against it) and only moves forward.
 */
export async function setup(options: FakeEnvOptions = {}): Promise<Harness> {
  const clock = new FakeClock(Date.now());
  const fakeEnv = createFakeEnv({ ...options, clock });
  fakeEnv.fake.addUserToken(USER_TOKEN);
  fakeEnv.fake.addPage(PAGE, PAGE_TOKEN, { igUserId: IG, name: "Gituar" });
  const cloudCalls: Harness["cloudCalls"] = [];
  const cloudOrders: Harness["cloudOrders"] = new Map();
  const hooks: Harness["hooks"] = {};
  const cloudFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const method = init?.method ?? "GET";
    cloudCalls.push({ method, path: url.pathname });
    const m = /^\/v1\/orders\/([^/]+)(\/cancel)?$/.exec(url.pathname);
    const known = m ? cloudOrders.get(decodeURIComponent(m[1] ?? "")) : undefined;
    if (!m || !known) return Response.json({ error: { code: "not_found" } }, { status: 404 });
    if (m[2]) return new Response(null, { status: known.cancel });
    return Response.json(known.order ?? {});
  };
  const deps: PublisherDeps = {
    clock,
    publisher: fakeEnv.publisher,
    fetch: cloudFetch,
    beforePersist: (info) => hooks.beforePersist?.(info),
  };
  await runInDurableObject(publisherStub(), async (instance: Publisher, state) => {
    instance.deps = deps;
    await state.storage.deleteAlarm();
  });
  return { ...fakeEnv, deps, hooks, cloudCalls, cloudOrders };
}

/** One round of the Publisher object (what its alarm does). */
export async function round(): Promise<void> {
  await publisherStub().runNow();
}

/** Rounds until the publisher has nothing due within `horizonMs`, moving the clock to each alarm. */
export async function runUntilIdle(h: Harness, horizonMs = 6 * HOUR, maxRounds = 60) {
  for (let i = 0; i < maxRounds; i++) {
    await round();
    const next = await publisherStub().alarmAt();
    if (next === null || next > h.clock.now() + horizonMs) return;
    h.clock.t = Math.max(h.clock.t, next);
  }
  throw new Error("runUntilIdle: too many rounds");
}

export async function scheduleRow(id: string) {
  const row = await env.DB.prepare(
    `select status, delivery, cloud_synced_at, publisher, last_error, permalink, external_post_id,
       publish_media, publish_lease, cloud_check_after, published_at, scheduled_at
     from schedules where id = ?`,
  )
    .bind(id)
    .first<{
      status: string;
      delivery: string | null;
      cloud_synced_at: number | null;
      publisher: string | null;
      last_error: string | null;
      permalink: string | null;
      external_post_id: string | null;
      publish_media: string | null;
      publish_lease: string | null;
      cloud_check_after: number | null;
      published_at: number | null;
      scheduled_at: number;
    }>();
  if (!row) throw new Error(`no schedule ${id}`);
  return row;
}

export async function owner() {
  const session = await signedIn("owner");
  return { ...session, o: bearer(session.token) };
}

export async function uploadPng(
  token: string,
  brandId: string,
  width: number,
  height: number,
): Promise<Asset> {
  const form = new FormData();
  form.set("brandId", brandId);
  form.set("source", "generated");
  form.set("file", new File([await solidPng(width, height)], "slide.png", { type: "image/png" }));
  const res = await exports.default.fetch(`${CLOUD_BASE}/api/assets`, {
    method: "POST",
    headers: { ...publicPeer(), ...bearer(token) },
    body: form,
  });
  const body = (await res.json()) as Asset;
  expect(res.status, JSON.stringify(body)).toBe(201);
  // The editor records a render's size with it.
  await env.DB.prepare("update assets set width = ?, height = ? where id = ?")
    .bind(width, height, body.id)
    .run();
  return body;
}

export interface PostOptions {
  platform?: "instagram" | "facebook" | "linkedin";
  type?: "post" | "carousel" | "story" | "reel";
  slides?: number;
  caption?: string;
  /** Slide size in px; renders are twice as large (the post editor's 2x canvas). */
  width?: number;
  height?: number;
  /** No renders (what only the Mac makes). */
  noRenders?: boolean;
}

let accountSeq = 0;

/**
 * An approved post with rendered slides and a connected account of its brand. Every post gets its
 * own platform account (registered in the fakes), so counts per account are per test.
 */
export async function approvedPost(token: string, h: Harness, opts: PostOptions = {}) {
  const o = bearer(token);
  const platform = opts.platform ?? "instagram";
  const width = opts.width ?? 540;
  const height = opts.height ?? 675;
  const seq = `${Date.now() % 1_000_000}${accountSeq++}`;
  const pageId = `1002003${seq}`;
  const igUserId = `1784140${seq}`;
  const pageToken = `EAApage${seq}${"B".repeat(30)}`;
  const linkedinUrn = `urn:li:person:p${seq}`;
  if (platform !== "linkedin") h.fake.addPage(pageId, pageToken, { igUserId });
  const externalId =
    platform === "instagram" ? igUserId : platform === "facebook" ? pageId : linkedinUrn;
  const accessToken =
    platform === "instagram" ? USER_TOKEN : platform === "facebook" ? pageToken : LINKEDIN_TOKEN;
  const brand = await call<{ id: string }>("POST", "/api/brands", o, {
    name: "Doğrudan Yayın",
    slug: `dogrudan-${crypto.randomUUID().slice(0, 8)}`,
  });
  expect(brand.status, JSON.stringify(brand.body)).toBe(201);
  const content = await call<Content>("POST", "/api/contents", o, {
    brandId: brand.body.id,
    type: opts.type ?? "post",
    title: "Hasat zamanı",
    targetPlatforms: [platform],
    ...(opts.caption !== undefined ? { caption: opts.caption } : { caption: "Tarladan selam 🌾" }),
  });
  expect(content.status, JSON.stringify(content.body)).toBe(201);
  const count = opts.slides ?? 1;
  const renders: string[] = [];
  for (let i = 0; i < count && !opts.noRenders; i++) {
    renders.push((await uploadPng(token, brand.body.id, width * 2, height * 2)).id);
  }
  const version = await call<ContentVersion>(
    "POST",
    `/api/contents/${content.body.id}/versions`,
    o,
    {
      origin: "generated",
      slides: Array.from({ length: count }, (_, i) => ({
        html: `<html><body>slayt ${i + 1}</body></html>`,
        width,
        height,
      })),
      ...(renders.length ? { renderedAssetIds: renders } : {}),
    },
  );
  expect(version.status, JSON.stringify(version.body)).toBe(201);
  const approved = await call("POST", `/api/contents/${content.body.id}/approve`, o, {
    hash: version.body.contentHash,
    acknowledgeChecks: true,
  });
  expect(approved.status, JSON.stringify(approved.body)).toBe(200);
  const account = await call<SocialAccount>("POST", "/api/social-accounts", o, {
    brandId: brand.body.id,
    platform,
    handle: `@${platform}-${crypto.randomUUID().slice(0, 6)}`,
    externalId,
  });
  expect(account.status, JSON.stringify(account.body)).toBe(201);
  const put = await call("PUT", `/api/social-accounts/${account.body.id}/token`, o, {
    accessToken,
  });
  expect(put.status, JSON.stringify(put.body)).toBe(200);
  return {
    brandId: brand.body.id,
    content: content.body,
    version: version.body,
    account: account.body,
    externalId,
    /** Posts that reached the platform on this account. */
    published: () =>
      platform === "instagram"
        ? h.fake.igPublishedMedia(igUserId).length
        : platform === "facebook"
          ? h.fake.pagePosts(pageId).length
          : h.linkedin.posts.filter((p) => JSON.stringify(p).includes(linkedinUrn)).length,
  };
}

export async function schedulePost(
  token: string,
  contentId: string,
  socialAccountId: string,
  at: number,
): Promise<Schedule> {
  const res = await call<Schedule>("POST", "/api/schedules", bearer(token), {
    contentId,
    socialAccountId,
    scheduledAt: new Date(at).toISOString(),
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}
