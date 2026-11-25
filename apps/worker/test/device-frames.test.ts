/**
 * Device frames on the worker (plan Faz C): finding the vendored bezel folder (env, Studio.app's
 * host, the repo; missing → nothing), the brand's app screenshots (C3: Vision's `screenshot` tag,
 * never a cut-out mockup or a generated file), the Wecra tool's worker half (missing bezels or
 * screenshots → "yüklü değil" / no screenshot, the bezel stored once as the brand's media), the
 * brand resolver serving `/brand/device-frames/`, the SVG sanitiser keeping the helper's markup,
 * and `studio_brand.device` drawing a screenshot inside a bezel with a real Python (skipped
 * without python3 + Pillow + numpy), and without the bezels.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Asset } from "@studio/contract";
import {
  DEVICE_FRAMES,
  DEVICE_FRAMES_MISSING,
  DEVICE_SCREENSHOT_MISSING,
  type DeviceFrame,
  deviceFrameHtml,
  deviceFrameSvg,
  findDeviceFrame,
  measureBezel,
} from "@studio/design-kit/device-frames";
import { createSlideHtml } from "@studio/design-kit/document";
import {
  combineResolvers,
  createMemoryResolver,
  createRenderer,
  decodePngRgba,
  deviceFrameLibrary,
  encodePngRgba,
} from "@studio/design-kit/render";
import { afterAll, afterEach, describe, expect, inject, it } from "vitest";
import type { StudioApi } from "../src/api.ts";
import {
  findDeviceFramesDir,
  linkDeviceFrames,
  rankScreenshots,
  resetDeviceFrames,
} from "../src/device-frames.ts";
import { buildBrandContext } from "../src/generate/brand.ts";
import { codeEngineDir } from "../src/generate/code/runtime.ts";
import { prepareSvgSlide } from "../src/generate/svg/document.ts";
import { prepareDeviceFrameCall } from "../src/generate/wecra/device-frame.ts";
import { fakeBrand, NOW } from "./fake-api.ts";

const PRO = findDeviceFrame({ id: "iphone-18-pro-black-portrait" }) as DeviceFrame;

function asset(over: Partial<Asset> & { id: string }): Asset {
  return {
    brandId: "brand_1",
    kind: "image",
    source: "upload",
    objectKey: `brands/brand_1/${over.id}`,
    mimeType: "image/png",
    bytes: 1000,
    sha256: "f".repeat(64),
    width: 1206,
    height: 2622,
    durationMs: null,
    originalFilename: `${over.id}.png`,
    createdAt: NOW,
    deletedAt: null,
    analysis: null,
    ...over,
  };
}

const analysis = (tags: [string, number][], extra: Partial<NonNullable<Asset["analysis"]>> = {}) =>
  ({
    status: "complete",
    tags: tags.map(([id, confidence]) => ({ id, label: id, confidence })),
    text: "09:41 Akorlar Kapo Ton",
    colors: [],
    orientation: "portrait",
    aspectRatio: 1206 / 2622,
    isCutout: false,
    isLogoLike: false,
    caption: null,
    hasFeaturePrint: false,
    note: null,
    analyzedAt: NOW,
    ...extra,
  }) as NonNullable<Asset["analysis"]>;

/** A small API: the brand's assets (searchable), uploads recorded with their real SHA-256. */
function fakeApi(assets: Asset[]) {
  const uploads: { filename?: string; source?: string; kind?: string; bytes: number }[] = [];
  const lists: Record<string, unknown>[] = [];
  const api = {
    baseUrl: "http://fake",
    downloadAsset: async () => ({ bytes: new Uint8Array(), contentType: "image/png" }),
    client: {
      assets: {
        list: async (query: { brandId?: string; kind?: string; q?: string }) => {
          lists.push(query);
          const q = (query.q ?? "").toLowerCase();
          return {
            items: assets.filter(
              (a) =>
                (!query.kind || a.kind === query.kind) &&
                (!q ||
                  (a.originalFilename ?? "").toLowerCase().includes(q) ||
                  (a.analysis?.tags ?? []).some(
                    (t) => t.id.includes(q) || t.label.toLowerCase().includes(q),
                  )),
            ),
            nextCursor: null,
          };
        },
        upload: async (input: {
          brandId: string;
          kind?: string;
          source?: string;
          filename?: string;
          file: Blob;
        }) => {
          const bytes = new Uint8Array(await input.file.arrayBuffer());
          uploads.push({
            ...(input.filename ? { filename: input.filename } : {}),
            ...(input.source ? { source: input.source } : {}),
            ...(input.kind ? { kind: input.kind } : {}),
            bytes: bytes.byteLength,
          });
          const a = asset({
            id: `bezel_${uploads.length}`,
            source: "generated",
            originalFilename: input.filename ?? null,
            sha256: createHash("sha256").update(bytes).digest("hex"),
          });
          assets.push(a);
          return a;
        },
      },
    },
  };
  return { api: api as unknown as StudioApi, uploads, lists };
}

