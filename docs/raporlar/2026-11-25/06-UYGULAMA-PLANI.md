# Studio — Uygulama Planı

Tarih: 2026-11-26 · Set: [1 Teknik rapor](01-TEKNIK-RAPOR.md) · [2 Hatalar](02-HATALAR-VE-DUZELTME-PLANI.md) · [3 Özellikler](03-YENI-OZELLIK-PLANI.md) · [4 Müşteri uygulaması](04-MUSTERI-UYGULAMASI-RAPORU.md) · [5 Bulut Studio](05-BULUT-STUDIO-PLANI.md) · **6 Uygulama planı**

Bu belge kararları verir ve işi sıraya koyar. Gerekçeler önceki belgelerde; burada yalnızca ne yapılacağı var.

## Verilen kararlar

1. **Tek doğru kaynak bulut.** Mac, iPhone, web ve müşteri uygulaması aynı bulut API'sinin istemcisi.
2. **Önce Mac, üretimde.** Bir üretim işi Mac açıksa Mac'te (aboneliğin, Wecra, yerel araçlar), kapalıysa bulutta çalışır. Telefon veriyi her zaman buluttan okur.
3. **Mac kapalıyken bulut HTML ve SVG motorlarıyla üretir.** Sohbet ve planlama bulutta Gemini ile başlar. Wecra ile üretim Mac'i bekler.
4. **Sunucuda grafik kartsız Wecra çizimi denenmeyecek.** Deneme durduruldu.
5. **Telefona gömülü Wecra motoru son aşama.** Mac kapalıyken Wecra ile üretimi ve telefonda tuval düzenlemeyi o getirir; çekirdek iş bitmeden başlanmaz.
6. **Mac çevrimdışıyken** yalnızca tuval düzenleme çalışır (yerel taslak); diğer işlemler bağlantı ister.
7. **Müşteri uygulaması ayrı bir yerel uygulama,** önce iPhone. Web arayüzü ondan sonra.
8. **Eşitleme altyapısı Wecra'dan alınır;** yeniden yazılmaz.
9. **Yapılmayacaklar:** iki eş sistemin eşitlenmesi, Mac'ten buluta yansıtma, hata planı Faz 3'teki Mac yedeği işleri, web paneli.

## Durum (2026-12-04)

Aşağıdaki 26 Kasım notlarının yerine geçer. `gemini` ve `main` aynı commit'te ve gönderildi. Buluta uygulanan son göç: `0080_api_publisher`.

