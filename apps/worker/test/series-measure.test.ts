/**
 * Series rules from every engine (docs/DENETIM-2026-11-25.md, K2 "sıkı seri", Faz 3): HTML and
 * SVG slides measured in Chromium (the in-page lint / the SVG inspection + the paint pass), code
 * slides from the program's record, merged across posts into the same `<series_rules>` block the
 * canvas posts give; the HTML, SVG and code engines' prompts carry it in every pass's brief, the
 * judge gets it, and a loose brand gets only the colours and the type.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Brand, ContentVersion } from "@studio/contract";
import type { InPageResult } from "@studio/design-kit/lint";
import { createRenderer } from "@studio/design-kit/render";
import sharp from "sharp";
import { afterAll, afterEach, beforeEach, describe, expect, inject, it } from "vitest";
import type { StudioApi } from "../src/api.ts";
import { buildBrandContext } from "../src/generate/brand.ts";
import { type CodeSlideRecord, codeSlideHtml } from "../src/generate/code/document.ts";
import {
  type CodeBrief,
  codeGeneratePrompt,
  codeRevisePrompt,
} from "../src/generate/code/prompt.ts";
import { JUDGE_CRITERIA } from "../src/generate/craft/judge.ts";
import { clearBrandSeriesCache } from "../src/generate/craft/references.ts";
import { seriesRules } from "../src/generate/craft/series.ts";
import {
  clearSeriesMeasureCache,
  type MeasurablePost,
  measureSeriesPosts,
  slideFromCodeRecord,
  slideFromHtmlInspection,
  slideFromSvgInspection,
} from "../src/generate/craft/series-measure.ts";
import { prepareCraft } from "../src/generate/craft/session.ts";
import type { CraftCallRequest } from "../src/generate/craft/types.ts";
import { presetFor } from "../src/generate/pipeline.ts";
import {
  buildGeneratePrompt,
  buildRevisePrompt,
  type DesignBrief,
} from "../src/generate/prompt.ts";
import { wrapSvgSlide } from "../src/generate/svg/document.ts";
import { type SvgBrief, svgGeneratePrompt, svgRevisePrompt } from "../src/generate/svg/prompt.ts";
import type { SvgInspection } from "../src/generate/svg/render.ts";

const NOW = "2026-11-25T10:00:00.000Z";
const SIZE = { width: 1080, height: 1350 };

// --- fixtures: one design system (cream ground, Archivo 96 headline, Montserrat 36 body, red band,
// logo bottom-left 240 px), made by three engines ---------------------------------------------------

const HTML_SLIDE = `<!doctype html>
<html lang="tr">
<head>
<meta charset="utf-8">
<style>
html, body { margin: 0; padding: 0; }
[data-artboard] { position: relative; width: 1080px; height: 1350px; overflow: hidden; background: #F4EFE4; }
.h { position: absolute; left: 96px; top: 120px; width: 888px; margin: 0; font-family: "Archivo", sans-serif; font-size: 96px; font-weight: 800; line-height: 1; color: #1E3A2B; }
.b { position: absolute; left: 96px; top: 400px; width: 700px; margin: 0; font-family: "Montserrat", sans-serif; font-size: 36px; font-weight: 500; line-height: 1.3; color: #333333; }
.band { position: absolute; left: 96px; top: 1000px; width: 400px; height: 24px; background: #C8102E; }
.logo { position: absolute; left: 96px; top: 1180px; width: 240px; height: 80px; display: block; }
</style>
</head>
<body>
<main data-artboard>
<h1 class="h" data-layer="headline" data-type="text">Hasat zamanı</h1>
<p class="b" data-layer="body" data-type="text">Toprağı tanıyan çiftçiler için.</p>
<div class="band" data-layer="band" data-type="shape"></div>
<img class="logo" data-layer="logo" data-type="logo" src="/brand/logos/logo.png" alt="">
</main>
</body>
</html>`;

const SVG_SLIDE = wrapSvgSlide({
  svg:
    '<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1350" viewBox="0 0 1080 1350">' +
    '<rect width="1080" height="1350" fill="#F4EFE4"/>' +
    '<text id="headline" x="96" y="200" font-family="Archivo, sans-serif" font-size="96" font-weight="800" fill="#1E3A2B">Hasat zamanı</text>' +
    '<text id="body" x="96" y="440" font-family="Montserrat, sans-serif" font-size="36" font-weight="500" fill="#333333">Toprağı tanıyan</text>' +
    '<rect x="96" y="1000" width="400" height="24" fill="#C8102E"/>' +
    '<image href="/brand/logos/logo.png" x="96" y="1180" width="240" height="80"/>' +
    "</svg>",
  css: "",
  width: 1080,
  height: 1350,
  lang: "tr",
});

const box = (x: number, y: number, w: number, h: number) => ({ x, y, w, h });

const CODE_RECORD: CodeSlideRecord = {
  texts: [
    {
      id: "headline",
      text: "Hasat zamanı",
      rect: box(96, 130, 700, 90),
      fontSize: 96,
      weight: "800",
      family: "Archivo",
      color: "#1e3a2b",
      lines: 1,
      legal: false,
      background: { median: [244, 239, 228], dark: [240, 235, 224], light: [246, 241, 230] },
    },
    {
      id: "body",
      text: "Toprağı tanıyan",
      rect: box(96, 410, 600, 40),
      fontSize: 36,
      weight: "500",
      family: "Montserrat",
      color: "#333333",
      lines: 1,
      legal: false,
      background: { median: [244, 239, 228], dark: [240, 235, 224], light: [246, 241, 230] },
    },
  ],
  images: [
    {
      id: "logo-1",
      name: "logo/logo.png",
      kind: "logo",
      rect: box(96, 1180, 240, 80),
      fit: "contain",
    },
  ],
  slots: [],
  fonts: [],
};

const CODE_SLIDE = codeSlideHtml({
  index: 1,
  ...SIZE,
  src: "/media/asset_code.jpg",
  record: CODE_RECORD,
  lang: "tr",
});

const measurable = (contentId: string, html: string): MeasurablePost => ({
  contentId,
  version: 1,
  title: `Post ${contentId}`,
  facts: [null],
  slides: [{ html, ...SIZE }],
});

// --- pure: measured facts → rules -----------------------------------------------------------------

/** What design-kit's in-page lint gives for HTML_SLIDE (the fields the rules read). */
const HTML_LINT = {
  findings: [],
  layers: [
    {
      id: "headline",
      type: "text",
      role: null,
      parent: null,
      rect: box(96, 120, 888, 96),
      visible: true,
    },
    {
      id: "body",
      type: "text",
      role: null,
      parent: null,
      rect: box(96, 400, 700, 47),
      visible: true,
    },
    {
      id: "band",
      type: "shape",
      role: null,
      parent: null,
      rect: box(96, 1000, 400, 24),
      visible: true,
    },
    {
      id: "logo",
      type: "logo",
      role: null,
      parent: null,
      rect: box(96, 1180, 240, 80),
      visible: true,
    },
  ],
  text: [
    {
      id: "headline",
      role: null,
      lines: 1,
      lineRects: [],
      fontSize: 96,
      minFontSize: 96,
      weight: "800",
      family: "Archivo",
      color: "rgb(30, 58, 43)",
      clipText: false,
      textRect: box(96, 130, 620, 76),
      chars: 12,
      runs: [],
    },
    {
      id: "body",
      role: null,
      lines: 1,
      lineRects: [],
      fontSize: 36,
      minFontSize: 36,
      weight: "500",
      family: "Montserrat",
      color: "rgb(51, 51, 51)",
      clipText: false,
      textRect: box(96, 405, 540, 36),
      chars: 30,
      runs: [],
    },
  ],
  boxes: [],
  logos: [{ id: "logo", src: "/brand/logos/logo.png", rect: box(96, 1180, 240, 80) }],
  fontsLoaded: [],
} as InPageResult;

