// Wecra's own "Alanı düzelt" (Fix area) and "Katmanlara ayır" (Split into layers) on its real
// engine, headless, with Studio's bridge (ai-bridge.ts) as its AI: the tools' requests become
// `image.edit` / `image.layers` jobs of a fake Studio API whose "worker" answers PNG pictures, and
// the tools write their answers as they would with Wecra's own main — one undo step each, the
// outside of the lasso byte for byte, the layers bottom to top. The job's files are deleted once
// read; nothing is kept but what the post's document holds.
import { Blob as NodeBlob } from "node:buffer";
import { deflateSync, inflateSync } from "node:zlib";
import type { Job } from "@studio/contract";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { EditorController } from "@/editor/controller";
import { memoryDocumentSource } from "@/editor/documentSource";
import { type ImportedImage, memoryImageStore } from "@/editor/images";
import type { Rgba } from "@/editor/imageTools/pixels";
import * as tools from "@/editor/imageTools/tools";
import { Engine } from "@/engine/Engine";
import { EngineStore } from "@/engine/EngineStore";
import { SAMPLE_DOCUMENT } from "@/engine/sampleDocument";
import {
  EditorAiBridge,
  type EditorAiContext,
} from "../../src/renderer/features/post-editor/wecra/ai-bridge.ts";

afterEach(() => tools.setAnswerDecoder(null));

// Wecra writes its PNGs through `Blob.stream()` + CompressionStream (the browser's); jsdom's Blob
// has no stream: Node's (as in the app's Chromium) for these tests.
const JsdomBlob = globalThis.Blob;
beforeAll(() => {
  globalThis.Blob = NodeBlob as unknown as typeof Blob;
});
afterAll(() => {
  globalThis.Blob = JsdomBlob;
});

// --- PNGs (8-bit RGBA, filter 0) ----------------------------------------------------------------

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = (CRC[(c ^ b) & 255] ?? 0) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function encodePng(img: Rgba): Uint8Array {
  const row = img.width * 4 + 1;
  const raw = Buffer.alloc(row * img.height);
  for (let y = 0; y < img.height; y++) {
    raw.set(img.data.subarray(y * img.width * 4, (y + 1) * img.width * 4), y * row + 1);
  }
  const chunk = (type: string, data: Uint8Array) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, "latin1");
    out.set(data, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(img.width, 0);
  ihdr.writeUInt32BE(img.height, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", ihdr),
      chunk("IDAT", deflateSync(raw)),
      chunk("IEND", new Uint8Array(0)),
    ]),
  );
}

function decodePng(png: Uint8Array): Rgba {
  const v = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const width = v.getUint32(16);
  const height = v.getUint32(20);
  const idat: Uint8Array[] = [];
  for (let at = 8; at < png.length; ) {
    const len = v.getUint32(at);
    const type = String.fromCharCode(...png.subarray(at + 4, at + 8));
    if (type === "IDAT") idat.push(png.subarray(at + 8, at + 8 + len));
    at += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    data.set(raw.subarray(y * (width * 4 + 1) + 1, (y + 1) * (width * 4 + 1)), y * width * 4);
  }
  return { width, height, data };
}

const fill = (
  width: number,
  height: number,
  f: (x: number, y: number) => [number, number, number, number],
): Rgba => {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) data.set(f(x, y), (y * width + x) * 4);
  return { width, height, data };
};
const px = (img: Rgba, x: number, y: number) =>
  Array.from(img.data.subarray((y * img.width + x) * 4, (y * img.width + x) * 4 + 4));

// --- Studio, its worker faked -------------------------------------------------------------------

/**
 * The API the bridge calls: uploads kept (their bytes), a job that succeeds on its first read with
 * the pictures `answer` makes from what was uploaded, deletes recorded.
 */
type Answer = (
  type: Job["type"],
  uploads: Uint8Array[],
  payload: Record<string, unknown>,
) => Rgba[];

