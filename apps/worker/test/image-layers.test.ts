import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ApiError,
  type Asset,
  DEFAULT_IMAGE_MODEL,
  estimateImageLayersUsd,
  ImageLayersOutput,
  ImageLayersPayload,
  type ImageLayersPayloadInput,
  type Job,
} from "@studio/contract";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { loadAgentSettings } from "../src/agent.ts";
import { ClaudeGate } from "../src/claude/gate.ts";
import { estimateImageCallUsd, GEMINI_LAYERS_ESTIMATE_IMAGES } from "../src/image/gemini-image.ts";
import {
  createImageLayersHandler,
  IMAGE_LAYERS_PROMPT,
  type ImageLayersDeps,
  layerFileName,
  MAX_SOURCE_EDGE,
  prepareSource,
  sourceAspectRatio,
} from "../src/image/layers.ts";
import { silentLogger } from "../src/log.ts";
import type { JobContext } from "../src/registry.ts";
import { createFakeApi, type FakeApiState, fakeBrand, NOW } from "./fake-api.ts";

const KEY = "secret-layers-key";
const SOURCE_ID = "asset_src";

async function png(width: number, height: number, background: string, alpha = 1) {
  const buf = await sharp({
    create: { width, height, channels: 4, background: { ...hex(background), alpha } },
  })
    .png()
    .toBuffer();
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

function hex(color: string) {
  const n = Number.parseInt(color.slice(1), 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

function ctxFor(payload: ImageLayersPayloadInput, jobId = "job_layers_1"): JobContext {
  const job: Job = {
    id: jobId,
    type: "image.layers",
    status: "running",
    brandId: "brand_1",
    payload: payload as Record<string, unknown>,
    createdAt: NOW,
    updatedAt: NOW,
  };
  const progress: string[] = [];
  return {
    jobId,
    job,
    attempt: 1,
    workerId: "mac",
    signal: new AbortController().signal,
    progress: (_value, message) => {
      if (message) progress.push(message);
    },
    log: () => {},
  };
}

function sourceRecord(overrides: Partial<Asset> = {}): Asset {
  return {
    id: SOURCE_ID,
    brandId: "brand_1",
    kind: "image",
    source: "generated",
    objectKey: `brands/brand_1/${SOURCE_ID}`,
    mimeType: "image/png",
    bytes: 100,
    sha256: "0".repeat(64),
    width: 40,
    height: 50,
    durationMs: null,
    originalFilename: "Tarla sahnesi.png",
    createdAt: NOW,
    ...overrides,
  };
}

async function seedSource(state: FakeApiState, overrides: Partial<Asset> = {}) {
  state.assets.set(SOURCE_ID, { bytes: await png(40, 50, "#5a7d3a"), contentType: "image/png" });
  state.assetRecords.push(sourceRecord(overrides));
}

/** Gemini answering with the layers (tool parts first, as the real answer has them). */
function geminiLayers(layers: Uint8Array[], extra: Record<string, unknown> = {}) {
  const seen: Record<string, unknown>[] = [];
  const fetchFn: typeof fetch = async (_input, init) => {
    seen.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    if (seen.length > 1) throw new Error("Gemini called twice");
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                { thoughtSignature: "c2ln", toolCall: { toolType: "MEDIA_PROCESSING", id: "t1" } },
                {
                  thoughtSignature: "c2ln",
                  toolResponse: { toolType: "MEDIA_PROCESSING", id: "t1" },
                },
                ...layers.map((bytes) => ({
                  inlineData: {
                    mimeType: "image/png",
                    data: Buffer.from(bytes).toString("base64"),
                  },
                  thoughtSignature: "c2ln",
                })),
              ],
            },
          },
        ],
        modelVersion: "gemini-nano-banana-3",
        ...extra,
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  return { seen, fetchFn };
}

function makeDeps(
  api: ImageLayersDeps["api"],
  imageFetch: typeof fetch,
  env: Record<string, string> = { GEMINI_API_KEY: KEY },
  stateDir = mkdtempSync(path.join(tmpdir(), "worker-layers-")),
): ImageLayersDeps {
  return {
    api,
    gate: new ClaudeGate({
      runner: async () => {
        throw new Error("unused");
      },
    }),
    settings: loadAgentSettings(env),
    logger: silentLogger,
    health: () => ({ state: "ok", message: "ok", checkedAt: NOW }),
    stateDir,
    imageFetch,
  };
}

