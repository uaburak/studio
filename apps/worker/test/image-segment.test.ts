import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type Asset,
  ImageSegmentOutput,
  ImageSegmentPayload,
  type ImageSegmentPayloadInput,
  type Job,
} from "@studio/contract";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { loadAgentSettings } from "../src/agent.ts";
import { ClaudeGate } from "../src/claude/gate.ts";
import {
  createImageSegmentHandler,
  type ImageSegmentDeps,
  VISION_HELPER_OUTDATED,
} from "../src/image/segment.ts";
import { silentLogger } from "../src/log.ts";
import type { JobContext } from "../src/registry.ts";
import {
  missingVisionHelper,
  VISION_HELPER_MISSING,
  type VisionHelper,
} from "../src/vision/helper.ts";
import { createFakeApi, type FakeApiState, fakeBrand, NOW } from "./fake-api.ts";
import { fakeVision } from "./fake-vision.ts";

const SOURCE_ID = "asset_src";

function ctxFor(payload: ImageSegmentPayloadInput, jobId = "job_segment_1"): JobContext {
  const job: Job = {
    id: jobId,
    type: "image.segment",
    status: "running",
    brandId: "brand_1",
    payload: payload as Record<string, unknown>,
    createdAt: NOW,
    updatedAt: NOW,
  };
  return {
    jobId,
    job,
    attempt: 1,
    workerId: "mac",
    signal: new AbortController().signal,
    progress: () => {},
    log: () => {},
  };
}

function sourceRecord(overrides: Partial<Asset> = {}): Asset {
  return {
    id: SOURCE_ID,
    brandId: "brand_1",
    kind: "image",
    source: "upload",
    objectKey: `brands/brand_1/${SOURCE_ID}`,
    mimeType: "image/png",
    bytes: 100,
    sha256: "0".repeat(64),
    width: 400,
    height: 500,
    durationMs: null,
    originalFilename: "Sahne.png",
    createdAt: NOW,
    ...overrides,
  };
}

async function seedSource(state: FakeApiState, overrides: Partial<Asset> = {}) {
  const buf = await sharp({
    create: { width: 400, height: 500, channels: 3, background: { r: 90, g: 125, b: 58 } },
  })
    .png()
    .toBuffer();
  state.assets.set(SOURCE_ID, {
    bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
    contentType: "image/png",
  });
  state.assetRecords.push(sourceRecord(overrides));
}

function makeDeps(api: ImageSegmentDeps["api"], vision: VisionHelper): ImageSegmentDeps {
  return {
    api,
    gate: new ClaudeGate({
      runner: async () => {
        throw new Error("unused");
      },
    }),
    settings: loadAgentSettings({}),
    logger: silentLogger,
    health: () => ({ state: "ok", message: "ok", checkedAt: NOW }),
    stateDir: mkdtempSync(path.join(tmpdir(), "worker-segment-")),
    vision,
  };
}

const visionTmp = (deps: ImageSegmentDeps) => {
  try {
    return readdirSync(path.join(deps.stateDir, "vision-tmp"));
  } catch {
    return [];
  }
};

