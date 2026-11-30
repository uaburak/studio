// Marka paketi içe aktarımı (import-brand-bundle.mjs) — HTTP'den ve diskten bağımsız çekirdek.
//
// Paket (`marka-paketi/<marka>/`, depoda değil):
//   profil.json          Instagram profili + kit önerisi
//   kit/kit.json         logolar (dosya, zemin, etiket), palet, fontlar, örnek postlar, notlar bölümü
//   urunler.json         ürünler (bulutta olanlar `aktar: false`, eklenecekler `aktar: true`)
//   gonderiler.json      son Instagram gönderileri: açıklama, tarih, beğeni, render, Wecra belgesi
//   wecra/<no>.wecra     düzenlenebilir Wecra belgesi (+ <no>.slide.html: tuval sürümü slayt HTML'i)
//
// YALNIZCA mevcut API uçlarını kullanır ve tekrar çalıştırmada hiçbir şeyi kopyalamaz:
//   - dosyalar (assets): içerik özeti (SHA-256) markada varsa yeniden yüklenmez; render için
//     `bulutAsset` / `bulutAdi` verilmişse buluttaki dosya kullanılır;
//   - marka kiti: mevcut logolar/örnekler korunur, eksikler eklenir (en fazla 12); palet ve
//     fontlar yalnızca kitte boşsa yazılır; notlara Instagram/ses tonu bölümü bir kez eklenir;
//   - ürünler: ad ile (Türkçe, büyük/küçük harf ve noktalama duyarsız) eşleşir; olan ürüne
//     dokunulmaz (`onar` seçeneği: yer tutucu görselleri ve boş açıklamayı düzeltir);
//   - gönderiler: her biri `instagram:<kod>` işaretli bir post; varsa yenisi açılmaz. Sürüm:
//     Wecra belgesi (editorDocument) + render (renderedAssetIds), `manual_edit`; ardından onay
//     (acknowledgeChecks). Zamanlama ya da yayın YOK: yalnızca "onaylı" arşiv kaydı. Belgesi
//     sonradan gelen bir gönderiye (yalnızca görselle açılmışsa) Wecra sürümü eklenir.
// Kuru çalışmada (varsayılan) yalnızca okur (GET) ve planı yazar.

export const WECRA_MIME = "application/vnd.wecra.document+zip";
export const WECRA_FORMAT = 2;
export const MAX_KIT_LOGOS = 12;
export const MAX_KIT_SAMPLES = 12;
export const RENDER_SRC = "__RENDER_SRC__";
export const RENDER_SHA256 = "__RENDER_SHA256__";

const MIME = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  svg: "image/svg+xml",
  wecra: WECRA_MIME,
};
const EXT = { "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp" };

/** Paketteki ürün postu düzeni notu (kit notlarına `## Ürün postu düzeni` bölümü olarak yazılır). */
export const PRODUCT_LAYOUT_FILE = "kit-notu-urun-postu-duzeni.md";
export const PRODUCT_LAYOUT_HEADING = "Ürün postu düzeni";
const MAX_KIT_NOTES = 10_000;
const LAYOUT_HEADING_LINE = /^[ \t]*#{1,6}[ \t]*ürün postu düzen[iı][ \t]*:?[ \t]*$/imu;

/** Türkçe büyük/küçük harf duyarsız eşleşme için aynı uzunlukta küçük harfli kopya. */
function lowerTr(text) {
  return text.replace(/İ/g, "i").replace(/I/g, "ı").toLowerCase();
}

/**
 * Notlardaki `## Ürün postu düzeni` bölümünün yeri ({ start, end }: başlıktan bir sonraki
 * markdown başlığına ya da sona kadar) ya da null.
 */
export function findNoteSection(notes) {
  const m = LAYOUT_HEADING_LINE.exec(lowerTr(notes));
  if (!m) return null;
  const afterHeading = m.index + m[0].length;
  const next = /^[ \t]*#{1,6}[ \t]+\S/m.exec(notes.slice(afterHeading));
  return { start: m.index, end: next ? afterHeading + next.index : notes.length };
}

