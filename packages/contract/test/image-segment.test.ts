import { describe, expect, it } from "vitest";
import {
  ImageSegmentOutput,
  ImageSegmentPayload,
  INTERNAL_JOB_TYPES,
  isRetryableJob,
  JOB_PAYLOAD_SCHEMAS,
  JOB_TYPE_REQUIREMENTS,
  JobType,
  jobLane,
  jobRequirementsFor,
  MAX_IMAGE_SEGMENT_OBJECTS,
} from "../src/index.ts";

const object = (area: number) => ({
  mask: "iVBORw0KGgo=",
  box: { x: 0.1, y: 0.2, width: 0.3, height: 0.4 },
  area,
});

describe("image.segment (Nesne seçimi)", () => {
  it("is a brand job of the light lane, created through POST /api/jobs", () => {
    expect(JobType.options).toContain("image.segment");
    expect(JOB_TYPE_REQUIREMENTS["image.segment"]).toEqual({ brand: true, content: false });
    expect(jobLane("image.segment")).toBe("light");
    expect(JOB_PAYLOAD_SCHEMAS["image.segment"]).toBe(ImageSegmentPayload);
    expect((INTERNAL_JOB_TYPES as readonly string[]).includes("image.segment")).toBe(false);
    expect(isRetryableJob({ type: "image.segment", status: "failed" })).toBe(false);
    // No feature requirement: a worker without the helper fails it in Turkish at once.
    expect(jobRequirementsFor("image.segment", { sourceAssetId: "a" })).toEqual([]);
  });

  it("needs the picture; the masks' long side defaults to 1024 (64…2048)", () => {
    expect(ImageSegmentPayload.parse({ sourceAssetId: "asset_1" })).toEqual({
      sourceAssetId: "asset_1",
      maxSide: 1024,
    });
    expect(
      ImageSegmentPayload.parse({
        sourceAssetId: "asset_1",
        temporary: true,
        contentId: "cnt_1",
        maxSide: 512,
      }),
    ).toEqual({ sourceAssetId: "asset_1", temporary: true, contentId: "cnt_1", maxSide: 512 });
    expect(ImageSegmentPayload.safeParse({}).success).toBe(false);
    for (const maxSide of [63, 2049, 100.5]) {
      expect(ImageSegmentPayload.safeParse({ sourceAssetId: "a", maxSide }).success).toBe(false);
    }
  });

  it("returns at most 16 objects with masks, 0…1 boxes and areas; none is fine", () => {
    const base = {
      sourceAssetId: "asset_1",
      sourceWidth: 1080,
      sourceHeight: 1350,
      width: 819,
      height: 1024,
    };
    expect(ImageSegmentOutput.parse({ ...base, objects: [] }).objects).toEqual([]);
    expect(ImageSegmentOutput.parse({ ...base, objects: [object(0.4), object(0.1)] })).toEqual({
      ...base,
      objects: [object(0.4), object(0.1)],
    });
    const many = Array.from({ length: MAX_IMAGE_SEGMENT_OBJECTS + 1 }, () => object(0.01));
    expect(ImageSegmentOutput.safeParse({ ...base, objects: many }).success).toBe(false);
    expect(ImageSegmentOutput.safeParse({ ...base, objects: [object(1.2)] }).success).toBe(false);
    expect(
      ImageSegmentOutput.safeParse({ ...base, objects: [{ ...object(0.1), mask: "" }] }).success,
    ).toBe(false);
  });
});
