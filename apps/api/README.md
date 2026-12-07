# @studio/api

Studio'nun API'si: Hono + `@hono/zod-openapi`, `Hub` Durable Object, D1 (Drizzle) ve R2. Cloudflare
Workers çalışma zamanında yazılmıştır ama **buluta dağıtılmaz**: sahibin Mac'inde, Mac uygulamasının
başlattığı `wrangler dev` (workerd) içinde, `127.0.0.1:8790`'da çalışır; veriler
`~/Library/Application Support/Studio/api/state` altındadır. Şemalar `packages/contract` içindedir;
masaüstü uygulaması ve worker aynı sözleşmeyi, iPhone uygulaması onun Swift aynasını (`StudioKit`)
kullanır. Genel resim: [docs/MIMARI.md](../../docs/MIMARI.md).

## Veri modeli

Tüm kimlikler zamana göre sıralı UUIDv7 metnidir. Zaman damgaları UTC milisaniye olarak tutulur, API'de ISO 8601 (`...Z`) döner.
JSON alanları metin sütunudur. Durum sütunlarında CHECK kısıtı vardır; değerler sözleşmedeki zod enum'larıyla aynıdır (bir test bunu denetler).

| Tablo                       | İçerik                                                                                                                                                                                              | Önemli kurallar                                                                                                                      |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `brands`                    | ad, `slug` (benzersiz), varsayılan dil, durum `active` / `archived`, kiracı (`tenant_id`, göç `0031`)                                                                                               | Silinmez, arşivlenir. `slug` verilmezse addan türetilir (Türkçe harfler ASCII'ye çevrilir). Kiracı yoksa varsayılan kiracı.          |
| `social_accounts`           | marka, platform `instagram` / `facebook` / `linkedin`, görünen ad, dış kimlik, durum                                                                                                                | Token ya da gizli bilgi **yok**. Token kasası (Faz 3) ayrı tabloda, hesap kimliğine bağlı olacak.                                    |
| `brand_profiles`            | marka, sürüm no, durum `draft` / `approved`, `tokens` (JSON), tasarım kuralları, ses tonu, onay zamanı, `is_current`                                                                                | Taslak düzenlenir, onaylı sürüm değişmez. Marka başına tek "current" (kısmi benzersiz indeks).                                       |
| `assets`                    | marka, tür, kaynak (`upload` / `generated` / `ingested`), R2 anahtarı, mime, boyut, SHA-256, en/boy/süre, özgün dosya adı                                                                           | R2 anahtarı: `brands/{brandId}/assets/{assetId}.{uzantı}`.                                                                           |
| `contents`                  | marka, tür (`post` / `carousel` / `story` / `reel`), başlık, brif, durum, hedef platformlar, açıklama metni, güncel sürüm, onay                                                                     | Onay = sürüm kimliği + o sürümün hash'i + zaman.                                                                                     |
| `content_versions`          | içerik, sürüm no, köken (`generated` / `manual_edit` / `ai_edit`), içerik hash'i, slayt sayısı, not, üreten iş                                                                                      | Sürüm değişmez; yalnızca not ve render varlıkları sonradan güncellenir (hash'i etkilemez).                                           |
| `content_version_slides`    | sürüm, sıra, HTML belgesi, pano en/boy, render edilmiş varlık                                                                                                                                       | Slayt başına bir satır: D1'in 2 MB satır sınırına takılmamak ve render'ı gerçek FK yapmak için.                                      |
| `jobs`                      | tür, durum, marka, içerik, payload, çıktı (`output`), hata, ilerleme (+ mesaj), öncelik, deneme / en fazla deneme, worker, kiralama, zamanlar                                                       | İşlerin tek doğru kaynağı. Oluşturma API'de, sonraki her geçiş Hub'da (aşağıda "İş kuyruğu").                                        |
| `schedules`                 | içerik, marka, platform, sosyal hesap, dondurulmuş sürüm + hash, UTC zaman, durum                                                                                                                   | İçerik + hesap başına tek etkin (`pending`/`publishing`) zamanlama.                                                                  |
| `publish_logs`              | zamanlama, deneme no, durum, dış gönderi kimliği, hata, zamanlar                                                                                                                                    | Yazan yayın motoru (Faz 3); bu görevde yalnızca okuma.                                                                               |
| `conversations`             | marka (isteğe bağlı), başlık, durum `active` / `archived`, `last_seq`, son etkinlik zamanı                                                                                                          | Silinmez, arşivlenir. Marka bir kez atanır, sonra değişmez.                                                                          |
| `messages`                  | konuşma, rol `user` / `assistant` / `system`, durum `streaming` / `complete` / `failed` / `cancelled`, üreten tur, `parts` (JSON), `delta_seqs`, `client_message_id`                                | Tur başına tek asistan mesajı (kısmi benzersiz indeks). `client_message_id` konuşma içinde benzersiz.                                |
| `agent_runs`                | konuşma, tetikleyen mesaj, `chat.turn` işi, durum, deneme, model, kullanım (JSON), hata, zamanlar                                                                                                   | Konuşma başına en fazla bir `queued`/`running` tur (kısmi benzersiz indeks).                                                         |
| `conversation_events`       | konuşma, `seq`, tür, akış çerçevesi (JSON)                                                                                                                                                          | Canlı akışın kalıcı günlüğü; birincil anahtar `(conversation_id, seq)`.                                                              |
| `conversation_aliases`      | konuşma, varlık, güncel takma ad (`alias`), takma adı getiren mesaj                                                                                                                                 | Konuşmada ad ve varlık ayrı ayrı benzersiz. Kimlik (`id`) yeniden adlandırmada değişmez.                                             |
| `conversation_alias_names`  | konuşma, ad, takma ad kimliği                                                                                                                                                                       | Konuşmada kullanılmış **her** ad (eski adlar dahil); birincil anahtar `(conversation_id, name)`.                                     |
| `content_plans`             | marka, konuşma, öneren tur, başlık, dönem başı/sonu (`YYYY-MM-DD`), durum, özet, `revision`, karar zamanı, ret nedeni                                                                               | Durumlar `draft` → `proposed` → `accepted` / `rejected` / `superseded`.                                                              |
| `plan_items`                | plan, sıra, tarih, platformlar, içerik türü, başlık, brif, sütun (pillar), görsel yuvası `none` / `user_upload` / `ai_generate`, durum, içerik, üretim işi                                          | Üretim durumu `jobs` tablosundan canlı okunur; `generation_status` yalnızca değişiklik tespiti için.                                 |
| `content_check_runs`        | içerik, marka, sürüm (no + kimlik), tetik `generate` / `render` / `manual` / `fix`, iş, sıkılık, özet, onayı tutan sayı (`blocking`), sonuçlar (JSON), model, `from_version` / `fixed_version`, not | Üretim kontrolleri (yol haritası 13, göç `0015`). Özet ve `blocking` sunucuda hesaplanır; içerik silinince gider.                    |
| `brand_check_settings`      | marka, kapalı kontroller, yasak kelimeler, sıkılık `relaxed` / `standard` / `strict`, otomatik düzeltme                                                                                             | Satır yoksa varsayılanlar (`updatedAt: null`).                                                                                       |
| `content_version_documents` | sürüm, tür `wecra`, belge varlığı (Wecra paketi, `application/vnd.wecra.document+zip`), biçim, zaman                                                                                                | Post düzenleyicinin tuval belgesi (göç `0016`). Sürüm başına en fazla bir; hash'e girmez; geri yükleme ve çoğaltma kopyalar.         |
| `instagram_imports`         | Instagram hesabı + medya kimliği, marka, post, zamanlama, medya türü, kalıcı bağlantı, Instagram'daki tarih, çekilen dosyalar, iş                                                                   | Instagram geçmişini çekme defteri (göç `0029`). Anahtar hesap + medya: ikinci çekim yalnızca yeniyi ekler; silinen post geri gelmez. |
| `tenants`                   | ad, zamanlar                                                                                                                                                                                        | Göç `0031` tek varsayılan kiracıyı ekler (`00000000-0000-7000-8000-000000000001`, `DEFAULT_TENANT_ID`).                              |
| `users`                     | kiracı, e-posta (küçük harf, benzersiz), ad, rol `owner` / `member` / `client`, parola hash'i (PBKDF2-SHA256), devre dışı zamanı                                                                    | Parola davet kabul edilene kadar boş. Hesap tabloları yalnızca `sus_` token'lı isteklerde okunur (paket 1.1).                        |
| `user_brands`               | hesap, marka (birincil anahtar ikisi; ikisi silinince gider)                                                                                                                                        | `member` / `client` marka kapsamı; `owner` her markayı görür, satırı yok. Uçlara uygulanması paket 1.2.                              |
| `user_sessions`             | hesap, token hash'i (benzersiz), cihaz adı, platform, oluşturma / son görülme / bitiş / iptal zamanı                                                                                                | `sus_` + 256 bit; 30 gün, kayan (en çok saatte bir yazılır). Çıkış, parola değişimi, devre dışı bırakma iptal eder.                  |
| `user_invites`              | hesap, kod hash'i (benzersiz), oluşturan hesap (sahip için boş), oluşturma / bitiş (72 sa) / kullanım zamanı                                                                                        | Tek kullanımlık (koşullu UPDATE); yenisi eskileri geçersiz kılar; parola sıfırlama da budur.                                         |
| `rate_limits`               | anahtar (`<kural>:<sha256(özne)>`), pencere başı, sayaç                                                                                                                                             | Giriş ve davet hatası sayaçları (sabit pencere, 15 dk). Yalnızca başarısız denemeler sayılır.                                        |

### İçerik durumları (PLAN.md §8)

```
draft ──► in_review ──► approved ──► scheduled ──► publishing ──► published
  ▲  └────────(onay)───────▲  │          │                 └──► failed
  └──── yeni sürüm / geri çekme ◄────────┘
```

- **Onay hash'e bağlıdır.** `POST /api/contents/{id}/approve` gövdesi `{ hash }` taşır; hash güncel sürümün
  `contentHash` değerine eşit olmalıdır, değilse `409 hash_mismatch`. Hash'i sunucu hesaplar
  (`computeContentHash`: slaytların sırayla `{width, height, html}` JSON'unun SHA-256'sı); istemci aynı fonksiyonla doğrulayabilir.
- **Onay kontrollere bağlıdır (E7).** O sürümün en son kontrol çalışmasında markanın güncel ayarlarına göre
  onayı tutan sonuç varsa (kapatılan kontroller sayılmaz; `fail`, sıkı ayarda `warn` da) ya da o sürüm için
  henüz biten bir çalışma yoksa (marka tüm kontrolleri kapatmadıysa) onay `409 conflict` ile reddedilir
  (Türkçe mesaj "kontrol" içerir; `issues` onayı tutan sonuçları listeler). Kullanıcı sonuçları görüp yine de
  onaylıyorsa gövde `{ hash, acknowledgeChecks: true }` olur. Alanı göndermeyen eski istemciler 409 alır.
  Onay yalnızca bu uçtan verilir: zamanlama ve "şimdi yayınla" onaylı içerik ister, `failed → approved`
  yalnızca daha önce verilmiş onayı geri getirir.
- **Yeni sürüm içeriği taslağa döndürür.** Onay temizlenir, bekleyen zamanlamalar iptal edilir. `publishing` ve `published` içerikte yeni sürüm eklenemez (`409`).
- **Açıklama metni ya da hedef platform değişirse** onay düşer (taslağa döner). Başlık ve brif serbestçe değişir.
- Elle istenebilen geçişler: `draft → in_review`, `in_review → draft`, `approved → draft` (geri çekme), `failed → draft`, `failed → approved`.
  `scheduled` yalnızca zamanlama oluşturunca, `publishing / published / failed` yalnızca yayın motoruyla gelir.
- Tüm kurallar `packages/contract/src/content.ts` içinde (`CONTENT_TRANSITIONS`, `MANUAL_CONTENT_TRANSITIONS`).

### Katman kutuları (`Slide.layers`, P1)

Her slayt, render edildiği andaki `[data-layer]` kutularını taşır (`SlideLayerBox`: kimlik, tür, rol, üst grup,
artboard pikselinde `x/y/w/h`, görünürlük). Worker render ettikçe `PATCH …/versions/{version}` ile `layouts` olarak
yazar (`content_version_slides.layers`, migration `0009_slide_layouts`); hash'i etkilemez. Editörler seçim kutularını
buradan çizer; ölçülmemiş slaytta `null`.

## Uçlar

Tam liste ve şemalar: `GET /api/openapi.json`.

