/**
 * The device frame the owner asks for in the chat (plan Faz C): the Turkish words and the
 * attachments → the generation's `deviceFrame` (generate_post / revise_post), the worker's rule
 * (bezels on this Mac, the screens, what cannot be made fails before any model call) and the HTML
 * engine honouring it with a fake design model: a design without the frame goes back to be fixed,
 * one that never gets it is not stored. The SVG, code and Wecra engines have theirs in their own
 * test files (svg-engine, code-engine, wecra-loop).
 */
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Asset, Content, ContentVersion, ConversationAlias, Job } from "@studio/contract";
import {
  DEVICE_FRAMES,
  type DeviceFrame,
  deviceFrameHtml,
  findDeviceFrame,
} from "@studio/design-kit/device-frames";
import type { LintReport } from "@studio/design-kit/lint";
import { deviceFrameLibrary } from "@studio/design-kit/render";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { loadAgentSettings } from "../src/agent.ts";
import {
  deviceFrameFromWords,
  type OwnerMessage,
  resolveDeviceFrameRequest,
} from "../src/chat/device-frame.ts";
import { StudioToolExecutor } from "../src/chat/tools.ts";
import { ownerMessageOf } from "../src/chat/turn.ts";
import { TurnWriter } from "../src/chat/writer.ts";
import { ClaudeGate } from "../src/claude/gate.ts";
import type { ClaudeCallOptions, ClaudeCallResult, ClaudeRunner } from "../src/claude/runner.ts";
import {
  deviceFrameIssues,
  deviceFramePromptBlock,
  resolveDeviceFrameRule,
} from "../src/generate/device-request.ts";
import { type ContentGenerateDeps, createContentGenerateHandler } from "../src/generate/handler.ts";
import type { SlideRenderer } from "../src/generate/pipeline.ts";
import { silentLogger } from "../src/log.ts";
import type { JobContext } from "../src/registry.ts";
import { createFakeApi, fakeBrand, NOW } from "./fake-api.ts";

const frame = (id: string) => findDeviceFrame({ id }) as DeviceFrame;
const BLACK = frame("iphone-18-pro-black-portrait");
const SILVER = frame("iphone-18-pro-silver-portrait");

/** A bezel folder with synthetic files standing in for manifest frames. */
function library(frames: readonly DeviceFrame[] = DEVICE_FRAMES) {
  const dir = mkdtempSync(path.join(tmpdir(), "device-frames-"));
  const bytes = new Uint8Array(64).fill(7);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  for (const f of frames) writeFileSync(path.join(dir, f.file), bytes);
  return deviceFrameLibrary(
    dir,
    frames.map((f) => ({ ...f, bytes: bytes.byteLength, sha256 })),
  );
}

async function screenPng(width = 120, height = 260): Promise<Uint8Array> {
  return new Uint8Array(
    await sharp({ create: { width, height, channels: 3, background: "#3366cc" } })
      .png()
      .toBuffer(),
  );
}

