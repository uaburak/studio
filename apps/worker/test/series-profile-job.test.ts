/**
 * `brand.series_profile` (Faz S6): the job reads the brand's feed through the API (posts,
 * versions, schedules, plans), measures it and stores the profile; reels are left out; without a
 * vision model no paid call is made.
 */
import { canvasSlideHtml } from "@studio/design-kit/canvas";
import { describe, expect, it } from "vitest";
import { canvasFacts, textOf } from "../../../packages/design-kit/test/canvas-fixture.ts";
import { createSeriesProfileHandler } from "../src/brand/series-profile.ts";

const W = 1080;
const H = 1350;

function cover(i: number) {
  const base = canvasFacts((nodes) => [
    {
      ...(nodes[0] as (typeof nodes)[number]),
      text: textOf({ characters: "Akora\ndokun", size: 100 }),
    },
  ]);
  const dark = i % 2 === 1;
  return {
    ...base,
    frame: {
      ...base.frame,
      background: dark ? "#0A0A0A" : "#ECECEE",
      fills: [{ type: "solid" as const, color: dark ? "#0A0A0A" : "#ECECEE", opacity: 1 }],
    },
  };
}

describe("brand.series_profile job", () => {
  it("reads the feed through the API, measures it and stores the profile", async () => {
    const html = (i: number) =>
      canvasSlideHtml({ facts: cover(i), src: "/media/x.png", sha256: "0".repeat(64) });
    const contents = Array.from({ length: 9 }, (_, i) => ({
      id: `c${i}`,
      brandId: "b1",
      type: i === 8 ? "reel" : "post",
      title: `${String(i + 1).padStart(2, "0")} · ${i % 3 === 0 ? "Özellik" : "İpucu"} · Konu`,
      status: "scheduled",
      caption: "",
      currentVersion: { id: `v${i}`, version: 1, contentHash: "h" },
      approval: { approvedAt: "2026-11-20T10:00:00.000Z" },
      createdAt: "2026-11-20T10:00:00.000Z",
      updatedAt: "2026-11-20T10:00:00.000Z",
    }));
    let stored: unknown = null;
    const api = {
      client: {
        contents: {
          list: async (q: { status: string }) => ({
            items: q.status === "scheduled" ? contents : [],
            nextCursor: null,
          }),
          versions: {
            get: async (id: string) => ({
              version: 1,
              design: null,
              slides: [
                { html: html(Number(id.slice(1))), width: W, height: H, renderedAssetId: null },
              ],
            }),
          },
        },
        schedules: {
          list: async () => ({
            items: contents.map((c, i) => ({
              contentId: c.id,
              status: "pending",
              scheduledAt: new Date(Date.UTC(2026, 11, 1 + i, 17)).toISOString(),
              publishedAt: null,
            })),
            nextCursor: null,
          }),
        },
        plans: { list: async () => ({ items: [], nextCursor: null }) },
        brandSeries: {
          get: async () => ({ profile: null }),
          put: async (_b: string, input: { profile: unknown }) => {
            stored = input.profile;
            return {};
          },
        },
      },
      downloadAsset: async () => {
        throw new Error("not expected");
      },
    };
    const handler = createSeriesProfileHandler({
      api,
      settings: { parentEnv: {}, imageMaxBytes: 1_000_000 },
      health: () => ({ state: "signed_out" }),
      seriesSettleMs: 0,
    } as never);
    const out = await handler.run({ reason: "approval" }, {
      jobId: "job_1",
      job: { id: "job_1", brandId: "b1" },
      attempt: 1,
      workerId: "mac",
      signal: new AbortController().signal,
      progress: () => {},
      log: () => {},
    } as never);
    expect(out).toMatchObject({ reason: "approval", posts: 8, measured: 8, visionCalls: 0 });
    const profile = stored as { posts: { ground: string }[]; rhythm: { id: string }[] };
    expect(profile.posts.map((p) => p.ground).slice(0, 4)).toEqual([
      "light",
      "dark",
      "light",
      "dark",
    ]);
    expect(profile.rhythm.map((r) => r.id)).toContain("ground-alternate");
  });
});
