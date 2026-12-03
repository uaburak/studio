/**
 * The series → device frame glue (plan C4 / S4, generate/series-device.ts): a post whose series
 * slot falls in a phone family gets a required frame with `source: "series"` unless the owner said
 * anything about a frame; a brand that makes its own phone mockups (Gituar: one "iPhone" picture
 * layer, a cut-out PNG of a phone with the app's screen in it) gets those, chosen for the topic and
 * not repeating the family's newest posts, placed like them; Apple's bezel with the brand's
 * screenshots is the fallback. The P0 check accepts either form for a series frame.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  type Asset,
  type AssetAnalysis,
  buildSeriesProfile,
  type Content,
  type ContentVersion,
  type Job,
  type SeriesPostFeatures,
} from "@studio/contract";
import { type CanvasFacts, type CanvasNode, canvasSlideHtml } from "@studio/design-kit/canvas";
import { DEVICE_FRAMES, type DeviceFrame } from "@studio/design-kit/device-frames";
import type { LintReport } from "@studio/design-kit/lint";
import { deviceFrameLibrary } from "@studio/design-kit/render";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { loadAgentSettings } from "../src/agent.ts";
import { ClaudeGate } from "../src/claude/gate.ts";
import type { ClaudeCallOptions, ClaudeCallResult, ClaudeRunner } from "../src/claude/runner.ts";
import type { SeriesSlotContext } from "../src/generate/craft/series-slot.ts";
import {
  deviceFrameIssues,
  deviceFrameOutput,
  deviceFramePromptBlock,
  wecraReviewDevices,
} from "../src/generate/device-request.ts";
import { type ContentGenerateDeps, createContentGenerateHandler } from "../src/generate/handler.ts";
import type { SlideRenderer } from "../src/generate/pipeline.ts";
import {
  rankPhoneMockups,
  seriesDeviceFrameRule,
  seriesDeviceRequest,
  topicFit,
} from "../src/generate/series-device.ts";
import { silentLogger } from "../src/log.ts";
import type { JobContext } from "../src/registry.ts";
import { createFakeApi, fakeBrand, NOW } from "./fake-api.ts";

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

// 12 posts; every "Özellik" post (c02, c06, c10) shows the app in a phone.
const PROFILE = buildSeriesProfile(
  Array.from({ length: 12 }, (_, i) => feature(i)),
  { now: new Date(NOW) },
);
const PHONE_FAMILY = PROFILE.families.find((f) => f.kind === "device");

function slotCtx(deviceModel: string | null = "iPhone"): SeriesSlotContext {
  if (!PHONE_FAMILY) throw new Error("the fixture has no phone family");
  return {
    slot: {
      position: 13,
      at: null,
      previous: null,
      next: null,
      category: "Özellik",
      ground: null,
      family: {
        id: PHONE_FAMILY.id,
        name: PHONE_FAMILY.name,
        kind: "device",
        device: true,
        deviceModel,
        confidence: 1,
        reason: "“Özellik” postları telefonlu",
        rule: "category-ozellik",
      },
    },
    profile: PROFILE,
    settings: { disabledFamilies: [], rhythm: "auto", customGrounds: [] },
    before: 0,
    source: "stored",
  };
}

/** A bezel folder with synthetic files standing in for manifest frames. */
function library(frames: readonly DeviceFrame[] = DEVICE_FRAMES) {
  const dir = mkdtempSync(path.join(tmpdir(), "series-device-"));
  const bytes = new Uint8Array(64).fill(7);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  for (const f of frames) writeFileSync(path.join(dir, f.file), bytes);
  return deviceFrameLibrary(
    dir,
    frames.map((f) => ({ ...f, bytes: bytes.byteLength, sha256 })),
  );
}
const noBezels = () => deviceFrameLibrary(null);

