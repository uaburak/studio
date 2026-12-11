import { env } from "cloudflare:workers";
import {
  ApprovalRequest,
  Asset,
  AssetList,
  Job,
  PurgeResult,
  TEMPORARY_ASSET_TTL_MS,
  temporaryAssetName,
} from "@studio/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PAID_JOB_TYPES } from "../src/lib/brand-budget.ts";
import { api, BASE, createBrand, createContent, expectError, localFetch } from "./helpers.ts";

/*
 * `image.edit` ("Alanı düzelt"): a paid job of one picture of the brand and its mask. POST
 * /api/jobs takes it with the brand, the picture and the mask (references optional), refuses
 * another brand's file or a file that is not a picture before anything is paid, and stops at the
 * budget like every paid job. The post editor's inputs and the job's results are temporary files
 * ("Bir görsel = tek dosya"): never listed, never reused by a canvas save, gone for good at once
 * when deleted, and purged when left behind.
 */

const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
]);

let salt = 0;
async function upload(
  brandId: string,
  opts: { kind?: string; name?: string; source?: string; bytes?: Uint8Array<ArrayBuffer> } = {},
): Promise<Asset> {
  const form = new FormData();
  form.set("brandId", brandId);
  if (opts.kind) form.set("kind", opts.kind);
  if (opts.source) form.set("source", opts.source);
  // Distinct bytes per file unless asked: a canvas save reuses same-bytes files.
  const bytes = opts.bytes ?? new Uint8Array([...PNG, ++salt % 256, salt >> 8]);
  form.set("file", new File([bytes], opts.name ?? "sahne.png", { type: "image/png" }));
  const res = await localFetch(`${BASE}/api/assets`, { method: "POST", body: form });
  expect(res.status).toBe(201);
  return Asset.parse(await res.json());
}

const temporary = (brandId: string, name: string, bytes?: Uint8Array<ArrayBuffer>) =>
  upload(brandId, { name: temporaryAssetName(name), source: "generated", bytes });

const editJob = (body: Record<string, unknown>) => api<Job>("POST", "/api/jobs", body);