- **Roller (27–29 Kasım):** tek uygulama, role göre arayüz (süper admin, admin, müşteri) Mac ve iPhone'da; ayrı StudioClient uygulaması kaldırıldı; müşteriye gönder ve sözlü onay.
- **Ürün postu (30 Kasım):** ürün görseli her zaman tam üretim, kesip yapıştırma yok.
- **Bulut kipi eksikleri kapandı:** hesap bağlama dönüşü bulut API'sinde (`/api/oauth/{meta|linkedin}/callback`); worker yokken istatistik işleri kaybolmuyor; son sahip hiçbir yoldan silinemiyor (kiracıya göre); Mac kapalıyken iptal edilen post yayınlanmıyor.
- **Eski plandan kalanlar:** genel yapay zekâ bütçesi API'de de reddediyor ve "dur" ilk bütçede varsayılan açık; plandan takvime tek adım (Mac, iPhone, ajan aracı `schedule_plan`); Reels müzik kütüphanesi bulutta (ElevenLabs ile üretim isteğe bağlı, varsayılan kapalı, gerçek API ile denenmedi); iPhone'da sahip/admin için hesap silme ve jeton süresi bildirimi; üretimden önce brief eksikleri kartı; görselden okuyan kontrol (`visual.vision`).
- **Aşama 6, web arayüzü canlıda:** `https://app.burakkoc.net` (`apps/web`, Worker `studio-web`). Aynı renderer; HttpOnly çerezli oturum ve CSRF; tuval düzenleme ve hesap bağlama webde yok.
- **Yayın bulut API'sinde (dağıtıldı, KAPALI):** `Publisher` Durable Object ile `studio-api` zamanı gelen zamanlamayı kendisi yayınlayabiliyor. Anahtar `STUDIO_DIRECT_PUBLISH` şu an `"0"`: canlıda 36 bekleyen zamanlama bulut yayıncıdan (`social.burakkoc.net`) geçmeye devam ediyor. `"1"` yapılması sahibin kararı; yeni yol gerçek Meta/LinkedIn ile hiç denenmedi. Açılana kadar Mac kapalıyken OLUŞTURULAN zamanlama yayınlanmaz.
- **Aşama 4, bulut worker'ı:** imaj GitHub'da derlendi ve dört duman sınamasından geçti (`cloud-worker-image.yml`); cihaz çerçeveleri R2'de. Dağıtılmadı: Cloudflare API token'ı (GitHub sırrı) ve Studio worker anahtarı sahibince girilmeli (`apps/cloud-worker/README.md`).
- **Yapay zekâ girişleri (2026-12-04):** bulut kipinde Mac uygulamasında Claude Code, Codex ve Antigravity için giriş/çıkış düğmeleri yeniden çalışıyor: ana süreç worker'a yerel IPC kanalıyla komut veriyor, bulut API'sine uç eklenmedi. Antigravity girişi ve çıkışı Terminal penceresini uygulama kendisi açarak yapılıyor. Gerçek hesapla denenmedi.
- **Aşama 7, telefonda Wecra:** birleşti. Motor iPhone uygulamasında `WKWebView` içinde (`apps/apple/WecraWeb`, özel kod derleme anında Mac kopyasından); tuvali açma ve 2x çıktı, telefonda düzenleme (taşıma, ölçek, metin, biçim, kit renkleri, medyadan görsel, güvenli alan), Mac bağlı değilken telefonun `canvas.*` işlerini alması (`GET /api/hub/canvas`). Yalnızca simülatörde sınandı; gerçek cihazda bellek, kare süresi, klavye ve arka plana geçiş denenmeli.
- **Sahibinden bekleyenler:** Mac'te `claude auth login`; bulut worker'ının anahtarları; Meta paneline yeni dönüş adresi; doğrudan yayın anahtarının açılması ve gerçek hesapla ilk yayın denemesi; LinkedIn bağlama; yeni iPhone sürümünün telefona kurulması.
- **Bilinen eksikler:** web arayüzünde `/oauth-done` dönüşünü karşılayan ekran yok; iPhone özel gün ayarlarını kaydederken tanımadığı etiketleri düşürüyor; web girişinde hız sınırının gerçek istemci adresini gördüğü canlıda doğrulanmadı; telefonda Google Fonts ve Mac'te yüklü fontlar yok (o fontlu belgede kayıt engellenir).

## Durum (2026-11-26)

`gemini` dalında, push yok. Tam tur: typecheck ve lint temiz, 3.539 TypeScript testi ve 288 StudioKit testi geçiyor.

- **Aşama 1 tamamlandı** (1.1 kimlik temeli, 1.2 sahip oturumu, 1.4 denetim kaydı, cihazın kendini iptali). Göçler: 0031 ve 0032.
- **Ertelenen:** ekip ve müşteri rollerine veri açmak Aşama 5'e; worker'a kapsamlı anahtar Aşama 3'e. Cihaz anahtarına süre ve yenileme yapılmadı, çünkü buluta geçince cihaz anahtarının yerini hesap oturumu alıyor.
- **Hata planından biten ek işler:** Faz 4 (üretim motorları), sohbet ajanı düzeltmeleri, iPhone bağlantı düzeltmeleri.
- **Canlıda doğrulanmadı:** göçler ancak Studio yeniden başlatılınca uygulanır; yeniden başlatmadan önce canlı sunucu marka okuyamaz ve onay ya da zamanlama yazamaz.

- **Aşama 2 tamamlandı (2.1, 2.2, 2.4):** sürüm numarası ve durum denetimi yazımın içinde, onayda önce karar sonra yan etki, kullanılan ürün fotoğrafı çöpe gitmiyor; Medya ve seçiciler render dosyalarını göstermiyor, Medya kaydırdıkça yüklüyor, ⌘K sunucuda arıyor. Göç yok. Tam tur: 3.562 TypeScript testi geçiyor.
- **Aşama 3'e taşınan:** yerel yayın yolunun kaldırılması (2.3) ve alan başına yazım (2.5); ikisi de bulut tek kaynak olunca anlam kazanıyor.

