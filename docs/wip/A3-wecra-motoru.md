# A3 — Wecra motoru gerçek araçlarla

Durum (2026-11-24): bitti; dal `gemini` üstüne rebase edildi. Ayrıntı: `docs/URETIM-RESIM.md`
"Wecra motoru gerçek araçlarla".

Yapılanlar:

- `canvas.session`: Wecra'nın kendi araçları tek tek, geri okumalı.
- Tuval oturumu çağrıları Mac uygulamasına doğrudan (127.0.0.1, oturum jetonu).
- Gerçek araç döngüsü: Claude Code + Studio MCP, Wecra araçları tuvale vekil.
- Döngü testi (sahte model): doğrudan ve hub yolu, bütçe, hakem, boş tasarımda hata (kayıt yok).
- Varsayılan motor Wecra (`resolveGenerationEngine`; Reels HTML): API plan üretimi, sohbet
  `generate_post`, Mac marka ayarı, iOS menüsü, sohbet istemi.
- Eleştiri girdisi: efektler, blend modu, harf aralığı, çözülen fontlar (`CanvasFacts` + `canvasOutline`).
- Craft/hakem bağlantı noktası: `craft-seam.ts` (`setWecraCraft`); A2'nin modülü buraya kaydolur.

Açık: toplu üretim (`apps/api/src/routes/bulk.ts`) motoru yalnızca verilirse yazar (yoksa HTML).
