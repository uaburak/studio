import { describe, expect, it } from "vitest";
import {
  DEFAULT_IMAGE_MODEL,
  estimateImageEditUsd,
  ImageEditOutput,
  ImageEditPayload,
  ImageLayersPayload,
  INTERNAL_JOB_TYPES,
  isRetryableJob,
  isTemporaryAsset,
  JOB_PAYLOAD_SCHEMAS,
  JOB_TYPE_REQUIREMENTS,
  JobType,
  jobLane,
  MAX_IMAGE_EDIT_REFERENCES,
  TEMPORARY_ASSET_PREFIX,
  temporaryAssetName,
} from "../src/index.ts";

describe("image.edit (Alanı düzelt)", () => {
  it("is a brand job of the image lane, retryable, created through POST /api/jobs", () => {
    expect(JobType.options).toContain("image.edit");
    expect(JOB_TYPE_REQUIREMENTS["image.edit"]).toEqual({ brand: true, content: false });
    expect(jobLane("image.edit")).toBe("image");
    expect(JOB_PAYLOAD_SCHEMAS["image.edit"]).toBe(ImageEditPayload);
    expect((INTERNAL_JOB_TYPES as readonly string[]).includes("image.edit")).toBe(false);
    expect(isRetryableJob({ type: "image.edit", status: "failed" })).toBe(true);
  });

  it("needs the picture, the mask and the prompt; the rest is optional", () => {
    expect(
      ImageEditPayload.parse({ baseAssetId: "a1", maskAssetId: "m1", prompt: "  kırmızı elma " }),
    ).toEqual({ baseAssetId: "a1", maskAssetId: "m1", maskMode: "white", prompt: "kırmızı elma" });
    expect(
      ImageEditPayload.parse({
        baseAssetId: "a1",
        maskAssetId: "m1",
        maskMode: "alpha",
        prompt: "x",
        referenceAssetIds: ["r1", "r2", "r3"],
        imageSize: "2K",
        model: " gemini-nano-banana-3 ",
        contentId: "cnt_1",
        composite: true,
        temporary: true,
      }),
    ).toMatchObject({
      maskMode: "alpha",
      referenceAssetIds: ["r1", "r2", "r3"],
      imageSize: "2K",
      model: "gemini-nano-banana-3",
      composite: true,
      temporary: true,
    });
    const base = { baseAssetId: "a1", maskAssetId: "m1", prompt: "x" };
    expect(ImageEditPayload.safeParse({ ...base, prompt: "   " }).success).toBe(false);
    expect(ImageEditPayload.safeParse({ baseAssetId: "a1", prompt: "x" }).success).toBe(false);
    expect(ImageEditPayload.safeParse({ ...base, imageSize: "4K" }).success).toBe(false);
    expect(ImageEditPayload.safeParse({ ...base, maskMode: "black" }).success).toBe(false);
    expect(
      ImageEditPayload.safeParse({
        ...base,
        referenceAssetIds: Array.from({ length: MAX_IMAGE_EDIT_REFERENCES + 1 }, (_, i) => `r${i}`),
      }).success,
    ).toBe(false);
  });

  it("answers one asset at the picture's size", () => {
    const out = ImageEditOutput.parse({
      assetId: "asset_edit",
      width: 1790,
      height: 2240,
      mimeType: "image/png",
      model: "gemini-nano-banana-3",
    });
    expect(out.assetId).toBe("asset_edit");
    expect(ImageEditOutput.safeParse({ assetId: "a", width: 0, height: 1 }).success).toBe(false);
  });

  it("estimates one edit: two pictures in, one out, the thinking (NB3 1K ≈ 0,045 $)", () => {
    const at = new Date("2026-12-10T12:00:00Z");
    // (500 text + 2 × 1120 pictures) × 1,50 $ + 1000 thinking × 7,50 $ + 1120 × 30 $ per 1M.
    const oneK = estimateImageEditUsd(DEFAULT_IMAGE_MODEL, "1K", at);
    expect(oneK).toBeCloseTo(0.04521, 6);
    // The real try (docs/NB3-API-NOTLARI.md §9: 0,0443 $) is within a few percent.
    expect(Math.abs(oneK - 0.0443) / 0.0443).toBeLessThan(0.05);
    expect(estimateImageEditUsd(DEFAULT_IMAGE_MODEL, undefined, at)).toBeCloseTo(oneK, 9);
    expect(estimateImageEditUsd(DEFAULT_IMAGE_MODEL, "2K", at)).toBeCloseTo(0.06201, 6);
    // Each reference picture is one more input picture (1120 × 1,50 $ per 1M).
    expect(estimateImageEditUsd(DEFAULT_IMAGE_MODEL, "1K", at, 2) - oneK).toBeCloseTo(0.00336, 6);
    // A model without a price row: a flat 0,04 $.
    expect(estimateImageEditUsd("some-future-image-model", "1K", at)).toBeCloseTo(0.04, 6);
  });

  it("lets a layer split's results be temporary too", () => {
    expect(ImageLayersPayload.parse({ sourceAssetId: "a1", temporary: true })).toEqual({
      sourceAssetId: "a1",
      imageSize: "1K",
      temporary: true,
    });
  });
});

describe("temporary files (Bir görsel = tek dosya)", () => {
  it("are generated files named gecici-…", () => {
    expect(TEMPORARY_ASSET_PREFIX).toBe("gecici-");
    expect(temporaryAssetName("taban.png")).toBe("gecici-taban.png");
    expect(temporaryAssetName("gecici-taban.png")).toBe("gecici-taban.png");
    expect(temporaryAssetName("  ")).toBe("gecici-dosya");
    expect(isTemporaryAsset({ source: "generated", originalFilename: "gecici-maske.png" })).toBe(
      true,
    );
    // A person's own upload is never temporary, whatever its name; nor a nameless file.
    expect(isTemporaryAsset({ source: "upload", originalFilename: "gecici-maske.png" })).toBe(
      false,
    );
    expect(isTemporaryAsset({ source: "generated", originalFilename: "kare-1.png" })).toBe(false);
    expect(isTemporaryAsset({ source: "generated", originalFilename: null })).toBe(false);
  });
});
