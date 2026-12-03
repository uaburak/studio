import { env } from "cloudflare:workers";
import type { Content, ContentVersion, SocialAccount } from "@studio/contract";
import { beforeEach, describe, expect, it } from "vitest";
import { bearer, call } from "../cloud/cloud-helpers.ts";
import {
  approvedPost,
  type Harness,
  HOUR,
  LINKEDIN_TOKEN,
  owner,
  runUntilIdle,
  schedulePost,
  scheduleRow,
  setup,
  USER_TOKEN,
} from "./harness.ts";

/*
 * Her platform türü API'den yayınlanır: Facebook fotoğrafı, Instagram carousel, LinkedIn görseli
 * (bayt R2'den okunup yüklenir), LinkedIn carousel (slaytlardan PDF) ve Instagram Reels (video
 * imzalı adresten akışla çekilir, belleğe alınmaz).
 */

beforeEach(async () => {
  await env.DB.prepare("delete from rate_limits").run();
});

async function publishOnce(h: Harness, opts: Parameters<typeof approvedPost>[2]) {
  const me = await owner();
  const post = await approvedPost(me.token, h, opts);
  const at = Date.now() + HOUR;
  const s = await schedulePost(me.token, post.content.id, post.account.id, at);
  h.clock.t = at + 1_000;
  await runUntilIdle(h);
  return { post, s, row: await scheduleRow(s.id) };
}

describe("every kind goes out from the API", () => {
  it("a Facebook photo", async () => {
    const h = await setup();
    const { post, row } = await publishOnce(h, { platform: "facebook" });
    expect(row.status, row.last_error ?? "").toBe("published");
    expect(post.published()).toBe(1);
    const url = h.fake.routeCalls("fb.photos.create")[0]?.form.url ?? "";
    // Facebook takes PNG: the 2x render is only brought to the slide's size.
    expect(url).toMatch(/\/slide-1\.png$/);
  });

  it("an Instagram carousel", async () => {
    const h = await setup();
    const { post, row } = await publishOnce(h, { type: "carousel", slides: 3 });
    expect(row.status, row.last_error ?? "").toBe("published");
    expect(post.published()).toBe(1);
    const urls = h.fake.routeCalls("ig.media.create").map((c) => c.form.image_url ?? "");
    expect(urls.filter((u) => /slide-[123]\.jpg$/.test(u))).toHaveLength(3);
  });

  it("a LinkedIn picture: the bytes are read from R2 and pushed", async () => {
    const h = await setup();
    const { post, row } = await publishOnce(h, { platform: "linkedin" });
    expect(row.status, row.last_error ?? "").toBe("published");
    expect(post.published()).toBe(1);
    const uploaded = [...h.linkedin.uploadedBytes.values()];
    expect(uploaded).toHaveLength(1);
    // A PNG (LinkedIn takes it), at the slide's own size.
    expect([...(uploaded[0] ?? new Uint8Array()).subarray(1, 4)]).toEqual([0x50, 0x4e, 0x47]);
  });

  it("a LinkedIn carousel: a PDF built from the slides", async () => {
    const h = await setup();
    const { post, row } = await publishOnce(h, {
      platform: "linkedin",
      type: "carousel",
      slides: 3,
    });
    expect(row.status, row.last_error ?? "").toBe("published");
    expect(post.published()).toBe(1);
    const pdf = [...h.linkedin.uploadedBytes.values()][0] ?? new Uint8Array();
    const text = new TextDecoder("latin1").decode(pdf);
    expect(text.startsWith("%PDF-1.4")).toBe(true);
    expect(text).toContain("/Count 3");
    expect(text.match(/\/Filter \/DCTDecode/g)).toHaveLength(3);
    expect(text.trimEnd().endsWith("%%EOF")).toBe(true);
  });
});

