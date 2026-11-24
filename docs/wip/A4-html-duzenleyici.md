# A4 — Ortak düzenleyici kabuğu + HTML adaptörü (TAMAMLANDI)

Durum (2026-11-24): `gemini` (A3 + A1 + A2 + A5) üstüne rebase edildi ve kalan tüm parçalar tamamlandı.

Tamamlananlar:

- Sürüm kaydetme yolu: `html-edit` API'si, worker'da `editedFrom` render (testleriyle).
- Motor adaptörü arayüzü (`adapter/types.ts`, `engine.ts`, `keys.ts`) ve HTML belge modeli (`html/model.ts`, `style.ts`) + testleri.
- HTML oturumu, canlı tuval (iframe), ayna, taslak (`html/session.ts`, `canvas.tsx`, `mirror.ts`, `draft.ts`).
- Ortak kabuk parçaları (`adapter/design-panel.tsx`, `layers-panel.tsx`, `toolbar.tsx`, `ui/sidebar-layers.tsx`, `ui/checks-tab.tsx`).
- `html/adapter.tsx` ve `wecra/adapter.tsx` adaptörleri; `workspace.tsx`'te motora göre adaptör seçimi (`PostWorkspaceShell`).
- HTML sürümleri Wecra'ya çevrilmeden doğrudan HTML adaptöründe açılır; Tasarım panelinde "Wecra'da düzenle (dönüştür)" eklendi (`workspace-store.ts` `markConverted`).
- Düzenleme kilitleri (`edit-lock.ts`), ortak klavye yardımcısı (`keys.ts`, `inCanvas`), birim testleri (`editor-adapter.test.ts`, `html-editor-model.test.ts`) ve belge (`docs/URETIM-RESIM.md`).