describe("image.segment: Vision's object masks for the post editor", () => {
  it("returns one mask per object, largest first, at the masks' size", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    await seedSource(state);
    const vision = fakeVision({
      instances: [
        { box: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 } },
        { box: { x: 0.4, y: 0.3, width: 0.5, height: 0.6 } },
      ],
    });
    const deps = makeDeps(api, vision);
    const payload = ImageSegmentPayload.parse({ sourceAssetId: SOURCE_ID, maxSide: 100 });
    expect(payload.maxSide).toBe(100);

    const out = ImageSegmentOutput.parse(
      await createImageSegmentHandler(deps).run(payload, ctxFor(payload)),
    );

    expect(out).toMatchObject({
      sourceAssetId: SOURCE_ID,
      sourceWidth: 400,
      sourceHeight: 500,
      width: 80,
      height: 100,
    });
    expect(out.objects.map((o) => o.box)).toEqual([
      { x: 0.4, y: 0.3, width: 0.5, height: 0.6 },
      { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
    ]);
    expect(out.objects[0]?.area).toBeCloseTo(0.3);
    // The masks are PNGs (base64, no data: prefix) of the output's size, white inside the object.
    const first = out.objects[0];
    expect(first?.mask.startsWith("data:")).toBe(false);
    const { data, info } = await sharp(Buffer.from(first?.mask ?? "", "base64"))
      .greyscale()
      .raw()
      .toBuffer({ resolveWithObject: true });
    expect([info.width, info.height]).toEqual([80, 100]);
    expect(data[60 * 80 + 52]).toBe(255);
    expect(data[0]).toBe(0);

    expect(vision.calls).toEqual([{ command: "instance-masks", file: expect.any(String) }]);
    // Nothing stored: no upload, no spend; the helper's copy is gone; a person's file is kept.
    expect(state.uploads).toEqual([]);
    expect(visionTmp(deps)).toEqual([]);
    expect(state.assetDeletes).toEqual([]);
  });

  it("a picture without objects is an empty list, and its temporary source is deleted", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    await seedSource(state, { source: "generated", originalFilename: "gecici-Sahne.png" });
    const deps = makeDeps(api, fakeVision({ instances: [] }));
    const payload = ImageSegmentPayload.parse({ sourceAssetId: SOURCE_ID, temporary: true });
    const out = await createImageSegmentHandler(deps).run(payload, ctxFor(payload));
    expect(out.objects).toEqual([]);
    expect([out.width, out.height]).toEqual([400, 500]);
    expect(state.assetDeletes).toEqual([SOURCE_ID]);
  });

  it("keeps at most 16 objects", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    await seedSource(state);
    const instances = Array.from({ length: 20 }, (_, i) => ({
      box: { x: 0, y: i * 0.05, width: 0.05 + i * 0.01, height: 0.05 },
    }));
    const deps = makeDeps(api, fakeVision({ instances }));
    const payload = ImageSegmentPayload.parse({ sourceAssetId: SOURCE_ID, maxSide: 64 });
    const out = ImageSegmentOutput.parse(
      await createImageSegmentHandler(deps).run(payload, ctxFor(payload)),
    );
    expect(out.objects).toHaveLength(16);
    expect(out.objects[0]?.box.width).toBeCloseTo(0.24);
  });

  it("without the helper: a Turkish error, and the temporary source deleted", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    await seedSource(state, { source: "generated", originalFilename: "gecici-Sahne.png" });
    const deps = makeDeps(api, missingVisionHelper());
    const payload = ImageSegmentPayload.parse({ sourceAssetId: SOURCE_ID, temporary: true });
    await expect(createImageSegmentHandler(deps).run(payload, ctxFor(payload))).rejects.toThrow(
      VISION_HELPER_MISSING,
    );
    expect(state.assetDeletes).toEqual([SOURCE_ID]);
  });

  it("an older helper without the command says to update it; the copy is removed", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    await seedSource(state);
    const deps = makeDeps(
      api,
      fakeVision({
        instancesError: { code: "bad_request", message: "Bilinmeyen komut: instance-masks" },
      }),
    );
    const payload = ImageSegmentPayload.parse({ sourceAssetId: SOURCE_ID });
    await expect(createImageSegmentHandler(deps).run(payload, ctxFor(payload))).rejects.toThrow(
      VISION_HELPER_OUTDATED,
    );
    expect(visionTmp(deps)).toEqual([]);
  });

  it("a helper timeout is retried", async () => {
    const { api, state } = createFakeApi({ brands: [fakeBrand()] });
    await seedSource(state);
    const deps = makeDeps(
      api,
      fakeVision({ instancesError: { code: "timeout", message: "zaman aşımı" } }),
    );
    const payload = ImageSegmentPayload.parse({ sourceAssetId: SOURCE_ID });
    await expect(
      createImageSegmentHandler(deps).run(payload, ctxFor(payload)),
    ).rejects.toMatchObject({ name: "RetryableError" });
  });

  it("refuses another brand's picture, a missing one and one in the trash", async () => {
    const payload = ImageSegmentPayload.parse({ sourceAssetId: SOURCE_ID });
    const cases: [Partial<Asset> | null, string][] = [
      [{ brandId: "brand_2" }, "Bu görsel bu markanın medyasında değil."],
      [{ deletedAt: NOW }, "Görsel çöp kutusunda; nesne seçimi için önce geri alın."],
      [null, "Nesneleri seçilecek görsel bulunamadı; silinmiş olabilir."],
    ];
    for (const [overrides, message] of cases) {
      const { api, state } = createFakeApi({ brands: [fakeBrand()] });
      if (overrides) await seedSource(state, overrides);
      const vision = fakeVision({ instances: [] });
      await expect(
        createImageSegmentHandler(makeDeps(api, vision)).run(payload, ctxFor(payload)),
      ).rejects.toThrow(message);
      expect(vision.calls).toEqual([]);
    }
  });
});
