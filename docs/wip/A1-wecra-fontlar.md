# A1 — Wecra font uyumu + 2x önizleme (ARA KAYIT, yarım)

Durum (2026-11-24): kullanım sınırı yüzünden durduruldu. Bu dal `main` (f23b11e) üstünde başladı; birleştirmeden önce `gemini`'ye rebase edilmeli.

Yapılanlar (commit'ler):
- Wecra'nın ana süreç font servisi Studio'ya taşındı (sistem fontları, Google Fonts, Noto yedekleri) — "ara kayıt".
- Marka font dosyaları kendi tablolarından okunuyor; latin + latin-ext alt kümeleri birleşiyor (testleriyle).
- Bu ara kayıtta (son commit): 2x dışa aktarma (`wecra/save.ts`), yayında 1080 genişliğe küçültme (`publish/handler.ts`), ön kontrol ve kontrol hattı 2x'e uyarlanıyor (`api/lib/preflight.ts`, `checks/pipeline.ts`, test).

Kaldığı yer: 2x temiz-slayt testi ve 2x kontrast kontrolü yazılıyordu.

Kalanlar: 2x testleri bitirmek; P3 renk profili; WebGPU yedek sayacını editör / gizli tuval penceresi için ayırmak; PostScript adı kısıtını kaldırmak; belge (docs/URETIM-RESIM.md); typecheck/test/lint.
