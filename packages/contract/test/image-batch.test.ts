import { describe, expect, it } from "vitest";
import {
  aiCallCostUsd,
  GEMINI_BATCH_PRICE_FACTOR,
  GenerationEstimateQuery,
  geminiCostUsd,
  IMAGE_BATCH_MIN_LEAD_MS,
  ImageBatchSubmitPayload,
  ImageGeneratePayload,
  imageBatchAllowed,
  imageOutputTokens,
  jobLane,
  jobRequirementsFor,
  SlotImageRequest,
} from "../src/index.ts";

describe("“Ucuz ama yavaş”: Gemini Batch API (Faz 5)", () => {
  it("prices a batch answer at half", () => {
    expect(GEMINI_BATCH_PRICE_FACTOR).toBe(0.5);
    const sample = {
      model: "gemini-nano-banana-3",
      promptTokens: 600,
      cachedTokens: 0,
      candidatesTokens: 1680,
      thoughtsTokens: 0,
      imageOutputTokens: 1680,
    };
    const full = geminiCostUsd(sample) as number;
    expect(full).toBeGreaterThan(0.04);
    expect(geminiCostUsd({ ...sample, batch: true })).toBeCloseTo(full / 2, 6);
    const call = {
      provider: "gemini" as const,
      model: "gemini-nano-banana-3",
      inputTokens: 600,
      imageOutputTokens: imageOutputTokens("gemini-nano-banana-3", "2K"),
    };
    expect(aiCallCostUsd({ ...call, batch: true })).toBeCloseTo(
      (aiCallCostUsd(call) as number) / 2,
      6,
    );
  });

  it("keeps posts published within 48 hours out of a batch (a day in Türkiye)", () => {
    const now = new Date("2026-12-10T12:00:00Z");
    expect(IMAGE_BATCH_MIN_LEAD_MS).toBe(48 * 3_600_000);
    expect(imageBatchAllowed(null, now)).toBe(true);
    expect(imageBatchAllowed("2026-12-11", now)).toBe(false);
    // 2026-12-12 00:00 +03 = 11 Dec 21:00 UTC: 33 hours away.
    expect(imageBatchAllowed("2026-12-12", now)).toBe(false);
    // 2026-12-13 00:00 +03 = 12 Dec 21:00 UTC: 57 hours away.
    expect(imageBatchAllowed("2026-12-13", now)).toBe(true);
    expect(imageBatchAllowed("2026-12-01", now)).toBe(false);
  });

  it("carries the choice, the batch's picture and the note in the payloads", () => {
    expect(SlotImageRequest.parse({ consented: true, batch: true }).batch).toBe(true);
    const picture = ImageGeneratePayload.parse({
      prompt: "tarla",
      batchRaw: { batchId: "job_1", slotId: "photo" },
      batchNote: "Toplu üretim başarısız oldu; görsel hızlı yoldan üretiliyor.",
    });
    expect(picture.batchRaw).toEqual({ batchId: "job_1", slotId: "photo" });
    expect(() =>
      ImageGeneratePayload.parse({ prompt: "x", batchRaw: { batchId: "../etc", slotId: "a" } }),
    ).toThrow();
    const submit = ImageBatchSubmitPayload.parse({
      contentId: "01a25f00-0000-7000-8000-000000000001",
      items: [{ slotId: "photo", payload: { prompt: "tarla" } }],
      date: "2026-12-30",
    });
    expect(submit.items[0]?.payload.imageSize).toBe("2K");
  });

  it("runs only on the Mac, in the picture lane", () => {
    expect(jobRequirementsFor("image.batch_submit", {})).toEqual(["host:mac"]);
    expect(
      jobRequirementsFor("image.generate", { batchRaw: { batchId: "j", slotId: "s" } }),
    ).toEqual(["host:mac"]);
    expect(jobRequirementsFor("image.generate", {})).toEqual([]);
    expect(jobLane("image.batch_submit")).toBe("image");
  });

  it("reads the estimate's choice from the query string", () => {
    expect(GenerationEstimateQuery.parse({ count: "3", imageBatch: "true" }).imageBatch).toBe(true);
    expect(GenerationEstimateQuery.parse({ count: "3", imageBatch: "false" }).imageBatch).toBe(
      false,
    );
    expect(GenerationEstimateQuery.parse({ count: "3" }).imageBatch).toBe(false);
  });
});
