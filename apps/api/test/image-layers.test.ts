import { env } from "cloudflare:workers";
import { Asset, Job } from "@studio/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PAID_JOB_TYPES } from "../src/lib/brand-budget.ts";
import { api, BASE, createBrand, createContent, expectError, localFetch } from "./helpers.ts";

/*
 * `image.layers` ("Katmanlara ayır"): a paid job of one picture of the brand. POST /api/jobs takes
 * it with the brand and the picture alone (the post is optional), refuses another brand's picture
 * or a file that is not a picture before anything is paid, and stops at the budget like every
 * paid job.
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

const layersJob = (body: Record<string, unknown>) => api<Job>("POST", "/api/jobs", body);

async function reset() {
  await env.DB.prepare("delete from ai_usage").run();
  await env.DB.prepare("delete from ai_settings").run();
}
beforeEach(reset);
afterEach(reset);

describe("image.layers jobs", () => {
  it("queues a split with the brand and the picture alone, or with its post", async () => {
    const brand = await createBrand();
    const picture = await upload(brand.id);
    const res = await layersJob({
      type: "image.layers",
      brandId: brand.id,
      payload: { sourceAssetId: picture.id },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(Job.parse(res.body)).toMatchObject({
      type: "image.layers",
      status: "queued",
      brandId: brand.id,
      payload: { sourceAssetId: picture.id },
    });
    expect(res.body.contentId).toBeUndefined();

    const content = await createContent(brand.id);
    const withPost = await layersJob({
      type: "image.layers",
      contentId: content.id,
      payload: { sourceAssetId: picture.id, contentId: content.id, imageSize: "2K" },
    });
    expect(withPost.status, JSON.stringify(withPost.body)).toBe(201);
    expect(withPost.body).toMatchObject({ brandId: brand.id, contentId: content.id });
  });

  it("refuses a missing, foreign or non-picture source before anything is paid", async () => {
    const brand = await createBrand();
    const other = await createBrand();
    const foreign = await upload(other.id);
    const document = await upload(brand.id, "other");

    expectError(
      await layersJob({ type: "image.layers", payload: { sourceAssetId: foreign.id } }),
      400,
      "validation_error",
    );
    expectError(
      await layersJob({ type: "image.layers", brandId: brand.id, payload: {} }),
      400,
      "validation_error",
    );
    expectError(
      await layersJob({
        type: "image.layers",
        brandId: brand.id,
        payload: { sourceAssetId: foreign.id },
      }),
      404,
      "not_found",
    );
    expectError(
      await layersJob({
        type: "image.layers",
        brandId: brand.id,
        payload: { sourceAssetId: "asset_missing" },
      }),
      404,
      "not_found",
    );
    expectError(
      await layersJob({
        type: "image.layers",
        brandId: brand.id,
        payload: { sourceAssetId: document.id },
      }),
      400,
      "validation_error",
    );
    const jobs = await api<{ items: unknown[] }>("GET", `/api/jobs?brandId=${brand.id}`);
    expect(jobs.body.items).toEqual([]);
  });

  it("is paid work: refused once the budget is used up, queued again when raised", async () => {
    expect(PAID_JOB_TYPES.has("image.layers")).toBe(true);
    const brand = await createBrand();
    const picture = await upload(brand.id);
    const body = {
      type: "image.layers",
      brandId: brand.id,
      payload: { sourceAssetId: picture.id },
    };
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
    expectError(await layersJob(body), 409, "ai_budget_exhausted");
    await api("PUT", "/api/ai/budget", { geminiMonthlyUsd: 20 });
    expect((await layersJob(body)).status).toBe(201);
  });

  it("is retried as a new job with the same picture", async () => {
    const brand = await createBrand();
    const picture = await upload(brand.id);
    const first = await layersJob({
      type: "image.layers",
      brandId: brand.id,
      payload: { sourceAssetId: picture.id },
    });
    expect(first.status).toBe(201);
    const cancelled = await api("POST", `/api/jobs/${first.body.id}/cancel`);
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    const again = await api<Job>("POST", `/api/jobs/${first.body.id}/retry`);
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    expect(again.body).toMatchObject({
      type: "image.layers",
      brandId: brand.id,
      payload: { sourceAssetId: picture.id },
    });
    expect(again.body.id).not.toBe(first.body.id);
  });
});
