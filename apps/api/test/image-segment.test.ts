import { env } from "cloudflare:workers";
import { Asset, Job } from "@studio/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PAID_JOB_TYPES } from "../src/lib/brand-budget.ts";
import { api, BASE, createBrand, expectError, localFetch } from "./helpers.ts";

/*
 * `image.segment` ("Nesne seçimi"): a free job (Vision on the Mac) of one picture of the brand.
 * POST /api/jobs takes it with the brand and the picture, refuses another brand's picture or a
 * file that is not a picture, and queues it even with the budget used up.
 */

const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
]);

async function upload(brandId: string, kind?: string): Promise<Asset> {
  const form = new FormData();
  form.set("brandId", brandId);
  if (kind) form.set("kind", kind);
  form.set("file", new File([PNG], "sahne.png", { type: "image/png" }));
  const res = await localFetch(`${BASE}/api/assets`, { method: "POST", body: form });
  expect(res.status).toBe(201);
  return Asset.parse(await res.json());
}

const segmentJob = (body: Record<string, unknown>) => api<Job>("POST", "/api/jobs", body);

async function reset() {
  await env.DB.prepare("delete from ai_usage").run();
  await env.DB.prepare("delete from ai_settings").run();
}
beforeEach(reset);
afterEach(reset);

describe("image.segment jobs", () => {
  it("queues the brand's picture; refuses a foreign, missing or non-picture source", async () => {
    const brand = await createBrand();
    const other = await createBrand();
    const picture = await upload(brand.id);
    const res = await segmentJob({
      type: "image.segment",
      brandId: brand.id,
      payload: { sourceAssetId: picture.id, maxSide: 512 },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(Job.parse(res.body)).toMatchObject({
      type: "image.segment",
      status: "queued",
      brandId: brand.id,
      payload: { sourceAssetId: picture.id, maxSide: 512 },
    });

    const foreign = await upload(other.id);
    const document = await upload(brand.id, "other");
    expectError(
      await segmentJob({
        type: "image.segment",
        brandId: brand.id,
        payload: { sourceAssetId: foreign.id },
      }),
      404,
      "not_found",
    );
    expectError(
      await segmentJob({
        type: "image.segment",
        brandId: brand.id,
        payload: { sourceAssetId: "asset_missing" },
      }),
      404,
      "not_found",
    );
    expectError(
      await segmentJob({
        type: "image.segment",
        brandId: brand.id,
        payload: { sourceAssetId: document.id },
      }),
      400,
      "validation_error",
    );
    expectError(
      await segmentJob({
        type: "image.segment",
        brandId: brand.id,
        payload: { sourceAssetId: picture.id, maxSide: 4096 },
      }),
      400,
      "validation_error",
    );
  });

  it("is free: queued even with the budget used up", async () => {
    expect(PAID_JOB_TYPES.has("image.segment")).toBe(false);
    const brand = await createBrand();
    const picture = await upload(brand.id);
    await api("PUT", "/api/ai/preferences", { monthlyBudgetUsd: 1, stopAtBudget: true });
    const spent = await localFetch(`${BASE}/api/worker/ai/usage`, {
      method: "POST",
      headers: { Authorization: `Bearer ${env.WORKER_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({
        records: [
          {
            provider: "gemini",
            model: "gemini-nano-banana-3",
            kind: "image",
            inputTokens: 10,
            outputTokens: 10,
            costUsd: 1.2,
            pricingVersion: "2026-12-10",
            occurredAt: new Date().toISOString(),
          },
        ],
      }),
    });
    expect(spent.status).toBe(200);
    // Paid work stops at the budget …
    expectError(
      await segmentJob({
        type: "image.layers",
        brandId: brand.id,
        payload: { sourceAssetId: picture.id },
      }),
      409,
      "ai_budget_exhausted",
    );
    // … object selection does not.
    const res = await segmentJob({
      type: "image.segment",
      brandId: brand.id,
      payload: { sourceAssetId: picture.id },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  });
});
