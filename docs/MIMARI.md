# Studio mimarisi (tek sayfa)

Studio tek kişilik bir sosyal medya içerik stüdyosudur. Her şey sahibin Mac'inde çalışır: veri,
yapay zekâ üretimi, render ve (Mac açıksa) yayın. Bulutta yalnızca isteğe bağlı **bulut yayıncı**
vardır; Mac uyurken zamanı gelen postları o paylaşır. iPhone uygulaması Mac'e yerel ağdan, evin
dışındaysa Cloudflare Tunnel üzerinden bağlanır.

```
 iPhone (StudioIOS, UIKit)
   │  yerel ağ: Bonjour _studio._tcp → :8791      ev dışı: https://<tünel adresi>
   ▼                                               │ (cloudflared → :8791)
┌──────────────────────────── Mac: Studio.app (Electron) ─────────────────────────────┐
│ ana süreç: pencereler, studio:// protokolü, sahip anahtarı, ayarlar, yedek, bildirim │
│   ├─ API         wrangler dev / workerd   127.0.0.1:8790   D1 · R2 · Hub (DO)          │
│   ├─ LAN geçidi  lan-gateway.mjs          0.0.0.0:8791 → 127.0.0.1:8790              │
│   ├─ worker      Node                     Hub'a WebSocket (WORKER_TOKEN)              │
│   ├─ tuval çalıştırıcısı (gizli pencere)  Hub'a ayrı bağlantı, yalnızca canvas.* işleri│
│   └─ cloudflared (uzaktan erişim açıksa)                                             │
└───────────────────────────────────────────────┬──────────────────────────────────────┘
                                                │ yayın siparişi (isteğe bağlı)
                                                ▼
                        bulut yayıncı (Cloudflare Worker + Durable Object + R2)
                                                │
                                                ▼
                               Instagram · Facebook · LinkedIn
```

## Süreçler