function post(overrides: Partial<Content> = {}): Content {
  return {
    id: "content_1",
    brandId: "brand_1",
    type: "post",
    title: "Akor uygulaması",
    brief: "Uygulamanın akor ekranını tanıt",
    status: "draft",
    targetPlatforms: ["instagram"],
    caption: "",
    currentVersion: null,
    approval: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

const alias = (name: string, assetId: string): ConversationAlias => ({
  id: `alias_${name}`,
  conversationId: "conv_1",
  alias: name,
  previousAliases: [],
  assetId,
  kind: "image",
  mimeType: "image/png",
  width: 1206,
  height: 2622,
  filename: `${name}.png`,
  contentPath: `/api/assets/${assetId}/content`,
  messageId: "msg_1",
  createdAt: NOW,
  updatedAt: NOW,
});

function executor(owner: OwnerMessage | null, init: Parameters<typeof createFakeApi>[0] = {}) {
  const { api, state } = createFakeApi({ brands: [fakeBrand({ id: "brand_1" })], ...init });
  state.aliases.set("conv_1", [alias("ekran", "asset_shot_a"), alias("ekran-2", "asset_shot_b")]);
  const signal = new AbortController().signal;
  const writer = new TurnWriter({ api, runId: "run_1", attempt: 1, signal, flushIntervalMs: 5 });
  const ex = new StudioToolExecutor({
    api,
    writer,
    runId: "run_1",
    conversationId: "conv_1",
    initialBrandId: "brand_1",
    initialOpenPlan: null,
    aliases: [],
    signal,
    ownerMessage: owner,
  });
  return { api, state, ex };
}

const attachment = (assetId: string, filename: string, width = 1206, height = 2622) => ({
  assetId,
  mimeType: "image/png",
  filename,
  width,
  height,
});

describe("the owner's words (Turkish)", () => {
  it("asks for a frame, with the model, colour and orientation named around it", () => {
    expect(deviceFrameFromWords("Bu postu cihaz çerçevesi kullanarak yap")).toEqual({
      required: true,
      mentionsScreens: false,
    });
    expect(deviceFrameFromWords("uygulamayı telefon içinde göster")).toMatchObject({
      required: true,
    });
    expect(deviceFrameFromWords("iPad çerçevesiyle, yatay olsun")).toMatchObject({
      required: true,
      model: 'iPad Pro (M5) 11"',
      orientation: "landscape",
    });
    expect(deviceFrameFromWords("iPad 13 çerçevesi, uzay siyahı")).toMatchObject({
      model: 'iPad Pro (M5) 13"',
      colour: "Space Black",
    });
    expect(deviceFrameFromWords("iPhone Pro Max çerçevesinde buz mavisi")).toMatchObject({
      model: "iPhone 18 Pro Max",
      colour: "Glacier",
    });
    expect(
      deviceFrameFromWords("bu ekran görüntülerini gümüş telefon çerçevesinde göster"),
    ).toEqual({ required: true, colour: "Silver", mentionsScreens: true });
    expect(deviceFrameFromWords("bordo iPhone kasasıyla")).toMatchObject({ colour: "Burgundy" });
    expect(deviceFrameFromWords("siyah cihaz çerçevesi")).toMatchObject({ colour: "Black" });
  });

  it("reads a colour only near the request, and nothing without one", () => {
    expect(
      deviceFrameFromWords(
        "Beyaz arka plan olsun. Başlık büyük. Uygulamayı telefon içinde göster.",
      ),
    ).toEqual({ required: true, mentionsScreens: false });
    expect(deviceFrameFromWords("Hasat postu, beyaz çerçeveli bir kart tasarımı")).toBeNull();
    expect(deviceFrameFromWords("Instagram için kare post")).toBeNull();
  });

  it("removes a frame, and in a revision 'çerçeve' alone is the device", () => {
    expect(deviceFrameFromWords("çerçeveyi kaldır", { hasDevice: true })).toEqual({
      required: false,
      mentionsScreens: false,
    });
    expect(deviceFrameFromWords("telefon çerçevesini kaldır")).toMatchObject({ required: false });
    expect(deviceFrameFromWords("çerçevesiz olsun")).toMatchObject({ required: false });
    expect(deviceFrameFromWords("çerçeveyi gümüş yap", { hasDevice: true })).toEqual({
      required: true,
      colour: "Silver",
      mentionsScreens: false,
    });
    // Without a device in the post, "çerçeve" is a border, not a bezel.
    expect(deviceFrameFromWords("çerçeveyi gümüş yap")).toBeNull();
  });

  it("canonicalises the agent's input; an unknown colour is refused with the catalogue", async () => {
    const resolveScreenshot = async (ref: string) => ref.replace(/^@/, "asset_");
    expect(
      await resolveDeviceFrameRequest(
        { required: true, colour: "buz mavisi", orientation: "dikey", screenshots: ["@a", "@b"] },
        { resolveScreenshot },
      ),
    ).toEqual({
      required: true,
      colour: "Glacier",
      orientation: "portrait",
      screenshotAssetIds: ["asset_a", "asset_b"],
      source: "owner",
    });
    await expect(
      resolveDeviceFrameRequest(
        { required: true, model: "iPhone", colour: "uzay siyahı" },
        { resolveScreenshot },
      ),
    ).rejects.toThrow(/Böyle bir cihaz çerçevesi yok.*iPhone 18 Pro: Black/);
    expect(await resolveDeviceFrameRequest(undefined, { resolveScreenshot })).toBeUndefined();
  });

  it("reads the turn's own message: its text and attachments", () => {
    expect(
      ownerMessageOf({
        id: "msg_1",
        conversationId: "conv_1",
        role: "user",
        parts: [
          { type: "text", text: "Bunları telefon içinde göster" },
          {
            type: "attachment",
            assetId: "asset_1",
            kind: "image",
            mimeType: "image/png",
            width: 1206,
            height: 2622,
            filename: "IMG_1.png",
            alias: "ekran",
          },
        ],
        createdAt: NOW,
      } as never),
    ).toEqual({
      text: "Bunları telefon içinde göster",
      attachments: [
        {
          assetId: "asset_1",
          alias: "ekran",
          mimeType: "image/png",
          filename: "IMG_1.png",
          width: 1206,
          height: 2622,
        },
      ],
    });
    expect(ownerMessageOf(undefined)).toBeNull();
  });
});

describe("generate_post / revise_post → the generation's deviceFrame", () => {
  it("the owner's words and attached screenshots make the frame required (agent left it out)", async () => {
    const { state, ex } = executor({
      text: "Bu ekran görüntülerini gümüş iPhone çerçevesi içinde göster, karusel olsun",
      attachments: [attachment("asset_s1", "IMG_0001.png"), attachment("asset_s2", "x.png")],
    });
    const res = await ex.execute("generate_post", {
      brief: "Uygulamanın iki ekranı",
      type: "carousel",
      engine: "html",
    });
    expect(res.isError, JSON.stringify(res.data)).toBe(false);
    expect(state.jobs[0]?.payload.deviceFrame).toEqual({
      required: true,
      model: "iPhone 18 Pro",
      colour: "Silver",
      screenshotAssetIds: ["asset_s1", "asset_s2"],
      source: "owner",
    });
    expect(res.data).toMatchObject({
      deviceFrame: "cihaz çerçevesi: iPhone 18 Pro, Silver; 2 ekran görüntüsü (sohbetteki)",
    });
  });

  it("takes the agent's fields (@aliases as screens, Turkish colour) and fills the rest from the words", async () => {
    const { state, ex } = executor({
      text: "iPad çerçevesiyle göster, yatay",
      attachments: [],
    });
    const res = await ex.execute("generate_post", {
      brief: "Tablet ekranı",
      engine: "svg",
      deviceFrame: { required: true, colour: "gümüş", screenshots: ["@ekran-2"] },
    });
    expect(res.isError, JSON.stringify(res.data)).toBe(false);
    expect(state.jobs[0]?.payload.deviceFrame).toEqual({
      required: true,
      model: 'iPad Pro (M5) 11"',
      colour: "Silver",
      orientation: "landscape",
      screenshotAssetIds: ["asset_shot_b"],
      source: "owner",
    });
  });

  it("uses only attachments that are screens when the words do not point at them", async () => {
    const { state, ex } = executor({
      text: "Yeni özelliği cihaz çerçevesi kullanarak anlat",
      attachments: [
        attachment("asset_logo", "logo.png", 800, 800),
        attachment("asset_phone", "akor.png", 1206, 2622),
      ],
    });
    await ex.execute("generate_post", { brief: "Yeni özellik", engine: "code" });
    expect(state.jobs[0]?.payload.deviceFrame).toEqual({
      required: true,
      screenshotAssetIds: ["asset_phone"],
      source: "owner",
    });
  });

  it("names no frame when nobody asked for one", async () => {
    const { state, ex } = executor({ text: "Hasat postu üret", attachments: [] });
    await ex.execute("generate_post", { brief: "Hasat", engine: "html" });
    expect(state.jobs[0]?.payload).not.toHaveProperty("deviceFrame");
  });

  it("refuses an iPhone in Space Black (only the iPad comes in it)", async () => {
    const { state, ex } = executor({ text: "uzay siyahı iPhone çerçevesi", attachments: [] });
    const res = await ex.execute("generate_post", { brief: "x", engine: "html" });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.data)).toContain("Böyle bir cihaz çerçevesi yok");
    expect(state.jobs).toEqual([]);
  });

  function framedPost(owner: OwnerMessage) {
    const html = `<!doctype html><html><body><main data-artboard>${deviceFrameHtml({
      frame: BLACK,
      screenshot: "/media/asset_shot_a.png",
      x: 290,
      y: 420,
      width: 500,
    })}</main></body></html>`;
    const content = post({
      currentVersion: { id: "ver_1", version: 1, contentHash: "a".repeat(64) },
    });
    const version: ContentVersion = {
      id: "ver_1",
      contentId: content.id,
      version: 1,
      origin: "generated",
      contentHash: "a".repeat(64),
      slideCount: 1,
      note: null,
      jobId: "job_old",
      createdAt: NOW,
      updatedAt: NOW,
      slides: [{ html, width: 1080, height: 1350, renderedAssetId: null, layers: null }],
    };
    const c = executor(owner);
    c.state.contents.set(content.id, content);
    c.state.versions.push(version);
    return c;
  }

  it("revise_post: 'çerçeveyi gümüş yap' changes the colour; 'çerçeveyi kaldır' removes it", async () => {
    const silver = framedPost({ text: "çerçeveyi gümüş yap", attachments: [] });
    const r1 = await silver.ex.execute("revise_post", {
      contentId: "content_1",
      instruction: "Çerçeve gümüş olsun",
    });
    expect(r1.isError, JSON.stringify(r1.data)).toBe(false);
    expect(silver.state.jobs[0]?.payload).toMatchObject({
      baseVersion: 1,
      instructions: "Çerçeve gümüş olsun",
      deviceFrame: { required: true, colour: "Silver", source: "owner" },
    });

    const removed = framedPost({ text: "çerçeveyi kaldır", attachments: [] });
    await removed.ex.execute("revise_post", { contentId: "content_1", instruction: "Kaldır" });
    expect(removed.state.jobs[0]?.payload.deviceFrame).toEqual({
      required: false,
      source: "owner",
    });

    // The agent's own field (no words needed).
    const agent = framedPost({ text: "tamam", attachments: [] });
    await agent.ex.execute("revise_post", {
      contentId: "content_1",
      instruction: "iPad'e geç",
      deviceFrame: { required: true, model: "iPad Pro 13" },
    });
    expect(agent.state.jobs[0]?.payload.deviceFrame).toEqual({
      required: true,
      model: 'iPad Pro (M5) 13"',
      source: "owner",
    });
  });
});

