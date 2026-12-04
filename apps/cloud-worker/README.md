# Bulut worker'ı (Aşama 4) — dağıtım kılavuzu

> **EMEKLİ (2026-12-04, maliyet nedeniyle).** Konteyner bir daha kullanılmayacak
> (`docs/raporlar/2026-12-04/MAC-ONCELIKLI-PLAN.md`, Aşama 1). Bulut API'sinde `CLOUD_WORKER`
> servis bağlantısı yok; bağlantı olmadığında Hub'ın uyandırma kancası (`apps/api/src/hub/cloud-wake.ts`)
> ilk satırında döner, hiçbir şey yapmaz, konteyner hiç başlamaz. Bulutta artık hiçbir üretim
> yapılmıyor: API'nin kendi koşucusu (`apps/api/src/cloud-run`) yalnızca sohbet yanıtlar; post,
> Reels, Wecra ve görsel işleri Mac'i bekler. Kod geçmiş için duruyor; aşağısı tarihî kayıttır.
> Dağıtılmış `studio-cloud-worker` Worker'ının ve imajının kaldırılması yöneticinin işidir.

**Durum (2026-12-04 öncesi): dağıtılmadı, dağıtılabilir.** Kod ve yapılandırma hazır, birim ve süreç
testleri geçiyor. İmaj bu Mac'te derlenemez (Docker yok); ilk gerçek derleme ve duman sınaması
aşağıdaki 4. adımda GitHub'da yapılır. Docker olmadan doğrulananlar ve hâlâ yalnızca gerçek
derlemede anlaşılacaklar en altta.

## Ne yapar

Mac kapalıyken işleri bulutta yapar: sohbet ve planlama (Gemini API anahtarıyla), HTML ve SVG
motorları, render (başsız Chromium), Reels (ffmpeg), istatistik ve yorum eşitleme. Wecra, Kod motoru,
Claude aboneliği ve Apple Vision isteyen işler Mac'i bekler (bugünkü gibi).

## Nasıl çalışır: yalnızca iş varken açık

```
iPhone → bulut API (Hub) ── iş kuyruğa girdi; bağlı hiçbir worker alamıyor, bulut worker'ı alabilir
                 │
                 └─ POST /wake (servis bağlantısı) → studio-cloud-worker (Worker + Durable Object)
                                                        └─ konteyneri başlatır
konteyner: öz sınama → Hub'a bağlanır → işleri alır → 5 dk işsiz kalınca kendisi kapanır → durur
```

- **Hub tarafı** (`apps/api/src/hub/cloud-wake.ts`): yeni iş açıldığında, bir worker ayrıldığında ya
  da bir işin kirası dolup kuyruğa döndüğünde bakar. Uyandırır yalnızca: bağlı (ve kapanmakta
  olmayan) hiçbir worker işi alamıyorsa **ve** bulut worker'ı alabiliyorsa. Bulut worker'ı zaten
  bağlıysa hiçbir şey yapmaz. Yeni işler için dakikada en fazla bir uyandırma. Servis bağlantısı
  yoksa (bugünkü durum) hiçbir şey yapmaz, veritabanına bile bakmaz.
- **Konteyner tarafı** (`src/host.ts`, `src/index.ts`): durmuşsa başlatır; çalışıyorsa oturumun
  kalan süresi kadar açık tutar ve "kapanırken mi geldi" diye 15 sn arayla en fazla 8 kez bakar.
- **Worker tarafı** (`apps/worker`): açılışta **kendini sınar** (`src/self-test.ts`: yazılabilir
  disk, Türkçe harfli fontlar, Chromium'un Türkçe metni gerçek bir fontla çizmesi, ffmpeg'in H.264
  kodlaması, gsap, beceriler, cihaz çerçeveleri). Kritik bir eksik varsa **Hub'a bağlanmadan, iş
  almadan** logda nedeniyle kapanır (çıkış kodu 1). Sonra `STUDIO_IDLE_EXIT_S=300` ile, çalışan iş ve
  Hub'ın onaylamadığı sonuç yokken 5 dakika geçince işleri geri verip düzenli kapanır (çıkış 0).