/** A bezel folder with a synthetic file standing in for one manifest frame. */
function folderWith(frame: DeviceFrame): { dir: string; frame: DeviceFrame } {
  const dir = mkdtempSync(path.join(tmpdir(), "device-frames-"));
  const bytes = new Uint8Array(64).fill(7);
  writeFileSync(path.join(dir, frame.file), bytes);
  return {
    dir,
    frame: {
      ...frame,
      bytes: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    },
  };
}

afterEach(() => {
  delete process.env.STUDIO_DEVICE_FRAMES_DIR;
  resetDeviceFrames();
});

describe("the bezel folder", () => {
  it("is found from the env, beside the bundled worker, or not at all", () => {
    expect(findDeviceFramesDir({ STUDIO_DEVICE_FRAMES_DIR: "/no/such/folder" })).toBeNull();
    const { dir } = folderWith(PRO);
    expect(findDeviceFramesDir({ STUDIO_DEVICE_FRAMES_DIR: dir })).toBe(dir);
    // Studio.app: <host>/worker/main.js → <host>/device-frames.
    const host = mkdtempSync(path.join(tmpdir(), "host-"));
    mkdirSync(path.join(host, "worker"));
    mkdirSync(path.join(host, "device-frames"));
    writeFileSync(path.join(host, "device-frames", PRO.file), "x");
    expect(findDeviceFramesDir({}, path.join(host, "worker"))).toBe(
      path.join(host, "device-frames"),
    );
    // An empty host and no repo above it: none.
    const bare = mkdtempSync(path.join(tmpdir(), "bare-"));
    mkdirSync(path.join(bare, "worker"));
    expect(findDeviceFramesDir({}, path.join(bare, "worker"))).toBeNull();
  });
});

describe("the brand's app screenshots (C3)", () => {
  it("ranks Vision's screenshots by shape; never a cut-out mockup, a generated file or a photo", () => {
    const ranked = rankScreenshots([
      asset({ id: "photo", analysis: analysis([["food", 0.9]]) }),
      asset({
        id: "mockup",
        analysis: analysis([["screenshot", 0.7]], { isCutout: true, aspectRatio: 0.554 }),
      }),
      asset({ id: "gen", source: "generated", analysis: analysis([["screenshot", 0.9]]) }),
      asset({
        id: "square",
        width: 1000,
        height: 1000,
        analysis: analysis([["screenshot", 0.9]], { aspectRatio: 1 }),
      }),
      asset({ id: "phone", analysis: analysis([["screenshot", 0.8]]) }),
      asset({
        id: "named",
        originalFilename: "Ekran Resmi 2026-11-20.png",
        width: 2622,
        height: 1206,
        analysis: null,
      }),
      asset({ id: "trashed", deletedAt: NOW, analysis: analysis([["screenshot", 0.99]]) }),
    ]);
    expect(ranked.map((r) => r.assetId)).toEqual(["phone", "square", "named"]);
    expect(ranked[0]).toMatchObject({ orientation: "portrait" });
    expect(ranked[2]).toMatchObject({
      orientation: "landscape",
      reason: "dosya adı ekran görüntüsü",
    });
  });
});

