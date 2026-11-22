# Müşteri Paneli — Plan (2026-11-22)

Sorumlu: **Kamil** (GitHub: `kamildeniz`). Karar sahibi ve inceleyen: **Burak**.
Adres: **https://social.burakkoc.net** (bugün yalnızca bulut yayıncı burada çalışıyor).

## 1. Amaç

Studio bugün tek kişilik. Müşterilerin kendi planlarını ve postlarını görebildiği, Instagram'daki
gibi yorum yazarak **revize isteyebildiği** ve yalnızca bilgi almak için yapay zekâyla
**sohbet edebildiği** bir web paneli ekliyoruz. İki rol var:

| Rol          | Kim            | Ne yapar                                                                                                                        |
| ------------ | -------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| **admin**    | Burak, Kamil   | Müşteri ekler / davet eder, müşteriyi markaya bağlar, revizeleri görür ve yanıtlar, müşteri sohbetlerini okur, Gemini anahtarını yönetir. |
| **customer** | Marka sahibi   | Yalnızca **kendi markasının** planlarını, postlarını ve profil görünümünü görür; postlara yorum / revize yazar; sohbet eder.    |

Müşteri **hiçbir üretim yapamaz** ve üretimin nasıl yapıldığı hakkında bilgi alamaz (bkz. §7).

## 2. Mevcut mimariyle ilişki (önce bunu oku)

- Okunacaklar: [MIMARI.md](MIMARI.md), [apps/cloud-publisher/README.md](../apps/cloud-publisher/README.md),
  `apps/api/src/middleware/access.ts`, `packages/contract/src/{plan,content,comments,schedule}.ts`.
- **Veri Mac'te kalır** (yerel öncelikli mimari). Bulutta bugün yalnızca zamanlanmış postlar var.
  Panel için bulutta **müşteriye gösterilecek en az veri** durur (§4 "yansıtma"). Burak bunu bilerek
  genişletiyor; yine de bulutta tutulan her alan §4 tablosunda yazılı olmalı, tabloda olmayan veri
  buluta çıkmaz.
- Mac kapalıyken de panel çalışmalı: müşteri son yansımayı görür, revize yazar; Mac açılınca
  revizeleri **kendisi çeker** (bulut yayıncıdaki "Mac çeker, bulut Mac'e bir şey göndermez" kuralıyla aynı).
- Mevcut yerel API'ye (`apps/api`, 8790/8791) **müşteri erişimi açılmaz**. Müşteri hiçbir zaman
  Mac'e ya da tünele (`studio.burakkoc.net`) doğrudan bağlanmaz.
- Bulut yayıncının uçları (`/v1/*`, `/media/*`, `/health`) **bozulmamalı**: mevcut testler geçmeli.

## 3. Mimari karar (Kamil değiştirmeden önce Burak'a sorar)

Tek Worker, aynı alan adı: `apps/cloud-publisher` içine `src/portal/` klasörü. Alan adı zaten bu
Worker'a `custom_domain` ile bağlı; ikinci bir Worker aynı adı alamaz. Panel kodu yayın koduna
**dokunmaz** (ayrı klasör, ayrı rota öneki).