- **Marka fontları:** Mac'te yüklü olduğu için adıyla kullanılan marka fontlarını (`system: true`,
  marka kitinde "Bu Mac'teki font") Mac worker'ı bir kez markanın medyasına kopyalar
  (`sistem-fontu--<aile>--<dosya>`, yalnızca kullanıcının kurduğu fontlar; Apple'ın kendi fontları
  lisansı gereği Mac'ten çıkmaz). Bulut worker'ı işten önce bu dosyaları ve marka kitindeki aynı
  adlı font dosyalarını `/data/fonts`'a kurar; Chromium aileyi Mac'teki gibi adıyla bulur.
  Nötr varsayılanın Helvetica Neue'su yerine Helvetica ölçülerindeki Nimbus Sans kullanılır.
- **Cihaz çerçeveleri:** Apple'ın çerçeveleri git'e girmez. İmaj iş akışı `device_frames: true`
  ile onları R2'den alır, depodaki manifestle (SHA-256) denetler ve imaja gömer.

**Boş bir gün ≈ 0 istek:** zamanlanmış görev (cron) yok, yoklama yok, genel adres yok.

## Harcama güvenliği (kodda uygulanıyor, testle kanıtlı)

| Sınır                                      | Nerede                                     | Kanıt (test)                                                                        |
| ------------------------------------------ | ------------------------------------------ | ----------------------------------------------------------------------------------- |
| 5 dk işsiz kalınca kapanma (çıkış 0)       | worker `idle-exit.ts`, `main.ts`           | `apps/worker/test/cloud-process.test.ts` (gerçek süreç kendiliğinden 0 ile çıkar)   |
| Değer zinciri: wrangler `300` → worker     | `wrangler.jsonc` → `host.ts` → `config.ts` | `host.test.ts` "spend safety…", `idle-exit.test.ts` "the value the cloud host…"     |
| Saatte en fazla 6, günde 48 başlatma       | `host.ts` `start()`                        | `host.test.ts` "a crash loop for a whole day…" (24 saat dakikada bir uyandırma: 48) |
| Oturum en fazla 3 saat (uyandırma uzatmaz) | `host.ts` `wake()` / `restore()`           | `host.test.ts` "a wake keeps a running container only…", "…stopped in order…"       |
| Bozuk imaj iş almaz                        | worker `self-test.ts`, `main.ts`           | `cloud-process.test.ts` "stops with code 1 before connecting…"                      |
| Tek konteyner, cron yok, genel adres yok   | `wrangler.jsonc`                           | `host.test.ts` "no schedule, no public address, one container at most"              |

Bulunan ve düzeltilen açık (2026-12-04): eskiden her uyandırma 3 saatlik süreyi baştan başlatıyordu;
hiç boşa düşmeyen ve sürekli uyandırılan bir worker sonsuza kadar açık kalabilirdi. Artık oturum
başlangıcından en fazla 3 saat sürer, sonra SIGTERM ile düzenli kapatılır.

## Gereken sırlar ve değerleri nereden gelir (değerler bu depoya yazılmaz)

| Ad                                  | Nereye                      | Değer nereden                                                                                                                                                   |
| ----------------------------------- | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `STUDIO_WORKER_TOKEN` (zorunlu)     | Worker sırrı (6. adım)      | 1. adımda Studio'nun ürettiği `swt_…` worker anahtarı (bir kez gösterilir). Mac worker'ının anahtarı **kullanılmaz**.                                           |
| `ELEVENLABS_API_KEY` (isteğe bağlı) | Worker sırrı                | ElevenLabs paneli → API Keys (Mac'teki `apps/worker/.env`'deki değer). Yoksa bulutta Reels seslendirmesiz.                                                      |
| `GEMINI_API_KEY` (gerek yok)        | —                           | Konmaz: worker Gemini/OpenAI anahtarını API'nin şifreli kasasından okur (Ayarlar → Yapay zekâ).                                                                 |
| `CLOUDFLARE_API_TOKEN`              | GitHub depo sırrı (3. adım) | Cloudflare paneli → My Profile → API Tokens → Create Custom Token: Account › **Workers Containers › Edit** ve **Workers R2 Storage › Read**, yalnızca bu hesap. |
| `CLOUDFLARE_ACCOUNT_ID`             | GitHub depo sırrı (3. adım) | `pnpm --dir apps/cloud-worker exec wrangler whoami` çıktısındaki Account ID (gizli değil ama iş akışı sırdan okur).                                             |

`STUDIO_API_URL`, `STUDIO_WORKER_ID`, `STUDIO_IDLE_EXIT_S`, `MAX_SESSION_MIN`, `MAX_STARTS_PER_HOUR`,
`MAX_STARTS_PER_DAY` sır değil: `wrangler.jsonc` → `vars` içinde hazır (300 sn, 180 dk, 6, 48).

## Devreye alma: yöneticinin sırayla çalıştıracağı komutlar

Komutlar deponun kökünden (`/Users/burak/Desktop/Burak/Code/Studio`). Her adımın geri alması yanında.
Hiçbir adım tek başına iş yönlendirmesini değiştirmez; bulut worker'ı ancak 8. adımdan sonra devreye
girer. `<DAL>`: bu değişikliklerin bulunduğu dal; `<SHA>`: o dalın GitHub'daki son commit'i.

**0. Dalı GitHub'a it** (iş akışı GitHub'daki dosyayı çalıştırır).

