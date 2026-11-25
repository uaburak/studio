// Studio's device frame tool on the canvas (`place_device_frame`, plan Faz C2) with Wecra's real
// engine, headless: the tool is listed with the session's tools, builds real layers — a frame
// "Cihaz · iPhone 18 Pro · Black" holding the screenshot (rounded, in the screen opening) and the
// bezel on top at the manifest's geometry — keeps them inside a slide, and says why no frame was
// made when the bezels are not on this Mac or the brand has no screenshot.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { CanvasSessionCallOutput, CanvasSessionCheckOutput, Job } from "@studio/contract";
import {
  DEVICE_FRAMES_MISSING,
  DEVICE_SCREENSHOT_MISSING,
  detectDeviceFramesInFacts,
  findDeviceFrame,
  layoutDeviceFrame,
} from "@studio/design-kit/device-frames";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { EditorController } from "@/editor/controller";
import { memoryDocumentSource } from "@/editor/documentSource";
import { Engine } from "@/engine/Engine";
import { EngineStore } from "@/engine/EngineStore";
import { BUNDLED_FACES, fonts } from "@/engine/fonts";
import { deviceFrameNodes } from "../../src/renderer/features/canvas-runner/device-frame.ts";
import type { CanvasRunnerDeps } from "../../src/renderer/features/canvas-runner/run.ts";
import {
  closeAllSessions,
  runSessionJob,
} from "../../src/renderer/features/canvas-runner/session.ts";
import type { BundleImages } from "../../src/renderer/features/post-editor/wecra/bundle.ts";
import { slideFacts } from "../../src/renderer/features/post-editor/wecra/facts.ts";

const INTER = resolve(
  import.meta.dirname,
  "../../src/renderer/vendor/wecra-editor/src/renderer/src/engine/fonts/InterVariable.ttf",
);
// Not decoded by the headless engine (createImageBitmap is stubbed): any bytes with a PNG head.
const SHOT = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const BEZEL = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9, 9, 9]);

let sessions = 700;

async function headlessEditor(message: unknown, images: BundleImages, fileName = "Post") {
  const source = memoryDocumentSource(message as never, {
    fileName,
    sessionID: ++sessions,
    images,
  });
  const engine = await Engine.create(null, { sessionID: sessions });
  expect(engine.load(await source.load())).toBe(0);
  engine.on("DOCUMENT_CHANGED", (e) =>
    source.onChanges(e.message, { kind: e.kind, label: e.label }),
  );
  const ed = new EditorController(engine, new EngineStore(engine), source);
  return { ed, close: () => engine.destroy() };
}

let lastEditor: EditorController | null = null;

function deps(): CanvasRunnerDeps {
  const assets = new Map<string, Uint8Array>([
    ["shot-1", SHOT],
    ["bezel-1", BEZEL],
  ]);
  const api = {
    contents: {
      get: async () =>
        ({
          id: "p1",
          brandId: "b1",
          type: "post",
          title: "Özellik",
          status: "draft",
          targetPlatforms: ["instagram"],
          currentVersion: null,
        }) as never,
    },
  };
  return {
    api: api as never,
    fetchAsset: async (id) => {
      const bytes = assets.get(id);
      if (!bytes) throw new Error(`no asset ${id}`);
      return bytes;
    },
    prepareFonts: async () => {},
    openEditor: async (message, images, fileName) => {
      const opened = await headlessEditor(message, images, fileName);
      lastEditor = opened.ed;
      return opened;
    },
    settle: async (ed) => {
      await fonts.settled();
      ed.engine.pump();
    },
  };
}

const job = (payload: Record<string, unknown>): Job =>
  ({
    id: "job-d",
    type: "canvas.session",
    status: "running",
    payload,
    brandId: "b1",
    contentId: "p1",
    createdAt: "2026-11-25T10:00:00.000Z",
    updatedAt: "2026-11-25T10:00:00.000Z",
  }) as Job;

const SID = "session-device";

async function open(d: CanvasRunnerDeps) {
  return (await runSessionJob(
    job({
      action: "open",
      sessionId: SID,
      tokenHash: "b".repeat(64),
      slides: 1,
      width: 1080,
      height: 1350,
      generateJobId: "gen-d",
    }),
    d,
  )) as { frameIds: string[] };
}

async function call(d: CanvasRunnerDeps, tool: string, args: Record<string, unknown>) {
  return (await runSessionJob(
    job({ action: "call", sessionId: SID, tool, args }),
    d,
  )) as CanvasSessionCallOutput;
}

const text = (out: CanvasSessionCallOutput) =>
  out.content
    .filter((c): c is { type: "text"; text: string } => c.type === "text")
    .map((c) => c.text)
    .join("\n");

beforeAll(() => {
  const ttf = new Uint8Array(readFileSync(INTER));
  fonts.setSource({ list: async () => BUNDLED_FACES, read: async () => ttf });
  (globalThis as { createImageBitmap?: unknown }).createImageBitmap = async () => ({
    width: 400,
    height: 800,
    close: () => {},
  });
});

afterEach(() => closeAllSessions());