/** A rendered Reels video in studio-media (as the Mac's render left it). */
async function storeVideo(brandId: string, bytes = 512 * 1024) {
  const id = crypto.randomUUID();
  const key = `brands/${brandId}/assets/${id}.mp4`;
  const data = new Uint8Array(bytes).map((_, i) => (i * 7) % 251);
  data.set([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d], 0);
  await env.MEDIA.put(key, data, { httpMetadata: { contentType: "video/mp4" } });
  const now = Date.now();
  await env.DB.prepare(
    `insert into assets (id, brand_id, kind, source, object_key, mime_type, bytes, sha256, width,
       height, duration_ms, created_at, updated_at)
     values (?, ?, 'video', 'generated', ?, 'video/mp4', ?, ?, 1080, 1920, 15000, ?, ?)`,
  )
    .bind(id, brandId, key, bytes, "0".repeat(64), now, now)
    .run();
  return { id, key, data };
}

describe("Reels", () => {
  it("Instagram pulls the video from a signed URL that streams it (Range too)", async () => {
    const h = await setup();
    const me = await owner();
    const o = bearer(me.token);
    const brand = await call<{ id: string }>("POST", "/api/brands", o, {
      name: "Reels Markası",
      slug: `reels-${crypto.randomUUID().slice(0, 8)}`,
    });
    const video = await storeVideo(brand.body.id);
    const content = await call<Content>("POST", "/api/contents", o, {
      brandId: brand.body.id,
      type: "reel",
      title: "Hasat videosu",
      caption: "Tarladan 🎬",
      targetPlatforms: ["instagram"],
    });
    const version = await call<ContentVersion>(
      "POST",
      `/api/contents/${content.body.id}/versions`,
      o,
      {
        origin: "generated",
        slides: [
          {
            html: `<html><body data-video-asset-id="${video.id}" data-duration-ms="15000">reel</body></html>`,
            width: 1080,
            height: 1920,
          },
        ],
      },
    );
    expect(version.status, JSON.stringify(version.body)).toBe(201);
    const approved = await call("POST", `/api/contents/${content.body.id}/approve`, o, {
      hash: version.body.contentHash,
      acknowledgeChecks: true,
    });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    const igUserId = `17841499${Date.now() % 100000}`;
    h.fake.addPage(`100299${Date.now() % 100000}`, `EAApage-reel-${"C".repeat(30)}`, { igUserId });
    const account = await call<SocialAccount>("POST", "/api/social-accounts", o, {
      brandId: brand.body.id,
      platform: "instagram",
      handle: "@reels",
      externalId: igUserId,
    });
    await call("PUT", `/api/social-accounts/${account.body.id}/token`, o, {
      accessToken: USER_TOKEN,
    });
    const at = Date.now() + HOUR;
    const s = await schedulePost(me.token, content.body.id, account.body.id, at);
    h.clock.t = at + 1_000;
    await runUntilIdle(h);
    const row = await scheduleRow(s.id);
    expect(row.status, row.last_error ?? "").toBe("published");
    expect(h.fake.igPublishedMedia(igUserId)).toHaveLength(1);

    // The URL Meta got serves the stored video, by range, without any copy.
    const created = h.fake.routeCalls("ig.media.create").find((c) => c.form.video_url);
    const url = created?.form.video_url ?? "";
    expect(url).toMatch(/\/reel\.mp4$/);
    const media = JSON.parse(row.publish_media ?? "[]") as {
      id: string;
      key: string;
      owned: boolean;
    }[];
    expect(media).toEqual([
      expect.objectContaining({ id: "reel.mp4", key: video.key, owned: false }),
    ]);
    const part = await fetchMedia(url, { range: "bytes=4-11" });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe(`bytes 4-11/${video.data.byteLength}`);
    expect(new Uint8Array(await part.arrayBuffer())).toEqual(video.data.subarray(4, 12));
  });
});

async function fetchMedia(url: string, headers: Record<string, string> = {}) {
  const { exports } = await import("cloudflare:workers");
  return exports.default.fetch(url, { headers });
}

// Keep the LinkedIn token constant referenced (fake LinkedIn accepts any non-revoked token).
void LINKEDIN_TOKEN;