const SVG_FOUND: SvgInspection = {
  root: { width: 1080, height: 1350 },
  texts: [
    {
      id: "headline",
      text: "Hasat zamanı",
      rect: box(96, 128, 640, 90),
      fontSize: 96,
      minFontSize: 96,
      weight: "800",
      family: "Archivo, sans-serif",
      color: "rgb(30, 58, 43)",
      lines: 1,
      legal: false,
      allowOverlap: false,
      runs: [],
    },
    {
      id: "body",
      text: "Toprağı tanıyan",
      rect: box(96, 408, 300, 40),
      fontSize: 36,
      minFontSize: 36,
      weight: "500",
      family: "Montserrat, sans-serif",
      color: "rgb(51, 51, 51)",
      lines: 1,
      legal: false,
      allowOverlap: false,
      runs: [],
    },
  ],
  images: [
    { href: "/brand/logos/logo.png", rect: box(96, 1180, 240, 80), preserve: "", slot: null },
  ],
  slots: [],
  fonts: [],
};

const PAINT = {
  background: "rgb(244, 239, 228)",
  fills: [{ color: "rgb(200, 16, 46)", rect: box(96, 1000, 400, 24) }],
};

describe("series rules from HTML, SVG and code slides (measured facts)", () => {
  it("turns an HTML slide's in-page lint facts into the series system", () => {
    const slide = slideFromHtmlInspection({ lint: HTML_LINT, paint: PAINT }, SIZE);
    expect(slide).toMatchObject({
      engine: "html",
      frame: { width: 1080, height: 1350, background: "#F4EFE4" },
      fills: ["#C8102E"],
      logos: [box(96, 1180, 240, 80)],
    });
    const rules = seriesRules([{ title: "A", slides: [slide] }]) as string;
    expect(rules).toContain("1 slides: HTML 1");
    expect(rules).toContain("- Format: 1080x1350 (1 slide)");
    expect(rules).toContain("- Grounds: #F4EFE4 (1×)");
    expect(rules).toContain('96 px "Archivo" Extra Bold ×1; 36 px "Montserrat" Medium ×1');
    expect(rules).toContain("left 96 px");
    expect(rules).toContain("top 130 px, bottom 90 px");
    expect(rules).toContain("Logo / sign-off: bottom-left, about 240 px wide (1 of 1 slides)");
    expect(rules).toContain("- Text colours: #1E3A2B (1×), #333333 (1×)");
    expect(rules).toContain("- Accent fills (shapes): #C8102E (1×)");
  });

  it("turns an SVG slide's inspection into the same system", () => {
    const slide = slideFromSvgInspection({ svg: SVG_FOUND, paint: PAINT }, SIZE);
    expect(slide?.engine).toBe("svg");
    const rules = seriesRules([{ title: "A", slides: [slide] }]) as string;
    expect(rules).toContain("SVG 1");
    expect(rules).toContain("#F4EFE4");
    expect(rules).toContain('96 px "Archivo" Extra Bold ×1; 36 px "Montserrat" Medium ×1');
    expect(rules).toContain("Logo / sign-off: bottom-left, about 240 px wide");
    expect(rules).toContain("#C8102E");
  });

  it("reads a code slide's record (texts with rect, font, size, colour; the logo; the ground under the text)", () => {
    const slide = slideFromCodeRecord(CODE_RECORD, SIZE);
    expect(slide.frame.background).toBe("#F4EFE4");
    const rules = seriesRules([{ title: "A", slides: [slide] }]) as string;
    expect(rules).toContain("code 1");
    expect(rules).toContain('96 px "Archivo" Extra Bold ×1; 36 px "Montserrat" Medium ×1');
    expect(rules).toContain("- Text colours: #1E3A2B (1×), #333333 (1×)");
    expect(rules).toContain("Logo / sign-off: bottom-left, about 240 px wide");
    expect(rules).toContain("left 96 px");
  });

  it("merges the engines across posts, with the layers that recur", () => {
    const rules = seriesRules([
      { title: "H", slides: [slideFromHtmlInspection({ lint: HTML_LINT, paint: PAINT }, SIZE)] },
      { title: "S", slides: [slideFromSvgInspection({ svg: SVG_FOUND, paint: PAINT }, SIZE)] },
      { title: "C", slides: [slideFromCodeRecord(CODE_RECORD, SIZE)] },
    ]) as string;
    expect(rules).toContain("Measured from 3 of this brand's");
    expect(rules).toMatch(/3 slides: (HTML|SVG|code) 1, (HTML|SVG|code) 1, (HTML|SVG|code) 1/);
    expect(rules).toContain('96 px "Archivo" Extra Bold ×3; 36 px "Montserrat" Medium ×3');
    expect(rules).toContain("- Grounds: #F4EFE4 (3×)");
    expect(rules).toContain("Logo / sign-off: bottom-left, about 240 px wide (3 of 3 slides)");
    expect(rules).toContain('"headline" (top-center, 3 of 3 posts)');
    expect(rules).toContain("Keep this system in the new post");
  });

  it("loose: only the colours and the type", () => {
    const rules = seriesRules(
      [
        { title: "H", slides: [slideFromHtmlInspection({ lint: HTML_LINT, paint: PAINT }, SIZE)] },
        { title: "C", slides: [slideFromCodeRecord(CODE_RECORD, SIZE)] },
      ],
      { series: "loose" },
    ) as string;
    expect(rules).toContain("- Type scale");
    expect(rules).toContain("- Text colours");
    expect(rules).toContain("- Grounds");
    expect(rules).toContain("- Accent fills");
    expect(rules).not.toContain("- Format");
    expect(rules).not.toContain("- Margins");
    expect(rules).not.toContain("- Logo");
    expect(rules).not.toContain("- Recurring");
    expect(rules).toContain("the layout may differ");
  });

  it("ignores what is not a measurement (a fake renderer's answer)", () => {
    expect(slideFromHtmlInspection({ lint: {} as InPageResult }, SIZE)).toBeNull();
    expect(slideFromSvgInspection({ svg: {} as SvgInspection }, SIZE)).toBeNull();
  });
});