| Kaynak           | Uçlar                                                                                                                                                                                                                                                                                  |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Markalar         | `GET/POST /api/brands`, `GET/PATCH /api/brands/{id}`                                                                                                                                                                                                                                   |
| Marka profili    | `GET/POST /api/brands/{brandId}/profiles`, `GET …/profiles/current`, `GET/PATCH …/profiles/{version}`, `POST …/profiles/{version}/approve`                                                                                                                                             |
| Marka kiti       | `GET/PUT /api/brands/{brandId}/kit` (aşağıda)                                                                                                                                                                                                                                          |
| Sosyal hesaplar  | `GET/POST /api/social-accounts`, `GET/PATCH /api/social-accounts/{id}`                                                                                                                                                                                                                 |
| Varlıklar        | `GET /api/assets`, `POST /api/assets` (multipart: `file`, `brandId`, isteğe bağlı `kind`, `source`, `width`, `height`, `durationMs`), `GET /api/assets/{id}`, `GET /api/assets/{id}/content` (Range ve ETag destekli)                                                                  |
| İçerikler        | `GET/POST /api/contents`, `GET/PATCH/DELETE /api/contents/{id}`, `POST …/approve`, `POST …/transition`, `POST …/duplicate` (güncel sürümle yeni taslak kopya)                                                                                                                          |
| Sürümler         | `GET/POST /api/contents/{id}/versions`, `GET/PATCH /api/contents/{id}/versions/{version}`, `POST …/versions/{version}/restore` (eski sürümün birebir kopyası yeni sürüm olur; render ve katman kutuları korunur)                                                                       |
| Kontroller       | `GET/POST /api/contents/{id}/checks` (`version`, `limit`; en yenisi önce), `GET/PUT /api/brands/{brandId}/check-settings`; isteğe bağlı çalıştırma ve düzeltme `content.check` işiyle                                                                                                  |
| İşler            | `GET/POST /api/jobs`, `GET /api/jobs/{id}`, `POST /api/jobs/{id}/cancel`, `GET /api/jobs/stream` (WebSocket, canlı izleme)                                                                                                                                                             |
| Worker           | `GET /api/workers/presence` (Mac çevrimiçi mi, şu an çalışan işler, kuyruk uzunluğu); `GET /api/hub` (worker WebSocket'i, token ister)                                                                                                                                                 |
| Zamanlama        | `GET/POST /api/schedules`, `GET/PATCH /api/schedules/{id}` (taşı), `POST …/cancel`, `GET …/logs`, `POST /api/schedules/preflight`, `POST /api/schedules/publish-now`                                                                                                                   |
| Yayın (P3)       | `GET /api/publishing/status`, `PUT/DELETE /api/publishing/cloud` (yalnızca Mac), `POST /api/publishing/sync`, `GET /api/publish-logs`; worker: `GET /api/worker/publishing/config`, `POST …/report`, `POST /api/worker/schedules/{id}/delivery`, `GET /api/worker/schedules/cancelled` |
| Hesap bağlama    | `POST /api/social-accounts/meta/exchange`, `…/meta/discover` (`selections`), `…/linkedin/oauth`, `…/{id}/check` (`live`), `…/{id}/disconnect` (hepsi yalnızca Mac)                                                                                                                     |
| Konuşmalar       | `GET/POST /api/conversations`, `GET/PATCH /api/conversations/{id}`, `GET/POST …/messages`, `POST …/messages/{messageId}/answer`, `GET …/runs`, `GET …/stream` (WebSocket), `GET …/aliases`, `PATCH …/aliases/{aliasId}`                                                                |
| Ajan turları     | `GET /api/agent-runs/{id}`, `POST /api/agent-runs/{id}/cancel`                                                                                                                                                                                                                         |
| Planlar          | `GET /api/plans`, `GET/PATCH /api/plans/{id}`, `POST …/accept`, `POST …/reject`, `POST …/generate`                                                                                                                                                                                     |
| Şablonlar (N9)   | `GET /api/brands/{brandId}/templates`, `POST /api/templates` (onaylı postun sürümünden), `GET/PATCH/DELETE /api/templates/{id}`, `POST /api/templates/{id}/use` (yeni taslak + `content.generate` işi, payload `template`)                                                             |
| Dönüştürme (N10) | `POST /api/contents/{id}/repurpose` (`target`: `story` / `reel`; kaynağa bağlı yeni taslak + iş, payload `repurpose`), `POST /api/contents/repurpose` (toplu); `GET /api/contents?sourceContentId=` / `?templateId=`                                                                   |
| Worker turu      | `POST /api/worker/runs/{runId}/start`, `GET …/context`, `POST …/ops`, `PUT …/plan`, `POST …/complete`, `POST …/fail` (worker token'ı ister)                                                                                                                                            |

**Marka kiti** (P2): logolar (zemin `any`/`light`/`dark`), fontlar (aile, rol, lisans notu), palet (`#RRGGBB`),
örnek postlar (3–12) ve notlar. Tek JSON belge olarak MEDIA'da `brands/{id}/kit.json` tutulur (migration yok);
her dosya aynı markanın uygun türde varlığı olmalı, değilse `400`. `brand.analyze` bunu okur.

`/api/health` ve `/api/openapi.json` aynen duruyor. Yalnızca geliştirmede açık `/api/dev/*` uçları artık gerçek iş yolunun
ince takma adları: `POST /api/dev/jobs/demo` bir `demo.echo` işini `POST /api/jobs` ile aynı şekilde D1'e yazar,
`GET /api/dev/jobs/{id}` D1'den okur, `GET /api/dev/hub` bağlı worker sayısını verir. Hub'ın ayrı iş deposu kaldırıldı.

**Hata biçimi** (tüm 2xx dışı yanıtlar): `{ "error": { "code", "message", "issues"? } }`.
Kodlar: `validation_error` 400, `not_found` 404, `conflict` / `invalid_transition` / `hash_mismatch` 409, `payload_too_large` 413, `unsupported_media_type` 415, `internal_error` 500.

**Sayfalama:** liste uçları `limit` (1–100, varsayılan 20) ve `cursor` alır; yanıt `{ items, nextCursor }`. `nextCursor` opaktır, son sayfada `null`.
Listeler en yeniden eskiye sıralıdır; zamanlamalar `scheduledAt`'e göre artan sıradadır.

**Yükleme sınırları:** izinli mime listesi ve tür başına boyut sınırı `ASSET_MIME_RULES` içinde (görsel 20 MiB, SVG 2 MiB, font 5 MiB, video ve ses 50 MiB, PDF 20 MiB).
Dosya içeriği bildirilen türle eşleşmezse (ör. PNG adı altında metin) `415`. Dosyalar `nosniff` ve `sandbox` CSP ile sunulur (SVG içindeki betik çalışmaz).

**Kimlik doğrulama:** `src/middleware/access.ts` içindeki `accessControl` tek giriş noktasıdır (aşağıda "Mac'te çalışma, erişim ve cihaz eşleştirme").

## Mac'te çalışma, erişim ve cihaz eşleştirme (L1)

API sahibin Mac'inde çalışır: Mac uygulaması `wrangler dev`'i `127.0.0.1:8790`'da, durumu
`~/Library/Application Support/Studio/api/state` altında (`--persist-to`) başlatır, önce veritabanını yedekleyip
migration'ları uygular (ayrıntı: `apps/desktop/src/main/host/local-host.ts`, [docs/PACKAGING.md](../../docs/PACKAGING.md)). Telefonlar aynı ağdan **yerel ağ geçidi** ile gelir: `scripts/lan-gateway.mjs`
(`0.0.0.0:8791` → `127.0.0.1:8790`, HTTP ve WebSocket, bağımlılıksız Node).

**Neden geçit:** Miniflare `CF-Connecting-IP`'yi soketten yalnızca istemci göndermediyse yazar; ağdaki biri
`CF-Connecting-IP: 127.0.0.1` gönderip "yerel" görünebilirdi (denendi). Bu yüzden workerd yalnızca `127.0.0.1`'i dinler;
geçit başlığı gerçek karşı adresle **ezer** ve `X-Studio-Gateway: 1` ekler. Bu işareti taşıyan istek, karşı adresi
`127.0.0.1` olsa bile (ör. aynı Mac'teki tünel bağlayıcısı) asla yerel sayılmaz. Tünel geçide bağlanır, doğrudan
workerd'ye değil. Karşı adres loopback ise (tünel bağlayıcısı) geçit Cloudflare'in yazdığı istemci adresini korur, böylece
eşleştirme sınırları tünel istemcilerini birbirinden ayırır.

**Neden sahip anahtarı (G1):** Mac'te tarayıcıda açık bir web sayfası da `127.0.0.1`'e istek atabilir (metin gövdeli
POST, WebSocket; DNS rebinding ile başka adla). Bu yüzden `local` olmak için loopback yetmez; hepsi gerekir: geçit
işareti yok, `CF-Connecting-IP` loopback, istek adresi (Host) `127.0.0.1` / `localhost` / `[::1]`, `Origin` varsa
`studio://app` ya da loopback bir sayfa, ve `X-Studio-Owner` başlığı `STUDIO_OWNER_SECRET`'e eşit. Anahtarı masaüstü
uygulaması üretir (`~/Library/Application Support/Studio/owner-secret`, 0600), API'ye yalnızca ortam değişkeniyle verir
ve yalnızca ana süreç ekler (`studio://` vekili, sayfanın kendi API istekleri ve WebSocket'leri için webRequest kancası,
kendi doğrudan çağrıları). Anahtar yapılandırılmamışsa hiçbir istek yerel sayılmaz.

**Kim girebilir** (`/api/*`, `accessControl`):

| İstek                                                                | Sonuç                                                      |
| -------------------------------------------------------------------- | ---------------------------------------------------------- |
| `GET /api/health`, `POST /api/pairing/claim`                         | herkese açık (claim hız sınırlı)                           |
| Masaüstü uygulamasının kendisi (yukarıdaki beş koşul)                | `local`: her şey                                           |
| `Authorization: Bearer <WORKER_TOKEN>`                               | `worker` (`/api/hub` ve `/api/worker/*` ayrıca bunu ister) |
| `Authorization: Bearer <cihaz anahtarı>` (eşleşmiş, iptal edilmemiş) | `device`; `last_seen_at` en fazla dakikada bir yazılır     |
| `Authorization: Bearer sus_…`, rol `owner`, varsayılan kiracı (1.3)  | `user` sahip: `device` gibi; `requireLocal` uçlarında 403  |
| `Authorization: Bearer sus_…` (`member` / `client`, başka kiracı)    | `user`: YALNIZCA `/api/auth/*` ve `/api/health`; diğer 403 |
| `POST /api/auth/login`, `/api/auth/invites/inspect\|accept`          | herkese açık (hata sayaçlı hız sınırı)                     |
| diğer her şey (adres bilinmiyorsa da)                                | `401 unauthorized`, `WWW-Authenticate: Bearer`             |

Cihaz yönetimi (`POST /api/pairing/codes`, `GET /api/devices`, `POST /api/devices/{id}/revoke`) yalnızca `local`;
cihaz ya da worker anahtarıyla `403 forbidden`. Yeni hata kodları: `unauthorized` 401, `forbidden` 403, `rate_limited` 429.

**Eşleştirme** (şemalar: `packages/contract/src/device.ts`):

1. Mac uygulaması `POST /api/pairing/codes` → `{ code, expiresAt }`: 6 hane, 2 dakika, tek kullanımlık; yeni kod
   kullanılmamış eskileri geçersiz kılar (aynı anda tek geçerli kod).
2. Telefon `POST /api/pairing/claim { code, deviceName, platform }` → `201 { device, token }`. Anahtar `sdt_` + 32
   rastgele baytın base64url'i; sunucu yalnızca SHA-256'sını tutar, anahtar bir kez gösterilir. Kod koşullu bir
   `UPDATE … WHERE used_at IS NULL AND expires_at > now` ile harcanır (yarışta ikinci istek kaybeder).
   Yanlış, süresi dolmuş ya da kullanılmış kod aynı yanıtı alır: `401 unauthorized`.
3. Tahmin sınırı (G9): yalnızca kod tahmin edilebilir; QR sırrı (32 rastgele bayt) hiç sayılmaz ve sınırlanmaz, kimse
   QR ile eşleştirmeyi kilitleyemez. Her kod denemesi önce kaydedilir ve aynı D1 batch'inde (transaction) sayılır:
   etkin teklifin kodu `PAIRING_MAX_CODE_TRIES` (10) denemeden sonra ölür (QR sırrı çalışmaya devam eder); son 10
   dakikada aynı adresten 5 ya da tüm adreslerden 100 başarısız kod denemesi olunca kod denemeleri `429 rate_limited` +
   `Retry-After` alır.
4. `POST /api/devices/{id}/revoke` anahtarı anında geçersiz kılar ve cihazın açık iş ve sohbet akışlarını (WebSocket)
   kapatır (kod 4004); kayıt `revokedAt` ile listede kalır. Telefon kendini bu uçla kaldıramaz (409); kendi
   eşleşmesini `POST /api/devices/self/revoke` ile bitirir (yalnızca cihaz anahtarı; `200 { ok: true }`).

**Sahip oturumu (paket 1.3):** `owner` rolündeki hesap oturumu (varsayılan kiracı) `requireOwner`'ı geçer ve
her veri ucuna ulaşır; `requireLocal` uçları ona da 403. Başka kiracının oturumu, kiracı süzmesi her tabloya
gelene kadar hiçbir veri ucuna ulaşamaz. Akışlar oturum ve hesap kimliğiyle etiketlenir (`session:` / `user:`);
çıkış, oturum iptali, parola değişimi, devre dışı bırakma, rol değişimi ve silme açık akışları kapatır.

**Denetim kaydı (`audit_log`, göç `0032`):** `src/lib/audit.ts`. Kayıt asıl yazımla aynı D1 batch'inde yazılır;
koşullu yazımlarda (`whenChanged`) hemen ardından `INSERT … SELECT … WHERE changes() > 0` ile, yani yalnızca satır
değiştiyse. Aktör `local` / `device` / `user` / `worker`, etiket o anki cihaz ya da hesap adı. `detail` küçük JSON;
`safeDetail` sır gibi görünen anahtarları (token, secret, password, hint …) atar. `GET /api/audit-log` (sahip;
`brandId`, `entityType` + `entityId`, `action`, imleçli sayfalama, yeniden eskiye). Saklama şimdilik sınırsız.
Otomatik çöp temizliği ve onay kaybında sistemin yaptığı iptaller kaydedilmez (kişi eylemi değil).

Tablolar (`0006_devices`): `devices` (ad, platform, `token_hash` benzersiz, son görülme, iptal), `pairing_codes`
(kod hash'i, bitiş, kullanım, cihaz), `pairing_failures` (adres, zaman; pencere dışındakiler her claim'de silinir).

`GET /api/health` isteğe bağlı `instance` alanı taşır (`STUDIO_INSTANCE_ID`, Mac uygulaması verir): uygulama kendi çalışan
kopyasını elle başlatılmış bir API'den ayırıp ona bağlanır. `wrangler.jsonc` `vars` içinde boş varsayılanla tanımlı;
ortam değişkeni onu ezer. Elle `pnpm dev` ile çalışırken `.dev.vars` içine `STUDIO_OWNER_SECRET` koyup istekte
`X-Studio-Owner` gönderin (ya da worker anahtarını kullanın); yalnızca 127.0.0.1'den gelmek artık yetmez.

## Sağlık (`GET /api/health`, P9)

Herkese özet döner: `status` yalnızca API ve veritabanına bakar, `instance` bu Mac'in kimliğidir. Mac uygulaması,
worker ve eşli cihazlar ayrıca `components` alır: veritabanı, medya deposu (R2), veritabanı sürümü (uygulanan son
göç `LATEST_MIGRATION` ile karşılaştırılır), worker, tuval çalıştırıcısı, token kasası, bulut yayıncı (son eşitleme)
ve uzaktan erişim tüneli; her biri `ok` / `warn` / `fail`, Türkçe etiket ve açıklamayla (`src/lib/health.ts`).
Mac uygulaması Ayarlar → Gelişmiş → Sunucu sağlığı'nda gösterir.

## İş kuyruğu ve Hub (F1-6)

D1 `jobs` tablosu tek doğru kaynaktır; `Hub` Durable Object (tek örnek, `main`) dağıtıcıdır. Hub bellekte iş durumu
tutmaz: her karar D1'den okunur, her geçiş koşullu bir `UPDATE … WHERE status = <beklenen> RETURNING` ile yazılır
(`src/hub/store.ts`). Böylece tekrarlanan mesaj, yeniden çalışan alarm ya da yeniden başlayan Hub bir geçişi iki kez
uygulayamaz. Mesajlar, RPC'ler ve alarm Hub içinde sıraya alınır (D1 çağrıları DO'nun giriş kapısını açtığı için).

```
            POST /api/jobs                       Hub: dispatch (öncelik ↓, sonra FIFO; worker kapasitesi kadar)
  (yok) ──────────────► queued ─────────────────────────────────► running (atandı, ack bekleniyor, 20 sn)
                          ▲  │ cancel                                │ job.ack / progress / heartbeat → kiralama 60 sn
                          │  ▼                                       ▼
                          │ cancelled                             running (kiralamalı)
                          │                                          │
     kiralama doldu /     ├──── ack gelmedi: deneme iade ◄───────────┤
     worker yeniden       ├──── job.release (düzgün kapanış): iade ◄─┤
     başladı              └──── deneme < en fazla: yeniden kuyruk ◄──┤
                                                                     ├─► failed  (deneme hakkı bitti: "worker … lost the job …")
                                     job.result ─────────────────────┼─► succeeded / failed / cancelled
                                     cancel isteği → job.cancel ─────┘   (worker 30 sn'de onaylamazsa cancelled)
```

- **Oluşturma:** `POST /api/jobs` işi `queued` olarak yazar, sonra Hub'a `jobCreated` RPC'si ile haber verir. Haber
  ulaşmazsa iş yine kaybolmaz: Hub, bağlı bir worker varken en geç 60 sn'de bir kuyruğa bakar ve her `hello`'da dağıtır.
  İsteğe bağlı `priority` (-100..100, varsayılan 0) ve `maxAttempts` (1..10, varsayılan 3).
- **Dağıtım:** yalnızca worker'ın `hello`'da bildirdiği türler (`capabilities`) ve `concurrency` kadar iş gönderilir.
  Worker'ın yapamadığı türler kuyrukta bekler (presence'taki `queueLength` bunu gösterir).
- **Hızlı şerit:** worker `hello.lightConcurrency` bildirirse (Mac worker'da varsayılan 2) türler iki şeride
  ayrılır (contract `JOB_TYPE_LANES`): ağır (`content.generate`, `image.generate`, `brand.analyze`) en fazla
  `concurrency` yuva alır; hafif (`content.check`, `media.analyze`, senkronlar, `schedule.publish`,
  `chat.turn` …) `concurrency + lightConcurrency` içindeki her boş yuvayı alabilir. Böylece bir üretim
  dalgası kontrolleri, yayını ve sohbeti bekletmez. Şerit içinde sıra yine öncelik ↓, sonra FIFO. Alanı
  bildirmeyen worker (eski sürüm, tuval çalıştırıcısı) eskisi gibi tek havuz kullanır.
- **Ack ve kiralama:** dağıtılan iş 20 sn içinde `job.ack` ile onaylanmalıdır; onaylanmazsa deneme sayılmadan kuyruğa döner.
  Onaydan sonra `job.progress` ve `job.heartbeat` kiralamayı 60 sn uzatır. Kiralama dolunca DO alarmı işi kuyruğa
  geri koyar; `attempts >= maxAttempts` ise iş açık bir hata ile `failed` olur. Süreler `src/hub/config.ts`.
- **Yeniden bağlanma:** worker `hello.activeJobIds` ile elindeki işleri bildirir. Hub bu worker'a atanmış ama listede
  olmayan işleri hemen kuyruğa koyar (worker yeniden başlamış), listede olup kuyruğa dönmüş olanları geri verir.
  Aynı `workerId` ile yeni bağlantı eskisini kapatır (4002).
- **Sonuç tam bir kez:** ilk `job.result` koşullu güncelleme ile kabul edilir; her sonuç (tekrarlar ve bilinmeyen işler
  dahil) `job.result.ack` ile onaylanır, worker de o zaman outbox'ından siler. Önce D1, sonra ack: arada bir çöküş
  yalnızca yeniden gönderime yol açar. İşi artık tutmayan bir worker'ın geç gelen _başarılı_ sonucu kabul edilir;
  başarısız/iptal sonucu ise başka bir worker'ın denemesini bitiremez. `retryable: true` başarısızlık, deneme hakkı varsa
  kuyruğa döner.
- **İptal:** `queued` iş hemen `cancelled`; `running` iş `cancelRequestedAt` alır, worker'a `job.cancel` gider, worker
  handler'ı durdurup `cancelled` sonucu gönderir. 30 sn içinde onay gelmezse (worker kopmuşsa) alarm işi `cancelled` yapar.
  Bitmiş işte `409 invalid_transition`. İptal istendikten sonra handler yine de başarıyla biterse sonuç `succeeded` kalır.
- **Hub yeniden başlarsa:** D1 ve DO alarmı kalıcıdır; soketler kopar, worker yeniden bağlanıp `hello` gönderir ve
  yukarıdaki uzlaştırma çalışır. Uyuyan (hibernation) soketler ek bir şey gerektirmez. DO deposunda yalnızca worker'ın
  son görülme zamanı (`presence:lastSeenAt`) tutulur.
- **Yetkilendirme:** worker `/api/hub`'a `Authorization: Bearer <WORKER_TOKEN>` gönderir; sabit zamanlı karşılaştırılır
  (`src/hub/auth.ts`). `WORKER_TOKEN` tanımlı değilse hiçbir worker bağlanamaz (503). Mac uygulaması anahtarı üretir,
  safeStorage ile şifreli saklar (`host-secrets.json`), API'ye ve worker'a ortam değişkeniyle verir (tuval
  çalıştırıcısı ana süreçte kullanır); uygulamasız çalıştırırken `.dev.vars.example` → `.dev.vars`.

**Kalıcılık özeti:** D1 `jobs`: durum, payload, çıktı, hata, ilerleme ve mesajı, öncelik, deneme / en fazla deneme,
worker kimliği, kiralama bitişi, dağıtım / ack / iptal isteği / başlangıç / bitiş zamanları. DO alarmı: bir sonraki
kiralama bitişi (ya da 60 sn'lik güvenlik taraması). DO deposu: worker'ın son görülme zamanı. Worker diski: ack
bekleyen sonuçlar (`~/.studio/worker/outbox.json`).

### Canlı izleme: `GET /api/jobs/stream`

WebSocket (Hub üzerinden). `?jobId=` tek iş, `?brandId=` bir markanın işleri, ikisi de yoksa tüm işler. Bağlanınca
`jobs.snapshot` (en yeni 50 iş + presence), sonra her değişiklikte `job.updated` ve worker gelip gidince / kuyruk
değişince `presence` gelir. İstemci `ping` gönderebilir; başka bir şey yok sayılır (istemci soketleri worker gibi
davranamaz). Kopunca yeniden bağlanıp yeni snapshot'ı esas almak yeterli. Tipli istemci: `api.jobs.watch(filtre, { onMessage })`
(yeniden bağlanmayı kendisi yapar), `api.jobs.streamUrl()`, `api.jobs.cancel(id)`, `api.workers.presence()`.

**Neden SSE değil WebSocket:** Hub zaten her durum değişikliğini gören tek yer; istemci soketleri DO hibernation ile
boştayken maliyetsiz bekler. SSE'de ise Worker ya da DO akış boyunca uyanık kalmak zorunda olurdu. iOS'ta
`URLSessionWebSocketTask` yerleşik, SSE için ayrıştırıcı gerekirdi. Access çerezi / servis token'ı WebSocket yükseltme
isteğinde de geçerli.

## Sohbet altyapısı (A2)

Ana yüzey olan AI sohbetinin arka ucu: konuşmalar, mesajlar, ajan turları, içerik planları, worker'ın tur
protokolü ve canlı akış. LLM çağrısı ve arayüz yok; worker tarafı (`chat.turn` ve `content.generate`
handler'ları) A4'te yazılacak. Şemalar: `packages/contract/src/chat.ts`, `plan.ts`, `chat-stream.ts`.

### Akış

```
kullanıcı  POST /api/conversations/{id}/messages {text, attachmentAssetIds, clientMessageId}
             └─► mesaj (user) + agent_run (queued) + iş (chat.turn, öncelik 10, en fazla 2 deneme)   [tek D1 batch]
Hub        job.dispatch ─► Mac worker ─► job.ack
worker     POST /api/worker/runs/{runId}/start {attempt}        ─► tur bağlamı (run → running)
           POST …/ops {ops: [text.delta | part.set, …]}        ─► asistan mesajı akarak yazılır
           PUT  …/plan {dönem, özet, kalemler}                 ─► plan (proposed) + mesajda plan kartı
           POST …/complete {model, usage}  |  POST …/fail {error}
           job.result (hub protokolü)
kullanıcı  POST /api/plans/{id}/accept {revision, skipItemIds}  ─► kalem başına taslak içerik
           POST /api/plans/{id}/generate {itemIds?}             ─► kalem başına content.generate işi
           POST /api/plans/{id}/schedule {dryRun?, socialAccountIds?} ─► onaylı postlar plan günlerine
```

**Plandan takvime (`POST /api/plans/{id}/schedule`):** yalnızca onaylı (`accepted`) planda; planın ONAYLANMIŞ
postları (onay güncel tasarımla eşleşmeli) seçilen hesaplardan postun platformlarındakilere (varsayılan: markanın
bağlı hesapları), kalemin gününe, markanın o hafta günü için en iyi saatine (`/api/brands/{id}/best-times`)
zamanlanır; aynı güne düşenler `gapMinutes` (varsayılan 120) arayla, markanın bekleyen zamanlamaları dolu sayılır.
Onaylanmamış post hiçbir zaman zamanlanmaz (`notApproved` sayılır). Her hesap `POST /api/schedules` ile aynı
kontrollerden (platform kuralları dahil) geçer; `dryRun: true` ön kontroldür, hiçbir şey yazılmaz. Postun bir hesapta
bekleyen zamanlaması olduğu gibi kalır (`already`), diğer hesaplar onun saatini alır. Roller: sahip; Admin yalnızca
kendi markasının planında ve hesaplarında (başkasınınki `404`); müşteri ve müşteri sohbeti turları `403`.

### Mesaj parçaları

Her mesaj sıralı, tipli parçalardan oluşur (`MessagePart`): `text`, `attachment` (varlık + sunucunun
kopyaladığı tür/mime/boyut/dosya adı), `plan_proposal` (plan kimliği), `content_ref` (içerik + isteğe bağlı
sürüm), `question` (soru, `single` / `multiple` / `text` modu, seçenekler, serbest metin izni, cevap),
`progress` (adım kimliği, etiket, durum `pending` / `running` / `done` / `failed` / `skipped`, sayaç),
`error`. Kullanıcı soruyu `POST …/messages/{messageId}/answer {questionId, optionIds, text}` ile cevaplar;
cevap kesindir (aynısı tekrar gelirse etkisiz, farklısı `409`). Etkin tur yoksa cevap yeni bir tur başlatır;
soran tur hâlâ etkinse cevabı `GET …/context` ile kendisi okur.

### Kurallar

- **Konuşma başına tek etkin tur.** Tur `queued` ya da `running` iken gelen yeni mesaj `409 conflict` alır
  (kuyruğa alınmaz). Neden: sıradaki bir mesaj, kullanıcının o an görmediği bir tur sonucunun üzerine
  cevaplanırdı; istemci gönder düğmesini tur bitene kadar kapatır ya da önce iptal eder. Veritabanında da
  kısmi benzersiz indeksle güvence altında.
- **`clientMessageId`** ile aynı mesaj tekrar gönderilirse ilk mesaj ve tur `200 { replayed: true }` ile döner
  (mobil ağda yeniden deneme güvenli).
- **Ekler** aynı markanın var olan varlıkları olmalı; markasız konuşmada ek reddedilir (`400`), olmayan varlık `404`.
- **Arşivli konuşma** yeni mesaj ve cevap kabul etmez (`409`). Marka `PATCH` ile yalnızca boşken atanır.
- **Sınırlar:** kullanıcı metni 20 000 bayt, mesaj başına 10 ek, delta 16 KiB, metin parçası 100 KB,
  mesaj 512 KB (aşınca `413 payload_too_large`), mesaj başına 64 parça, çağrı başına 100 işlem, plan başına
  60 kalem, plan dönemi en fazla 92 gün.
- **Durum geçişleri** sunucuda denetlenir (`RUN_TRANSITIONS`, `PLAN_TRANSITIONS`). Plan düzenleme ve kabul
  kullanıcının gördüğü `revision` ile yapılır; uyuşmazsa `409 conflict`.
- `POST /api/jobs` `chat.turn` türünü reddeder (`400`); bu işi yalnızca API kendisi oluşturur.

### Worker tur protokolü (`/api/worker/runs/{runId}/…`)

Kimlik: `/api/hub` ile aynı `Authorization: Bearer <WORKER_TOKEN>`, aynı sabit zamanlı karşılaştırma
(`middleware/worker-auth.ts` → `hub/auth.ts`). Hatalı/eksik token `401` (düz metin, `WWW-Authenticate: Bearer`),
token tanımsızsa `503`. Tipli istemci: `createApiClient({ workerToken })` → `api.workerTurns.*`.

1. `start {attempt}`: `attempt` `job.dispatch`'teki deneme numarası. `queued → running`. Aynı denemeyle tekrar
   çağrılırsa yalnızca bağlamı döner. Daha yüksek deneme (iş yeniden kuyruğa girmişse) önceki denemenin asistan
   mesajını temizler. Bağlam (`TurnContext`): tur, konuşma, marka, güncel onaylı marka profili, son 100 mesaj
   (eskiden yeniye), eklerin varlık bilgileri, açık plan (reddedilmemiş/geçersizleşmemiş en yeni plan),
   şimdiye kadarki asistan mesajı.
2. `ops {attempt?, ops}`: sırayla, hep ya da hiç uygulanır. İlk yazma asistan mesajını (`streaming`) oluşturur.
   - `text.delta {index, seq, text}`: `index`'teki metin parçasına ekler; yeni parça `seq: 1` ile başlar.
     Uygulanmış `seq` atlanır (yeniden deneme güvenli), boşluk `409`.
   - `part.set {index, part}`: sıradaki indekse ekler ya da aynı türdeki parçayı değiştirir (aynısıysa etkisiz).
     Cevaplanmış soru değiştirilemez; tür değişimi ve indeks boşluğu `409`.
3. `PUT plan`: turun planını oluşturur (konuşmadaki diğer açık planlar `superseded`) ya da plan hâlâ
   `draft`/`proposed` ise yerinde değiştirir (`revision + 1`). Aynı gövde etkisizdir. Mesaja plan kartı bir kez
   eklenir. Konuşmanın markası yoksa `brandId` ile atanır.
4. `complete {model, usage}` / `fail {error}`: turu bitirir; mesaj `complete` / `failed` olur, `fail` hatayı
   mesaja `error` parçası olarak ekler. Bitmiş tur için tekrar çağrı etkisizdir.

Tur iptal edilmiş ya da bitmişse her yazma `409 invalid_transition`; `start` öncesi ve eski denemeden gelen
yazma `409 conflict`. Worker sonra her zamanki gibi `job.result` gönderir. Worker turu kapatmadan iş biterse
(çökme, kiralama dolması, `/api/jobs/{id}/cancel`) Hub turu da aynı sonuçla kapatır; iş yeniden kuyruğa
girerse tur `queued`'a döner.

### Neden tüm yazmalar Hub'dan geçiyor

Konuşma ve plan üzerindeki her değişiklik (istemciden, worker'dan ya da iş durumu kancalarından) `Hub.chat()`
RPC'si ile Hub'ın seri kuyruğunda `src/chat/service.ts` içinde çalışır. Böylece kilit gerekmeden:
"etkin tur var mı → yaz", "tur hâlâ yazılabilir mi → yaz", plan revizyonu gibi denetle-yaz adımları
çakışmaz; akış sıra numaraları boşluksuz ve sıralı verilir; değişiklik ve onun akış olayları aynı D1 batch'inde
(tek işlem) yazılır. Okumalar (listeler, bağlam) doğrudan API'den yapılır. Tek kullanıcılı bir uygulama için
Hub'ın seri kuyruğu darboğaz değildir; worker deltaları yine de ~250 ms'de bir toplu göndermelidir.

### Canlı akış: `GET /api/conversations/{id}/stream[?after=<seq>]`

İş akışına tür eklemek yerine **Hub üzerinden kardeş bir akış** seçildi: iş akışı iş/marka filtreli ve
"snapshot'ı esas al" mantığında; sohbet ise konuşma başına sıralı, kaldığı yerden devam edilebilir bir günlük
istiyor. Aynı Hub, aynı hibernation'lı WebSocket'ler (etiket `conv:{id}`), aynı `presence` çerçeveleri.

- Her değişiklik `conversation_events` tablosuna konuşma başına `seq` (1, 2, 3…) ile yazılır.
  Olaylar: `message.created`, `message.updated` (tüm mesaj), `part.added`, `part.updated`, `text.delta`,
  `run.updated`, `plan.updated` (tüm plan, kalemler ve üretim durumuyla), `conversation.updated`.
- `after` yoksa (ya da 1000 olaydan fazla geride / bilinmiyorsa) önce `conversation.snapshot` (o `seq`'e kadarki
  durum: konuşma, son 50 mesaj, etkin tur, planlar, presence). `after` varsa ondan sonraki kayıtlı olaylar sırayla
  ve ardından `conversation.resumed`. Sonra canlı olaylar. `presence` ve `pong` `seq` taşımaz.
- Hub her sokete gönderdiği son `seq`'i sokete bağlı (hibernation'da korunan) ekte tutar ve yeni olayları
  D1'den `seq` sırasıyla okuyup gönderir; böylece sıra ve tamlık uyandırma/yeniden başlamadan etkilenmez.
  Hub yeniden başlarsa soketler kopar, istemci `?after=` ile bağlanır, kaçırdığı olaylar D1'den gelir.
- Referans indirgeyici: `applyConversationStreamMessage(state, frame)` (yinelenenleri atlar, boşlukta
  `stale` işaretler); Swift istemcisi aynen taşıyabilir. Tipli istemci: `api.conversations.watch(id, …)`
  kopunca son `seq` ile kendisi devam eder.

### Planlar ve üretim

Kabul (`accept`) her atlanmamış kalem için taslak içerik oluşturur (tür, başlık, brif, platformlar kalemden;
üretim yok) ve kalemi `accepted` + `contentId` yapar. `generate` kabul edilmiş kalemler için
`content.generate` işleri açar; payload şeması `ContentGeneratePayload` (marka, içerik, başlık, brif, tür,
platformlar, `baseVersion`, görsel yuvası beklentisi ve tarifi, plan kalemi, konuşma, marka profili sürümü,
ek talimat). `POST /api/jobs` bu şemayı geriye uyumluluk için henüz zorlamıyor; worker
`parseContentGenerateJob(job)` ile okur (marka/içerik kimliklerini iş satırından tamamlar). İş durumları plan
kartına `plan.updated` olarak yansır.

### Araçlı ajan (A5): araç adımları, izin kartları, oturum, Claude girişi

- **Yeni parça türleri** (ek, eski istemciler `unknown` olarak atlar): `tool_step {id, name, label, state
  running|done|error, summary}` (worker yazar, aynı indekste değiştirir) ve `consent {consentId, tool, title, detail,
  state pending|allowed|denied|expired, decidedAt}`. Worker kartı `pending` yazar; sahip
  `POST /api/conversations/{id}/messages/{messageId}/consent {consentId, allow}` ile cevaplar (aynı karar etkisiz,
  farklısı `409`, `expired` kart `409`; soru cevabından farklı olarak yeni tur başlatmaz). Karar verilmiş/süresi
  dolmuş kart worker'ın `part.set`'iyle değişmez. Tur biterken (tamamlanma, hata, iptal) bekleyen kartlar `expired`.
- **Worker okuması:** `GET /api/worker/runs/{runId}/message` → `{run, message}` (soru/izin beklerken yoklanır).
- **Oturum:** `complete {session: {id}}` → konuşmada `agentSession {id, messageCount, runId, updatedAt}`
  (`messageCount` o anki mesaj sayısı; migration `0007_agent_session`). `TurnContext.messageCount` konuşmanın tüm
  mesaj sayısı; worker oturumu yalnızca arada başka bir şey olmadıysa sürdürür.
- **Claude girişi:** worker `worker.claude` çerçevesiyle `claude auth status`'u bildirir (presence `claude`, DO
  deposunda kalıcı). `GET /api/workers/claude`, `POST /api/workers/claude/login` (yalnızca Mac'in kendisi,
  `requireLocal`) ve `POST …/status` hub üzerinden worker'a `worker.command` gönderir; bağlı worker yoksa `409`.

## Görsel takma adları ve @anmalar (A2b)

Sohbette eklenen her dosya konuşma içinde bir takma ad alır; kullanıcı metinde `@image-1` diye o dosyayı
işaret eder. Şemalar ve yardımcılar: `packages/contract/src/chat-alias.ts`.

### Kurallar

- **Ad biçimi:** 1–40 karakter, `a-z`, `0-9` ve `-`; harfle başlar, `-` ile bitmez. Girdi küçük harfe
  çevrilir (`Kapak` → `kapak`), yani karşılaştırma büyük/küçük harf duyarsızdır (`AttachmentAlias`).
- **Otomatik ad:** görsel `image`, `image-1`, `image-2`, …; video `video…`, ses `audio…`, diğerleri `file…`
  (mime türüne göre, `aliasBaseFor`). Her zaman o tabanın konuşmada **hiç kullanılmamış** en küçük adı
  verilir. Adlar asla serbest kalmadığı için numara yalnızca ileri gider: yeniden adlandırılan ya da mesajı
  silinen bir ekin adı başka bir dosyaya verilmez.
- **Bir varlık, bir ad:** aynı varlık konuşmada tekrar eklenirse ilk adını korur (ek parçası aynı `aliasId`'yi
  taşır). Ajanın `part.set` ile eklediği dosyalar da ad alır (ör. üretilen görsel `image-2`).
- **İstenen ad:** `attachments: [{ assetId, alias? }]` ile istemci ad isteyebilir. Ad başka bir takma ada ait
  ya da daha önce aitse `409 conflict`; varlığın zaten başka bir adı varsa (kendi eski/güncel adları hariç)
  `409`. Aynı mesajda önce istenen adlar ayrılır, sonra otomatik adlar verilir. `attachmentAssetIds` aynen
  çalışır; ikisi birlikte gönderilemez (`400`).
- **Ek kuralı değişmedi:** yalnızca konuşmanın markasına ait var olan varlıklar; markasız konuşmada ek `400`.
- **Yarışsızlık:** ayırma Hub'ın seri kuyruğunda, mesajla aynı D1 batch'inde yazılır; benzersiz indeksler
  (ad, varlık, ad geçmişi) ikinci güvence.

### @anmalar

Kullanıcı mesajı kaydedilirken metindeki `@ad` parçaları konuşmanın takma adlarına (güncel ve eski adlar)
çözülür ve `message.mentions` olarak saklanır; bilinmeyen `@ad` düz metin kalır ve listelenmez.

- `@` metnin başında ya da boşluk/noktalama sonrasında olmalı: `a@image`, `x.y@image`, `…/@image` eşleşmez.
- Ad, `@`'ten sonraki en uzun `A-Z a-z 0-9 -` dizisidir (sondaki `-` atılır): `@image-10` her zaman
  `image-10`'dur, asla `image-1` + "0" değildir; `@image-100` (öyle bir ad yoksa) hiçbir şeye çözülmez.
- Addan hemen sonra harf/rakam gelirse eşleşmez (`@imageım`); noktalama serbest: `@image,` `@image-1'i` `(@image)`.
- Her geçiş ayrı listelenir (tekrarlar dahil), metin sırasıyla.
- İstemci yazarken aynı sonucu `resolveAliasMentions(text, aliases)` ile vurgulayabilir; kaydedilen sunucunun sonucudur.

### Biçim (wire format)

```jsonc
// POST /api/conversations/{id}/messages
{ "text": "@image-1 görselini ürün postunda kullan, @image kapak olsun",
  "attachments": [{ "assetId": "…" }, { "assetId": "…", "alias": "urun" }],   // ya da attachmentAssetIds
  "clientMessageId": "ios-42" }

// message.parts[] içindeki ek
{ "type": "attachment", "assetId": "…", "kind": "image", "mimeType": "image/png", "width": 1080,
  "height": 1350, "filename": "tarla.png", "alias": "image", "aliasId": "…" }

// message.mentions[] (kullanıcı mesajında; diğer mesajlarda [])
{ "alias": "image-1", "aliasId": "…", "assetId": "…", "start": 0, "end": 8 }

// GET /api/conversations/{id}/aliases  → { "items": [ConversationAlias, …] } (eskiden yeniye, sayfasız)
{ "id": "…", "conversationId": "…", "alias": "kapak", "previousAliases": ["image-1"], "assetId": "…",
  "kind": "image", "mimeType": "image/png", "width": 1080, "height": 1350, "filename": "tarla.png",
  "contentPath": "/api/assets/{assetId}/content", "messageId": "…", "createdAt": "…", "updatedAt": "…" }

// PATCH /api/conversations/{id}/aliases/{aliasId}  { "alias": "kapak" }  → ConversationAlias
```

- `start`/`end` metin parçasındaki **UTF-16 kod birimi** konumlarıdır (JS dizgi indeksi; Swift'te
  `NSRange` / `String.utf16`), `end` hariç; aralık `@` dahil adı kapsar. `alias` yazıldığı hâliyle (küçük
  harf) addır; eski bir ad olabilir.
- `alias`, `aliasId` (ek parçasında) ve `mentions` alanları şemada isteğe bağlıdır (eski kayıtlar için);
  sunucu yeni yanıtlarda hep gönderir.

### Yeniden adlandırma ve gösterim

`PATCH …/aliases/{aliasId}` adı değiştirir; takma adın `id`'si aynı kalır, eski ad `previousAliases`'a geçer ve
o takma ada ayrılmış kalır (yeni metinde hâlâ çözülür, başka dosyaya verilmez). Aynı ad: değişiklik yok (200).
Başka bir takma adın güncel ya da eski adı: `409`. Takma ad kendi eski adına geri dönebilir.

**Kayıtlı mesajlar değişmez** (metin, ek parçasındaki `alias`, mention'daki `alias`). İstemci gösterirken:
ek parçası ve mention için `aliasId` ile konuşmanın takma ad listesinden **güncel adı** bulur; mention
aralığındaki metni (`text.slice(start, end)`) `@` + güncel ad olarak çizer. `aliasId` bulunamazsa (eski
istemci durumu) saklanan `alias` gösterilir.

### Worker bağlamı

`start` ve `GET …/context` yanıtındaki `TurnContext` artık `aliases` taşır: konuşmanın **tüm** takma adları
(son 100 mesajın dışındakiler dahil), `ConversationAlias` alanları + `objectKey` (R2 anahtarı) ile
(`TurnAlias`). `messages[].mentions[].aliasId` bu listeye çözülür; ajan yalnızca anılan görselleri
`objectKey` ya da `contentPath` ile yükleyebilir.

### Akış

Yeni çerçeve türü **eklenmedi** (kendi bilmediği türü atan bir istemci `seq` boşluğu görüp sürekli yeniden
bağlanırdı). Bunun yerine `conversation.updated` çerçevesine isteğe bağlı `aliases` alanı eklendi: bu
değişiklikte eklenen ya da yeniden adlandırılan takma adlar (`id` ile upsert). Mesaj gönderiminde zaten
giden `conversation.updated` bunu taşır; ajan ek eklediğinde ve yeniden adlandırmada ayrıca bir
`conversation.updated` gider. `conversation.snapshot` tam listeyi `aliases` olarak taşır. Referans
indirgeyici `state.aliases`'ı tutar (snapshot'tan alır, `conversation.updated.aliases` ile upsert eder).

## Yayın, hesaplar ve token kasası (P3)

- **Token kasası** (`src/lib/token-vault.ts`): AES-256-GCM, anahtar `TOKEN_ENCRYPTION_KEY` (kurulum başına rastgele;
  Mac uygulaması üretir ve Electron safeStorage ile şifreli saklar (`host-secrets.json`), API'ye yalnızca
  ortam değişkeniyle verir; elle çalıştırırken `.dev.vars`). Gömülü yedek anahtar **yok**: anahtar yoksa token yazma
  `409` ile reddedilir. Eski (P3 öncesi, `WORKER_TOKEN`/sabit değerden türetilmiş) satırlar `key_version = 1`; anahtar
  geldiğinde ilk `GET /api/publishing/status` ya da token okumasında yeni anahtarla yeniden şifrelenir (`key_version = 2`),
  çözülemeyen satır `needs_reauth` olur. Bulut yayıncı token'ı da aynı kasayla (`publishing_settings`) saklanır.
- **Meta bağlama:** Mac Facebook Login'i tarayıcıda açar, yönlendirme `http://localhost:8793/meta/callback`'e döner.
  `meta/exchange` kodu (App Secret ile) ya da örtük akış token'ını alır, App Secret varsa ~60 günlük token'a çevirir,
  Sayfaları token'sız listeler. `meta/discover` + `selections` yalnızca seçilen Sayfa / Instagram hesaplarını markaya
  bağlar (Sayfa token'ları kasaya). `check {live, appId, appSecret}` `debug_token` ile süre/izin/geçerlilik okur.
- **LinkedIn:** `linkedin/oauth` kodu değiştirir, OIDC `userinfo` ile üyeyi okur, 60 günlük token'ı kasaya yazar.
- **Bulut kipinde bağlama (`src/routes/oauth-flows.ts`, göç `0042`):** yönlendirme Mac'e değil bulut API'sine döner.
  Sahip (`owner` oturumu, step-up) `POST /api/social-accounts/oauth/start {platform, brandId, clientId, clientSecret}`
  ile akışı başlatır: API rastgele `state`'i yalnızca SHA-256'sıyla, gizli anahtarı mühürlü saklar ve giriş adresini
  verir. Meta / LinkedIn tarayıcıyı `GET /api/oauth/{meta|linkedin}/callback?code&state`'e döndürür (herkese açık;
  `state` tek kullanımlık ve 30 dakikalık, yanlışları adres başına sayılır; yalnızca akışı başlatan ve hâlâ etkin
  olan sahip adına iş yapar). LinkedIn orada bağlanır; Meta Sayfaları listeler, kullanıcı token'ını mühürlü tutar,
  uygulama `GET /api/social-accounts/oauth/{id}` ile izler ve seçimi `POST …/{id}/confirm` ile gönderir. Hiçbir token
  uygulamaya dönmez; sırlar akış bitince ya da süresi dolunca silinir. Yerel kipte bu uçlar 404 (Mac'in döngü dönüşü
  aynen çalışır). Meta / LinkedIn uygulamasına eklenecek adresler: `<API kökeni>/api/oauth/meta/callback` ve
  `<API kökeni>/api/oauth/linkedin/callback`. Bulutun kendi uygulama ayarları (`META_APP_ID` / `META_APP_SECRET`,
  `LINKEDIN_CLIENT_ID` / `LINKEDIN_CLIENT_SECRET`) yalnızca sahibe `GET /api/social-accounts/oauth/config` ile
  görünür: kimlikler ve "sır tanımlı mı" bayrağı; sırrın kendisi hiç dönmez (Admin, müşteri, worker 403). Sır bulutta
  aynı kimlik için tanımlıysa `start` `clientSecret`'sız çağrılabilir. `start`'a `returnTo: "app" | "web"` verilirse
  dönüş sayfa yerine 303 ile sabit bir yere gider (`studio://oauth-done` ya da aynı kökende `/oauth-done`), sorguda
  yalnızca `flow` ve `status` (`ready` / `connected` / `failed`) olur; serbest adres kabul edilmez (göç `0120`).
- **Ön denetim:** `preflight` ve her `POST /api/schedules` `@studio/publishers` doğrulayıcılarını (Instagram JPEG,
  oranlar, açıklama/hashtag sınırları, carousel, Reels süresi…) Türkçe mesajlarla çalıştırır. Bulut yayıncı yokken
  Instagram/Facebook görsel türleri reddedilir (Meta görseli herkese açık adresten indirir; Mac'e ulaşamaz).
  Test ve FakeGraph için `STUDIO_ALLOW_PRIVATE_MEDIA_URLS=1`; Graph/LinkedIn kökleri `META_GRAPH_BASE_URL`,
  `LINKEDIN_OAUTH_BASE_URL`, `LINKEDIN_API_BASE_URL` ile değiştirilebilir (`wrangler dev --var`).
- **Zamanlama durumu:** `schedules.delivery` (`local` / `cloud`), `cloud_synced_at`, `last_error`. Taşınan zamanlamada
  `cloud_synced_at` sıfırlanır, worker yeniden gönderir; buluta gitmiş ve iptal edilen zamanlamalar
  `/api/worker/schedules/cancelled` ile worker'a bildirilir, worker bulutta iptal eder. Bulut kipinde API bunu
  beklemez: iptali isteyen yazımdan hemen sonra siparişi bulut yayıncıda kendisi iptal eder
  (`cancelCloudOrdersNow`, Mac kapalıyken de); yayına başlamış olanı (409) worker'a bırakır.
- **Bildirim akışı:** `GET /api/publish-logs?finishedAfter=` biten denemeleri (eskiden yeniye) başlık ve hesapla verir;
  Mac uygulaması bunları macOS bildirimine çevirir.

## Migration

Şema `src/db/schema.ts`. Migration SQL'leri `migrations/` altında, `0000_init`'ten `0020_templates_repurpose`'a kadar
(ör. `0006_devices`, `0010_publishing`: `publishing_settings`, `schedules.delivery/cloud_synced_at/last_error`,
`social_account_tokens.key_version`; `0011_qr_pairing`, `0016_editor_documents`, `0017_publish_safety`).
Mac uygulaması her açılışta, alt süreçleri başlatmadan önce veritabanını `…/Studio/backups/` altına kopyalar ve
bekleyen göçleri uygular. Yeni bir göç eklenince `src/lib/health.ts` → `LATEST_MIGRATION` güncellenir (test hatırlatır).
`0002` yalnızca `jobs` tablosuna sütun ve indeks ekler (tablo yeniden kurulmaz); yeni sütunların aralıkları API'de doğrulanır.
`0003` yalnızca yeni tablolar ekler (konuşmalar, mesajlar, turlar, akış olayları, planlar, plan kalemleri).
`0004` iki yeni tablo (`conversation_aliases`, `conversation_alias_names`) ve `messages.mentions` sütununu ekler (null = anma yok).
`0020` şablon tablolarını (`content_templates`, `content_template_slides`: şablonun sürümden kendi kopyası) ve
`contents.template_id / source_content_id / source_version / source_kind`, `plan_items.template_id` sütunlarını ekler;
yabancı anahtarlar `ON DELETE SET NULL` (drizzle-kit `ALTER TABLE … ADD` için bunu yazmadığından SQL'e elle eklendi;
anlık görüntü şemayla aynı, `db:generate` değişiklik bulmaz).
`0031_auth_foundation` hesap tablolarını (`tenants`, `users`, `user_brands`, `user_sessions`, `user_invites`,
`rate_limits`) ve `brands.tenant_id`'yi ekler; varsayılan kiracı satırı SQL'e elle eklendi (drizzle-kit tohum yazmaz),
mevcut markalar sütun varsayılanıyla ona bağlanır. `brands.tenant_id` yabancı anahtarsızdır (SQLite, varsayılanı boş
olmayan bir sütunu `REFERENCES` ile ekleyemez; `brands`'i yeniden kurmak gereksiz risk). Not: `brands` okuyan her kod
artık bu sütunu seçer, yani API bu göçten önceki bir veritabanında marka okuyamaz; Mac uygulaması göçleri API'yi
başlatmadan önce uyguladığı için sorun değil. Hesap tablolarının kendisi ise yalnızca `sus_` isteklerinde okunur
(`test/auth-isolation.test.ts` tabloları gizleyip `local` / `device` / `worker` isteklerini dener).
`0032_audit_log` yalnızca `audit_log` tablosunu ve indekslerini ekler (yabancı anahtar yok: kayıt anılan cihaz,
hesap, marka ya da posttan uzun yaşar).
`0033_session_reauth` `user_sessions.reauthed_at`'i ekler (parolanın o oturumda en son ne zaman doğrulandığı;
bulut kipinin step-up kuralı okur; eski oturumlarda boş). `0034_worker_tokens` yalnızca `worker_tokens` tablosunu
ekler; tablo yalnızca `swt_` önekli isteklerde okunur, yani yerel kipte paylaşılan `WORKER_TOKEN` bu göçten önceki
bir veritabanında da çalışır. `0039_admin_scope` yalnızca sütun ekler: `brands.ai_monthly_cap_usd` (marka tavanı),
`ai_usage.brand_id` + indeksi (harcamanın markası), `agent_runs.scope_user_id` (turu başlatan Admin; yabancı anahtar
bilerek yok: silinen hesap turu kapsamsız yapmasın).
`0080_api_publisher` yalnızca `schedules`'a boş olabilen sütunlar (`publisher`, `publish_next_at`,
`publish_resumes`, `publish_media`, `publish_lease`, `publish_lease_until`, `cloud_check_after`) ve
`schedules_publisher_idx`'i ekler; eski kod bunları okumaz, yani göç dağıtımdan önce uygulanabilir. `publisher`
için CHECK kısıtı bilerek yok (eklemek `schedules`'ı yeniden kurardı); değeri yalnızca API yazar.
`0120_oauth_return_to` yalnızca `oauth_flows.return_to`'yu (boş olabilir) ekler: bağlama dönüşünden sonra tarayıcının
gideceği sabit yer (`app` / `web`, sözleşmede `OAuthReturnTo`; serbest adres değil). CHECK yok (tabloyu yeniden
kurardı); değeri yalnızca API, doğrulanmış enumdan yazar. Eski kod sütunu okumaz; göç dağıtımdan önce uygulanabilir.

```sh
pnpm --filter @studio/api db:generate --name <kisa_ad>      # şema değişince yeni migration üretir (çevrimdışı)
pnpm --filter @studio/api db:migrate                       # elle çalıştırılan API'nin D1'ine uygular (.wrangler/state)
```

Bugün API buluta dağıtılmış değildir; uzak D1 yoktur. Dağıtım yapılandırması hazırdır (aşağıda).

## Bulut kipi (`STUDIO_MODE=cloud`)

Aynı kod iki kipte çalışır; kip tek yerden okunur (`src/lib/mode.ts`). `local` (varsayılan) bugünkü Mac kipidir ve
hiçbir davranışı değişmez. `cloud` API'nin Cloudflare'de tek doğru kaynak olduğu kiptir (`wrangler.cloud.jsonc`):

- **Mac'in kendisi yok:** `local` kimliği hiçbir koşulda oluşmaz (loopback adres, `Host` ve `X-Studio-Owner` dahil;
  `STUDIO_OWNER_SECRET` yok sayılır).
- **Cihaz ve eşleştirme yok:** `/api/pairing/*`, `/api/devices*`, `/api/host/*` ve Mac'te CLI girişi başlatan
  `/api/workers/{claude,codex,antigravity}/login` kimlik doğrulamadan önce `404 not_found` döner; `sdt_`/cihaz
  token'ları kabul edilmez.
- **Step-up:** yerel kipte yalnızca Mac'e açık hassas işler (`requireLocal`) bulutta varsayılan kiracının `owner`
  oturumuna açılır, ama parola son 10 dakikada doğrulanmışsa (girişte ya da `POST /api/auth/reauth`); değilse
  `403 reauth_required` (istemci parolayı yeniden sorar). Sınıflandırma: [docs/MIMARI.md](../../docs/MIMARI.md).
- **İlk sahip:** `POST /api/auth/bootstrap` (`STUDIO_BOOTSTRAP_TOKEN` ile, tek seferlik; sahip varken her zaman 409;
  adres başına hız sınırlı; yerel kipte 404). Son etkin sahip hesabı silinemez, rolü düşürülemez, devre dışı
  bırakılamaz (409; kural SQL koşulunda, iki kipte de), böylece ilk kurulum bir daha açılmaz.
- **Hesap bağlama:** yönlendirme bulut API'sine döner (`/api/oauth/{meta|linkedin}/callback`, yukarıda "Yayın,
  hesaplar ve token kasası").
- **Worker kimliği:** her worker'ın kendi token'ı (`swt_…`, `POST /api/workers/tokens`, yalnızca o yanıtta bir kez;
  `DELETE /api/workers/tokens/{id}` iptal eder ve açık Hub soketini kapatır). Bulutta `WORKER_TOKEN` kabul edilmez.
  Denetim kaydında aktör etiketi token'ın adıdır.
- **Önce Mac:** worker `hello.preference` (yüksek olan önce, varsayılan 0) bildirir; Hub bir işi yapabilen ve yeri
  olan worker'lar arasından en yüksek tercihliyi seçer (her iki kipte; alan gönderilmezse eski davranış).
- **Güvenlik zemini:** kimlikli her istek oturum / worker token'ı başına dakikada `STUDIO_RATE_LIMIT_PER_MINUTE`
  (varsayılan 600; worker'lara 3 katı; WebSocket yükseltmeleri sayılmaz) ile sınırlı; sayaç isolate belleğinde,
  istek başına D1 yazımı yok (giriş, davet, ilk kurulum ve bağlama dönüşünün hata sayaçları D1'de); tarayıcı kökenli
  istekler yalnızca `STUDIO_WEB_ORIGINS`'teki kökenlerden (boşsa hiç; CORS başlıkları yalnızca onlara); beklenmeyen
  hatada yanıt yalnızca genel bir mesaj ve istek kimliği taşır (`X-Request-Id`, ayrıntı logda).
- **Web arayüzünün oturumu (Aşama 6):** `apps/web` (`app.burakkoc.net`) `/api/*`'yi servis bağlantısıyla buraya
  iletir; sayfa ile API aynı kökendedir. `POST /api/auth/web/login` ve `/api/auth/web/invites/accept` oturumu
  `HttpOnly; Secure; SameSite=Strict` `__Host-studio_session` çerezine yazar (gövdede token yok, CSRF belirteci
  var); `GET /api/auth/web/session` belirteci yeniler, `POST /api/auth/web/logout` oturumu bitirip çerezi siler.
  Çerezli istek yalnızca sayfanın kendisinden kabul edilir (`Sec-Fetch-Site: same-origin`; güvensiz yöntemde izinli
  `Origin` ve `X-Studio-CSRF`; WebSocket'te izinli `Origin`); CORS hiçbir kökene kimlik bilgisi açmaz.
  `Authorization` taşıyan istek çereze bakmaz; yerel kipte bu uçlar 404 ve çerez okunmaz. `src/lib/web-session.ts`.
- `GET /api/health` `mode: "local" | "cloud"` bildirir.

## Müşteri yüzeyi (`client` rolü, Aşama 5)

Müşteri (ajansın müşterisi, ayrı müşteri iPhone uygulaması) `client` rolüyle bir hesapla girer. Göç: `0037`
(`client_shares`, `client_feedback`, `client_uploads`; yalnızca ekleme). Şemalar:
`packages/contract/src/client-portal.ts`.

- **Varsayılan ret, açık izin listesi.** `client` oturumu yalnızca `/api/auth/*` ve `CLIENT_ROUTES`
  (`src/middleware/access.ts`) içindeki `/api/client/*` uçlarına ulaşır; geri kalan her uç (sahip verisi,
  `/api/assets/*` medya uçları, `updatedSince` eşitlemesi, iş / sohbet akışları ve değişiklik dürtmeleri, Hub) daha
  işleyiciye gelmeden `403` döner. `/api/client/*` uçları da müşteri olmayana `403` döner. `member` rolü hâlâ
  yalnızca `/api/auth/*`.
- **Marka kapsamı sorguda.** Her uç oturumun markalarını (`user_brands`, her istekte taze okunur) SQL'in içine koyar
  (`src/lib/client-scope.ts`); kapsam dışı marka ya da post `404` (varlığı bile belli olmaz).
- **Müşteri ne görür:** yalnızca sahibin gönderdiği postlar (`POST /api/contents/{id}/client-share`), gönderilen
  sürümüyle (yeni taslak asla), müşteriye verilen başlıkla (iç başlık asla); takvimde bunların zamanlanmış /
  yayımlanmış saatleri; sonuçlarda markanın yayımlanan postlarının toplamları ve gönderilmiş postlardan en iyileri;
  medya olarak yalnızca bu sürümlerin render / reel dosyaları, markanın müşteri yüklemeleri ve marka kitinin logoları.
  Brief, istem, kontrol sonucu, maliyet, başarısız yayın ayrıntısı, başka marka görünmez.
- **Müşteri ne yapar:** gönderilen sürümü hash'iyle onaylar, revize ister ya da not bırakır (slayt üstünde nokta
  olabilir; not yapay zekâya değil ajansa gider), markasına dosya yükler, kendi hesabını yönetir. Her yazma denetim
  kaydına düşer (`client.*`) ve hesap başına sınırlıdır (dakikada 30 yazma, saatte 60 dosya; bulutta ayrıca genel
  istek sınırı).
- **Sahip tarafı:** `POST|GET|DELETE /api/contents/{id}/client-share` (gönder / durum, `stale` / geri çek),
  `POST /api/contents/{id}/client-feedback` (yanıt), `GET /api/client-feedback` (gelen kutusu),
  `GET /api/users?role=client&brandId=…`. Müşteri hesabı en az bir markaya bağlıdır. Admin bu uçları yalnızca kendi
  markalarında kullanır (başka markanın postu `404`).
- **Sözlü onay (göç `0040`):** `POST /api/contents/{id}/client-share/verbal-approval` `{ note? }` müşterinin
  telefonda / yüz yüze verdiği onayı kaydeder: karar `approved`, `decisionSource: "agency"`, not akışında ajansın
  `approved` satırı, denetim `client.verbal_approval`. Hiç gönderilmemiş postta kayıt gizli tutulur (`visible: false`,
  müşteri görmez; post onaylanınca / zamanlanınca otomatik paylaşımla görünür olur). Müşteri onayı zamanlamak ya da
  yayınlamak için **hiçbir zaman** şart değildir; Mac yalnızca bilgilendiren bir uyarı gösterir.
- **Liste özeti:** `GET /api/contents` ve `GET /api/contents/{id}` her post için `clientShare` taşır (`mode`, `state`,
  `stale`, `sharedAt`, `decidedAt`, `decisionSource`, `visible`, `automatic`, `unansweredNotes`; gönderilmemişse
  `null`), aynı sorguda (`left join client_shares`), marka kapsamı SQL'de. Değişiklikler `studio.changed`
  `client-shares` konusuyla duyurulur; delta eşitlemede paylaşım / not değişen postlar da gelir.
- **Müşterinin "Onay bekleyenler"i:** `state=awaiting_approval` yalnızca onay için gönderilmiş ve karar bekleyen
  postlardır; bilgi için ve otomatik paylaşımlar, zamanlanan / yayımlanan postlar düşmez. Revize istenenler
  `state=changes_requested` ile ayrı bölümde.
- **Davet akışı (e-posta yok):** sahip `POST /api/users` (`role: "client"`, `brandIds`) ile hesabı açar; yanıttaki
  davet token'ı (`sui_…`, 72 saat, tek kullanımlık, sunucuda yalnızca SHA-256'sı) yalnızca bir kez görünür. Sahip
  bunu müşteriye bağlantı ya da kopyalanabilir kod olarak iletir. Müşteri uygulamada `POST /api/auth/invites/inspect`
  ile daveti görür, `POST /api/auth/invites/accept` ile kendi parolasını koyar ve oturum (`sus_…`) alır. Kabul
  denetim kaydına düşer (`user.invite_accept`). Yeni davet (`POST /api/users/{id}/invite`) parola sıfırlamadır;
  bulutta o ve hesap silme parolanın son 10 dakikada doğrulanmasını ister (`reauth_required`).
- **Hesap silme:** her rol `POST /api/auth/account/delete` (`{ password }`) ile kendi hesabını siler; son etkin sahip
  silemez (`409`).

### Müşteri sohbetleri

Müşteri, markasıyla ilgili ajansın ajanıyla sohbet eder; ajans (sahip) aynı sohbeti görür ve cevap verir. Göç: `0038`
(`conversations.audience` = `owner` | `client`, `client_user_id`, `client_waiting_at`; `messages.author_kind` =
`client` | `agency`, `author_user_id`; yalnızca ekleme). Şemalar: `packages/contract/src/client-chat.ts`.

- **Ayrı, sade uçlar** (`src/routes/client-chat.ts`, `CLIENT_ROUTES`'ta): `GET|POST /api/client/conversations`,
  `GET /api/client/conversations/{id}`, `GET|POST /api/client/conversations/{id}/messages`,
  `GET /api/client/conversations/{id}/stream?after=` (WebSocket). Sahibin `/api/conversations/*` uçları müşteriye
  kapalı kalır. Her sorgu `audience = 'client'` ve oturumun markalarını SQL'e koyar; sahibin iç sohbeti ya da başka
  markanın sohbeti `404`. Yanıtlar indirgenmiş şekillerdir (ajan oturumu, tur maliyeti, araç adları, plan, izin /
  soru / onay kartları, iç hata metni yok; gizli parçalar sırasını korumak için `{ type: "hidden" }`).
- **Akış:** sahibin akış protokolü, indirgenmiş şekillerle; müşterinin görmemesi gereken saklı olaylar
  `event.hidden` olarak gelir (yalnızca seq, böylece seq boşluksuz kalır); `presence` yalnızca `online`. Müşteri iş
  akışını (`/api/jobs/stream`) açamaz, değişiklik dürtmelerini almaz; müşteri yazınca sahibin uygulamalarına veri
  taşımayan `studio.changed` (`conversations`) gider.
- **Ajan müşteri kipinde:** müşteri mesajı tur başlatır (varsayılan model ve mevcut bütçe kuralları; ajan zaten
  cevap yazıyorsa o an yeni tur açılmaz, `agentReplying: false`). Tur bitince (tamamlandı ya da hata; iptalde değil)
  turun okuduktan sonra yazılmış bekleyen bir müşteri mesajı varsa, en yenisi için tek bir tur daha başlar (bütün
  sohbet yazmaları Hub'da sırayla geçtiği için çift tur olmaz; aynı turun tekrar bitirilmesi yeni tur açmaz). Ajan yalnızca müşteri araçlarını görür (`client_list_posts`, `client_get_post`,
  `client_calendar`, `request_revision`, `note_to_agency`); üretim, onay, zamanlama, yayın, silme, marka / ürün /
  hesap / bütçe araçları yoktur. Sunucu ikinci kilit olarak: işçi her çağrıda turu `X-Studio-Run` ile adlandırır ve
  müşteri sohbetinin turu yalnızca kendi tur uçlarına (`/api/worker/runs/{runId}/…`) ulaşır (gerisi `403`); müşteri
  sohbetinde izin / soru / plan / onay kartı ve plan yazılamaz, müşterinin göremediği post anılamaz; işler
  (`POST /api/jobs`) müşteri sohbetine bağlanamaz. Tur bağlamında marka profili, notlar, beceriler, plan yoktur.
- **Ajans tarafı:** `GET /api/conversations?audience=client|all` (varsayılan: yalnızca sahibin kendi sohbetleri, eskisi
  gibi), `Conversation.audience` / `clientWaitingSince`, `Message.authorKind`; `GET /api/conversations/client-summary`
  (cevap bekleyen müşteri sohbetleri ve sayısı), `POST /api/conversations/{id}/agency-reply` (ajansın kendi cevabı,
  tur başlatmaz, bekleme işaretini kaldırır), `POST /api/conversations/{id}/client-read`. Sahip müşteri sohbetinde
  ajanla konuşamaz (`POST …/messages` `409`).

## Roller ve Admin (`member` rolü, 2026-11-27)

| Rol (veritabanı) | Görünen ad  | Ne yapar                                                                                |
| ---------------- | ----------- | --------------------------------------------------------------------------------------- |
| `owner`          | Süper admin | Her şey: tüm markalar, hesaplar, AI anahtarları, bütçe, worker / cihaz, bulut ayarları. |
| `member`         | Admin       | Sahibin yüzeyi (`/api/*`), yalnızca kendisine atanmış markalar için.                    |
| `client`         | Müşteri     | Müşteri yüzeyi (`/api/client/*`, yukarıda); değişmedi.                                  |

Kimse kendi kendine kayıt olamaz: hesapları süper admin açar (`/api/users` ya da marka → Kullanıcılar); Admin yalnızca
kendi markasına müşteri ekler. Veritabanındaki değer `member` kaldı (0031'deki `users.role` CHECK'i yalnızca tablo
yeniden kurularak değişebilirdi; göçler yalnızca ekler), uygulamalar `USER_ROLE_LABELS` ile "Admin" gösterir.

- **Kapsam (`src/lib/admin-scope.ts`):** her sahip rotası `ADMIN_ROUTES` tablosunda açıkça sınıflanır: `forbidden`
  (sahibin işi: AI anahtarları / genel bütçe / tercihler, hesaplar, denetim kaydı, worker'lar ve token'ları, cihazlar,
  eşleştirme, Mac ayar köprüsü, bulut yayıncı ve yayın ayarları, bakım, araç kurulumu, yeni marka, hesap bağlama
  OAuth'u ve token yazma), `scoped` (yol parametresinin markası veritabanından okunur: içerik, sürüm, asset, plan, plan
  kalemi, iş, zamanlama, sohbet, mesaj, tur, takma ad, sosyal hesap, şablon, ürün, beceri, yorum, onay…), `list`
  (işleyici kapsamı SQL'e koyar; `brandId` verilmezse yalnızca Admin'in markaları) ya da `handler`. Tabloda olmayan
  rota `403` (varsayılan RED). Başka markanın kaynağı her zaman `404` (varlığı bile öğrenilmez). Ayrıca sorgu ve JSON
  gövdesindeki kimliğe benzeyen her değer marka tablolarında aranır; başka markanınki (ya da markasızsa) `404`.
  Arama (`q`), delta eşitleme (`updatedSince`; tombstone'lar markaya süzülür), `/api/jobs/stream` (Admin için `brandId`
  ya da `jobId` zorunlu), sohbet akışları, medya / küçük resim ve müşteri notu kutusu aynı kapsamla çalışır.
  `requireOwner` / `requireLocal` sahibe özel kaldı.
- **Kısıtlı presence (`src/lib/presence-scope.ts`):** Admin'in iş / sohbet akışları ve `GET /api/workers/presence`
  aynı indirgenmiş görünümü verir: çevrimiçi mi, anonim worker'lar (`worker-1` …; yetenekler, özellikler, kapanıyor
  mu) ve Claude / Gemini / diğer sağlayıcıların yalnızca hazır olup olmadığı (model menüsü buna göre). Worker adı /
  sürümü, çalışan işler, kuyruk, e-posta, plan, hesap etiketi, abonelik kullanımı, araçlar yok.
- **Eşitleme:** `POST /api/comments/sync` ve `POST /api/insights/sync` Admin'e yalnızca kendi markasıyla açık
  (`brandId`, istatistikte `contentId` de olur; ikisi de yoksa ya da başka markanınsa `404`); işçi o zaman yalnızca o
  markanın hesaplarını okur. `/api/ai/preferences`, `/api/ai/spend`, `/api/publishing/sync` sahibin kaldı; uygulamalar
  Admin'de bunları çağırmaz (Kullanım kartı markanın harcamasını `/api/brands/{id}/ai-spend` ile gösterir).
- **Ajan:** Admin'in mesajıyla başlayan tur `agent_runs.scope_user_id` taşır. Worker turun her çağrısında
  `X-Studio-Run` gönderir; `runScopeGuard` o çağrılara Admin'in markalarından yalnızca sohbetin markasını kapsam verir ve
  aynı tabloyu uygular (artı turun kendi `/api/worker/runs/{runId}/…` uçları; diğer worker uçları `403`). Kapsamlı turun
  kendi uçları başlıksız çağrılırsa `403` (eski worker Admin turu yürütemez). Admin markayı kaybederse tur hiçbir şeye
  erişemez. Sahibin turları ve Hub'ın iş yönlendirmesi (önce Mac, sonra bulut) değişmedi.
- **Marka tavanı:** `PUT /api/brands/{id}/ai-cap` `{ monthlyUsd | null }` (yalnızca sahip),
  `GET /api/brands/{id}/ai-spend?tzOffset` (sahip ve markanın Admin'i). Harcama, worker raporlarken işin / turun
  markasına yazılır (`ai_usage.brand_id`). Tavan dolunca markanın yeni ücretli işleri `409 brand_budget_exhausted`
  (Türkçe mesaj) ile reddedilir (`createJob`, plan üretimi); worker da ücretli çağrıyı marka tavanına göre rezerve eder
  (`WorkerAiSettings.brandBudgets`). Genel bütçe ayrıca geçerli. Sunucu ayı İstanbul saatine göre sayar.
- **Genel bütçe (U8):** "Bütçe dolunca dur" açıkken ve bu ayın toplam harcaması aylık bütçeye ulaştıysa API, marka
  tavanıyla aynı ücretli iş türlerini ve plan üretimini `409 ai_budget_exhausted` (Türkçe mesaj) ile reddeder; iş
  kuyruğa girip worker'da yarıda kalmaz. Kapalıyken reddetmez. İlk kez bütçe girildiğinde (bütçe yokken bir değer)
  "Bütçe dolunca dur" açılır; sahip anahtarı daha önce açıkça seçtiyse (`ai_settings.stop_at_budget_set_at`, göç
  `0060`) ya da aynı istekte gönderdiyse dokunulmaz. Kayıtlı değerler değişmez.
- **Kullanıcı uçları:** `GET /api/brands/{id}/users`, `POST …/users` `{ name, email, role: member|client }` → tek
  kullanımlık davet (`sui_…`), `PATCH …/users/{userId}` `{ role }` (yalnızca sahip), `DELETE …/users/{userId}`
  (markadan çıkarır; markasız kalan hesap devre dışı), `POST …/users/{userId}/invite` (yeniden davet = parola
  sıfırlama). Admin yalnızca müşteri ekler / çıkarır / yeniden davet eder; başka markalara da bağlı müşteriyi yeniden
  davet edemez; listede başka markaların kimliklerini görmez. Admin için yeniden davet ve çıkarma son
  `AUTH_REAUTH_WINDOW_MS` içinde parola ister (`403 reauth_required`); sahip için mevcut kurallar.
- **`GET /api/auth/me`:** `access: { role, roleLabel, allBrands, brands: [{id, name}], capabilities }`.

## Buluta dağıtım (sahibi yapar)

Bu bölümdeki komutları **yalnızca sahip**, kendi Cloudflare hesabında çalıştırır; ajanlar çalıştırmaz. Hepsi
`apps/api` klasöründe ve `-c wrangler.cloud.jsonc` ile (yerel `wrangler.jsonc` hiç değişmez).

1. **Giriş:** `npx wrangler login` (tarayıcıda Cloudflare hesabına izin verir). Geri alma: `npx wrangler logout`.
2. **D1 veritabanı:** `npx wrangler d1 create studio` → çıktıdaki `database_id`'yi `wrangler.cloud.jsonc` →
   `d1_databases[0].database_id`'ye yaz. Geri alma: `npx wrangler d1 delete studio` (tüm veri gider).
3. **R2 deposu:** `npx wrangler r2 bucket create studio-media` (ad değişirse `bucket_name`'i de değiştir). Geri alma:
   depo boşken `npx wrangler r2 bucket delete studio-media`.
4. **Images:** Cloudflare panelinde Images'ı aç (küçük resimler için; ücretli dönüşüm). Açılmazsa yalnızca
   `GET /api/assets/{id}/thumbnail` çalışmaz.
5. **Alan adı ve kökenler:** `routes[0].pattern`'i API'nin adresiyle değiştir (hesaptaki bir alan, ör.
   `api.<alan>`); tarayıcıdan erişecek web uygulaması varsa `STUDIO_WEB_ORIGINS`'e kökenini yaz.
6. **Gizliler:** her biri sorulunca yapıştırılır, dosyaya yazılmaz:

   ```sh
   openssl rand -base64 48 | npx wrangler secret put TOKEN_ENCRYPTION_KEY -c wrangler.cloud.jsonc
   openssl rand -base64 48 | tee /dev/tty | npx wrangler secret put STUDIO_BOOTSTRAP_TOKEN -c wrangler.cloud.jsonc
   ```

   `TOKEN_ENCRYPTION_KEY`'in bir kopyasını çevrimdışı sakla (kaybolursa kasadaki sosyal hesap token'ları çözülemez).
   `META_APP_ID` / `META_APP_SECRET` isteğe bağlıdır: bulutta bağlama, Mac'in Anahtar Zinciri'ndeki App Secret'ı
   akışla birlikte gönderir (akış bitince silinir); bu ikisi yalnızca istemci secret göndermeyecekse gerekir. Geri alma:
   `npx wrangler secret delete <AD> -c wrangler.cloud.jsonc`.
   **Hesap bağlama dönüşü:** Meta uygulamasında Facebook Girişi → Ayarlar → Geçerli OAuth Yönlendirme URI'leri'ne
   `https://<api-adresi>/api/oauth/meta/callback`, LinkedIn uygulamasında Auth → Authorized redirect URLs'e
   `https://<api-adresi>/api/oauth/linkedin/callback` eklenir (localhost adresleri yerel kip için kalabilir).
7. **Göçler (uzak D1):** `npx wrangler d1 migrations apply DB --remote -c wrangler.cloud.jsonc` (her göç bir kez,
   sırayla; `d1_migrations` tablosu izler). Geri alma: D1 Time Travel ile önceki ana dönmek
   (`npx wrangler d1 time-travel restore studio --timestamp <ISO>`), göçlerin geri alma betiği yoktur.
8. **Dağıtım:** `npx wrangler deploy -c wrangler.cloud.jsonc` (Worker'ı ve `Hub` Durable Object'ini kurar, alan
   adını bağlar). Geri alma: `npx wrangler rollback -c wrangler.cloud.jsonc` (önceki sürüm) ya da
   `npx wrangler delete -c wrangler.cloud.jsonc` (Worker tamamen kalkar; D1 ve R2 kalır).
9. **İlk sahip (bootstrap):**

   ```sh
   curl -s https://<api-adresi>/api/auth/bootstrap -H 'content-type: application/json' -d '{
     "bootstrapToken": "<6. adımdaki STUDIO_BOOTSTRAP_TOKEN>",
     "email": "<e-posta>", "name": "<ad>", "password": "<en az 8 karakter>",
     "deviceName": "Kurulum", "platform": "macos" }'
   ```

   Yanıttaki `token` (`sus_…`) sahip oturumudur. Sahip oluştuktan sonra bu uç her zaman 409 döner; istenirse
   `npx wrangler secret delete STUDIO_BOOTSTRAP_TOKEN -c wrangler.cloud.jsonc`.
10. **Worker token'ları:** sahip oturumuyla (parola son 10 dakikada doğrulanmış olmalı) her worker için
    `POST /api/workers/tokens {"name":"Mac"}` / `{"name":"Bulut worker"}`; dönen `swt_…` yalnızca bir kez görünür,
    worker'ın ortamına konur. İptal: `DELETE /api/workers/tokens/{id}`.

Kontrol: `curl -s https://<api-adresi>/api/health` → `"mode":"cloud"`. Tip denetimi iki yapılandırmayı da doğrular
(`pnpm --filter @studio/api typecheck`: `worker-configuration.d.ts` ve `worker-configuration.cloud.d.ts`;
yapılandırma değişince `pnpm --filter @studio/api cf-typegen`).

## Google hesap dizini (Google ile giriş, kodsuz eşleşme)

Sahip, kardeşi ve kuzenleri kendi Studio'larını kendi bilgisayarlarında çalıştırır; verileri birbirine
bağlı değildir. Bulut (bu API, `STUDIO_MODE=cloud`) yalnızca bir **dizin** tutar: Google hesabı (sub,
e-posta, ad, fotoğraf adresi) ve o hesabın bilgisayarları (ad, platform, LAN adresleri / portu, tünel
adresi, son görülme). İçerik buluta gitmez. Yerel kipte bu yolların hepsi 404'tür
(`src/routes/directory.ts`, sözleşme `packages/contract/src/directory.ts`, göç `0160_account_directory`).

**Yollar** (hepsi `/api` dışında; `/api/*` erişim denetimine girmez, kendi oturumuna bakar):

| Yol                                          | Kim               | Ne                                                                                                   |
| -------------------------------------------- | ----------------- | ---------------------------------------------------------------------------------------------------- |
| `GET /auth/google/start`                     | herkese açık      | Masaüstü: `redirect_uri=http://127.0.0.1:<port>/studio-auth`, `state`, PKCE → Google'a 302           |
| `GET /auth/google/callback`                  | herkese açık      | Google dönüşü: kod değişimi (secret), id_token denetimi → uygulamaya tek kullanımlık `sdx_` kod      |
| `POST /auth/google/exchange`                 | herkese açık      | `sdx_` kod + PKCE doğrulayıcı + install id → bilgisayar oturumu (`sds_`) + kayıt + bilet anahtarları |
| `POST /auth/google/id-token`                 | herkese açık      | iPhone: iOS istemcisinin id_token'ı (`aud` = iOS client) → telefon oturumu (`sds_`)                  |
| `GET /directory/me`                          | `sds_`            | Hesap                                                                                                |
| `POST /directory/sign-out`                   | `sds_`            | Oturumu kapatır; bilgisayar oturumuysa bilgisayarı (ve tünelini) dizinden siler                      |
| `GET /directory/computers`                   | `sds_`            | Yalnızca bu hesabın bilgisayarları                                                                   |
| `PUT /directory/computers/self`              | bilgisayar `sds_` | Kalp atışı: yollar, ad; güncel bilet anahtarları döner                                               |
| `POST /directory/computers/self/tunnel`      | bilgisayar `sds_` | Bilgisayarın kendi adlandırılmış tüneli + DNS (Cloudflare API); `token` yalnız bu yanıtta            |
| `DELETE /directory/computers/{id}`           | `sds_`            | Hesabın bir bilgisayarını kaldırır                                                                   |
| `POST /directory/computers/{id}/pair-ticket` | telefon `sds_`    | O bilgisayar için 2 dakikalık ES256 eşleşme bileti                                                   |

Bilgisayarın kendi API'sinde (yerel kip): `PUT` / `DELETE /api/pairing/directory` (yalnız Mac'in kendisi,
sahip sırrıyla; bağlı hesap + bilgisayar + **yalnızca açık** anahtarlar, `app_meta.directory_link`) ve
herkese açık `POST /api/pairing/ticket` (bilet çevrimdışı doğrulanır; `aud` = bu bilgisayar, `sub` = bağlı
hesap, süre ≤ 5 dk, `jti` tek kullanımlık `pairing_ticket_uses`; başarısızlık hız sınırlı). Başka hesaba
bağlanma ya da çıkış, o hesapla eşleşmiş telefonları (`devices.directory_account_id`) iptal eder.

**Güvenlik modeli:** Google client secret yalnızca Worker gizlisidir; masaüstü uygulaması onu hiç görmez.
Masaüstü dönüşü loopback'tir (RFC 8252; macOS ve Windows'ta aynı, işletim sistemine şema kaydı yok) ve
dönen kod uygulamanın PKCE doğrulayıcısı olmadan işe yaramaz; bulut Google'la kendi `state` + PKCE +
`nonce`'unu kullanır. id_token'da imza (Google JWKS, RS256), `iss`, `aud`, `exp`, `iat`, `email_verified`
(ve masaüstünde `nonce`) denetlenir. Giriş `DIRECTORY_ALLOWED_EMAILS` listesiyle sınırlıdır (boşsa kimse
giremez; `*@alan` desteklenir). Bilgisayarı tanıtan install id rastgeledir, dizinde yalnızca özeti durur.
Telefon bir bilgisayarı ancak kendi hesabının listesinde görür ve bileti yalnızca o bilgisayar kabul eder;
başka hesabın bilgisayarı "yok" gibi görünür (404).

**Yönetilen tüneller:** Elle kurulmuş bir tünel (adres ya da token) varsa masaüstü dokunmaz (sahibin
`studio.burakkoc.net`'i böyle kalır). Yoksa dizin `studio-<rastgele>.<DIRECTORY_TUNNEL_ZONE>` adlı,
`config_src: local` bir tünel ve proxy'li CNAME açar (tek etiket: Universal SSL yalnızca `*.alan`ı
kapsar); token'ı saklamaz, her istekte Cloudflare'dan yeniden alır. Hesap başına en fazla 5 bilgisayar,
toplamda `DIRECTORY_MAX_TUNNELS` (varsayılan 10) tünel. Cloudflare API token'ının izinleri:
**Account › Cloudflare Tunnel › Edit** ve **Zone › DNS › Edit** (yalnız `DIRECTORY_TUNNEL_ZONE` bölgesi).
`CLOUDFLARE_API_TOKEN` yoksa bu uç 409 döner ve eşleşme yalnızca aynı Wi-Fi'de çalışır.

### Canlıya alma (sahibi yapar; sıra önemli)

`apps/api` klasöründe:

```sh
# 1. Gizliler (dosyaya yazılmaz)
security find-generic-password -s studio-google-oauth-web-secret -w \
  | npx wrangler secret put GOOGLE_CLIENT_SECRET -c wrangler.cloud.jsonc
node scripts/directory-ticket-key.mjs | npx wrangler secret put DIRECTORY_TICKET_KEY -c wrangler.cloud.jsonc
printf '%s' 'sahip@ornek.com,kardes@ornek.com' | npx wrangler secret put DIRECTORY_ALLOWED_EMAILS -c wrangler.cloud.jsonc
# İsteğe bağlı (yönetilen tüneller): Cloudflare panelinde yukarıdaki iki izinle bir API token'ı oluştur
npx wrangler secret put CLOUDFLARE_API_TOKEN -c wrangler.cloud.jsonc
# 2. wrangler.cloud.jsonc → vars.CLOUDFLARE_ZONE_ID: burakkoc.net bölgesinin kimliği (panel → Overview)
# 3. Göç
npx wrangler d1 migrations apply DB --remote -c wrangler.cloud.jsonc
# 4. Dağıtım
npx wrangler deploy -c wrangler.cloud.jsonc
```

Anahtar döndürme: yeni anahtarı `DIRECTORY_TICKET_KEY`'e, eskisini `DIRECTORY_TICKET_KEY_PREVIOUS`'a koy;
bilgisayarlar yeni açık anahtarı ilk kalp atışında alır. Google Cloud'da web istemcisinin yetkili yönlendirme
adresi `https://studio-api.burakkoc.net/auth/google/callback` olmalı.

## Bulut API'sinden doğrudan yayın (`STUDIO_DIRECT_PUBLISH`)

Bulut kipinde zamanlanmış yayını API'nin kendisi yapabilir (`src/publisher/`); Mac'in açık olması ve ayrı bulut
yayıncı (`apps/cloud-publisher`) gerekmez. Anahtar `wrangler.cloud.jsonc` → `STUDIO_DIRECT_PUBLISH` (`"1"` açık);
yerel kipte hiçbir şey değişmez.

- **Zaman:** `Publisher` Durable Object'inin tek alarmı her zaman bir sonraki işe kurulur (zamanlamanın saati,
  Meta'yı bekleyen yayının sonraki adımı, yeniden deneme). Periyodik cron ya da yoklama yok; boş bir gün istek
  harcamaz. Zamanlama oluşturma, taşıma, iptal, "Hemen yayınla", çöpe atma, onayın geri alınması, hesabın yeniden
  bağlanması alarmı yalnızca öne çeker (`kick`); yayın alarmda olur, isteği bekletmez.
- **Tek yetkili D1:** yeni zamanlama hemen `publisher = 'api'`, `delivery = cloud`, `cloud_synced_at` dolu yazılır
  (uygulamalarda "Bulutta: Mac kapalı olsa da zamanında paylaşılır"). Hiçbir worker ucu bu zamanlamaları listelemez,
  jetonunu vermez, claim / sonuç / teslimat kabul etmez (409 `invalid_transition`, claim `reason: "cloud"`);
  `GET /api/worker/publishing/config` `apiPublishes: true` ve `cloud: null` döner, güncel worker hiçbir yayın işi
  yapmaz. Yayının kendisi aynı atomik claim (`pending → publishing`, karşılaştır-ve-yaz) ve adım başına kira
  (`publish_lease`) ile yürür: alarm iki kez çalışsa, iki örnek aynı anda koşsa ya da "Hemen yayınla" ile çakışsa da
  tek yayın.
- **Kurallar aynen:** onay kapısı (onay donmuş sürümü ve özeti kapsamalı), yayın anında ön kontrol (platform
  kuralları), hesap ve jeton (süresi dolmuş / geçersiz → yeniden bağla), gecikme sınırı (API'nin kendi saatiyle;
  alarm 2 sn erken uyanırsa da vakti gelmiş sayılır, Y-08), her adımın durumu bir sonrakinden önce yazılır ve yayın
  çağrısından önce platformla uzlaşılır (çökme sonrası çift gönderi yok). "Elle kontrol et" hatası ya da kesin bir
  hata zamanlamayı `failed` yapar; sahibi yeniden zamanlamadıkça bir daha yayınlanmaz (Y-03).
- **Sonuç hemen:** yayın günlüğü, içerik durumu, istatistik satırı ve denetim kaydı (aktör "Bulut yayın") aynı anda
  yazılır; uygulamalara `schedules` bildirimi gider, Hub ilk istatistik okumasını planlar.
- **Medya:** Instagram / Facebook dosyayı `STUDIO_PUBLIC_URL` altındaki imzalı adresten çeker:
  `/media/{zamanlama}/{bitiş}/{imza}/{dosya}` (HMAC-SHA256, anahtar `TOKEN_ENCRYPTION_KEY`'den HKDF ile ayrı amaçla
  türetilir; 1 saat geçerli, her adımdan önce yeniden imzalanır; oturum gerekmez, yalnızca o yayının hazırladığı
  dosya). Slayt görselleri platformun istediği biçime Images bağlamasıyla bir kez çevrilir (2x render → slayt
  boyutu, Instagram için JPEG ve en fazla 1440 px) ve yayın bitince bir gün sonra silinir; zaten uygun olan
  dosyanın kopyası yapılmaz. Videolar hiç belleğe alınmaz: Meta imzalı adresten R2 akışıyla (Range dahil) çeker,
  LinkedIn'e parça parça (aralıkla okunarak) gönderilir. LinkedIn carousel'i slaytlardan JPEG sayfalı bir PDF'tir.
  Yalnızca Mac'in üretebildiği bir şey eksikse (slayt render'ı, Reels videosu) zamanlama açık bir mesajla `failed`
  olur. Not: Cloudflare Access / WAF bu adreste `/media/*`'ı engellememeli (Meta oturumsuz indirir).

### Canlıya alma (sahibi yapar; sıra önemli)

1. **Mac uygulaması / worker:** `apiPublishes`'i tanıyan worker'lı sürüm (eskisi de güvenli: API ona hiçbir
   zamanlamayı vermez, yalnızca boşuna sorar).
2. **Göç:** `npx wrangler d1 migrations apply DB --remote -c wrangler.cloud.jsonc` (`0080` yalnızca boş olabilen
   sütun ekler; mevcut sürüm etkilenmez).
3. **Kapalı dağıtım:** `STUDIO_DIRECT_PUBLISH: "0"`, `STUDIO_PUBLIC_URL: "https://studio-api.burakkoc.net"` ile
   `npx wrangler deploy -c wrangler.cloud.jsonc` (`Publisher` Durable Object'i kurulur, davranış değişmez). Kontrol:
   `/api/health` `ok`; `curl -sI https://studio-api.burakkoc.net/media/x/1/x/y` → `403`.
4. **Açma:** `STUDIO_DIRECT_PUBLISH: "1"` yapıp yeniden dağıt. Hemen ardından uygulamayı aç (odakta
   `POST /api/publishing/sync` çağrılır) ya da bu ucu sahip oturumuyla bir kez çağır: yayıncı uyanır ve bekleyen eski
   zamanlamaları devralır. Bulut yayıncıda bekleyen sipariş önce orada iptal edilir (iptal edilen sipariş orada ne
   yayınlanır ne yeniden canlanır), sonra API kendi saatinde yayınlar; orada hiç olmayan bir dakika bekletilir (eski
   bir worker'ın yarım kalan gönderimi için), sonra yine bulut yayıncıya sorulur; orada yayına başlamış olan orada
   biter, API sonucunu okuyup yazar. Bulut yayıncıya ulaşılamazsa devralınan zamanlama yayınlanmaz, gecikme sınırında
   kaçmış sayılır. Kontrol: `GET /api/publishing/status` → `apiPublishes: true`; takvimde "Bulutta"; bulut yayıncıda
   `GET /v1/orders?status=scheduled` boş.
5. **Bulut yayıncı** en az bir gün daha dağıtılı kalır (izlenen siparişler bitsin); kaldırılması ayrı adımdır.

**Geri alma:** `STUDIO_DIRECT_PUBLISH: "0"` ile yeniden dağıt (`wrangler rollback` değil: önceki sürümde
`Publisher` sınıfı yok). Yeni zamanlamalar yine worker'ındır; API'nin elindeki bekleyen zamanlamalar worker'ın ilk
`due` isteğinde (en geç ~5 dk) ona geri verilir ve eskisi gibi bulut yayıncıya gönderilir (Mac açık ve bulut
yayıncı Ayarlar → Yayın'da kayıtlı olmalı). O an yayında olanları API alarmıyla bitirir. Göçün geri alınması
gerekmez.

## Buluta veri taşıma (sahibi yapar)

Mac'teki canlı veriyi (D1 veritabanı, R2 medyası) buluttaki D1 ve R2'ye taşıyan araç:
`scripts/cloud-migrate/` (bağımlılıksız Node 24, `node:sqlite`). Tek giriş noktası:

```sh
pnpm --filter @studio/api migrate:cloud -- plan                 # özet; hiçbir şey yazmaz
pnpm --filter @studio/api migrate:cloud -- export               # anlık görüntü + SQL + yükleme listesi
pnpm --filter @studio/api migrate:cloud -- apply                # KURU: ne çalıştıracağını yazar
pnpm --filter @studio/api migrate:cloud -- apply --apply        # gerçekten taşır (tekrar çalıştırılabilir)
pnpm --filter @studio/api migrate:cloud -- verify --apply       # kaynak ↔ hedef fark tablosu
pnpm --filter @studio/api migrate:cloud -- --help               # tüm seçenekler
```

**Güvenlik kuralları.** Kaynak (`~/Library/Application Support/Studio`, `--source` ile değişir) yalnızca okunur:
SQLite dosyaları salt okunur açılır ve `VACUUM INTO` ile tutarlı bir anlık görüntüye kopyalanır (WAL dahil; açılamazsa
dosyalar kopyalanıp kopyadan alınır), R2 blob dosyaları yalnızca okunur. Hedefe dokunan her komut `--apply` ister;
`--apply` yokken komutlar yalnızca yazdırılır. Araç sır okumaz, yazdırmaz, taşımaz. Çıktılar `--out` klasöründedir
(varsayılan `~/Studio-bulut-tasima`): `snapshot/` (anlık görüntü ve taşınacak verinin çalışma kopyası), `d1/files/*.sql`
ve `d1/manifest.json`, `r2/manifest.json`, ilerleme dosyaları ve elle çalıştırma betikleri `apply-d1.sh`, `apply-r2.sh`.

**Akış.**

1. Studio'yu kapatın ve taşıma bitene kadar açmayın (araç `host.lock` görürse uyarır). Kuyrukta / çalışan iş ya da
   sohbet turu varsa önce bitmelerini bekleyin: `export` bunlar varken durur (`--allow-active-work` ile geçilir; bu işler
   taşınmaz, onlara bağlanan alanlar boşaltılır).
2. "Buluta dağıtım" 1–8. adımları: D1, R2, gizliler, **göçler** (`d1 migrations apply --remote`), dağıtım. Mac'teki Studio
   ile buluta dağıtılan kod aynı sürümde olmalı: `apply` önce hedefin `d1_migrations` listesini kaynağınkiyle
   karşılaştırır, farklıysa hiçbir şey yazmadan durur. Araç şema kurmaz, yalnızca veri taşır.
3. `TOKEN_ENCRYPTION_KEY`: bulutta Mac'tekiyle **aynı** anahtar olmalı (aşağıda). 6. adımdaki `openssl rand` yeni bir
   anahtar üretir; taşıma yapılacaksa onun yerine Mac'in anahtarını koyun.
4. `plan` → `export` → `apply` (kuru) → `apply --apply` → `verify --apply`. İstenirse önce yerel bir prova:
   `--rehearse <klasör>` aynı komutları `--local --persist-to <klasör>` ile yerel bir Miniflare hedefine çalıştırır
   (önce `npx wrangler d1 migrations apply DB --local --persist-to <klasör> -c wrangler.cloud.jsonc`).
5. Bootstrap (9. adım) taşımadan önce ya da sonra yapılabilir; hesaplar taşınmaz (`--include-users` ile taşınırsa yerel
   sahip hesabı buluta gelir ve bootstrap 409 döner, yerel parola ile girilir).

**Neler taşınır.** Markalar, profiller, kit referansları, ürünler, skill'ler, içerikler, sürümler, slaytlar, belgeler,
şablonlar, kontrol çalışmaları, planlar, sohbetler, mesajlar ve akış olayları (`conversation_events`), varlıklar ve
analizleri, sosyal hesaplar ve şifreli token'ları, zamanlamalar ve yayın günlükleri, istatistikler, yorumlar, onay
istekleri, AI kullanım kayıtları, ayarları ve şifreli anahtarları, bulut yayıncı ayarı, denetim kaydı, kiracı.
`jobs` yalnızca biten (`succeeded` / `failed` / `cancelled`) işlerle taşınır. Bu araç yazıldığında bilinmeyen bir tablo
güvenli taraf olarak taşınır ve `plan`'da `[!]` ile işaretlenir.

**Neler taşınmaz.** `devices`, `pairing_codes`, `pairing_failures` (bulutta eşleştirme yok), `host_settings_changes`
(Mac ayar köprüsü), `rate_limits`, `user_sessions`, `worker_tokens` (bulutta yeniden oluşur), `users`, `user_brands`,
`user_invites` (bulutta bootstrap; `--include-users` ile taşınır). `app_meta` anahtar anahtar: `special_days.overrides`
taşınır, `mac_routes` ve `host_settings_state` taşınmaz, bilinmeyen anahtarlar taşınır ve işaretlenir. Taşınmayan bir
satıra işaret eden alan şemadaki gibi düzeltilir (boş olabilen alan NULL, zorunluysa satır taşınmaz) ve `plan` her
düzeltmeyi sayısıyla gösterir. Kaynakta zaten yetim olan zorunlu bağlantılar `--fix-orphans` ister.

**Durable Object (Hub).** Taşınmaz: Hub yalnızca geçici durum tutar (worker'ın son görülme zamanı, Claude giriş
durumu, kiralama alarmı). İşler ve sohbet akışı D1'dedir ve taşınır; bulutta Hub boş başlar, worker bağlanınca dolar.

**D1 dosyaları.** Tablolar yabancı anahtar sırasıyla; döngüler (`contents` ↔ `content_versions`, `messages` ↔
`agent_runs`, kendine işaret eden `contents.source_content_id`) boş olabilen sütunlarda kırılır: bu sütunlar önce NULL
yazılır, tüm tablolardan sonra `UPDATE` ile doldurulur (CHECK ile bağlı sütunlar birlikte, ör. `approved_version_id` +
`approved_hash`). Böylece taşıma D1'in yabancı anahtar ertelemesine ya da dosyanın tek işlem olmasına dayanmaz.
Her satır `INSERT … ON CONFLICT (birincil anahtar) DO UPDATE` ile yazılır (asla `REPLACE`: silip kaskad çalıştırırdı):
dosyalar tekrar tekrar ya da yarıdan çalıştırılabilir. İfade başına en fazla `--statement-bytes` (varsayılan 90 000;
D1 sınırı 100 KB), dosya başına `--chunk-bytes` (varsayılan 2 MB). Tek ifadeye sığmayan satır (uzun slayt HTML'i) büyük
metin / blob hücreleri boş eklenip parça parça `col = col || …` ile tamamlanır. D1'in 2 MB satır sınırını aşan satır
varsa `plan` gösterir, `export` durur. `apply` her dosyadan sonra `d1/progress.json`'a yazar; durursa aynı komut
kaldığı dosyadan sürer (`export` yenilenirse baştan; yine güvenli).

**R2.** Miniflare deposundaki her nesne (`brands/{brandId}/assets/…`, `brands/{id}/kit.json`, `thumbs/…`) içerik türü ve
diğer HTTP meta verisiyle yüklenir; çok parçalı yüklenmiş nesneler tek dosya olarak. İki yol:
`wrangler r2 object put --remote` (varsayılan; nesne başına bir süreç, yavaş; özel meta veri `assetId` / `brandId`
taşınamaz, kod okumuyor) ya da R2 API anahtarıyla S3 API'si (çok daha hızlı, özel meta veriyi de taşır):
`R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` ortam değişkenleri verilince kendiliğinden (`--r2-mode`).
Yüklenen nesneler `r2/progress.json`'a yazılır, tekrar çalıştırmada atlanır (S3 yolunda boyut + MD5 eşleşeni de).
Küçük resimler bulutta yeniden üretilebilir: `--skip-thumbnails` (Images dönüşümü ücretlidir; varsayılan taşımak).

**Zamanlanmış postlar ve bulut yayıncı.** Bugün zamanlanmış postları `apps/cloud-publisher` (`social.burakkoc.net`)
yayımlar; siparişler orada zamanlama kimliğiyle durur, D1'deki satırlar `delivery = 'cloud'` ve `cloud_synced_at`
doludur. Taşıma bu satırları (ve `publishing_settings`'i) kimlikleri değişmeden aynen taşır; taşımadan sonra bulut API'ye
bağlanan worker aynı siparişleri izlemeye ve sonuçlarını raporlamaya devam eder. `plan` bekleyen zamanlama ve bulut
siparişi sayısını D1'e göre gösterir (bulut yayıncının kendisine sorulmaz). Taşıma sürerken Mac kapalı olduğundan
eşitleme durur; bulut yayıncı kendi takvimiyle yayımlamaya devam eder, sonuçlar worker bağlanınca gelir.

**Şifreli alanlar ve `TOKEN_ENCRYPTION_KEY`.** Sosyal hesap token'ları, AI anahtarları ve bulut yayıncı token'ı kasada
AES-256-GCM ile, satıra bağlı ek veriyle şifrelidir (`src/lib/token-vault.ts`). Araç şifreyi çözmez; satırlar bayt bayt
taşınır. Bulutta **aynı** `TOKEN_ENCRYPTION_KEY` kurulmazsa token'lar çözülemez ve hesapların yeniden bağlanması
gerekir. Anahtar Mac'te `~/Library/Application Support/Studio/host-secrets.json` içinde macOS Anahtar Zinciri
(Electron safeStorage) ile şifreli durur; dışarı almanın yolu Studio yedeğidir (zip içindeki `Studio-yedek/secrets.json`,
`vaultKey` alanı). Ekrana yazdırmadan buluta koymak için:

```sh
unzip -p <yedek.zip> 'Studio-yedek/secrets.json' \
  | node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0, "utf8")).vaultKey)' \
  | npx wrangler secret put TOKEN_ENCRYPTION_KEY -c wrangler.cloud.jsonc
```

Eski anahtar sürümündeki kasa satırları (`key_version = 1`, P3 öncesi) bulutta hiç çözülemez; `plan` sayar. Önce
Studio'yu Mac'te bir kez açın (yayın durumu okunurken yeniden şifrelenir), sonra `export`.

**Doğrulama (`verify --apply`).** Kaynak olarak `export` anındaki çalışma kopyası alınır (sonradan değişen canlı veri
değil). D1: her taşınan tablo için satır sayısı ve satırların sıradan bağımsız özeti (SHA-256), farklıysa eksik / farklı /
yalnızca hedefte olan ilk anahtarlar. Hedef sayfa sayfa `d1 execute --json --command` ile okunur. R2: S3 yolunda
listeleme + nesne başına HEAD (boyut, MD5, içerik türü, özel meta veri); wrangler yolunda her nesne indirilip SHA-256
özetlenir (içerik türü wrangler ile okunamaz). Fark varsa çıkış kodu 1.

**Geri dönüş.** Araç kaynağı hiç değiştirmez: taşıma başarısız olursa ya da vazgeçilirse Mac'te Studio'yu açmak yeter,
yerel kip olduğu gibi çalışır (hiçbir şey değişmedi). Hedefi boşaltmak isteğe bağlıdır ve açık onay ister:
`reset --apply --yes-delete-remote-data` (taşınan tabloları boşaltır, `tenants` hariç; `app_meta`'da yalnızca taşınan
anahtarlar; R2'de yalnızca taşıma listesindeki nesneler). Daha eski bir ana dönmek için D1 Time Travel.

**İlk gerçek çalıştırmada bakılacaklar.** `plan` çıktısındaki uyarılar ve `[!]` işaretleri; `apply` öncesi kuru çıktıdaki
komutlar; ilk SQL dosyasından sonra `verify --apply --only d1`; R2 için önce `--rehearse` ile yerel prova ya da birkaç
nesneyle S3 yolunun denenmesi. Testler: `pnpm --filter @studio/api test:migrate` (geçici klasörlerde sahte veriyle; gerçek
uzak çağrı yok, wrangler yerine sahte çalıştırıcı).

## Veriyi Mac'e geri alma (sahibi yapar)

Buluttaki D1 ve R2'yi Mac'in yerel D1 / R2'sine (wrangler dev'in Miniflare klasörü,
`~/Library/Application Support/Studio/api/state`) indiren ters araç: `scripts/cloud-migrate/local-cli.mjs`. Bulut yalnızca
okunur (SELECT, R2 listeleme / GET). Mac'in canlı klasörüne yalnızca `apply --apply --target live` yazar, o da önce
D1 ve R2 klasörlerinin yedeğini alıp doğruladıktan sonra ve Studio kapalıyken (`host.lock` yokken).

```sh
pnpm --filter @studio/api migrate:local -- plan                       # sayılar, alınmayanlar, kasa denetimi
pnpm --filter @studio/api migrate:local -- export                     # ~/Studio-yerele-alma: bulut kopyası + medya
pnpm --filter @studio/api migrate:local -- apply --apply              # prova klasörüne (<out>/prova)
pnpm --filter @studio/api migrate:local -- verify --vault-keychain    # prova ↔ bulut, medya, kasa evet/hayır
```

- **Şema:** hedef `wrangler d1 migrations apply studio --local --persist-to <klasör> -c wrangler.jsonc` ile en son göçe
  gelir (Mac'in kendi yapılandırması: D1 dosya adı Studio'nunkiyle aynı). Bulutun göç kümesi bu kodunkiyle aynı değilse
  export durur.
- **Veri:** tablo tablo, birincil anahtar sırasıyla sayfa sayfa `SELECT quote(…)` (SQLite'ın kendi değişmezleri: tür ve
  bayt kaybı yok, şifreli sütunlar bayt bayt). Alınmayanlar: `user_sessions`, `worker_tokens`, `oauth_flows`,
  `rate_limits` ve Mac'in kendi eşleme tabloları (`devices`, `pairing_*`, `host_settings_changes`). `users` ve
  `user_brands` alınır. `jobs`: yalnızca biten işler (Mac'teki eski kuyruk silinir); `app_meta`: `mac_routes` ve
  `host_settings_state` Mac'te kalır. Alınan her tablo **aynalanır**: Mac'teki satırlar silinip buluttakiler yazılır, tek
  işlemde. Alınmayan bir satıra bağlantı (ör. kuyruktaki iş) şemanın dediği gibi NULL yapılır ya da satır bırakılır;
  sayılır ve `verify` bunları "bilinçli fark" olarak ayırır.
- **Medya:** `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` varsa S3 listeleme + GET (her şey, `thumbs/`
  dahil; `--skip-thumbnails`). Yoksa anahtarlar D1'den (her varlık dosyası + marka kitleri) ve `wrangler r2 object get
  --remote`; küçük resimler ve yayın kopyaları Mac'te yeniden üretilir. Mac'in medya önbelleği
  (`desktop/media-cache`) özeti tutan dosyalar için hızlandırıcıdır; esas R2'dir. Mac'e `wrangler r2 object put --local`
  ile tek tek yazılır (aynı MD5'li olan atlanır). wrangler özel meta veriyi (`assetId`, `brandId`) yazamaz; uygulama
  bunları okumuyor. `--limit <n>`: prova için eşit aralıklı örneklem.
- **Kasa denetimi:** bir `social_account_tokens` satırı Mac'in kasa anahtarıyla açılıyor mu: yalnızca EVET / HAYIR.
  Anahtar sırası: `TOKEN_ENCRYPTION_KEY` ortam değişkeni, `vault-key` dosyası, `host-secrets.json` (Electron safeStorage;
  `--vault-keychain` ile Anahtar Zinciri'nden "Studio Safe Storage" okunur, macOS izin sorar). Anahtar ve token hiç
  yazdırılmaz. HAYIR ise bulutun anahtarı farklıdır: hesaplar Mac'te yeniden bağlanır.
- **Canlı geçiş:** Studio'dan çıkın → `export` → `apply --apply --target live` (yedek `<out>/yedek-<zaman>`, geri dönüş
  komutu çıktıda) → `verify --target live --vault-keychain`. Export ile apply arasında bulut değişirse verify farkı
  "bulutla FARKLI, kopyayla aynı" diye gösterir: export'u yenileyin.
- Testler `test:migrate` içinde (`test/local.test.mjs`, sahte wrangler / S3; gerçek uzak çağrı yok).

## Test

```sh
pnpm --filter @studio/api test
```

`test` ayrıca taşıma aracının Node testlerini (`test:migrate`, `scripts/cloud-migrate/test/`) çalıştırır.
İki Vitest projesi vardır (`vitest.config.ts`): `local` (bugünkü kip; `test/*.test.ts`) ve `cloud`
(`STUDIO_MODE=cloud`, bootstrap anahtarı, web kökenleri, dakikada 60 istek; `test/cloud/*.test.ts`: `local` kimliğin
reddi, kapalı Mac uçları, bootstrap, step-up, worker token'ları, hız sınırı, CORS). Bulut projesinde `WORKER_TOKEN`
ve `STUDIO_OWNER_SECRET` bilerek tanımlıdır: bulut kipi ikisini de yok saymalıdır. Tek proje:
`pnpm --filter @studio/api test --project cloud`.

Testler `@cloudflare/vitest-plugin` ile workerd içinde koşar. `test/apply-migrations.ts` her çalıştırmada tüm migration'ları
test D1'ine uygular; R2 ve Durable Object da yerelde taklit edilir. Testlerde `WORKER_TOKEN` değeri `vitest.config.ts` içinde verilir. Testlerin soketi olmadığı için istekler `test/helpers.ts` → `localFetch` ile `CF-Connecting-IP: 127.0.0.1` ve sahip anahtarını (`STUDIO_OWNER_SECRET`, `vitest.config.ts`) taşır (Mac'in kendisi gibi); `access.test.ts` yabancı Origin, eksik anahtar ve yanlış Host durumlarını dener.
Dosyalar: `api.test.ts` (sağlık, OpenAPI, şema, hub), `devices` (erişim matrisi: yerel, geçitten sahte 127.0.0.1, adres yok, worker anahtarı, cihaz anahtarı, iptal edilmiş anahtar, WebSocket; eşleştirme: mutlu yol, süresi dolmuş/tekrar kullanılan/yerine yenisi gelen kod, adres başına ve toplam hız sınırı, yalnızca hash saklanması), `brands`, `brand-profiles`, `assets`, `contents` (onay hash kuralı dahil),
`jobs-schedules`, `hub` (yetkilendirme, bağlanınca dağıtım, öncelik/FIFO/kapasite, kiralama dolması ve yeniden kuyruk,
en fazla deneme, heartbeat, tekrarlanan mesajlar, iptal, kopukken üretilen sonuç, Hub yeniden başlaması ve tahliye,
düzgün kapanış, canlı akış), `chat` (tam akış: mesaj → tur + iş → worker deltaları ve plan → istemci akışı
sırayla → kabul → içerikler → üretim işleri; tek etkin tur, tur ortasında iptal, yinelenen/boşluklu delta,
iptalden sonra yazma, yanlış marka eki, eşzamanlı mesaj, `after` ile devam ve Hub yeniden başlaması, soru cevabı,
plan düzenleme/ret/geçersizleşme, iş kaybında tur durumu, worker token'ı), `aliases` (ayırma sırası, yeniden
adlandırmadan sonra adın tekrar verilmemesi, istenen ad çakışmaları, eşzamanlı gönderim ve yeniden adlandırma,
mention ayrıştırma, worker bağlamı ve akış).

Elle deneme (API'yi uygulamasız çalıştırırken: `pnpm --filter @studio/api dev`, `.dev.vars` içinde
`STUDIO_OWNER_SECRET`; çalışan Studio'nun API'sine değil):

```sh
O="X-Studio-Owner: <STUDIO_OWNER_SECRET>"
B=$(curl -s -X POST 127.0.0.1:8787/api/brands -H "$O" -H 'content-type: application/json' -d '{"name":"Deneme"}' | jq -r .id)
C=$(curl -s -X POST 127.0.0.1:8787/api/contents -H "$O" -H 'content-type: application/json' \
  -d "{\"brandId\":\"$B\",\"type\":\"post\",\"title\":\"İlk post\",\"targetPlatforms\":[\"instagram\"]}" | jq -r .id)
H=$(curl -s -X POST 127.0.0.1:8787/api/contents/$C/versions -H "$O" -H 'content-type: application/json' \
  -d '{"origin":"generated","slides":[{"html":"<html></html>","width":1080,"height":1350}]}' | jq -r .contentHash)
curl -s -X POST 127.0.0.1:8787/api/contents/$C/approve -H "$O" -H 'content-type: application/json' -d "{\"hash\":\"$H\"}"
```