```sh
git push origin <DAL>
```

_Geri alma:_ `git push origin --delete <DAL>`.

**1. Bulut worker'ına ayrı anahtar üret** (sahip hesabıyla, yakın tarihli parola doğrulamasıyla,
bulut kipindeki Studio'da): `POST /api/workers/tokens` gövde `{"name":"Bulut worker"}` — Studio MCP'de
`post_workers_tokens`. Yanıttaki `swt_…` değerini parola yöneticisine kaydet (bir kez gösterilir).
_Geri alma:_ anahtarı iptal et (`DELETE /api/workers/tokens/{id}`, MCP `delete_workers_tokens_by_id`);
bağlı soket 4004 ile kapanır.

**2. Cihaz çerçevelerini bir kez R2'ye koy** (Mac'te vendored klasörden; ~5 MB, ücretsiz katman).

```sh
node scripts/vendor-device-frames.mjs --check
(cd apps/desktop/resources/device-frames && tar -cf "$TMPDIR/device-frames-v1.tar" *.png LICENSE-*.rtf)
pnpm --dir apps/cloud-worker exec wrangler r2 object put studio-media/system/device-frames-v1.tar \
  --file "$TMPDIR/device-frames-v1.tar" --remote
```

_Geri alma:_ `pnpm --dir apps/cloud-worker exec wrangler r2 object delete studio-media/system/device-frames-v1.tar --remote`.
(Atlanabilir: imaj çerçevesiz de çalışır, çerçeveli tasarım bulutta yapılmaz.)

**3. GitHub depo sırları** (değerler sorulur, ekrana basılmaz).

```sh
gh secret set CLOUDFLARE_API_TOKEN
gh secret set CLOUDFLARE_ACCOUNT_ID
```

_Geri alma:_ `gh secret delete CLOUDFLARE_API_TOKEN && gh secret delete CLOUDFLARE_ACCOUNT_ID`, ve
token'ı Cloudflare panelinden iptal et.