- **Aşama 3.1 tamamlandı (API bulut kipi):** `STUDIO_MODE=cloud` ile Mac'e bağlı kimlik ve uçlar kapanıyor, hassas işlemler parolayı yeniden doğrulatıyor, ilk sahip tek seferlik kuruluyor, her worker'ın ayrı ve iptal edilebilir anahtarı var, Hub aynı işi yapabilen worker'lar arasında tercihi yüksek olanı seçiyor. Dağıtım yapılandırması ve kılavuzu `apps/api` altında. Göçler: 0033, 0034. Tam tur: 3.600 TypeScript testi geçiyor. Dağıtım yapılmadı.
- **Bulut kipinde bilinen eksikler:** hesap bağlama dönüşü hâlâ Mac'teki `localhost` adresine gidiyor; worker bağlı değilken istatistik ve yorum işleri kuyruğa alınmıyor; hız sınırı her istekte bir veritabanı yazımı yapıyor; sahip kendini silerse ilk kurulum yeniden açılır.

- **Aşama 3.2 tamamlandı (worker'ın buluta bağlanması):** worker uzak API'ye ayrı anahtarıyla bağlanabiliyor; iki profil var (Mac ve bulut); Hub bir işi yalnızca onu yapabilen worker'a veriyor; Wecra isteyen iş Mac kapalıyken "Mac açılınca üretilecek" notuyla kuyrukta bekliyor; kimsenin motor seçmediği post Mac bağlıyken Wecra ile, değilken bulutta HTML ile yapılıyor. Göç: 0035. Tam tur: 3.630 TypeScript testi geçiyor. Canlı Studio yeniden başlatıldı; göçler uygulandı, worker Mac profiliyle açıldı.
- **Bulut worker'ında doğrulanmayanlar:** konteyner tanımı derlenmedi (bu Mac'te Docker yok); Linux'ta Chromium'un başlatılması, referans klasörü ve gsap dosyasının bulunması denenmedi. Bulut worker'ında marka fontları ve cihaz çerçeveleri henüz yok.
  - **2026-12-04 güncellemesi (dağıtılmadı):** Docker'sız doğrulandı: `.dockerignore` bağlamında kurulum ve derleme, imaj düzeninde paketli worker'ın beceri, referans, gsap ve çerçeveleri bulması, post ve 1 sn Reels üretmesi. Eklendi: açılışta öz sınama (eksikse iş almadan kapanır), marka fontları (Mac kullanıcı fontlarını markanın medyasına kopyalar, bulut `/data/fonts`'a kurar; Türkçe metnin doğru fontla çizildiği DevTools ile sınanıyor), imaja gömülen cihaz çerçeveleri (R2'den, manifestle denetli), oturum başına 3 saat üst sınırı (eskiden her uyandırma uzatıyordu). Duman sınamalı iş akışı ve adım adım devreye alma: `apps/cloud-worker/README.md`. İlk gerçek derleme hâlâ bekliyor.
- **Sıradaki, senin onayını bekliyor:** Cloudflare'in ücretli planı, API'nin dağıtımı, canlı verinin taşınması. Ondan sonra Mac uygulamasının ve iPhone'un buluta bağlanması.

- **İstek bütçesi (2026-11-26):** boşta günlük istek canlıda ölçülerek 105.000'den yaklaşık 6.800'e indi (10 dakikada 47 istek). Buluta gidecek kısım günde yaklaşık 2.500. Yoklamalar "değişince bildir, arada seyrek güvenlik ağı" kalıbına çevrildi. iPhone'un yoklamaları henüz azaltılmadı.
- **Cloudflare planı:** Workers ücretli planı etkin (panelden doğrulandı).
- **Aşama 3.3 tamamlandı (Mac uygulamasının bulut kipi):** Ayarlar → Gelişmiş → Bulut'tan adres ve sahip hesabıyla giriş; arayüz trafiği buluta, token ana süreçte; bulut kipinde yalnızca worker başlıyor. Yerel kip varsayılan ve değişmedi; birleştirmeden sonra canlıda yerel kipte sağlıklı açıldığı doğrulandı. Gerçek bulutta denenmedi.
- **Aşama 3.4 tamamlandı (veri taşıma aracı):** `pnpm --filter @studio/api migrate:cloud -- plan|export|apply|verify`. Kaynağı değiştirmez, varsayılan kuru çalışır, yerel provası uçtan uca geçti. Gerçek buluta karşı çalıştırılmadı.
- **Tam tur:** 3.713 TypeScript testi ve 21 taşıma testi geçiyor.
- **Bilinen eksikler:** bulut kipinde Yapay zekâ ekranındaki Claude, Codex ve Antigravity giriş düğmeleri hata verir; bulut yayıncının bulut kipindeki karşılığı yok; kasa anahtarını yedek dışında dışa veren bir yol yok (taşıma için gerekli); iPhone'un buluta girişi yapılmadı.