// --- the worker's rule ----------------------------------------------------------------------

function ruleDeps(api: ReturnType<typeof createFakeApi>["api"]) {
  return { api, settings: { imageMaxBytes: 25_000_000 }, logger: silentLogger };
}

describe("the generation's rule (worker)", () => {
  it("loads the owner's exact screens in order and picks the named bezel", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    state.assets.set("asset_s1", { bytes: await screenPng(), contentType: "image/png" });
    state.assets.set("asset_s2", { bytes: await screenPng(260, 120), contentType: "image/png" });
    const rule = await resolveDeviceFrameRule(ruleDeps(api), {
      brandId: "brand_1",
      request: { required: true, colour: "Silver", screenshotAssetIds: ["asset_s1", "asset_s2"] },
      revision: false,
      signal: new AbortController().signal,
      library: library(),
    });
    expect(rule?.frame?.id).toBe("iphone-18-pro-silver-portrait");
    expect(rule?.exactScreens).toBe(true);
    expect(rule?.screens.map((s) => [s.screen, s.assetId, s.path, s.orientation, s.alias])).toEqual(
      [
        [1, "asset_s1", "/media/asset_s1.png", "portrait", "ekran-1"],
        [2, "asset_s2", "/media/asset_s2.png", "landscape", "ekran-2"],
      ],
    );
    // Each engine gets its own way to make it, with the screens.
    const html = deviceFramePromptBlock(rule, "html", { width: 1080, height: 1350 });
    expect(html).toContain("DEVICE FRAME: REQUIRED");
    expect(html).toContain(
      "screen 2: /media/asset_s2.png (260x120, landscape) → bezel iphone-18-pro-silver-landscape",
    );
    expect(html).toContain('data-device="iphone-18-pro-silver-portrait"');
    expect(deviceFramePromptBlock(rule, "code", { width: 1080, height: 1350 })).toContain(
      'sb.device(img, "@ekran-1"',
    );
    expect(deviceFramePromptBlock(rule, "wecra", { width: 1080, height: 1350 })).toContain(
      'screenshotAssetId: "asset_s1"',
    );
  });

  it("picks the brand's best screenshots when the owner attached none", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    state.assetRecords.push({
      id: "asset_lib",
      brandId: "brand_1",
      kind: "image",
      source: "upload",
      objectKey: "brands/brand_1/asset_lib",
      mimeType: "image/png",
      bytes: 1,
      sha256: "f".repeat(64),
      width: 1206,
      height: 2622,
      durationMs: null,
      originalFilename: "Screenshot 2026-11-20.png",
      createdAt: NOW,
      deletedAt: null,
      analysis: null,
    } as Asset);
    state.assets.set("asset_lib", { bytes: await screenPng(), contentType: "image/png" });
    const rule = await resolveDeviceFrameRule(ruleDeps(api), {
      brandId: "brand_1",
      request: { required: true },
      revision: false,
      signal: new AbortController().signal,
      library: library(),
    });
    expect(rule?.frame?.id).toBe("iphone-18-pro-black-portrait");
    expect(rule?.exactScreens).toBe(false);
    expect(rule?.screens.map((s) => s.assetId)).toEqual(["asset_lib"]);
  });

  it("fails with the reason when it cannot be made: no bezels, no screenshot, no such bezel", async () => {
    const { api } = createFakeApi({ brands: [fakeBrand()] });
    const base = { brandId: "brand_1", revision: false, signal: new AbortController().signal };
    await expect(
      resolveDeviceFrameRule(ruleDeps(api), {
        ...base,
        request: { required: true },
        library: deviceFrameLibrary(null),
      }),
    ).rejects.toThrow(/İstenen cihaz çerçevesi kullanılamadı.*yüklü değil.*Post üretilmedi/);
    await expect(
      resolveDeviceFrameRule(ruleDeps(api), {
        ...base,
        request: { required: true },
        library: library(),
      }),
    ).rejects.toThrow(/ekran görüntüsü.*Post üretilmedi/);
    // A revision keeps the screen its design shows: no screenshot is fine there.
    const kept = await resolveDeviceFrameRule(ruleDeps(api), {
      ...base,
      revision: true,
      request: { required: true, colour: "Silver" },
      library: library(),
    });
    expect(kept?.screens).toEqual([]);
    expect(deviceFramePromptBlock(kept, "svg", { width: 1080, height: 1350 })).toContain(
      "Keep the app screenshot the design already shows",
    );
    await expect(
      resolveDeviceFrameRule(ruleDeps(api), {
        ...base,
        revision: true,
        request: { required: true, colour: "Silver" },
        library: library([BLACK]),
      }),
    ).rejects.toThrow(/bu Mac'te yok.*iPhone 18 Pro: Black/);
    // Forbidden needs nothing from the Mac.
    expect(
      await resolveDeviceFrameRule(ruleDeps(api), {
        ...base,
        request: { required: false },
        library: deviceFrameLibrary(null),
      }),
    ).toMatchObject({ mode: "forbidden", screens: [] });
  });

  it("checks a design: missing, wrong colour, a screen left out, one that should be gone", async () => {
    const rule = {
      mode: "required" as const,
      source: "owner" as const,
      model: null,
      colour: "Silver",
      orientation: null,
      frame: SILVER,
      screens: [
        {
          assetId: "asset_s1",
          screen: 1,
          alias: "ekran-1",
          path: "/media/asset_s1.png",
          width: 120,
          height: 260,
          mimeType: "image/png",
          attached: true,
          orientation: "portrait" as const,
          bytes: new Uint8Array(),
        },
      ],
      exactScreens: true,
      available: DEVICE_FRAMES,
    };
    expect(deviceFrameIssues(rule, [{ slide: "slide-1", devices: [] }], "html")[0]).toMatch(
      /^P0 device frame missing/,
    );
    const black = { frameId: BLACK.id, model: BLACK.model, colour: BLACK.colour };
    const issues = deviceFrameIssues(
      rule,
      [{ slide: "slide-1", devices: [black], text: "/media/other.png" }],
      "html",
    );
    expect(issues).toHaveLength(2);
    expect(issues[0]).toContain("asked for Silver, but the design uses iPhone 18 Pro Black");
    expect(issues[1]).toContain("/media/asset_s1.png");
    const silver = { frameId: SILVER.id, model: SILVER.model, colour: SILVER.colour };
    expect(
      deviceFrameIssues(
        rule,
        [{ slide: "slide-1", devices: [silver], text: "/media/asset_s1.png" }],
        "html",
      ),
    ).toEqual([]);
    const forbidden = { ...rule, mode: "forbidden" as const };
    expect(deviceFrameIssues(forbidden, [{ slide: "slide-2", devices: [silver] }], "svg")).toEqual([
      "P0 device frame: the owner asked for NO device frame, but slide-2 still show(s) one: remove it.",
    ]);
  });
});