async function png(width: number, height: number, colour: string, alpha = 1): Promise<Uint8Array> {
  return new Uint8Array(
    await sharp({
      create: { width, height, channels: 4, background: { ...hex(colour), alpha } },
    })
      .png()
      .toBuffer(),
  );
}
function hex(c: string) {
  const n = Number.parseInt(c.slice(1), 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

function analysis(o: Partial<AssetAnalysis>): AssetAnalysis {
  return {
    status: "done",
    tags: [],
    text: "",
    colors: [],
    orientation: "portrait",
    aspectRatio: null,
    isCutout: false,
    isLogoLike: false,
    caption: null,
    hasFeaturePrint: false,
    note: null,
    analyzedAt: NOW,
    ...o,
  } as AssetAnalysis;
}

function asset(id: string, o: Partial<Asset>): Asset {
  return {
    id,
    brandId: "brand_1",
    kind: "image",
    source: "upload",
    objectKey: `brands/brand_1/${id}`,
    mimeType: "image/png",
    bytes: 1,
    sha256: "f".repeat(64),
    width: 554,
    height: 1000,
    durationMs: null,
    originalFilename: `${id}.png`,
    createdAt: NOW,
    deletedAt: null,
    analysis: null,
    ...o,
  };
}

/** Gituar's cut-out phone (a transparent PNG with the app screen in it), tagged by Vision. */
const mockupAsset = (id: string, text: string) =>
  asset(id, {
    analysis: analysis({
      isCutout: true,
      aspectRatio: 0.554,
      text,
      tags: [
        { id: "screenshot", label: "ekran görüntüsü", confidence: 0.8 },
        { id: "consumer_electronics", label: "tüketici elektroniği", confidence: 0.7 },
      ],
    }),
  });

/** A Wecra slide like Gituar's feature posts: one "iPhone" picture layer, off the bottom. */
function gituarSlide(imageKey: string): string {
  const node = (n: Partial<CanvasNode> & { id: string; name: string }): CanvasNode =>
    ({
      type: "shape",
      wecraType: "ROUNDED_RECTANGLE",
      parent: null,
      bounds: { x: 0, y: 0, w: 100, h: 100 },
      rotation: 0,
      opacity: 1,
      effectiveOpacity: 1,
      visible: true,
      clips: false,
      clip: null,
      fills: [],
      strokes: [],
      strokeWeight: 0,
      mark: null,
      ...n,
    }) as CanvasNode;
  const facts = {
    v: 1,
    editor: "wecra",
    frame: {
      id: "1:1",
      name: "Kare 1",
      width: 1080,
      height: 1350,
      background: "#0A0A0A",
      fills: [],
    },
    nodes: [
      node({
        id: "6:185",
        name: "iPhone",
        bounds: { x: -40, y: 440, w: 1160, h: 2095 },
        fills: [{ type: "image", image: imageKey, fit: "fit", size: null, opacity: 1 }],
      }),
    ],
    fonts: [],
  } as unknown as CanvasFacts;
  return canvasSlideHtml({ facts, src: "/media/render_c10.png", sha256: "a".repeat(64) });
}

function referencePost(
  state: ReturnType<typeof createFakeApi>["state"],
  contentId: string,
  html: string,
) {
  const content: Content = {
    id: contentId,
    brandId: "brand_1",
    type: "post",
    title: "Özellik",
    brief: "",
    status: "scheduled",
    targetPlatforms: ["instagram"],
    caption: "",
    currentVersion: { id: `ver_${contentId}`, version: 1, contentHash: "b".repeat(64) },
    approval: null,
    createdAt: NOW,
    updatedAt: NOW,
  };
  state.contents.set(contentId, content);
  state.versions.push({
    id: `ver_${contentId}`,
    contentId,
    version: 1,
    slides: [{ html, width: 1080, height: 1350, renderedAssetId: null }],
  } as unknown as ContentVersion);
}

const deps = (api: ReturnType<typeof createFakeApi>["api"]) => ({
  api,
  settings: { imageMaxBytes: 25_000_000 },
  logger: silentLogger,
});

const input = (o: Partial<Parameters<typeof seriesDeviceFrameRule>[1]> = {}) => ({
  brandId: "brand_1",
  contentId: "content_new",
  contentType: "post" as const,
  title: "Metronom ile tempoyu tut",
  brief: "Uygulamanın metronom ekranını tanıt",
  signal: new AbortController().signal,
  slot: slotCtx(),
  library: library(),
  ...o,
});

describe("the series' device frame request", () => {
  it("a slot in a phone family asks for a required frame from the series", () => {
    expect(seriesDeviceRequest(slotCtx("iPhone").slot, undefined)).toEqual({
      required: true,
      source: "series",
    });
    // The family's measured frame (one of Apple's) names the model and colour.
    expect(seriesDeviceRequest(slotCtx("Cihaz · iPhone 18 Pro · Silver").slot, undefined)).toEqual({
      required: true,
      source: "series",
      model: "iPhone 18 Pro",
      colour: "Silver",
    });
    // A family without a phone, or no slot: nothing.
    const plain = slotCtx();
    if (plain.slot.family) plain.slot.family = { ...plain.slot.family, device: false };
    expect(seriesDeviceRequest(plain.slot, undefined)).toBeUndefined();
    expect(seriesDeviceRequest(null, undefined)).toBeUndefined();
  });

  it("the owner's word always wins, also 'no frame'", () => {
    const slot = slotCtx().slot;
    expect(seriesDeviceRequest(slot, { required: false, source: "owner" })).toEqual({
      required: false,
      source: "owner",
    });
    expect(seriesDeviceRequest(slot, { required: true, colour: "Silver" })).toEqual({
      required: true,
      colour: "Silver",
    });
  });
});

describe("the brand's own phone mockups (Gituar)", () => {
  it("ranks only cut-out, phone-shaped pictures of a screen / electronics", () => {
    const ranked = rankPhoneMockups([
      mockupAsset("m_ok", "Akor"),
      asset("shot", { originalFilename: "Screenshot 1.png", width: 1206, height: 2622 }),
      asset("square", {
        analysis: analysis({
          isCutout: true,
          aspectRatio: 1,
          tags: [{ id: "screenshot", label: "x", confidence: 0.9 }],
        }),
      }),
      { ...mockupAsset("gen", "x"), source: "generated" },
      { ...mockupAsset("trashed", "x"), deletedAt: NOW },
    ]);
    expect(ranked.map((c) => c.asset.id)).toEqual(["m_ok"]);
    expect(topicFit("metronom tempo 120 bpm", "Metronom ile tempoyu tut")).toBe(1);
  });

  it("prefers the brand's mockup: fits the topic, not the newest posts', placed like them", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand({ id: "brand_1" })] });
    const bytes = {
      m_recent: await png(554, 1000, "#112233", 0.9),
      m_tuner: await png(554, 1000, "#334455", 0.9),
      m_metro: await png(554, 1000, "#556677", 0.9),
      shot: await png(603, 1311, "#3366cc"),
    };
    state.assetRecords.push(
      mockupAsset("m_recent", "Metronom tempo"), // the family's newest post shows this one
      mockupAsset("m_tuner", "Akort tuner"),
      mockupAsset("m_metro", "Metronom tempo bpm"),
      asset("shot", { originalFilename: "Screenshot 2.png", width: 603, height: 1311 }),
    );
    for (const [id, b] of Object.entries(bytes))
      state.assets.set(id, { bytes: b, contentType: "image/png" });
    // The family's newest example (c10) carries m_recent in its "iPhone" layer (image key = SHA-1).
    const newest = PHONE_FAMILY?.examples[0]?.contentId as string;
    const key = createHash("sha1").update(bytes.m_recent).digest("hex");
    referencePost(state, newest, gituarSlide(key));

    const rule = await seriesDeviceFrameRule(deps(api), input());
    expect(rule?.mode).toBe("required");
    expect(rule?.source).toBe("series");
    expect(rule?.form).toBe("mockup");
    expect(rule?.screens).toEqual([]);
    expect(rule?.mockups?.map((m) => [m.mockup, m.assetId, m.alias, m.path])).toEqual([
      [1, "m_metro", "telefon-1", "/media/m_metro.png"],
      [2, "m_tuner", "telefon-2", "/media/m_tuner.png"],
    ]);
    // Placed like the reference: x -40, y 440, 1160 wide on 1080×1350.
    expect(rule?.mockupPlacement?.x).toBeCloseTo(-40 / 1080, 5);
    expect(rule?.mockupPlacement?.y).toBeCloseTo(440 / 1350, 5);
    expect(rule?.mockupPlacement?.w).toBeCloseTo(1160 / 1080, 5);

    const wecra = deviceFramePromptBlock(rule, "wecra", SIZE);
    expect(wecra).toContain("the brand's OWN phone mockup");
    expect(wecra).toContain('name: "iPhone"');
    expect(wecra).toContain('assetId: "m_metro"');
    expect(wecra).toContain("x: -40, y: 440, width: 1160");
    expect(deviceFramePromptBlock(rule, "html", SIZE)).toContain('src="/media/m_metro.png"');
    expect(deviceFramePromptBlock(rule, "code", SIZE)).toContain('sb.place(img, "@telefon-1"');
    expect(deviceFrameOutput(rule)).toMatchObject({
      mode: "required",
      source: "series",
      form: "mockup",
      mockups: ["m_metro", "m_tuner"],
    });
  });

  it("the P0 check accepts either form for a series frame, and nothing else", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand({ id: "brand_1" })] });
    state.assetRecords.push(mockupAsset("m_metro", "Metronom"));
    state.assets.set("m_metro", {
      bytes: await png(554, 1000, "#556677", 0.9),
      contentType: "image/png",
    });
    const rule = await seriesDeviceFrameRule(deps(api), input());
    expect(rule?.form).toBe("mockup");
    const slide = (html: string) => [{ slide: "slide-1", devices: [], text: html }];
    // HTML / SVG: the brand's mockup picture in the markup.
    expect(
      deviceFrameIssues(rule, slide('<img data-layer="iphone" src="/media/m_metro.png">'), "html"),
    ).toEqual([]);
    // Apple's bezel is fine too.
    expect(
      deviceFrameIssues(
        rule,
        [
          {
            slide: "slide-1",
            devices: [{ frameId: "iphone-18-pro-black-portrait", model: null, colour: null }],
          },
        ],
        "svg",
      ),
    ).toEqual([]);
    // Code: the picture's name in the run's record.
    expect(
      deviceFrameIssues(rule, [{ slide: "1", devices: [], pictures: "@telefon-1" }], "code"),
    ).toEqual([]);
    // Wecra: a picture layer named "iPhone", phone-shaped and large.
    const review = wecraReviewDevices([
      {
        slide: 1,
        height: 1350,
        layers: [{ id: "1:2", name: "iPhone", box: [-40, 440, 1160, 2095], fills: ["image(fit)"] }],
      },
    ]);
    expect(review[0]?.mockups).toBe(1);
    expect(deviceFrameIssues(rule, review, "wecra")).toEqual([]);
    // No phone at all: blocking.
    const missing = deviceFrameIssues(rule, slide("<div>Metronom</div>"), "html");
    expect(missing).toHaveLength(1);
    expect(missing[0]).toMatch(/^P0 device frame missing: the brand's series requires/);
    expect(missing[0]).toContain("/media/m_metro.png");
    // A small "iPhone" icon is no phone mockup.
    const icon = wecraReviewDevices([
      {
        slide: 1,
        height: 1350,
        layers: [{ name: "iPhone", box: [0, 0, 60, 110], fills: ["image"] }],
      },
    ]);
    expect(deviceFrameIssues(rule, icon, "wecra")).toHaveLength(1);
  });

  it("falls back to Apple's bezel with the brand's screenshots without such mockups", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand({ id: "brand_1" })] });
    state.assetRecords.push(
      asset("shot", { originalFilename: "Screenshot 2.png", width: 603, height: 1311 }),
    );
    state.assets.set("shot", { bytes: await png(603, 1311, "#3366cc"), contentType: "image/png" });
    const rule = await seriesDeviceFrameRule(deps(api), input());
    expect(rule?.mode).toBe("required");
    expect(rule?.source).toBe("series");
    expect(rule?.form).toBeUndefined();
    expect(rule?.frame?.id).toBe("iphone-18-pro-black-portrait");
    expect(rule?.screens.map((s) => s.assetId)).toEqual(["shot"]);
    const block = deviceFramePromptBlock(rule, "wecra", SIZE);
    expect(block).toContain("the brand's series requires it");
    expect(block).toContain('screenshotAssetId: "shot"');
    // The bezel is what the check wants then.
    expect(deviceFrameIssues(rule, [{ slide: "1", devices: [] }], "html")[0]).toMatch(
      /^P0 device frame missing: the brand's series requires the app screenshot inside Apple's/,
    );
  });

  it("uses the bezel when the family's references use Apple's bezel", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand({ id: "brand_1" })] });
    state.assetRecords.push(
      mockupAsset("m_metro", "Metronom"),
      asset("shot", { originalFilename: "Screenshot 2.png", width: 603, height: 1311 }),
    );
    state.assets.set("m_metro", {
      bytes: await png(554, 1000, "#556677", 0.9),
      contentType: "image/png",
    });
    state.assets.set("shot", { bytes: await png(603, 1311, "#3366cc"), contentType: "image/png" });
    const newest = PHONE_FAMILY?.examples[0]?.contentId as string;
    referencePost(
      state,
      newest,
      '<div data-layer="device" data-device="iphone-18-pro-black-portrait"><img src="/brand/device-frames/iphone-18-pro-black-portrait.png"></div>',
    );
    const rule = await seriesDeviceFrameRule(deps(api), input());
    expect(rule?.form).toBeUndefined();
    expect(rule?.screens.map((s) => s.assetId)).toEqual(["shot"]);
  });

  it("a series frame that cannot be made never fails the job", async () => {
    const { api } = createFakeApi({ brands: [fakeBrand({ id: "brand_1" })] });
    // No mockups, no screenshots; and no bezels on this Mac.
    expect(await seriesDeviceFrameRule(deps(api), input())).toBeNull();
    expect(await seriesDeviceFrameRule(deps(api), input({ library: noBezels() }))).toBeNull();
    // No slot (a story, no profile): nothing.
    expect(await seriesDeviceFrameRule(deps(api), input({ slot: null }))).toBeNull();
  });
});