describe("measureSeriesPosts", () => {
  beforeEach(() => clearSeriesMeasureCache());

  it("measures code slides without a renderer and leaves HTML / SVG out without one", async () => {
    const out = await measureSeriesPosts(
      [
        measurable("code", CODE_SLIDE),
        measurable("html", HTML_SLIDE),
        measurable("svg", SVG_SLIDE),
      ],
      { signal: new AbortController().signal },
    );
    expect(out.measured).toEqual({ canvas: 0, html: 0, svg: 0, code: 1 });
    expect(out.sources.map((s) => s.slides?.map((x) => x?.engine ?? null))).toEqual([
      ["code"],
      [null],
      [null],
    ]);
  });

  it("renders each version once (cached) and never fails on a broken renderer", async () => {
    let renders = 0;
    const renderer = () => ({
      renderAndInspect: async () => {
        renders++;
        return { inspected: { lint: HTML_LINT, paint: PAINT } };
      },
    });
    const posts = [measurable("html", HTML_SLIDE)];
    const a = await measureSeriesPosts(posts, { renderer, signal: new AbortController().signal });
    const b = await measureSeriesPosts(posts, { renderer, signal: new AbortController().signal });
    expect(a.measured.html).toBe(1);
    expect(b.measured.html).toBe(1);
    expect(renders).toBe(1);
    clearSeriesMeasureCache();
    const broken = () => ({
      renderAndInspect: async () => {
        throw new Error("Chromium gone");
      },
    });
    const c = await measureSeriesPosts(posts, {
      renderer: broken,
      signal: new AbortController().signal,
    });
    expect(c.measured.html).toBe(0);
  });
});

