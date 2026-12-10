import { describe, expect, it } from "vitest";
import {
  ApprovalCheckReport,
  BrandProduct,
  BrandProductUpdate,
  canvasFormatFor,
  ImageGeneratePayload,
  JOB_PAYLOAD_SCHEMAS,
  JOB_TYPE_LANES,
  JobType,
  MAX_IMAGE_ATTEMPTS,
} from "../src/index.ts";

/** The product post line's contract (docs/URETIM-RESIM.md "Ürün postu hattı", 0041). */
describe("product post line contract", () => {
  it("reads products from older servers without the label fields", () => {
    const old = BrandProduct.parse({
      id: "p1",
      brandId: "b1",
      name: "Nitro-Plus",
      description: "",
      category: "",
      tags: [],
      notes: "",
      imageAssetIds: [],
      createdAt: "2026-11-30T10:00:00.000Z",
      updatedAt: "2026-11-30T10:00:00.000Z",
    });
    expect(old.labelText).toBeUndefined();
  });

  it("validates the label fields of an edit", () => {
    expect(
      BrandProductUpdate.safeParse({
        labelText: "NITRO-PLUS 9+B",
        labelSource: "vision",
        labelColors: ["#1E5631"],
        packaging: "jerrycan",
        photoKind: "cutout",
        netQuantity: "20 L",
      }).success,
    ).toBe(true);
    expect(BrandProductUpdate.safeParse({ packaging: "barrel" }).success).toBe(false);
    expect(BrandProductUpdate.safeParse({ labelColors: ["green"] }).success).toBe(false);
  });

  it("takes a strategy and a number of tries on image.generate", () => {
    const p = ImageGeneratePayload.parse({ prompt: "sera", strategy: "composite", maxAttempts: 3 });
    expect(p).toMatchObject({ strategy: "composite", maxAttempts: 3 });
    expect(ImageGeneratePayload.parse({ prompt: "sera" }).strategy).toBeUndefined();
    expect(
      ImageGeneratePayload.safeParse({ prompt: "sera", maxAttempts: MAX_IMAGE_ATTEMPTS + 1 })
        .success,
    ).toBe(false);
    expect(ImageGeneratePayload.safeParse({ prompt: "sera", strategy: "magic" }).success).toBe(
      false,
    );
  });

  it("has the label read job (light lane, its own payload)", () => {
    expect(JobType.options).toContain("product.label_read");
    expect(JOB_TYPE_LANES["product.label_read"]).toBe("light");
    expect(JOB_PAYLOAD_SCHEMAS["product.label_read"]?.safeParse({ productId: "p1" }).success).toBe(
      true,
    );
  });

  it("keeps the tries in the check report", () => {
    const r = ApprovalCheckReport.parse({
      passed: true,
      items: [],
      summary: "",
      attempts: [
        {
          attempt: 1,
          strategy: "full",
          passed: false,
          problems: ["etiket hatası: x"],
          outcome: "retried",
        },
        { attempt: 2, strategy: "full", passed: true, outcome: "chosen" },
      ],
    });
    expect(r.attempts?.[1]?.problems).toEqual([]);
    // Optional: a try whose label was redrawn with a mask; older records have no field.
    expect(r.attempts?.[1]?.labelRepaired).toBeUndefined();
    const repaired = ApprovalCheckReport.parse({
      passed: true,
      attempts: [
        { attempt: 1, strategy: "full", passed: true, outcome: "chosen", labelRepaired: true },
      ],
    });
    expect(repaired.attempts?.[0]?.labelRepaired).toBe(true);
  });

  it("makes a 3:4 feed post when the brief asks", () => {
    expect(canvasFormatFor("post", "Ürün postu, 3:4 (1080x1440)")).toEqual({
      width: 1080,
      height: 1440,
    });
    expect(canvasFormatFor("post", "1080×1440")).toEqual({ width: 1080, height: 1440 });
    expect(canvasFormatFor("story", "3:4")).toEqual({ width: 1080, height: 1920 });
    expect(canvasFormatFor("post", "13:45 saatinde")).toEqual({ width: 1080, height: 1350 });
  });
});