function fakeStudio(answer: Answer) {
  const files = new Map<string, Uint8Array>();
  const uploads: { id: string; filename: string; bytes: Uint8Array }[] = [];
  const creates: Record<string, unknown>[] = [];
  const deletes: string[] = [];
  let created: Job | null = null;
  const api = {
    assets: {
      upload: async (input: { filename: string; file: Blob }) => {
        const bytes = new Uint8Array(await input.file.arrayBuffer());
        const id = `tmp_${uploads.length + 1}`;
        uploads.push({ id, filename: input.filename, bytes });
        files.set(id, bytes);
        return { id };
      },
      delete: async (id: string) => {
        deletes.push(id);
        files.delete(id);
      },
      contentUrl: (id: string) => id,
    },
    jobs: {
      create: async (input: Record<string, unknown>) => {
        creates.push(input);
        created = {
          id: "job_1",
          type: input.type as Job["type"],
          status: "queued",
          brandId: "brand_1",
          payload: input.payload as Record<string, unknown>,
          createdAt: "2026-12-10T10:00:00.000Z",
          updatedAt: "2026-12-10T10:00:00.000Z",
        };
        return created;
      },
      get: async () => {
        if (!created) throw new Error("no job");
        const pictures = answer(
          created.type,
          uploads.map((u) => u.bytes),
          created.payload,
        );
        const ids = pictures.map((p, i) => {
          const id = `out_${i + 1}`;
          files.set(id, encodePng(p));
          return { id, width: p.width, height: p.height };
        });
        const output =
          created.type === "image.edit"
            ? {
                assetId: ids[0]?.id,
                width: ids[0]?.width,
                height: ids[0]?.height,
                mimeType: "image/png",
                model: "gemini-nano-banana-3",
              }
            : {
                // The answer's order on purpose: the bridge sends them by index.
                layers: ids
                  .map((p, index) => ({
                    assetId: p.id,
                    index,
                    width: p.width,
                    height: p.height,
                    mimeType: "image/png",
                  }))
                  .reverse(),
                model: "gemini-nano-banana-3",
                sourceAssetId: "tmp_1",
                sourceWidth: ids[0]?.width,
                sourceHeight: ids[0]?.height,
              };
        return { ...created, status: "succeeded", output };
      },
      cancel: async () => created,
    },
  };
  const bridge = new EditorAiBridge({
    pollMs: 0,
    sleep: async () => {},
    fetchBytes: async (_api, id) => {
      const bytes = files.get(id);
      if (!bytes) throw new Error(`no file ${id}`);
      return bytes;
    },
  });
  bridge.setContext({
    api: api as unknown as EditorAiContext["api"],
    brandId: "brand_1",
    contentId: "cnt_1",
  });
  return { bridge, uploads, creates, deletes, files };
}

// --- Wecra's editor ------------------------------------------------------------------------------

const ORIGINAL = fill(56, 32, (x) => (x < 28 ? [255, 0, 0, 255] : [0, 255, 0, 255]));

async function setup(answer: Answer) {
  const store = memoryImageStore();
  const source = memoryDocumentSource(SAMPLE_DOCUMENT, { fileName: "AI", images: store });
  const engine = await Engine.create(null, { sessionID: 1 });
  engine.load(await source.load());
  engine.setViewport(1280, 800, 1, 1280, 800);
  const ed = new EditorController(engine, new EngineStore(engine), source);
  const pixels = new Map<string, Rgba>();
  const io: tools.ImageIO = {
    async read(hash) {
      const p = pixels.get(hash);
      if (!p) throw new Error(`no image ${hash}`);
      return p;
    },
    async put(image, name): Promise<ImportedImage> {
      const hash = await store.put(encodePng(image), "image/png");
      pixels.set(hash, image);
      return { hash, width: image.width, height: image.height, name, mime: "image/png" };
    },
  };
  const original = await io.put(ORIGINAL, "Photo");
  // "Card" (280 × 160) gets the picture, Fill mode.
  const hashBytes = (original.hash.match(/../g) ?? []).map((h) => Number.parseInt(h, 16));
  expect(
    engine.setProps(["1:5"], {
      fillPaints: [
        {
          type: "IMAGE",
          image: { hash: hashBytes },
          imageScaleMode: "FILL",
          opacity: 1,
          visible: true,
          blendMode: "NORMAL",
          transform: { m00: 1, m01: 0, m02: 0, m10: 0, m11: 1, m12: 0 },
          originalImageWidth: 56,
          originalImageHeight: 32,
        },
      ] as never,
    }),
  ).toBe(0);
  const studio = fakeStudio(answer);
  const recorded: unknown[] = [];
  const hooks: tools.ToolHooks = {
    api: studio.bridge,
    checkCredits: async () => {},
    record: (e) => recorded.push(e),
    confirmDownload: async () => false,
  };
  const labels: string[] = [];
  engine.onAny((e) => {
    if (e.type === "DOCUMENT_CHANGED") labels.push(e.label);
  });
  tools.setAnswerDecoder(async (bytes) => decodePng(bytes));
  const env: tools.ToolEnv = { ed, io, hooks };
  const target = () => {
    const t = tools.imageTargetOf(engine.readNode("1:5"));
    if (!t) throw new Error("no picture on the card");
    return t;
  };
  return { ed, engine, env, pixels, original, studio, recorded, labels, target };
}