// --- real Chromium ---------------------------------------------------------------------------------

const chromium = inject("chromiumAvailable");

describe.skipIf(!chromium || process.env.STUDIO_SKIP_RENDER === "1")(
  "series rules measured in Chromium (HTML and SVG fixtures)",
  { timeout: 60_000 },
  () => {
    const renderer = createRenderer({ timeoutMs: 30_000 });
    afterAll(() => renderer.close());
    beforeEach(() => clearSeriesMeasureCache());

    it("renders an HTML and an SVG slide and merges them with a code record", async () => {
      const out = await measureSeriesPosts(
        [
          measurable("html", HTML_SLIDE),
          measurable("svg", SVG_SLIDE),
          measurable("code", CODE_SLIDE),
        ],
        { renderer: () => renderer, signal: new AbortController().signal },
      );
      expect(out.measured).toEqual({ canvas: 0, html: 1, svg: 1, code: 1 });
      const [html, svg] = out.sources.map((s) => s.slides?.[0]);
      expect(html?.frame.background).toBe("#F4EFE4");
      expect(html?.fills).toEqual(["#C8102E"]);
      expect(html?.texts.map((t) => [t.family, t.style, Math.round(t.size), t.color])).toEqual([
        ["Archivo", "Extra Bold", 96, "#1E3A2B"],
        ["Montserrat", "Medium", 36, "#333333"],
      ]);
      expect(html?.logos).toEqual([box(96, 1180, 240, 80)]);
      expect(svg?.frame.background).toBe("#F4EFE4");
      expect(svg?.fills).toEqual(["#C8102E"]);
      expect(svg?.texts.map((t) => [t.family, t.style, Math.round(t.size), t.color])).toEqual([
        ["Archivo", "Extra Bold", 96, "#1E3A2B"],
        ["Montserrat", "Medium", 36, "#333333"],
      ]);
      expect(svg?.logos.map((l) => [l.x, l.y, l.w, l.h])).toEqual([[96, 1180, 240, 80]]);
      const rules = seriesRules(out.sources) as string;
      expect(rules).toContain("Measured from 3 of this brand's");
      expect(rules).toContain('96 px "Archivo" Extra Bold ×3; 36 px "Montserrat" Medium ×3');
      expect(rules).toContain("- Grounds: #F4EFE4 (3×)");
      expect(rules).toContain("Logo / sign-off: bottom-left, about 240 px wide (3 of 3 slides)");
      expect(rules).toContain("- Accent fills (shapes): #C8102E (2×)");
      expect(rules).toMatch(/left 96 px/);
    });
  },
);

