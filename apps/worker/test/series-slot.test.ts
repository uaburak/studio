/**
 * S4 / S5 (docs/PLAN-2026-11-25-seri-instagram.md): the new post's place in the brand's series
 * goes into every engine's brief (the craft session's `seriesRules`, which the HTML, SVG, code
 * and Wecra engines put in their brief) as `<series_slot>`, the family's posts lead the
 * references, the judge gets it as a P0 rule, and a batch takes consecutive places.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type Brand,
  type BrandSeriesProfile,
  buildSeriesProfile,
  type Plan,
  type SeriesPostFeatures,
} from "@studio/contract";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import type { StudioApi } from "../src/api.ts";
import { buildBrandContext } from "../src/generate/brand.ts";
import { JUDGE_CRITERIA, judgeSystemPrompt } from "../src/generate/craft/judge.ts";
import { clearBrandSeriesCache } from "../src/generate/craft/references.ts";
import { clearSeriesMeasureCache } from "../src/generate/craft/series-measure.ts";
import {
  batchBefore,
  type SeriesSlotContext,
  seriesSlotBlock,
} from "../src/generate/craft/series-slot.ts";
import { prepareCraft } from "../src/generate/craft/session.ts";
import type { CraftCallRequest } from "../src/generate/craft/types.ts";

const NOW = "2026-11-25T10:00:00.000Z";
const SIZE = { width: 1080, height: 1350 };

function feature(i: number): SeriesPostFeatures {
  const cats = ["Topluluk", "İlham", "Özellik", "İpucu"];
  const category = cats[i % 4] as string;
  return {
    contentId: `c${String(i).padStart(2, "0")}`,
    version: 1,
    title: `${String(i + 3).padStart(2, "0")} · ${category} · Konu ${i}`,
    type: "post",
    status: "scheduled",
    at: new Date(Date.UTC(2026, 11, 1 + i, 17)).toISOString(),
    dated: true,
    source: "canvas",
    ground: i % 2 ? "dark" : "light",
    groundColor: i % 2 ? "#0A0A0A" : "#ECECEE",
    colors: [],
    device: { present: category === "Özellik", model: category === "Özellik" ? "iPhone" : null },
    photo: false,
    textDensity: "low",
    textChars: 60,
    headline: { form: "stack", place: "top" },
    category,
    categorySource: "title",
    archetype: null,
    slides: 1,
    thumbnailAssetId: `thumb_${i}`,
    vision: false,
    family: null,
  };
}

// 12 posts, Dec 1 – Dec 12; the last (#11, Dec 12) is dark.
const PROFILE = buildSeriesProfile(
  Array.from({ length: 12 }, (_, i) => feature(i)),
  { now: new Date(NOW) },
);

describe("series slot (S4 / S5)", () => {
  afterEach(() => {
    clearBrandSeriesCache();
    clearSeriesMeasureCache();
  });

  it("counts the batch's earlier posts in the same gap of the feed", () => {
    const items = [
      { contentId: "a", date: "2026-12-20", order: 0 },
      { contentId: "b", date: "2026-12-21", order: 1 },
      { contentId: "c", date: "2026-12-05", order: 2 }, // inside the feed: another gap
      { contentId: "d", date: null, order: 3 },
      { contentId: "c03", date: "2026-12-22", order: 4 }, // already in the feed
    ];
    expect(batchBefore(PROFILE, items, { contentId: "b", date: "2026-12-21", order: 1 })).toBe(1);
    expect(batchBefore(PROFILE, items, { contentId: "a", date: "2026-12-20", order: 0 })).toBe(0);
    // Undated: after every dated one of the batch past the last post, and earlier undated ones.
    expect(batchBefore(PROFILE, items, { contentId: "e", date: null, order: 9 })).toBe(3);
  });

  it("writes the hard requirement: ground, family, phone frame", () => {
    const ctx: SeriesSlotContext = {
      slot: {
        position: 13,
        at: null,
        previous: {
          contentId: "c11",
          title: "14 · İpucu · Konu 11",
          ground: "dark",
          family: "graphic",
          at: NOW,
        },
        next: null,
        category: "Özellik",
        ground: {
          value: "light",
          color: "#ECECEE",
          confidence: 1,
          reason: "Zemin sırayla değişiyor",
          rule: "ground-alternate",
        },
        family: {
          id: "device",
          name: "Telefon çerçeveli · Özellik",
          kind: "device",
          device: true,
          deviceModel: "iPhone",
          confidence: 1,
          reason: "“Özellik” postları …",
          rule: "category-ozellik",
        },
      },
      profile: PROFILE,
      settings: { disabledFamilies: [], rhythm: "auto", customGrounds: [] },
      before: 0,
      source: "stored",
    };
    const block = seriesSlotBlock(ctx) ?? "";
    expect(block).toMatch(/^<series_slot>/);
    expect(block).toContain("#13 in the brand's feed");
    expect(block).toContain("Ground: LIGHT (the brand's light ground is #ECECEE)");
    expect(block).toContain('Family: "Telefon çerçeveli · Özellik"');
    expect(block).toContain("inside a phone frame (iPhone)");
    expect(block).toContain("P0");
    expect(
      seriesSlotBlock({ ...ctx, slot: { ...ctx.slot, ground: null, family: null } }),
    ).toBeNull();
    expect(judgeSystemPrompt()).toContain("<series_slot>");
  });

  it("goes into the craft session: rules, references, judge, trace", async () => {
    const png = new Uint8Array(
      await sharp({ create: { width: 40, height: 50, channels: 3, background: "#0A0A0A" } })
        .png()
        .toBuffer(),
    );
    const downloads: string[] = [];
    const plan = {
      id: "plan_1",
      items: [
        {
          contentId: "new_1",
          contentType: "post",
          date: "2026-12-20",
          position: 0,
          status: "accepted",
        },
        {
          contentId: "content_new",
          contentType: "post",
          date: "2026-12-21",
          position: 1,
          status: "accepted",
        },
      ],
    } as unknown as Plan;
    const stored: BrandSeriesProfile = {
      brandId: "brand_1",
      profile: PROFILE,
      settings: { disabledFamilies: [], rhythm: "auto", customGrounds: [] },
      next: null,
      updatedAt: NOW,
    };
    const api = {
      client: {
        brandKits: { get: async () => ({ samples: [] }) },
        brandSeries: { get: async () => stored, refresh: async () => ({}) },
        plans: { get: async () => plan },
        contents: { list: async () => ({ items: [] }), versions: { get: async () => ({}) } },
      },
      downloadAsset: async (id: string) => {
        downloads.push(id);
        return { bytes: png, contentType: "image/png" };
      },
    } as unknown as StudioApi;
    const brand: Brand = {
      id: "brand_1",
      name: "Gituar",
      slug: "gituar",
      defaultLanguage: "tr",
      status: "active",
      createdAt: NOW,
      updatedAt: NOW,
    };
    const seen: CraftCallRequest[] = [];
    const s = await prepareCraft({
      switches: { directions: false, judge: true, references: true },
      caller: async (req) => {
        seen.push(req);
        return {
          output: {
            criteria: Object.fromEntries(JUDGE_CRITERIA.map((c) => [c, { pass: true, note: "" }])),
            notes: [],
            bannedSeen: [],
            keep: "",
          },
        };
      },
      designEffort: "medium",
      api,
      stateDir: mkdtempSync(path.join(tmpdir(), "slot-state-")),
      imageMaxEdge: 512,
      imageMaxBytes: 1_000_000,
      jobId: "job_1",
      brandId: "brand_1",
      contentId: "content_new",
      label: "content-test",
      brief: {
        title: "Akora dokun",
        brief: "Uygulamada akora dokununca sesi duyarsın.",
        contentType: "post",
        slides: { min: 1, max: 1 },
        platforms: ["instagram"],
        size: SIZE,
        imageSlot: "none",
        imageBrief: null,
        instructions: null,
        pictures: [],
        language: "tr",
        date: "2026-12-21",
        pillar: "Özellik",
      },
      brand: buildBrandContext({
        brand,
        profile: null,
        api,
        cacheDir: mkdtempSync(path.join(tmpdir(), "slot-brand-")),
      }),
      revision: false,
      groupParts: [],
      planId: "plan_1",
      signal: new AbortController().signal,
      log: () => {},
    });
    // Dec 21: after the last post (Dec 12, dark) and one batch post (Dec 20) → #14, dark.
    expect(s.seriesSlot).toMatchObject({
      position: 14,
      ground: { value: "dark" },
      family: { id: "device", device: true },
      category: "Özellik",
    });
    expect(s.seriesRules).toContain("<series_slot>");
    expect(s.seriesRules).toContain("Ground: DARK");
    expect(s.seriesRules).toContain("phone frame");
    // The family's newest posts are downloaded and lead the references.
    expect(downloads.slice(0, 2)).toEqual(["thumb_10", "thumb_6"]);
    expect(s.references[0]?.label).toContain("the family this post must follow");
    const image = png;
    await s.judge("v1", [{ id: "slide-1", image }]);
    const text = (seen[0]?.content ?? []).map((b) => (b.type === "text" ? b.text : "")).join("\n");
    expect(text).toContain("<series_slot>");
    expect(seen[0]?.system).toContain("a break of the <series_slot>");
    expect(s.trace({ judgement: null, judged: [] })).toMatchObject({
      series: { slot: { position: 14, ground: "dark", family: "device", device: true, before: 1 } },
    });
  });

  it("is skipped for stories", async () => {
    const { loadSeriesSlot } = await import("../src/generate/craft/series-slot.ts");
    expect(
      await loadSeriesSlot({
        api: {} as StudioApi,
        brandId: "b",
        contentId: "c",
        contentType: "story",
        title: "",
        brief: "",
        posts: [],
        imageMaxBytes: 1,
        signal: new AbortController().signal,
      }),
    ).toBeNull();
  });
});
