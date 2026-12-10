import { describe, expect, it } from "vitest";
import {
  DEFAULT_IMAGE_MODEL,
  estimateImageLayersUsd,
  IMAGE_LAYERS_ESTIMATE_OUTPUTS,
  ImageLayersOutput,
  ImageLayersPayload,
  INTERNAL_JOB_TYPES,
  isRetryableJob,
  JOB_PAYLOAD_SCHEMAS,
  JOB_TYPE_REQUIREMENTS,
  JobType,
  jobLane,
  MAX_IMAGE_LAYERS,
} from "../src/index.ts";

const layer = (index: number) => ({
  assetId: `asset_layer_${index}`,
  index,
  width: 895,
  height: 1120,
  mimeType: "image/png",
});

describe("image.layers (Katmanlara ayır)", () => {
  it("is a brand job of the image lane, retryable, created through POST /api/jobs", () => {
    expect(JobType.options).toContain("image.layers");
    expect(JOB_TYPE_REQUIREMENTS["image.layers"]).toEqual({ brand: true, content: false });
    expect(jobLane("image.layers")).toBe("image");
    expect(JOB_PAYLOAD_SCHEMAS["image.layers"]).toBe(ImageLayersPayload);
    expect((INTERNAL_JOB_TYPES as readonly string[]).includes("image.layers")).toBe(false);
    expect(isRetryableJob({ type: "image.layers", status: "failed" })).toBe(true);
  });

  it("needs only the source picture: post, size and model are optional", () => {
    expect(ImageLayersPayload.parse({ sourceAssetId: "asset_1" })).toEqual({
      sourceAssetId: "asset_1",
      imageSize: "1K",
    });
    expect(
      ImageLayersPayload.parse({
        sourceAssetId: "asset_1",
        contentId: "cnt_1",
        imageSize: "2K",
        model: " gemini-nano-banana-3 ",
      }),
    ).toEqual({
      sourceAssetId: "asset_1",
      contentId: "cnt_1",
      imageSize: "2K",
      model: "gemini-nano-banana-3",
    });
    expect(ImageLayersPayload.safeParse({}).success).toBe(false);
    expect(ImageLayersPayload.safeParse({ sourceAssetId: "" }).success).toBe(false);
    expect(ImageLayersPayload.safeParse({ sourceAssetId: "a", imageSize: "4K" }).success).toBe(
      false,
    );
  });

  it("returns at least two layers, bottom first, each its own asset", () => {
    const out = ImageLayersOutput.parse({
      layers: [layer(0), layer(1), layer(2)],
      model: "gemini-nano-banana-3",
      sourceAssetId: "asset_src",
      sourceWidth: 1790,
      sourceHeight: 2240,
    });
    expect(out.layers.map((l) => l.index)).toEqual([0, 1, 2]);
    expect(
      ImageLayersOutput.safeParse({ layers: [layer(0)], model: "m", sourceAssetId: "a" }).success,
    ).toBe(false);
    expect(
      ImageLayersOutput.safeParse({
        layers: Array.from({ length: MAX_IMAGE_LAYERS + 1 }, (_, i) => layer(i)),
        model: "m",
        sourceAssetId: "a",
      }).success,
    ).toBe(false);
  });

  it("estimates one split: one picture in, four pictures out (NB3 1K ≈ 0,14 $)", () => {
    const at = new Date("2026-12-10T12:00:00Z");
    // (500 text + 1120 picture) × 1,50 $ + 4 × 1120 × 30 $ per 1M tokens.
    expect(IMAGE_LAYERS_ESTIMATE_OUTPUTS).toBe(4);
    expect(estimateImageLayersUsd(DEFAULT_IMAGE_MODEL, "1K", at)).toBeCloseTo(0.13683, 6);
    expect(estimateImageLayersUsd(DEFAULT_IMAGE_MODEL, undefined, at)).toBeCloseTo(0.13683, 6);
    expect(estimateImageLayersUsd(DEFAULT_IMAGE_MODEL, "2K", at)).toBeCloseTo(0.20403, 6);
    // A model without a price row: a flat 0,04 $ per picture.
    expect(estimateImageLayersUsd("some-future-image-model", "1K", at)).toBeCloseTo(0.16, 6);
  });
});
