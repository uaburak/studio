# Sohbetle marka kurulumu ve genel sohbet (plan, 2026-12-11)

## İstek (Burak)

- Studio sıfırdan açıldığında kullanıcı sohbette "@gituar hesabımı incele ve marka olarak ekle" ya da bir web
  sitesi linki verir; Studio markayı **kendisi** kurar: ad, logo, renkler, yazı tipi, marka profili (ses, tasarım),
  ürünler ve ürün görselleri, sosyal hesap. Kullanıcıdan olabildiğince az bilgi istenir; iş arka planda yürür.
- Sohbet markasız da çalışır. Kenar çubuğunun üstünde Claude uygulamasındaki Sohbet/Kod düğmesi gibi bir anahtar:
  **Genel** (markasız; bütün markalara erişir, yeni marka kurdurur) ve **Marka** (bugünkü, seçili marka).

## Bugün olan (keşif)

- `chat.turn` Claude Code CLI ile; WebSearch/WebFetch sahip sohbetinde açık (`claude/args.ts`, `chat/turn.ts`).
- Araçlar `apps/worker/src/chat/tools.ts` (`STUDIO_TOOLS`, `StudioToolExecutor.execute`), MCP üzerinden.
- Marka araçları: `create_brand`, `update_brand_settings` (palet, notlar), `analyze_brand`, `list_brands`,
  `set_conversation_brand`; istemde hazır bir "yeni marka kurulumu" bölümü var (`chat/prompt.ts`).
- Markasız konuşma (`brandId` boş) destekleniyor; yeni sohbet ekranı markasız gönderebiliyor.

## Eksikler ve yapılacaklar

### A. Worker araçları ve istem (ajan A)

1. `inspect_website(url)`: sayfayı indirip yapılandırılmış özet: başlık, açıklama, og:image, favicon ve
   apple-touch-icon, logo adayları, theme-color, CSS'te en sık renkler, font-family'ler, JSON-LD `Product`
   ürünleri (ad, görsel, açıklama), ürün/mağaza sayfası linkleri, sosyal linkler (Instagram vb.).
2. `inspect_instagram(username)`: Meta Graph **Business Discovery** ile (bağlı bir Instagram hesabının token'ı
   üzerinden; kazıma yok): ad, bio, web sitesi, profil resmi, takipçi, son gönderiler (görsel URL'leri, caption).
   Bağlı hesap yoksa açıkça "bulunamadı" der; ajan WebSearch'e döner.
3. `import_media_from_url(url, kind, brandId?)`: görseli indirip markanın asset'i olarak yükler (yalnız http(s),
   görsel türleri, boyut sınırı, özel ağ adresleri reddedilir; tek dosya, küçük resim yok).
4. `update_brand_kit`: logo ekle, avatar, örnek postlar, sistem fontu (family + rol).
5. `create_product` / `update_product`: ad, kategori, etiket metni, görseller (`imageAssetIds`).
6. `add_social_account(platform, handle)`: `pending` kayıt.
7. Genel sohbet: marka gerektiren araçlarda isteğe bağlı `brandId` (konuşmayı başka markaya bağlamadan).
8. İstem: "@ad" Instagram kullanıcı adıdır; kurulum akışı (inceleme → marka → kit → ürünler → profil analizi →
   kısa rapor), en fazla bir soru; markasız sohbette "önce marka ekle" çelişkisi kalkar.

### B. Masaüstü (ajan B)

1. Kenar çubuğu üstünde **Genel / Marka** anahtarı; Genel: markasız sohbetler ve yeni markasız sohbet;
   Marka: bugünkü menü ve markanın sohbetleri.
2. Yeni sohbet Genel'de markasız açılır; marka zorunluluğu (görsel eki dışında) kalkar.
3. İlk açılış / marka yokken: Genel sohbet açık, öneri: "@instagram ya da web sitenizi yazın, markanızı kurayım".

## Sınırlar

- Instagram kazıma yok (Meta kuralları); yalnız Business Discovery ya da web araması.
- Web erişimi yalnız Claude yolunda (Gemini/Codex'te kapalı).
- Marka açmak sahibin işi (admin rolü açamaz) — değişmedi.
