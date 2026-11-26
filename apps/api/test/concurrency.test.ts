// Concurrent writers (the API in the cloud: the Mac, the iPhone, the web and several workers at
// once). D1 has no interactive transactions, so every "read, check, write" here is made atomic in
// the write itself: guarded `INSERT … SELECT … WHERE`, conditional `UPDATE … RETURNING`, and the
// decision of an approval request taken before its side effects. These tests fire the requests
// together (`Promise.all`) and check outcomes that hold whatever the interleaving.
import { env } from "cloudflare:workers";
import {
  ApprovalActionResult,
  ApprovalRequest,
  Asset,
  BrandProduct,
  type ContentVersion,
} from "@studio/contract";
import { describe, expect, it } from "vitest";
import { createDb } from "../src/db/client.ts";
import { ApiProblem } from "../src/lib/errors.ts";
import {
  commitNewVersion,
  insertVersionStatements,
  loadContent,
  versionableGuard,
} from "../src/routes/contents.ts";
import {
  type ApiResult,
  addVersion,
  api,
  approvedContent,
  BASE,
  createBrand,
  createContent,
  expectError,
  getContent,
  localFetch,
  slide,
} from "./helpers.ts";

const AUTH = () => ({ Authorization: `Bearer ${env.WORKER_TOKEN}` });