| Süreç               | Kod                                                                          | Ne yapar                                                                                                                                                                                                        |
| ------------------- | ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Masaüstü uygulaması | `apps/desktop` (Electron + React)                                            | Arayüz; sunucuyu başlatır, gözetir, çökeni geri çekilmeyle yeniden başlatır, kapanışta durdurur (`src/main/host/`).                                                                                             |
| API                 | `apps/api` (Hono, Cloudflare Workers çalışma zamanı, yerelde `wrangler dev`) | Tüm veri ve iş akışı. D1 (SQLite), R2 (medya), `Hub` Durable Object (iş kuyruğu dağıtımı, canlı akışlar).                                                                                                       |
| LAN geçidi          | `apps/api/scripts/lan-gateway.mjs`                                           | Telefonların ve tünelin tek girişi. Gerçek istemci adresini yazar, `X-Studio-Gateway: 1` ekler; geçitten gelen istek asla "yerel" sayılmaz.                                                                     |
| Worker              | `apps/worker` (Node)                                                         | Üretim işlerini çalıştırır: sohbet ajanı (Claude Code, Gemini, Codex, OpenAI, Antigravity), içerik üretimi, Chromium ile render, Reels (ffmpeg, whisper, seslendirme), görsel üretimi, kontroller, yerel yayın. |
| Tuval çalıştırıcısı | `apps/desktop/src/main/canvas/` + `src/renderer/canvas-runner.ts`            | Gizli bir Electron penceresinde Wecra motoru; `canvas.read` / `canvas.apply` işlerini alır (yapay zekâ tuval belgesini Wecra'nın kendi tasarım işlemleriyle düzenler). İlk işte açılır, boşta kapanır.          |
| cloudflared         | Homebrew                                                                     | Yalnızca Ayarlar → Gelişmiş → Uzaktan erişim açıksa; tünel adresi ve anahtarı orada girilir (varsayılan adres yoktur).                                                                                          |
| MCP sunucusu        | `apps/mcp` (Node, stdio)                                                     | Claude Code ve diğer ajanlar için: yerel API'yi sahip anahtarıyla, yalnızca loopback üzerinden kullanır; tehlikeli işlemler `confirm: true` ister. Ayrıntı: [apps/mcp/README.md](../apps/mcp/README.md).        |
| Bulut yayıncı       | `apps/cloud-publisher`                                                       | Mac'in gönderdiği yayın siparişlerini zamanında paylaşır. Ayrıntı: [apps/cloud-publisher/README.md](../apps/cloud-publisher/README.md).                                                                         |

Geliştirmede alt süreçler depodan (`tsx`, `wrangler dev` kaynak dosyalardan), paketlenmiş
Studio.app'te uygulamanın içindeki derlenmiş kopyalardan çalışır: [PACKAGING.md](PACKAGING.md).

## Portlar

| Port | Ne                                                                                             |
| ---- | ---------------------------------------------------------------------------------------------- |
| 8790 | API, yalnızca `127.0.0.1` (doluysa boş bir port seçilir; `host.json`'a yazılır)                |
| 8791 | LAN geçidi, `0.0.0.0` (Ayarlar'dan kapatılabilir)                                              |
| 8793 | Meta / LinkedIn hesap bağlama dönüşü (`http://localhost:8793/...`), yalnızca bağlama sırasında |
| 5183 | Geliştirmede arayüzün Vite sunucusu (`pnpm dev`); paket `studio://app` kullanır                |
| 8787 | Yalnızca API'yi elle çalıştırırken (`pnpm --filter @studio/api dev`)                           |

## Veri nerede

Hepsi `~/Library/Application Support/Studio` altında (geliştirme ve paket aynı klasörü kullanır):

| Yol                                              | İçerik                                                                                             |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| `api/state/v3/`                                  | D1 veritabanı, R2 medya dosyaları, Durable Object durumu (`wrangler --persist-to`)                 |
| `backups/`                                       | Göçten önce otomatik veritabanı kopyası; Ayarlar → Gelişmiş → Yedekle / Geri yükle                 |
| `worker/`                                        | Worker'ın çalışma klasörü (sohbet oturumları, önbellek)                                            |
| `logs/`                                          | Her sürecin logu, `desktop.log`, `crashes/` (yalnızca yerel)                                       |
| `host-secrets.json`                              | `WORKER_TOKEN` ve token kasası anahtarı (`TOKEN_ENCRYPTION_KEY`), Electron safeStorage ile şifreli |
| `owner-secret`                                   | Sahip anahtarı (0600)                                                                              |
| `desktop-secrets.json`                           | Meta App Secret, LinkedIn Client Secret, tünel anahtarı (safeStorage ile şifreli)                  |
| `worker-env.json`                                | Worker anahtarları (ElevenLabs vb.), safeStorage ile şifreli                                       |
| `desktop-settings.json`, `desktop-accounts.json` | Ayarlar; Meta App ID ve LinkedIn Client ID                                                         |
| `host.json`, `host.lock`, `instance-id`          | Çalışan sunucunun portları ve sahibi; tek sunucu kilidi; bu Mac'in kimliği                         |
| `browsers/`, `runtime/`, `drafts/`               | İndirilen Chromium, paketin wrangler dosyaları, tuval taslak yedekleri                             |
| `output-folder.json`                             | Çıktı klasörünün defteri: neyin nereye yazıldığı, bekleyenler, eşitleme jetonu                     |

Sosyal hesap token'ları API'nin D1'inde, AES-256-GCM ile şifreli (token kasası) durur. iPhone'un
cihaz anahtarı telefonun Anahtar Zinciri'ndedir.

## Kimlik doğrulama

API'nin tek giriş noktası `apps/api/src/middleware/access.ts`. Dört kimlik vardır:

- **local** (sahip): yalnızca masaüstü uygulaması. Beş koşulun hepsi gerekir: geçit işareti yok,
  istemci adresi loopback, `Host` `127.0.0.1` / `localhost` / `[::1]`, `Origin` varsa `studio://app`
  ya da loopback, ve `X-Studio-Owner` başlığı `STUDIO_OWNER_SECRET`'e eşit. Anahtarı ana süreç üretir
  ve yalnızca ana süreç ekler (sayfaların isteklerine de); tarayıcıdaki bir web sayfası bu yüzden
  Studio'yu kullanamaz.
- **worker**: `Authorization: Bearer <WORKER_TOKEN>`. Worker ve tuval çalıştırıcısı; Hub ve
  `/api/worker/*` uçları bunu ister. Ayrıca worker'a özel, iptal edilebilir token'lar (`swt_…`,
  `POST /api/workers/tokens`; bulut kipinde yalnızca bunlar geçerlidir).
- **device**: eşleşmiş iPhone, `Authorization: Bearer <cihaz anahtarı>`. Eşleştirme Mac'te QR kodu
  ya da 6 haneli kodla yapılır; sunucu anahtarın yalnızca SHA-256'sını tutar. İptal edilen cihazın
  açık akışları anında kapanır. Cihaz yönetimi ve bazı kararlar (ör. Claude sınırı) yalnızca `local`.

- **user** (paket 1.1, hesaplar): `Authorization: Bearer sus_…`. Hesabı Mac (ya da eşli iPhone) açar
  (`POST /api/users`, rol `member` / `client`; `owner` rolünü yalnızca Mac açar ve yönetir), dönen tek
  kullanımlık davet (`sui_…`, 72 saat) uygulama bağlantısıyla iletilir; kabul edilince parola kurulur ve
  oturum açılır. Oturum 30 gün, kayan; sunucu token'ın yalnızca SHA-256'sını, parolanın PBKDF2'sini tutar.
  **Sahip oturumu (paket 1.3):** `owner` rolündeki oturum eşli cihazın yaptığı her şeyi yapar (veri
  uçları, `requireOwner` ayarları); Mac'e özel işler (`requireLocal`: eşleştirme kodu, OAuth bitirme, token
  koyma, bulut yayıncı, sahip hesaplarını yönetme) yine yalnızca `local`. API buluta taşındığında sahibin Mac
  ve iPhone uygulamaları buna girer. **Kiracı kuralı:** `tenant_id` yalnızca `brands` ve `users`'ta var;
  her tabloya kiracı süzmesi gelene kadar varsayılan kiracı (`DEFAULT_TENANT_ID`) dışındaki bir oturum,
  sahip olsa da, hiçbir veri ucuna ulaşamaz (403).
  **Varsayılan ret:** marka kapsamı (paket 1.2) gelene kadar `member` ve `client` oturumları yalnızca
  `/api/auth/*` ve `/api/health`'e ulaşır; diğer her uç 403 (tek merkezî denetim, `accessControl`).
  Akışlar (`/api/jobs/stream`, sohbet akışı) bearer ile açılabilir; oturum çıkışta, iptalde, parola
  değişiminde, hesap devre dışı kalınca, rolü değişince ya da silinince açık akışlar kapanır (4004).
  Hesap tabloları (`users`, `user_sessions` …) yalnızca `sus_` önekli isteklerde okunur.
  Tüm markalar varsayılan kiracıdadır (`tenants`, `brands.tenant_id`).

Eşli bir telefon kendi eşleşmesini `POST /api/devices/self/revoke` ile bitirir (yalnızca `device`;
`{ ok: true }`); `POST /api/devices/{id}/revoke` kendini iptali 409 ile reddetmeye devam eder.

**Denetim kaydı (paket 1.3):** `audit_log` kim neyi yaptı tablosu. Kayıt, asıl yazımla aynı D1 batch'inde
düşer (koşullu yazımlarda `changes() > 0` ile yalnızca değişiklik olduysa): içerik onayı / onayın geri
alınması / silme / kalıcı silme / geri yükleme, zamanlama oluşturma / taşıma / iptal / şimdi yayınla, yayın
sonucu (worker), hesap bağlama / kesme, hesap oluşturma / değişim / devre dışı / silme / davet, cihaz
eşleştirme / iptal, bulut yayıncı, AI anahtarı, bütçe. Aktör: `local` (Mac), `device` (cihaz adı), `user`
(hesap adı) ya da `worker`; ad o anki haliyle kopyalanır. `detail` küçük, sır ve token içermez. Okuma:
`GET /api/audit-log` (yalnızca sahip; marka, varlık, eylem süzgeci, sayfalı). Saklama şimdilik sınırsız.

`GET /api/health`, `POST /api/pairing/claim` ve hesapların giriş / davet uçları (`/api/auth/login`,
`/api/auth/invites/inspect|accept`) herkese açıktır (hepsi hız sınırlı). Sağlık ucu Mac'e,
worker'a, eşli cihazlara ve sahip oturumuna bileşen ayrıntısı da verir (veritabanı, göç seviyesi, medya, worker, tuval
çalıştırıcısı, kasa, bulut yayıncı, tünel).

## Bulut kipi (hazırlık; henüz dağıtılmadı)

Aynı API kodu yakında Cloudflare'e dağıtılıp tek doğru kaynak olacak; Mac, iPhone, web ve müşteri uygulaması ona
hesapla (`Bearer sus_…`) bağlanacak, üretim işleri Mac'teki worker'a (Mac açıkken) ve bir bulut worker'ına gidecek.
Kip `STUDIO_MODE` ile seçilir ve tek yerden okunur (`apps/api/src/lib/mode.ts`): `local` (varsayılan, bugünkü
davranışın tamamı) ya da `cloud` (`apps/api/wrangler.cloud.jsonc`). Sağlık ucu `mode` bildirir. Bulut kipinde:

- `local` kimliği hiç oluşmaz (sahip anahtarı yok sayılır); `device` kimliği ve eşleştirme yoktur.
- Hassas işler **step-up** ister: varsayılan kiracının `owner` oturumu, parolası son 10 dakikada doğrulanmışsa
  (`AUTH_REAUTH_WINDOW_MS`; girişte, davet kabulünde, bootstrap'ta ya da `POST /api/auth/reauth` ile; oturum
  başına `user_sessions.reauthed_at`). Değilse `403 reauth_required`.
- İlk sahip `POST /api/auth/bootstrap` ile kurulur (`STUDIO_BOOTSTRAP_TOKEN`, tek seferlik).
- Worker'lar kendi token'larıyla bağlanır (`worker_tokens`, `swt_…`; iptal Hub soketini kapatır); `WORKER_TOKEN`
  kabul edilmez. Hub, işi yapabilen ve yeri olan worker'lar arasından `hello.preference`'ı en yüksek olanı seçer
  ("önce Mac"); Mac düşünce kuyruktaki işler bulut worker'ına gider, çalışan işin kirası değişmez.
- İş gereksinimleri (`packages/contract/src/worker-features.ts`): worker `hello.features` ile yeteneklerini
  ilan eder (`STUDIO_WORKER_PROFILE=mac|cloud`); API her işin gereksinimini iş açılırken yükten hesaplayıp
  `jobs.requirements`'a yazar (Wecra / Kod motoru, tuval şablonu, Claude'a sabitlenmiş model, etiket koruma).
  Hub işi yalnızca gereksinimi karşılayan worker'a verir; karşılayan yoksa iş kuyrukta bekler ve ilerleme
  mesajı nedenini söyler. Motor seçilmemiş post Mac bağlıyken Wecra, değilken HTML. `features` göndermeyen
  worker (eski Mac worker'ı, tuval çalıştırıcısı) her gereksinimi karşılar. Bulut worker'ı: `apps/worker/README.md`.
- Web arayüzü (`apps/web`, Aşama 6): Mac uygulamasının renderer'ı tarayıcıda, platform katmanının web
  uygulamasıyla (`apps/desktop/src/renderer/lib/platform.ts`, `lib/web-platform.ts`). `app.burakkoc.net`
  Workers Static Assets ile sunulur; yalnızca `/api/*` Worker'dan geçip servis bağlantısıyla API'ye gider,
  böylece sayfa ile API aynı kökendedir. Oturum `HttpOnly; Secure; SameSite=Strict` `__Host-studio_session`
  çerezinde; sayfa token'ı hiç görmez, yalnızca oturumdan türetilen CSRF belirtecini bellekte tutar
  (`X-Studio-CSRF`). Çerezli istek yalnızca sayfanın kendisinden geçer (`Sec-Fetch-Site: same-origin`,
  güvensiz yöntemde ve WebSocket'te izinli `Origin`; ayrıntı `apps/api/src/lib/web-session.ts`);
  `Authorization` her zaman önceliklidir, yerel kipte çerez okunmaz. Wecra tuval düzenleyicisi web
  derlemesine girmez; Mac'e özgü parçalar webde gizli ya da "Bu özellik Mac uygulamasında" notuyla.
- Kimlikli istekler oturum / worker başına dakikada sınırlı (`STUDIO_RATE_LIMIT_PER_MINUTE`, varsayılan 600,
  worker'a 3 katı, WebSocket sayılmaz); sayaç bellekte, isolate başına yaklaşık (her istekte D1 yazımı yok;
  giriş / davet / bootstrap sayaçları kesin, D1'de); tarayıcı kökenleri `STUDIO_WEB_ORIGINS` listesiyle sınırlı;
  beklenmeyen hatada yalnızca genel mesaj + istek kimliği.
- İstek bütçesi: her istek ücretli olduğundan istemciler ve worker yoklamaz. Bir şey değişince API Hub'a
  haber verir (`src/lib/changes.ts`); Hub açık soketlere veri taşımayan bir dürtme yollar (iş akışı
  `studio.changed`, worker soketi `hub.notify`; yalnızca `hello.notify` diyen worker'a). Alıcılar o an
  yeniden çeker; dakikalar mertebesinde bir güvenlik ağı yoklaması kalır. Worker'ın yayın döngüsü bir sonraki
  zamanlamaya kadar uyur (`due` yanıtındaki `nextAt`). Boştaki Hub 5 dakikada bir süpürür; worker'ın
  `{"type":"ping","ts":0}` keepalive'ı Hub'ı uyandırmadan otomatik yanıtlanır. Sahip `GET /api/health`
  `requests` alanında son saatin istek sayısını ve en çok çağrılan 10 yolu görür (bellekte, isolate başına).

Yerel kipte yalnızca Mac'e açık uçların (`requireLocal` ve benzeri denetimler) bulut kipindeki sınıfı:

| Uç                                                                         | Yerel kip          | Bulut kipi                       | Sınıf            |
| -------------------------------------------------------------------------- | ------------------ | -------------------------------- | ---------------- |
| `POST /api/pairing/codes`, `PUT /api/pairing/routes`                       | yalnızca Mac       | 404 (eşleştirme yok)             | Mac'e bağlı      |
| `POST /api/host/settings/sync`                                             | yalnızca Mac       | 404 (Mac ayar köprüsü yok)       | Mac'e bağlı      |
| `POST /api/workers/claude/login`, `…/codex/login`, `…/antigravity/login`   | yalnızca Mac       | 404 (giriş Mac'in tarayıcısında) | Mac'e bağlı      |
| `PUT` / `DELETE /api/publishing/cloud`                                     | yalnızca Mac       | `owner` + step-up                | hassas (step-up) |
| `POST /api/social-accounts/meta/discover`, `…/meta/exchange`               | yalnızca Mac       | `owner` + step-up                | hassas (step-up) |
| `POST /api/social-accounts/linkedin/connect`, `…/linkedin/oauth`           | yalnızca Mac       | `owner` + step-up                | hassas (step-up) |
| `PUT /api/social-accounts/{id}/token`                                      | yalnızca Mac       | `owner` + step-up                | hassas (step-up) |
| `owner` hesabı oluşturma / değiştirme / davet / silme (`/api/users*`)      | yalnızca Mac       | `owner` + step-up                | hassas (step-up) |
| `POST /api/workers/tokens` (yeni)                                          | yalnızca Mac       | `owner` + step-up                | hassas (step-up) |
| AI anahtarının son karakterleri (`GET /api/ai/keys` `hint`)                | yalnızca Mac görür | kimse görmez (`hint: null`)      | gösterilmez      |
| `GET/DELETE /api/devices*`, `/api/host/settings*` (yerelde `requireOwner`) | sahip              | 404                              | Mac'e bağlı      |

`GET/DELETE /api/workers/tokens*` sahibe açıktır (step-up gerekmez). Ayrıntı ve dağıtım adımları:
[apps/api/README.md](../apps/api/README.md) → "Bulut kipi" ve "Buluta dağıtım (sahibi yapar)".

**Mac uygulamasının bulut kipi** (`apps/desktop/src/main/cloud/*`, `src/shared/cloud-ipc.ts`; doğrulanmadı:
gerçek bulut yok, sahte sunucu ve birim testleri). Varsayılan yerel kiptir ve değişmez. Ayarlar → Gelişmiş →
Bulut'tan adres + sahip hesabıyla giriş yapılınca uygulama `sus_` oturumunu ve bu Mac'in iki `swt_` anahtarını
("Mac: <ad>" worker için, "Mac tuval: <ad>" gizli tuval çalıştırıcısı için) safeStorage ile `desktop-secrets.json`'a,
adresi `cloud-account.json`'a yazar; kip yalnızca açılışta seçilir (adres + oturum + worker anahtarı varsa bulut),
değişimi yeniden başlatma ister. Bulut kipinde yerel API, göç, LAN geçidi, Bonjour, tünel, Mac ayar köprüsü ve
"öne gelince eşitleme" çalışmaz; yalnızca worker (`STUDIO_API_URL`, `STUDIO_WORKER_PROFILE=mac`) başlar. Sayfanın
`/api/*` istekleri `studio://` protokolünden (dev: Vite vekili) buluta gider; `Authorization: Bearer` başlığını ana
süreç ekler (sayfa token görmez), `Origin` kaldırılır. WebSocket'ler doğrudan `wss://<bulut>`'a açılır; CSP
`connect-src` yalnızca bu kipte ve yalnızca o kökenle genişler. `403 reauth_required` sayfada tek yerde (parola
penceresi → `POST /api/auth/reauth` → bir kez yeniden dene), 401 ana sürece bildirilir (oturum yoklanır, giriş
istenir). Bekçi 5 dakikada bir `GET /api/workers/tokens` ile bakar, uzak API'yi yeniden başlatmaz. Çıkış iki
anahtarı iptal eder, oturumu kapatır, yerelde siler ve yerel kipte yeniden başlatır.

## İşler

D1 `jobs` tablosu tek doğru kaynaktır; Hub işleri bağlı worker'lara dağıtır (kiralama, heartbeat,
yeniden deneme, iptal). Türler (`packages/contract/src/job.ts`):

| Tür                           | Ne                                                                                                                                       |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `chat.turn`                   | Sohbet ajanının bir turu (araçlı; Studio araçları MCP köprüsüyle)                                                                        |
| `content.generate`            | Post / carousel / story / Reels üretimi (eleştiri turu ve kontrollerle); şablondan doldurma (N9), post → story / Reels dönüştürme (N10)  |
| `content.render`              | HTML slaytları Chromium ile JPEG / PNG / PDF'e, Reels'i MP4'e                                                                            |
| `content.check`               | Üretim kontrolleri (taşma, güvenli alan, kontrast, yasaklı kelime, marka uyumu…) ve düzeltme                                             |
| `image.generate`              | Yapay zekâ görseli (Gemini / OpenAI); ürün etiketi korumalı birleştirme ve doğrulama (U9)                                                |
| `image.layers`                | "Katmanlara ayır": bir görsel Nano Banana 3 ile tam tuval katmanlara ayrılır, her katman ayrı asset (URETIM-RESIM.md)                    |
| `image.edit`                  | "Alanı düzelt": görselin maskeli alanı Nano Banana 3 ile istemden yeniden çizilir, sonuç tek asset (URETIM-RESIM.md)                      |
| `media.analyze`               | Yüklenen görselleri Mac'te Apple Vision ile etiketleme: etiket, yazı, renk, benzerlik (N12)                                              |
| `brand.analyze`               | Marka kiti ve örneklerden marka profili                                                                                                  |
| `brand.skill_draft`           | Geçmiş postlardan marka skill taslağı                                                                                                    |
| `schedule.publish`            | Mac'ten yerel yayın (Meta, LinkedIn)                                                                                                     |
| `canvas.read`, `canvas.apply` | Tuval belgesini okuma / düzenleme (yalnızca tuval çalıştırıcısı)                                                                         |
| `insights.sync`               | Yayınlanan Instagram / Facebook postlarının istatistikleri (1 / 24 / 72 saat sonra, sonra günlük, 90 gün) ve günlük takipçi sayısı (N15) |
| `comments.sync`               | Bekleyen yorum yanıtlarını / gizle / sil işlemlerini gönderir, son 30 günün postlarındaki yeni yorumları okur (15 dakikada bir, N16)     |
| `comments.suggest`            | "Yanıt öner": markanın sesiyle yanıt taslağı; asla kendiliğinden gönderilmez (N16)                                                       |
| `demo.echo`                   | Duman testi                                                                                                                              |

Mac kapalıyken iPhone'dan gelen istekler kuyrukta bekler; Mac açılınca işlenir.

Şeritler (`JOB_TYPE_LANES`, `laneHasRoom`): worker 3 ağır + 2 hafif yuva duyurur; ağır iş hafif
yuvaya giremez. Soru / izin kartı ya da `wait_jobs` beklerken yuvasını tutan `chat.turn` hiçbir zaman
son boş yuvayı almaz (`SLOT_HOLDING_JOB_TYPES`); böylece üretim ve bekleyen sohbetler varken de
zamanı gelen `schedule.publish`, `content.check`, `comments.sync`, `content.render` için bir yuva
hep boştur. Hub ve worker aynı fonksiyonla sayar; `hello`'da yeni alan yok.

Uyku: Hub alarmı iki tarama arasında 90 sn'den uzun boşluk görürse kendisinin de askıya alındığını
anlar; o taramada hiçbir kirayı dolmuş, hiçbir soketi sessiz saymaz, çalışan işlere bir kira daha
verir. Kuyruğa dönmüş bir işi eski worker'ı hâlâ bildiriyorsa (ack, ilerleme, kalp atışı) Hub onu
geri alır; o worker'dan gelen başarısız / iptal sonucu bekleyen işi bitirmez. Hâlâ çalıştırdığı işin
yinelenen dağıtımını worker `job.ack {resumed: true}` ile yanıtlar ve yeni deneme numarasını benimser;
Hub o dağıtımı deneme saymaz.

`insights.sync` ve `comments.sync`'i Hub kendisi kuyruğa alır (alarmı worker bağlıyken dakikada bir
çalışır; en çok 5 dakikada bir bakar, aynı türden ikinci bir iş açmaz). Neyin zamanı geldiğine API
karar verir (`/api/worker/engagement/*`); worker yalnızca okur ve bildirir. Webhook yok (açık adres
gerekir; ileride tünel üzerinden olabilir), yorumlar yoklamayla okunur. LinkedIn kişisel profil
istatistikleri API'de neredeyse yok; okunmaz.

## Post ve tuval

İçerik sürümlüdür; her sürümün slaytları HTML'dir (`packages/design-kit` sözleşmesi). Post tuvalde
(Wecra düzenleyicisi, kapalı kaynak, `apps/desktop/src/renderer/vendor/wecra-editor`, git'e girmez)
açılınca **Wecra belgesi asıl kaynak** olur (S1); slaytların PNG'leri ve katman bilgisi ondan çıkar.
Otomatik kayıt tek taslağı günceller; sürüm yalnızca ⌘S, onay, zamanlama ve sohbet düzeltmesinde
oluşur (S5). Onay, içerik hash'ine bağlıdır: "neyi onayladıysam o paylaşılır".

## Yayın

- **Yerel mod**: zamanı gelen post Mac'teki worker'dan paylaşılır (`schedule.publish`); Mac uyuyorsa
  kaçar ve gecikme sınırından (varsayılan 2 saat) sonra paylaşılmaz, bildirilir.
- **Bulut modu**: onaylı zamanlama, işlenmiş medyası ve token'ıyla bulut yayıncıya sipariş olarak
  gider; Mac açıldığında sonucu çeker. Adres ve `PUBLISHER_TOKEN` Ayarlar → Yayın'dan girilir.
- Yayıncılar: `packages/publishers` (Instagram, Facebook, LinkedIn durum makineleri).
- Yayın ayrıntıları (N13): ilk yorum (yayından sonra ayrı adım; başarısız olursa post yayında kalır,
  uyarı yazılır), alternatif metin, konum, ortak paylaşım, kişi etiketi, Reels kapağı, akışta da
  göster. Postta durur (`PUT /api/contents/{id}/publish-details`), onayı geri almaz; bekleyen
  zamanlamaların bulut siparişi yeniden gönderilir. Platform desteği: `PUBLISH_DETAIL_SUPPORT`.

## iPhone

`apps/apple/StudioIOS` (UIKit) ve ortak çekirdek `apps/apple/StudioKit` (Swift paketi). Telefon
Mac'i Bonjour'la ya da kayıtlı yerel adreslerle bulur, bulamazsa tünel adresini dener. Sohbet,
postlar, onay, zamanlama, takvim ve bildirimler; tuvalde düzenlenmiş postlar telefonda salt-okunurdur.
Ayrıntı: [apps/apple/README.md](../apps/apple/README.md).

**Google ile eşleşme (kodsuz):** Her kişi kendi Studio'sunu kendi bilgisayarında (Mac ya da Windows)
çalıştırır; veriler birbirine bağlı değildir. Masaüstü uygulaması yerel kipte açılışta Google ile giriş
ister (tam pencere giriş ekranı, atlanamaz; giriş → kurulum sihirbazı → tur). Hesap bir kez kaydedilir;
oturum yenilenemese de (çevrimdışı) uygulama açılır, yalnız hesap yokken ya da Ayarlar → Hesap'tan
çıkış yapılınca giriş ekranı gelir (veri silinmez). Giriş sistem tarayıcısıyla yapılır (`127.0.0.1`
loopback dönüşü, PKCE); bulut yalnızca hesap + bilgisayar dizinini tutar
(ad, platform, LAN adresleri, tünel adresi). Aynı Google hesabıyla giriş yapan iPhone hesabın
bilgisayarlarını görür (tek bilgisayar: kendiliğinden, birden fazla: seçer), buluttan o bilgisayara özel,
2 dakikalık imzalı bir bilet alır ve bileti bilgisayara (önce LAN, sonra tünel) götürür; bilgisayar bileti
çevrimdışı doğrular ve normal bir cihaz token'ı verir. Başka hesabın bilgisayarı ne listede görünür ne de
bileti kabul eder. Kodla eşleşme yedek olarak kalır. Studio rolleri (süper admin, marka admini, müşteri)
yereldir: Google girişi kimseye rol vermez, bilgisayarda Studio'yu çalıştıran zaten onun sahibidir.
Elle kurulmuş tünel yoksa dizin bilgisayara kendi tünelini açar. Ayrıntı:
[apps/api/README.md → Google hesap dizini](../apps/api/README.md#google-hesap-dizini-google-ile-giriş-kodsuz-eşleşme).
