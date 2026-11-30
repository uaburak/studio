// Marka paketi içe aktarımı (core.mjs, import-brand-bundle.mjs) sahte bir Studio API'sine karşı:
// kuru çalışma hiçbir şey yazmaz; --apply kit, ürün, dosya ve gönderileri yazar; ikinci çalışma
// hiçbir şeyi kopyalamaz; Wecra belgesi sonradan gelince sürüm eklenir; --onar yalnızca yer tutucu
// görseli ve boş açıklamayı düzeltir; HTTP istemcisi yeniden doğrulamayı yapar. Gerçek veri yok.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, test } from "node:test";
import { httpApi } from "../../import-brand-bundle.mjs";
import {
  contentFields,
  findNoteSection,
  importBundle,
  normName,
  PRODUCT_LAYOUT_FILE,
  RENDER_SHA256,
  RENDER_SRC,
  slideHtml,
  summaryLines,
  upsertNoteSection,
} from "../core.mjs";

const sha = (b) => createHash("sha256").update(b).digest("hex");
const bytes = (s) => new TextEncoder().encode(s);
const BRAND = "00000000-0000-7000-8000-000000000001";

/** Bellekteki paket. */
function memBundle(files) {
  return {
    exists: (rel) => rel in files,
    readJson: (rel) => JSON.parse(files[rel]),
    readText: (rel) => files[rel],
    readBytes: (rel) => (typeof files[rel] === "string" ? bytes(files[rel]) : files[rel]),
    sha256: (b) => sha(b),
  };
}

function sampleBundle({ withWecra = true } = {}) {
  const posts = [
    {
      no: "12",
      kod: "AbcDEF123",
      url: "https://www.instagram.com/p/AbcDEF123/",
      tur: "post",
      tarih: "2026-01-02",
      tarihMetni: "2 Ocak 2026",
      begeni: 4,
      yorum: 0,
      aciklama: "Deneme açıklaması #Deneme",
      urun: "Ürün A",
      baslik: "12 · Ürün A · Instagram arşivi",
      wecra: withWecra
        ? { dosya: "wecra/12.wecra", slaytHtml: "wecra/12.slide.html" }
        : { dosya: null },
      render: { dosya: "gonderiler/12.png", genislik: 1080, yukseklik: 1440 },
    },
    {
      no: "11",
      kod: "Zyx987_-q",
      url: "https://www.instagram.com/p/Zyx987_-q/",
      tur: "post",
      tarih: "2026-01-01",
      begeni: 1,
      aciklama: "İkinci",
      urun: "Ürün B",
      baslik: "11 · Ürün B · Instagram arşivi",
      wecra: { dosya: null },
      render: null,
    },
  ];
  return {
    "kit/kit.json": JSON.stringify({
      logolar: [{ dosya: "kit/logolar/a.svg", zemin: "light", etiket: "Logo A" }],
      palet: [{ ad: "ana", hex: "#123456", kullanim: "vurgu" }],
      fontlar: [{ aile: "Deneme Sans", rol: "display", stiller: [{ ad: "Bold", agirlik: 700 }] }],
      ornekler: [{ dosya: "kit/ornekler/12.png", aciklama: "Deneme açıklaması" }],
      notlarBolumu: {
        isaret: "## Instagram profili (@deneme)",
        metin: "## Instagram profili (@deneme)\nSes tonu…",
      },
    }),
    "kit/logolar/a.svg": "<svg xmlns='http://www.w3.org/2000/svg'/>",
    "kit/ornekler/12.png": "PNG-12",
    "gonderiler/12.png": "PNG-12",
    "urunler.json": JSON.stringify([
      {
        ad: "Var Olan",
        aktar: false,
        aciklama: "Yeni açıklama",
        gorseller: [{ dosya: "urunler/var.png" }],
      },
      {
        ad: "Yeni Ürün",
        aktar: true,
        aciklama: "Açıklama",
        kategori: "Gübre",
        etiketler: ["a", "a", "b"],
        ambalaj: "bidon",
        gorseller: [{ dosya: "urunler/yeni.png" }],
      },
      { ad: "Atlanan", aktar: false, gorseller: [] },
    ]),
    "urunler/var.png": "PNG-var",
    "urunler/yeni.png": "PNG-yeni",
    "gonderiler.json": JSON.stringify(posts),
    ...(withWecra
      ? {
          "wecra/12.wecra": "WECRA-12",
          "wecra/12.slide.html": `<img src="${RENDER_SRC}"><meta content="sha256:${RENDER_SHA256}">`,
        }
      : {}),
  };
}

