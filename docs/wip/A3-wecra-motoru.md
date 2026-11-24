# A3 — Wecra motoru gerçek araçlarla (ARA KAYIT, yarım)

Durum (2026-11-24): kullanım sınırı yüzünden durduruldu. Dal `main` (f23b11e) üstünde başladı; `gemini`'ye rebase edilmeli.

Yapılanlar:
- `canvas.session`: Wecra'nın kendi araçları tek tek, geri okumalı çağrılıyor.
- Tuval oturumu çağrıları Mac uygulamasına doğrudan (127.0.0.1, oturum jetonu).
- Gerçek araç döngüsü: Claude Code + Studio MCP, Wecra araçları tuvale vekil.
- Test: sahte modelle Wecra tasarım döngüsü (doğrudan ve hub yolu, bütçe, hakem).
- Bu ara kayıtta: API sohbet servisi — varsayılan motor Wecra (`resolveGenerationEngine`; Reels HTML'de kalır).

Kaldığı yer: worker döngü testi.

Kalanlar: varsayılan motorun Mac ayarları / iOS metinleri; eleştiri çıktısında efekt, blend, harf aralığı, çözülen fontlar; craft/hakem bağlantı noktası; belge; typecheck/test/lint.
