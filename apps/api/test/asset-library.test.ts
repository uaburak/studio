import { env } from "cloudflare:workers";
import { Asset, AssetList, ContentList, WECRA_DOCUMENT_MIME } from "@studio/contract";
import { describe, expect, it } from "vitest";
import { addVersion, api, BASE, createBrand, createContent, localFetch, slide } from "./helpers.ts";

const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
]);
const ZIP = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 1, 2, 3, 4]);

async function upload(
  brandId: string,
  name: string,
  opts: { source?: string; kind?: string; type?: string; bytes?: Uint8Array<ArrayBuffer> } = {},
): Promise<Asset> {
  const form = new FormData();
  form.set("brandId", brandId);
  if (opts.source) form.set("source", opts.source);
  if (opts.kind) form.set("kind", opts.kind);
  form.set("file", new File([opts.bytes ?? PNG], name, { type: opts.type ?? "image/png" }));
  const res = await localFetch(`${BASE}/api/assets`, { method: "POST", body: form });
  expect(res.status).toBe(201);
  return Asset.parse(await res.json());
}

async function listIds(query: string): Promise<string[]> {
  const res = await api("GET", `/api/assets?${query}`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return AssetList.parse(res.body).items.map((a) => a.id);
}

describe("asset library filter (library=true)", () => {
  it("keeps one asset for a canvas picture the brand already has and hides its low-res copy", async () => {
    const brand = await createBrand();
    const aiPicture = await upload(brand.id, "ai-image-1700000000001.png", { source: "generated" });
    // The canvas save sends the same bytes again: no second file.
    const again = await upload(brand.id, "tuval-gorseli.png");
    expect(again.id).toBe(aiPicture.id);
    // A person's own upload of the same file is still its own file.
    const own = await upload(brand.id, "urun.png");
    expect(own.id).not.toBe(aiPicture.id);
    const preview = await upload(brand.id, "tuval-onizleme.png", {
      source: "generated",
      bytes: new Uint8Array([...PNG, 7]),
    });
    const library = await listIds(`brandId=${brand.id}&library=true&limit=100`);
    expect(library).toContain(aiPicture.id);
    expect(library).toContain(own.id);
    expect(library).not.toContain(preview.id);
  });

  it("leaves out post renders, canvas documents and generated outputs; keeps uploads and AI pictures", async () => {
    const brand = await createBrand();
    const content = await createContent(brand.id, { type: "carousel" });

    const photo = await upload(brand.id, "urun.png");
    // An uploaded photo used as a slide's render (a manual post) is still the user's file.
    const uploadedRender = await upload(brand.id, "hazir-post.png");
    const aiPicture = await upload(brand.id, "ai-image-1700000000000.png", { source: "generated" });
    const canvasRender = await upload(brand.id, "kare-1.png", { source: "generated" });
    const canvasDoc = await upload(brand.id, "post.wecra", {
      source: "generated",
      kind: "document",
      type: WECRA_DOCUMENT_MIME,
      bytes: ZIP,
    });
    // Not referenced anywhere, but named like a canvas render / an export / a device frame.
    const orphanRender = await upload(brand.id, "kare-2.png", { source: "generated" });
    const exportPng = await upload(brand.id, "hasat-duyurusu-v3-1.png", { source: "generated" });
    const deviceFrame = await upload(brand.id, "cihaz-cercevesi-iphone.png", {
      source: "generated",
    });
    // A Mac font copied for the cloud worker (worker/fonts/mirror.ts).
    const mirroredFont = await upload(brand.id, "sistem-fontu--gilroy--Gilroy-Bold.otf", {
      source: "generated",
      kind: "font",
      type: "font/otf",
      bytes: new Uint8Array([0x4f, 0x54, 0x54, 0x4f, 0, 1]),
    });
    // A generated file that only a reference marks as a render.
    const plainRender = await upload(brand.id, "gorsel.png", { source: "generated" });
    // Kept: an upload whose name looks like a render (only generated files are filtered).
    const lookalike = await upload(brand.id, "kare-3.png");

    await addVersion(content.id, {
      origin: "manual_edit",
      slides: [slide(), slide("<html><body>2</body></html>")],
      renderedAssetIds: [canvasRender.id, uploadedRender.id],
      editorDocument: { kind: "wecra", assetId: canvasDoc.id, format: 1 },
    });
    const other = await createContent(brand.id);
    await addVersion(other.id, { renderedAssetIds: [plainRender.id] });

    const all = await listIds(`brandId=${brand.id}&limit=100`);
    expect(all).toHaveLength(11);

    const library = await listIds(`brandId=${brand.id}&library=true&limit=100`);
    expect(new Set(library)).toEqual(
      new Set([photo.id, uploadedRender.id, aiPicture.id, lookalike.id]),
    );
    for (const hidden of [
      canvasRender,
      canvasDoc,
      orphanRender,
      exportPng,
      deviceFrame,
      mirroredFont,
      plainRender,
    ]) {
      expect(library).not.toContain(hidden.id);
    }
    // Newest first, paged like the plain list.
    const first = AssetList.parse(
      (await api("GET", `/api/assets?brandId=${brand.id}&library=true&limit=2`)).body,
    );
    expect(first.items.map((a) => a.id)).toEqual([lookalike.id, aiPicture.id]);
    const second = AssetList.parse(
      (
        await api(
          "GET",
          `/api/assets?brandId=${brand.id}&library=true&limit=2&cursor=${first.nextCursor}`,
        )
      ).body,
    );
    expect(second.items.map((a) => a.id)).toEqual([uploadedRender.id, photo.id]);
    expect(second.nextCursor).toBeNull();

    // `false` and leaving it out are the old list; the search honours the filter too.
    expect(await listIds(`brandId=${brand.id}&library=false&limit=100`)).toHaveLength(11);
    expect(await listIds(`brandId=${brand.id}&library=true&q=kare`)).toEqual([lookalike.id]);
    expect((await listIds(`brandId=${brand.id}&q=kare`)).length).toBe(3);
  });

  it("looks the references up by index", async () => {
    const plan = await env.DB.prepare(
      `explain query plan select id from assets where brand_id = ?1 and deleted_at is null and
       not (source = 'generated' and (
         exists (select 1 from content_version_slides s where s.rendered_asset_id = assets.id)
         or exists (select 1 from content_version_documents d where d.asset_id = assets.id)
         or exists (select 1 from content_template_slides ts where ts.rendered_asset_id = assets.id)
         or exists (select 1 from content_templates t where t.document_asset_id = assets.id)))
       order by id desc limit 101`,
    )
      .bind("b")
      .all<{ detail: string }>();
    const details = plan.results.map((r) => r.detail).join("\n");
    expect(details).toContain("content_version_slides_asset_idx");
    expect(details).toContain("content_version_documents_asset_idx");
    expect(details).toContain("content_template_slides_asset_idx");
    expect(details).toContain("content_templates_document_idx");
    expect(details).toMatch(/assets USING INDEX assets_brand_idx/);
  });
});

describe("content search (q)", () => {
  it("finds posts by title, brief or caption, Turkish-insensitive, paged", async () => {
    const brand = await createBrand();
    const a = await createContent(brand.id, { title: "ÇİÇEK hasadı" });
    const b = await createContent(brand.id, { title: "Duyuru", brief: "Çiçek bahçesi turu" });
    const c = await createContent(brand.id, { title: "Kampanya", caption: "cicek indirimi" });
    await createContent(brand.id, { title: "Başka bir post" });

    const search = async (query: string) => {
      const res = await api("GET", `/api/contents?brandId=${brand.id}&${query}`);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return ContentList.parse(res.body);
    };
    expect((await search("q=çiçek")).items.map((x) => x.id)).toEqual([c.id, b.id, a.id]);
    expect((await search("q=CICEK%20bahçe")).items.map((x) => x.id)).toEqual([b.id]);
    expect((await search("q=yok-boyle")).items).toEqual([]);

    const page1 = await search("q=cicek&limit=2");
    expect(page1.items.map((x) => x.id)).toEqual([c.id, b.id]);
    expect(page1.nextCursor).toBe(b.id);
    const page2 = await search(`q=cicek&limit=2&cursor=${page1.nextCursor}`);
    expect(page2.items.map((x) => x.id)).toEqual([a.id]);
    expect(page2.nextCursor).toBeNull();
    // Without q: every post, as before.
    expect((await search("limit=100")).items).toHaveLength(4);
  });
});
