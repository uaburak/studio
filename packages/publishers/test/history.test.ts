/**
 * Faz I1: an Instagram account's past posts read page by page from the fake Graph API, with
 * carousel children, videos and their covers, and errors classified like the other reads.
 */
import { describe, expect, it } from "vitest";
import {
  classifyEngagementError,
  GraphClient,
  INSTAGRAM_HISTORY_FIELDS,
  readInstagramHistoryMedia,
  readInstagramHistoryPage,
} from "../src/index.ts";
import { FAKE_IG_CDN } from "../src/testing/index.ts";
import { IG, PAGE_TOKEN, setup } from "./helpers.ts";

function client(env: ReturnType<typeof setup>) {
  return new GraphClient({
    fetch: env.fake.fetch,
    clock: env.clock,
    sleep: env.clock.sleep,
    random: () => 0.5,
  });
}

describe("Instagram history (Faz I1)", () => {
  it("pages through every media, newest first, with children, videos and covers", async () => {
    const env = setup();
    const t0 = Date.parse("2024-01-01T09:00:00Z");
    for (let i = 0; i < 7; i++) {
      env.fake.addIgHistoryMedia(IG, {
        id: `1790000000000000${i}`,
        caption: `Post ${i}`,
        at: t0 + i * 86_400_000,
        mediaType: "IMAGE",
      });
    }
    env.fake.addIgHistoryMedia(IG, {
      id: "17900000000000100",
      caption: "Albüm",
      at: t0 + 10 * 86_400_000,
      mediaType: "CAROUSEL_ALBUM",
      mediaUrl: null,
      children: [
        { id: "k1", mediaType: "IMAGE", mediaUrl: `${FAKE_IG_CDN}/k1.jpg` },
        {
          id: "k2",
          mediaType: "VIDEO",
          mediaUrl: `${FAKE_IG_CDN}/k2.mp4`,
          thumbnailUrl: `${FAKE_IG_CDN}/k2.jpg`,
        },
      ],
    });
    env.fake.addIgHistoryMedia(IG, {
      id: "17900000000000200",
      at: t0 + 11 * 86_400_000,
      mediaType: "VIDEO",
      productType: "REELS",
      mediaUrl: `${FAKE_IG_CDN}/r.mp4`,
      thumbnailUrl: `${FAKE_IG_CDN}/r.jpg`,
    });

    const graph = client(env);
    const seen: string[] = [];
    let after: string | null = null;
    let pages = 0;
    do {
      const page = await readInstagramHistoryPage(graph, IG, PAGE_TOKEN, { after, limit: 4 });
      seen.push(...page.media.map((m) => m.id));
      after = page.after;
      pages++;
      if (pages === 1) {
        const [reel, album] = page.media;
        expect(reel).toEqual({
          id: "17900000000000200",
          caption: "",
          mediaType: "VIDEO",
          productType: "REELS",
          mediaUrl: `${FAKE_IG_CDN}/r.mp4`,
          thumbnailUrl: `${FAKE_IG_CDN}/r.jpg`,
          permalink: "https://www.instagram.com/p/HIST17900000000000200/",
          timestamp: new Date(t0 + 11 * 86_400_000).toISOString(),
          children: [],
        });
        expect(album?.mediaType).toBe("CAROUSEL_ALBUM");
        expect(album?.mediaUrl).toBeNull();
        expect(album?.children).toEqual([
          { id: "k1", mediaType: "IMAGE", mediaUrl: `${FAKE_IG_CDN}/k1.jpg`, thumbnailUrl: null },
          {
            id: "k2",
            mediaType: "VIDEO",
            mediaUrl: `${FAKE_IG_CDN}/k2.mp4`,
            thumbnailUrl: `${FAKE_IG_CDN}/k2.jpg`,
          },
        ]);
      }
    } while (after && pages < 10);
    expect(pages).toBe(3);
    expect(seen).toHaveLength(9);
    expect(new Set(seen).size).toBe(9);
    expect(seen.at(-1)).toBe("17900000000000000");
    const calls = env.fake.routeCalls("ig.media.list");
    expect(calls.every((c) => c.query.fields === INSTAGRAM_HISTORY_FIELDS)).toBe(true);
    // The token goes in the header, never in the URL.
    expect(calls.every((c) => !JSON.stringify(c.query).includes(PAGE_TOKEN))).toBe(true);

    // One media read again (fresh links).
    const again = await readInstagramHistoryMedia(graph, "17900000000000100", PAGE_TOKEN);
    expect(again?.children.map((c) => c.id)).toEqual(["k1", "k2"]);
  });

  it("throws Graph errors the import classifies (rate limit with Meta's wait, expired token)", async () => {
    const env = setup();
    env.fake.addIgHistoryMedia(IG, { mediaType: "IMAGE" });
    env.fake.failNext("ig.media.list", {
      code: 4,
      message: "(#4) Application request limit reached",
      headers: {
        "x-business-use-case-usage": JSON.stringify({
          [IG]: [{ estimated_time_to_regain_access: 30 }],
        }),
      },
    });
    const graph = client(env);
    const limited = await readInstagramHistoryPage(graph, IG, PAGE_TOKEN).catch((e) => e);
    const e = classifyEngagementError(limited);
    expect(e.kind).toBe("rate_limit");
    expect(e.retryAfterMs).toBe(30 * 60_000);

    env.fake.expireToken(PAGE_TOKEN);
    const expired = await readInstagramHistoryPage(graph, IG, PAGE_TOKEN).catch((err) => err);
    expect(classifyEngagementError(expired).kind).toBe("auth");
  });
});