describe("Wecra's AI image tools through Studio's bridge (real engine)", () => {
  const lasso = [
    { x: 20, y: 20 },
    { x: 80, y: 20 },
    { x: 80, y: 80 },
    { x: 20, y: 80 },
  ];

  it("Alanı düzelt: an image.edit job; only the lasso's inside takes the answer, in one undo step", async () => {
    // The worker answers the whole picture changed (as the model does past the mask).
    const s = await setup(() => [fill(280, 160, () => [9, 9, 9, 255])]);
    const shown = tools.drawPaint(ORIGINAL, s.target().paint, { x: 280, y: 160 }, 280, 160);

    await tools.editArea(s.env, s.target(), lasso, "  kırmızı bir elma  ");

    // The picture as the layer shows it and the lasso's mask went up as temporary files.
    expect(s.studio.uploads.map((u) => u.filename)).toEqual([
      "gecici-gorsel.png",
      "gecici-maske.png",
    ]);
    expect(decodePng(s.studio.uploads[0]?.bytes ?? new Uint8Array())).toEqual(shown);
    const mask = decodePng(s.studio.uploads[1]?.bytes ?? new Uint8Array());
    expect(px(mask, 50, 50)[3]).toBe(0);
    expect(px(mask, 200, 100)[3]).toBe(255);
    expect(s.studio.creates).toEqual([
      {
        type: "image.edit",
        brandId: "brand_1",
        contentId: "cnt_1",
        payload: {
          mode: "area",
          baseAssetId: "tmp_1",
          maskAssetId: "tmp_2",
          maskMode: "alpha",
          prompt: "kırmızı bir elma",
          temporary: true,
          contentId: "cnt_1",
        },
      },
    ]);

    const out = s.pixels.get(s.target().hash);
    if (!out) throw new Error("no result picture");
    expect([out.width, out.height]).toEqual([280, 160]);
    const inside = tools.lassoMask(lasso, 1, 280, 160);
    let outside = 0;
    let same = 0;
    for (let i = 0; i < inside.length; i++) {
      if (inside[i]) continue;
      outside++;
      if (out.data.subarray(i * 4, i * 4 + 4).every((v, c) => v === shown.data[i * 4 + c])) same++;
    }
    expect(outside).toBeGreaterThan(0);
    expect(same).toBe(outside);
    expect(px(out, 50, 50)).toEqual([9, 9, 9, 255]);
    expect(s.labels).toEqual(["Fix area"]);
    expect(s.recorded.at(-1)).toMatchObject({
      action: "edit-area",
      providerId: "gemini-images",
      model: "gemini-nano-banana-3",
      images: 1,
      ok: true,
    });
    // The job's picture is gone once read: the post's document keeps the only copy.
    expect(s.studio.deletes).toEqual(["out_1"]);
    s.engine.command("UNDO");
    expect(s.target().hash).toBe(s.original.hash);
  });

  it("Arka planı kaldır: Wecra asks the bridge first (no local model), an image.edit remove-background job, APPEND in one step", async () => {
    // The worker answers the picture with its right half transparent, at another size.
    const s = await setup(() => [fill(112, 64, (x) => (x < 56 ? [255, 0, 0, 255] : [0, 0, 0, 0]))]);
    expect(await tools.removeBackground(s.env, [s.target()])).toBe(1);
    expect(s.studio.uploads.map((u) => u.filename)).toEqual(["gecici-gorsel.png"]);
    expect(decodePng(s.studio.uploads[0]?.bytes ?? new Uint8Array())).toEqual(ORIGINAL);
    expect(s.studio.creates).toEqual([
      {
        type: "image.edit",
        brandId: "brand_1",
        contentId: "cnt_1",
        payload: {
          mode: "remove-background",
          baseAssetId: "tmp_1",
          temporary: true,
          contentId: "cnt_1",
        },
      },
    ]);
    const out = s.pixels.get(s.target().hash);
    if (!out) throw new Error("no result picture");
    // Stretched to the picture's own size; the original paint kept below, hidden
    expect([out.width, out.height]).toEqual([56, 32]);
    expect(px(out, 5, 16)).toEqual([255, 0, 0, 255]);
    expect(px(out, 50, 16)[3]).toBe(0);
    expect(s.engine.readNode("1:5")?.fillPaints).toHaveLength(2);
    expect(s.labels).toEqual(["Remove background"]);
    expect(s.recorded.at(-1)).toMatchObject({
      action: "remove-background",
      providerId: "gemini-images",
      local: false,
      ok: true,
    });
    expect(s.studio.deletes).toEqual(["out_1"]);
    s.engine.command("UNDO");
    expect(s.target().hash).toBe(s.original.hash);
  });

  it("Ayır: the lasso's crop as a remove-background job, then an erase job for the background", async () => {
    const s = await setup((_type, uploads, payload) => {
      const sent = decodePng(uploads.at(payload.mode === "erase" ? -2 : -1) ?? new Uint8Array());
      return payload.mode === "remove-background"
        ? [
            fill(sent.width, sent.height, (x) =>
              x < sent.width / 2 ? [1, 2, 3, 255] : [0, 0, 0, 0],
            ),
          ]
        : [fill(sent.width, sent.height, () => [128, 128, 128, 255])];
    });
    const box = [
      { x: 100, y: 40 },
      { x: 180, y: 40 },
      { x: 180, y: 120 },
      { x: 100, y: 120 },
    ];
    const id = await tools.isolateArea(s.env, s.target(), box);
    expect(s.studio.creates.map((c) => (c.payload as { mode?: string }).mode)).toEqual([
      "remove-background",
      "erase",
    ]);
    const layer = tools.imageTargetOf(s.engine.readNode(id));
    const cut = layer && s.pixels.get(layer.hash);
    if (!cut) throw new Error("no isolated picture");
    expect(px(cut, cut.width - 5, Math.floor(cut.height / 2))[3]).toBe(0);
    expect(px(cut, 10, Math.floor(cut.height / 2))[3]).toBe(255);
    const bg = s.pixels.get(s.target().hash);
    expect(bg && px(bg, 140, 80)).toEqual([128, 128, 128, 255]);
    expect(s.engine.readNode("1:5")?.name).toBe("Background");
    expect(s.labels).toEqual(["Isolate"]);
  });

  it("Katmanlara ayır: an image.layers job; the layers bottom to top in a group above the picture", async () => {
    const layers = (w: number, h: number) => [
      fill(w, h, () => [10, 20, 30, 255]),
      fill(w, h, (x, y) =>
        x >= 20 && x < 50 && y >= 10 && y < 50 ? [200, 40, 0, 255] : [0, 0, 0, 0],
      ),
      fill(w, h, (x, y) =>
        x >= 60 && x < 90 && y >= 10 && y < 50 ? [0, 80, 200, 255] : [0, 0, 0, 0],
      ),
    ];
    const s = await setup((_type, uploads) => {
      const sent = decodePng(uploads[0] ?? new Uint8Array());
      return layers(sent.width, sent.height);
    });
    const before = s.engine.readNode("1:5");

    const id = await tools.splitLayers(s.env, s.target());

    expect(s.studio.uploads.map((u) => u.filename)).toEqual(["gecici-gorsel.png"]);
    expect(s.studio.creates[0]).toMatchObject({
      type: "image.layers",
      payload: { sourceAssetId: "tmp_1", temporary: true, contentId: "cnt_1" },
    });
    const group = s.ed.withRealType(s.engine.readNode(id, { childIds: true }) ?? ({} as never));
    expect(group).toMatchObject({ type: "GROUP", name: `${before?.name} layers` });
    const kids = (group.childIds ?? []).map((c: string) => s.engine.readNode(c));
    expect(kids).toHaveLength(3);
    // Bottom first: the opaque background, then the objects in the model's order.
    const sent = decodePng(s.studio.uploads[0]?.bytes ?? new Uint8Array());
    const expected = layers(sent.width, sent.height);
    kids.forEach((k, i) => {
      const layer = tools.imageTargetOf(k);
      expect(layer && s.pixels.get(layer.hash)).toEqual(expected[i]);
    });
    expect(s.engine.readNode("1:5")).toMatchObject({ visible: false });
    expect(s.labels).toEqual(["Split into layers"]);
    expect(s.recorded.at(-1)).toMatchObject({
      action: "split-layers",
      providerId: "gemini-images",
      images: 3,
      ok: true,
    });
    expect([...s.studio.deletes].sort()).toEqual(["out_1", "out_2", "out_3"]);
  });
});