**4. İmajı derle ve sına, itmeden** (GitHub'ın dakikaları; ücretsiz).

```sh
gh workflow run cloud-worker-image.yml --ref <DAL> -f device_frames=true -f push=false
gh run watch "$(gh run list --workflow cloud-worker-image.yml --limit 1 --json databaseId -q '.[0].databaseId')"
gh run download "$(gh run list --workflow cloud-worker-image.yml --limit 1 --json databaseId -q '.[0].databaseId')" -D "$TMPDIR/cloud-smoke"
```

Beklenen: dört duman sınaması yeşil; `$TMPDIR/cloud-smoke` içinde `post.jpg`, `reel.mp4` ve
`self-test.log` (görsel kontrolü senin). _Geri alma:_ gerek yok; hiçbir şey saklanmaz (eser 7 gün).

**5. İmajı Cloudflare'in kayıt deposuna it.**

```sh
gh workflow run cloud-worker-image.yml --ref <DAL> -f device_frames=true -f push=true
```

Çıktıdaki `registry.cloudflare.com/<ACCOUNT_ID>/studio-cloud-worker:<SHA>` adresini
`apps/cloud-worker/wrangler.jsonc` → `containers[0].image` alanına yaz, `image_build_context`
satırını sil, commit'le. Hiçbir şey başlamaz; yalnızca imaj saklanır.
_Geri alma:_ `pnpm --dir apps/cloud-worker exec wrangler containers images delete studio-cloud-worker:<SHA>`.

**6. Worker sırları** (ilk `secret put` Worker yoksa "create a new Worker…?" diye sorar: `y`; genel
adresi yoktur).

```sh
cd apps/cloud-worker
pnpm exec wrangler secret put STUDIO_WORKER_TOKEN     # 1. adımdaki swt_… değeri
pnpm exec wrangler secret put ELEVENLABS_API_KEY      # isteğe bağlı
```

_Geri alma:_ `pnpm exec wrangler secret delete STUDIO_WORKER_TOKEN` (ve `ELEVENLABS_API_KEY`).

**7. Bulut worker'ı ana makinesini dağıt** (Worker, Durable Object, konteyner uygulaması; konteyner
başlamaz, ücret doğmaz).

```sh
cd apps/cloud-worker
pnpm exec wrangler deploy
pnpm exec wrangler containers list      # uygulama görünür, 0 örnek
```

_Geri alma:_ `pnpm exec wrangler delete` (Worker, Durable Object ve konteyner uygulaması silinir).

**8. API'yi bağla (devreye alma).** `apps/api/wrangler.cloud.jsonc` dosyasına üst düzeyde ekle:
`"services": [{ "binding": "CLOUD_WORKER", "service": "studio-cloud-worker" }]`, sonra:

```sh
pnpm --filter @studio/api cf-typegen
cd apps/api && npx wrangler deploy -c wrangler.cloud.jsonc
```

Kod değişikliği gerekmez; Hub bağlantıyı görünce uyandırmaya başlar. (Bu dağıtım, Mac'ten
kopyalanan fontları medya kütüphanesinden gizleyen `sistem-fontu--*` kuralını da canlıya alır.)
_Geri alma:_ `cd apps/api && npx wrangler rollback -c wrangler.cloud.jsonc` (ya da `services`
satırını kaldırıp yeniden dağıt). Hub anında eski davranışa döner; bekleyen işler Mac'i bekler.

**9. Dene.** Mac'teki Studio'yu kapat, telefondan bir sohbet mesajı gönder, logu izle:

```sh
cd apps/cloud-worker && pnpm exec wrangler tail studio-cloud-worker
```

Beklenen: `cloud worker wake (job): {"action":"started"…}`; panelde Containers → studio-cloud-worker
→ Logs'ta `öz sınama geçti`, ardından cevap (soğuk açılış 10–60 sn); 5 dk sonra `idle for 300 s` ve
konteyner durur. Mac'i aç: işler yeniden Mac'e gider. _Geri alma:_ 8. adımın geri alması.

**10. Bütçe.** Ayarlar → Yapay zekâ'da aylık yapay zekâ tavanını koy (bulut worker'ındaki her
çağrıya uygulanır). Cloudflare paneli → Containers → bütçe uyarısı (ör. 10 $) koy.

## Tahmini aylık gider

