// The post editor's HTML engine saves its edits through `POST /contents/{id}/versions/{v}/html-edit`:
// the changed slides are sanitised like the worker's edits, unchanged slides keep their renders,
// a `manual_edit` version is added (approval cleared) and a render job is queued for it.
import { type Asset, ContentHtmlEditResult, type Job } from "@studio/contract";
import { describe, expect, it } from "vitest";
import {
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

const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
]);

async function uploadImage(brandId: string): Promise<Asset> {
  const form = new FormData();
  form.set("brandId", brandId);
  form.set("file", new File([PNG], "render.png", { type: "image/png" }));
  const res = await localFetch(`${BASE}/api/assets`, { method: "POST", body: form });
  expect(res.status).toBe(201);
  return (await res.json()) as Asset;
}

const doc = (body: string) =>
  `<!doctype html><html lang="tr"><head><meta charset="utf-8"><link rel="stylesheet" href="/brand/brand.css"></head><body><main data-artboard style="width:1080px;height:1350px">${body}</main></body></html>`;

describe("HTML editor saves (html-edit)", () => {
  it("stores the changed slides sanitised, keeps the others' renders, queues the render", async () => {
    const brand = await createBrand();
    const content = await createContent(brand.id, { type: "carousel" });
    const r1 = await uploadImage(brand.id);
    const r2 = await uploadImage(brand.id);
    const base = await addVersion(content.id, {
      slides: [
        slide(doc('<h1 data-layer="headline" data-type="text">Bir</h1>')),
        slide(doc('<h1 data-layer="headline" data-type="text">İki</h1>')),
      ],
      renderedAssetIds: [r1.id, r2.id],
    });

    const edited = doc(
      '<h1 data-layer="headline" data-type="text" data-studio-id="h1" style="translate: 12px 4px" onclick="x()">Bir, yeni</h1><script>alert(1)</script>',
    );
    const res = await api(
      "POST",
      `/api/contents/${content.id}/versions/${base.version}/html-edit`,
      {
        slides: [{ index: 0, html: edited }],
        note: "Başlık değişti",
      },
    );
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const out = ContentHtmlEditResult.parse(res.body);
    expect(out.unchanged).toBe(false);
    expect(out.version.version).toBe(base.version + 1);
    expect(out.version.origin).toBe("manual_edit");
    expect(out.version.note).toBe("Başlık değişti");
    const [first, second] = out.version.slides;
    // Sanitised with the edit rules: no handler, no script; the editor's ids stay.
    expect(first?.html).toContain('data-studio-id="h1"');
    expect(first?.html).toContain("Bir, yeni");
    expect(first?.html).not.toContain("onclick");
    expect(first?.html).not.toContain("<script");
    expect(out.sanitized).toEqual([{ index: 0, findings: expect.any(Number) }]);
    // The changed slide waits for its render; the other keeps its own.
    expect(first?.renderedAssetId).toBeNull();
    expect(second?.html).toBe(base.slides[1]?.html);
    expect(second?.renderedAssetId).toBe(r2.id);

    // The render job of the new version, from the edited one.
    expect(out.jobId).toBeTruthy();
    const job = await api<Job>("GET", `/api/jobs/${out.jobId}`);
    expect(job.status).toBe(200);
    expect(job.body.type).toBe("content.render");
    expect(job.body.contentId).toBe(content.id);
    expect(job.body.payload).toMatchObject({
      format: "jpeg",
      version: out.version.version,
      editedFrom: base.version,
    });
    expect((await getContent(content.id)).currentVersion?.version).toBe(out.version.version);
  });

  it("stores nothing when the edit equals the version once sanitised", async () => {
    const brand = await createBrand();
    const content = await createContent(brand.id);
    const html = doc('<p data-layer="body" data-type="text">Aynı</p>');
    const base = await addVersion(content.id, { slides: [slide(html)] });
    const res = await api(
      "POST",
      `/api/contents/${content.id}/versions/${base.version}/html-edit`,
      {
        slides: [{ index: 0, html }],
      },
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const out = ContentHtmlEditResult.parse(res.body);
    expect(out).toMatchObject({ unchanged: true, jobId: null });
    expect(out.version.version).toBe(base.version);
  });

  it("clears the approval like any new version", async () => {
    const brand = await createBrand();
    const { content, version } = await approvedContent(brand.id);
    expect(content.status).toBe("approved");
    const res = await api(
      "POST",
      `/api/contents/${content.id}/versions/${version.version}/html-edit`,
      {
        slides: [{ index: 0, html: doc('<p data-layer="body" data-type="text">Yeni</p>') }],
      },
    );
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const after = await getContent(content.id);
    expect(after.status).toBe("draft");
    expect(after.approval).toBeNull();
  });

  it("refuses slides the version doesn't have, code engine marks and other engines' versions", async () => {
    const brand = await createBrand();
    const content = await createContent(brand.id);
    const base = await addVersion(content.id, { slides: [slide(doc("<p>bir</p>"))] });
    const path = `/api/contents/${content.id}/versions/${base.version}/html-edit`;
    expectError(
      await api("POST", path, { slides: [{ index: 3, html: doc("<p>x</p>") }] }),
      400,
      "validation_error",
    );
    expectError(
      await api("POST", path, {
        slides: [
          {
            index: 0,
            html: '<!doctype html><html data-studio-engine="code"><body><img src="/media/a.jpg"></body></html>',
          },
        ],
      }),
      400,
      "validation_error",
    );
    expectError(
      await api("POST", path, {
        slides: [
          { index: 0, html: doc("<p>a</p>") },
          { index: 0, html: doc("<p>b</p>") },
        ],
      }),
      400,
      "validation_error",
    );

    // A version of the code engine is revised from the chat.
    const code = await addVersion(content.id, {
      slides: [
        slide(
          '<!doctype html><html data-studio-engine="code"><body><img src="/media/a.jpg"></body></html>',
        ),
      ],
    });
    expectError(
      await api("POST", `/api/contents/${content.id}/versions/${code.version}/html-edit`, {
        slides: [{ index: 0, html: doc("<p>x</p>") }],
      }),
      409,
      "conflict",
    );
  });
});