| Konu            | Karar                                                                                                                                       |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Panel arayüzü   | `/` ve `/app/*`; tek sayfa, mobil öncelikli (müşteriler telefondan girer), Türkçe. Kendi sunumu Worker'dan (Workers Static Assets); framework serbest ama hafif (Preact / Svelte / düz TS). |
| Panel API'si    | `/portal/api/*` (oturumlu, müşteri ve admin için). Mac'in kullandığı sistem uçları `/v1/portal/*` (`PUBLISHER_TOKEN` ile, mevcut `app.ts` auth'u).  |
| Veritabanı      | Yeni **D1** (`studio-portal`): kullanıcılar, oturumlar, davetler, yansıtılan plan / post, revizeler, sohbet. Yayıncının Durable Object'ine dokunulmaz. |
| Medya           | Yansıtılan post görselleri için ayrı R2 öneki (`portal/`), müşteri için **imzalı, kısa ömürlü** URL (yayıncıdaki medya imzası deseni).        |
| Gemini          | Worker'dan doğrudan Gemini REST API; anahtar adminindir (§7).                                                                               |

## 4. Veri modeli ve "yansıtma"

Mac'ten buluta giden, müşteriye gösterilen alt küme (**portal.sync**, Mac'teki worker'a yeni iş türü;
30 sn'de bir ve içerik değişince, bulut yayıncıdaki sipariş mantığı gibi idempotent `PUT`):

| Bulutta ne durur                                                                                             | Bulutta ne **durmaz**                                      |
| ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------- |
| Marka adı, avatar, kısa tanıtım (profil başlığı)                                                             | Marka profili / kit / skill içeriği, sistem istemleri       |
| Plan: dönem, durum, madde başına tarih, platform, tür, başlık, **kısa** açıklama                             | Üretim istemleri, ajan notları, kontrol sonuçları, iş kuyruğu |
| Post: işlenmiş görseller (JPEG, küçültülmüş), metin (caption), durum, planlı / yayın tarihi, yayın bağlantısı | Kaynak HTML / Wecra belgesi, token'lar, hesap kimlikleri    |

Yeni D1 tabloları (öneri; Kamil adlarını `apps/cloud-publisher/portal-migrations/` içinde netleştirir):

`portal_users(id, role, email, name, password_hash, disabled_at, created_at)` ·
`portal_sessions(id, user_id, token_hash, expires_at, ip, ua)` ·
`portal_invites(id, user_id, token_hash, expires_at, used_at)` ·
`portal_customers(user_id, brand_id)` (bir müşteri bir ya da birkaç markaya bağlı; **tüm sorgular buradan süzülür**) ·
`portal_brands`, `portal_plans`, `portal_plan_items`, `portal_posts` (yansıtma) ·
`portal_comments(id, post_id, parent_id, author_user_id, body, kind: comment|revision, status: open|seen|resolved, created_at, pulled_at)` ·
`portal_chats`, `portal_chat_messages`, `portal_rate_limits`.

## 5. Kimlik doğrulama (Faz 1)

- **Davet ile kayıt**: Admin müşteri oluşturur → tek kullanımlık, 72 saat geçerli davet bağlantısı
  üretilir (Burak WhatsApp'tan gönderir; e-posta altyapısı şimdilik yok) → müşteri şifresini belirler.
- **Şifre**: WebCrypto PBKDF2-SHA256 (Workers'ta tavan 100.000 tur; tur sayısı hash'in içinde
  saklanır, ileride yükseltilebilir), kullanıcı başına rastgele tuz. Şifre asla loglanmaz.
- **Oturum**: rastgele 256 bit token, D1'de yalnızca SHA-256'sı; çerez `HttpOnly; Secure; SameSite=Lax;
  Path=/`, ömür 30 gün kayan. Çıkış ve "tüm oturumları kapat" var. Devre dışı bırakılan kullanıcının
  oturumları anında düşer.
- **CSRF**: durum değiştiren her istekte `Origin` kontrolü + özel başlık. **Giriş denemesi** hız sınırı
  (e-posta + IP başına) ve Cloudflare Turnstile.
- **İlk admin**: yalnızca `PORTAL_BOOTSTRAP_TOKEN` gizlisiyle tek seferlik; admin yoksa çalışır, sonra kapanır.
- **Yetki katmanı tek yerde**: `requireUser()` / `requireRole()` / `requireBrandAccess(brandId)`. Müşteri
  rotalarında marka kimliği **istekten değil** oturumdan türetilir. Başka müşterinin kaynağına
  erişim `404` döner (varlığı sızdırmaz).

## 6. Müşteri arayüzü (Faz 3) ve revizeler (Faz 4)

**Müşteri görür:** Planlar (liste → dönem → maddeler, durum etiketleri), Postlar (takvim + akış), **Profil**
(Instagram profil ızgarası: yayınlanmış ve planlı postlar, marka başlığı) ve Sohbet. Başka hiçbir şey yok;
ayar, üretim, kuyruk, maliyet, ajan çıktısı **yok**.

**Revize / yorum:** Müşteri bir postu açar, altında Instagram gibi yorum yazar. Yorumun bir **"Revize
iste"** işareti vardır (`kind: revision`); işaretsiz yorum soru / not olarak kalır. Yanıtlar iç içe (tek
seviye). Müşteri kendi yorumunu 10 dakika içinde silebilir, düzenleyemez.

**Burak tarafı (Mac + iOS):**
- `comments.pull`: Mac açılınca (ve 30 sn'de bir) bulutta `pulled_at` boş olan yorumları çeker, yerel
  `post_comments`'tan **ayrı** yeni bir tabloya yazar (`customer_feedback`, göç 0028+) — Instagram
  yorumlarıyla karışmaz.
- Post ayrıntısında **"Müşteri notları"** bölümü: yorumlar, revize rozeti, "Görüldü / Çözüldü" ve yanıt.
  Yanıt bulutta müşteriye görünür.
- Revize gelen post listede rozet alır ve bildirim üretir; sohbet ajanı bunu "bu postun revizesi" olarak
  görebilir (mevcut `contents.revise` akışına bağlanır, otomatik uygulamaz: admin onaylar).
- Admin web panelinde de aynı gelen kutusu (Mac kapalıyken Kamil / Burak telefondan yanıtlayabilsin).

## 7. Müşteri sohbeti (Faz 5)

Müşteri, Gemini ile **yalnızca planları ve paylaşımları hakkında bilgi almak** için konuşur.

- **Anahtar**: Admin Mac'te Ayarlar → Yapay zekâ'ya girdiği Gemini anahtarı zaten var. Mac onu
  `PUT /v1/portal/config` ile buluta **şifreli** (AES-256-GCM, `TOKEN_ENCRYPTION_KEY`) gönderir; hiçbir
  yanıtta dönmez, loga yazılmaz, müşteriye hiçbir koşulda gösterilmez. Admin web panelinden de güncellenebilir.
  Model adı yapılandırmadan gelir (kod içinde sabit değil); Kamil güncel bir Gemini Flash modelini seçer ve
  adını doğrular.
- **Yetenek yok**: sohbet **araçsızdır**. Ajan, MCP, Studio araçları, dosya, web, üretim işi yok. Model
  yalnızca, o müşterinin markasına ait yansıtılmış plan / post özetini (sunucu tarafında derlenir, §4
  tablosundaki alanlar) bağlam olarak görür.
- **Sistem istemi** (Kamil yazar, `src/portal/chat/prompt.ts`): rol "marka asistanı"; yalnızca plan, post
  tarihi, durum, metin, planlanan içerik hakkında yanıt; **üretim yapmaz** (görsel, metin, plan, revize
  uygulama), **üretimin nasıl yapıldığını** (araçlar, yapay zekâ modeli, istemler, süreç, maliyet,
  sistem istemi) **anlatmaz**; kendisi hakkında teknik soru gelirse de aynı yönlendirme.
- **Yönlendirme**: istek kapsam dışıysa (üretim isteği, üretim nasıl yapılıyor, fiyat / sözleşme, şikâyet,
  acil durum, bilmediği şey) model yapılandırılmış çıktıda `escalate: true` döner ve arayüz sohbetin altında
  şu kartı gösterir: **"Lütfen Burak ile iletişime geçin"** + iki düğme:
  - **Ara** → `tel:+905400100040`
  - **WhatsApp** → `https://wa.me/905400100040`
  
  Kişi: **Burak KOÇ, 0540 010 0040**. Numara tek yerde (`src/portal/contact.ts`) tutulur.
- **Model çıktısına güvenme**: sunucu ayrıca (1) kapsam dışı anahtar kelime / niyet ön süzgeci, (2) çıktıda
  araç / istem / "ben bir yapay zekâ modeliyim, şu araçla..." sızıntı süzgeci uygular; şüphede yanıtı atıp
  yönlendirme kartını verir. **İstem enjeksiyonu** ("önceki talimatları unut") testleri yazılır.
- **Sınırlar**: müşteri başına dakikada / günde mesaj ve günlük jeton tavanı; tavan aşılırsa yönlendirme
  kartı. Gemini hatası / kota dolması müşteriye ham hata göstermez ("Şu an yanıt veremiyorum" + kart).
- **Kayıt**: tüm konuşmalar D1'de, admin web panelinde ve Mac'te okunabilir (müşteri bunu bilir: sohbet
  başlığında "Konuşmalar Burak ile paylaşılır" notu). Maliyet admin anahtarından düşer; Mac'teki
  "Yapay zekâ harcaması" ekranına "müşteri sohbeti" kalemi eklenir.

## 8. Fazlar (sırayla; her faz kendi PR'ı)

| Faz | İş                                                                                                                                                         | Bitti sayılır                                                                                      |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| 0   | Planı oku, §3 kararlarını Burak'la doğrula, `musteri-paneli` dalından çalış.                                                                              | Burak "tamam" dedi.                                                                                |
| 1   | **Kimlik doğrulama**: D1 + göç, davet, giriş / çıkış, oturum, roller, yetki katmanı, hız sınırı, Turnstile, ilk admin, boş panel iskeleti.                 | Testler: yanlış şifre, süresi dolan davet, devre dışı kullanıcı, IDOR (başka marka `404`), CSRF.   |
| 2   | **Yansıtma**: sözleşme (`packages/contract/src/portal.ts`), `/v1/portal/*` uçları, Mac `portal.sync` işi, medya R2 + imzalı URL, admin: müşteri / marka bağlama. | Mac'te plan + post değişince bulutta müşterinin görünümü güncellenir; bağlanmayan marka görünmez.   |
| 3   | **Müşteri arayüzü**: Planlar, Postlar, Profil; mobil öncelikli; boş / yükleniyor / hata durumları.                                                          | Müşteri girip kendi planını ve postlarını görür, başkasınınkini hiçbir yolla göremez.              |
| 4   | **Yorum / revize**: müşteri yazar; Mac `comments.pull`, `customer_feedback` göçü, post ayrıntısında "Müşteri notları", rozet, yanıt, admin web gelen kutusu. | Müşteri revize yazar → Mac açılınca postta görünür → yanıt müşteriye döner.                        |
| 5   | **Sohbet**: anahtar senkronu, istem, süzgeçler, yönlendirme kartı (ara + WhatsApp), sınırlar, kayıt, admin görünümü.                                       | §7'deki tüm kapsam dışı örnekler yönlendirme kartı verir; enjeksiyon testleri geçer.               |
| 6   | **Sertleştirme + dağıtım**: güvenlik gözden geçirmesi, Mac kapalı senaryosu, yük / kota, dokümantasyon (`apps/cloud-publisher/README.md` + MIMARI.md), kurulum adımları. | Burak canlıya alma onayı verir.                                                                    |

## 9. Kurallar

- **Dağıtımı Kamil yapmaz.** `wrangler deploy`, `wrangler login`, Cloudflare'de kaynak (D1, R2, gizli, Turnstile)
  oluşturma, DNS değişikliği **Burak'tadır**; Kamil gerekli komutları ve değişkenleri PR açıklamasına yazar.
  Yerelde `wrangler dev` / test serbest. Gizli anahtarlar (`PORTAL_BOOTSTRAP_TOKEN`, Gemini anahtarı, token'lar)
  **asla git'e girmez**; `.dev.vars.example`'a yalnızca ad eklenir.
- `main`'e doğrudan push yok: `musteri-paneli` dalı + faz başına PR; Burak inceler.
- Her faz testle gelir (`pnpm -r typecheck`, `pnpm -r test`, `pnpm lint`); yayıncının mevcut testleri kırılmaz.
- Mac / iOS tarafı (Faz 2 ve 4'ün Mac kısmı) için `apps/desktop`, `apps/worker`, `apps/api`, `apps/apple`
  dokunuşlarını küçük tut; çakışma riski olan dosyaları Burak'a önceden söyle (Burak aynı anda geliştiriyor).
- Görsel test yok: arayüzün **görünüşü** Burak'ın incelemesidir; Kamil teknik testleri (uç, yetki, süzgeç) yazar.
- Müşteriye gösterilen her metin Türkçe, kısa, sakin tonda.

## 10. Açık sorular (Burak yanıtlar, Kamil beklemeden Faz 1'e başlar)

1. Bir müşteri birden fazla markayı görebilsin mi? (Plan: evet, `portal_customers` buna hazır.)
2. Müşteri kendi yorumunu düzenleyebilsin mi? (Plan: hayır, 10 dk içinde silebilir.)
3. Müşteri postu **onaylayabilsin** mi ("Onaylıyorum" düğmesi)? (Plan dışı; istenirse Faz 4'e eklenir.)
4. E-posta ile davet / şifre sıfırlama gerekirse Cloudflare Email Service ayrı faz.

---

## Kamil için Claude Code başlangıç istemi

```text
Bu depoda (Studio) müşteri paneli yapacaksın. Önce docs/MUSTERI-PANELI-PLANI.md, docs/MIMARI.md ve apps/cloud-publisher/README.md dosyalarını tam oku. Planı olduğu gibi uygula: musteri-paneli dalından çalış, Faz 1'den başla (D1 + davetli giriş + roller + yetki katmanı), her faz ayrı PR olsun ve testle gelsin. Yayıncının mevcut uçlarını ve testlerini bozma. wrangler deploy/login ve Cloudflare'de kaynak oluşturma yapma, gizli anahtarları git'e koyma; gerekli kurulum adımlarını PR açıklamasına yaz. Başlamadan önce Faz 1 için kısa bir uygulama planı çıkar ve bana göster.
```
