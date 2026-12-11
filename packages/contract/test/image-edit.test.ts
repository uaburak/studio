import { describe, expect, it } from "vitest";
import {
  DEFAULT_IMAGE_MODEL,
  estimateImageEditUsd,
  ImageEditOutput,
  ImageEditPayload,
  ImageLayersPayload,
  INTERNAL_JOB_TYPES,
  imageEditMode,
  isRetryableJob,
  isTemporaryAsset,
  JOB_PAYLOAD_SCHEMAS,
  JOB_TYPE_REQUIREMENTS,
  JobType,
  jobLane,
  MAX_IMAGE_EDIT_REFERENCES,
  nearestImageAspect,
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

  it("runs the post editor's other tools by `mode`, each with what it needs", () => {
    const ok = (p: Record<string, unknown>) => ImageEditPayload.safeParse(p).success;
    // erase / expand: picture + mask, the prompt optional
    expect(ok({ mode: "erase", baseAssetId: "a", maskAssetId: "m", maskMode: "alpha" })).toBe(true);
    expect(ok({ mode: "erase", baseAssetId: "a" })).toBe(false);
    expect(ok({ mode: "expand", baseAssetId: "a", maskAssetId: "m", prompt: "deniz" })).toBe(true);
    // remove-background / upscale: the picture alone
    expect(ok({ mode: "remove-background", baseAssetId: "a", temporary: true })).toBe(true);
    expect(ok({ mode: "remove-background", baseAssetId: "a", maskAssetId: "m" })).toBe(false);
    expect(ok({ mode: "upscale", baseAssetId: "a", imageSize: "4K" })).toBe(true);
    expect(ok({ mode: "upscale", baseAssetId: "a", prompt: "net" })).toBe(false);
    expect(ok({ mode: "upscale", baseAssetId: "a", referenceAssetIds: ["r"] })).toBe(false);
    // edit: picture + prompt; generate: prompt (+ aspect), no picture
    expect(ok({ mode: "edit", baseAssetId: "a", prompt: "gün batımı" })).toBe(true);
    expect(ok({ mode: "edit", baseAssetId: "a" })).toBe(false);
    expect(
      ok({ mode: "generate", prompt: "kedi", aspectRatio: "16:9", referenceAssetIds: ["r"] }),
    ).toBe(true);
    expect(ok({ mode: "generate", prompt: "kedi", baseAssetId: "a" })).toBe(false);
    expect(ok({ mode: "generate" })).toBe(false);
    // 4K, the aspect and an approval belong to their own modes
    expect(ok({ baseAssetId: "a", maskAssetId: "m", prompt: "x", aspectRatio: "1:1" })).toBe(false);
    expect(ok({ mode: "edit", baseAssetId: "a", prompt: "x", imageSize: "4K" })).toBe(false);
    expect(ok({ mode: "erase", baseAssetId: "a", maskAssetId: "m", approvalId: "ap" })).toBe(false);
    expect(imageEditMode({})).toBe("area");
    expect(imageEditMode({ mode: "upscale" })).toBe("upscale");
  });

  it("finds the model's aspect ratio nearest a size", () => {
    expect(nearestImageAspect(1024, 1024)).toBe("1:1");
    expect(nearestImageAspect(1080, 1350)).toBe("4:5");
    expect(nearestImageAspect(1920, 1080)).toBe("16:9");
    expect(nearestImageAspect(280, 160)).toBe("16:9");
    expect(nearestImageAspect(300, 200)).toBe("3:2");
    expect(nearestImageAspect(5000, 1000)).toBe("21:9");
  });

  it("estimates each mode (NB3)", () => {
    const at = new Date("2026-12-10T12:00:00Z");
    const m = DEFAULT_IMAGE_MODEL;
    const area = estimateImageEditUsd(m, "1K", at);
    expect(estimateImageEditUsd(m, "1K", at, 0, "erase")).toBeCloseTo(area, 9);
    expect(estimateImageEditUsd(m, "1K", at, 0, "expand")).toBeCloseTo(area, 9);
    // One picture in: (500 + 1120) × 1,50 + 1000 × 7,50 + 1120 × 30 per 1M
    expect(estimateImageEditUsd(m, "1K", at, 0, "remove-background")).toBeCloseTo(0.04353, 6);
    expect(estimateImageEditUsd(m, "1K", at, 0, "edit")).toBeCloseTo(0.04353, 6);
    // No picture in
    expect(estimateImageEditUsd(m, "1K", at, 0, "generate")).toBeCloseTo(0.04185, 6);
    // Upscale: 1120 in, no text, no thinking; 2K = 1680 out, 4K = 3780 out
    expect(estimateImageEditUsd(m, "2K", at, 0, "upscale")).toBeCloseTo(0.05208, 6);
    expect(estimateImageEditUsd(m, "4K", at, 0, "upscale")).toBeCloseTo(0.11508, 6);
    // References don't count where they can't be sent
    expect(estimateImageEditUsd(m, "2K", at, 3, "upscale")).toBeCloseTo(0.05208, 6);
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