- **Bulut ortamı kuruldu (2026-11-26, sahibin onayıyla):** `https://studio-api.burakkoc.net`, bulut kipinde; veritabanı `studio` (36 göç uygulandı), medya kovası `studio-media`. Canlıda doğrulananlar: sağlık ucu bulut kipini bildiriyor, kimliksiz istek 401, sahip sırrı yok sayılıyor, eşleştirme ucu 404, yanlış kurulum token'ı 401, hatalı giriş Türkçe hata. Ortam boş; ilk sahip hesabı henüz kurulmadı (`node apps/api/scripts/bootstrap-owner.mjs`). Buluttaki kasa anahtarı geçici; veri taşımadan önce Mac'in anahtarıyla değiştirilmeli.

- **Veri buluta taşındı (2026-11-26):** 46 tablo ve 3.674 satır (44 tablo birebir; farklar bulutun kendi denetim kayıtları ve taşımadan sonra yenilenen bir istatistik satırı), 1.537 medya dosyası (hepsi doğrulandı; üçü elle). Kasa anahtarı Mac'ten aktarıldı ve bulutta çözüm yapabildiği görüldü. Sahip hesabı kuruldu; Mac uygulaması bulut kipinde, worker bulut kuyruğunda. Mac'teki eski yerel veri bayat bir yedek; yerel kipe dönülmemeli.
- **Bu sırada bulunanlar:** geliştirme kipinde "Yeniden başlat" uygulamayı yeniden açmıyor; terminalden durdurulan Studio'nun alt süreçleri (yerel API, tünel, worker) arkada kalıyor; Mac'teki Claude girişi düşmüş (`claude auth login` gerekli).

- **iPhone'un buluta girişi tamamlandı (2026-11-26):** ilk ekran bulut girişi; bulut kipinde eşleştirme, Bonjour ve yerel ağ araması yok; hassas işlemlerde parola sorusu; Ayarlar'da hesap bölümü; widget ve paylaşım uzantısı aynı oturumu kullanıyor; yoklamalar değişiklik bildirimine çevrildi. StudioKit 308 test, iOS birim testleri 68 test geçiyor; derleme uyarısı 15 (değişmedi). Gerçek buluta ve gerçek telefonda denenmedi: giriş sahibin parolasını gerektiriyor.
- **API'de eksik:** kullanıcının kendi hesabını silme ucu yok (App Store için gerekecek).

- **iPhone'da postların açılmaması düzeltildi (2026-11-26):** API tuval belgesini `format` alanıyla gönderiyor, telefon `formatVersion` bekliyordu; tuval motorlu her post çözülemeyip boş kalıyordu. Telefon artık API'nin gönderdiğini okuyor ve modeller sözleşme şemasından üretilen örneklerle sınanıyor.
- **Cihazda önbellek ve yalnızca değişeni çekme (2026-11-26):** medya telefona bir kez iniyor ve diskte kalıyor (1 GB, en eski kullanılan silinir); listeler diskten açılıyor; API `updatedSince` ile yalnızca değişeni ve silineni veriyor. Göç: 0036. Tam tur: typecheck ve lint temiz; sekiz paketin 3.499 testi ve 338 StudioKit testi geçiyor.
- **Dağıtıldı ve kuruldu (2026-11-26, sahibin onayıyla):** 0036 göçü buluta uygulandı, bulut API'si yeniden dağıtıldı (sağlık ucu ve kimlik denetimi doğrulandı), yeni sürüm iPhone'a kuruldu. Telefonda elle denenmedi. Sohbet mesajları henüz diskte tutulmuyor.