/**
 * Bölümü notlara yazar: yoksa sona ekler, varsa yalnız o bölümü değiştirir. Bölüm metni
 * `## Ürün postu düzeni` başlığıyla başlamalı. Sonuç 10.000 karakteri aşarsa ya da başlık
 * yoksa null (yazılmaz). Aynı metinle ikinci çağrı notları değiştirmez.
 */
export function upsertNoteSection(notes, section) {
  const body = String(section ?? "").trim();
  if (!body || findNoteSection(body)?.start !== 0) return null;
  const current = String(notes ?? "");
  const at = findNoteSection(current);
  let next;
  if (at) {
    const before = current.slice(0, at.start).trimEnd();
    const after = current.slice(at.end).trimStart();
    next = [before, body, after].filter(Boolean).join("\n\n");
  } else {
    next = `${current.trimEnd()}${current.trim() ? "\n\n" : ""}${body}`;
  }
  if (at && current.slice(at.start, at.end).trim() === body) return current;
  return next.length > MAX_KIT_NOTES ? null : next;
}

export function mimeOf(file) {
  const ext = String(file).split(".").pop()?.toLowerCase() ?? "";
  const m = MIME[ext];
  if (!m) throw new Error(`Bilinmeyen dosya türü: ${file}`);
  return m;
}

/**
 * Ürün adı karşılaştırması: Türkçe küçük harf, ı/i ayrımı yok ("NITRO" = "Nitro"), harf ve rakam
 * dışı yok sayılır.
 */
