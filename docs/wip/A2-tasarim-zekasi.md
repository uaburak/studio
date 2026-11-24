# A2 — Ortak tasarım zekâsı (ARA KAYIT, yarım)

Durum (2026-11-24): kullanım sınırı yüzünden durduruldu. Dal `main` (f23b11e) üstünde başladı; `gemini`'ye rebase edilmeli.

Yapılanlar:
- `apps/worker/src/generate/craft/` modülü (tasarım rehberi, yerleşim tipleri, yasaklı görünümler).
- HTML hattı: tasarım yönü çağrısı + bağımsız görsel hakem döngüsü + foto-önce + tasarım eforu.
- SVG ve Kod motorları tasarım zekâsına bağlandı; varyantlar farklı yön alıyor.
- Tasarım kiti: `url()` ile marka/medya dosyaları ve zararsız data: dokuları, boş yuva üstü yazı kuralı, işaretli bindirme.
- Bu ara kayıtta: `brand/handler.ts` — marka sisteminin 7 renk rolü / tek vurgu zorlamasını gevşetme (yarım).

Kaldığı yer: marka işleyicisi düzenlemeleri.

Kalanlar: marka sistemi (koyu/renkli zemin, ikinci vurgu, rozet/bant/imza isteğe bağlı); referans postlar (onaylı postlar + `agent/references/`); Gemini yedeğinin Pro olması; skill metinleri (ikon çizilemez cümlesi); belge; typecheck/test/lint.