- **Aşama 4 hazırlığı (2026-11-26, dağıtılmadı):** bulut worker'ı Cloudflare Containers için hazır (`apps/cloud-worker`): yalnızca iş varken açık. Hub, bağlı hiçbir worker'ın alamadığı ve bulutun alabileceği bir iş görünce servis bağlantısıyla uyandırır; worker 5 dakika işsiz kalınca kapanır; boş gün ≈ 0 istek. Saatte 6, günde 48 başlatma sınırı. Tahmini ek gider ayda ~1,5–3,5 $ (20 iş/gün). `Dockerfile.cloud` yenilendi; imaj elle başlatılan GitHub iş akışıyla derlenip sınanacak (hiç derlenmedi). Devreye alma adımları ve geri almaları: `apps/cloud-worker/README.md`.

- **Aynı gün, sahip dışarıdayken biten işler (2026-11-26, push yok, dağıtım yok):**
  - **Mac:** bulut kipinde Claude/Codex/Antigravity giriş düğmeleri yerine "Terminal'de giriş yap" notu (bulut API bu uçları bilerek kapatıyor); geliştirme kipinde "Yeniden başlat" artık uygulamayı kapatmıyor, `pnpm dev`'i yeniden başlatmayı söylüyor; Ctrl-C ile durdurunca alt süreçler (worker, yerel API, tünel) arkada kalmıyor.
  - **iPhone:** sohbetler cihazda tutuluyor, açılınca yalnızca değişen geliyor (API değişmedi). Akıcılık: ızgarada her hücre için tasarım belgesinin ve onay özetinin ana iş parçacığında baştan hesaplanması kaldırıldı (sürüm başına bir kez); akışa geçişte tablo genişliği bilinmeden yazı ölçümü yapılmıyor; resim çözme arka planda ve ekrana uygun boyutta; küçük resimler resmin kendi oranıyla, kırpılmadan. Animasyon, süre ve tasarım değişmedi. Simülatörde Gituar verisiyle ölçüldü: kaydırma sırasında takılma kalmadı, postu açarken ana iş parçacığındaki uygulama yükü belirgin azaldı (kalan kısım UIKit'in geçiş kurulumu).
  - **Müşteri tarafı:** API'de müşteri rolü ve marka kapsamı (göç 0037, `/api/client/*`, davet kodu, hesap silme); yeni müşteri iPhone uygulaması `apps/apple/StudioClient` (Onay, Profil, Takvim, Sonuçlar, Hesap, malzeme gönderme). Simülatörde Gituar müşteri hesabıyla onay akışı ve Reels oynatma denendi.
  - **Bulut worker'ı:** dağıtıma hazır, dağıtılmadı.
- **Sahibin onayını bekleyen:** bulut API'sinin yeniden dağıtımı ve 0037 göçü (müşteri uygulaması buna bağlı); yeni iPhone sürümünün telefona kurulması; bulut worker'ının devreye alınması (7 adım, ücretli); push.

## Aşamalar

| Aşama                   | İçerik                                                                                                                                        | Sonunda                                                    | Senden gereken                                                      |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------- |
| **1. Kimlik ve roller** | Hesap, oturum, davet, roller (sahip, ekip, müşteri), marka kapsamı, kiracı kimliği; her uçta yetki; denetim kaydı                             | Yerelde bugünkü gibi çalışır; API çok kullanıcıya hazır    | Yok                                                                 |
| **2. Veri kuralları**   | Sürüm numaralama, koşullu onay, yayının tek yetkilisi, alan başına yazım, render dosyalarının medyadan ayrılması                              | Çok istemcili yazmaya hazır                                | Yok                                                                 |
| **3. Buluta taşıma**    | API'nin dağıtımı, veri ve medya taşıma, Mac ve telefonun buluta bağlanması, Mac worker'ının bulut kuyruğuna bağlanması, medya önbelleği, push | Mac kapalıyken okuma, onay, zamanlama                      | Cloudflare ücretli planı, dağıtım onayı, taşıma için uygun bir saat |
| **4. Bulut worker'ı**   | Konteyner: sohbet ve plan, HTML ve SVG, render, Reels, eşitleme işleri; "önce Mac" yönlendirmesi                                              | Telefondan, Mac kapalıyken plan ve üretim                  | Sunucu gideri, yapay zekâ harcama tavanı                            |
| **5. Müşteri**          | Müşteri onayı ve revize akışı, müşteri gelen kutusu, ayrı iPhone uygulaması                                                                   | Müşteri kendi telefonundan onay verir                      | Apple Developer üyeliği                                             |
| **6. Web ve temizlik**  | Web arayüzü; tünel, eşleştirme, yerel ağ geçidi ve ayrı bulut yayıncının kaldırılması                                                         | Tek sistem                                                 | Yok                                                                 |
| **7. Telefonda Wecra**  | Motorun iPhone uygulamasına gömülmesi, arka plan görevi                                                                                       | Mac kapalıyken Wecra ile üretim, telefonda tuval düzenleme | Telefonunda deneme izni                                             |

Aşama 1 ve 2 senden hiçbir şey istemez ve bugünkü yerel kullanımı bozmaz; hemen başlıyor. Aşama 3'ten önce sana haber vereceğim, çünkü ilk kez para harcanacak ve canlı veri taşınacak.

Araya girecek işler: hata planının Faz 4'ü (üretim motorları) Aşama 2 ile birlikte yürür, çünkü ayrı dosyalarda. Faz 5'in telefon kısmı Aşama 3 ile birleşir.

## Aşama 1'in iş paketleri

| Paket                             | İçerik                                                                                                                                                                                        | Durum                                               |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| 1.1 Kimlik temeli                 | Kiracı, kullanıcı, oturum, davet ve marka bağı tabloları; giriş, davet kabulü, çıkış, oturum listesi; sahip için kullanıcı yönetimi; hız sınırı. Müşteri paneli dalındaki kimlik kodu taşınır | Tamamlandı (2026-11-26); `gemini` dalında, göç 0031 |
| 1.2 Her uçta yetki                | Ekip ve müşteri rolleri için marka kapsamı: listeler, akışlar, iş kuyruğu, arama. Varsayılan ret; her uç açıkça izin verir                                                                    | 1.1'den sonra                                       |
| 1.3 Anahtarların sıkılaştırılması | Cihaz anahtarına süre ve yenileme, kendi kendini iptal eden çıkış, worker'a kapsamlı anahtar, tünelde hız sınırı                                                                              | 1.1'den sonra                                       |
| 1.4 Denetim kaydı                 | Kim neyi onayladı, zamanladı, sildi, yayınladı                                                                                                                                                | 1.2 ile birlikte                                    |

Güvenlik kuralı: 1.2 bitene kadar sahip dışındaki roller hesap uçları dışında hiçbir şeye erişemez. Böylece yarım kalan bir yetki katmanı veri sızdıramaz.

## Aşama 2'nin iş paketleri

| Paket                       | İçerik                                                                                          |
| --------------------------- | ----------------------------------------------------------------------------------------------- |
| 2.1 Sürümler                | Rastgele kimlik, numarayı sunucu verir, iki dal oluşursa ikisi de saklanır                      |
| 2.2 Onay ve durum yazımları | Önce durum kilidi, sonra yan etki (hata planında V-03, V-04, V-05)                              |
| 2.3 Yayının tek yetkilisi   | Yerel yayın yolu kaldırılır; yayın yalnızca zamanlayıcıdan                                      |
| 2.4 Medya                   | Render ve tuval dosyaları ayrı kaynakla işaretlenir, listeler sunucudan sayfalanır (V-08, V-17) |
| 2.5 Alan başına yazım       | Marka, ürün ve ayarlarda satırın tamamı yerine değişen alan                                     |

## Nasıl çalışacağım

- Her paket ayrı worktree'de, Opus 5.5 orta eforla; değişiklikleri kendim inceleyip `gemini` dalına birleştiriyorum ve tam kontrol turunu koşuyorum.
- Push yok, dağıtım yok, para harcayan hiçbir adım senin onayın olmadan atılmıyor.
- Veritabanı göçü içeren birleştirmelerden sonra Studio'yu yeniden başlatman gerekir; her seferinde söyleyeceğim.
- Görsel inceleme sende; arayüz değişen her pakette neye bakman gerektiğini yazacağım.