// --- through the generate handler (HTML engine) ----------------------------------------------

const KIT_FIXTURES = fileURLToPath(
  new URL("../../../packages/design-kit/test/fixtures/", import.meta.url),
);
const typographic = readFileSync(path.join(KIT_FIXTURES, "slides/typographic.html"), "utf8");
const withMockup = typographic.replace(
  "</main>",
  '<img data-layer="iphone" data-type="image" src="/media/m_metro.png" alt="" style="position:absolute;left:-40px;top:440px;width:1160px;height:2094px;object-fit:contain">\n</main>',
);

function designResult(html: string): ClaudeCallResult {
  return {
    output: {
      slides: [{ id: "slide-1", html }],
      caption: "Tempo cebinde. #gituar",
      rationale: "Telefon odakta.",
      critique: [],
      changes: [],
    },
    text: "",
    model: "claude-opus-5-5",
    cliVersion: "2.1.292",
    usage: {
      inputTokens: 1,
      outputTokens: 1,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
      durationMs: 1,
      durationApiMs: 1,
      wallMs: 1,
    },
    rateLimit: undefined,
  };
}

const cleanReport = {
  schema: "studio.lint/1",
  kit: "0",
  contract: "v1",
  artboard: { width: 1080, height: 1350 },
  ok: true,
  summary: { errors: 0, warnings: 0, info: 0 },
  stages: { static: true, layout: true, pixel: true, render: true },
  issues: [],
  layers: [],
} as unknown as LintReport;

