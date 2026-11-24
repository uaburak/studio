# A4 — Ortak düzenleyici kabuğu + HTML adaptörü (ARA KAYIT, yarım)

Durum (2026-11-24): kullanım sınırı yüzünden durduruldu. Dal `gemini` (f21bece) üstünde.

Yapılanlar:
- Sürüm kaydetme yolu: `html-edit` API'si, worker'da `editedFrom` render (testleriyle).
- Motor adaptörü arayüzü (`post-editor/adapter/types.ts`, `keys.ts`) ve HTML belge modeli (`html/model.ts`, `style.ts`) + testleri.
- HTML oturumu, canlı tuval (iframe), ayna, taslak (`html/session.ts`, `canvas.tsx`, `mirror.ts`, `draft.ts`).
- Bu ara kayıtta: ortak kabuk parçaları — `adapter/engine.ts`, `design-panel.tsx`, `layers-panel.tsx`, `toolbar.tsx`; `workspace-store.ts`, `glyphs.tsx`.

Kaldığı yer: ortak klavye yardımcısı ve tuval görünümü.

Kalanlar: `workspace.tsx`'te motora göre adaptör seçimi; HTML sürümünü açarken Wecra'ya çevirmeyi kaldırma + "Wecra'da düzenle (dönüştür)"; düzenleme kilitleri; belge; typecheck/test/lint.
