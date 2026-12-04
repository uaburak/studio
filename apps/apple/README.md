# Studio — Apple tarafı

iPhone uygulaması (`StudioIOS`, %100 UIKit) ve onun arayüzsüz çekirdeği (`StudioKit`, Swift paketi).
Swift 6 dil modu (tam katı eşzamanlılık), üçüncü taraf bağımlılık yok, arayüz Türkçe.

Mac uygulaması burada değil: Electron uygulaması `apps/desktop`. Eski AppKit uygulaması (`StudioMac`)
kaldırıldı; özellikleri Electron'a taşındı.

## Yapı

| Klasör | İçerik |
| --- | --- |
| `StudioKit/` | Swift paketi (iOS 26+; testler için macOS 26+). Arayüz yok. |
| `StudioKit/Sources/StudioKit/Models` | `packages/contract` aynası: marka, marka kiti, profil, sosyal hesap ve token sağlığı, varlık, içerik/sürüm, kontroller, zamanlama ve yayın kayıtları, işler, presence, sohbet, plan, akış çerçeveleri, yapay zekâ harcaması |
| `.../Networking` | `APIClient` (async/await, tek hata türü `StudioAPIError`), `AuthProvider` + cihaz anahtarı (`DeviceTokenAuth`, Anahtar Zinciri), çok parçalı ve arka planda yükleme |
| `.../Pairing` | Mac'i bulma (`StudioBrowser`, Bonjour `_studio._tcp`), QR ve kodla eşleştirme (`PairingClient`, `PairingInvite`), adres seçimi: önce yerel ağ, sonra tünel (`MacLink`) |
| `.../Streams` | `JobStream`, `ConversationStream` (`?after=seq` ile kaldığı yerden devam), yeniden bağlanma |
| `.../Domain` | İçerik hash'i (`computeContentHash` ile bit bit aynı), görsel yuvaları, katmanlar ve yamalar, post düzenleme oturumu, kontroller, takvim, Reels, `@anma`, Türkçe tarih biçimleri |
| `.../Services`, `.../Sample` | Servis protokolleri ve gerçek API uygulamaları; `SampleBackend` (önizleme ve test için bellekte örnek veri) |
| `.../Shared` | Uygulama ile uzantıların ortak depolaması (`StudioSharedContainer`, `SharedDeviceTokenStore`), widget özeti ve önbelleği, `studio://open/...` bağlantıları, paylaşım kutusu (`ShareInbox`) |
| `.../Media` | Video yükleme kararı ve yeniden kodlama (`VideoUploadPlanner`, `VideoPreparation`), paylaşılan görselin hazırlanması (`ImagePreparation`) |
| `.../Wecra` | Wecra sayfasının şeması ve API iletimi (`WecraWeb`), tuval taslakları ve düzenleme kuralları, telefonun tuval worker'ı (Hub protokolü) |
| `StudioIOS/` | iPhone uygulaması (yalnızca iPhone, `TARGETED_DEVICE_FAMILY = 1`) |
| `StudioIOS/StudioIOS/Wecra` | Wecra motorunun `WKWebView` barındırıcısı, tuval düzenleyici ekranı, tuval worker'ının uygulama bağı |
| `WecraWeb/` | Telefonun Wecra sayfası (yalnızca yapıştırıcı kod; Wecra derleme anında eklenir, git'e girmez: "Wecra iPhone'da") |
| `StudioIOS/StudioShare` | Paylaşım uzantısı "Studio'ya gönder" (UIKit, `$(STUDIO_BUNDLE_ID).share`) |
| `StudioIOS/StudioWidget` | Widget (WidgetKit; zorunlu olarak SwiftUI, `$(STUDIO_BUNDLE_ID).widget`) |
| `scripts/` | `generate-ios-project.sh` (Xcode projesini üretir), `install-ios-device.sh` (bağlı iPhone'a kurar), `seed-local-api.sh` + `capture-fixtures.sh` (uygulamasız bir API'ye örnek veri ve StudioKit fixture'ları), `make-icon.swift` |

## Derleme ve test

Xcode projesi elle değil, sabit şablondan üretilir (dosya sistemiyle eşzamanlı gruplar; ayarlar
`StudioIOS/Config/*.xcconfig` içinde):

```sh
apps/apple/scripts/generate-ios-project.sh

swift test --package-path apps/apple/StudioKit
xcodebuild -project apps/apple/StudioIOS/StudioIOS.xcodeproj -scheme StudioIOS -configuration Debug \
  -destination 'generic/platform=iOS Simulator' build-for-testing
```

Simülatör derlemesi imza istemez. Kendi iPhone'una kurmak için:

1. `cp apps/apple/StudioIOS/Config/Local.xcconfig.example apps/apple/StudioIOS/Config/Local.xcconfig`
   ve içine Apple takım kimliğini (`DEVELOPMENT_TEAM`) yaz. Bu dosya git'e girmez; takım kimliği
   depoda hiçbir yerde tutulmaz.
2. Paket kimliği tek yerde: `Config/Base.xcconfig` → `STUDIO_BUNDLE_ID` (varsayılan
   `net.burakkoc.studio.ios`). Kendi takımın için değiştirmen gerekirse `Local.xcconfig`'te ez;
   Info.plist (`.pair`, `.refresh`) ve kod (arka plan görevi, yükleme oturumu, Anahtar Zinciri
   servisi) ondan türetir.
3. Xcode'da Run, ya da Xcode'da hesap oturumu yokken `apps/apple/scripts/install-ios-device.sh`
   (joker geliştirme profiliyle elle imzalar; varsayılan yalnızca kurar, açmaz).

### Paylaşım uzantısı ve widget için kurulum

Proje üç hedef imzalar: uygulama (`STUDIO_BUNDLE_ID`), paylaşım uzantısı (`….share`) ve widget
(`….widget`). Uzantılar uygulamanın eşleştirmesini (cihaz anahtarı) ve bazı dosyalarını kullanır;
bunun için iki ortak alan vardır, ikisi de paket kimliğinden türer:

| Ortak alan | Kimlik | Ne için |
| --- | --- | --- |
| Paylaşılan Anahtar Zinciri grubu | `<takım>.$(STUDIO_BUNDLE_ID).shared` | Uzantılar cihaz anahtarını okur (Mac'e bağlanır). |
| App Group | `group.$(STUDIO_BUNDLE_ID)` | Paylaşım uzantısının büyük yüklemeleri sayfa kapanınca arka planda sürer ve uygulama bitirir; widget'ın son özeti uygulamayla ortak durur; son marka ve "Ek uzak adres" uzantılarca okunur. |

Hangilerinin imzaya gireceğini `Config/Local.xcconfig`'teki `STUDIO_SHARING` seçer
(varsayılan `YES`; yetki dosyaları `Config/Entitlements/`):

- **`YES`** (ücretli Apple Developer takımı): ikisi de. developer.apple.com → Identifiers'da
  App Group `group.<paket kimliği>` kayıtlı olmalı ve üç App ID'de (uygulama, `.share`, `.widget`)
  App Groups açık olmalı. Xcode'un otomatik imzası (Signing & Capabilities) bunları takım ücretliyse
  kendisi kaydeder; elle yapılacaksa önce App Group, sonra üç App ID. Anahtar Zinciri grubu ayrıca
  kayıt istemez.
- **`KEYCHAIN`** (ücretsiz kişisel takım; `install-ios-device.sh` de böyle imzalar, joker profil App
  Group taşıyamaz): yalnızca Anahtar Zinciri grubu. Paylaşım ve widget çalışır; ama paylaşım
  sayfası yükleme bitene kadar açık kalmalı ("Arka planda sürsün" çıkmaz), widget özetini kendi
  klasöründe tutar, uzantılar son markayı ve "Ek uzak adres"i bilmez (markaları Mac'ten okur).
  Ücretsiz kişisel takımlar App Groups yeteneğini desteklemeyebilir; Xcode "Personal development
  teams … do not support the App Groups capability" derse bunu seç.
- **`NO`**: ikisi de yok. Uygulama aynen çalışır; paylaşım sayfası ve widget "Studio'yu aç ve
  iPhone'u Mac'e bağla" der.

Yeni sürümün ilk açılışında cihaz anahtarı uygulamanın kendi Anahtar Zinciri öğesinden paylaşılan
öğeye, "Ek uzak adres" ve son marka App Group'a taşınır; yeniden eşleştirme gerekmez. Paylaşılan
grup bu kurulumda yoksa uygulama eski öğeyle devam eder. Durum: Ayarlar → Gelişmiş → "Paylaşım ve
widget". Uzantılar Bonjour kullanmaz: son çalışan adresi, Mac'in yerel ağ adreslerini, sonra tüneli
dener (yerel ağ izni uygulamanınkidir; evin dışında tünel gerekir).

## iPhone uygulaması

- **Kök ekran sohbet**: tam ekran sohbet, soldan çekmece (Postlar, Takvim, Medya, Ürünler, Markalar,
  Mac durumu, geçmiş sohbetler, Ayarlar). Marka / model menüsü, araç adımları, onay / soru / plan
  kartları, fotoğraf, video ve dosya ekleme (eklenen videodan sohbette Reels istenebilir), Türkçe dikte.
- **Medya** (N21): markanın fotoğraf ve videoları; Fotoğraflar, kamera ve Dosyalar'dan yükleme.
  Sunucu `video/mp4` ve `video/quicktime`'ı 50 MB'a kadar alır: sığan video olduğu gibi gider, sığmayan
  (ya da ProRes / başka kap) telefonda `AVAssetExportSession` ile HEVC / H.264 mp4'e küçültülür
  (ilerlemeyle), 540p'de bile sığmayan (≈2 dakikadan uzun) video kırpılmasını isteyen bir uyarıyla
  reddedilir. Videoya uzun basınca "Bu çekimden Reels yap": masaüstündeki sohbet aracının yaptığı gibi
  `reel` içeriği + `content.generate` (`reel.recipe = footage_edit`, `clipAssetId`).
- **Ürünler** (N23): liste, ayrıntı / düzenleme, silme. "Fotoğrafla hızlı ekle": fotoğraf yüklenir,
  form açılır; Mac fotoğrafı Apple Vision ile okuyunca (N12) etiketteki yazıdan ad, etiketlerden
  etiket, (açıksa) yapay zekâ açıklamasından kısa açıklama boş alanlara önerilir. Medya'da bir
  fotoğraftan "Ürün olarak ekle" de aynı formu açar.
- **Paylaşım uzantısı** (N20): Fotoğraflar, Dosyalar ve diğer uygulamalardan en çok 10 görsel ve 3
  video "Studio"ya gönderilir: marka, sonra hedef — Medya, bir sohbet (yeni ya da var olan, isteğe
  bağlı mesajla) ya da bir postun boş görsel yuvası (tek fotoğraf; Mac yeni sürümü render eder).
  App Group varsa yüklemeler arka plan oturumunda sürer; sayfa kapanırsa sistem uygulamayı uyandırır,
  uygulama mesajı gönderir / yuvayı doldurur ve bildirir.
- **Widget** (N22): küçük, orta, büyük ve kilit ekranı (yuvarlak, dikdörtgen, satır). Onay bekleyen
  post sayısı (tüm markalar), sıradaki yayınlar (saat, marka; orta / büyükte küçük resim), yayını
  başarısız olanlar. Dokununca ilgili ekran (`studio://open/...`). Mac'ten 20 dakikada bir (sıradaki
  yayın daha yakınsa ondan hemen sonra) okunur; Mac'e ulaşılamazsa son özet "Son: 14:05" notuyla
  gösterilir. Uygulama veri değişince ve arka plana geçince widget'ı yeniler.
- **Postlar ve post ayrıntısı**: ızgara, hash doğrulamalı onay, kontroller listesi ve onay uyarısı,
  açıklama düzenleme, yuva doldurma, zamanlama, "Neyi değiştireyim?". Tuvalde düzenlenmiş postlar
  derlemede Wecra varsa telefonun Wecra tuvalinde açılır ("Tuvalde düzenle", aşağıda "Wecra
  iPhone'da"); yoksa telefonda salt-okunurdur ("Mac'te düzenle"). Reels ayrıntısında **Müzik** (hareketli grafik ve
  seslendirmeli tarifler): şu anki parça, "Değiştir" menüsünde markanın ve genel kütüphanenin parçaları
  (`GET /api/music/tracks`, menü açılınca okunur) ve "Müziği kapat"; seçim `content.render` (`mp4`,
  `reel.music.trackId`) ile yeni sürüm olur, geri alınabilir. Kütüphane yönetimi (yükleme, etiket) Mac'te.
- **Plandan takvime**: onaylanmış planın sohbetteki kartında "Onaylananları zamanla (N)": hesap seçimi,
  sunucunun ön kontrolü (`POST /api/plans/{id}/schedule`, `dryRun`: her postun günü ve saati, kontrol
  sorunları, atlanan onaysız post sayısı), onaydan sonra zamanlama. Sahip ve kendi markasında Admin;
  müşteride yok.
- **Hesap bağlama (bulut, sahip)**: Ayarlar → Hesaplar → "Hesap bağla": form açılınca bulutun
  ayarı okunur (`GET /api/social-accounts/oauth/config`): App / Client ID buluttan dolu gelir (yoksa
  Mac'in paylaştığı değer); bulut o ID'nin secret'ını tutuyorsa (`secretConfigured`) secret alanı
  gösterilmez, istenmez, gönderilmez (başka bir ID yazılınca geri gelir); tutmuyorsa secret bir kez
  gönderilir, telefonda saklanmaz → `POST /api/social-accounts/oauth/start` (`returnTo: "app"`;
  parola yeniden doğrulaması oturum kancalarıyla) → giriş sayfası `ASWebAuthenticationSession`'da
  (callback şeması `studio`) açılır; API kodu kendi tarafında takas edip tarayıcıyı 303 ile
  `studio://oauth-done?flow=…&status=…`'a gönderir (kod / jeton taşımaz), sayfa kendiliğinden kapanır
  ve **yalnızca bu uygulamanın başlattığı akışın kimliğiyse** akış bir kez okunur (bağlantıdaki durum
  güvenilmez; başka kimlik: kendi akışına son bir bakış, sonra iptal). Sayfa açıkken 2 sn'lik izleme
  yalnızca yedek (kapanınca hiçbir şey yoklanmaz; 5 dakika sınırı) → Meta'da Sayfa seçimi
  (`…/confirm`). `studio://oauth-done` uygulamanın diğer bağlantılarıyla (`open`, `pair`, `invite`)
  çakışmaz; dışarıdan açılırsa hiçbir şey yapmaz. Mac'e eşleşmiş telefonda bağlama Mac'te kalır;
  Admin'e "sahibin yapması gerekiyor" notu.
- **Kontroller**: marka ayarındaki kontrol listesi sözleşmenin kimliklerinin tamamı ("Görselden
  okuma", `visual.vision` dahil). Ayarlar bütün olarak yazılır (PUT), bu yüzden telefon tanımadığı
  kontrol kimliklerini, adlandıramadığı sıkılığı ve bilmediği alanları geldiği gibi geri gönderir: Mac'te
  kapatılan bir kontrol telefondan kayıtla açılmaz. Postun Kontroller listesinde görselden okunan
  bulgular (`evidence.rule: "vision"`) slaytı, görüldüğü yeri ("Slayt 1 · headline · başlık, sol üst")
  ve "AI · görsel" etiketini gösterir.
- **Takvim**: aylık ızgara, zamanlanmış postlar, iptal.
- **Bildirimler**: biten işler, onay / soru bekleyen sohbetler, yayın sonuçları; arka planda yenileme
  önce yerel adresleri, sonra tünel adresini dener. Gerçek push yok (Apple Developer üyeliği bekliyor, S8).
  Yalnızca sahibe (Y13): sosyal hesap jetonu 7 gün içinde doluyorsa ya da geçersizse hesap başına günde
  en çok bir bildirim; jeton bekleyen bir zamanlamadan önce doluyorsa (ya da ölmüşse) daha acil
  "Zamanlanmış post yayınlanamayacak". Aynı arka plan yenilemesinde, hesaplar en sık 4 saatte bir,
  zamanlamalar yalnızca riskli hesap varken okunur; dokununca Ayarlar → Hesaplar açılır.

## Wecra iPhone'da

Wecra (sahibin tasarım motoru: `engine.wasm` + düzenleyici) Mac'te Electron sayfasında çalışır: post
düzenleyicinin tuvali ve gizli tuval çalıştırıcısı (`canvas.read` / `apply` / `create` …),
`apps/desktop/src/renderer/features/{post-editor/wecra,canvas-runner}`. Telefon aynı motoru ve **aynı
Studio kodunu** çalıştırır; yeniden yazılmış bir motor ya da ikinci bir kayıt yolu yoktur.

**Karar: `WKWebView` içinde yerel paketlenmiş sayfa.** Wecra'nın motoru WebAssembly + WebGL 2 / WebGPU
ile çizen bir web motorudur; iOS'ta bunu çalıştırabilen tek yer WebKit'tir. Sayfa `apps/apple/WecraWeb`
(yalnızca bizim yapıştırıcı kodumuz: köprü, telefonun font servisi, çizim / düzenleme / iş giriş
noktaları); Wecra'nın kendisi ve Studio'nun tuval kodu (`save.ts`, `bundle.ts`, `fonts.ts`,
`canvas-runner/run.ts` …) masaüstünden olduğu gibi içe aktarılır ve masaüstünün Vite'ı ile tek klasöre
paketlenir. Uygulama sayfayı `studio-wecra://app/` şemasından sunar (`WecraSchemeHandler`):

- sayfanın dosyaları uygulama paketindeki `WecraWeb/` klasöründen (Wasm `application/wasm` ile);
- `/api/…` uygulamanın bağlı olduğu Studio API'sine iletilir, oturum / cihaz anahtarı **burada**
  eklenir; sayfa hiçbir jeton görmez (Mac'in `studio://` protokolünün yaptığı gibi). Sayfa API'yi
  kendi kökeninden çağırdığı için CORS da yoktur; şema WebKit'te güvenli bağlamdır (`crypto.subtle`).
  WebKit özel şema işleyicisine Blob ya da dosyalı FormData gövdesini hiç vermez: sayfanın API
  istemcisi (`render.ts` `withBytesBody`) bunları WebKit'in kendi multipart kodlamasıyla baytlara
  çevirip gönderir (yoksa kaydın renderları, görselleri ve paketi API'ye boş giderdi);
- köprü: uygulama → sayfa `callAsyncJavaScript` ile `window.wecraHost.call(ad, parametreler)` (JSON
  yanıt), sayfa → uygulama `wecra` mesaj işleyicisi (hazır, ilerleme, düzenleyici durumu); baytlar
  base64.

Mac'in ana süreci yerine sayfa telefonda kendi köprülerini kurar: `window.designer.fonts` (yüklü font
yok; Google Fonts kataloğu ve dosyaları Mac'teki gibi) ve `window.studio.fonts.brand` (markanın font
dosyaları; yüzleri Mac'in okuyucusuyla, `main/sfnt.ts`, kendi tablolarından okunur, `latin` +
`latin-ext` alt kümeleri tek fonta birleştirilir). Marka fontları buluttan, markanın medya
kütüphanesindeki dosyalardan gelir (marka kitinin rolleri, `/api/assets/{id}/content`). Google Fonts
Mac'teki Wecra'nın yolundan gelir (`fonts.google.com/metadata/fonts` kataloğu, ailenin `METADATA.pb`'si
ve google/fonts deposundaki TTF; depoda yoksa Google'ın indirme listesi): sayfa bu adreslere kendisi
gidemez (CORS, kalıcı olmayan web veri deposu), uygulamaya sorar — `studio-wecra://app/fonts-net/<host>/…`
yalnızca Google'ın font adreslerine gider ve `WecraFontNet` (StudioKit) yanıtı diske (Caches/WecraFonts)
yazar: bir aile bir kez iner, sonra çevrimdışı da çalışır; katalog haftada bir arkada yenilenir.
Belgenin kullandığı bir aile ne markada ne Google'da ne Wecra'nın paketindeki Inter'de varsa metin
Inter'le çizilir ve Mac'teki kural geçer: o belgeden sürüm oluşmaz.

Motor iOS'ta WebGPU'yu kendi platform kuralıyla kapatır (`gfx.ts`: "mobile") ve WebGL 2 ile çizer;
Mac'te Electron WebGPU ile çizer. **Doğrulama (simülatör, iPhone 17 / iOS 27):** `probe` → WebGL 2
(Apple GPU), WebAssembly, WebGPU var, güvenli bağlam, `DecompressionStream`, `OffscreenCanvas`.
`IOSWecraEngineTests` Mac'in Electron'da ürettiği belgeyi (Montserrat — marka fontu yolu, WOFF2 +
alt küme birleştirme — Inter, şekiller, görsel; iki 1080×1350 kare) telefonda açar, 2x PNG dışa aktarır
ve Mac'in PNG'leriyle piksel piksel karşılaştırır (sınır: ortalama fark < 0,5/255, 64'ten büyük farklı
piksel < %0,1; ölçülen: 0,001/255 ve %0,0016 — yalnızca birkaç kenar pikseli).

**Tuvalde düzenleme (post ayrıntısı → "Tuvalde düzenle").** Wecra belgeli bir sürümde (sahip ve Admin;
müşteride yok) `WecraEditorViewController` açılır: ortada Wecra'nın kendi tuvali (Mac'teki gibi
`EditorApp`, gömme kipinde yalnızca tuval; Wecra'nın `CanvasController`'ı dokunmayı kendisi işler:
dokun → seç, sürükle → taşı, tutamaçlar → ölçekle, iki parmak → yakınlaştır / kaydır), çevresi yerli
UIKit: üstte Kapat · başlık ve durum · Kaydet; altta Geri al, Yinele, Katmanlar (sayfa: kareler ve
katmanlar, dokun → seç ve yakınlaş, kaydır → gizle / göster, sil), Metni düzenle (seçili metin iOS
klavyesiyle bir sayfada; tek geri alma adımı), **Biçim**, Çoğalt, Sil; "…" menüsünde Sığdır, Seçime
yakınlaş, Güvenli alanlar (aç / kapat), Öne getir / Arkaya gönder, Göster / gizle ve "Kareleri PNG
olarak paylaş" (2x). **Biçim** menüsü açıldığı anda seçime göre kurulur: metinde Yazı boyutu (Büyüt /
Küçült, boyut listesi, "Boyut gir…"), Hizalama (Sola, Ortaya, Sağa, İki yana) ve Yazı rengi; şekilde
Dolgu rengi, karede Arka plan rengi; renkler markanın onaylı kitinden (dokümandaki "Marka/<token>"
stiline `apply_style` ile bağlanır — Mac'in brand-styles.ts'i gibi —, stil yoksa düz `#RRGGBB`);
"Markanın medyasından": seçili şekli / görsel katmanını görselle doldur ya da değiştir
(`place_image`, dolgu görsel olur) veya görseli seçili katmanın karesine (yoksa görünen kareye)
ortalanmış yeni katman olarak ekle (karenin en çok %60'ı, oranı korunur). Hepsi Wecra'nın kendi araç
yüzeyiyle (`update_nodes`, `apply_style`, `place_image`; Mac'te yapay zekânın kullandığı araçlar),
her biri tek geri alma adımı; motora yama yok. Güvenli alanlar Mac'in safe-areas.ts'i (motorun tuval
süsü: katman değil, dışa aktarılmaz, kaydedilmez; hikâye ve Reels'te açık başlar). Kayıt modeli Mac'inkinin
kendisidir (`WecraPostSession`, session.ts): her düzenleme önce bu iPhone'daki taslağa yazılır
(`CanvasDraftStore`, hesap kapsamına özel `Application Support/WecraDrafts/<kapsam>`; API çağrısı
yok), Kaydet ve değişiklikle Kapat `manual_edit` sürümü yapar (renderlar, görseller varlık olarak,
paket, `content.check`); geri alıp sürüme dönünce taslak silinir; kareler postun biçimine uymazsa ya
da bir font eksikse sürüm oluşmaz, taslak kalır; eski sürümde yapılmış ya da kilitli posttaki taslak
sorulur. Salt okunur kuralı Mac'in `editLock`'u (`CanvasEditLock`): yayınlandı / yayınlanıyor / AI
çalışıyor / eski sürüm her zaman, onaylı ve zamanlanmış post "Düzenle" onaylanana dek (sürüm
kaydedilince onay kalkar). Tek fark sunucunun kuralı: telefon `expectedCurrentVersion` gönderir;
bu arada başka bir sürüm kaydedildiyse 409 gelir ve "Benimkini kaydet" (o sürümün üstüne) ya da "Yeni
sürümü aç" (değişiklikler taslakta) sorulur. Uygulama arka plana geçerken taslak hemen yazılır.

**Telefon, tuval işleri için worker (Mac kapalıyken).** Uygulama öndeyken, bulutta sahip ya da Admin
oturumuyla ve derlemede Wecra varken telefon Hub'a `GET /api/hub/canvas` ile bağlanır
(`CanvasWorkerClient`, `PhoneCanvasWorker`): worker protokolü Mac'in tuval yürütücüsüyle aynı (hello,
ack, ilerleme, heartbeat, sonuç onaylanana dek saklanır, iptal), worker jetonu değil hesabın oturumu
kullanılır. Yalnızca `canvas.read` / `canvas.apply` / `canvas.create` (`DEVICE_CANVAS_JOB_TYPES`;
`canvas.session` Mac'in oturum sunucusuna gider, `canvas.import` Mac'teki dosyaları okur), tek seferde
bir iş, gizli bir Wecra sayfasında Mac'in `runCanvasJob` koduyla. Hub tarafı (`hub.ts` `/device-worker`):
müşteri oturumu reddedilir, Admin'in telefonu yalnızca kendi markalarının işlerini alır, **Mac'in tuval
çalıştırıcısı bağlıyken telefona hiç tuval işi verilmez** (Mac dolu olsa da iş Mac'i bekler), oturum
bitince soket kapanır. Arka plana geçerken süren iş 20 sn içinde bitmezse `job.release` ile bırakılır ve
Hub onu hemen yeniden kuyruğa alır (sürüm işin en sonunda oluştuğu için yarım kayıt olmaz);
`BGProcessingTask` kullanılmaz (WebKit arka planda askıya alınır). Tuval düzenleyici açıkken worker
durur (telefonda tek Wecra motoru). Ayarlar → Hakkında → Wecra'dan kapatılabilir. Hesap da hemen
karar verir: uygulama açıkken giriş yapılınca worker başlar, çıkışta (ya da oturum düşünce, rol
değişince) durur — her baştan bağlanmada (`IOSAppModel.onConnectionReset`) yeniden sorulur, başka
hesabın bağlantısı (başka API istemcisi) önce durdurulur ve onun gizli sayfası yeniden kullanılmaz.

**Paketleme (Wecra asla git'e girmez).** Wecra kapalı kaynaktır, bu depo herkese açıktır. Sayfa her
derlemede Xcode'un "Wecra (iPhone)" aşamasında (`scripts/build-wecra-web.sh` →
`WecraWeb/build.mjs`) Wecra'nın bu Mac'teki kopyasından üretilir: önce bu kopyanın
`apps/desktop/src/renderer/vendor/wecra-editor` klasörü, yoksa (git worktree) ana çalışma ağacınınki,
ya da `STUDIO_WECRA_EDITOR`. Çıktı yalnızca DerivedData'ya (`$PROJECT_TEMP_DIR/WecraWeb`, parmak izi
değişmedikçe yeniden derlenmez) ve uygulama paketine yazılır; depoya hiçbir Wecra dosyası ya da ondan
türeyen dosya girmez. Kopya, Node ya da `apps/desktop/node_modules` yoksa uygulama Wecra'sız derlenir
ve özellik kapalı gelir (`WecraWebHost.isAvailable`); `Config/Local.xcconfig`'te `STUDIO_WECRA = NO`
bilerek kapatır. Bu aşama proje dışındaki dosyaları okuduğu için uygulama hedefinde
`ENABLE_USER_SCRIPT_SANDBOXING = NO`. Test hedefinin "Wecra reference (Mac)" aşaması
(`scripts/wecra-mac-reference.mjs`) aynı sayfayı Electron'da (Mac uygulamasının çalışma ortamı)
açıp piksel testinin referansını `StudioIOS/build/wecra-reference`'a (gitignore) yazar; Electron yoksa
test nedenini söyleyip atlanır.

## Roller: tek uygulama (Süper admin, Admin, Müşteri)

Ayrı müşteri uygulaması yok (eski `StudioClient` kaldırıldı). StudioIOS, giren hesabın rolüne göre
arayüzünü kurar (`GET /api/auth/me` → `access`; StudioKit `RoleSurface`, `AccountSession.access`):

- **Süper admin** (`owner`): bugünkü uygulama, her şey.
- **Admin** (`member`): yalnızca atanmış markaları (marka seçici, Markalar listesi sunucudan süzülü); ajan ve
  üretim tam. Gizli olanlar: Mac durumu, eşleştirme / uzak erişim / cihazlar / araçlar, genel yapay zekâ ve
  bütçe, yayın ayarları, yeni marka, Admin ekleme. Sosyal hesap bağlama yerine "Bu bağlantıyı sahibin yapması
  gerekiyor." notu. İş akışı (`/api/jobs/stream`) seçili marka için açılır.
- **Müşteri** (`client`): sade çekmece: Profil, Onay bekleyenler, Takvim, Sonuçlar, Malzeme gönder; altta
  ajansla sohbetleri (`/api/client/conversations…` + WebSocket akışı) ve "Yeni sohbet"; avatar → Hesap
  (parola, oturumlar, çıkış, hesabı silme). Ana ekran Profil; ajan sohbeti yok. Veriler yalnızca
  `/api/client/*` uçlarından (`ClientService`, `IOSClientModel`).
- **Profil herkes için aynı ekran**: aynı ızgara hücreleri (`PostGridCell`), durum etiketleri, akış / Reels /
  hikâye sayfaları ve zoom geçişi. Kartları besleyen veri kaynağı StudioKit'te bir protokol
  (`PostGallerySource`): sahip ve Admin `StudioPostGallery` / `IOSPostsModel`, müşteri `ClientPostGallery`
  (`ClientContent` → `PostCard`). Sayfaların neyi sunduğu `PostGalleryPermissions`'tan: müşteride düzenleme,
  silme, zamanlama, çoğaltma yok; "Onayla" (hash ile), "Revize iste" (slayta iğneli not), "Not bırak".
- **Marka → Kullanıcılar**: liste, ekle (Admin / Müşteri; Admin yalnızca Müşteri), davet kodu (kopyala,
  paylaş, karekod), yeniden davet, rol değiştir (yalnızca süper admin), markadan çıkar. Genel sekmesinde
  "Yapay zekâ harcaması" (tavanı süper admin ayarlar, Admin görür). `reauth_required` olursa uygulama
  parolayı yeniden sorar.
- **Müşteri sohbetleri (ajans tarafı)**: çekmecede ayrı "Müşteri sohbetleri" grubu, bekleyen sayısı
  (`client-summary`, değişiklik bildirimleriyle yenilenir; ayrı yoklama yok). Müşteri sohbetinde yazma alanı
  "Müşteriye cevap" (`agency-reply`), açınca `client-read`; müşteri ve ajans mesajları ayrı görünür.
- **Oturum / rol değişimi**: oturum düşerse giriş ekranı; rol ya da markalar değişirse uygulama yeni kapsamla
  baştan kurulur. Disk önbelleği (`Application Support/StudioData`, `Caches/StudioMedia`) sunucu + hesap +
  rol (+ Admin / Müşteri için marka kümesi) başına ayrı klasördür; başka kapsamın klasörü silinir, widget
  özeti çıkışta ve rol değişiminde temizlenir.

**Giriş ekranı** (`SignInViewController`, UIKit; Gituar'ın giriş ekranıyla aynı düzen): logo, "Studio",
"Giriş Yap / Davet kodum var", cam kapsül alanlar, turuncu kapsül düğme, "Şifremi unuttum" (ajanstan yeni
davet), altta "Sunucu" bağlantısı. Davet: kod ya da `studio://invite?token=sui_…` /
`studio-client://invite?token=…` bağlantısı (yapıştırma ya da URL şemasıyla açılış) →
`/api/auth/invites/inspect` → yeni şifre (en az 8) → `/api/auth/invites/accept`.

Yalnızca Debug derlemesinde: `-StudioDebugServerURL <url> -StudioDebugSessionToken <sus_…>` (ya da
`STUDIO_DEBUG_SERVER_URL` / `STUDIO_DEBUG_SESSION_TOKEN`) uygulamayı o oturumla (sahip, Admin ya da müşteri)
girmiş açar (`GET /api/auth/me` ile); Release'te bu kod hiç derlenmez.

## Buluta bağlanma (birincil yol)

API bulutta (`https://studio-api.burakkoc.net`, `STUDIO_MODE=cloud`). Hiçbir kayıt yoksa ilk ekran
**bulut girişi**: sunucu adresi (varsayılan bulut, yalnızca https), kullanıcı adı (eski hesaplarda e-posta da
olur), parola (AutoFill uyumlu).
`POST /api/auth/login` dönen `sus_…` oturumu ve sunucu / e-posta / ad / rol / bitiş tek bir Anahtar
Zinciri kaydında durur (`SharedAccountSessionStore`: cihaz anahtarıyla aynı paylaşılan grup ve erişim
sınıfı; widget, paylaşım uzantısı ve arka plan denetimi aynı kaydı okur). Parola hiçbir yerde saklanmaz.

- Bağlantı kipi (`ConnectionMode`): oturum varsa `cloud`, yalnızca eşleştirme varsa `mac`, hiçbiri
  yoksa `cloud` (giriş). Bulut kipinde Bonjour, LAN, tünel, yol arama ve `NWPathMonitor` çalışmaz;
  yerel ağ izni istenmez. Durumlar: "Buluta bağlı", "Bağlantı yok" (geri çekilmeli yeniden deneme),
  "Giriş yapılmadı" / "Oturum süresi doldu". Mac worker'ı ayrı gösterilir (presence `online`).
- `403 reauth_required` ve `401` tek yerde: `APIClient.setSessionHooks` (parola sor → `POST
  /api/auth/reauth` → isteği bir kez yeniden gönder; 401'de oturum silinir, giriş ekranı açılır).
  Parola denetleyen uçların 401'i (giriş, reauth, parola değişimi, hesap silme) oturumu düşürmez.
- Ayarlar → Hesap: e-posta, sunucu, rol, Parolayı değiştir, Açık oturumlar, Çıkış yap, Hesabımı sil
  (müşterinin Hesap ekranıyla aynı akış, `AccountDeletionPrompt`; tek sahip silinemez, 409). Cihazlar,
  Gelişmiş (Mac'in ayar köprüsü, tünel, yerel ağ), Araçlar ve "Mac'te yeni sohbetler" bulut kipinde gizli.
- Yoklama yerine iş akışındaki `studio.changed` çerçevesi (sohbetler, zamanlamalar, host-settings,
  yayın); akış koptuğunda HTTP yedeği bulutta en sık 30 sn'de bir, arka planda hiç. İstemci ping'i
  tam olarak `{"type":"ping","ts":0}` (sunucu Durable Object'i uyandırmadan yanıtlar).
- "Bunun yerine Mac'e eşleş" bağlantısı aşağıdaki eski eşleştirmeyi açar; buluta giriş yapılınca eski
  eşleştirme bu telefonda unutulur.

## Mac'e bağlanma (eski yol)

Mac uygulaması yerel sunucuyu çalıştırır; telefon ona **yerel ağ geçidinden** (`:8791`) ya da evin
dışındaysa **Cloudflare Tunnel** adresinden bağlanır. Mimari: [docs/MIMARI.md](../../docs/MIMARI.md).

**Eşleştirme** (Mac: "iPhone'u bağla", sağ paneldeki iPhone bölmesinde ya da Ayarlar → Cihazlar'da):

1. Mac bir QR kodu ve 6 haneli kod gösterir. QR, Mac'in adını, kimliğini, yerel adreslerini, portunu,
   (açıksa) tünel adresini ve tek kullanımlık bir sır taşır (`studio://pair?...`).
2. Telefon QR'ı okutur ya da Bonjour ile Mac'i bulup kodu girer; `POST /api/pairing/claim` uzun bir
   cihaz anahtarı döner, telefon onu Anahtar Zinciri'ne yazar ve her istekte
   `Authorization: Bearer …` gönderir.
3. Mac eşleşmiş cihazları listeler; **Kaldır** anahtarı anında geçersiz kılar ve açık akışları kapatır.

**Uzaktan erişim**: Mac'te Ayarlar → Gelişmiş → Uzaktan erişim (tünel adresi ve anahtarı; varsayılan
adres yoktur). Telefonda Ayarlar → Gelişmiş → "Ek uzak adres" isteğe bağlıdır; QR'daki tünel adresi
yeterlidir.

Sözleşme uyumu: `node apps/apple/scripts/contract-samples.mjs` API'nin OpenAPI şemasından
(`apps/mcp/openapi.json`) her model için üç örnek (`minimal`, `full`, her enum'un en yeni değeriyle
`latest`) ve sözleşmedeki tüm adlı enum'ları (`contract-enums.json`) üretir; `ContractConformanceTests`
modellerin bunları çözdüğünü ve açık enum'ların her değeri tanıdığını sınar. Sözleşme değişince betiği
yeniden çalıştır.

Testler: `StudioKitTests` (çözümleme fixture'ları, istemci, akışlar, eşleştirme, QR, domain kuralları;
ortak depolama ve taşıma, widget özeti, ürünler, video kararı, paylaşım teslimi: `PhoneFaz8Tests`;
`Live*` testleri yalnızca ortam değişkeniyle özel bir API'ye karşı koşar), `StudioIOSTests` (model,
bağlantı, kabuk ve ekranların duman testleri; simülatörde).