describe("place_device_frame, the worker's half", () => {
  it("says the bezels are not installed, and no frame is made", async () => {
    const { api, uploads } = fakeApi([
      asset({ id: "phone", analysis: analysis([["screenshot", 0.8]]) }),
    ]);
    const out = await prepareDeviceFrameCall(
      { parentId: "frame:1", x: 0, y: 0, width: 400 },
      { api, brandId: "brand_1", library: deviceFrameLibrary(null) },
    );
    expect(out).toEqual({ refusal: DEVICE_FRAMES_MISSING });
    expect(DEVICE_FRAMES_MISSING).toContain("Cihaz çerçeveleri yüklü değil");
    expect(uploads).toEqual([]);
  });

  it("says the brand has no screenshot, and no frame is made", async () => {
    const { dir, frame } = folderWith(PRO);
    const { api, uploads } = fakeApi([asset({ id: "photo", analysis: analysis([["food", 0.9]]) })]);
    const out = await prepareDeviceFrameCall(
      { parentId: "frame:1", x: 0, y: 0, width: 400 },
      { api, brandId: "brand_1", library: deviceFrameLibrary(dir, [frame]) },
    );
    expect(out).toEqual({ refusal: DEVICE_SCREENSHOT_MISSING });
    expect(uploads).toEqual([]);
  });

  it("picks the best screenshot, stores the bezel once as the brand's media, then reuses it", async () => {
    const { dir, frame } = folderWith(PRO);
    const library = deviceFrameLibrary(dir, [frame]);
    const { api, uploads } = fakeApi([
      asset({ id: "phone", analysis: analysis([["screenshot", 0.8]]) }),
    ]);
    const args = { parentId: "frame:1", x: 290, y: 420, width: 500, colour: "siyah" };
    const first = await prepareDeviceFrameCall(args, { api, brandId: "brand_1", library });
    expect(first).toEqual({
      args: {
        ...args,
        frameId: "iphone-18-pro-black-portrait",
        screenshotAssetId: "phone",
        bezelAssetId: "bezel_1",
      },
    });
    expect(uploads).toEqual([
      {
        filename: "cihaz-cercevesi-iphone-18-pro-black-portrait.png",
        source: "generated",
        kind: "image",
        bytes: 64,
      },
    ]);
    // Another brand-local run (a new worker process forgets its cache): found by name + SHA-256.
    resetDeviceFrames();
    const again = await prepareDeviceFrameCall(
      { ...args, screenshotAssetId: "phone" },
      { api, brandId: "brand_1", library },
    );
    expect("args" in again && again.args.bezelAssetId).toBe("bezel_1");
    expect(uploads).toHaveLength(1);
    // The stored bezel is never offered as a screenshot.
    expect(
      rankScreenshots([
        asset({
          id: "b",
          originalFilename: "cihaz-cercevesi-x.png",
          analysis: analysis([["screenshot", 1]]),
        }),
      ]),
    ).toEqual([]);
  });
});

describe("HTML / SVG engines", () => {
  it("serves the bezels under /brand/device-frames/ with the brand's files", async () => {
    const { dir } = folderWith(PRO);
    process.env.STUDIO_DEVICE_FRAMES_DIR = dir;
    resetDeviceFrames();
    // The synthetic file has the frame's name, not its size: a library of that one frame.
    const real = DEVICE_FRAMES.find((f) => f.id === PRO.id) as DeviceFrame;
    writeFileSync(path.join(dir, real.file), new Uint8Array(real.bytes));
    resetDeviceFrames();
    const { api } = fakeApi([]);
    const brand = buildBrandContext({
      brand: fakeBrand(),
      profile: null,
      api,
      cacheDir: mkdtempSync(path.join(tmpdir(), "cache-")),
    });
    expect(brand.deviceFrames?.map((f) => f.id)).toEqual([PRO.id]);
    const hit = await brand.resolver.resolve(`/brand/device-frames/${PRO.file}`);
    expect(hit?.contentType).toBe("image/png");
    expect(hit?.body.byteLength).toBe(real.bytes);
    expect(await brand.resolver.resolve("/brand/device-frames/nope.png")).toBeNull();
  });

  it("without the folder: no frames in the brand context, nothing served", async () => {
    process.env.STUDIO_DEVICE_FRAMES_DIR = "/no/such/folder";
    resetDeviceFrames();
    const { api } = fakeApi([]);
    const brand = buildBrandContext({
      brand: fakeBrand(),
      profile: null,
      api,
      cacheDir: mkdtempSync(path.join(tmpdir(), "cache-")),
    });
    expect(brand.deviceFrames).toEqual([]);
    expect(await brand.resolver.resolve(`/brand/device-frames/${PRO.file}`)).toBeNull();
  });

  it("the SVG sanitiser keeps the helper's device markup (clip, bezel, shadow)", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1350" viewBox="0 0 1080 1350"><rect width="1080" height="1350" fill="#0A0A0A"/>${deviceFrameSvg({ frame: PRO, screenshot: "/media/shot_1.png", x: 290, y: 300, width: 500, shadow: true })}</svg>`;
    const out = prepareSvgSlide(svg, {
      width: 1080,
      height: 1350,
      lang: "tr",
      mediaIds: new Set(["shot_1"]),
    });
    expect(out.findings).toEqual([]);
    expect(out.svg).toContain(`href="/brand/device-frames/${PRO.file}"`);
    expect(out.svg).toContain('href="/media/shot_1.png"');
    expect(out.svg).toContain("clip-path=");
    // parse5 writes SVG tag names in lower case; the HTML parser restores feDropShadow.
    expect(out.svg).toMatch(/<fedropshadow/i);
  });
});