async function worker<T = unknown>(method: string, path: string, body?: unknown) {
  const res = await localFetch(`${BASE}${path}`, {
    method,
    headers: { ...AUTH(), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  const parsed = res.headers.get("content-type")?.includes("application/json")
    ? JSON.parse(text)
    : text;
  return { status: res.status, body: parsed as T };
}

const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

let uploads = 0;
async function upload(brandId: string, name = "foto.png") {
  const form = new FormData();
  form.set("brandId", brandId);
  form.set("source", "generated");
  const bytes = new Uint8Array([...PNG, ++uploads & 0xff, (uploads >> 8) & 0xff, 9]);
  form.set("file", new File([bytes], name, { type: "image/png" }));
  const res = await localFetch(`${BASE}/api/assets`, { method: "POST", body: form });
  expect(res.status).toBe(201);
  return Asset.parse(await res.json());
}

async function createApproval(body: Record<string, unknown>) {
  const res = await worker("POST", "/api/worker/approvals", body);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return ApprovalRequest.parse(res.body);
}

async function versionNumbers(contentId: string): Promise<number[]> {
  const { results } = await env.DB.prepare(
    "select version from content_versions where content_id = ? order by version",
  )
    .bind(contentId)
    .all<{ version: number }>();
  return results.map((r) => r.version);
}

async function jobsMentioning(text: string, type: string): Promise<number> {
  const row = await env.DB.prepare(
    "select count(*) as n from jobs where type = ? and (payload like ? or content_id = ?)",
  )
    .bind(type, `%${text}%`, text)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

async function setStatus(contentId: string, status: string) {
  await env.DB.prepare("update contents set status = ? where id = ?").bind(status, contentId).run();
}

const statuses = (results: ApiResult[]) => results.map((r) => r.status).sort();

describe("concurrent versions", () => {
  it("two versions at once both land, with consecutive numbers; the last one is current", async () => {
    const brand = await createBrand();
    const content = await createContent(brand.id);
    await addVersion(content.id);

    const results = await Promise.all(
      ["a", "b", "c"].map((tag) =>
        api<ContentVersion>("POST", `/api/contents/${content.id}/versions`, {
          origin: "generated",
          slides: [slide(`<html><body>${tag}</body></html>`)],
        }),
      ),
    );
    for (const r of results) expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(results.map((r) => r.body.version).sort()).toEqual([2, 3, 4]);
    expect(await versionNumbers(content.id)).toEqual([1, 2, 3, 4]);
    const after = await getContent(content.id);
    expect(after.currentVersion?.version).toBe(4);
  });

  it("expectedCurrentVersion: of two writers on the same version one wins, the other gets 409", async () => {
    const brand = await createBrand();
    const content = await createContent(brand.id);
    const v1 = await addVersion(content.id);

    const results = await Promise.all(
      ["a", "b"].map((tag) =>
        api("POST", `/api/contents/${content.id}/versions`, {
          origin: "manual_edit",
          slides: [slide(`<html><body>${tag}</body></html>`)],
          expectedCurrentVersion: v1.version,
        }),
      ),
    );
    expect(statuses(results)).toEqual([201, 409]);
    expect(await versionNumbers(content.id)).toEqual([1, 2]);

    // Stale from the start: refused before anything is written.
    expectError(
      await api("POST", `/api/contents/${content.id}/versions`, {
        origin: "manual_edit",
        slides: [slide("<html><body>eski</body></html>")],
        expectedCurrentVersion: 1,
      }),
      409,
      "conflict",
    );
    expect(await versionNumbers(content.id)).toEqual([1, 2]);
    // The current one is accepted.
    await addVersion(content.id, { expectedCurrentVersion: 2 });
    expect(await versionNumbers(content.id)).toEqual([1, 2, 3]);
  });

  it("html-edit honours expectedCurrentVersion", async () => {
    const brand = await createBrand();
    const content = await createContent(brand.id);
    const doc = (body: string) =>
      `<!doctype html><html lang="tr"><head><meta charset="utf-8"></head><body><main data-artboard style="width:1080px;height:1350px">${body}</main></body></html>`;
    const v1 = await addVersion(content.id, { slides: [slide(doc("<h1>Bir</h1>"))] });
    await addVersion(content.id, { slides: [slide(doc("<h1>İki</h1>"))] });

    const stale = await api(
      "POST",
      `/api/contents/${content.id}/versions/${v1.version}/html-edit`,
      {
        slides: [{ index: 0, html: doc("<h1>Bir, yeni</h1>") }],
        expectedCurrentVersion: v1.version,
      },
    );
    expectError(stale, 409, "conflict");
    expect(await versionNumbers(content.id)).toEqual([1, 2]);

    const ok = await api("POST", `/api/contents/${content.id}/versions/2/html-edit`, {
      slides: [{ index: 0, html: doc("<h1>İki, yeni</h1>") }],
      expectedCurrentVersion: 2,
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(await versionNumbers(content.id)).toEqual([1, 2, 3]);
  });
});

describe("versions of a post being published", () => {
  it("new version, restore and html-edit are refused while publishing and write nothing", async () => {
    const brand = await createBrand();
    const { content } = await approvedContent(brand.id);
    await setStatus(content.id, "publishing");

    expectError(
      await api("POST", `/api/contents/${content.id}/versions`, {
        origin: "generated",
        slides: [slide("<html><body>v2</body></html>")],
      }),
      409,
      "invalid_transition",
    );
    expectError(
      await api("POST", `/api/contents/${content.id}/versions/1/restore`, {}),
      409,
      "invalid_transition",
    );
    expectError(
      await api("POST", `/api/contents/${content.id}/versions/1/html-edit`, {
        slides: [{ index: 0, html: "<html><body>değişti</body></html>" }],
      }),
      409,
      "invalid_transition",
    );
    expect(await versionNumbers(content.id)).toEqual([1]);
    const after = await getContent(content.id);
    expect(after.status).toBe("publishing");
    expect(after.approval).not.toBeNull();
  });

  it("the version write itself re-checks the post: read before the move, written after it", async () => {
    // The route's steps with the worker's move to publishing exactly between the read and the
    // write (the window the guard closes), made deterministic by calling them in order.
    const brand = await createBrand();
    const { content } = await approvedContent(brand.id);
    const db = createDb(env.DB);
    const write = async (expectedCurrentVersion?: number) => {
      const { row } = await loadContent(db, content.id);
      return async () => {
        const now = new Date();
        const { versionId, stmts } = await insertVersionStatements(db, {
          contentId: content.id,
          origin: "manual_edit",
          slides: [slide("<html><body>geç kalan</body></html>")],
          note: null,
          jobId: null,
          renders: [null],
          layouts: [null],
          now,
          guard: versionableGuard(content.id, expectedCurrentVersion),
        });
        await commitNewVersion(db, { row, versionId, stmts, expectedCurrentVersion, now });
      };
    };
    const refusal = async (run: () => Promise<void>) => {
      const error = await run().then(
        () => null,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(ApiProblem);
      return error as ApiProblem;
    };

    // Moved to publishing after the read: nothing stored, the approval and status stay.
    const late = await write();
    await setStatus(content.id, "publishing");
    const moved = await refusal(late);
    expect([moved.status, moved.code]).toEqual([409, "invalid_transition"]);
    expect(moved.message).toContain("publishing");
    expect(await versionNumbers(content.id)).toEqual([1]);
    let after = await getContent(content.id);
    expect(after.status).toBe("publishing");
    expect(after.approval).not.toBeNull();
    expect(after.currentVersion?.version).toBe(1);

    // Another version landed after the read of a writer that named v1: nothing stored.
    await setStatus(content.id, "draft");
    const stale = await write(1);
    await addVersion(content.id);
    const raced = await refusal(stale);
    expect([raced.status, raced.code]).toEqual([409, "conflict"]);
    expect(raced.message).toContain("v2");
    expect(await versionNumbers(content.id)).toEqual([1, 2]);
    after = await getContent(content.id);
    expect(after.currentVersion?.version).toBe(2);
  });

  it("a version racing the move to publishing never pulls the post back to draft", async () => {
    const brand = await createBrand();
    for (let round = 0; round < 4; round++) {
      const { content } = await approvedContent(brand.id);
      const [res] = await Promise.all([
        api<ContentVersion>("POST", `/api/contents/${content.id}/versions`, {
          origin: "generated",
          slides: [slide(`<html><body>yarış ${round}</body></html>`)],
        }),
        setStatus(content.id, "publishing"),
      ]);
      const after = await getContent(content.id);
      // The worker's move always stands: publishing is never overwritten with draft.
      expect(after.status).toBe("publishing");
      if (res.status === 201) {
        // Stored before the move: it is the current version (and the approval went with it).
        expect(await versionNumbers(content.id)).toEqual([1, 2]);
        expect(after.currentVersion?.version).toBe(2);
      } else {
        expect(res.status).toBe(409);
        expect(await versionNumbers(content.id)).toEqual([1]);
        expect(after.currentVersion?.version).toBe(1);
        expect(after.approval).not.toBeNull();
      }
    }
  });

  it("a caption change racing the move to publishing keeps the approval when it loses", async () => {
    const brand = await createBrand();
    for (let round = 0; round < 4; round++) {
      const { content } = await approvedContent(brand.id);
      const [res] = await Promise.all([
        api("PATCH", `/api/contents/${content.id}`, { caption: `yeni ${round}` }),
        setStatus(content.id, "publishing"),
      ]);
      const after = await getContent(content.id);
      expect(after.status).toBe("publishing");
      if (res.status === 200) {
        expect(after.caption).toBe(`yeni ${round}`);
        expect(after.approval).toBeNull();
      } else {
        expect(res.status).toBe(409);
        expect(after.caption).toBe(content.caption);
        expect(after.approval).not.toBeNull();
      }
    }
  });

  it("a caption change on a post that is already publishing is refused (409)", async () => {
    const brand = await createBrand();
    const { content } = await approvedContent(brand.id);
    await setStatus(content.id, "publishing");
    const res = await api("PATCH", `/api/contents/${content.id}`, { caption: "yeni" });
    expect(res.status).toBe(409);
    const after = await getContent(content.id);
    expect(after.caption).toBe(content.caption);
    expect(after.approval).not.toBeNull();
    // A title change still goes through.
    expect(
      (await api("PATCH", `/api/contents/${content.id}`, { title: "Yeni başlık" })).status,
    ).toBe(200);
  });
});

describe("concurrent approval decisions", () => {
  it("two approvals at once queue one placement; the other gets 409", async () => {
    const brand = await createBrand();
    const post = await createContent(brand.id);
    const [a, b] = [await upload(brand.id), await upload(brand.id)];
    const req = await createApproval({
      brandId: brand.id,
      kind: "product_image",
      contentId: post.id,
      slotId: "hero",
      assetIds: [a.id, b.id],
    });
    const results = await Promise.all([
      api("POST", `/api/approvals/${req.id}/approve`, { assetId: a.id }),
      api("POST", `/api/approvals/${req.id}/approve`, { assetId: b.id }),
    ]);
    expect(statuses(results)).toEqual([200, 409]);
    const won = ApprovalActionResult.parse(results.find((r) => r.status === 200)?.body);
    expect(await jobsMentioning(post.id, "content.render")).toBe(1);
    const stored = ApprovalRequest.parse((await api("GET", `/api/approvals/${req.id}`)).body);
    expect(stored.approvedAssetId).toBe(won.approval.approvedAssetId);
    expect(won.job?.payload).toMatchObject({ slotAssignments: { hero: stored.approvedAssetId } });
  });

  it("two product photo approvals at once: the product gets the recorded choice", async () => {
    const brand = await createBrand();
    const [front, x, y] = [await upload(brand.id), await upload(brand.id), await upload(brand.id)];
    const made = await api("POST", `/api/brands/${brand.id}/products`, {
      name: "Boro",
      imageAssetIds: [front.id],
    });
    const item = BrandProduct.parse(made.body);
    const req = await createApproval({
      brandId: brand.id,
      kind: "product_photo_upgrade",
      productId: item.id,
      replacesAssetId: front.id,
      assetIds: [x.id, y.id],
    });
    const results = await Promise.all([
      api("POST", `/api/approvals/${req.id}/approve`, { assetId: x.id }),
      api("POST", `/api/approvals/${req.id}/approve`, { assetId: y.id }),
    ]);
    expect(statuses(results)).toEqual([200, 409]);
    const stored = ApprovalRequest.parse((await api("GET", `/api/approvals/${req.id}`)).body);
    const product = BrandProduct.parse(
      (await api("GET", `/api/brands/${brand.id}/products/${item.id}`)).body,
    );
    expect(product.imageAssetIds).toEqual([stored.approvedAssetId]);
  });

  it("two regenerations at once queue one (paid) job; the other gets 409", async () => {
    const brand = await createBrand();
    const post = await createContent(brand.id);
    const a = await upload(brand.id);
    const req = await createApproval({
      brandId: brand.id,
      kind: "product_image",
      contentId: post.id,
      slotId: "hero",
      assetIds: [a.id],
      request: { jobType: "image.generate", payload: { prompt: "tarlada çuval" } },
    });
    const results = await Promise.all([
      api("POST", `/api/approvals/${req.id}/regenerate`, {}),
      api("POST", `/api/approvals/${req.id}/regenerate`, {}),
    ]);
    expect(statuses(results)).toEqual([200, 409]);
    expect(await jobsMentioning(req.id, "image.generate")).toBe(1);
    const won = ApprovalActionResult.parse(results.find((r) => r.status === 200)?.body);
    const stored = ApprovalRequest.parse((await api("GET", `/api/approvals/${req.id}`)).body);
    expect(stored).toMatchObject({ status: "superseded", regenerateJobId: won.job?.id });
  });

  it("a failed side effect takes the decision back (approve and regenerate)", async () => {
    const brand = await createBrand();
    const [front, better] = [await upload(brand.id), await upload(brand.id)];
    const item = BrandProduct.parse(
      (
        await api("POST", `/api/brands/${brand.id}/products`, {
          name: "Silinecek",
          imageAssetIds: [front.id],
        })
      ).body,
    );
    const upgrade = await createApproval({
      brandId: brand.id,
      kind: "product_photo_upgrade",
      productId: item.id,
      replacesAssetId: front.id,
      assetIds: [better.id],
    });
    expect((await api("DELETE", `/api/brands/${brand.id}/products/${item.id}`)).status).toBe(204);
    expectError(await api("POST", `/api/approvals/${upgrade.id}/approve`, {}), 409, "conflict");
    expect(
      ApprovalRequest.parse((await api("GET", `/api/approvals/${upgrade.id}`)).body),
    ).toMatchObject({ status: "pending", approvedAssetId: null, decidedAt: null });

    // The regeneration's job cannot be queued (its post is in the trash): still rejected.
    const post = await createContent(brand.id);
    const req = await createApproval({
      brandId: brand.id,
      kind: "variant",
      contentId: post.id,
      assetIds: [better.id],
      request: { jobType: "content.generate", payload: { brief: "x" } },
    });
    expect((await api("POST", `/api/approvals/${req.id}/reject`, {})).status).toBe(200);
    expect((await api("DELETE", `/api/contents/${post.id}`)).status).toBe(204);
    expectError(await api("POST", `/api/approvals/${req.id}/regenerate`, {}), 409, "conflict");
    expect(
      ApprovalRequest.parse((await api("GET", `/api/approvals/${req.id}`)).body),
    ).toMatchObject({ status: "rejected", regenerateJobId: null });
  });
});

describe("product photo upgrade", () => {
  it("keeps the replaced photo when a post still uses it", async () => {
    const brand = await createBrand();
    const [front, better] = [await upload(brand.id), await upload(brand.id)];
    const item = BrandProduct.parse(
      (
        await api("POST", `/api/brands/${brand.id}/products`, {
          name: "Boro",
          imageAssetIds: [front.id],
        })
      ).body,
    );
    // The old photo is a post's rendered slide.
    const post = await createContent(brand.id);
    await addVersion(post.id, { renderedAssetIds: [front.id] });
    const req = await createApproval({
      brandId: brand.id,
      kind: "product_photo_upgrade",
      productId: item.id,
      replacesAssetId: front.id,
      assetIds: [better.id],
    });
    const result = ApprovalActionResult.parse(
      (await api("POST", `/api/approvals/${req.id}/approve`, {})).body,
    );
    expect(result.product?.imageAssetIds).toEqual([better.id]);
    const old = Asset.parse((await api("GET", `/api/assets/${front.id}`)).body);
    expect(old.deletedAt ?? null).toBeNull();
  });
});
