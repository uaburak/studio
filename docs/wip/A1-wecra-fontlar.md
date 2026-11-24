# A1 — Wecra font uyumu + 2x önizleme / çıktı

Durum (2026-11-24): kod işi bitti; dal `gemini` (6f15384, A3 birleşmiş) üstüne rebase edildi.

Yapılanlar:

- Wecra'nın ana süreç font servisi Studio'da (sistem fontları, Google Fonts, Noto yedekleri).
- Marka font dosyaları kendi tablolarından okunuyor; latin + latin-ext alt kümeleri birleşiyor (testli).
- 2x dışa aktarma belgenin renk profilinde (`wecra/save.ts`: P3 belge P3 etiketli kalır, 144 DPI).
- Yayında kareye küçültme ve sRGB (`publish/handler.ts`): rebase'de gemini'nin Instagram önbelleği
  (yerel / bulut kipi) ile tek dönüşümde birleşti; PNG çıktısı ayrı önbellek anahtarı (`<id>:png`).
- Ön kontrol (`api/lib/preflight.ts`) ve kontrol hattı (`checks/pipeline.ts`) 2x'e uyarlandı; kontrol hattı
  renderı renk profilini yok sayarak okur (P3 sayıları olguların renkleriyle aynı).
- Testler: 2x temiz kare + 2x kontrast, P3 render kontrastı, 2x P3 render'ın 1080 sRGB JPEG yayını.
- WebGPU yedek sayacı pencere başına (`gfx.ts` yaması, `__wecraEmbed.gfxScope`: editor / canvas-runner), testli.
- PostScript adı kısıtı yok (uzunluk ≤ 256, denetim karakteri yok), testli.
- Belge: docs/URETIM-RESIM.md "Wecra font uyumu, 2x önizleme ve çıktı".

Birleştirmeden sonra: `node apps/desktop/scripts/vendor-wecra.mjs` (gfx.ts yaması kopyada; git'e girmez).

Doğrulanamayan: gerçek Mac uygulamasında görsel sonuç (görsel inceleme Burak'ta); ön kontrol 2x
hesabının uçtan uca testi (genişlik uyarısı NOISE'da süzülüyor, gözlenebilir bir çıktısı yok).