async function handlerSetup(designs: (i: number) => string, deviceFrame?: Record<string, unknown>) {
  const { api, state } = createFakeApi({ brands: [fakeBrand({ id: "brand_1" })] });
  state.contents.set("content_new", {
    id: "content_new",
    brandId: "brand_1",
    type: "post",
    title: "Metronom ile tempoyu tut",
    brief: "Uygulamanın metronom ekranını tanıt",
    status: "draft",
    targetPlatforms: ["instagram"],
    caption: "",
    currentVersion: null,
    approval: null,
    createdAt: NOW,
    updatedAt: NOW,
  });
  state.assetRecords.push(mockupAsset("m_metro", "Metronom tempo"));
  state.assets.set("m_metro", {
    bytes: await png(554, 1000, "#556677", 0.9),
    contentType: "image/png",
  });
  // The stored series profile: the new post falls in the phone family ("Özellik").
  const stored = {
    brandId: "brand_1",
    profile: PROFILE,
    settings: { disabledFamilies: [], rhythm: "auto", customGrounds: [] },
    next: null,
    updatedAt: NOW,
  };
  (api.client as unknown as Record<string, unknown>).brandSeries = {
    get: async () => stored,
    refresh: async () => ({}),
  };
  const calls: ClaudeCallOptions[] = [];
  const runner: ClaudeRunner = async (o) => {
    calls.push(o);
    return designResult(designs(calls.length));
  };
  const jpeg = new Uint8Array(
    await sharp({ create: { width: 1080, height: 1350, channels: 3, background: "#fff" } })
      .jpeg()
      .toBuffer(),
  );
  const renderer: SlideRenderer = {
    async renderAndLint() {
      return {
        jpeg,
        pixelWidth: 1080,
        pixelHeight: 1350,
        deviceScaleFactor: 1,
        network: { blocked: [], missing: [] },
        served: [],
        timings: { contextMs: 1, loadMs: 1, assetsMs: 1, screenshotMs: 1, encodeMs: 1, totalMs: 5 },
        report: cleanReport,
      };
    },
  };
  const deps: ContentGenerateDeps = {
    api,
    gate: new ClaudeGate({ runner }),
    settings: loadAgentSettings({}),
    logger: silentLogger,
    health: () => ({ state: "ok", message: "ok", checkedAt: NOW }),
    stateDir: mkdtempSync(path.join(tmpdir(), "worker-series-device-")),
    renderer: () => renderer,
    checkModelCaller: null,
    checkVisionRoute: null,
    designCraft: { directions: false, judge: false, references: true },
    deviceFrameLibrary: library(),
  };
  const job: Job = {
    id: "job_series_device",
    type: "content.generate",
    status: "running",
    payload: {
      brandId: "brand_1",
      contentId: "content_new",
      brief: "Uygulamanın metronom ekranını tanıt",
      engine: "html",
      planItem: { planId: "plan_x", itemId: "item_x", date: null, pillar: "Özellik" },
      ...(deviceFrame ? { deviceFrame } : {}),
    },
    brandId: "brand_1",
    contentId: "content_new",
    createdAt: NOW,
    updatedAt: NOW,
  };
  const ctx: JobContext = {
    jobId: job.id,
    job,
    attempt: 1,
    workerId: "mac",
    signal: new AbortController().signal,
    progress: () => {},
    log: () => {},
  };
  return { state, calls, handler: createContentGenerateHandler(deps), job, ctx };
}