// --- the engines' prompts and the judge ----------------------------------------------------------------

const RULES = "<series_rules>\n- Logo / sign-off: bottom-left, about 240 px wide\n</series_rules>";

describe("the HTML, SVG and code engines carry the series rules in every pass", () => {
  const base = {
    title: "Hasat",
    brief: "Hasat zamanı",
    contentType: "post" as const,
    platforms: ["instagram"],
    date: null,
    pillar: null,
    imageSlot: "none" as const,
    imageBrief: null,
    instructions: null,
    slides: { min: 1, max: 1 },
    language: "tr",
  };
  const safeArea = { top: 64, right: 64, bottom: 64, left: 64 };

  it("HTML", () => {
    const brief: DesignBrief = {
      ...base,
      preset: presetFor("post", ["instagram"]),
      media: [],
      seriesRules: RULES,
    };
    expect(buildGeneratePrompt(brief, "")).toContain(RULES);
    expect(
      buildRevisePrompt({ brief, imageNames: ["slide-1"], lint: {}, extraIssues: [], html: "" }),
    ).toContain(RULES);
    expect(buildGeneratePrompt({ ...brief, seriesRules: null }, "")).not.toContain(
      "<series_rules>",
    );
  });

  it("SVG", () => {
    const brief: SvgBrief = { ...base, size: SIZE, safeArea, pictures: [], seriesRules: RULES };
    expect(svgGeneratePrompt(brief)).toContain(RULES);
    expect(
      svgRevisePrompt({
        brief,
        pass: 1,
        passes: 2,
        imageNames: ["slide-1"],
        lint: {},
        extraIssues: [],
        svg: "",
      }),
    ).toContain(RULES);
  });

  it("code", () => {
    const brief: CodeBrief = {
      ...base,
      size: SIZE,
      safeArea,
      pictures: [],
      timeoutS: 30,
      seriesRules: RULES,
    };
    expect(codeGeneratePrompt(brief)).toContain(RULES);
    expect(
      codeRevisePrompt({
        brief,
        pass: 1,
        passes: 2,
        imageNames: ["slide-1"],
        lint: {},
        runError: null,
        extraIssues: [],
        program: "",
      }),
    ).toContain(RULES);
  });
});