describe("place_device_frame (Wecra)", () => {
  it("is one of the session's tools", async () => {
    const d = deps();
    await open(d);
    const out = (await runSessionJob(job({ action: "tools", sessionId: SID }), d)) as {
      tools: { name: string; description: string }[];
    };
    const tool = out.tools.find((t) => t.name === "place_device_frame");
    expect(tool?.description).toContain("iPhone 18 Pro");
    expect(tool?.description).toContain("Cihaz");
  });

  it("builds the frame, the rounded screenshot and the bezel at the manifest's geometry", async () => {
    const d = deps();
    const opened = await open(d);
    const out = await call(d, "place_device_frame", {
      parentId: "frame:1",
      x: 290,
      y: 420,
      width: 500,
      device: "iPhone 18 Pro",
      colour: "Black",
      shadow: true,
      screenshotAssetId: "shot-1",
      bezelAssetId: "bezel-1",
    });
    expect(out.ok, text(out)).toBe(true);
    expect(text(out)).toContain("Cihaz · iPhone 18 Pro · Black");
    const review = (await runSessionJob(
      job({ action: "check", sessionId: SID }),
      d,
    )) as CanvasSessionCheckOutput;
    const layers = review.slides[0]?.layers as {
      name: string;
      cornerRadius?: unknown;
      box?: { x: number; y: number; w: number; h: number };
    }[];
    const names = layers.map((l) => l.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "Cihaz · iPhone 18 Pro · Black",
        "Gölge",
        "Ekran",
        "Çerçeve · iPhone 18 Pro · Black",
      ]),
    );
    // Paint order: shadow, screenshot, then the bezel on top.
    expect(names.indexOf("Ekran")).toBeLessThan(names.indexOf("Çerçeve · iPhone 18 Pro · Black"));
    expect(names.indexOf("Gölge")).toBeLessThan(names.indexOf("Ekran"));
    const frame = findDeviceFrame({ model: "iPhone 18 Pro", colour: "Black" });
    if (!frame) throw new Error("manifest has no iPhone 18 Pro Black");
    const l = layoutDeviceFrame(frame, { x: 290, y: 420, width: 500 });
    const screen = layers.find((x) => x.name === "Ekran");
    expect(screen?.cornerRadius).toBeCloseTo(l.screenRadius, 1);
    // The facts the version will store: the series features recognise the device by name.
    if (!lastEditor) throw new Error("no editor");
    const facts = slideFacts(lastEditor, opened.frameIds[0] as string);
    if (!facts) throw new Error("no facts");
    const ekran = facts.nodes.find((n) => n.name === "Ekran");
    expect(ekran?.bounds.x).toBeCloseTo(l.screen.x, 0);
    expect(ekran?.bounds.y).toBeCloseTo(l.screen.y, 0);
    expect(ekran?.bounds.w).toBeCloseTo(l.screen.width, 0);
    expect(ekran?.bounds.h).toBeCloseTo(l.screen.height, 0);
    expect(ekran?.fills[0]?.type).toBe("image");
    const bezel = facts.nodes.find((n) => n.name.startsWith("Çerçeve"));
    expect(bezel?.bounds).toMatchObject({ x: 290, y: 420 });
    expect(bezel?.bounds.w).toBeCloseTo(500, 0);
    expect(bezel?.bounds.h).toBeCloseTo(l.bezel.height, 0);
    const found = detectDeviceFramesInFacts(facts);
    expect(found[0]).toMatchObject({
      source: "named-layer",
      model: "iPhone 18 Pro",
      colour: "Black",
      frameId: "iphone-18-pro-black-portrait",
      confidence: 1,
    });
    expect(opened.frameIds).toHaveLength(1);
  });

  it("refuses without the bezels, without a screenshot and loose on the page", async () => {
    const d = deps();
    await open(d);
    const base = { parentId: "frame:1", x: 100, y: 100, width: 400 };
    const noBezel = await call(d, "place_device_frame", { ...base, screenshotAssetId: "shot-1" });
    expect(noBezel.ok).toBe(false);
    expect(text(noBezel)).toBe(DEVICE_FRAMES_MISSING);
    const noShot = await call(d, "place_device_frame", { ...base, bezelAssetId: "bezel-1" });
    expect(noShot.ok).toBe(false);
    expect(text(noShot)).toBe(DEVICE_SCREENSHOT_MISSING);
    const loose = await call(d, "place_device_frame", {
      ...base,
      parentId: undefined,
      bezelAssetId: "bezel-1",
      screenshotAssetId: "shot-1",
    });
    expect(loose.ok).toBe(false);
    expect(text(loose)).toMatch(/^place_device_frame: give parentId/);
    const unknown = await call(d, "place_device_frame", {
      ...base,
      device: "iPhone 18 Pro",
      colour: "Pembe",
      bezelAssetId: "bezel-1",
      screenshotAssetId: "shot-1",
    });
    expect(unknown.ok).toBe(false);
    expect(text(unknown)).toContain("Available");
  });

  it("lays out a landscape iPad and fits a box keeping the bezel's aspect", () => {
    const built = deviceFrameNodes({
      parentId: "x",
      x: 0,
      y: 0,
      width: 1000,
      height: 1000,
      device: "iPad 13",
      orientation: "landscape",
      screenshotAssetId: "s",
      bezelAssetId: "b",
    });
    if (!built) throw new Error("no device");
    const node = (built.args.nodes as Record<string, number>[])[0];
    expect(built.name).toBe('Cihaz · iPad Pro (M5) 13" · Silver');
    expect(node?.width).toBe(1000);
    expect((node?.height as number) / 1000).toBeCloseTo(2300 / 3000, 3);
    expect(node?.y).toBeGreaterThan(0);
  });
});