// --- the code engine's helper (real Python, outside the sandbox) -------------------------------

const python = spawnSync("python3", ["-c", "import PIL, numpy"], { encoding: "utf8" });
const hasPython = python.status === 0;

function runHelper(
  dir: string,
  program: string,
  input: Record<string, unknown>,
): { status: number | null; stderr: string } {
  const inputFile = path.join(dir, "input.json");
  writeFileSync(inputFile, JSON.stringify(input));
  const programFile = path.join(dir, "program.py");
  writeFileSync(programFile, program);
  const r = spawnSync("python3", [programFile], {
    cwd: dir,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "",
      STUDIO_CODE_INPUT: inputFile,
      PYTHONPATH: codeEngineDir() as string,
    },
  });
  return { status: r.status, stderr: r.stderr };
}

/** A 100×200 bezel: dark body, opening (10,10)-(90,190) r 12, transparent around. */
function tinyBezel(dir: string) {
  const w = 100;
  const h = 200;
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const opening = x >= 10 && x < 90 && y >= 10 && y < 190;
      if (!opening) {
        data[i] = 200;
        data[i + 1] = 30;
        data[i + 2] = 40;
        data[i + 3] = 255;
      }
    }
  // Outside the body (2 px margin): transparent.
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      if (x < 2 || y < 2 || x >= w - 2 || y >= h - 2) data[(y * w + x) * 4 + 3] = 0;
  const file = path.join(dir, "bezel.png");
  writeFileSync(file, encodePngRgba({ width: w, height: h, data }));
  const m = measureBezel(decodePngRgba(readFileSync(file)).data, w, h);
  return {
    id: "test-phone-red-portrait",
    model: "Test Phone",
    colour: "Red",
    orientation: "portrait",
    width: w,
    height: h,
    screen: m.screen,
    screenRadius: m.screenRadius,
    body: m.body,
    bodyRadius: m.bodyRadius,
    path: file,
  };
}

function screenshotPng(dir: string): string {
  const w = 80;
  const h = 180;
  const data = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) data.set([20, 120, 220, 255], i * 4);
  const file = path.join(dir, "shot.png");
  writeFileSync(file, encodePngRgba({ width: w, height: h, data }));
  return file;
}

function pixel(file: string, x: number, y: number): number[] {
  const img = decodePngRgba(readFileSync(file));
  const i = (y * img.width + x) * 4;
  return [...img.data.subarray(i, i + 3)];
}

describe.skipIf(!hasPython)(
  "studio_brand.device (real Python + Pillow)",
  { timeout: 60_000 },
  () => {
    const program = [
      "import studio_brand as sb",
      "img = sb.canvas(1, background='paper')",
      "box = sb.device(img, 'shot', 100, 100, width=200, model='Test Phone', colour='Red', shadow=True)",
      "assert box == {'x': 100, 'y': 100, 'w': 200, 'h': 400}, box",
      "sb.save(img)",
    ].join("\n");
    const base = (dir: string, devices: unknown[]) => ({
      artboard: { width: 400, height: 600 },
      colors: { paper: "#FFFFFF" },
      usage: { background: "paper" },
      fonts: {},
      pictures: [{ name: "shot", kind: "image", label: "shot", path: screenshotPng(dir) }],
      slots: {},
      slides: { min: 1, max: 1 },
      outputDir: dir,
      devices,
    });

    it("draws the screenshot in the opening and the bezel on top, and records the device", () => {
      const dir = mkdtempSync(path.join(tmpdir(), "sb-device-"));
      const device = tinyBezel(dir);
      const r = runHelper(dir, program, base(dir, [device]));
      expect(r.status, r.stderr).toBe(0);
      const slide = path.join(dir, "slide-1.png");
      // Scale 2: the opening (10,10)-(90,190) → (120,120)-(280,480); the bezel's border around it.
      expect(pixel(slide, 200, 300)).toEqual([20, 120, 220]);
      expect(pixel(slide, 110, 300)).toEqual([200, 30, 40]);
      // Outside the device: the background (a soft shadow may darken it a little).
      expect(pixel(slide, 20, 20)).toEqual([255, 255, 255]);
      const record = JSON.parse(readFileSync(path.join(dir, "record.json"), "utf8"));
      expect(record.slides["1"].images[0]).toMatchObject({
        id: "device",
        name: "test-phone-red-portrait",
        kind: "device",
        screenshot: "shot",
        rect: { x: 100, y: 100, w: 200, h: 400 },
      });
    });

    it("without the bezels: the screenshot alone, rounded, and a warning", () => {
      const dir = mkdtempSync(path.join(tmpdir(), "sb-device-"));
      const fallback = program.replace(
        "assert box == {'x': 100, 'y': 100, 'w': 200, 'h': 400}, box",
        "assert box['w'] == 200, box",
      );
      const r = runHelper(dir, fallback, base(dir, []));
      expect(r.status, r.stderr).toBe(0);
      const record = JSON.parse(readFileSync(path.join(dir, "record.json"), "utf8"));
      expect(record.warnings.join(" ")).toContain("Cihaz çerçeveleri yüklü değil");
      expect(record.slides["1"].images[0]).toMatchObject({ kind: "image", name: "shot" });
      expect(pixel(path.join(dir, "slide-1.png"), 200, 300)).toEqual([20, 120, 220]);
    });
  },
);