describe("prepareCraft: rules from a brand's code posts reach the brief and the judge", () => {
  beforeEach(() => {
    clearBrandSeriesCache();
    clearSeriesMeasureCache();
  });
  afterEach(() => {
    clearBrandSeriesCache();
    clearSeriesMeasureCache();
  });

  const brandOf = (seriesConsistency: "strict" | "loose"): Brand => ({
    id: "brand_1",
    name: "Gituar",
    slug: "gituar",
    defaultLanguage: "tr",
    status: "active",
    createdAt: NOW,
    updatedAt: NOW,
    seriesConsistency,
  });

  const api = {
    client: {
      brandKits: { get: async () => ({ samples: [] }) },
      contents: {
        list: async (q: { status: string }) => ({
          items:
            q.status === "published"
              ? ["p1", "p2"].map((id) => ({
                  id,
                  title: `Post ${id}`,
                  type: "post",
                  status: "published",
                  updatedAt: NOW,
                  currentVersion: { id: `v_${id}`, version: 1, contentHash: "h" },
                }))
              : [],
        }),
        versions: {
          get: async (id: string, version: number) =>
            ({
              id: `v_${id}`,
              version,
              slides: [{ html: CODE_SLIDE, ...SIZE, renderedAssetId: null }],
            }) as unknown as ContentVersion,
        },
      },
    },
    downloadAsset: async () => {
      throw new Error("no download expected");
    },
  } as unknown as StudioApi;

  async function session(series: "strict" | "loose", seen: CraftCallRequest[]) {
    return prepareCraft({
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
      stateDir: mkdtempSync(path.join(tmpdir(), "series-state-")),
      imageMaxEdge: 512,
      imageMaxBytes: 1_000_000,
      jobId: "job_1",
      brandId: "brand_1",
      contentId: "content_new",
      label: "content-test",
      brief: {
        title: "Hasat",
        brief: "Hasat zamanı",
        contentType: "post",
        slides: { min: 1, max: 1 },
        platforms: ["instagram"],
        size: SIZE,
        imageSlot: "none",
        imageBrief: null,
        instructions: null,
        pictures: [],
        language: "tr",
      },
      brand: buildBrandContext({
        brand: brandOf(series),
        profile: null,
        api,
        cacheDir: mkdtempSync(path.join(tmpdir(), "series-brand-")),
      }),
      revision: false,
      groupParts: [],
      signal: new AbortController().signal,
      log: () => {},
    });
  }

  it("strict: the full system, in the session and the judge's request", async () => {
    const seen: CraftCallRequest[] = [];
    const s = await session("strict", seen);
    expect(s.seriesRules).toContain("Measured from 2 of this brand's");
    expect(s.seriesRules).toContain("code 2");
    expect(s.seriesRules).toContain("Logo / sign-off: bottom-left");
    expect(s.seriesRules).toContain('"headline" (top-center, 2 of 2 posts)');
    // The rules go into the brief; the reference blocks for the generate call are images only.
    expect(
      s.referenceImageBlocks.some((b) => b.type === "text" && b.text.includes("<series_rules>")),
    ).toBe(false);
    const image = new Uint8Array(
      await sharp({ create: { width: 40, height: 50, channels: 3, background: "#ffffff" } })
        .png()
        .toBuffer(),
    );
    await s.judge("v1", [{ id: "slide-1", image }]);
    const text = (seen[0]?.content ?? []).map((b) => (b.type === "text" ? b.text : "")).join("\n");
    expect(text).toContain("<series_rules>");
    expect(text).toContain('96 px "Archivo" Extra Bold ×2');
    expect(s.trace({ judgement: null, judged: [] })).toMatchObject({
      series: { consistency: "strict", rules: true, measured: { code: 2 } },
    });
  });

  it("loose: colours and type only", async () => {
    const s = await session("loose", []);
    expect(s.seriesRules).toContain("- Type scale");
    expect(s.seriesRules).toContain("- Text colours");
    expect(s.seriesRules).not.toContain("- Margins");
    expect(s.seriesRules).not.toContain("- Logo");
    expect(s.seriesRules).toContain("the layout may differ");
  });
});