// --- the HTML engine ------------------------------------------------------------------------

const KIT_FIXTURES = fileURLToPath(
  new URL("../../../packages/design-kit/test/fixtures/", import.meta.url),
);
const typographic = readFileSync(path.join(KIT_FIXTURES, "slides/typographic.html"), "utf8");
const withDevice = (f: DeviceFrame, shot: string) =>
  typographic.replace(
    "</main>",
    `${deviceFrameHtml({ frame: f, screenshot: shot, x: 560, y: 520, width: 420 })}\n</main>`,
  );

function designResult(html: string): ClaudeCallResult {
  return {
    output: {
      slides: [{ id: "slide-1", html }],
      caption: "Akorlar cebinde. #gituar",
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

async function htmlSetup(designs: (i: number) => string) {
  const { api, state } = createFakeApi({ brands: [fakeBrand()] });
  state.contents.set("content_1", post());
  state.assets.set("asset_shot", { bytes: await screenPng(), contentType: "image/png" });
  const calls: ClaudeCallOptions[] = [];
  const runner: ClaudeRunner = async (o) => {
    calls.push(o);
    return designResult(designs(calls.length));
  };
  const served: string[] = [];
  const jpeg = new Uint8Array(
    await sharp({ create: { width: 1080, height: 1350, channels: 3, background: "#fff" } })
      .jpeg()
      .toBuffer(),
  );
  const renderer: SlideRenderer = {
    async renderAndLint(req) {
      for (const p of ["/media/asset_shot.png", `/brand/device-frames/${SILVER.file}`]) {
        const got = await req.resolver?.resolve(p);
        if (got) served.push(p);
      }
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
    stateDir: mkdtempSync(path.join(tmpdir(), "worker-device-")),
    renderer: () => renderer,
    checkModelCaller: null,
    checkVisionRoute: null,
    designCraft: { directions: false, judge: false, references: false },
    deviceFrameLibrary: library(),
  };
  const job: Job = {
    id: "job_device",
    type: "content.generate",
    status: "running",
    payload: {
      brandId: "brand_1",
      contentId: "content_1",
      brief: "Uygulamanın akor ekranını tanıt",
      engine: "html",
      deviceFrame: { required: true, colour: "Silver", screenshotAssetIds: ["asset_shot"] },
    },
    brandId: "brand_1",
    contentId: "content_1",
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
  return { api, state, calls, served, handler: createContentGenerateHandler(deps), job, ctx };
}

const textOf = (c: ClaudeCallOptions | undefined) =>
  (c?.content ?? []).map((b) => (b.type === "text" ? b.text : "")).join("\n");

describe("the HTML engine honours a required device frame", () => {
  it("sends a design without the frame back, then stores the framed one", async () => {
    const t = await htmlSetup((n) =>
      n === 1 ? typographic : withDevice(SILVER, "/media/asset_shot.png"),
    );
    const out = (await t.handler.run(t.job.payload as never, t.ctx)) as Record<string, unknown>;
    expect(t.calls.map((c) => c.label)).toEqual([
      "content-ontent_1-generate",
      "content-ontent_1-revise",
    ]);
    // The brief carries the requirement with the owner's screen; the screen is shown to the model.
    const generate = textOf(t.calls[0]);
    expect(generate).toContain("DEVICE FRAME: REQUIRED (the owner asked for it");
    expect(generate).toContain('src="/media/asset_shot.png"');
    expect(generate).toContain("/brand/device-frames/iphone-18-pro-silver-portrait.png");
    expect(generate).toContain("App screenshot 1 for the device frame = /media/asset_shot.png");
    expect(t.calls[0]?.content.filter((b) => b.type === "image")).toHaveLength(1);
    // The missing frame is a blocking problem the revise pass is told about.
    expect(textOf(t.calls[1])).toContain("P0 device frame missing");
    // The screen and the bezel are served to the renderer.
    expect(t.served).toContain("/media/asset_shot.png");
    expect(t.served).toContain(`/brand/device-frames/${SILVER.file}`);
    const stored = t.state.versionCreates[0]?.slides[0]?.html ?? "";
    expect(stored).toContain('data-device="iphone-18-pro-silver-portrait"');
    expect(out).toMatchObject({
      errors: 0,
      deviceFrame: {
        mode: "required",
        frameId: "iphone-18-pro-silver-portrait",
        screens: ["asset_shot"],
      },
    });
  });

  it("never stores a design that still has no frame", async () => {
    const t = await htmlSetup(() => typographic);
    await expect(t.handler.run(t.job.payload as never, t.ctx)).rejects.toThrow(
      /İstenen cihaz çerçevesi \(iPhone 18 Pro, Silver\) tasarıma konamadı/,
    );
    expect(t.state.versionCreates).toEqual([]);
  });

  it("fails before any model call when the bezels are not on this Mac", async () => {
    const t = await htmlSetup(() => typographic);
    const handler = createContentGenerateHandler({
      api: t.api,
      gate: new ClaudeGate({
        runner: async () => {
          throw new Error("no model call expected");
        },
      }),
      settings: loadAgentSettings({}),
      logger: silentLogger,
      health: () => ({ state: "ok", message: "ok", checkedAt: NOW }),
      stateDir: mkdtempSync(path.join(tmpdir(), "worker-device-")),
      renderer: () => {
        throw new Error("no render expected");
      },
      checkModelCaller: null,
      checkVisionRoute: null,
      deviceFrameLibrary: deviceFrameLibrary(null),
    });
    await expect(handler.run(t.job.payload as never, t.ctx)).rejects.toThrow(
      /Cihaz çerçeveleri yüklü değil/,
    );
  });
});
