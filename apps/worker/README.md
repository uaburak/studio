# @studio/worker — Mac worker

Mac'te çalışan Node süreci. Mac'teki API'nin hub'ına (`Hub` Durable Object, `GET /api/hub`)
WebSocket ile bağlanır, kendisine verilen işleri çalıştırır, ilerlemeyi ve sonucu geri bildirir.
Bağlı worker yoksa işler D1'de `queued` olarak bekler; worker bağlanınca dağıtılır.

Normalde worker'ı **Mac uygulaması başlatır** (`pnpm dev` ya da Studio.app): `WORKER_TOKEN`'ı üretir
ve şifreli saklar, worker'a ortam değişkeniyle verir, çalışma klasörü
`~/Library/Application Support/Studio/worker`, log `…/Studio/logs/worker.log`. Paketlenmiş uygulama
depodaki `.env`'i okumaz; worker anahtarları Ayarlar → Gelişmiş → Worker anahtarları'ndan girilir
([docs/PACKAGING.md](../../docs/PACKAGING.md#yapay-zekâ-anahtarları)). Mimari: [docs/MIMARI.md](../../docs/MIMARI.md).

İşler: `chat.turn`, `content.generate`, `content.render`, `content.check`, `image.generate`,
`brand.analyze`, `brand.skill_draft`, `schedule.publish`, `demo.echo`. (`canvas.read` / `canvas.apply`
worker'da değil, Mac uygulamasının gizli tuval çalıştırıcısında koşar.)

## Uygulama olmadan çalıştırma

Yalnızca worker'ı ya da API'yi geliştirirken; gerçek veri klasörüne dokunmaz (API kendi
`.wrangler/state` klasörünü kullanır).

```sh
# 1) API tarafı: anahtarlar ve göçler (bir kez)
cp apps/api/.dev.vars.example apps/api/.dev.vars   # WORKER_TOKEN, STUDIO_OWNER_SECRET, TOKEN_ENCRYPTION_KEY
pnpm --filter @studio/api db:migrate

# 2) Worker tarafı: aynı worker anahtarı
cp apps/worker/.env.example apps/worker/.env       # STUDIO_WORKER_TOKEN = WORKER_TOKEN

# 3) İki ayrı terminal
pnpm --filter @studio/api dev   # API http://127.0.0.1:8787
pnpm dev:worker                 # worker, ws://127.0.0.1:8787/api/hub adresine bağlanır

# Uçtan uca kontrol (API çalışırken)
pnpm --filter @studio/worker smoke
```

Bir iş oluşturup izlemek: API sahibin isteklerini yalnızca sahip anahtarıyla kabul eder
(`X-Studio-Owner`, değeri `.dev.vars`'taki `STUDIO_OWNER_SECRET`):

```sh
O="X-Studio-Owner: <STUDIO_OWNER_SECRET>"
curl -s -X POST 127.0.0.1:8787/api/jobs -H "$O" -H 'content-type: application/json' \
  -d '{"type":"demo.echo","payload":{"text":"merhaba","delayMs":20000,"steps":5}}'
curl -s 127.0.0.1:8787/api/jobs/<id> -H "$O"                 # durum, ilerleme, deneme sayısı
curl -s -X POST 127.0.0.1:8787/api/jobs/<id>/cancel -H "$O"  # iptal
curl -s 127.0.0.1:8787/api/workers/presence -H "$O"          # worker bağlı mı?
```

Ayarların tamamı ve varsayılanlar: `.env.example`. Yalnızca `STUDIO_WORKER_TOKEN` zorunludur; yoksa worker
başlamaz. Gerçek değerler hiçbir zaman depoya girmez.

## Bulut worker'ı

> **İmaj henüz derlenmedi** (bu Mac'te Docker yok): derleme ve duman sınaması (öz sınama, bir post,
> 1 sn'lik Reels, adıyla kurulan fontla Türkçe metin, açılış → boşta kapanma) elle başlatılan GitHub
> iş akışıyla yapılır (`.github/workflows/cloud-worker-image.yml`). Docker'sız doğrulananlar:
> `.dockerignore` bağlamında kurulum ve derleme, imaj düzeninde paketli worker'ın öz sınaması, kod
> tarafı (`test/cloud-worker.test.ts`, `test/idle-exit.test.ts`, `test/cloud-process.test.ts`,
> `test/self-test.test.ts`, `test/brand-fonts.test.ts`).
>
> **Barındırma ve dağıtım:** Cloudflare Containers, yalnızca iş varken açık. Kılavuz, maliyet ve
> geri alma adımları: [apps/cloud-worker/README.md](../cloud-worker/README.md).

API bulutta tek doğru kaynak olduğunda (`STUDIO_MODE=cloud`, [apps/api/README.md](../api/README.md)
"Buluta dağıtım") işleri iki tür worker yapar:

|                    | Mac worker'ı (`STUDIO_WORKER_PROFILE=mac`, varsayılan)                                                      | Bulut worker'ı (`cloud`)                                                                                                                                                                                                                                                                   |
| ------------------ | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Nerede             | Sahibin Mac'i, Mac uygulaması açıkken                                                                       | Linux konteyneri, yalnızca iş varken                                                                                                                                                                                                                                                       |
| `hello.preference` | 10 (işler Mac açıkken ona gider)                                                                            | 0                                                                                                                                                                                                                                                                                          |
| `hello.features`   | `host:mac`, tüm motorlar, `canvas`, `ai:claude/codex/antigravity/gemini/openai`, `vision:apple`, `tts:free` | `engine:html`, `engine:svg`, `ai:gemini`, `ai:openai` (+ `ELEVENLABS_API_KEY` varsa `tts:paid`)                                                                                                                                                                                            |
| Yapay zekâ         | Claude Code aboneliği, CLI'lar, API anahtarları                                                             | Yalnızca API anahtarı: sohbet Gemini API, yoksa OpenAI API; tasarım/analiz Gemini API                                                                                                                                                                                                      |
| Yapmadıkları       | —                                                                                                           | Claude Code / Gemini CLI / Codex / Antigravity öz sınaması ve girişleri, araç kurucu (`tool.install`/`tool.uninstall` ilan edilmez), Apple Vision, `say`, `sandbox-exec` (Kod motoru), Wecra tuvali; `worker.claude/gemini/providers/tools/usage` raporu göndermez (Mac'in durumunu ezmez) |

**İş gereksinimleri** (`packages/contract/src/worker-features.ts`): API her işi açarken yükten
gereksinimini hesaplar (`jobs.requirements`); hub işi yalnızca özellikleri buna yeten worker'a verir.
Wecra motoru (istek ya da marka seçtiyse), Kod motoru, tuval şablonu, Claude'a sabitlenmiş sohbet,
etiket korumalı ürün görseli Mac'i bekler; bekleyen işin ilerleme mesajı
`Bekliyor: Mac'teki Studio açılınca üretilecek (Wecra motoru)` olur. Kimsenin motor seçmediği post
(`engineSource: "default"`) Mac bağlıyken Wecra, yalnızca bulut worker'ı bağlıyken HTML ile yapılır.
`features` göndermeyen eski worker her gereksinimi karşılar sayılır (bugünkü tek-Mac kurulumu değişmez).

### Gerekli ortam değişkenleri

| Değişken                | Değer                                                                                                                                                                                                                                                                                                               |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `STUDIO_WORKER_PROFILE` | `cloud` (imajda hazır)                                                                                                                                                                                                                                                                                              |
| `STUDIO_API_URL`        | Buluttaki API, ör. `https://studio.example.com`. Hub adresi buradan türetilir (`wss://…/api/hub`); ayrıca `STUDIO_HUB_URL` verilirse o geçer.                                                                                                                                                                       |
| `STUDIO_WORKER_TOKEN`   | Sahibin ürettiği worker anahtarı (`swt_…`, `POST /api/workers/tokens`; bulut kipinde paylaşılan `WORKER_TOKEN` reddedilir). Hem hub soketinde hem her HTTP isteğinde `Authorization: Bearer`. İptal edilirse hub soketi 4004 ile kapatır; worker açık bir hata yazar ve en az `STUDIO_AUTH_RETRY_S` (60 sn) bekler. |
| `STUDIO_WORKER_ID`      | Sabit bir ad, ör. `cloud-1` (yoksa konteynerin hostname'i, her yeniden başlatmada değişir).                                                                                                                                                                                                                         |
| `STUDIO_STATE_DIR`      | `/data` (imajda hazır; kalıcı birim bağlayın: sonuç kutusu, medya önbelleği, geçici iş klasörleri).                                                                                                                                                                                                                 |

İsteğe bağlı: `STUDIO_IDLE_EXIT_S` (bu kadar saniye işsiz kalınca düzenli kapanır; çalışan iş ya da
hub'ın onaylamadığı sonuç varken kapanmaz; Cloudflare'de `apps/cloud-worker` 300 verir, her zaman açık
bir sunucuda verilmez), `STUDIO_WORKER_PREFERENCE`, `STUDIO_PONG_TIMEOUT_S` (yarı açık bağlantı algılama,
varsayılan 2 × ping + 10 sn), `STUDIO_AUTH_RETRY_S`, `STUDIO_CONCURRENCY`, `ELEVENLABS_API_KEY`
(ücretli seslendirme; yoksa bulutta Reels seslendirmesiz kalır), `STUDIO_LOG_LEVEL`.

**Yapay zekâ anahtarları konteynere konmaz:** worker Gemini ve OpenAI anahtarlarını API'nin
şifreli kasasından okur (`GET /api/worker/ai/credentials`, worker anahtarıyla; açılışta, her 5 dakikada
ve `ai.credentials` komutuyla). Sahip anahtarı Ayarlar → Yapay zekâ'dan girer. Kasada anahtar
yoksa yapay zekâ iş türleri ilan edilmez; `GEMINI_API_KEY` ortam değişkeni yalnızca yedek.

### Derleme ve çalıştırma

```sh
# deponun kökünden (bağlam tüm monorepo)
docker buildx build --platform linux/amd64 -f apps/worker/Dockerfile.cloud -t studio-cloud-worker .
docker run -d --name studio-cloud-worker --restart unless-stopped \
  -e STUDIO_API_URL=https://studio.example.com \
  -e STUDIO_WORKER_TOKEN=swt_... \
  -e STUDIO_WORKER_ID=cloud-1 \
  -v studio-worker-state:/data \
  studio-cloud-worker
```

İmaj: Node 24 (`.nvmrc`), ffmpeg, Playwright'ın Chromium'u, marka dışı temel fontlar (DejaVu,
Liberation, Noto, Noto Color Emoji, Helvetica Neue yerine Nimbus Sans), esbuild ile tek dosya
`dist/main.js`, `agent/` (beceriler, referanslar), istenirse Apple'ın cihaz çerçeveleri (iş akışı
`device_frames: true`; manifestle denetlenir). Kod motoru ve Wecra bilerek yok.

- **Öz sınama** (`src/self-test.ts`): bulut profilinde Hub'a bağlanmadan önce state klasörü,
  Türkçe harfli fontlar, Chromium'un Türkçe metni gerçek bir fontla çizmesi (DevTools
  `CSS.getPlatformFontsForNode`), ffmpeg/H.264, gsap, beceriler ve çerçeveler sınanır; kritik bir
  eksikte worker iş almadan 1 ile çıkar. `STUDIO_SELF_TEST=0` atlar. Elle:
  `node dist/main.js --self-test [--full --out <klasör>] [--expect-font <aile>]` (token gerekmez;
  `--full` bir post ve 1 sn'lik Reels de üretir).
- **Adıyla kullanılan marka fontları** (`src/fonts/`): Mac'te yüklü olduğu için adıyla kullanılan
  aileleri (`system: true`) Mac worker'ı bulut API'ye bağlıyken markanın medyasına bir kez kopyalar
  (`sistem-fontu--<aile>--<dosya>`, `generated`; yalnızca `~/Library/Fonts` ve `/Library/Fonts`,
  Apple'ın kendi fontları asla; `STUDIO_MIRROR_SYSTEM_FONTS=0` kapatır). Bulut worker'ı işten önce
  bu dosyaları ve kitteki aynı adlı font dosyalarını `STUDIO_FONTS_DIR`'e (`/data/fonts`,
  fontconfig `apps/worker/cloud/fonts.conf` ile okur) kurar ve paylaşılan Chromium'u yeniler.

## Gerçek üretim: başsız Claude (A4)

Worker iki gerçek iş çalıştırır; ikisi de Mac'teki `claude` komut satırını **sahibin aboneliğiyle** çağırır:

| İş türü            | Ne yapar                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `chat.turn`        | Sohbet turu: bağlamı alır (marka, onaylı profil, son mesajlar, takma adlar), son mesajda eklenen/anılan görselleri modele gösterir, yanıtı **yazıldıkça** sohbete akıtır; içerik istenmişse planı (`PUT plan`) önerir, bilgi eksikse soru parçası ekler.                                                                                                                                                                                                                                                                  |
| `content.generate` | Plan kalemi (ya da doğrudan içerik) için tasarım: Claude HTML yazar → temizlenir → Chromium render + denetim → ekran görüntüsü ve denetim raporuyla bir eleştiri/düzeltme geçişi → (hata kaldıysa) bir düzeltme geçişi → JPEG'ler yüklenir → `generated` içerik sürümü. `baseVersion` + `instructions` ile gelirse ("Neyi değiştireyim?") o sürümün HTML'i ve render'ı tek çağrıda yalnızca istenen değişiklikle düzeltilir (katman kimlikleri, dolu yuvalar ve elle yapılan taşımalar korunur) ve `ai_edit` sürümü olur. |
| `content.render`   | Claude kullanmaz. `patches` (design-kit yama işlemleri, her biri `slide` indeksiyle; eski `set_text`/`set_visible` yazımı da kabul edilir) ve `slotAssignments` ile `version` üzerine `manual_edit` sürümü yazar; yalnızca değişen slaytlar yeniden render edilir. Her render'ın katman kutuları sürüme `layouts` olarak yazılır. `jpeg` eksik render/kutuyu tamamlar, `png` kayıpsız dışa aktarır (`pngAssetIds`), `pdf` çok sayfalı PDF üretir (`pdfAssetId`). Yuvaya konan görsel `/media/<assetId>.<uzantı>` olur.    |

### Bir kez: oturum

```sh
claude auth login                     # tarayıcıda abonelik hesabıyla giriş
claude auth status                    # "loggedIn": true olmalı
pnpm --filter @studio/worker selftest # sürüm + oturum + küçük bir deneme çağrısı; 0 = kullanılabilir
```

Ayrı bir oturum istenirse: `CLAUDE_CONFIG_DIR=~/.studio/claude claude auth login` ve `.env` içinde
`STUDIO_CLAUDE_CONFIG_DIR=~/.studio/claude`. Uzun ömürlü token: `claude setup-token`, sonra worker'ın ortamında
`CLAUDE_CODE_OAUTH_TOKEN`. **Worker'a asla `ANTHROPIC_API_KEY` verilmez**; verilse de çocuk sürece geçmez.

### Çalıştırma

```sh
pnpm dev:worker      # uygulama olmadan geliştirme (tsx watch, apps/worker/.env okunur)
pnpm --filter @studio/worker build && pnpm --filter @studio/worker start   # paketlenmiş
```

Açılışta worker önce öz sınamayı yapar (`claude --version`, `claude auth status`, gerekirse küçük bir çağrı),
sonra hub'a bağlanır. Sonuç `hello`'yu belirler:

- **oturum açık** (`ok`) ya da **kullanım sınırı dolu** (`limited`): `chat.turn` ve `content.generate` duyurulur.
- **oturum yok / süresi doldu** ya da `claude` çalışmıyor: bu türler **duyurulmaz**; işler hub kuyruğunda bekler
  (kaybolmaz), presence'ta worker sürümü `0.1.0+claude.unauthenticated` görünür. Worker 5 dakikada bir yeniden
  dener; oturum gelince yeniden bağlanıp türleri duyurur. Bir iş sırasında oturum düşerse aynısı olur.
- Küçük deneme çağrısı en fazla 6 saatte bir yapılır (`~/.studio/worker/claude-health.json`); `tsx watch`
  yeniden başlatmaları abonelikten yemez. `STUDIO_CLAUDE_SELFTEST=never|always` ile değiştirilir.

### Başsız çağrı tarifi (`src/claude/`)

- Ortam izin listesi: `HOME PATH USER LOGNAME TMPDIR LANG` (+ ayarlıysa `CLAUDE_CONFIG_DIR`,
  `CLAUDE_CODE_OAUTH_TOKEN`). `ANTHROPIC_*` ve üst oturumun `CLAUDE_CODE_*` değişkenleri geçmez. `--bare` yok.
- Bayraklar: `-p --input-format stream-json --output-format stream-json --verbose --system-prompt-file F
  --tools "" --setting-sources "" --strict-mcp-config --disable-slash-commands --no-session-persistence
  --permission-mode dontAsk --permission-prompts none --json-schema S --model M --effort E`
  (+ sohbette `--include-partial-messages`). **Hiçbir araç verilmez** (A3: Read klasör dışına çıkabildi).
- Görseller stdin mesajında base64 blok; uzun kenar 1568 px'e küçültülür. Sonuç son `result` satırından okunur
  (`structured_output`, `usage`, `total_cost_usd` — abonelikte fatura değil, liste fiyatı tahmini).
- Akış: yapılandırılmış çıktı `StructuredOutput` aracının `input_json_delta` parçalarıyla gelir; `reply`
  alanı parça parça çözülüp ~250 ms'de bir `text.delta` olarak yazılır.
- Sınanan CLI: **2.1.292** (Claude Code). Model/efor: tur ya da iş `model` (`opus|sonnet|haiku`) ve `effort`
  (`low|medium|high|xhigh`) taşıyorsa onlar, yoksa `STUDIO_CLAUDE_MODEL` / `STUDIO_CLAUDE_EFFORT_*`, yoksa
  `opus` / `medium`. Kullanılan model kimliği turun `model` alanına ve `usage.model`'e yazılır.

### Sınırlar ve kuyruk

- **Aynı anda en çok 2 Claude çağrısı** (`STUDIO_CLAUDE_CONCURRENCY`, varsayılan 2) + uzun tasarım
  çağrılarının hiç alamadığı 1 ayrılmış yuva (`STUDIO_CLAUDE_INTERACTIVE_SLOTS`, varsayılan 1; 0 kapatır).
  Bekleyenler öncelik sınıfına göre sıralanır, sınıf içinde FIFO: **etkileşimli** (sohbet turu) > **hafif**
  (`content.check` model geçişi, `content.details`, `comments.suggest`, `brand.skill_draft`) > **ağır**
  (tasarım döngüleri, üretim; sınıf bildirmeyen her çağrı). Ayrılmış yuvayı etkileşimli ve hafif çağrılar
  kullanır; böylece sohbet turu tasarım döngülerinin arkasında dakikalarca beklemez.
  Hub da `STUDIO_CONCURRENCY` (varsayılan 3) ağır + `STUDIO_LIGHT_CONCURRENCY` (varsayılan 2) hafif
  iş gönderir; gerisi hub kuyruğundadır.
- **5 saatlik kullanım sınırı:** çağrı sınır hatası verirse iş **başarısız olmaz, bekletilir**: tüm çağrılar
  sıfırlanma saatine (+1 dk) kadar durur, sonra aynı çağrı yeniden yapılır. Sıfırlanma saati CLI'nin
  `rate_limit_event`'inden, yoksa mesajdan (`resets 7pm`, `…|<unix>`), o da yoksa 30 dk sonrası
  (`STUDIO_USAGE_LIMIT_FALLBACK_MIN`). Bekleme sırasında: sohbette asistan mesajında "Claude kullanım sınırı
  doldu — HH:MM civarında devam edecek" ilerleme adımı, işte `progressMessage`; heartbeat kiralamayı korur.
  İptal edilirse bekleme hemen biter.
- **Kullanım bildirimi (`worker.usage`):** her çağrının akışındaki `rate_limit_event`
  (`unifiedWindows.five_hour` / `seven_day`: `utilization` 0..1 ve `resetsAt`) her çağrıdan sonra ve her
  bağlanışta hub'a gönderilir (5 saatlik ve haftalık pencere: kullanılan yüzde, sıfırlanma, sınırda mı).
  Son değer `~/.studio/worker/claude-usage.json`'da saklanır; yalnızca kullanım okumak için **çağrı yapılmaz**.
- Geçici hatalar (aşırı yük, 5xx, ağ) 3 kez artan aralıkla yeniden denenir; zaman aşımı (`STUDIO_CLAUDE_TIMEOUT_S`,
  900 sn) ve geçici hatalar işi `retryable` bitirir (hub deneme hakkı varsa yeniden kuyruğa koyar).
- **İş başına üst süre:** bir iş `STUDIO_JOB_MAX_RUNTIME_MIN` (varsayılan 120 dk; `instagram.import_history`
  360 dk; 0 kapatır; tür başına `STUDIO_JOB_MAX_RUNTIME=chat.turn=90,…`) aşarsa sinyali iptal edilir ve iş
  `retryable` hatayla biter. Claude sınırında park edilen süre ve Mac'in uykusu sayılmaz.

### Ölçümler (bu Mac, 2026-11-16, uçtan uca çalıştırma, CLI varsayılan eforu)

| Ne                                    | Süre                        | Claude çağrısı             | Çıktı token | Önbellek (yazma / okuma) | Liste fiyatı tahmini |
| ------------------------------------- | --------------------------- | -------------------------- | ----------- | ------------------------ | -------------------- |
| Öz sınama (küçük çağrı)               | ~4 sn                       | 1                          | ~20         | ~1,2 K / 0               | ~$0,01               |
| Sohbet turu (plan, 7 kalem, 1 görsel) | 41,6 sn (ilk delta 18,1 sn) | 1                          | 3 764       | 6,7 K / 3,4 K            | $0,13                |
| Post, 1 slayt, @image dolu yuvada     | 184 sn                      | 2 (üret + eleştiri/düzelt) | 16 691      | 45 K / 0                 | $0,70                |
| Carousel, 4 slayt                     | 350 sn                      | 2                          | 40 163      | 59 K / 0                 | $1,27                |
| Carousel, 5 slayt                     | 402 sn                      | 2                          | 46 664      | 64 K / 0                 | $1,45                |

- Render + denetim: slayt başına ~0,4–0,6 sn (Chromium). Üç post da ilk geçişte 0 hata verdi; düzeltme
  geçişine gerek olmadı. 5 saatlik pencere bu çalıştırma boyunca %81'den %90'a çıktı (aynı anda başka ajanlar da
  çalışıyordu; tamamı bu işe ait değil).
- Bu ölçümde tasarım çağrıları önbellekten okumadı: üretim ve eleştiri geçişlerinin JSON şeması farklıydı ve
  araç tanımı önbellek önekinin parçası. Şema artık tüm geçişlerde aynı (yaklaşık 20 K tokenlik sistem promptu
  ikinci geçişte önbellekten okunmalı); bu değişiklik gerçek çağrıyla ölçülmedi.
- Varsayılan efor artık `medium`; yukarıdaki ölçüm CLI'nin kendi varsayılan eforuyla yapıldı.

### Marka profili, dosyalar ve gerçekler

- `brand.css` onaylı profilin `tokens`'ından design-kit ile üretilir. Font/logo/marka görseli dosyaları
  **`tokens.fileAssets`** ile bulunur: `{ "fonts/x.woff2": "<assetId>", "logos/y.png": "<assetId>" }`
  (dosyalar markanın varlıkları olarak yüklenir; worker indirir ve `~/.studio/worker/cache/assets`'te tutar).
- Gerçekler (FACTS) **`tokens.facts`** içindedir (`allowedNumbers`, ifadeler, yasak iddialar). Tasarımdaki ve
  açıklamadaki her rakam `allowedNumbers` ile denetlenir (`unverified-number`), carousel sayaçları hariç.
- `tokens.status` `provisional` ise profil "geçici" olarak etiketlenir (yanıtta ve sürüm notunda).
- **Onaylı profil yoksa** nötr varsayılan kullanılır (Helvetica Neue, tek vurgu rengi, logo yok, hiç gerçek yok)
  ve sürüm notunda/yanıtta açıkça söylenir. Bu iki anahtar sözleşmeye taşınana kadar geçici bir dikiştir.

### Marka profili çıkarma (`brand.analyze`)

- Önce markanın **kitini** okur (`GET /api/brands/{id}/kit`): örnek postların hepsi (en fazla 12, uzun kenar
  1024 px) ve en fazla 3 logo görsel olarak modele gider; açıklamalar, kullanıcı paleti ("kesin renkler"), font
  aileleri ve lisans notları, notlar prompta yazılır. Kit hiç kaydedilmemişse eski yol: markanın yüklenmiş tüm
  logo/görselleri (en fazla 8).
- Çıktı her zaman **taslak** profil (`autoApprove: true` verilmedikçe): `color` (kullanıcı paleti modelin
  tahminini ezer), `font.display/text` (kit fontlarının ailesi, dosyaları ve `license`), `space.margin/gutter`,
  `radius`, `logos` (`on: light|dark|any` kitten), `fileAssets`, `facts`. Okunabilen örnek 3'ten azsa profil
  `provisional`; hiçbiri okunamazsa iş açık bir Türkçe hatayla başarısız olur. Sonuç `output.version`'ı taşır.

### Görseller ve @takma adlar

- Sohbet turu yalnızca **son kullanıcı mesajında eklenen ya da anılan** görselleri görür (en fazla 4).
- Kullanıcı bir post için görsel isterse ("ürün postunda @image kullan") plan kalemine `imageSlot: user_upload`
  ve görsel tarifinin başına `@image` yazılır. `content.generate` bu anmayı konuşmanın takma adlarıyla çözer,
  görseli `/media/<assetId>.png` olarak render'a verir ve tasarımda **dolu** görsel yuvasına koyar. Görseli
  olmayan `user_upload` / `ai_generate` kalemlerinde yuva boş kalır (marka yer tutucusu, denetimde `slot-empty` bilgi).
- Ön ayar: Instagram 4:5 (1080×1350) varsayılan; Facebook/LinkedIn feed ve story ön ayarları platforma göre.

### Sorun giderme

| Belirti                                                                     | Neden / çözüm                                                                                                                  |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Presence'ta worker var ama `chat.turn` yok, sürüm `+claude.unauthenticated` | `claude auth login`; 5 dk içinde kendiliğinden duyurulur ya da worker'ı yeniden başlatın.                                      |
| Sürüm `+claude.error`                                                       | `claude` bulunamadı / çalışmadı: `which claude`, `STUDIO_CLAUDE_BIN`. `pnpm --filter @studio/worker selftest` çıktısına bakın. |
| Sohbette "Claude kullanım sınırı doldu — HH:MM"                             | Normal: iş bekletiliyor, o saatte devam eder. Beklemek istemiyorsanız turu iptal edin.                                         |
| İş `timeout` ile yeniden kuyruğa döndü                                      | Çok büyük carousel; `STUDIO_CLAUDE_TIMEOUT_S` artırın ya da daha az slayt isteyin.                                             |
| Render'da font yok / `network-request`                                      | Profilin `tokens.fileAssets` eşlemesi eksik ya da varlık silinmiş.                                                             |
| Ham akışı görmek                                                            | `STUDIO_CLAUDE_LOG_STREAMS=1` → `~/.studio/worker/claude-logs/*.stream.jsonl`.                                                 |
| Chromium başlamıyor                                                         | `pnpm --filter @studio/design-kit exec playwright-core install chromium-headless-shell`.                                       |

### Uçtan uca deneme (özel API'ye karşı)

```sh
S=$(mktemp -d)
pnpm --filter @studio/api exec wrangler d1 migrations apply DB --local --persist-to $S/api
pnpm --filter @studio/api exec wrangler dev --port 8797 --ip 127.0.0.1 --persist-to $S/api \
  --inspector-port 9337 --var WORKER_TOKEN:test-token &
STUDIO_E2E_API=http://127.0.0.1:8797 STUDIO_WORKER_TOKEN=test-token STUDIO_E2E_STATE=$S/worker \
  pnpm --filter @studio/worker e2e        # STUDIO_E2E_ITEMS=3; çıktılar docs/e2e/
```

Betik paylaşılan :8787 API'sine karşı çalışmayı reddeder. Son çalıştırmanın çıktıları: [docs/e2e/](docs/e2e/).

## Sohbet ajanı: araçlı Claude Code oturumu (A5)

`chat.turn` artık Wecra yöntemiyle çalışan, araç kullanan bir ajan (DesignerV2 `providers/claudeCode.ts`,
`mcpServer.ts`, `host.ts` örnek alındı). Gemini yolu (`GEMINI_API_KEY` / `gemini` CLI) aynı araçları kullanır;
bu bölüm Claude yolunu anlatır.

**Tur başına tek süreç, konuşmanın kendi klasöründe** (`<state>/chat/<conversationId>/`; Claude oturumları klasör
başına saklanır):

```
claude -p --input-format stream-json --output-format stream-json --verbose --include-partial-messages
  --mcp-config <klasör>/mcp.json --strict-mcp-config --tools "" --allowedTools mcp__studio
  --permission-mode dontAsk --append-system-prompt <Türkçe stüdyo rehberi>
  --setting-sources "" --disable-slash-commands --model <run> --effort <run>
  (--session-id <yeni uuid> | --resume <oturum>)
```

- **Oturum sürdürme:** ilk tur `--session-id` ile başlar; `complete` turun oturumunu gönderir, API onu o andaki mesaj
  sayısıyla konuşmaya yazar (`agentSession`). Sonraki tur, konuşmada tam olarak o mesajlar + bu turun tetikleyicisi
  varsa (`sessionToResume`) `--resume` ile yalnızca yeni mesajı ve kısa bir bağlam satırı gönderir. Başka bir tur
  araya girdiyse, sayı tutmuyorsa, tur yeniden deneniyorsa ya da `--resume` başarısız olursa yeni oturum + son 12
  mesaj. Son kullanıcı mesajının görselleri her durumda satır içi görsel blok olarak gider.
- **Studio MCP sunucusu** (`src/mcp/server.ts`): worker içinde, `127.0.0.1:<boş port>/mcp`, Streamable HTTP, yalnızca
  POST JSON-RPC (GET 405). Her tur kendi bearer token'ını alır (`mcp.json`, mod 0600), tur bitince token iptal
  edilir ve dosya silinir. Host yalnızca `127.0.0.1|localhost|[::1]`, `Origin` taşıyan istek 403, oturum
  (`Mcp-Session-Id`) açan token'a aittir. 1 sn'yi aşan araç çağrıları SSE ile cevaplanır (hemen başlık, 15 sn'de bir
  keep-alive); CLI'ya `MCP_TOOL_TIMEOUT=30 dk` verilir. Canlı denemede 65 sn bekleyen izin kartı sorunsuz döndü.
- **Araçlar** (`src/chat/tools.ts`, hepsi API'yi worker token'ıyla çağırır, her çağrı bir `tool_step` parçası yazar):
  `list_brands`, `get_brand_profile`, `set_conversation_brand`, `create_brand`, `analyze_brand`, `list_aliases`
  (`withThumbnails` ile görsel bloklar), `view_alias` (görsel), `propose_plan` (`PUT plan`), `ask_user` (soru kartı;
  cevaba kadar çağrıyı tutar, 10 dk sonra `answered: false` ile turu bitirtir), `list_contents`, `get_content`,
  `view_post` (render edilmiş slaytlar görsel olarak), `generate_post` (plan kalemi ya da brief için
  `content.generate` kuyruğa alır; tasarım satır içinde yapılmaz), `wait_jobs`, `revise_post` (`baseVersion` +
  talimat), `fill_post_slot` (`content.render` ile yuva doldurma), `generate_ai_image`, `export_content_pdf`,
  `list_social_accounts`, `list_skills`, `get_skill`; **izin kartlı**: `accept_and_generate_plan`, `approve_content`,
  `schedule_content`, `publish_now` (kart `pending` yazılır, sahip `Allow once / Deny` der ya da 5 dk'da `expired`).
- **Beceriler:** depo kökündeki `agent/skills/<ad>/SKILL.md` (`aylik-plan`, `carousel`, `urun-postu`; yer
  `STUDIO_SKILLS_DIR` ile değişir). İstem yalnızca ad + açıklama listeler; ajan metni `get_skill` ile alır. Mesaj
  `/ad` ile başlıyorsa o becerinin tam metni o turun istemine konur.
- **Akış:** stream-json Wecra gibi ayrıştırılır (`src/claude/events.ts`): `text_delta` (`streamed` bayrağıyla tam
  mesaj tekrar yazılmaz), `tool_use` → adım `running`, `tool_result` → `done/error`, `rate_limit_event` → kullanım,
  `result` → kullanım/hata. İlk çıktıya kadar `progress` `thinking` "Düşünüyor…" gösterilir, sonra "Düşündü"
  olur (uygulamalar gizler). Metin ya da araç çağrısı başladıktan sonra çağrı kendiliğinden tekrar edilmez.
- **Durdurma:** iptal → CLI'ya SIGINT, 3 sn'de çıkmazsa SIGKILL; araç çağrıları ve token iptal edilir; API turu
  kapatırken bekleyen izin kartlarını `expired` yapar.
- **Kullanım (harcamadan):** açılışta ve her turdan sonra (en sık dakikada bir) `claude -p /usage --output-format
  json --no-session-persistence --strict-mcp-config --tools "" --setting-sources ""` (model çağrısı yok:
  `num_turns 0`, `total_cost_usd 0`); satırlar (`Current session: 20% used · resets …`) pencereye çevrilir,
  `rate_limit_event` ile birleştirilip `worker.usage` olarak gider.
- **Claude girişi:** worker `claude auth status --json` (e-posta, plan) okur ve `worker.claude` ile bildirir
  (presence `claude`). Uygulama `POST /api/workers/claude/login` (yalnızca Mac'in kendisi) ile `claude auth login
  --claudeai`'yi arka planda başlatır: tarayıcıda giriş sayfası açılır, durum 3 sn'de bir okunur, 10 dk sonra süreç
  kapatılır. `POST /api/workers/claude/status` durumu yeniden okutur. Worker parola görmez.
- **Ortam:** izin listesi aynı (asla `ANTHROPIC_*`; `CLAUDECODE`, `CLAUDE_CODE_*`, `CLAUDE_AGENT_SDK_*`,
  `NODE_OPTIONS` geçmez); PATH'e Wecra'nın `searchPath` klasörleri eklenir (`~/.local/bin`, `/opt/homebrew/bin`, …),
  böylece Mac uygulamasından (launchd'nin kısa PATH'iyle) başlatılan worker da `claude`'u bulur.

Canlı deneme (`scripts/e2e-agent.ts`, özel API, 2 Claude çağrısı, sonnet/low, 2026-11-16): tur 1'de ajan
`list_aliases` → `view_alias` (ürün ambalajını doğru tarif etti) → `propose_plan` (3 kalem) → `schedule_content`
izin kartı; kart API'den 65 sn sonra onaylandı, zamanlama oluştu (80 sn, 1 491 çıktı tokenı). Tur 2 `--resume` ile
aynı oturumu sürdürdü (4 sn, önbellekten 20 K okuma). Kaydedilen akış: `test/fixtures/real-agent-turn.stream.jsonl`.

```sh
# özel API (kendi --persist-to'su; 8787 ve 8790 kullanılmaz), sonra:
STUDIO_E2E_API=http://127.0.0.1:8797 STUDIO_WORKER_TOKEN=<test token> STUDIO_E2E_STATE=$S/worker \
  STUDIO_E2E_OUT=$S/out pnpm --filter @studio/worker exec tsx scripts/e2e-agent.ts
```

## Reels (P6): `content.generate` (tür `reel`) ve `content.render` (`format: "mp4"`)

Bir Reels = bir `ReelSpec` (`packages/contract/src/reel.ts`) + 1080×1920 MP4 + kapak JPEG. Sürüm tek slayt
saklar: `<main data-artboard>` üzerinde `data-video-asset-id`, `data-cover-asset-id`, `data-duration-ms`,
`data-reel-recipe` ve `data-reel-spec-b64` (spec'in base64 JSON'u); slaytın görseli kapaktır. İçerik hash'i
spec'i ve video kimliğini kapsar, yani onay tam olarak o videoya verilir.

| Tarif             | Ne yapar                                                                                                                                                                  |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `motion_graphics` | Marka renkleri/fontlarıyla (brand.css) sahne sahne kinetik tipografi, isteğe bağlı ürün görseli, kapanış kartı (logo + CTA). Süre = sahneler (+1,8 sn kapanış).           |
| `footage_edit`    | Kullanıcının çekimi (ffmpeg ile 1080×1920'ye kırpılır, kendi sesiyle) üzerine kanca rozeti, zamanlı metin katmanları ve konuşmadan kelime altyazısı (saydam PNG kareler). |
| `narration`       | Türkçe seslendirme (macOS `say` "Yelda"; `ELEVENLABS_API_KEY` varsa ElevenLabs) + kelime senkron altyazı; isteğe bağlı müzik altta %16.                                   |

Akış: medya (çekim/ses/görsel) → çekimse konuşma dökümü → senaryo (Claude/Gemini; yoksa şablon, notta
yazılır; `reel.spec` verilirse AI yok) → seslendirme → kompozisyon HTML'i → Chromium kareleri (`window.__seek`)
**doğrudan ffmpeg'e akar** (bellekte tutulmaz) → kapak videodan alınır → MP4 + kapak (+ ses kaydı) varlık olarak
yüklenir → `reel` sürümü (`generated` / `manual_edit` / `ai_edit`). İlerleme adımları Türkçe; iptal Chromium
döngüsünü ve ffmpeg'i hemen durdurur, sürüm yazılmaz.

- **Düzenleme (AI yok):** `content.render` `{format: "mp4", reel: ReelSpecPatch}`: kanca, sahneler (metin+süre),
  metin katmanları (metin+başlangıç+bitiş), seslendirme metni (değişirse ses yeniden üretilir), kapanış, altyazı
  aç/kapa, çekim süresi. Reels'te `jpeg` render'ı hiçbir şey yapmaz; PNG/PDF açık bir hatayla reddedilir.
- **"Neyi değiştireyim?":** `baseVersion` + `instructions` ile `content.generate`: model mevcut planı yalnızca
  istenen yerde değiştirir; medya, çekim dökümü ve (metin değişmediyse) ses korunur.
- **Sohbet:** `generate_reel` aracı (tarif, `@video` / `@görsel` / `@ses`, süre, platformlar) ya da reel plan kalemi.
- **Platform sınırları:** Instagram Reels 3 sn–15 dk, Facebook Reels ≤ 90 sn (API), LinkedIn video ≤ 30 dk;
  Studio en fazla 90 sn render eder ve hedef platformlara göre kırpar; sorun varsa sürüm notunda yazar
  (`reelDurationIssues`). Dosya boyutu 50 MiB varlık sınırının altında kalsın diye bit hızı süreye göre düşer.
- **Biçim (bake-off 15/15):** H.264 High, yuv420p, 30 fps, 2 sn kapalı GOP (her anahtar kare IDR),
  bt709/tv, AAC 48 kHz stereo, `+faststart+negative_cts_offsets`, edit list yok, `-threads 1` (tekrarlanabilir).

**Araçlar.** `ffmpeg`: `STUDIO_FFMPEG_BIN` → `PATH` (Mac uygulaması login shell PATH'ini verir) →
`/opt/homebrew/bin`, `/usr/local/bin`, `~/.local/bin`, `~/.studio/bin` → deponun sabitlenmiş `ffmpeg-static`
6.0'ı (`spikes/video-bakeoff/tools`, yalnız geliştirme yedeği). Yoksa iş Türkçe hatayla biter:
`brew install ffmpeg`. Konuşma dökümü: `whisper-cli` (Homebrew `whisper-cpp`) + ggml modeli
(`STUDIO_WHISPER_MODEL` ya da `~/.studio/models/ggml-*.bin`); yoksa `GEMINI_API_KEY`; ikisi de yoksa video yine
üretilir ve sürüm notu nedenini ve kurulumu söyler.

Uçtan uca (özel API, AI ve ücretli API yok; her tarif için bir MP4 + düzenleme + iptal, 15 nokta denetimi):

```sh
STUDIO_E2E_API=http://127.0.0.1:8806 STUDIO_WORKER_TOKEN=<test token> STUDIO_E2E_STATE=$S/worker \
  pnpm --filter @studio/worker exec tsx scripts/e2e-reels.ts      # çıktılar docs/e2e/reels/
python3 scripts/verify-reels.py <mp4> --duration <sn>               # FFMPEG/FFPROBE ortamda
```

## İşin yaşam döngüsü (worker tarafı)

```
hub  job.dispatch {job, attempt} ─►  worker: job.ack  (kiralama başlar)
                                     handler(payload, ctx) çalışır
                                     ctx.progress() ─► job.progress   (kiralamayı uzatır)
                                     her 15 sn      ─► job.heartbeat  (çalışan işlerin listesi)
                                     bitince        ─► job.result     (önce outbox'a yazılır)
hub  job.result.ack ─►               outbox'tan silinir
hub  job.cancel     ─►               ctx.signal iptal edilir ─► job.result {status: cancelled}
```

- **Outbox:** Her sonuç hub `job.result.ack` gönderene kadar `STUDIO_STATE_DIR/outbox.json` dosyasında
  durur (varsayılan `~/.studio/worker`). Bağlantı koparsa yeniden bağlanınca, süreç yeniden başlarsa bir sonraki
  açılışta tekrar gönderilir; ack gelmezse 30 sn'de bir yeniden denenir. Hub ilk sonucu kabul eder,
  tekrarları yalnızca onaylar, böylece sonuç tam bir kez işlenir.
- **Yeniden bağlanma:** `hello` mesajı `activeJobIds` (çalışan + sonucu bekleyen işler) ve `concurrency`
  taşır. Hub listede olmayan ama bu worker'a atanmış işleri hemen kuyruğa geri koyar; listede olup
  kuyruğa dönmüş işleri geri verir (yeniden çalıştırmaz).
- **Aynı işin iki kez gelmesi:** Çalışan bir iş için gelen ikinci `job.dispatch` yalnızca ack'lenir; sonucu
  outbox'ta olan iş için sonuç yeniden gönderilir. Handler iki kez çalışmaz.
- **Kapasite:** `STUDIO_CONCURRENCY` (varsayılan 3). Hub fazlasını göndermez; gönderirse worker işi
  `job.release {reason: "busy"}` ile geri verir.
- **Hızlı şerit:** `STUDIO_LIGHT_CONCURRENCY` (varsayılan 2) kadar yuva hafif işlere ayrılır
  (contract `JOB_TYPE_LANES`: `content.check`, `media.analyze`, `insights.sync`, `comments.sync`,
  `schedule.publish`, `chat.turn` …); `STUDIO_CONCURRENCY` o zaman yalnızca ağır işleri sayar
  (`content.generate`, `image.generate`, `brand.analyze`). Worker bunu `hello.lightConcurrency` ile
  bildirir; hub ağır yuvalar doluyken de hafif işleri gönderir, ağır işi asla ayrılmış yuvaya koymaz
  (hafif iş boş ağır yuvayı kullanabilir). Şerit içinde sıra: önce öncelik, sonra FIFO. `0`: eski tek
  havuz. Alanı bilmeyen eski hub en fazla `STUDIO_CONCURRENCY` iş gönderir.
- **Düzgün kapanış (SIGINT/SIGTERM):** worker `worker.drain` gönderir (hub ona yeni iş vermez), çalışan
  işlerin sinyalini iptal eder ve her birini `job.release` ile geri verir (deneme hakkı yanmaz), gönderilmemiş
  sonuçlar için `STUDIO_SHUTDOWN_TIMEOUT_S` kadar bekler, sonra çıkar. İkinci sinyal hemen çıkar.
  `kill -9` ya da Mac'in uyuması gibi düzensiz bir kopuşta iş, hub'daki kiralama dolunca (60 sn) ya da worker
  yeniden bağlandığında kuyruğa döner; bu durumda deneme hakkı sayılır.

## Handler yazmak

```ts
import { z } from "zod";
import { defineHandler, RetryableError } from "../registry.ts";

export const myJob = defineHandler({
  payload: z.object({ brandId: z.string() }), // geçersiz payload handler'a hiç ulaşmaz
  async run(payload, ctx) {
    ctx.log("başladı");
    ctx.progress(0.1, "hazırlanıyor");
    const res = await fetch(url, { signal: ctx.signal }); // iptalde durur
    if (res.status === 429) throw new RetryableError("hız sınırı"); // hub deneme hakkı varsa yeniden kuyruğa koyar
    return { ok: true }; // job.output olarak D1'e yazılır
  },
});
```

`src/worker.ts` içindeki `createDefaultRegistry()` içinde `register("tür", handler)` ile eklenir;
kayıtlı türler hub'a `capabilities` olarak bildirilir ve hub yalnızca bu türleri gönderir. Kayıtlı olmayan bir tür
yine de gelirse iş `unsupported job type: …` hatasıyla başarısız olur. Kayıtlı türler: `demo.echo` (yavaş iş
taklidi), `chat.turn` ve `content.generate` (Claude oturumu varken; aşağıda).

## Dosyalar

| Dosya                                  | Görev                                                                                                                                                                                                                |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/main.ts`                          | Giriş noktası, ayarlar, sinyaller ve düzgün kapanış                                                                                                                                                                  |
| `src/worker.ts`                        | Kayıt defteri + runner + bağlantıyı birbirine bağlar                                                                                                                                                                 |
| `src/connection.ts`                    | WebSocket, `Authorization` başlığı, `hello`, ping, üstel geri çekilmeli yeniden bağlanma                                                                                                                             |
| `src/runner.ts`                        | Ack, handler çalıştırma, ilerleme, heartbeat, iptal, outbox, release                                                                                                                                                 |
| `src/registry.ts`                      | Tür → handler kayıt defteri, `JobContext`, `RetryableError`                                                                                                                                                          |
| `src/outbox.ts`                        | Onay bekleyen sonuçlar (bellek ve dosya)                                                                                                                                                                             |
| `scripts/smoke.ts`                     | Çalışan API'ye karşı uçtan uca kontrol (`demo.echo`)                                                                                                                                                                 |
| `scripts/e2e.ts`                       | Gerçek Claude ile uçtan uca kabul denemesi (özel API'ye karşı)                                                                                                                                                       |
| `scripts/selftest.ts`                  | Claude öz sınaması                                                                                                                                                                                                   |
| `src/agent.ts`, `src/agent-runtime.ts` | Claude ayarları; API istemcisi, kapı, sağlık durumu, renderer, kayıt                                                                                                                                                 |
| `src/claude/`                          | Başsız çağrı: `runner` (spawn, akış, iptal, zaman aşımı), `gate` (sıra, sınırda bekleme), `limits` (hata sınıfları), `health` (öz sınama), `usage` (pencereler), `models`                                            |
| `src/chat/`                            | `chat.turn`: `turn` (handler, oturum seçimi), `tools` (araçlar), `prompt` (rehber + bağlam), `skills`, `schema` (plan dönüşümü), `images`, `writer` (deltalar, parçalar), `mcp-bridge` (Gemini CLI için stdio köprü) |
| `src/mcp/server.ts`                    | Studio MCP sunucusu (Streamable HTTP, tur başına token, Host/Origin denetimi, uzun çağrılarda SSE)                                                                                                                   |
| `src/generate/`                        | `content.generate`: `handler`, `pipeline` (üret → render+denetim → eleştiri → düzelt), `prompt`, `schema`, `brand` (brand.css, gerçekler, nötr profil, dosya çözücü)                                                 |
| `src/usage-report.ts`                  | `worker.usage` çerçevesi (sözleşme biliyorsa gönderilir)                                                                                                                                                             |

Testler (`pnpm --filter @studio/worker test`) sahte soket ile çalışır: kayıt defteri, ack/ilerleme/sonuç sırası,
iptal, kapasite, düzgün kapanış, heartbeat ve ack gelmeyen sonucun yeniden gönderilmesi, bağlantı koptuğunda
üretilen sonucun yeniden bağlanınca gönderilmesi, dosya outbox'ının yeniden başlatmada korunması.

Claude tarafının testleri gerçek çağrı yapmaz: `test/fixtures/fake-claude.mjs` sahte bir `claude` ikilisidir
(argümanları, ortamı ve stdin'i kaydeder, verilen stream-json satırlarını basar). Kapsam: bu Mac'te bir gerçek
çağrıdan kaydedilmiş akış (`test/fixtures/real-structured-stream.jsonl`, yollar temizlendi), kullanım sınırı
(olaydan ve yalnızca metinden sıfırlanma saati), oturum hatası, bozuk/eksik çıktı, sonuçsuz çökme, eksik ikili,
zaman aşımı, iptal; ortam izin listesi ve bayraklar; kapı (sıra, sınırda bekleme ve devam, geçici hata
denemeleri, bekleme sırasında iptal); öz sınama ve önbelleği; duyurulan türler ve `worker.usage`; sohbet
turu (akış sırası, plan, soru, markasız konuşma, sınırda bekleme parçası, hata, iptal, model/efor seçimi);
görsel seçimi; plan dönüşümü; `content.generate` (sahte renderer ile akış, düzeltme geçişi, aynı işin
tekrarında sürümün yeniden kullanılması, Reels reddi) ve Chromium varsa gerçek render.

## Zamanlı yayın (P3)

`src/publish/`: `poller.ts` sabit aralıkla yoklamaz (API her istekte ücretli): bir sonraki zamanlamanın vakti
gelince (yerel kipte `due` yanıtındaki `nextAt`, bulut kipinde en erken bekleyen sipariş), Hub `hub.notify` deyince
(`schedules`: zamanlama oluşturuldu / taşındı / iptal edildi / şimdi yayınla; `publishing`: yayın ayarı değişti ya da
uygulama eşitleme istedi, ayar o an yeniden okunur) ve güvenlik ağı olarak en geç 5 dk'da bir tur atar; takip işi
varken (vakti gelmiş ama sonucu beklenen bulut siparişi, başarısız gönderim) 30 sn'de bir
(`STUDIO_SCHEDULE_POLL_INTERVAL_S`). Ayar en geç 5 dk'da bir okunur; tur sonucu yalnızca değişince ya da 9 dk'da
bir raporlanır. Bulut modunda bekleyen zamanlamaları sipariş
olarak gönderir (medya yüklenir, Instagram için PNG → JPEG çevrilir), taşınanları yeniden gönderir, iptal edilenleri
bulutta iptal eder, durumu geri çeker ve turu raporlar; zamanlamaya `delivery`/`cloudSyncedAt`/`lastError` yazar.
Bulut yoksa vakti gelen zamanlamayı kendisi yayınlar (`delivery: local`). `schedule.publish` işi (Şimdi yayınla) bulut
varken her zaman buluta gider. Canlı kontrol (FakeGraph, özel API, Meta'ya gerçek çağrı yok): `scripts/e2e-publish.ts`
(başındaki yorumdaki komutlar).