Varsayım: Mac kapalıyken günde ~20 bulut işi, her biri 1–3 dk; `standard-1` (½ vCPU, 4 GiB,
8 GB disk); 30 gün. Workers Paid'in 5 $/ay ücreti zaten ödeniyor; aşağıdakiler onun üstüne.
Fiyatlar ([kaynak](https://developers.cloudflare.com/containers/pricing/), 2026-11-13): dahil 25 GiB-saat
bellek, 375 vCPU-dakika, 200 GB-saat disk; aşım 0,0000025 $/GiB-sn, 0,000020 $/vCPU-sn,
0,00000007 $/GB-sn. Bellek ve disk açık kalınan süre, işlemci yalnızca kullanılan süre ücretlenir.

| Senaryo                                                                   | Açık kalma  | Bellek | Disk   | İşlemci | Toplam     |
| ------------------------------------------------------------------------- | ----------- | ------ | ------ | ------- | ---------- |
| Gerçekçi: işler kümelenir (~6 oturum/gün, 2 dk ortalama iş, 5 dk bekleme) | ~73 dk/gün  | 1,09 $ | 0,02 $ | ≤0,27 $ | **~1,4 $** |
| Kötü: her iş ayrı oturum (2 dk iş + 5 dk bekleme + açılış)                | 7,5 dk × 20 | 2,48 $ | 0,10 $ | ≤0,27 $ | **~2,9 $** |
| En kötü: her iş ayrı, 3 dk                                                | 8,5 dk × 20 | 2,84 $ | 0,12 $ | ≤0,63 $ | **~3,6 $** |

Açılıştaki öz sınama oturum başına ~5–10 sn ekler (ayda < 0,1 $). Marka fontlarının ve medyanın
inişi R2'den, ücretsiz çıkışla. İstekler pratikte 0 $ (ay toplamı ~20–25 bin Worker, ~2 bin DO isteği;
dahil olan 10 milyon / 1 milyon).

**Toplam Cloudflare ek gideri: ayda ~1,5–3,5 $.** Yapay zekâ (Gemini API) ayrı; Ayarlar → Yapay
zekâ'daki aylık tavan bunu sınırlar.

**Teorik üst sınır** (tek konteyner, ayın her saati çalışırsa; ör. Mac bir ay kapalı ve kuyruk hiç
boşalmıyor): bellek ~25,7 $ + disk ~1,4 $ + işlemci 0–25,5 $ (boşta işlemci ücretlenmez) ≈
**27–53 $/ay**. `max_instances: 1` bunun üstüne çıkmayı engeller; çökme döngüsü günde 48 başlatmada
durur; boşa düşmeyen bir oturum 3 saatte kapatılır. Cloudflare bütçe uyarısı (10. adım) bu
senaryoyu erken gösterir.

## Docker olmadan doğrulananlar (2026-12-04)

- `.dockerignore`'un bıraktığı bağlamın kopyasında `pnpm install --frozen-lockfile --filter
  "@studio/worker..."` ve worker derlemesi geçiyor; Dockerfile'ın kopyaladığı her yol var.
- Paket yalnızca `sharp` ve `playwright-core`'u dışarıda bırakıyor; gsap paketin içinde.
- İmajın düzeni (`/app/apps/worker/{dist,node_modules,device-frames}`, `/app/agent`) yerelde kurulup
  paketli worker `--self-test --full` ile çalıştırıldı: beceriler, referans klasörü, 24 çerçeve
  bulundu; post ve 1 sn Reels üretildi; token yokken 1 ile çıkıyor.
- Playwright 1.65.1, `headless: true` için `chromium-headless-shell`'i seçer ve `--no-sandbox`,
  `--disable-dev-shm-usage` ekler (konteynerde root olmayan kullanıcı ve 64 MB /dev/shm sorun değil);
  `install --with-deps --only-shell` Debian 12'yi tanır.
- Türkçe metnin doğru fontla çizildiği DevTools (`CSS.getPlatformFontsForNode`) ile sınanıyor:
  `apps/worker/test/brand-fonts.test.ts` (marka dosya fontu, latin + latin-ext) ve imajda
  `--expect-font Montserrat` (adıyla kurulan font).

## Yalnızca gerçek derlemede / bulutta anlaşılacak riskler

- **Derleme:** pnpm 12'nin `npm -g` ile kurulup kilit dosyasını kabul etmesi (Mac'te aynı sürüm
  geçiyor); `fonts-urw-base35` paketinin adı ve Nimbus Sans'ın Türkçe harfleri (öz sınama
  "Helvetica Neue yerine" satırında görünür; kritik değil); imaj boyutu (~1–1,5 GB tahmin).
- **fontconfig:** `/data/fonts`'a sonradan kurulan fontu Chromium'un görmesi (her kurulumdan sonra
  paylaşılan Chromium yeniden başlatılıyor; duman sınaması 2 bunu adıyla kurulan Montserrat ile
  sınıyor); Helvetica Neue yerine Nimbus Sans'ın seçilmesi (`prefer` kuralı).
- **Cloudflare:** soğuk açılış süresi (imaj çekme + öz sınama), `setInactivityTimeout` ve
  `signal(15)`'in gerçek davranışı, konteynerden dışarı bağlantı (`enableInternet: true`),
  `blockConcurrencyWhile` içindeki `restore()`; ilk dağıtımdan sonra konteynerin birkaç dakika
  hazır olmaması.
- **Lisans:** Mac worker'ı kullanıcının kurduğu marka fontlarını markanın (özel) medyasına kopyalar;
  font lisansının sunucu kullanımına izin verdiği varsayılır (kit'teki lisans notu). İstenmezse
  Mac'te `STUDIO_MIRROR_SYSTEM_FONTS=0`.

## Bilinen eksikler

- **Mac kapalıyken zamanlama:** telefondan yeni bir zamanlama yapılınca bunu bulut yayıncısına
  gönderen worker'dır; Hub yalnızca kuyruktaki işler için uyandırır. Bulut worker'ı başka bir iş
  için uyanınca gönderir.
- **İstatistik ve yorum eşitleme** yalnızca bir worker bağlıyken kuyruğa girer.
- Saatlik başlatma sınırına takılan uyandırma, saat dolunca kendiliğinden başlar; günlük sınıra
  takılan ertesi güne kadar başlamaz (log: `"limit":"day"`).
- Apple'ın kendi fontlarıyla (Avenir Next, SF, Helvetica Neue) tasarlanan markalar bulutta yedek
  fontla çizilir; denetim `font-missing` uyarısı verir. Kalıcı çözüm: markanın font dosyasını kite
  eklemek.
- Kod motoru ve Wecra bulutta yok (bilerek).

## Sorun giderme

| Log satırı                                         | Anlamı / çözüm                                                                                           |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `öz sınama BAŞARISIZ (chromium)`                   | İmajda Chromium ya da sistem kütüphanesi eksik: iş akışını yeniden çalıştır, 4. adımın logu.             |
| `öz sınama BAŞARISIZ (ffmpeg)` / `(fonts)`         | İmaj eksik kurulmuş (apt paketleri): Dockerfile.cloud, yeniden derle.                                    |
| `öz sınama ✗ frames` (uyarı)                       | İmaj çerçevesiz derlendi: 2. adım + 5. adımı `device_frames=true` ile.                                   |
| `fonts: "X" bu markanın medyasında yok`            | Mac'te kullanıcı fontu değil (Apple'ın) ya da Mac henüz bu markayla çalışmadı: font dosyasını kite ekle. |
| `cloud worker wake (job): {"action":"throttled"…}` | Başlatma sınırı: saatlik ise kendiliğinden, günlük ise ertesi gün başlar.                                |

## Geliştirme

```sh
pnpm --filter @studio/cloud-worker test        # uyandırma / başlatma / oturum kuralları (Node)
pnpm --filter @studio/cloud-worker typecheck   # wrangler types --check + tsc
pnpm --filter @studio/worker exec vitest run test/brand-fonts.test.ts test/self-test.test.ts test/cloud-process.test.ts
pnpm --filter @studio/worker build && (cd apps/worker && node dist/main.js --self-test --full)
```

`wrangler deploy`, `wrangler secret`, `wrangler containers` ve iş akışını tetiklemeyi ajan
oturumundan çalıştırma: yönetici çalıştırır.