async function listIds(query: string): Promise<string[]> {
  const res = await api("GET", `/api/assets?${query}`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return AssetList.parse(res.body).items.map((a) => a.id);
}

async function reset() {
  await env.DB.prepare("delete from ai_usage").run();
  await env.DB.prepare("delete from ai_settings").run();
}
beforeEach(reset);
afterEach(reset);

describe("image.edit jobs", () => {
  it("queues an edit with the brand, the picture and the mask; references and the post optional", async () => {
    const brand = await createBrand();
    const picture = await upload(brand.id);
    const mask = await upload(brand.id);
    const res = await editJob({
      type: "image.edit",
      brandId: brand.id,
      payload: { baseAssetId: picture.id, maskAssetId: mask.id, prompt: "elmayı kırmızı yap" },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(Job.parse(res.body)).toMatchObject({
      type: "image.edit",
      status: "queued",
      brandId: brand.id,
      payload: {
        baseAssetId: picture.id,
        maskAssetId: mask.id,
        prompt: "elmayı kırmızı yap",
      },
    });
    expect(res.body.contentId).toBeUndefined();

    const content = await createContent(brand.id);
    const product = await upload(brand.id, { kind: "logo" });
    const full = await editJob({
      type: "image.edit",
      contentId: content.id,
      payload: {
        baseAssetId: picture.id,
        maskAssetId: mask.id,
        maskMode: "alpha",
        prompt: "logoyu buraya koy",
        referenceAssetIds: [product.id],
        imageSize: "2K",
        composite: true,
        temporary: true,
      },
    });
    expect(full.status, JSON.stringify(full.body)).toBe(201);
    expect(full.body).toMatchObject({ brandId: brand.id, contentId: content.id });
  });

  it("queues the editor's other tools by mode; each mode's picture checked, generate with none", async () => {
    const brand = await createBrand();
    const other = await createBrand();
    const picture = await temporary(brand.id, "gorsel.png");
    const mask = await temporary(brand.id, "maske.png");
    const foreign = await upload(other.id);
    const job = (payload: Record<string, unknown>) =>
      editJob({ type: "image.edit", brandId: brand.id, payload });
    for (const payload of [
      { mode: "remove-background", baseAssetId: picture.id, temporary: true },
      { mode: "upscale", baseAssetId: picture.id, imageSize: "4K", temporary: true },
      { mode: "erase", baseAssetId: picture.id, maskAssetId: mask.id, maskMode: "alpha" },
      { mode: "expand", baseAssetId: picture.id, maskAssetId: mask.id, maskMode: "alpha" },
      { mode: "edit", baseAssetId: picture.id, prompt: "kış yap" },
      { mode: "generate", prompt: "bir tarla", aspectRatio: "4:5", temporary: true },
    ]) {
      const res = await job(payload);
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(Job.parse(res.body).payload).toMatchObject({ mode: payload.mode });
    }
    expectError(
      await job({ mode: "remove-background", baseAssetId: foreign.id }),
      404,
      "not_found",
    );
    expectError(
      await job({ mode: "generate", baseAssetId: picture.id, prompt: "x" }),
      400,
      "validation_error",
    );
    expectError(
      await job({ mode: "upscale", baseAssetId: picture.id, prompt: "x" }),
      400,
      "validation_error",
    );
  });

  it("refuses a missing, foreign or non-picture picture, mask or reference before anything is paid", async () => {
    const brand = await createBrand();
    const other = await createBrand();
    const picture = await upload(brand.id);
    const mask = await upload(brand.id);
    const foreign = await upload(other.id);
    const document = await upload(brand.id, { kind: "other" });
    const payload = { baseAssetId: picture.id, maskAssetId: mask.id, prompt: "x" };
    const job = (p: Record<string, unknown>) =>
      editJob({ type: "image.edit", brandId: brand.id, payload: { ...payload, ...p } });

    expectError(await job({ prompt: "  " }), 400, "validation_error");
    expectError(await job({ maskAssetId: undefined }), 400, "validation_error");
    expectError(
      await job({ referenceAssetIds: [mask.id, mask.id, mask.id, mask.id] }),
      400,
      "validation_error",
    );
    expectError(await job({ baseAssetId: foreign.id }), 404, "not_found");
    expectError(await job({ maskAssetId: foreign.id }), 404, "not_found");
    expectError(await job({ referenceAssetIds: [foreign.id] }), 404, "not_found");
    expectError(await job({ baseAssetId: "asset_missing" }), 404, "not_found");
    const notPicture = await job({ baseAssetId: document.id });
    expectError(notPicture, 400, "validation_error");
    expect(JSON.stringify(notPicture.body)).toContain("Yalnızca bir görsel düzeltilebilir.");
    expectError(await job({ maskAssetId: document.id }), 400, "validation_error");
    expectError(await job({ referenceAssetIds: [document.id] }), 400, "validation_error");

    // A trashed picture is gone for a job too.
    expect((await api("DELETE", `/api/assets/${picture.id}`)).status).toBe(204);
    expectError(await job({}), 404, "not_found");

    // Nothing queued but the uploads' own analysis.
    const jobs = await api<{ items: Job[] }>("GET", `/api/jobs?brandId=${brand.id}`);
    expect(jobs.body.items.filter((j) => j.type === "image.edit")).toEqual([]);
  });

  it("is paid work: refused once the budget is used up, queued again when raised", async () => {
    expect(PAID_JOB_TYPES.has("image.edit")).toBe(true);
    const brand = await createBrand();
    const picture = await upload(brand.id);
    const mask = await upload(brand.id);
    const body = {
      type: "image.edit",
      brandId: brand.id,
      payload: { baseAssetId: picture.id, maskAssetId: mask.id, prompt: "x" },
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
    const refused = await editJob(body);
    expectError(refused, 409, "ai_budget_exhausted");
    await api("PUT", "/api/ai/budget", { geminiMonthlyUsd: 20 });
    expect((await editJob(body)).status).toBe(201);
  });

  it("is retried as a new job with the same picture and mask", async () => {
    const brand = await createBrand();
    const picture = await upload(brand.id);
    const mask = await upload(brand.id);
    const payload = { baseAssetId: picture.id, maskAssetId: mask.id, prompt: "x" };
    const first = await editJob({ type: "image.edit", brandId: brand.id, payload });
    expect(first.status).toBe(201);
    expect((await api("POST", `/api/jobs/${first.body.id}/cancel`)).status).toBe(200);
    const again = await api<Job>("POST", `/api/jobs/${first.body.id}/retry`);
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    expect(again.body).toMatchObject({ type: "image.edit", payload });
    expect(again.body.id).not.toBe(first.body.id);
  });
});

describe("temporary files (Bir görsel = tek dosya)", () => {
  it("are never listed nor found, but readable by id", async () => {
    const brand = await createBrand();
    const own = await upload(brand.id, { name: "urun.png" });
    // A person's upload named like a temporary file is still the person's file.
    const ownNamed = await upload(brand.id, { name: "gecici-not.png" });
    const base = await temporary(brand.id, "taban.png");
    const result = await temporary(brand.id, "duzeltme.png");
    for (const query of [
      `brandId=${brand.id}&limit=100`,
      `brandId=${brand.id}&library=true&limit=100`,
      `brandId=${brand.id}&source=generated&limit=100`,
      `brandId=${brand.id}&q=gecici&limit=100`,
      `brandId=${brand.id}&updatedSince=${encodeURIComponent(new Date(0).toISOString())}&limit=100`,
    ]) {
      const ids = await listIds(query);
      expect(ids, query).not.toContain(base.id);
      expect(ids, query).not.toContain(result.id);
    }
    const all = await listIds(`brandId=${brand.id}&limit=100`);
    expect(all).toContain(own.id);
    expect(all).toContain(ownNamed.id);
    // The job and the editor still read it by its id.
    expect((await api("GET", `/api/assets/${base.id}`)).status).toBe(200);
    const bytes = await localFetch(`${BASE}/api/assets/${base.id}/content`);
    expect(bytes.status).toBe(200);
  });

  it("are not reused by a canvas save: the post keeps a file of its own", async () => {
    const brand = await createBrand();
    const bytes = new Uint8Array([...PNG, 0xee, 0x01]);
    const result = await temporary(brand.id, "katman-1.png", bytes);
    const saved = await upload(brand.id, { name: "tuval-gorseli.png", bytes });
    expect(saved.id).not.toBe(result.id);
    expect(saved.source).toBe("upload");
    // …which is the brand's file from then on, and a second save reuses that one.
    expect(await listIds(`brandId=${brand.id}&limit=100`)).toContain(saved.id);
    const again = await upload(brand.id, { name: "tuval-gorseli.png", bytes });
    expect(again.id).toBe(saved.id);
  });

  it("go for good at once when deleted: no trash", async () => {
    const brand = await createBrand();
    const mask = await temporary(brand.id, "maske.png");
    const own = await upload(brand.id);
    expect((await api("DELETE", `/api/assets/${mask.id}`)).status).toBe(204);
    expect((await api("DELETE", `/api/assets/${own.id}`)).status).toBe(204);
    expectError(await api("GET", `/api/assets/${mask.id}`), 404, "not_found");
    const row = await env.DB.prepare("select id from assets where id = ?").bind(mask.id).first();
    expect(row).toBeNull();
    expect(await env.MEDIA.get(mask.objectKey)).toBeNull();
    // A person's file still goes to the trash.
    const trash = await listIds(`brandId=${brand.id}&deleted=only&limit=100`);
    expect(trash).toContain(own.id);
    expect(trash).not.toContain(mask.id);
    // Deleting it again: gone (404), not an error of the editor's.
    expectError(await api("DELETE", `/api/assets/${mask.id}`), 404, "not_found");
  });

  it("go even while the job that uses them runs (the job deletes its own inputs as it ends)", async () => {
    const brand = await createBrand();
    const picture = await upload(brand.id);
    const mask = await temporary(brand.id, "maske.png");
    const job = await editJob({
      type: "image.edit",
      brandId: brand.id,
      payload: { baseAssetId: picture.id, maskAssetId: mask.id, prompt: "x" },
    });
    expect(job.status).toBe(201);
    expect((await api("DELETE", `/api/assets/${mask.id}`)).status).toBe(204);
    // A person's file the running job uses still may not go.
    expectError(await api("DELETE", `/api/assets/${picture.id}`), 409, "conflict");
  });

  it("are purged when left behind longer than their time", async () => {
    const brand = await createBrand();
    const old = await temporary(brand.id, "eski.png");
    const fresh = await temporary(brand.id, "yeni.png");
    const ownOld = await upload(brand.id, { name: "eski-urun.png" });
    const past = Date.now() - TEMPORARY_ASSET_TTL_MS - 60_000;
    for (const id of [old.id, ownOld.id]) {
      await env.DB.prepare("update assets set created_at = ? where id = ?").bind(past, id).run();
    }
    const result = PurgeResult.parse((await api("POST", "/api/maintenance/purge")).body);
    expect(result.assets).toBeGreaterThanOrEqual(1);
    expectError(await api("GET", `/api/assets/${old.id}`), 404, "not_found");
    expect((await api("GET", `/api/assets/${fresh.id}`)).status).toBe(200);
    expect((await api("GET", `/api/assets/${ownOld.id}`)).status).toBe(200);
  });
});

describe("image.edit of an approval request's picture (the chat's viewer)", () => {
  async function workerApproval(body: Record<string, unknown>) {
    const res = await localFetch(`${BASE}/api/worker/approvals`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.WORKER_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const parsed = (await res.json()) as Record<string, unknown>;
    expect(res.status, JSON.stringify(parsed)).toBe(201);
    return ApprovalRequest.parse(parsed);
  }

  it("takes the request's own picture while it can be corrected; refuses another picture or a decided one", async () => {
    const brand = await createBrand();
    const other = await createBrand();
    const picture = await upload(brand.id, { source: "generated" });
    const second = await upload(brand.id, { source: "generated" });
    const mask = await temporary(brand.id, "maske.png");
    const request = await workerApproval({
      brandId: brand.id,
      kind: "product_image",
      assetIds: [picture.id],
    });
    const job = (p: Record<string, unknown>, brandId = brand.id) =>
      editJob({
        type: "image.edit",
        brandId,
        payload: {
          baseAssetId: picture.id,
          maskAssetId: mask.id,
          prompt: "etiketi düzelt",
          composite: true,
          approvalId: request.id,
          ...p,
        },
      });
    const ok = await job({});
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expectError(await job({ temporary: true }), 400, "validation_error");
    expectError(await job({ baseAssetId: second.id }), 400, "validation_error");
    expectError(await job({ approvalId: "apr_missing" }), 404, "not_found");
    // Another brand's job never reaches this brand's request.
    const foreignPicture = await upload(other.id);
    const foreignMask = await temporary(other.id, "maske.png");
    expectError(
      await job({ baseAssetId: foreignPicture.id, maskAssetId: foreignMask.id }, other.id),
      404,
      "not_found",
    );
    expect((await api("POST", `/api/approvals/${request.id}/reject`, {})).status).toBe(200);
    expectError(await job({}), 409, "conflict");
  });

  it("the corrected picture keeps the original's request and supersedes a pending one, naming the job", async () => {
    const brand = await createBrand();
    const picture = await upload(brand.id, { source: "generated" });
    const fixed = await upload(brand.id, { source: "generated" });
    const original = await workerApproval({
      brandId: brand.id,
      kind: "product_image",
      assetIds: [picture.id],
      request: { jobType: "image.generate", payload: { prompt: "tarla sahnesi" } },
    });
    const corrected = await workerApproval({
      brandId: brand.id,
      kind: "product_image",
      assetIds: [fixed.id],
      sourceJobId: "job_edit_1",
      editedFromId: original.id,
      supersedesId: original.id,
    });
    expect(corrected.canRegenerate).toBe(true);
    const old = ApprovalRequest.parse((await api("GET", `/api/approvals/${original.id}`)).body);
    expect(old).toMatchObject({ status: "superseded", regenerateJobId: "job_edit_1" });
  });
});
