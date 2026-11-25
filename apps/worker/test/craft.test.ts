/**
 * The craft module itself (generate/craft): every engine test switches it off, so its parts are
 * checked here — the brand's series as references (K4 selection, cache), the series rules measured
 * from canvas facts, the directions' and the judge's series wording ("sıkı" / "esnek"), the
 * judge's continuity criterion, the Wecra plan (D2/D3/D7) and the colour roles (D6).
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Brand, ContentType, ContentVersion } from "@studio/contract";
import { generateBrandCss, parseBrandTokens } from "@studio/design-kit/brand";
import { type CanvasFacts, canvasSlideHtml } from "@studio/design-kit/canvas";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { canvasFacts } from "../../../packages/design-kit/test/canvas-fixture.ts";
import { loadAgentSettings } from "../src/agent.ts";
import type { StudioApi } from "../src/api.ts";
import { buildValidatedBrandTokens } from "../src/brand/handler.ts";
import { ClaudeGate } from "../src/claude/gate.ts";
import type { ClaudeCallOptions, ClaudeCallResult } from "../src/claude/runner.ts";
import { buildBrandContext, NEUTRAL_TOKENS } from "../src/generate/brand.ts";
import { brandCard, brandCardText } from "../src/generate/craft/brand-card.ts";
import {
  type DesignDirection,
  type DirectionSet,
  directionsPrompt,
  directionsSystemPrompt,
  pickDirection,
} from "../src/generate/craft/directions.ts";
import {
  JUDGE_CRITERIA,
  judgeDesign,
  judgeSystemPrompt,
  parseJudgement,
} from "../src/generate/craft/judge.ts";
import {
  clearBrandSeriesCache,
  loadBrandSeries,
  pickSeriesSlides,
  referenceBlocks,
  referenceInstruction,
  type SeriesPost,
} from "../src/generate/craft/references.ts";
import { seriesRules } from "../src/generate/craft/series.ts";
import type { BrandCard, CraftBrief, CraftCallRequest } from "../src/generate/craft/types.ts";
import { createWecraCraftSeam, verdictOf } from "../src/generate/craft/wecra.ts";
import type { WecraBrief } from "../src/generate/wecra/prompt.ts";
import { silentLogger } from "../src/log.ts";

const NOW = "2026-11-25T10:00:00.000Z";

const brand = (o: Partial<Brand> = {}): Brand => ({
  id: "brand_1",
  name: "Gituar",
  slug: "gituar",
  defaultLanguage: "tr",
  status: "active",
  createdAt: NOW,
  updatedAt: NOW,
  ...o,
});

const context = (o: Partial<Brand> = {}) =>
  buildBrandContext({
    brand: brand(o),
    profile: null,
    api: {} as never,
    cacheDir: mkdtempSync(path.join(tmpdir(), "craft-brand-")),
  });

const card = (series: "strict" | "loose" = "strict"): BrandCard => ({
  ...brandCard(context()),
  series,
});

const brief: CraftBrief = {
  title: "Kış öncesi bakım",
  brief: "Gitar tellerini kışa hazırlayın",
  contentType: "carousel",
  slides: { min: 3, max: 5 },
  platforms: ["instagram"],
  size: { width: 1080, height: 1350 },
  imageSlot: "none",
  imageBrief: null,
  instructions: null,
  pictures: [],
  language: "tr",
};

async function png(color = "#ffffff"): Promise<Uint8Array> {
  return new Uint8Array(
    await sharp({ create: { width: 40, height: 50, channels: 3, background: color } })
      .png()
      .toBuffer(),
  );
}

const post = (o: Partial<SeriesPost> & Pick<SeriesPost, "contentId">): SeriesPost => ({
  title: o.contentId,
  type: "post",
  status: "approved",
  updatedAt: NOW,
  version: 1,
  design: null,
  renders: [`r_${o.contentId}_1`],
  facts: [null],
  ...o,
});

describe("references: the brand's series (K4)", () => {
  it("picks the same type first, newest first, with a carousel's inner slides for a carousel", () => {
    const posts = [
      post({ contentId: "p_new" }),
      post({
        contentId: "c_a",
        type: "carousel",
        renders: ["a1", "a2", "a3", "a4"],
        facts: [null, null, null, null],
      }),
      post({ contentId: "p_old" }),
      post({ contentId: "c_b", type: "carousel", renders: ["b1", "b2"], facts: [null, null] }),
    ];
    const carousel = pickSeriesSlides(posts, "carousel", 6).map((x) => x.post.renders[x.slide]);
    // Carousels first: cover + the second and the closing slide; then the single posts.
    expect(carousel).toEqual(["a1", "a2", "a4", "b1", "b2", "r_p_new_1"]);
    const single = pickSeriesSlides(posts, "post", 6).map((x) => x.post.renders[x.slide]);
    // Single posts first (newest first), then carousel covers, then their inner slides.
    expect(single).toEqual(["r_p_new_1", "r_p_old_1", "a1", "b1", "a2", "a4"]);
    expect(pickSeriesSlides(posts, "post", 2)).toHaveLength(2);
  });

  describe("loadBrandSeries", () => {
    beforeEach(() => clearBrandSeriesCache());
    afterEach(() => clearBrandSeriesCache());

    function stubApi() {
      const calls = { list: 0, versions: 0, downloads: [] as string[] };
      const item = (
        id: string,
        type: ContentType,
        status: string,
        updatedAt: string,
        version = 1,
      ) => ({
        id,
        title: `Post ${id}`,
        type,
        status,
        updatedAt,
        currentVersion: { id: `v_${id}`, version, contentHash: "h" },
      });
      const lists: Record<string, ReturnType<typeof item>[]> = {
        published: [item("old_pub", "post", "published", "2026-10-01T00:00:00Z")],
        scheduled: [
          item("car", "carousel", "scheduled", "2026-11-20T00:00:00Z"),
          item("self", "post", "scheduled", "2026-11-24T00:00:00Z"),
        ],
        approved: [
          item("new_app", "post", "approved", "2026-11-23T00:00:00Z"),
          item("reel", "reel", "approved", "2026-11-24T00:00:00Z"),
        ],
      };
      const facts = canvasFacts();
      const versions: Record<string, Partial<ContentVersion>> = {
        old_pub: { slides: [{ html: "<p>x</p>", renderedAssetId: "r_old" }] as never },
        car: {
          slides: ["c1", "c2", "c3"].map((id) => ({
            html: canvasSlideHtml({ facts, src: `/media/${id}.png`, sha256: "c".repeat(64) }),
            renderedAssetId: id,
          })) as never,
          design: { direction: "Liste", archetype: "list-steps" },
        },
        self: { slides: [{ html: "<p>x</p>", renderedAssetId: "r_self" }] as never },
        new_app: {
          slides: [{ html: "<p>x</p>", renderedAssetId: "r_new" }] as never,
          design: { direction: "Dev başlık", archetype: "typographic-poster" },
        },
      };
      const api = {
        client: {
          brandKits: {
            get: async () => ({ samples: [{ assetId: "kit_1", caption: "Kit örneği" }] }),
          },
          contents: {
            list: async (q: { status: string }) => {
              calls.list++;
              return { items: lists[q.status] ?? [] };
            },
            versions: {
              get: async (id: string, version: number) => {
                calls.versions++;
                return { id: `v_${id}`, version, ...versions[id] } as ContentVersion;
              },
            },
          },
        },
        downloadAsset: async (assetId: string) => {
          calls.downloads.push(assetId);
          return { bytes: await png(), contentType: "image/png" };
        },
      } as unknown as StudioApi;
      return { api, calls };
    }

    it("orders by recency across statuses, skips reels and the post itself, kit samples last", async () => {
      const { api } = stubApi();
      const s = await loadBrandSeries({
        api,
        brandId: "brand_1",
        contentType: "post",
        exclude: ["self"],
        maxBytes: 1_000_000,
        signal: new AbortController().signal,
      });
      expect(s.posts.map((p) => p.contentId)).toEqual(["new_app", "car", "old_pub"]);
      expect(s.references.map((r) => r.source)).toEqual([
        "r_new",
        "r_old",
        "c1",
        "c2",
        "c3",
        "kit_1",
      ]);
      expect(s.references.at(-1)?.kind).toBe("brand-sample");
      expect(s.references[0]?.label).toContain('approved post "Post new_app"');
      expect(s.references[2]?.label).toContain("slide 1 of 3");
      // The last posts' directions, newest first (the next direction rotates away from them).
      expect(s.recent.map((r) => r.archetype)).toEqual(["typographic-poster", "list-steps"]);
      // The carousel's canvas facts are read for the series rules.
      expect(s.posts.find((p) => p.contentId === "car")?.facts.every(Boolean)).toBe(true);
    });

    it("prefers carousels for a carousel and reads the candidates once per batch (cache)", async () => {
      const { api, calls } = stubApi();
      const signal = new AbortController().signal;
      const a = await loadBrandSeries({
        api,
        brandId: "brand_1",
        contentType: "carousel",
        maxBytes: 1_000_000,
        signal,
        max: 3,
      });
      expect(a.references.map((r) => r.source)).toEqual(["c1", "c2", "c3"]);
      const lists = calls.list;
      const versions = calls.versions;
      const b = await loadBrandSeries({
        api,
        brandId: "brand_1",
        contentType: "carousel",
        maxBytes: 1_000_000,
        signal,
        max: 3,
      });
      expect(b.references.map((r) => r.source)).toEqual(["c1", "c2", "c3"]);
      expect(calls.list).toBe(lists);
      expect(calls.versions).toBe(versions);
      // Each picture downloaded once.
      expect(calls.downloads.filter((d) => d === "c1")).toHaveLength(1);
      // After the TTL the brand is read again.
      await loadBrandSeries({
        api,
        brandId: "brand_1",
        maxBytes: 1_000_000,
        signal,
        now: Date.now() + 10 * 60_000,
      });
      expect(calls.list).toBeGreaterThan(lists);
    });
  });

  it("labels references as the brand's series (strict) or its look (loose), never 'never copy its layout'", async () => {
    expect(referenceInstruction("brand-post", "strict")).toContain(
      "keep its grid and margins, type scale and faces, logo / sign-off position, colour usage and recurring elements",
    );
    expect(referenceInstruction("brand-post", "loose")).toContain("the layout may differ");
    const { blocks, names } = await referenceBlocks(
      [{ kind: "brand-post", label: "The brand's approved post", source: "a", bytes: await png() }],
      256,
      { series: "strict" },
    );
    expect(names).toEqual(["reference-1 (brand-post)"]);
    const text = blocks.map((b) => (b.type === "text" ? b.text : "")).join(" ");
    expect(text).toContain("part of this brand's series");
    expect(text).not.toContain("never copy its layout");
  });
});

describe("series rules from canvas facts", () => {
  it("measures the format, type scale, margins, logo and recurring layers", () => {
    const facts: CanvasFacts = canvasFacts();
    const rules = seriesRules([
      { title: "A", facts: [facts] },
      { title: "B", facts: [facts, null] },
      { title: "HTML post", facts: [null] },
    ]) as string;
    expect(rules).toContain("<series_rules>");
    expect(rules).toContain("Measured from 2 of this brand's");
    expect(rules).toContain("1080x1350");
    expect(rules).toContain("#F4EFE4");
    expect(rules).toMatch(/80 px "Archivo" Extra Bold ×2; 36 px "Montserrat" Medium ×2/);
    expect(rules).toContain("left 80 px, right 300 px, top 200 px, bottom 90 px");
    expect(rules).toContain("Logo / sign-off: bottom-left, about 240 px wide (2 of 2 slides)");
    expect(rules).toContain('"logo" (bottom-left, 2 of 2 posts)');
    expect(rules).toContain("Keep this system in the new post");
    expect(seriesRules([{ title: "A", facts: [facts] }], { series: "loose" })).toContain(
      "the layout may differ",
    );
    expect(seriesRules([{ title: "HTML", facts: [null] }])).toBeNull();
  });
});

describe("directions within the series", () => {
  const d = (id: string, archetype: DesignDirection["archetype"]): DesignDirection => ({
    id,
    name: id,
    archetype,
    idea: "",
    palette: "",
    typography: "",
    keyMove: "",
    imageRole: "",
    wireframe: "",
    avoids: [],
    fit: "",
  });

  it("strict asks for variations within the series; loose for distinct directions", () => {
    const strict = directionsSystemPrompt("strict");
    expect(strict).toContain("ongoing social media series");
    expect(strict).toContain("A direction is a variation within the");
    expect(strict).toContain("never a new visual identity");
    expect(strict).not.toContain("distinct visual identity");
    expect(strict).not.toContain("never copy");
    const loose = directionsSystemPrompt("loose");
    expect(loose).toContain("Each direction uses a different archetype");
    expect(loose).toContain("keep their colours and type; the layout may differ");
  });

  it("puts the series rules and the recent designs into the prompt", () => {
    const prompt = directionsPrompt({
      brief,
      brand: card("strict"),
      count: 3,
      referenceNames: ["reference-1 (brand-post)"],
      recent: [
        { title: "Tel değişimi", type: "post", direction: "Dev başlık", archetype: "quote" },
      ],
      seriesRules: "<series_rules>\n- Logo: bottom-left\n</series_rules>",
    });
    expect(prompt).toContain("within the brand's series");
    expect(prompt).toContain("<series_rules>");
    expect(prompt).toContain('- "Tel değişimi" (post): quote, "Dev başlık"');
    expect(prompt).toContain("Attached references (the brand's series first)");
  });

  it("rotates a single post away from the last posts' archetypes; variants keep their own", () => {
    const set: DirectionSet = {
      subject: "",
      directions: [d("d1", "quote"), d("d2", "split-screen"), d("d3", "typographic-poster")],
      review: [],
      createdAt: NOW,
    };
    expect(pickDirection(set)?.id).toBe("d1");
    expect(pickDirection(set, undefined, [{ archetype: "quote" }])?.id).toBe("d2");
    expect(
      pickDirection(set, undefined, [{ archetype: "quote" }, { archetype: "split-screen" }])?.id,
    ).toBe("d3");
    // Only the last two count; everything repeated: the best fit.
    expect(
      pickDirection(set, undefined, [
        { archetype: "quote" },
        { archetype: "split-screen" },
        { archetype: "typographic-poster" },
      ])?.id,
    ).toBe("d3");
    expect(pickDirection(set, 1, [{ archetype: "quote" }])?.id).toBe("d1");
  });
});

describe("the judge's continuity criterion", () => {
  const criteria = (o: Partial<Record<string, { pass: boolean; note: string }>> = {}) => ({
    ...Object.fromEntries(JUDGE_CRITERIA.map((c) => [c, { pass: true, note: "" }])),
    ...o,
  });

  it("parses continuity, and passes it when an answer leaves it out", () => {
    const j = parseJudgement({
      criteria: criteria({ continuity: { pass: false, note: "logo moved to the top" } }),
      notes: [
        {
          priority: "P0",
          slide: "slide-1",
          where: "logo",
          problem: "series broken",
          change: "bottom-left",
        },
      ],
      bannedSeen: [],
      keep: "",
    });
    expect(j?.criteria.continuity).toEqual({ pass: false, note: "logo moved to the top" });
    const { continuity: _c, ...older } = criteria();
    const k = parseJudgement({ criteria: older, notes: [], bannedSeen: [], keep: "" });
    expect(k?.criteria.continuity.pass).toBe(true);
    expect(JUDGE_CRITERIA).toContain("continuity");
  });

  it("makes a clear break of the series P0 when strict, not when loose", () => {
    const strict = judgeSystemPrompt("strict");
    expect(strict).toContain("- continuity: the post continues the brand's series");
    expect(strict).toContain("a clear break of the series");
    const loose = judgeSystemPrompt("loose");
    expect(loose).toContain("- continuity: the post keeps the brand's colours and type");
    expect(loose).not.toContain("a clear break of the series");
  });

  it("shows the references before the slides and says to judge continuity against them", async () => {
    const seen: CraftCallRequest[] = [];
    await judgeDesign({
      caller: async (req) => {
        seen.push(req);
        return { output: { criteria: criteria(), notes: [], bannedSeen: [], keep: "" } };
      },
      label: "t",
      brief,
      brand: card("strict"),
      direction: null,
      slides: [{ id: "slide-1", image: await png("#222222") }],
      maxEdge: 256,
      references: [
        { type: "text", text: "reference-1: The brand's approved post." },
        { type: "image", mediaType: "image/png", data: await png() },
      ],
      referenceNames: ["reference-1 (brand-post)"],
      seriesRules: "<series_rules>\n- Logo: bottom-left\n</series_rules>",
    });
    const req = seen[0] as CraftCallRequest;
    expect(req.system).toContain("a clear break of the series");
    const first = req.content[0];
    expect(first?.type === "text" && first.text).toContain(
      "The brand's earlier posts (its series) come first: reference-1 (brand-post)",
    );
    expect(first?.type === "text" && first.text).toContain("<series_rules>");
    expect(req.content[1]).toMatchObject({
      type: "text",
      text: "reference-1: The brand's approved post.",
    });
    expect(req.content[3]).toMatchObject({ type: "text", text: "slide-1 — full size:" });
  });

  it("verdictOf hands back only P0 notes", () => {
    const base = { criteria: criteria() as never, bannedSeen: [], keep: "" };
    expect(verdictOf({ ...base, notes: [] })).toEqual({ verdict: "ok", issues: [] });
    expect(
      verdictOf({
        ...base,
        notes: [
          { priority: "P1", slide: "slide-1", where: "a", problem: "b", change: "c" },
          { priority: "P0", slide: "slide-2", where: "logo", problem: "moved", change: "back" },
        ],
      }),
    ).toEqual({ verdict: "fix", issues: ["slide-2 · logo: moved → back"] });
  });
});

describe("the brand setting: Seri tutarlılığı (sıkı / esnek)", () => {
  it("is strict by default and loose when the brand says so; the card lists colour roles", () => {
    expect(brandCard(context()).series).toBe("strict");
    expect(brandCard(context({ seriesConsistency: "loose" })).series).toBe("loose");
    const c = brandCard(context());
    expect(c.roles).toMatchObject({ ground: "paper", text: "ink", accent: "accent" });
    expect(brandCardText(c)).toContain("Colour roles: ground = paper; text = ink; accent = accent");
  });
});

describe("the Wecra plan (prepare)", () => {
  afterEach(() => clearBrandSeriesCache());

  const wecraBrief: WecraBrief = {
    title: "Kış bakımı",
    brief: "Teller",
    contentType: "post",
    platforms: ["instagram"],
    size: { width: 1080, height: 1350 },
    slides: { min: 1, max: 1 },
    imageSlot: "ai_generate",
    imageBrief: null,
    instructions: null,
    date: null,
    pillar: null,
    language: "tr",
    pictures: [],
  };

  it("brings references, a direction, the series rules and a job-bound judge", async () => {
    const facts = canvasFacts();
    const render = await png();
    const api = {
      client: {
        brandKits: { get: async () => ({ samples: [] }) },
        contents: {
          list: async (q: { status: string }) => ({
            items:
              q.status === "approved"
                ? [
                    {
                      id: "old",
                      title: "Eski post",
                      type: "post",
                      status: "approved",
                      updatedAt: NOW,
                      currentVersion: { id: "v", version: 2, contentHash: "h" },
                    },
                  ]
                : [],
          }),
          versions: {
            get: async () =>
              ({
                version: 2,
                design: { direction: "Dev başlık", archetype: "typographic-poster" },
                slides: [
                  {
                    html: canvasSlideHtml({ facts, src: "/media/r.png", sha256: "c".repeat(64) }),
                    renderedAssetId: "r_old",
                  },
                ],
              }) as unknown as ContentVersion,
          },
        },
      },
      downloadAsset: async () => ({ bytes: render, contentType: "image/png" }),
    } as unknown as StudioApi;
    const calls: ClaudeCallOptions[] = [];
    const logs: string[] = [];
    const direction = {
      name: "Alıntı serisi",
      archetype: "quote",
      idea: "i",
      palette: "p",
      typography: "t",
      keyMove: "k",
      imageRole: "none",
      wireframe: "[ ]",
      avoids: [],
      fit: "f",
    };
    const runner = async (o: ClaudeCallOptions): Promise<ClaudeCallResult> => {
      calls.push(o);
      const output = o.label.includes("directions")
        ? {
            subject: "s",
            directions: [
              { ...direction, name: "Dev başlık 2", archetype: "typographic-poster" },
              direction,
            ],
            review: [],
          }
        : {
            criteria: Object.fromEntries(JUDGE_CRITERIA.map((c) => [c, { pass: true, note: "" }])),
            notes: [],
            bannedSeen: [],
            keep: "",
          };
      return {
        text: "",
        output,
        model: "claude-test",
        cliVersion: "2.1.292",
        usage: {
          inputTokens: 5,
          outputTokens: 50,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          costUsd: 0,
          durationMs: 1,
          durationApiMs: 1,
          wallMs: 1,
        },
        rateLimit: undefined,
      };
    };
    const settings = loadAgentSettings({});
    const seam = createWecraCraftSeam({
      gate: new ClaudeGate({ runner }),
      settings,
      health: () => ({ state: "ok", message: "ok", checkedAt: NOW }),
      logger: { ...silentLogger, info: (l: string) => logs.push(l) },
    });
    const plan = await seam.prepare?.({
      api,
      stateDir: mkdtempSync(path.join(tmpdir(), "craft-wecra-")),
      brief: wecraBrief,
      brand: context(),
      jobId: "job_1",
      brandId: "brand_1",
      contentId: "content_new",
      requestedEffort: "low",
      signal: new AbortController().signal,
    });
    expect(plan).toBeTruthy();
    if (!plan) return;
    expect(logs.join("\n")).not.toContain("failed");
    // The best fit repeats the last post's archetype: the plan rotates to the next one.
    expect(plan.design).toMatchObject({ direction: "Alıntı serisi", archetype: "quote" });
    expect(plan.briefBlock).toContain('Direction "Alıntı serisi"');
    expect(plan.briefBlock).toContain("<series_rules>");
    expect(plan.briefBlock).toContain("Logo / sign-off: bottom-left");
    expect(plan.guidance).toContain("Engine notes: canvas");
    const refText = plan.references.map((b) => (b.type === "text" ? b.text : "")).join(" ");
    expect(refText).toContain('reference-1: The brand\'s approved post "Eski post"');
    // The directions call ran at the job's effort (lower than medium) and saw the series.
    const dir = calls.find((c) => c.label.includes("directions")) as ClaudeCallOptions;
    expect(dir.effort).toBe("low");
    expect(JSON.stringify(dir.content)).toContain("recent_designs");
    // The judge: the photo-slot note, the references, the label the loop logs.
    const verdict = await plan.judge?.(
      {
        brief: wecraBrief,
        brand: context(),
        review: { slides: [], problems: [] } as never,
        renders: [{ slide: 1, bytes: render, mimeType: "image/png" }],
        notes: ["The quiet picture area is a photo filled later."],
      },
      new AbortController().signal,
    );
    expect(verdict).toEqual({ verdict: "ok", issues: [] });
    const judge = calls.find((c) => c.label === "wecra-judge") as ClaudeCallOptions;
    const judgeText = JSON.stringify(judge.content);
    expect(judgeText).toContain("photo filled later");
    expect(judgeText).toContain("The brand's earlier posts (its series) come first");
    expect(judge.system).toContain("a clear break of the series");
    expect(plan.calls()).toBe(2);
    expect(plan.trace()).toMatchObject({
      direction: { name: "Alıntı serisi", archetype: "quote" },
      series: { consistency: "strict", rules: true, recent: ["typographic-poster"] },
    });
  });

  it("switches: no judge (no renders asked), no directions", async () => {
    const api = {
      client: {
        brandKits: { get: async () => ({ samples: [] }) },
        contents: { list: async () => ({ items: [] }), versions: { get: async () => ({}) } },
      },
      downloadAsset: async () => ({ bytes: await png(), contentType: "image/png" }),
    } as unknown as StudioApi;
    const seam = createWecraCraftSeam({
      gate: new ClaudeGate({
        runner: async () => {
          throw new Error("no model call expected");
        },
      }),
      settings: loadAgentSettings({}),
      health: () => ({ state: "ok", message: "ok", checkedAt: NOW }),
      logger: silentLogger,
    });
    const plan = await seam.prepare?.({
      api,
      stateDir: mkdtempSync(path.join(tmpdir(), "craft-wecra-")),
      brief: wecraBrief,
      brand: context(),
      jobId: "job_2",
      brandId: "brand_2",
      contentId: "content_2",
      switches: { directions: false, judge: false, references: true },
      signal: new AbortController().signal,
    });
    expect(plan?.judge).toBeNull();
    expect(plan?.design).toBeNull();
    expect(plan?.briefBlock).toBe("");
  });
});

describe("colour roles (D6)", () => {
  it("brand.css defines --brand-accent and --brand-accent-2 (the accent when there is no second)", () => {
    const tokens = structuredClone(NEUTRAL_TOKENS) as Record<string, unknown> & {
      color: Record<string, unknown>;
    };
    const plain = generateBrandCss(parseBrandTokens(tokens)).css;
    expect(plain).toContain("--brand-accent: var(--color-accent);");
    expect(plain).toContain("--brand-accent-2: var(--color-accent);");
    tokens.color["accent-2"] = { value: "#4F8A7C", use: "second accent" };
    const two = generateBrandCss(parseBrandTokens(tokens)).css;
    expect(two).toContain("--brand-accent-2: var(--color-accent-2);");
  });

  it("a dark ground without a text colour gets light text, and muted text that reads on it", () => {
    const tokens = buildValidatedBrandTokens({
      brand: brand({ slug: "gece", name: "Gece" }),
      analyzed: {
        colors: {
          "ground-dark": { value: "#121316", use: "koyu zemin" },
          graphite: { value: "#2E2E2E", use: "koyu gri" },
          accent: { value: "#E07A3F", use: "vurgu" },
        },
        displayFontFamily: "Helvetica Neue",
        textFontFamily: "Helvetica Neue",
        marginPx: 72,
        allowedNumbers: [],
        statements: [],
        forbiddenClaims: [],
        designRules: "",
        voice: "",
        provisional: false,
      },
      uploadedAssets: [],
      existingProfile: null,
    } as never);
    const parsed = parseBrandTokens(tokens);
    expect(parsed.usage?.background).toBe("ground-dark");
    expect(parsed.usage?.text).toBe("text");
    expect((parsed.color.text as { value: string }).value).toBe("#F5F3EE");
    expect(parsed.color.ink).toBeUndefined();
    // Graphite does not read on the dark ground: muted falls back to the text colour.
    expect(parsed.usage?.muted).toBe("text");

    const light = parseBrandTokens(
      buildValidatedBrandTokens({
        brand: brand(),
        analyzed: {
          colors: { paper: { value: "#FAFAF7" }, stone: { value: "#666666" } },
          displayFontFamily: "Helvetica Neue",
          textFontFamily: "Helvetica Neue",
          marginPx: 72,
          allowedNumbers: [],
          statements: [],
          forbiddenClaims: [],
          designRules: "",
          voice: "",
          provisional: false,
        },
        uploadedAssets: [],
        existingProfile: null,
      } as never),
    );
    expect(light.usage?.text).toBe("ink");
    expect(light.usage?.muted).toBe("stone");
  });
});