const resultDir = (deps: ImageLayersDeps, jobId = "job_layers_1") =>
  path.join(deps.stateDir, "image-results", jobId);

async function threeLayers() {
  return [
    await png(40, 50, "#5a7d3a"),
    await png(40, 50, "#c0392b", 0.5),
    await png(40, 50, "#f1c40f", 0.5),
  ];
}

describe("image.layers: the picture split into layers, each its own asset", () => {
  it("sends the picture once and uploads every layer bottom first", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    await seedSource(state);
    const gemini = geminiLayers(await threeLayers());
    const deps = makeDeps(api, gemini.fetchFn);
    const payload = ImageLayersPayload.parse({ sourceAssetId: SOURCE_ID, contentId: "cnt_1" });

    const out = ImageLayersOutput.parse(
      await createImageLayersHandler(deps).run(payload, ctxFor(payload)),
    );

    expect(gemini.seen).toHaveLength(1);
    const body = gemini.seen[0] as {
      contents: { role: string; parts: Record<string, unknown>[] }[];
      generationConfig: unknown;
    };
    expect(body.contents[0]?.parts).toEqual([
      {
        inlineData: {
          mimeType: "image/png",
          data: Buffer.from(state.assets.get(SOURCE_ID)?.bytes ?? []).toString("base64"),
        },
      },
      { text: IMAGE_LAYERS_PROMPT },
    ]);
    // The source is 4:5: the layers are asked in its own shape, at 1K, as PNG.
    expect(body.generationConfig).toEqual({
      responseModalities: ["TEXT", "IMAGE"],
      imageConfig: { background: "AUTO", aspectRatio: "4:5", imageSize: "1K" },
      responseFormat: { image: { mimeType: "IMAGE_PNG" } },
    });
    expect(IMAGE_LAYERS_PROMPT).toContain("full-canvas registered layers");

    expect(out.layers).toEqual([
      { assetId: "asset_gen_1", index: 0, width: 40, height: 50, mimeType: "image/png" },
      { assetId: "asset_gen_2", index: 1, width: 40, height: 50, mimeType: "image/png" },
      { assetId: "asset_gen_3", index: 2, width: 40, height: 50, mimeType: "image/png" },
    ]);
    expect(out).toMatchObject({
      model: "gemini-nano-banana-3",
      sourceAssetId: SOURCE_ID,
      sourceWidth: 40,
      sourceHeight: 50,
    });
    expect(out.reusedGeneration).toBeUndefined();
    expect(out.notes).toBeUndefined();
    // One asset per layer: generated pictures of the brand, nothing else stored.
    const generated = {
      brandId: "brand_1",
      kind: "image",
      source: "generated",
      width: 40,
      height: 50,
      bytes: expect.any(Number),
    };
    expect(state.uploads).toEqual([generated, generated, generated]);
    expect(
      state.assetRecords.filter((a) => a.id !== SOURCE_ID).map((a) => a.originalFilename),
    ).toEqual([
      "Tarla sahnesi · katman 1.png",
      "Tarla sahnesi · katman 2.png",
      "Tarla sahnesi · katman 3.png",
    ]);
    // The job's kept work is gone once it is done.
    expect(existsSync(resultDir(deps))).toBe(false);
  });

  it("goes on from the kept layers after a failed upload: no second charge, no layer twice", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    await seedSource(state);
    const gemini = geminiLayers(await threeLayers());
    const deps = makeDeps(api, gemini.fetchFn);
    const assets = api.client.assets as unknown as { upload: (...args: unknown[]) => unknown };
    const upload = assets.upload.bind(assets);
    let calls = 0;
    assets.upload = async (...args: unknown[]) => {
      calls++;
      if (calls === 2) throw new ApiError("Studio API şu an yanıt vermiyor", 503);
      return upload(...args);
    };
    const payload = ImageLayersPayload.parse({ sourceAssetId: SOURCE_ID });
    const handler = createImageLayersHandler(deps);

    await expect(handler.run(payload, ctxFor(payload))).rejects.toMatchObject({
      name: "RetryableError",
    });
    expect(state.uploads).toHaveLength(1);
    expect(existsSync(path.join(resultDir(deps), "layers.json"))).toBe(true);
    expect(existsSync(path.join(resultDir(deps), "uploaded.json"))).toBe(true);

    // The same job again (the hub's retry): the paid layers come from the job's folder.
    const out = await handler.run(payload, ctxFor(payload));
    expect(gemini.seen).toHaveLength(1);
    expect(state.uploads).toHaveLength(3);
    expect(out.layers.map((l) => [l.index, l.assetId])).toEqual([
      [0, "asset_gen_1"],
      [1, "asset_gen_2"],
      [2, "asset_gen_3"],
    ]);
    expect(out.reusedGeneration).toBe(true);
    expect(existsSync(resultDir(deps))).toBe(false);
  });

  it("fails clearly when the model returns fewer than two layers (nothing uploaded)", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    await seedSource(state);
    const gemini = geminiLayers([await png(40, 50, "#5a7d3a")]);
    const deps = makeDeps(api, gemini.fetchFn);
    const payload = ImageLayersPayload.parse({ sourceAssetId: SOURCE_ID });

    await expect(createImageLayersHandler(deps).run(payload, ctxFor(payload))).rejects.toThrow(
      "Gemini görseli katmanlara ayıramadı: yalnızca 1 katman döndü.",
    );
    expect(state.uploads).toEqual([]);
    expect(existsSync(resultDir(deps))).toBe(false);
  });

  it("notes a layer of another shape than the source", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    await seedSource(state);
    const gemini = geminiLayers([await png(40, 50, "#5a7d3a"), await png(50, 50, "#c0392b", 0.5)]);
    const payload = ImageLayersPayload.parse({ sourceAssetId: SOURCE_ID });
    const out = await createImageLayersHandler(makeDeps(api, gemini.fetchFn)).run(
      payload,
      ctxFor(payload),
    );
    expect(out.layers).toHaveLength(2);
    expect(out.notes).toEqual([
      "2. katmanın oranı kaynak görselden farklı (50×50, kaynak 40×50); üst üste konunca hizası kayabilir.",
    ]);
  });

  it("asks for the Gemini key in Turkish and never calls the model without it", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    await seedSource(state);
    const gemini = geminiLayers(await threeLayers());
    const payload = ImageLayersPayload.parse({ sourceAssetId: SOURCE_ID });
    await expect(
      createImageLayersHandler(makeDeps(api, gemini.fetchFn, {})).run(payload, ctxFor(payload)),
    ).rejects.toThrow(/Katmanlara ayırmak için Gemini API anahtarı gerekli.*GEMINI_API_KEY/);
    expect(gemini.seen).toEqual([]);
  });

  it("refuses another brand's picture, a missing one and one in the trash before paying", async () => {
    const payload = ImageLayersPayload.parse({ sourceAssetId: SOURCE_ID });
    const cases: [Partial<Asset> | null, string][] = [
      [{ brandId: "brand_2" }, "Bu görsel bu markanın medyasında değil."],
      [{ deletedAt: NOW }, "Görsel çöp kutusunda; katmanlara ayırmak için önce geri alın."],
      [null, "Katmanlara ayrılacak görsel bulunamadı; silinmiş olabilir."],
    ];
    for (const [overrides, message] of cases) {
      const { api, state } = createFakeApi({ brands: [fakeBrand()] });
      if (overrides) await seedSource(state, overrides);
      const gemini = geminiLayers(await threeLayers());
      await expect(
        createImageLayersHandler(makeDeps(api, gemini.fetchFn)).run(payload, ctxFor(payload)),
      ).rejects.toThrow(message);
      expect(gemini.seen).toEqual([]);
      expect(state.uploads).toEqual([]);
    }
  });
});