/** Studio API'sinin bu aracın kullandığı kısmı, bellekte. */
function fakeApi({ products = [], assets = [], kit } = {}) {
  let n = 0;
  const id = () => `00000000-0000-7000-8000-${String(++n).padStart(12, "0")}`;
  const db = {
    brands: [{ id: BRAND, name: "Deneme Marka", slug: "deneme-marka" }],
    assets: [...assets],
    products: [...products],
    contents: [],
    versions: new Map(),
    kit: kit ?? {
      brandId: BRAND,
      logos: [],
      fonts: [],
      palette: [],
      samples: [],
      notes: "Eski not",
      updatedAt: null,
    },
    calls: [],
  };
  const page = (items) => ({ items, nextCursor: null });
  const write = (m, p) => db.calls.push(`${m} ${p}`);
  return {
    db,
    async get(path) {
      const [p, qs] = path.split("?");
      const q = new URLSearchParams(qs ?? "");
      if (p === "/api/brands") return page(db.brands);
      if (p === "/api/assets") return page(db.assets.filter((a) => a.brandId === q.get("brandId")));
      if (p === `/api/brands/${BRAND}/kit`) return structuredClone(db.kit);
      if (p === `/api/brands/${BRAND}/products`) return page(db.products);
      if (p === "/api/contents")
        return page(
          db.contents.filter((c) =>
            `${c.title} ${c.brief} ${c.caption}`.includes(q.get("q") ?? ""),
          ),
        );
      const v = /^\/api\/contents\/([^/]+)\/versions\/(\d+)$/.exec(p);
      if (v) return db.versions.get(`${v[1]}:${v[2]}`);
      throw new Error(`GET ${path} bilinmiyor`);
    },
    async post(path, body) {
      write("POST", path);
      if (path === "/api/contents") {
        const c = { id: id(), ...body, status: "draft", currentVersion: null, deletedAt: null };
        db.contents.push(c);
        return c;
      }
      const v = /^\/api\/contents\/([^/]+)\/versions$/.exec(path);
      if (v) {
        const c = db.contents.find((x) => x.id === v[1]);
        const version = (c.currentVersion?.version ?? 0) + 1;
        const contentHash = sha(JSON.stringify(body.slides));
        const full = { id: id(), contentId: c.id, version, contentHash, ...body };
        db.versions.set(`${c.id}:${version}`, full);
        c.currentVersion = { id: full.id, version, contentHash };
        c.status = "draft";
        return full;
      }
      const a = /^\/api\/contents\/([^/]+)\/approve$/.exec(path);
      if (a) {
        const c = db.contents.find((x) => x.id === a[1]);
        assert.equal(body.hash, c.currentVersion.contentHash);
        assert.equal(body.acknowledgeChecks, true);
        c.status = "approved";
        return c;
      }
      if (path === `/api/brands/${BRAND}/products`) {
        const p = { id: id(), ...body };
        db.products.push(p);
        return p;
      }
      throw new Error(`POST ${path} bilinmiyor`);
    },
    async put(path, body) {
      write("PUT", path);
      if (path === `/api/brands/${BRAND}/kit`) {
        db.kit = { brandId: BRAND, ...body, updatedAt: "now" };
        return db.kit;
      }
      throw new Error(`PUT ${path} bilinmiyor`);
    },
    async patch(path, body) {
      write("PATCH", path);
      const m = /^\/api\/brands\/[^/]+\/products\/([^/]+)$/.exec(path);
      const p = db.products.find((x) => x.id === m[1]);
      Object.assign(p, body);
      return p;
    },
    async upload({ fields, bytes: b, filename, mimeType }) {
      write("UPLOAD", filename);
      const a = {
        id: id(),
        brandId: fields.brandId,
        kind: fields.kind,
        sha256: sha(b),
        mimeType,
        originalFilename: filename,
        width: fields.width ? Number(fields.width) : null,
      };
      db.assets.push(a);
      return a;
    },
  };
}