const textOf = (c: ClaudeCallOptions | undefined) =>
  (c?.content ?? []).map((b) => (b.type === "text" ? b.text : "")).join("\n");

describe("the generate handler: the series asks for the phone", () => {
  it("a post in the phone family must show the brand's mockup (no word from the owner)", async () => {
    const t = await handlerSetup((n) => (n === 1 ? typographic : withMockup));
    const out = (await t.handler.run(t.job.payload as never, t.ctx)) as Record<string, unknown>;
    const generate = textOf(t.calls[0]);
    expect(generate).toContain("<series_slot>");
    expect(generate).toContain("the brand's OWN phone mockup");
    expect(generate).toContain('src="/media/m_metro.png"');
    expect(generate).toContain("The brand's own phone mockup 1 (the device frame of its series)");
    // The first design had no phone: sent back as P0.
    expect(textOf(t.calls[1])).toContain("P0 device frame missing: the brand's series requires");
    expect(t.state.versionCreates[0]?.slides[0]?.html ?? "").toContain("/media/m_metro.png");
    expect(out).toMatchObject({
      errors: 0,
      deviceFrame: { mode: "required", source: "series", form: "mockup", mockups: ["m_metro"] },
    });
  });

  it("the owner's 'no frame' wins over the series", async () => {
    const t = await handlerSetup(() => typographic, { required: false, source: "owner" });
    const out = (await t.handler.run(t.job.payload as never, t.ctx)) as Record<string, unknown>;
    const generate = textOf(t.calls[0]);
    expect(generate).toContain("NO DEVICE FRAME (the owner asked for none)");
    expect(generate).not.toContain("the brand's OWN phone mockup");
    for (const c of t.calls) expect(textOf(c)).not.toContain("P0 device frame missing");
    expect(out).toMatchObject({ deviceFrame: { mode: "forbidden", source: "owner" } });
  });
});
