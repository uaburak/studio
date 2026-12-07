# Studio paketleme ve sürümler (S3, P1, P2, P9)

Studio, depo klasörü, terminal, pnpm, Node ya da `../DesignerV2` olmadan çift tıklanarak açılan
bir uygulama olarak paketlenir: macOS'ta (Apple Silicon) `Studio.app`, Windows'ta (x64)
`Studio-Setup-<sürüm>.exe` kurucusu. Sürümler Wecra'daki gibi yayınlanır ve kurulu kopyalar
kendiliğinden güncellenir: Mac paketi **Developer ID** ile imzalı, sertleştirilmiş çalışma
zamanlı ve **notarize** edilmiştir; Windows kurucusu imzasızdır. Yayın:
[Sürüm yayınlamak](#sürüm-yayınlamak).

## Paketi oluşturmak

```sh
pnpm package                       # kökten (Mac); ya da: pnpm --filter @studio/desktop package
pnpm package -- --win              # Windows kurucusu (bu Mac'te, Wine gerekmez)
node apps/desktop/scripts/package.mjs --mac --win [--skip-build]
```

Gerekenler: `pnpm install` yapılmış depo ve Wecra düzenleyicisinin kopyası
(`apps/desktop/src/renderer/vendor/wecra-editor`, git'e girmez; `node apps/desktop/scripts/vendor-wecra.mjs`).
Mac paketi için internet gerekmez (Electron pnpm'in kurduğu kopyadan alınır); Windows paketi ilk
seferde Windows Electron'unu (`electron-v<sürüm>-win32-x64.zip`) ve NSIS'i electron-builder'ın
önbelleğine indirir (sağlama toplamları electron-builder'da sabit).

`scripts/package.mjs` sırasıyla:

1. `electron-vite build` (Wecra yoksa durur: paketlenen sürümde düzenleyici olmalı),
2. `out/package`: `main`, `preload`, `renderer` ve bağımlılıksız bir `package.json` (asar'a
   node_modules girmez),
3. her platform için: `scripts/build-host.mjs --platform darwin|win32 --arch arm64|x64` →
   `out/host` (aşağıda), sonra electron-builder (`apps/desktop/electron-builder.config.cjs`).

Çıktı (`apps/desktop/release/`, git'e girmez):

| Platform | Dosyalar                                                                                                                                            |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Mac      | `mac-arm64/Studio.app`, `Studio-<sürüm>.dmg` (ilk kurulum), `Studio-<sürüm>-arm64-mac.zip` (Squirrel.Mac'in kurduğu), `latest-mac.yml`, `.blockmap` |
| Windows  | `win-unpacked/`, `Studio-Setup-<sürüm>.exe`, `latest.yml`, `.blockmap`                                                                              |

Yineleme sırasında DMG'siz: `STUDIO_DMG=0 pnpm package`.

Simge: `apps/desktop/build/icon.svg`; yenisini koyup `node apps/desktop/scripts/make-icon.mjs`
çalıştır (`build/icon.icns`, `build/icon.png` ve Windows için `build/icon.ico` yeniden üretilir;
`--ico` yalnızca `.ico`'yu mevcut `icon.png`'den üretir). `Studio.exe`, kurucu ve kaldırıcı bu
`.ico`'yu taşır: electron-builder exe kaynaklarını JavaScript ile (resedit) düzenler, Wine ya da
rcedit gerekmez (`win.signExecutable: false` imzayı atlar ama simgeyi ve sürüm bilgisini yazar).

### Windows paketi bu Mac'te

- `build-host.mjs`, workspace'te kurulu paketlerden yalnızca `os` / `cpu` alanı hedefe uyanları
  kopyalar: Windows paketinde `@cloudflare/workerd-windows-64` (`workerd.exe`),
  `@esbuild/win32-x64` (`esbuild.exe`), `@img/sharp-win32-x64` (`.node` + libvips DLL'leri);
  Mac paketinde yalnızca darwin-arm64 olanlar. Windows ikililerinin Mac'te de kurulu olması için
  `pnpm-workspace.yaml` → `supportedArchitectures` (`os: [current, win32]`, `cpu: [current, x64]`).
  playwright-core saf JS'dir. Swift yardımcısı (`studio-vision`) Windows'ta yoktur.
- `electronDist` yalnızca Mac için pnpm'in Electron'unu gösterir; Windows'ta electron-builder
  aynı sürümün win32-x64 zip'ini indirir.
- NSIS: electron-builder'ın birleşik paketi (`toolsets.nsis: "1.2.1"`, makensis 3.12, arm64).
  Bu macOS'ta makensis iki şeye takılır, ikisini de `package.mjs` çözer: (1) C yerel ayarında
  iconv'un `wchar_t` dönüşümü ASCII dışını reddeder ve makensis `std::bad_alloc` ile çöker →
  `LC_ALL=en_US.UTF-8`; (2) makensis, eklenen dosyanın klasörünü 260 karakterlik bir tampona
  kopyalar ve pnpm deposunun uzun yolu derin bir kopyada (ajan worktree'leri) bunu aşar → şablon
  klasörü kısa bir sembolik bağ üzerinden verilir (`out/nsis-short-path`).
- `electron-winstaller` (Squirrel.Windows) gerekmez: hedef NSIS; `allowBuilds` içinde kapalı
  kalır.

## Paketin içi

```
Studio.app/Contents/
  MacOS/Studio                 Electron (sigortaları ayarlı)
  Resources/app.asar           uygulama: main, preload, renderer (Wecra dahil) — ~23 MB
  Resources/host/              sunucu, depodan bağımsız — ~250 MB
    manifest.json              sürüm, son göç, Chromium sürümü
    bin/node-shim.cjs          Node alt süreçlerine önce yüklenir
    bin/studio-vision          Apple Vision yardımcısı (apps/vision-helper, swift build -c release)
    device-frames/             Apple'ın cihaz çerçeveleri (git'te değil; scripts/vendor-device-frames.mjs)
    api/index.js, wrangler.json, migrations/   API'nin derlenmiş Worker paketi + D1 göçleri
    gateway/lan-gateway.mjs    yerel ağ geçidi
    worker/main.js             worker, esbuild ile düz JS (tsx yok)
    agent/skills/              sohbet ajanının skill'leri
    node_modules/              wrangler + miniflare + workerd, sharp, playwright-core
  Frameworks/                  Electron (~254 MB)
```

Toplam ~530 MB; zip ~135 MB.

## Alt süreçler: geliştirme ve paket

Düzen açıkça seçilir (`apps/desktop/src/main/host/layout.ts`): uygulama paketliyse paket düzeni,
değilse çalıştığı depo (ya da Ayarlar → Gelişmiş → Depo klasörü). Eski "sabit geliştirici
klasörü" geri dönüşü kaldırıldı; ikisi de yoksa sunucu açıkça hata verir.

| Süreç  | Geliştirme (depo)                                                                                | Paket (Studio.app)                                                                                                                                                                   |
| ------ | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Node   | giriş kabuğunun PATH'indeki `node`                                                               | uygulamanın kendi ikilisi, `ELECTRON_RUN_AS_NODE=1` + `--require host/bin/node-shim.cjs`                                                                                             |
| Göçler | `apps/api/node_modules/wrangler … d1 migrations apply DB --local --persist-to <durum>/api/state` | `host/node_modules/wrangler … --config <durum>/runtime/api/wrangler.json` (aynı `--persist-to`)                                                                                      |
| API    | `wrangler dev` (cwd `apps/api`, kaynak dosyalardan)                                              | `wrangler dev` derlenmiş `host/api/index.js` ile (`no_bundle`), yapılandırma ve wrangler'ın geçici dosyaları durum klasöründe (`runtime/api`), uygulamanın içine hiçbir şey yazılmaz |
| Geçit  | `apps/api/scripts/lan-gateway.mjs`                                                               | `host/gateway/lan-gateway.mjs`                                                                                                                                                       |
| Worker | `node --env-file-if-exists=<depo>/.env --import tsx src/main.ts` (cwd `apps/worker`)             | `host/worker/main.js` (cwd `<durum>/worker`), `.env` okunmaz, `STUDIO_SKILLS_DIR=host/agent/skills`                                                                                  |
| Tünel  | `tools/bin`, sonra PATH                                                                          | aynı                                                                                                                                                                                 |

Görsel yardımcısı (`studio-vision`, Apple Vision; etiketleme N12 ve etiket koruma U9): worker
önce `STUDIO_VISION_HELPER`'a, sonra kendi yanındaki `host/bin/studio-vision`'a (paket), sonra
depodaki `apps/vision-helper/.build/release/studio-vision`'a bakar. Geliştirmede bir kez
`swift build -c release --package-path apps/vision-helper` gerekir; `build-host.mjs` paket için
derler (Xcode yoksa uyarır, paket onsuz çıkar ve özellikler bunu Türkçe söyler).

Cihaz çerçeveleri (Apple'ın resmi "Product Bezels" PNG'leri, plan Faz C): Apple Design Resources
lisansı gereği **git'e girmez**. `node scripts/vendor-device-frames.mjs [--from <klasör>]` indirilip
açılmış klasörden (varsayılan `~/Library/Application Support/Studio/bezel-downloads/extracted`,
içinde `Bezel-iPhone-…/PNG/…` ve `Bezel-iPad-…/PNG/…`) dosyaları değiştirmeden
`apps/desktop/resources/device-frames/`'e (gitignore'da) kopyalar, lisans dosyalarını yanına koyar,
her çerçevenin ekran boşluğunu alfa kanalından ölçüp `packages/design-kit/src/device-frames/manifest.json`'a
yazar (git'te). `--check` yalnızca manifestteki her dosyanın klasörde ve aynı SHA-256 ile olduğunu
denetler. `build-host.mjs` klasörü `host/device-frames/`'e kopyalar; worker önce
`STUDIO_DEVICE_FRAMES_DIR`'e, sonra `host/device-frames`'e (paket), sonra depodaki klasöre bakar.
Klasör yoksa paket onsuz çıkar ve çerçeve araçları "Cihaz çerçeveleri yüklü değil" der.

Veri yeri değişmez: `~/Library/Application Support/Studio` (`api/state/v3/…` düzeni aynı;
veritabanı, R2 ve Durable Object dosyaları geliştirme ve paket arasında ortak). Göçten önce
veritabanı yedeği alınır (G5).

Node shim: Electron'un Node'u `process.versions.electron` bildirir; yargs gibi kütüphaneler bunu
görünce paketlenmiş Electron uygulamasında olduklarını sanıp wrangler'ın ilk argümanını atar.
Shim bu alanı siler. Worker, Claude/Gemini/Codex CLI'larının MCP köprüsünü başlatırken
`ELECTRON_RUN_AS_NODE=1`'i onlara da geçirir (yoksa CLI ikinci bir Studio açardı).

**RunAsNode sigortası açık kalır** (bilinçli takas): Mac'te Node kurulu olmasın diye alt
süreçler uygulamanın ikilisiyle çalışır. Bedeli: `ELECTRON_RUN_AS_NODE=1 Studio.app/…/Studio`
herkesin elinde Studio'nun izinleriyle (ör. Masaüstü erişimi verildiyse) çalışan bir Node olur.
Diğer sigortalar: çerez şifreleme açık, ASAR bütünlüğü açık, yalnızca asar'dan yükleme açık,
`NODE_OPTIONS` ve `--inspect` kapalı, file:// ek ayrıcalıkları kapalı.

## Bir veri klasörü, bir sunucu (P9)

Çocukları başlatmadan önce sunucu `~/Library/Application Support/Studio/host.lock` dosyasını
O_EXCL ile alır (pid + süreç başlangıç zamanı). İkinci bir Studio (ör. paket açıkken geliştirme
kopyası) çalışan sunucuya bağlanır; bağlanamıyorsa "Bu veri klasörünü şu an başka bir Studio
sunucusu kullanıyor…" der ve veritabanına dokunmaz. Süreci ölmüş ya da pid'i başka bir sürece
geçmiş kilit bayattır ve devralınır. Sunucu durunca kilit bırakılır.

## Sağlık (P9)

`GET /api/health` herkese özet döner (`status` yalnızca API ve veritabanı). Mac'in kendisi,
worker ve eşli cihazlar ayrıca `components` alır: veritabanı, medya deposu (R2), veritabanı
sürümü (göç seviyesi), worker, tuval çalıştırıcısı, anahtar kasası, bulut yayıncı (son eşitleme)
ve uzaktan erişim tüneli; her biri `ok` / `warn` / `fail` + Türkçe etiket ve açıklama. Ayarlar →
Gelişmiş → Sunucu sağlığı bunu gösterir. Yeni bir göç eklerken `apps/api/src/lib/health.ts`
`LATEST_MIGRATION` güncellenir (test hatırlatır).

## Ayrıca kurulması gerekenler: uygulama içi araçlar

Yeni bir Mac'e Studio.app kurmak yeter: Homebrew, Xcode / Komut Satırı Araçları ya da terminal
gerekmez. Studio'nun kullandığı ama içinde taşımadığı programlar **Ayarlar → Gelişmiş → Araçlar**'dan
(ya da sohbette "ffmpeg'i kur" diyerek, iPhone'dan da) resmi kaynaklarından kurulur. Hiçbir şey
kendiliğinden inmez; her kurulum kaynağı ve boyutu gösterilen açık bir eylemdir.

| Araç        | Ne için                     | Kaynak                                                                                                                                                                       | Doğrulama                                                         |
| ----------- | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Claude Code | Claude ile sohbet ve üretim | Anthropic'in yerel kurucu kanalı (`downloads.claude.ai/claude-code-releases/stable` → `manifest.json` → ikili; https://claude.ai/install.sh ne yapıyorsa o), Studio dağıtmaz | kanalın manifest SHA-256'sı + Anthropic Developer ID (Q6L2SF6YDW) |
| Gemini CLI  | Gemini (Google hesabı)      | npm kaydı `@google/gemini-cli` (tek parça paket), Studio'nun kendi Node'uyla (paket: Electron Node kipinde) çalışan bir başlatıcı                                            | npm `integrity` (sha512)                                          |
| Chromium    | görseller, Reels kareleri   | paketteki Playwright kurucusu (`playwright-core install --only-shell chromium`) → `<durum>/browsers`                                                                         | Playwright'ın kendi denetimi                                      |
| ffmpeg      | Reels                       | Martin Riedl'in imzalı ve notarize macOS derlemesi (arm64 + x64; ffmpeg.org'un macOS bağlantısı evermeet.cx yalnızca Intel ve imzasız)                                       | sabit SHA-256 + Developer ID (KU3N25YGLU)                         |
| Python      | kod motoru                  | astral-sh/python-build-standalone (CPython 3.12, sabit sürüm), ardından motorun paketleri PyPI'dan `<durum>/worker/code-engine/venv`'e                                       | sabit SHA-256; pip yalnızca wheel                                 |
| cloudflared | uzaktan erişim              | cloudflare/cloudflared GitHub sürümü (darwin arm64/amd64 tgz)                                                                                                                | sabit SHA-256                                                     |
| whisper.cpp | isteğe bağlı, yerel altyazı | macOS için hazır program yayımlanmıyor: uygulama içinden kurulamaz. Mac'te `whisper-cli` varsa `ggml-small` modeli Hugging Face'ten (ggerganov/whisper.cpp) indirilir        | sabit SHA-256                                                     |

Sürümler ve özetler tek dosyada: `packages/contract/src/tools.ts` (`TOOL_MANIFEST`; nasıl
yükseltileceği dosyanın başında yazar). `pnpm -C apps/worker tools:e2e [ffmpeg cloudflared python
gemini claude]` her aracı geçici bir klasöre gerçekten indirip doğrular, açar ve çalıştırır (gerçek
durum klasörüne dokunmaz; `STUDIO_TOOLS_E2E_PYPI=1` kod motorunun paketlerini de kurar).

Düzen: `~/Library/Application Support/Studio/tools/<araç>/<sürüm>/` (her kurulum `tools/.tmp/`'de
hazırlanır, doğrulanır ve yeniden adlandırmayla yerine konur), `tools/<araç>/current.json` (ne
kurulu), `tools/bin/<ad>` (geçerli sürüme sembolik bağ; yenisi geçici bağın üzerine yeniden
adlandırılır). Kaldır yalnızca Studio'nun kopyasını siler; Mac'te zaten olan (Homebrew, PATH) bir
araç "kurulu" sayılır ve üzerine asla kurulmaz. İndirdiğimiz ve doğruladığımız dosyaların karantina
işareti (`com.apple.quarantine`) kaldırılır.

Arama sırası (Mac uygulaması ve worker aynı, contract `pathWithTools`): `tools/bin`, sonra giriş
kabuğunun PATH'i, `/opt/homebrew/bin`, `/usr/local/bin`, `~/.local/bin`, `~/.studio/bin`. Ana süreç
sunucuyu başlatırken PATH'in başına `tools/bin`'i koyar ve worker'a `STUDIO_TOOLS_DIR` verir;
worker da kendi PATH'ine ekler, böylece yeni kurulan Claude Code / ffmpeg / Gemini CLI yeniden
başlatmadan kullanılır (Claude / Gemini kurulunca worker oturum durumunu yeniden okur ve iş
türlerini yeniden duyurur). cloudflared için sunucuyu yeniden başlatmak gerekir.

Kurulumlar worker işidir (`tool.install` / `tool.uninstall`, her zaman duyurulur), API'nin ulaştığı
her yerden başlatılabilir:

- `GET /api/tools` → `ToolsControl { tools: ToolStatus[], online, reportedAt, sent }` (canlısı:
  presence `tools`; worker bağlanınca, her işten sonra ve kurulum sürerken `worker.tools` bildirir)
- `POST /api/tools/refresh` → worker'a yeniden bakmasını söyler
- `POST /api/tools/{id}/install` `{ update?: boolean }` → 202 `Job` (ilerleme iş akışında ve
  presence `tools[].progress`'te; Mac'te zaten kurulu / kurulamaz olana 409)
- `POST /api/tools/{id}/uninstall` → 202 `Job`

Sohbet ajanının `list_tools` ve `install_tool` araçları var; `install_tool` önce izin kartı
gösterir ("ffmpeg kurulsun mu? Kaynak: …, ~29 MB"), onaylanınca işi başlatıp bitmesini bekler.
MCP sunucusunda kur / kaldır `confirm: true` ister. Bir özellik eksik araçla karşılaşınca ham hata
yerine "<araç> gerekli · Kur" gösterir (Reels → ffmpeg, kod motoru → Python, Claude / Gemini →
CLI'ları, uzaktan erişim → cloudflared, ilk açılış → Claude Code).

## Yapay zekâ anahtarları

Paketlenmiş uygulama depodaki `.env`'i okumaz. Worker'ın anahtarları:

- Gemini ve OpenAI: Ayarlar → Yapay zekâ (API'nin kasası; değişmedi).
- ElevenLabs, ses kimliği, eski usul bulut yayıncı ve `STUDIO_*` ayarları: durum klasöründeki
  `worker-env.json` (0600, her değer safeStorage ile şifreli). Ayarlar → Gelişmiş → Worker
  anahtarları'ndan girilir; adlar gösterilir, değerler asla.
- Geliştirme kopyası açılınca depodaki `.env`'in izinli adları (sağlayıcı anahtarları ve
  `STUDIO_*`; sunucunun kendi değişkenleri hariç) bu depoya **kendiliğinden** aktarılır; `.env`
  değişirse yeniden. Böylece paket aynı anahtarları bulur. Uygulama dosyayı kendisi okur; hiçbir
  değer kaydedilmez ya da gösterilmez.

Not: ad-hoc imzalı bir yerel derlemede (`pnpm package`) her yeni derleme macOS'a yeni bir uygulama
gibi görünür; Anahtar Zinciri "Studio Safe Storage" erişimini bir kez sorabilir ("Her Zaman İzin
Ver"). Yayınlanan sürümler Developer ID ile imzalı olduğundan güncellemeden sonra sormaz.

## Başlangıç, uyku, çökme kaydı, güncelleme (P2)

- **Mac açılınca Studio'yu başlat**: Ayarlar → Gelişmiş (yalnızca kurulu uygulama; macOS 13+
  giriş öğesi, onay isterse Sistem Ayarları → Genel → Giriş Öğeleri; Windows'ta kullanıcının
  `Run` kaydı, onay adımı yok).
- **Mac'i uyanık tut** (varsayılan açık): işler sürerken / bekliyorken ya da bir saat içinde
  zamanlanmış yayın varken uyku engellenir (ekran kapanabilir).
- **Çökme kaydı**: `crashReporter` yalnızca yerel, `~/Library/Application Support/Studio/logs/crashes`;
  hiçbir yere gönderilmez.
- **Hakkında**: "Sürüm x.y.z · Güncellemeleri denetle" satırı, kurulu / geliştirme kopyası,
  güncelleme durumu; güncelleme inmişse düğme "Yeniden başlat ve güncelle" olur.
- **Otomatik güncelleme**: [Güncelleme akışı](#güncelleme-akışı).

## Doğrulama: `--self-test`

Pencere açmadan, geçici bir durum klasörü, boş portlar, sahte Anahtar Zinciri ve kapalı yapay
zekâ ile sunucuyu başlatır; sağlık ucunu, boş veritabanının göçlerini, API ile marka + içerik
oluşturmayı, worker'ın ve gizli tuval çalıştırıcısının bağlanmasını denetler, her şeyi kapatır;
0 / 1 ile çıkar ve JSON rapor yazar. Çalışan Studio'ya ve gerçek veri klasörüne dokunmaz.

```sh
# geliştirme (önce: pnpm --filter @studio/desktop build)
cd apps/desktop && ./node_modules/electron/dist/Electron.app/Contents/MacOS/Electron . --self-test
# paket
apps/desktop/release/mac-arm64/Studio.app/Contents/MacOS/Studio --self-test
```

## Pencere açmadan yedek: `--backup-to`

Ayarlar → Gelişmiş → Yedekle'nin aynısını (veritabanı, medya, taslaklar, ayarlar, kasa anahtarı
dahil anahtarlar) penceresiz yazar; betik ya da zamanlanmış görev için. Tek satır JSON yazar,
0 (yazıldı) / 1 (yazılamadı) / 2 (Studio açık) ile çıkar. Studio açıksa çalışan uygulamayı
durdurmaz, "önce Studio'yu kapat" der. Aynı yoldaki eski yedek yalnızca yenisi tamamlanınca
değişir.

```sh
/Applications/Studio.app/Contents/MacOS/Studio --backup-to=/Volumes/Yedek/Studio-yedek.zip
```

## İmza ve yetkiler (Mac)

`electron-builder.config.cjs` ortam değişkenleriyle:

| Değişken                   | Ne yapar                                                                                                                             |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `STUDIO_SIGN=developer-id` | Anahtar Zinciri'ndeki "Developer ID Application: … (Q6GDNC3V8B)" ile imzalar (yoksa ad-hoc `-`)                                      |
| `STUDIO_NOTARIZE=1`        | (Developer ID ile) notarytool'un Anahtar Zinciri profiliyle notarize eder; profil `STUDIO_NOTARY_PROFILE`, varsayılan `glint-notary` |
| `STUDIO_DMG=0`             | DMG'yi atla (zip yeter)                                                                                                              |
| `STUDIO_APP_ID`            | paket kimliği (varsayılan `net.burakkoc.studio`; yayınlanmış bir uygulamada asla değiştirme)                                         |

`build/sign.mjs` (Wecra'daki gibi): electron-builder kimliği takımla bulur, codesign'a ise
sertifikanın SHA-1'ini verir — codesign adı ("Bilal koç") içindeki "ç" yüzünden eşleştiremez.
`@electron/osx-sign` paketin içindeki her Mach-O dosyasını (Electron yardımcıları, `host/` altındaki
workerd, esbuild, sharp'ın `.node` ve libvips'i, `bin/studio-vision`) aynı kimlikle, sertleştirilmiş
çalışma zamanıyla ve `entitlementsInherit` ile imzalar.

Yetkiler (`build/entitlements.mac.plist`, ana uygulama ve hepsi için aynı):

| Yetki                                                    | Neden                                                                                                                                                                                                                                                                                             |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `com.apple.security.cs.allow-jit`                        | V8'in JIT'i (MAP_JIT): Electron süreçleri, uygulamanın kendi ikilisiyle `ELECTRON_RUN_AS_NODE=1` çalışan alt süreçler (wrangler, yerel ağ geçidi, worker, MCP sunucusu, Gemini CLI başlatıcısı) ve workerd                                                                                        |
| `com.apple.security.cs.allow-unsigned-executable-memory` | MAP_JIT olmayan V8 / WebAssembly kod sayfaları (workerd'nin V8'i, worker'daki wasm: woff2, fzstd); olmadan workerd sertleştirilmiş çalışma zamanında açılmaz                                                                                                                                      |
| `com.apple.security.cs.disable-library-validation`       | Node alt süreçleri uygulamanın kendi sürecine yerel eklenti yükler. sharp'ınkiler derlemede bizim kimliğimizle imzalanır, ama sonradan kurulan araçlarınkiler (Gemini CLI'ın npm bağımlılıklarındaki hazır `.node` dosyaları) Q6GDNC3V8B imzalı değildir; kütüphane doğrulaması onları reddederdi |

Gerekmeyenler (eklenmedi): App Sandbox (Studio alt süreç olarak wrangler/workerd, worker ve CLI'lar
çalıştırır, `~/Library/Application Support/Studio`'ya yazar), `allow-dyld-environment-variables`
(alt süreçler `node-shim.cjs`'i `--require` ile alır, DYLD_* değil), Apple Events (osascript
yalnızca AppKit'in kendi JavaScript köprüsünü çalıştırır), kamera / mikrofon. Studio'nun başlattığı
programlar (claude, ffmpeg, cloudflared, python) kendi imzalı ayrı yürütülebilirlerdir;
sertleştirilmiş çalışma zamanı onları başlatmayı kısıtlamaz.

## Sürüm yayınlamak

```sh
pnpm release <x.y.z> <notlar.md> [--mac] [--win] [--dry-run] [--upload-only] [--no-notarize]
```

`apps/desktop/scripts/release.mjs`. Platform verilmezse Mac + Windows; `--mac` / `--win` yalnızca
o. Sürüm numarasının tek kaynağı `apps/desktop/package.json`; betik aynı numarayı
`apps/api/src/version.ts` (`API_VERSION`), `apps/mcp/openapi.json` (`info.version`) ve iPhone
uygulamasının `MARKETING_VERSION`'ına (`apps/apple/StudioIOS/Config/Base.xcconfig`) yazar. Numarayı
elle değiştirme.

Sırası:

1. **Ön denetimler** (sürüm değişmeden önce): temiz çalışma ağacı; yeni sürüm öncekinden büyük;
   Developer ID sertifikası (Q6GDNC3V8B) Anahtar Zinciri'nde; notarize profili
   (`xcrun notarytool history --keychain-profile glint-notary`); `gh auth status`; aynı etiket ve
   GitHub sürümü yok.
2. Sürüm dört dosyaya yazılır (hata olursa ya da `--dry-run`'da geri alınır).
3. `scripts/package.mjs` (`STUDIO_SIGN=developer-id STUDIO_NOTARIZE=1`): Mac'te imza + notarize +
   staple (birkaç dakika), Windows kurucusu.
4. Mac doğrulaması: `codesign --verify --deep --strict`, imzacı Developer ID (Q6GDNC3V8B) ve
   `runtime` bayrağı, `spctl -a -vv` → "source=Notarized Developer ID", `xcrun stapler validate`,
   Info.plist sürümü, `app-update.yml` → GitHub uaburak/studio, paketin `--self-test`'i.
   Windows: `win-unpacked/resources/app-update.yml` ve `workerd.exe`.
5. `gh release create v<x.y.z> --draft` ile dosyalar (DMG, zip, exe, `.blockmap`'ler, en sonda
   `latest-mac.yml` / `latest.yml`) **taslak** sürüme yüklenir; taslağı kurulu kopyalar görmez.
6. Sürüm commit'i (`Studio <x.y.z>`) ve `v<x.y.z>` etiketi; etiket GitHub'a gönderilir; taslak
   yayınlanır (`gh release edit --draft=false --latest`). Dalı ayrıca `git push` ile gönder.

`--dry-run` her şeyi yapar (derleme, imza, notarize, doğrulamalar) ama yüklemez, commit / etiket
atmaz, yayınlamaz: bunların komutlarını yazar ve sürüm dosyalarını geri alır. `--upload-only`
derlemeyi atlar, `release/` içindeki dosyaları yükler (yarıda kalmış bir yükleme; taslak varsa
`gh release upload --clobber`) ve kalan adımları yapar. `--no-notarize` yalnızca deneme içindir.

Bir kez, bu Mac'te (Wecra / Glint ile aynı): Developer ID sertifikası (Xcode → Settings → Accounts
→ Manage Certificates → +), `xcrun notarytool store-credentials glint-notary --apple-id <id>
--team-id Q6GDNC3V8B`, `gh auth login` (uaburak/studio'ya erişimli).

## Güncelleme akışı

`apps/desktop/src/main/updater.ts`, electron-updater ile:

- Kaynak: GitHub Releases, `uaburak/studio` (`publish: {provider: "github"}` → pakete yazılan
  `app-update.yml`). Uygulamada token yoktur. Depo özel olduğu sürece GitHub 404 döner: denetim
  sessizce "Güncelleme kaynağına şu an ulaşılamıyor." der, diyalog açılmaz. Depo herkese açık
  olunca (ya da sürümler herkese açık bir depoya taşınınca) güncellemeler kendiliğinden çalışır.
- Açılıştan ~15 sn sonra, sonra günde bir (saatlik bir tik uykuda kaçan günü yakalar; Mac
  uyanınca da). Bulunan güncelleme kendiliğinden iner; günlük denetim hiçbir şey göstermez
  (hatalar günlüğe yazılır).
- **Güncellemeleri denetle**: uygulama menüsünde ("Studio Hakkında"nın altında) ve Ayarlar →
  Hakkında'da. İlerleme ve cevap ("Studio güncel", sakin bir hata) üst çubuktaki hapta görünür;
  cevap birkaç saniye sonra kaybolur.
- İndirilince üst çubukta **Yeniden başlat ve güncelle** hapı, menüde aynı öğe. Zorlanmaz: Studio
  kapanınca da kurulur (`autoInstallOnAppQuit`).
- Yeniden başlatma Studio'nun normal kapanışıdır (`app.ts`): açık postun taslağı yazılır, tünel ve
  worker (iş bırakılır), sonra ağ geçidi ve API durdurulur; ancak bundan sonra `quitAndInstall`
  çağrılır ve Studio yeni sürümle açılır. Kapanış 30 sn içinde bitmezse uygulama yine kapanır,
  güncelleme bir sonraki çıkışta kurulur.
- Mac: Squirrel.Mac yalnızca çalışan uygulamayla aynı imzalı (Developer ID, Q6GDNC3V8B)
  güncellemeyi kurar; zip'i indirir. Windows: NSIS kurucusu sessizce çalışır; imza denetlenmez
  (`verifyUpdateCodeSignature: false`), `latest.yml`'deki sha512 denetlenir.
- Kapalı: geliştirme kopyası, `STUDIO_DISABLE_UPDATES=1`, Windows'ta kurucuyla kurulmamış kopya
  (yanında `Uninstall Studio.exe` yok). Ayarlar nedenini yazar.

## İlk kurulum

**Mac**: `Studio-<sürüm>.dmg`'yi aç, `Studio.app`'i `/Applications`'a sürükle. Notarize edildiği
için Gatekeeper uyarmadan açar (yalnızca "internetten indirildi, açılsın mı?" sorusu). Geliştirme
kopyası açıkken paketi açarsan paket çalışan sunucuya bağlanır (ikisi aynı veri klasörünü
kullanır); paketin kendi sunucusunu çalıştırması için önce geliştirme kopyasını kapat.
`pnpm package` ile bu Mac'te ad-hoc derlenen bir kopya karantinasız olduğundan doğrudan açılır;
onu başka bir Mac'e taşırsan Gatekeeper engeller (Sistem Ayarları → Gizlilik ve Güvenlik →
"Yine de Aç").

**Windows**: `Studio-Setup-<sürüm>.exe`'yi çalıştır. Kullanıcı başına kurulur (yönetici izni
gerekmez, varsayılan `%LOCALAPPDATA%\Programs\Studio`); ikinci sayfada klasör değiştirilebilir;
masaüstü ve Başlat menüsü kısayolu. Kurucu imzasız olduğundan **SmartScreen** ilk seferde "Windows
bilgisayarınızı korudu" der: **Ek bilgi → Yine de çalıştır**. Sonraki güncellemeler uygulamanın
içinden, sessizce kurulur (SmartScreen sormaz). Kaldırma: Ayarlar → Uygulamalar → Studio.