describe("the code engine's input", () => {
  it("links the bezels into a run's input folder with their geometry", async () => {
    const { dir, frame } = folderWith(PRO);
    const into = path.join(mkdtempSync(path.join(tmpdir(), "run-")), "input", "devices");
    const linked = await linkDeviceFrames(into, deviceFrameLibrary(dir, [frame]));
    expect(linked).toEqual([
      expect.objectContaining({
        id: PRO.id,
        model: "iPhone 18 Pro",
        screen: PRO.screen,
        path: path.join(into, PRO.file),
      }),
    ]);
    expect(readFileSync(path.join(into, PRO.file)).byteLength).toBe(64);
    expect(await linkDeviceFrames(into, deviceFrameLibrary(null))).toEqual([]);
  });
});

// --- the HTML helper in a real Chromium render -------------------------------------------------

const chromiumAvailable = inject("chromiumAvailable");

describe.skipIf(!chromiumAvailable || process.env.STUDIO_SKIP_RENDER === "1")(
  "deviceFrameHtml in a real Chromium render",
  { timeout: 60_000 },
  () => {
    const renderer = createRenderer({ timeoutMs: 30_000 });
    afterAll(() => renderer.close());

    it("shows the screenshot in the opening and the bezel around it", async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "html-device-"));
      const d = tinyBezel(dir);
      const frame: DeviceFrame = {
        ...PRO,
        id: d.id,
        file: `${d.id}.png`,
        width: d.width,
        height: d.height,
        screen: d.screen,
        screenRadius: d.screenRadius,
        body: d.body,
        bodyRadius: d.bodyRadius,
      };
      const html = createSlideHtml({
        width: 400,
        height: 600,
        body: deviceFrameHtml({ frame, screenshot: "/media/shot.png", x: 100, y: 100, width: 200 }),
      });
      const { api } = fakeApi([]);
      const brand = buildBrandContext({
        brand: fakeBrand(),
        profile: null,
        api,
        cacheDir: mkdtempSync(path.join(tmpdir(), "cache-")),
      });
      const out = await renderer.render({
        html,
        width: 400,
        height: 600,
        formats: ["png"],
        resolver: combineResolvers(
          brand.resolver,
          createMemoryResolver({
            [`/brand/device-frames/${frame.file}`]: new Uint8Array(readFileSync(d.path)),
            "/media/shot.png": new Uint8Array(readFileSync(screenshotPng(dir))),
          }),
        ),
      });
      const png = path.join(dir, "render.png");
      writeFileSync(png, out.png as Uint8Array);
      const near = (a: number[], b: number[]) => a.every((v, i) => Math.abs(v - (b[i] ?? 0)) <= 3);
      expect(near(pixel(png, 200, 300), [20, 120, 220]), String(pixel(png, 200, 300))).toBe(true);
      expect(near(pixel(png, 110, 300), [200, 30, 40]), String(pixel(png, 110, 300))).toBe(true);
      expect(out.served).toContain(`/brand/device-frames/${frame.file}`);
    });
  },
);