export function normName(s) {
  return String(s ?? "")
    .toLocaleLowerCase("tr-TR")
    .replace(/ı/g, "i")
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

export function instagramMarker(code) {
  return `instagram:${code}`;
}

/** Bir gönderinin Studio postu (başlık, brief, açıklama). */
export function contentFields(post, brandId) {
  const brief = [
    `Instagram arşivi — yayımlandı: ${post.tarihMetni ?? post.tarih}, ${post.begeni} beğeni, ${post.yorum ?? 0} yorum.`,
    post.url,
    instagramMarker(post.kod),
    "Bu kayıt Instagram'da zaten yayımlanmış bir gönderinin arşividir: yeniden yayımlanmamalı, zamanlanmamalı.",
  ].join("\n");
  return {
    brandId,
    type: post.tur ?? "post",
    title: String(post.baslik ?? `Instagram · ${post.kod}`).slice(0, 200),
    brief,
    targetPlatforms: ["instagram"],
    caption: String(post.aciklama ?? "").slice(0, 10_000),
  };
}

const esc = (s) =>
  String(s)
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

/** Wecra karesinin slayt HTML'i: tuvalin yazdığı HTML'deki render yer tutucuları doldurulur. */
export function slideHtml({ template, renderAsset, renderSha256, width, height, alt = "" }) {
  const src = `/media/${encodeURIComponent(renderAsset.id)}${EXT[renderAsset.mimeType] ?? ".png"}`;
  if (template) return template.split(RENDER_SRC).join(src).split(RENDER_SHA256).join(renderSha256);
  return `<!doctype html>
<html lang="tr">
<head>
  <meta charset="utf-8">
  <meta name="studio:contract" content="v1">
  <meta name="studio:format" content="${width}x${height}">
  <meta name="studio:source" content="instagram">
  <meta name="studio:render" content="sha256:${renderSha256}">
  <style>
    html, body { margin: 0; }
    [data-artboard] { position: relative; overflow: hidden; }
  </style>
</head>
<body>
  <main data-artboard style="width:${width}px;height:${height}px">
    <img data-layer="photo" data-type="image" data-role="background" src="${esc(src)}" alt="${esc(alt)}" style="position:absolute;left:0;top:0;width:${width}px;height:${height}px;object-fit:cover">
  </main>
</body>
</html>`;
}

/** Sayfalı liste uçlarının bütün öğeleri. */
export async function allPages(api, path, query = {}) {
  const items = [];
  let cursor = null;
  for (let i = 0; i < 200; i++) {
    const q = new URLSearchParams({ ...query, limit: "100", ...(cursor ? { cursor } : {}) });
    const page = await api.get(`${path}?${q}`);
    items.push(...(page.items ?? []));
    cursor = page.nextCursor ?? null;
    if (!cursor) break;
  }
  return items;
}

/**
 * Paketi markaya aktarır (ya da kuru çalışmada planlar).
 * @param {object} o
 * @param {object} o.api      { get, post, put, patch, upload({ fields, bytes, filename, mimeType }) }
 * @param {object} o.bundle   { readJson(rel), readBytes(rel), readText(rel), exists(rel), sha256(bytes) }
 * @param {string} o.brand    marka kısa adı (slug) ya da adı
 * @param {boolean} o.apply   false: yalnızca plan
 * @param {object} [o.options] { kit, urunler, gonderiler, onar, onayla }
 * @param {(line: string) => void} [o.log]
 */
export async function importBundle(o) {
  const { api, bundle, apply } = o;
  const log = o.log ?? (() => {});
  const opt = {
    kit: true,
    urunler: true,
    gonderiler: true,
    onar: false,
    onayla: true,
    ...(o.options ?? {}),
  };
  const summary = {
    dosya: { yuklenecek: 0, yuklendi: 0, mevcut: 0 },
    kit: { degisiklik: [] },
    urun: { eklenecek: 0, eklendi: 0, mevcut: 0, onarilacak: 0, onarildi: 0 },
    gonderi: { acilacak: 0, acildi: 0, mevcut: 0, surum: 0, onay: 0, atlanan: [] },
    uyarilar: [],
  };
  const plan = (line) => log(`${apply ? "→" : "[kuru]"} ${line}`);

  // Marka.
  const brands = await allPages(api, "/api/brands");
  const wanted = normName(o.brand);
  const brand = brands.find((b) => normName(b.slug) === wanted || normName(b.name) === wanted);
  if (!brand) throw new Error(`"${o.brand}" adlı marka bulutta yok.`);
  log(`Marka: ${brand.name} (${brand.id})`);

  // Markanın dosyaları (içerik özetiyle).
  const assets = await allPages(api, "/api/assets", { brandId: brand.id });
  const bySha = new Map(assets.map((a) => [a.sha256, a]));
  const byId = new Map(assets.map((a) => [a.id, a]));
  const byName = (name) => assets.find((a) => a.originalFilename === name);
  let fakeId = 0;

  /** Paket dosyası → markanın dosyası (aynı içerik varsa o; yoksa yükle / planla). */
  async function ensureAsset(rel, { kind, source = "upload", width, height } = {}) {
    const bytes = bundle.readBytes(rel);
    const sha = bundle.sha256(bytes);
    const found = bySha.get(sha);
    if (found) {
      summary.dosya.mevcut++;
      return found;
    }
    const filename = rel.split("/").pop();
    const mimeType = mimeOf(rel);
    if (!apply) {
      summary.dosya.yuklenecek++;
      plan(`dosya yüklenecek: ${rel} (${kind})`);
      const a = { id: `(yeni-${++fakeId})`, sha256: sha, mimeType, kind, planned: true };
      bySha.set(sha, a);
      return a;
    }
    const fields = { brandId: brand.id, kind, source };
    if (width) fields.width = String(width);
    if (height) fields.height = String(height);
    const a = await api.upload({ fields, bytes, filename, mimeType });
    summary.dosya.yuklendi++;
    log(`  yüklendi: ${rel}`);
    bySha.set(a.sha256 ?? sha, a);
    byId.set(a.id, a);
    return a;
  }

  /** Bir gönderinin render dosyası: bulutta verilen, aynı adla bulunan ya da paketten. */
  async function renderOf(post) {
    const r = post.render;
    if (!r) return null;
    if (r.bulutAsset && byId.has(r.bulutAsset)) {
      summary.dosya.mevcut++;
      return byId.get(r.bulutAsset);
    }
    if (r.bulutAdi) {
      const n = byName(r.bulutAdi);
      if (n && (!r.sha256 || n.width === r.genislik)) {
        summary.dosya.mevcut++;
        return n;
      }
    }
    if (!r.dosya) return null;
    return ensureAsset(r.dosya, {
      kind: "image",
      source: "upload",
      width: r.genislik,
      height: r.yukseklik,
    });
  }

  // --- Marka kiti ------------------------------------------------------------------------------
  if (opt.kit && bundle.exists("kit/kit.json")) {
    const pkg = bundle.readJson("kit/kit.json");
    const kit = await api.get(`/api/brands/${brand.id}/kit`);
    const next = {
      logos: [...kit.logos],
      fonts: [...kit.fonts],
      palette: [...kit.palette],
      samples: [...kit.samples],
      notes: kit.notes ?? "",
    };
    for (const l of pkg.logolar ?? []) {
      if (next.logos.length >= MAX_KIT_LOGOS) break;
      const a = await ensureAsset(l.dosya, { kind: "logo" });
      if (next.logos.some((x) => x.assetId === a.id)) continue;
      next.logos.push({
        assetId: a.id,
        background: l.zemin ?? "any",
        label: String(l.etiket ?? "").slice(0, 80),
      });
      summary.kit.degisiklik.push(`logo: ${l.etiket ?? l.dosya}`);
    }
    for (const s of pkg.ornekler ?? []) {
      if (next.samples.length >= MAX_KIT_SAMPLES) break;
      const no = String(s.dosya)
        .split("/")
        .pop()
        ?.replace(/\.\w+$/, "");
      const cloud = no ? byName(`${no}.jpg`) : null;
      const a =
        cloud && s.bulutAdiKullan !== false ? cloud : await ensureAsset(s.dosya, { kind: "image" });
      if (next.samples.some((x) => x.assetId === a.id)) continue;
      next.samples.push({
        assetId: a.id,
        ...(s.aciklama ? { caption: String(s.aciklama).slice(0, 4000) } : {}),
      });
      summary.kit.degisiklik.push(`örnek post: ${s.dosya}`);
    }
    if (next.palette.length === 0 && pkg.palet?.length) {
      next.palette = pkg.palet.slice(0, 16).map((p) => ({
        name: p.ad,
        hex: p.hex,
        ...(p.kullanim ? { use: String(p.kullanim).slice(0, 120) } : {}),
      }));
      summary.kit.degisiklik.push(`palet: ${next.palette.length} renk`);
    }
    if (next.fonts.length === 0 && pkg.fontlar?.length) {
      next.fonts = pkg.fontlar.slice(0, 12).map((f) => ({
        source: "system",
        family: f.aile,
        role: f.rol ?? "any",
        styles: (f.stiller ?? []).map((s) => ({ name: s.ad, weight: s.agirlik, italic: false })),
        licenseNote: String(f.lisansNotu ?? "").slice(0, 500),
      }));
      summary.kit.degisiklik.push(`fontlar: ${next.fonts.map((f) => f.family).join(", ")}`);
    }
    const nb = pkg.notlarBolumu;
    if (nb?.isaret && !next.notes.includes(nb.isaret)) {
      next.notes = `${next.notes.trimEnd()}${next.notes.trim() ? "\n\n" : ""}${nb.metin}`.slice(
        0,
        10_000,
      );
      summary.kit.degisiklik.push("notlar: Instagram profili, ses tonu, tasarım kalıpları");
    }
    // Ürün postu düzeni: kit notlarındaki bölüm; Studio her yeni ürün postunun tasarımına bunu
    // kodla ekler (worker generate/kit-layout.ts). Yoksa eklenir, farklıysa yalnız o bölüm
    // değişir, aynıysa dokunulmaz (idempotent).
    if (bundle.exists(PRODUCT_LAYOUT_FILE)) {
      const section = bundle.readText(PRODUCT_LAYOUT_FILE);
      const updated = upsertNoteSection(next.notes, section);
      if (updated !== null && updated !== next.notes) {
        const had = findNoteSection(next.notes) !== null;
        next.notes = updated;
        summary.kit.degisiklik.push(`notlar: ürün postu düzeni ${had ? "güncellendi" : "eklendi"}`);
      } else if (updated === null) {
        summary.uyarilar.push(
          `${PRODUCT_LAYOUT_FILE}: "## ${PRODUCT_LAYOUT_HEADING}" başlığı yok ya da notlar 10.000 karakteri aşıyor; kite yazılmadı.`,
        );
      }
    }
    if (summary.kit.degisiklik.length === 0) log("Kit: değişiklik yok.");
    else if (!apply) for (const d of summary.kit.degisiklik) plan(`kit: ${d}`);
    else {
      await api.put(`/api/brands/${brand.id}/kit`, next);
      log(`Kit güncellendi (${summary.kit.degisiklik.length} değişiklik).`);
    }
  }

  // --- Ürünler ---------------------------------------------------------------------------------
  if (opt.urunler && bundle.exists("urunler.json")) {
    const products = await allPages(api, `/api/brands/${brand.id}/products`);
    // Yer tutucu görsel: markadaki 3+ ürünün kullandığı aynı içerik.
    const shaUse = new Map();
    for (const p of products)
      for (const id of p.imageAssetIds) {
        const sha = byId.get(id)?.sha256;
        if (sha) shaUse.set(sha, (shaUse.get(sha) ?? 0) + 1);
      }
    const isPlaceholder = (id) => (shaUse.get(byId.get(id)?.sha256) ?? 0) >= 3;
    for (const u of bundle.readJson("urunler.json")) {
      const existing = products.find((p) => normName(p.name) === normName(u.ad));
      const imagesOf = async () => {
        const ids = [];
        for (const g of (u.gorseller ?? []).slice(0, 8)) {
          const a = await ensureAsset(g.dosya, {
            kind: "image",
            width: g.genislik,
            height: g.yukseklik,
          });
          if (!ids.includes(a.id)) ids.push(a.id);
        }
        return ids;
      };
      if (existing) {
        summary.urun.mevcut++;
        if (!opt.onar) continue;
        const patch = {};
        if (
          existing.imageAssetIds.length > 0 &&
          existing.imageAssetIds.every(isPlaceholder) &&
          u.gorseller?.length
        )
          patch.imageAssetIds = await imagesOf();
        if (!existing.description.trim() && u.aciklama?.trim())
          patch.description = u.aciklama.slice(0, 500);
        if (Object.keys(patch).length === 0) continue;
        summary.urun.onarilacak++;
        if (!apply) plan(`ürün onarılacak: ${existing.name} (${Object.keys(patch).join(", ")})`);
        else {
          await api.patch(`/api/brands/${brand.id}/products/${existing.id}`, patch);
          summary.urun.onarildi++;
          log(`  onarıldı: ${existing.name}`);
        }
        continue;
      }
      if (!u.aktar) continue;
      summary.urun.eklenecek++;
      const body = {
        name: u.ad,
        description: String(u.aciklama ?? "").slice(0, 500),
        category: String(u.kategori ?? "").slice(0, 80),
        tags: [...new Set((u.etiketler ?? []).map((t) => String(t).slice(0, 40)))].slice(0, 12),
        notes: [
          u.ambalaj ? `Ambalaj: ${u.ambalaj}.` : "",
          u.notlar ?? "",
          u.kaynak ? `Kaynak: ${u.kaynak}` : "",
        ]
          .filter(Boolean)
          .join("\n")
          .slice(0, 4000),
        imageAssetIds: await imagesOf(),
      };
      if (!apply) plan(`ürün eklenecek: ${u.ad} (${body.imageAssetIds.length} görsel)`);
      else {
        await api.post(`/api/brands/${brand.id}/products`, body);
        summary.urun.eklendi++;
        log(`  ürün eklendi: ${u.ad}`);
      }
    }
  }

  // --- Geçmiş Instagram gönderileri ---------------------------------------------------------------
  if (opt.gonderiler && bundle.exists("gonderiler.json")) {
    for (const post of bundle.readJson("gonderiler.json")) {
      const marker = instagramMarker(post.kod);
      const found = (
        await allPages(api, "/api/contents", { brandId: brand.id, q: post.kod, deleted: "include" })
      ).find((c) => String(c.brief ?? "").includes(marker));
      // Belge, paket üretildikten sonra pano aracıyla gelmiş olabilir: `wecra/<no>.wecra`.
      const wecraRel = post.wecra?.dosya ?? (post.no ? `wecra/${post.no}.wecra` : null);
      const slideRel = post.wecra?.slaytHtml ?? (post.no ? `wecra/${post.no}.slide.html` : null);
      const hasWecra = !!wecraRel && bundle.exists(wecraRel);
      let content = found ?? null;
      if (content) {
        summary.gonderi.mevcut++;
        if (content.deletedAt) {
          log(`  ${post.no} · ${post.kod}: çöp kutusunda; dokunulmadı.`);
          continue;
        }
        if (["published", "publishing", "scheduled"].includes(content.status)) continue;
        // Yalnızca görselle açılmış bir arşive sonradan gelen Wecra belgesi eklenir.
        if (content.currentVersion && hasWecra) {
          const v = await api.get(
            `/api/contents/${content.id}/versions/${content.currentVersion.version}`,
          );
          if (v.editorDocument) continue;
        } else if (content.currentVersion) continue;
      } else {
        summary.gonderi.acilacak++;
        if (!apply) plan(`gönderi açılacak: ${post.baslik} (${post.kod}, ${post.tarih})`);
        else {
          content = await api.post("/api/contents", contentFields(post, brand.id));
          summary.gonderi.acildi++;
          log(`  gönderi açıldı: ${post.baslik}`);
        }
      }
      const render = await renderOf(post);
      if (!render) {
        summary.gonderi.atlanan.push(`${post.no} · ${post.kod}: render yok, sürüm eklenmedi.`);
        continue;
      }
      const width = 1080;
      const height =
        post.render?.yukseklik && post.render?.genislik
          ? Math.round((1080 * post.render.yukseklik) / post.render.genislik)
          : 1440;
      const doc = hasWecra
        ? await ensureAsset(wecraRel, { kind: "document", source: "generated" })
        : null;
      const template =
        hasWecra && slideRel && bundle.exists(slideRel) ? bundle.readText(slideRel) : null;
      if (!apply) {
        summary.gonderi.surum++;
        plan(
          `  sürüm: ${hasWecra ? "Wecra belgesi + render" : "yalnızca render (Wecra belgesi bekleniyor)"}${opt.onayla ? ", onaylanacak" : ""}`,
        );
        continue;
      }
      const version = await api.post(`/api/contents/${content.id}/versions`, {
        origin: "manual_edit",
        note: `Instagram arşivi (${post.kod}).${hasWecra ? " Wecra belgesi Figma tasarımından." : ""}`.slice(
          0,
          2000,
        ),
        slides: [
          {
            html: slideHtml({
              template,
              renderAsset: render,
              renderSha256: render.sha256,
              width,
              height,
              alt: post.urun ?? "",
            }),
            width,
            height,
          },
        ],
        renderedAssetIds: [render.id],
        ...(doc
          ? { editorDocument: { kind: "wecra", assetId: doc.id, format: WECRA_FORMAT } }
          : {}),
      });
      summary.gonderi.surum++;
      if (opt.onayla) {
        try {
          await api.post(`/api/contents/${content.id}/approve`, {
            hash: version.contentHash,
            acknowledgeChecks: true,
          });
          summary.gonderi.onay++;
        } catch (e) {
          summary.uyarilar.push(`${post.no} · ${post.kod}: onaylanamadı (${e.message}).`);
        }
      }
    }
  }
  return summary;
}

/** Özetin insan okuyacağı satırları. */
export function summaryLines(s, apply) {
  const lines = [];
  const d = s.dosya;
  lines.push(
    `Dosyalar: ${apply ? `${d.yuklendi} yüklendi` : `${d.yuklenecek} yüklenecek`}, ${d.mevcut} zaten vardı.`,
  );
  lines.push(
    `Kit: ${s.kit.degisiklik.length ? `${s.kit.degisiklik.length} değişiklik` : "değişiklik yok"}.`,
  );
  const u = s.urun;
  lines.push(
    `Ürünler: ${apply ? `${u.eklendi} eklendi` : `${u.eklenecek} eklenecek`}, ${u.mevcut} zaten vardı${u.onarilacak ? `, ${apply ? `${u.onarildi} onarıldı` : `${u.onarilacak} onarılacak`}` : ""}.`,
  );
  const g = s.gonderi;
  lines.push(
    `Gönderiler: ${apply ? `${g.acildi} açıldı` : `${g.acilacak} açılacak`}, ${g.mevcut} zaten vardı, ${g.surum} sürüm, ${g.onay} onay.`,
  );
  for (const a of g.atlanan) lines.push(`  atlandı: ${a}`);
  for (const w of s.uyarilar) lines.push(`  uyarı: ${w}`);
  return lines;
}