describe("image.layers helpers", () => {
  it("reserves from the budget what the contract estimates for the confirmation", () => {
    const at = new Date("2026-12-10T12:00:00Z");
    for (const size of ["1K", "2K"] as const) {
      expect(
        estimateImageCallUsd(
          DEFAULT_IMAGE_MODEL,
          {
            imageSize: size,
            inputImages: 1,
            outputImages: GEMINI_LAYERS_ESTIMATE_IMAGES,
            hasText: true,
          },
          at,
        ),
      ).toBeCloseTo(estimateImageLayersUsd(DEFAULT_IMAGE_MODEL, size, at), 9);
    }
  });

  it("asks for the source's own aspect ratio only", () => {
    expect(sourceAspectRatio(895, 1120)).toBe("4:5");
    expect(sourceAspectRatio(1080, 1350)).toBe("4:5");
    expect(sourceAspectRatio(1080, 1920)).toBe("9:16");
    expect(sourceAspectRatio(1000, 1000)).toBe("1:1");
    expect(sourceAspectRatio(1080, 480)).toBeUndefined();
    expect(sourceAspectRatio(0, 10)).toBeUndefined();
  });

  it("turns an EXIF-rotated photo upright and makes a big one smaller (PNG)", async () => {
    const rotated = await sharp({
      create: { width: 60, height: 40, channels: 3, background: "#336699" },
    })
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toBuffer();
    const upright = await prepareSource(new Uint8Array(rotated), "image/jpeg");
    expect([upright.width, upright.height]).toEqual([40, 60]);
    expect(upright.image.mimeType).toBe("image/png");
    const meta = await sharp(upright.image.bytes).metadata();
    expect([meta.width, meta.height]).toEqual([40, 60]);

    const big = await png(MAX_SOURCE_EDGE + 400, 1000, "#ffffff");
    const smaller = await prepareSource(big, "image/png");
    expect([smaller.width, smaller.height]).toEqual([MAX_SOURCE_EDGE + 400, 1000]);
    expect((await sharp(smaller.image.bytes).metadata()).width).toBe(MAX_SOURCE_EDGE);

    const plain = await png(40, 50, "#000000");
    const same = await prepareSource(plain, "image/png; charset=binary");
    expect(same.image).toEqual({ bytes: plain, mimeType: "image/png" });

    await expect(prepareSource(new Uint8Array([1, 2, 3]), "image/png")).rejects.toThrow(
      "Kaynak görsel okunamadı; katmanlara ayrılamadı.",
    );
  });

  it("names each layer after the source", () => {
    expect(layerFileName("Tarla sahnesi.jpeg", 0, "png")).toBe("Tarla sahnesi · katman 1.png");
    expect(layerFileName(null, 2, "png")).toBe("Görsel · katman 3.png");
    expect(layerFileName("ai-image-1733.png", 1, "jpg")).toBe("ai-image-1733 · katman 2.jpg");
    // A temporary source's prefix never makes a layer temporary by itself.
    expect(layerFileName("gecici-katman.png", 0, "png")).toBe("katman · katman 1.png");
  });

  it("for the post editor: temporary layers, the temporary source deleted at the end", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    await seedSource(state, { originalFilename: "gecici-Tarla sahnesi.png" });
    const gemini = geminiLayers(await threeLayers());
    const deps = makeDeps(api, gemini.fetchFn);
    const payload = ImageLayersPayload.parse({ sourceAssetId: SOURCE_ID, temporary: true });
    const out = await createImageLayersHandler(deps).run(payload, ctxFor(payload));
    expect(out.layers).toHaveLength(3);
    expect(state.assetDeletes).toEqual([SOURCE_ID]);
    expect(state.assetRecords.map((a) => a.originalFilename)).toEqual([
      "gecici-Tarla sahnesi · katman 1.png",
      "gecici-Tarla sahnesi · katman 2.png",
      "gecici-Tarla sahnesi · katman 3.png",
    ]);
  });

  it("never deletes a person's own source", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    // A generated picture of the brand's media (not a temporary file), split for the editor.
    await seedSource(state);
    const gemini = geminiLayers(await threeLayers());
    const deps = makeDeps(api, gemini.fetchFn);
    const payload = ImageLayersPayload.parse({ sourceAssetId: SOURCE_ID, temporary: true });
    await createImageLayersHandler(deps).run(payload, ctxFor(payload));
    expect(state.assetDeletes).toEqual([]);
    expect(state.assetRecords.map((a) => a.id)).toContain(SOURCE_ID);
  });
});