describe("marka paketi içe aktarımı", () => {
  test("kuru çalışma yalnızca okur ve planı yazar", async () => {
    const api = fakeApi();
    const lines = [];
    const s = await importBundle({
      api,
      bundle: memBundle(sampleBundle()),
      brand: "deneme-marka",
      apply: false,
      log: (l) => lines.push(l),
    });
    assert.deepEqual(api.db.calls, []);
    assert.equal(s.urun.eklenecek, 1);
    assert.equal(s.gonderi.acilacak, 2);
    assert.ok(s.dosya.yuklenecek >= 4);
    assert.ok(lines.some((l) => l.includes("[kuru] gönderi açılacak: 12 · Ürün A")));
    assert.ok(summaryLines(s, false).some((l) => l.startsWith("Gönderiler: 2 açılacak")));
  });

  test("--apply yazar; ikinci çalışma hiçbir şeyi kopyalamaz", async () => {
    const api = fakeApi({
      products: [{ id: "p1", name: "VAR OLAN", description: "x", imageAssetIds: [] }],
    });
    const s = await importBundle({
      api,
      bundle: memBundle(sampleBundle()),
      brand: "Deneme Marka",
      apply: true,
    });
    // Kit: logo, örnek, palet, font, notlar eklendi; eski not korundu.
    assert.equal(api.db.kit.logos.length, 1);
    assert.equal(api.db.kit.logos[0].background, "light");
    assert.equal(api.db.kit.samples.length, 1);
    assert.equal(api.db.kit.samples[0].caption, "Deneme açıklaması");
    assert.deepEqual(api.db.kit.palette, [{ name: "ana", hex: "#123456", use: "vurgu" }]);
    assert.equal(api.db.kit.fonts[0].source, "system");
    assert.ok(api.db.kit.notes.startsWith("Eski not\n\n## Instagram profili"));
    // Ürün: yalnızca aktarılacak ve olmayan; etiketler tekil, ambalaj notta.
    assert.equal(api.db.products.length, 2);
    const yeni = api.db.products.find((p) => p.name === "Yeni Ürün");
    assert.deepEqual(yeni.tags, ["a", "b"]);
    assert.match(yeni.notes, /Ambalaj: bidon/);
    assert.equal(yeni.imageAssetIds.length, 1);
    assert.equal(api.db.products.find((p) => p.id === "p1").description, "x");
    // Gönderiler: işaretli; render'ı olan sürümlü ve onaylı, olmayan taslak.
    assert.equal(api.db.contents.length, 2);
    const c12 = api.db.contents.find((c) => c.title.startsWith("12"));
    assert.match(c12.brief, /instagram:AbcDEF123/);
    assert.deepEqual(c12.targetPlatforms, ["instagram"]);
    assert.equal(c12.status, "approved");
    const v = api.db.versions.get(`${c12.id}:1`);
    assert.equal(v.origin, "manual_edit");
    assert.equal(v.editorDocument.kind, "wecra");
    assert.equal(v.editorDocument.format, 2);
    const render = api.db.assets.find((a) => a.id === v.renderedAssetIds[0]);
    assert.equal(
      v.slides[0].html,
      `<img src="/media/${render.id}.png"><meta content="sha256:${render.sha256}">`,
    );
    assert.deepEqual([v.slides[0].width, v.slides[0].height], [1080, 1440]);
    assert.equal(api.db.contents.find((c) => c.title.startsWith("11")).status, "draft");
    assert.deepEqual(s.gonderi.atlanan, ["11 · Zyx987_-q: render yok, sürüm eklenmedi."]);
    // Aynı PNG (örnek post + render) bir kez yüklendi.
    assert.equal(api.db.assets.filter((a) => a.sha256 === sha(bytes("PNG-12"))).length, 1);
    // Hiçbir yayın/zamanlama ucu çağrılmadı.
    assert.ok(!api.db.calls.some((c) => /schedule|publish/.test(c)));

    const before = api.db.calls.length;
    const again = await importBundle({
      api,
      bundle: memBundle(sampleBundle()),
      brand: "deneme-marka",
      apply: true,
    });
    assert.deepEqual(api.db.calls.slice(before), []);
    assert.equal(again.gonderi.mevcut, 2);
    assert.equal(again.dosya.yuklendi, 0);
  });

  test("Wecra belgesi sonradan gelirse yalnızca görselli arşive sürüm eklenir", async () => {
    const api = fakeApi();
    await importBundle({
      api,
      bundle: memBundle(sampleBundle({ withWecra: false })),
      brand: "deneme-marka",
      apply: true,
    });
    const c = api.db.contents.find((x) => x.title.startsWith("12"));
    assert.equal(api.db.versions.get(`${c.id}:1`).editorDocument, undefined);
    assert.match(api.db.versions.get(`${c.id}:1`).slides[0].html, /data-layer="photo"/);
    await importBundle({
      api,
      bundle: memBundle(sampleBundle()),
      brand: "deneme-marka",
      apply: true,
    });
    assert.equal(api.db.versions.get(`${c.id}:2`).editorDocument.kind, "wecra");
    assert.equal(c.status, "approved");
    const before = api.db.calls.length;
    await importBundle({
      api,
      bundle: memBundle(sampleBundle()),
      brand: "deneme-marka",
      apply: true,
    });
    assert.deepEqual(api.db.calls.slice(before), []);
  });

  test("paket yeniden üretilmeden eklenen belge (wecra/<no>.wecra) de bulunur", async () => {
    const api = fakeApi();
    await importBundle({
      api,
      bundle: memBundle(sampleBundle({ withWecra: false })),
      brand: "deneme-marka",
      apply: true,
    });
    const later = sampleBundle({ withWecra: false });
    later["wecra/12.wecra"] = "WECRA-12";
    later["wecra/12.slide.html"] = `<img src="${RENDER_SRC}">`;
    await importBundle({ api, bundle: memBundle(later), brand: "deneme-marka", apply: true });
    const c = api.db.contents.find((x) => x.title.startsWith("12"));
    const v2 = api.db.versions.get(`${c.id}:2`);
    assert.equal(v2.editorDocument.kind, "wecra");
    assert.match(v2.slides[0].html, /^<img src="\/media\//);
  });

  test("--onar yalnızca yer tutucu görseli ve boş açıklamayı düzeltir", async () => {
    const ph = { brandId: BRAND, sha256: "f".repeat(64), mimeType: "image/png" };
    const assets = [1, 2, 3].map((i) => ({ ...ph, id: `ph${i}` }));
    const products = [
      { id: "p1", name: "Var Olan", description: "", imageAssetIds: ["ph1"] },
      { id: "p2", name: "Diğer 1", description: "d", imageAssetIds: ["ph2"] },
      { id: "p3", name: "Diğer 2", description: "d", imageAssetIds: ["ph3"] },
    ];
    const plain = fakeApi({ products: structuredClone(products), assets });
    await importBundle({
      api: plain,
      bundle: memBundle(sampleBundle()),
      brand: "deneme-marka",
      apply: true,
      options: { gonderiler: false },
    });
    assert.deepEqual(plain.db.products.find((p) => p.id === "p1").imageAssetIds, ["ph1"]);

    const api = fakeApi({ products: structuredClone(products), assets });
    const s = await importBundle({
      api,
      bundle: memBundle(sampleBundle()),
      brand: "deneme-marka",
      apply: true,
      options: { onar: true, gonderiler: false },
    });
    const p1 = api.db.products.find((p) => p.id === "p1");
    assert.equal(p1.description, "Yeni açıklama");
    assert.notDeepEqual(p1.imageAssetIds, ["ph1"]);
    assert.equal(s.urun.onarildi, 1);
    assert.equal(api.db.products.find((p) => p.id === "p2").description, "d");
  });

  test("kitte olan palet ve fontların üzerine yazılmaz, logolar en fazla 12", async () => {
    const logos = Array.from({ length: 12 }, (_, i) => ({ assetId: `l${i}`, background: "any" }));
    const kit = {
      brandId: BRAND,
      logos,
      fonts: [{ source: "system", family: "Var", role: "any", styles: [], licenseNote: "" }],
      palette: [{ name: "eski", hex: "#000000" }],
      samples: [],
      notes: "## Instagram profili (@deneme) zaten",
      updatedAt: "x",
    };
    const api = fakeApi({ kit });
    const s = await importBundle({
      api,
      bundle: memBundle(sampleBundle()),
      brand: "deneme-marka",
      apply: true,
      options: { urunler: false, gonderiler: false },
    });
    assert.equal(api.db.kit.logos.length, 12);
    assert.equal(api.db.kit.palette[0].name, "eski");
    assert.equal(api.db.kit.fonts[0].family, "Var");
    assert.equal(api.db.kit.notes, "## Instagram profili (@deneme) zaten");
    assert.deepEqual(s.kit.degisiklik, ["örnek post: kit/ornekler/12.png"]);
  });

  test("ürün postu düzeni notu kite yazılır; ikinci çalışma dokunmaz, değişince yalnız o bölüm güncellenir", async () => {
    const api = fakeApi();
    const note = "## Ürün postu düzeni\nTam kadraj sahne; üstte başlık; altta logolar.";
    const files = { ...sampleBundle(), [PRODUCT_LAYOUT_FILE]: note };
    const first = await importBundle({
      api,
      bundle: memBundle(files),
      brand: "deneme-marka",
      apply: true,
      options: { urunler: false, gonderiler: false },
    });
    assert.ok(first.kit.degisiklik.includes("notlar: ürün postu düzeni eklendi"));
    assert.ok(api.db.kit.notes.startsWith("Eski not\n\n## Instagram profili"));
    assert.ok(api.db.kit.notes.endsWith(note));

    const puts = api.db.calls.filter((c) => c.startsWith("PUT")).length;
    const again = await importBundle({
      api,
      bundle: memBundle(files),
      brand: "deneme-marka",
      apply: true,
      options: { urunler: false, gonderiler: false },
    });
    assert.deepEqual(again.kit.degisiklik, []);
    assert.equal(api.db.calls.filter((c) => c.startsWith("PUT")).length, puts);

    const changed = "## Ürün postu düzeni\nYeni düzen: logolar beyaz.";
    const third = await importBundle({
      api,
      bundle: memBundle({ ...files, [PRODUCT_LAYOUT_FILE]: changed }),
      brand: "deneme-marka",
      apply: true,
      options: { urunler: false, gonderiler: false },
    });
    assert.deepEqual(third.kit.degisiklik, ["notlar: ürün postu düzeni güncellendi"]);
    assert.equal(api.db.kit.notes.match(/Ürün postu düzeni/g)?.length, 1);
    assert.ok(api.db.kit.notes.includes("Yeni düzen: logolar beyaz."));
    assert.ok(!api.db.kit.notes.includes("Tam kadraj sahne"));
    assert.ok(api.db.kit.notes.includes("## Instagram profili"));
  });

  test("marka yoksa açık hata", async () => {
    await assert.rejects(
      importBundle({
        api: fakeApi(),
        bundle: memBundle(sampleBundle()),
        brand: "yok-marka",
        apply: false,
      }),
      /"yok-marka" adlı marka bulutta yok/,
    );
  });
});

describe("yardımcılar", () => {
  test("not bölümü: araya eklenen bölüm yerinde değişir, başlıksız metin ve taşma yazılmaz", () => {
    const notes = "## Ses tonu\nSade.\n\n## ÜRÜN POSTU DÜZENİ\nEski.\n\n## Instagram\nBağlantı";
    const next = upsertNoteSection(notes, "## Ürün postu düzeni\nYeni.");
    assert.equal(
      next,
      "## Ses tonu\nSade.\n\n## Ürün postu düzeni\nYeni.\n\n## Instagram\nBağlantı",
    );
    assert.equal(upsertNoteSection(next, "## Ürün postu düzeni\nYeni."), next);
    assert.equal(upsertNoteSection(notes, "Başlıksız metin"), null);
    assert.equal(upsertNoteSection("x".repeat(9_990), "## Ürün postu düzeni\nUzun not."), null);
    assert.equal(findNoteSection("başlık yok"), null);
  });

  test("ad eşleştirme Türkçe ve noktalama duyarsız", () => {
    assert.equal(normName("Nitro-Plus 9+B"), normName("NITRO PLUS 9B"));
    assert.equal(normName("İz Element"), normName("iz element"));
  });
  test("gönderi alanları: arşiv işareti, yalnızca Instagram, sınırlar", () => {
    const f = contentFields(
      {
        kod: "X1",
        baslik: "b".repeat(300),
        aciklama: "a",
        begeni: 2,
        tarih: "2026-01-01",
        url: "u",
      },
      BRAND,
    );
    assert.equal(f.title.length, 200);
    assert.match(f.brief, /instagram:X1/);
    assert.match(f.brief, /yeniden yayımlanmamalı/);
    assert.equal(f.type, "post");
  });
  test("slayt HTML'i: şablon yoksa tek görsel", () => {
    const html = slideHtml({
      template: null,
      renderAsset: { id: "r1", mimeType: "image/jpeg" },
      renderSha256: "ab",
      width: 1080,
      height: 1440,
      alt: "<x>",
    });
    assert.match(html, /src="\/media\/r1\.jpg"/);
    assert.match(html, /alt="&lt;x&gt;"/);
    assert.match(html, /studio:format" content="1080x1440"/);
  });
});

describe("HTTP istemcisi", () => {
  test("403 reauth_required → yeniden doğrular ve bir kez tekrar dener; hata mesajı açık", async () => {
    const seen = [];
    let reauths = 0;
    const fetchImpl = async (url, init) => {
      seen.push(`${init.method} ${url} ${init.headers.authorization}`);
      if (url.endsWith("/api/x") && reauths === 0)
        return new Response(
          JSON.stringify({ error: { code: "reauth_required", message: "parola" } }),
          { status: 403 },
        );
      if (url.endsWith("/api/bad"))
        return new Response(JSON.stringify({ error: { message: "olmadı" } }), { status: 400 });
      return new Response(JSON.stringify({ ok: 1 }), { status: 200 });
    };
    const api = httpApi({
      url: "https://s.invalid",
      token: "T",
      reauth: async () => void reauths++,
      fetchImpl,
    });
    assert.deepEqual(await api.get("/api/x"), { ok: 1 });
    assert.equal(reauths, 1);
    assert.equal(seen.length, 2);
    assert.ok(seen.every((s) => s.endsWith("Bearer T")));
    await assert.rejects(api.post("/api/bad", {}), /POST \/api\/bad → 400: olmadı/);
  });
  test("dosya yükleme multipart gönderir", async () => {
    let body;
    const fetchImpl = async (_url, init) => {
      body = init.body;
      assert.equal(init.headers["content-type"], undefined);
      return new Response(JSON.stringify({ id: "a1" }), { status: 201 });
    };
    const api = httpApi({ url: "https://s.invalid", token: "T", fetchImpl });
    await api.upload({
      fields: { brandId: BRAND, kind: "image" },
      bytes: bytes("x"),
      filename: "a.png",
      mimeType: "image/png",
    });
    assert.ok(body instanceof FormData);
    assert.equal(body.get("kind"), "image");
    assert.equal(body.get("file").name, "a.png");
  });
});
