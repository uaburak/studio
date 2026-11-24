# A5 — Reels kompozisyon motoru (ARA KAYIT, yarım)

Durum (2026-11-24): kullanım sınırı yüzünden durduruldu. Dal `main` (f23b11e) üstünde başladı; `gemini`'ye rebase edilmeli. `gsap` eklendi (pnpm-lock değişti).

Yapılanlar:
- Temel: hareket rehberi (`video/craft`), storyboard, GSAP sayfası, kilitli Chromium.
- İşe bağlandı: müzik, ses karışımı, altyazı hizalama (`voice-align.ts`), reel sözleşmesi (`contract/src/reel.ts`).

Kaldığı yer: eski video testlerinin (legacy yol) hâlâ geçtiğini doğrulamak.

Kalanlar: otomatik kontroller + kare kare görsel inceleme döngüsü; loudnorm ölçümü; Türkçe ses yoksa uyarı; belge; typecheck/test/lint.
