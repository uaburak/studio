# Studio — Hatalar ve Düzeltme Planı

Tarih: 2026-11-25 · Dal: `gemini` (`1111314`) · Set: [1 Teknik rapor](01-TEKNIK-RAPOR.md) · **2 Hatalar** · [3 Özellikler](03-YENI-OZELLIK-PLANI.md) · [4 Müşteri uygulaması](04-MUSTERI-UYGULAMASI-RAPORU.md)

## Okuma kılavuzu

- **Önem:** K kritik ya da yüksek · O orta · D düşük.
- **Güven:** **✓** kaynak kodda ya da diskte kendim doğruladım · **A** inceleyen ajan kod yolunu izleyerek doğruladı · **?** olası; zamanlamaya ya da karşı tarafın davranışına bağlı, çalıştırarak teyit edilmeli.
- Hiçbir hata çalıştırılarak yeniden üretilmedi; hepsi kod okuması, log ve veritabanı ölçümüne dayanıyor.
- Önceki denetimlerde (`docs/DENETIM-*.md`) zaten kayıtlı olup hâlâ açık olanlar "önceden kayıtlı" diye işaretli.

## Özet

- Ana dalda 112 bulgu: 6 kritik, 48 orta, 58 düşük. Müşteri paneli dalında 9 bulgu daha var (5 orta, 4 düşük).
- En ciddi iki bulgu birbirine zincirleniyor: telefona gönderilen tek bir bağlantı sahip yetkili cihaz anahtarını sızdırabiliyor (G-01), o anahtar da bulut yayıncı adresini değiştirip bütün sosyal hesap token'larını dışarı aktarabiliyor (G-02).
- Çalışma zamanındaki asıl sorun Wecra tuval hattı: başarısız 347 işin %98'i buradan.
- Önceki denetimin düzenleyici hataları (SVG ve Kod'da veri kaybı, olmayan sürükle-taşı) gerçekten düzelmiş.

## Durum: Faz 0 tamamlandı (2026-11-26)

`gemini` dalına birleşti, push yok. Kapananlar: G-01, G-02, G-03, C-01, Y-06, D-01, D-02.

- Tam tur: typecheck ve lint temiz; 3.355 TypeScript testi ve 275 StudioKit testi geçti; iOS derlemesi 32 uyarıyla geçti (öncekiyle aynı sayı).
- C-01 için beklenen: Studio yeniden başlatılınca eski iz klasörü silinir ve yenisi oluşmaz. Bu, yeniden başlatmadan sonra diskte doğrulanmalı.
- Telefonda bulut yayıncı artık yalnızca görüntüleniyor; kurma ve kaldırma Mac'te.
- Yeni onay penceresi ve salt okunur yayın satırı görsel olarak incelenmedi.

## Durum: Faz 1 tamamlandı (2026-11-26)

`gemini` dalına birleşti, push yok. Kapananlar: Y-01, Y-02, Y-03, Y-04, Y-07, Y-08, Y-13, G-05, G-09.

- Tam tur: typecheck ve lint temiz; 3.371 TypeScript testi ve 275 StudioKit testi geçti.
- **Bulut yayıncı yeniden dağıtılmalı.** Dağıtılana kadar iki koruma canlıda etkisiz: belirsiz hatayla düşmüş siparişin onaysız yeniden başlatılmaması (Y-03'ün bulut kısmı) ve beş dakikaya kadar saat kayması toleransı (Y-08'in bulut kısmı). Mac tarafındaki düzeltmeler eski bulut yayıncıyla da çalışıyor.
- Bulut yayıncı adresini değiştirmek artık bulutta bekleyen zamanlama varken 409 veriyor; `force=true` ile geçiliyor. Mac arayüzünde bu seçenek için düğme yok, yalnızca hata mesajı görünür.
- Küçük kalan: bağlantısı kesilmiş bir hesapta bekleyen zamanlama kalırsa (normal yoldan oluşamıyor) hata mesajı "erişim anahtarı okunamadı" diyor.
- Kapsam dışı bırakılan: `POST /api/social-accounts` hâlâ `status` kabul ediyor.

## Durum: Faz 2 tamamlandı (2026-11-26)

`gemini` dalına birleşti, push yok. Kapananlar: C-02, C-03, C-04, C-05, C-07, C-08, C-09, C-10 (kısmen), C-11, C-12, C-13 (kısmen), C-16, C-17, C-19.

- Tam tur: typecheck ve lint temiz; 3.435 TypeScript testi geçti.
- **Hepsi birim testine dayanıyor.** Canlı tuval, gerçek Hub ve gerçek süreçlerle denenmedi; ilk gerçek plan üretiminde gözlenmeli.
- **C-21 yanlış bulguymuş:** `claude` alt süreçleri zaten worker'ın süreç grubunda ve worker çıkınca birlikte öldürülüyor. Değişiklik yapılmadı.
- C-10: uykuda deneme yanması ve donan ilerleme düzeltildi; "başarısız sayılmış işin sonradan gelen başarılı sonucunu kabul etme" kısmı bilerek yapılmadı (sohbet ve plan kayıtlarını ters yönde tetiklerdi).
- C-13: iş yoklaması seyreltildi (1,5 sn'den 5 sn'ye büyüyor); Hub olaylarına geçiş yapılmadı.
- Yeni davranışlar: Claude kapısında etkileşimli işlere ayrılmış bir yuva (aynı anda en çok 3 çağrı), iş başına 120 dakika üst süre, donan API için 2, worker için 3 dakikada yeniden başlatma.
- Küçük kalanlar: süreç kaybında yarıda kalan sohbet turu doğru kapanıyor ama iş listesinde "başarısız" görünüyor; üç kısa model çağrısı (`series-category.ts:340`, `vision-model.ts:62`, `series-profile.ts:186`) hâlâ ağır sınıfta.

## Durum: Faz 4 tamamlandı (2026-11-26)

`gemini` dalına birleşti, push yok. Kapananlar: U-01, U-03, U-04, U-05, U-06, U-07, U-08, U-09, U-10, U-11, V-13. Faz 2'den kalan üç kısa model çağrısı da hafif sınıfa alındı.

- Tam tur: typecheck ve lint temiz; 3.496 TypeScript testi geçti. Yük altında kırılan yeni bir test düzeltildi.
- Gerçek model ve tuvalle denenmedi: yeni görsel oranlarını Gemini'nin kabul ettiği, Wecra döngüsünün açıklama tonu geri bildirimine uyduğu ilk gerçek üretimde gözlenmeli.
- U-11'de yalnızca `font-load` "model düzeltemez" sayıldı; `font-family` modelin düzeltebildiği bir durum çıktı.
- Kalanlar (sohbet ajanı tarafı): U-02, U-12, U-13, G-04, C-18, C-20. Ayrı pakette sürüyor.

## Hemen yapılacaklar (bugün)

1. **`portal-admin-invite.txt` dosyasını sil.** 23 Kasım 01:27'de yazılmış, davetler 72 saat geçerli; kullanılmadıysa 26 Kasım 01:27'de sona eriyor. Süresi dolmuş olsa da dosya ve `portal-bootstrap-token` diskte durmamalı. İçeriklerini okumadım.
2. **G-01 ve G-02'yi düzelt.** İkisi de birkaç satırlık değişiklik.
3. **Yerel gözlem izlerini kapat (C-01).** 1,2 GB ve günde yaklaşık 170 MB büyüyor.

---

## A. Güvenlik

| No   | Önem | Güven | Bulgu                                                                                                                            | Yer                                                                                         |
| ---- | ---- | ----- | -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| G-01 | K    | ✓     | `studio://pair` bağlantısı onay sormadan eşleştiriyor ve mevcut cihaz anahtarını bağlantıdaki sunucuya gönderiyor                | `IOSAppModel.swift:673`, `PairingScannerViewController.swift:100`, `PairingClient.swift:47` |
| G-02 | K    | ✓     | Eşli cihaz bulut yayıncı adresini değiştirebiliyor; worker bütün sosyal token'ları yeni adrese düz metin gönderiyor              | `apps/api/src/routes/publishing.ts:85`                                                      |
| G-03 | K    | ✓     | Admin davet bağlantısı ve bootstrap token'ı Mac'te düz dosyada duruyor                                                           | `~/Library/Application Support/Studio/portal-*`                                             |
| G-04 | O    | ✓     | Sohbet ajanında web erişimi açık; `set_publish_details` izin kartı olmadan ve onayı düşürmeden yayına gidecek ilk yorumu yazıyor | `chat/turn.ts:1169`, `chat/publish-tools.ts`                                                |
| G-05 | O    | A     | MCP'de üç işlem `confirm` istemiyor: yayın ayrıntıları, hesap PATCH, gecikme sınırı                                              | `apps/mcp/src/safety.ts`                                                                    |
| G-06 | O    | A     | Yerel ağda cihaz anahtarı ve telefondan girilen sırlar düz HTTP ile gidiyor                                                      | LAN geçidi `:8791`                                                                          |
| G-07 | O    | A     | Cihaz anahtarının süresi ve yenilemesi yok; aynı anahtar LAN'da ve tünelde geçerli (önceden kayıtlı)                             | `middleware/access.ts:119`                                                                  |
| G-08 | O    | A     | "Bağlantıyı kaldır" yalnızca telefondaki kaydı siliyor; anahtar sunucuda geçerli kalıyor                                         | `IOSAppModel.swift:749`, `devices.ts:428`                                                   |
| G-09 | O    | A     | Sosyal hesap PATCH'i `status` ve `externalId` değiştirebiliyor; bağlantı kesmenin korumalarını atlıyor                           | `routes/social-accounts.ts:514`                                                             |
| G-10 | O    | A     | Worker anahtarı onay, yayın, silme ve izin kartı kararında sahiple eşit; izin kapısı yalnızca worker kodunda                     | `middleware/access.ts`                                                                      |
| G-11 | D    | A     | Sahip anahtarı düz dosyada, loglar ve gözlem izleri herkesçe okunur izinde                                                       | `owner-secret`, `logs/`                                                                     |
| G-12 | D    | A     | Yedek zip'i bütün sırları çözülmüş ve şifresiz taşıyor                                                                           | `host/backup.ts`                                                                            |
| G-13 | D    | A     | Wecra kodu tuval sayfasında köprünün tamamına ve sahip yetkili API'ye erişiyor                                                   | `preload/index.ts`                                                                          |

**G-01 ayrıntı.** Bağlantı Mesajlar'dan ya da bir web sayfasından gelebilir. Dokununca Studio açılır, tarayıcı sayfası görünür görünmez `pair(invite)` çalışır. Bağlantıdaki tünel adresi sağlık yoklamasına "studio-api" diye cevap verirse telefon `replacesToken` alanında gerçek Mac'in geçerli anahtarını gönderir. Düzeltme: bağlantıyla gelen davette onay sayfası göster; `replacesToken`'ı yalnızca davetteki Mac kimliği kayıtlı Mac'le aynıysa ve adres kayıtlı rotalardan biriyse gönder.

**G-02 ayrıntı.** Sözleşmedeki yorum "yalnızca Mac" diyor, route `requireOwner` kullanıyor (Mac ya da eşli cihaz). Adres denetimi yalnızca iki ucun 200 dönmesine bakıyor. Facebook Sayfa token'ları süresiz olduğu için sızıntı kalıcı yetki demek. Düzeltme: `PUT` ve `DELETE` için `requireLocal`; telefonda yalnızca görüntüleme.

**G-04 ayrıntı.** Savunma yalnızca istem metninde. Okunan bir web sayfasındaki gizli talimat, zamanlanmış postun herkese açık ilk yorumunu değiştirtebilir. Düzeltme: onaylı ya da zamanlanmış postta yayına çıkan metni değiştiren araçlara izin kartı; web aracının kullanıldığı turda yazma araçlarını kilitle.

## B. Yayın ve zamanlama

| No   | Önem | Güven | Bulgu                                                                                                                                  | Yer                                                  |
| ---- | ---- | ----- | -------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| Y-01 | O    | ✓     | Bulut sonucu API'ye yazılamasa da "bildirildi" sayılıyor; yayımlanan post Studio'da kalıcı olarak "bekliyor" kalabiliyor               | `worker/src/publish/handler.ts:933-973`              |
| Y-02 | O    | A     | Bulut yayıncı adresi değişince bekleyen siparişler taşınmıyor; iptaller yanlış yayıncıya gidiyor                                       | `routes/publishing.ts:108`, `publish/cloud-state.ts` |
| Y-03 | O    | ?     | Bulut, bütün hedefleri başarısız olmuş siparişe gelen her güncellemeyi yeniden deneme sayıyor; belirsiz durumda çift paylaşım olabilir | `cloud-publisher/src/scheduler.ts:326`               |
| Y-04 | O    | A     | "Şimdi yayınla", postun zaten zamanlandığı hesapta genel bir İngilizce 409 veriyor; çok hesapta yarım kalıyor                          | `routes/schedules.ts:410`                            |
| Y-05 | O    | ?     | Yerel yayın tek sırada; Meta'nın uzun beklemesi diğer postları gecikme sınırına itiyor                                                 | `publish/poller.ts:264`                              |
| Y-06 | O    | A     | Yayımlanmış postun plan geçmişindeki günü `publishedAt` yerine `scheduledAt`'tan alınıyor                                              | `apps/api/src/lib/planning.ts`                       |
| Y-07 | D    | A     | Kasa anahtarı çözülemeyince kullanıcıya "içerik onayı değişti" deniyor                                                                 | `publish/handler.ts:1251`                            |
| Y-08 | D    | A     | Mac ile bulut arasında 5 saniyeden büyük saat kaymasında sipariş reddediliyor                                                          | `scheduler.ts:288`                                   |
| Y-09 | D    | A     | Bulutta R2 silmesi başarısız olursa medya yetim kalıyor                                                                                | `scheduler.ts:909`                                   |
| Y-10 | D    | A     | Bulut turu claim'den hemen sonra ölürse hedef kalıcı `INVALID_STATE` oluyor                                                            | `scheduler.ts:670`                                   |
| Y-11 | D    | A     | LinkedIn "duplicate" yanıtı, bilerek ikinci kez paylaşılan postu eskisine bağlıyor                                                     | `linkedin/publisher.ts:393`                          |
| Y-12 | D    | ?     | LinkedIn kurtarma araması kişisel profilde çalışmıyor (önceden kayıtlı)                                                                | `linkedin/publisher.ts:446`                          |
| Y-13 | D    | A     | Bulutta reddedilen taşıma ya da ayrıntı değişikliği sessiz; post eski saatte çıkıyor                                                   | `publish/handler.ts:707`                             |
| Y-14 | D    | A     | Marka arşivlemek bekleyen zamanlamaları durdurmuyor                                                                                    | `routes/brands.ts:115`                               |
| Y-15 | D    | A     | Toplu "Zamanla" postun mevcut hesap seçimini korumuyor; diğer bağlı hesaplara da zamanlama ekliyor                                     | `posts/bulk-bar.tsx:345`                             |
| Y-16 | D    | A     | LinkedIn sürüm başlığı sabit `202604`; Nisan 2027 civarında reddedilecek (önceden kayıtlı)                                             | `linkedin/publisher.ts`                              |

**Y-01 ayrıntı.** `outcome(...)` hatası `.catch(() => undefined)` ile yutuluyor, hemen ardından hedef "bildirildi" diye işaretleniyor ve bu harita diske yazılıyor. Sipariş bir daha güncellenmeyeceği için hedef bir daha işlenmiyor. Kullanıcı "takıldı" sanıp elle paylaşırsa çift paylaşım olur. Düzeltme: yalnızca başarılı yazımda işaretle; açılışta süresi geçmiş bulut zamanlamaları için mutabakat sorgusu yap.

**Düzeltilen bir iddia.** iPhone incelemesi, çok hesaplı zamanlamada tekrar denemenin aynı hesaba ikinci bir bekleyen zamanlama açtığını ve çift paylaşıma yol açtığını yazmıştı. Veritabanında içerik ve hesap başına tek etkin zamanlamaya izin veren benzersiz indeks var (`schema.ts:810`, ✓). Çift paylaşım olmaz; gerçek etki Y-04'teki gibi anlaşılmaz bir hata mesajı.

## C. Çalışma zamanı, kuyruk ve tuval hattı

| No   | Önem | Güven | Bulgu                                                                                                                | Yer                                                        |
| ---- | ---- | ----- | -------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| C-01 | K    | ✓     | Yerel `wrangler dev` gözlem izleri sınırsız büyüyor: 7 günde 1,2 GB                                                  | `apps/api/wrangler.jsonc:13`                               |
| C-02 | K    | A     | Tuval doluyken her denemede yeni bir `canvas.session` iş satırı açılıyor: 1,5 saatte 312 başarısız iş                | `generate/wecra/engine.ts:694`, `canvas-runner/session.ts` |
| C-03 | O    | A     | Süresi dolan tuval işleri iptal edilmiyor; Mac uyanınca kimsenin kullanmadığı oturumlar açılıp tuvali dolduruyor     | `generate/wecra/runner.ts:86`                              |
| C-04 | O    | A     | Mac uygulaması kapanınca `session.close()` worker yuvasını 10 dakika tutuyor                                         | `generate/wecra/engine.ts:673`                             |
| C-05 | O    | ?     | Tuvale doğrudan giden çağrı zaman aşımına düşerse aynı işlem Hub üzerinden yeniden gönderiliyor; çift uygulanabilir  | `generate/wecra/session.ts:160`                            |
| C-06 | O    | A     | Oturum kaybında iş baştan başlıyor, Claude harcaması tekrarlanıyor (önceden kayıtlı)                                 | `generate/wecra/engine.ts`                                 |
| C-07 | O    | A     | Claude kapısı FIFO: sohbet turu ve kontroller uzun tasarım döngülerinin arkasında bekliyor (önceden kayıtlı, kısmen) | `claude/gate.ts:327`                                       |
| C-08 | O    | A     | Sohbet turu beklerken hafif yuvayı tutuyor; `schedule.publish` ve `content.check` dağıtılamayabiliyor                | `contract/src/job.ts:170`                                  |
| C-09 | O    | ?     | Kirası düşüp kuyruğa dönen iş, eski worker'ın "iptal" sonucuyla kalıcı iptal oluyor                                  | `hub/store.ts:152`, `hub.ts:705`                           |
| C-10 | O    | ?     | Mac uykusu uzun işlerin deneme hakkını yiyor; sonradan gelen başarılı sonuç atılıyor                                 | `hub.ts:897`                                               |
| C-11 | O    | ?     | Worker çökerse sohbet turu baştan koşuyor; mesaj siliniyor, yan etkiler tekrarlanıyor                                | `routes/worker-runs.ts:61`, `main.ts`                      |
| C-12 | O    | A     | Donan ama çökmeyen API ya da worker fark edilmiyor; 8 denemeden sonra otomatik toparlanma yok (önceden kayıtlı)      | `host/supervisor.ts:117`                                   |
| C-13 | O    | A     | İş durumu yoklaması API trafiğinin %62'si; log döndürmesi yalnızca birkaç saatlik geçmiş tutuyor                     | `generate/wecra/runner.ts:72`                              |
| C-14 | O    | A     | Canlı API çalışma ağacından yeniden yükleniyor; bir birleştirme çakışması canlı derlemeyi bozdu                      | `api.log.1`                                                |
| C-15 | O    | A     | Gemini'nin statik yedek modelleri emekli (`gemini-2.5-*`)                                                            | `gemini/models.ts:17`                                      |
| C-16 | D    | A     | İş başına üst süre yok; sinyale uymayan işleyici yuvayı kalıcı tutuyor                                               | `runner.ts`                                                |
| C-17 | D    | A     | Yeniden dağıtılan işin ilerleme mesajları "eski deneme" diye atılıyor                                                | `runner.ts:163`                                            |
| C-18 | D    | A     | İzin kartı yoklamasında tek bir geçici API hatası aracı düşürüyor, kart "bekliyor" kalıyor                           | `chat/tools.ts:4455`                                       |
| C-19 | D    | A     | Akış logu açıkken iptal, "end sonrası write" ile worker'ı çökertiyor                                                 | `claude/runner.ts:213`                                     |
| C-20 | D    | A     | Yapılandırılmış Gemini çağrısında zaman aşımı yok                                                                    | `gemini/json-call.ts:479`                                  |
| C-21 | D    | A     | Alt süreçler grup olarak öldürülmüyor; worker sert ölürse `claude` süreçleri çalışmaya devam edebilir                | `claude/runner.ts`                                         |
| C-22 | D    | A     | "Mac'i uyanık tut" kuyrukta bekleyen her işi sebep sayıyor; süresiz uyanık kalıyor                                   | `system-services.ts:190`                                   |
| C-23 | D    | ?     | Zaman aşımı bağlam açılmadan dolarsa Chromium bağlamı sızıyor                                                        | `design-kit/src/render/renderer.ts:255`                    |
| C-24 | D    | A     | Claude oturumu yokken her denemede hata satırı basılıyor (216 satır)                                                 | `worker.log`                                               |

**C-02 ayrıntı.** Veritabanındaki 347 başarısız işin 330'u `canvas.session`; 312'si "Mac'teki tuvalde şu an 3 tasarım sürüyor" mesajıyla. Worker 20 saniyede bir yeni bir iş açarak yokluyor. Düzeltme: aynı işi beklet ya da tuvalde gerçek bir bekleme kuyruğu kur; "dolu" bir hata değil, bir bekleme durumu olmalı.

**C-07 ve C-08 birlikte.** Hafif şerit eklenmiş ama iki açık kalmış. Çözüm tek bir tasarım: etkileşimli işler için ayrılmış bir Claude yuvası ve yayın ile kontrol için her zaman boş kalan bir worker yuvası.

## D. Veri bütünlüğü ve yedek

| No   | Önem | Güven | Bulgu                                                                                                                                      | Yer                                           |
| ---- | ---- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------- |
| V-01 | K    | A     | Otomatik veritabanı kopyası her açılışta alınıp 5'e budanıyor; beşi de bugünden, geçmiş günlere dönüş yok                                  | `host/backup.ts:95`                           |
| V-02 | O    | A     | 474 MB medya için hiç yedek yok; otomatik kopya yalnızca D1'i kapsıyor                                                                     | `backups/`                                    |
| V-03 | O    | ✓     | Onay isteğinde yan etkiler durum kilidinden önce çalışıyor; çift tıklama iki render işi ya da iki ücretli üretim açıyor                    | `apps/api/src/lib/approvals.ts:234-317`       |
| V-04 | O    | A     | Yeni sürüm, geri yükleme ve HTML düzenleme durum denetimini toplu yazımın dışında yapıyor; yayımlanmakta olan post taslağa dönebiliyor     | `routes/contents.ts:744`                      |
| V-05 | O    | A     | Ürün fotoğrafı yükseltilince eski fotoğraf, başka yerde kullanılsa da çöpe atılıyor                                                        | `lib/approvals.ts:411`                        |
| V-06 | O    | ?     | Yedekleme ya da geri yükleme sürerken ayar değişikliği sunucuyu yeniden başlatabiliyor                                                     | `host/local-host.ts:476`                      |
| V-07 | O    | A     | Anahtar Zinciri yokken geri yüklemede eski mühürlü anahtarlar kalıyor; sonra eski kasa anahtarı kazanıp token'lar okunamaz oluyor          | `host/secrets.ts:163`                         |
| V-08 | O    | A     | Medya ve görsel seçiciler en yeni 1000 dosyada kesiliyor; her tuval kaydı render dosyası eklediği için yüklenen görseller listeden düşüyor | `media/media-data.ts:26`, `wecra/save.ts:205` |
| V-09 | O    | A     | Başka motorun taslağı postu salt okunur bırakıyor; tek seçenek taslağı silmek                                                              | `adapter/document-session.ts:207`             |
| V-10 | D    | ?     | HTML ve SVG kaydında "beklenen güncel sürüm" denetimi yok; telefondan gelen sürüm sessizce geri alınabilir                                 | `routes/contents.ts:992`                      |
| V-11 | D    | A     | Marka kitinin otomatik kaydı bayat taslakla yazabiliyor; sorunluyken sekmeden çıkınca düzenleme sessizce kayboluyor                        | `brand/brand-page.tsx:410`                    |
| V-12 | D    | A     | Açık postu silmek, kaydedilmemiş değişiklik varsa sahipsiz dosyalar ve yanıltıcı hata üretiyor                                             | `posts/trash.ts:43`                           |
| V-13 | D    | A     | Yeniden denemede açıklama kayboluyor (HTML ve Wecra)                                                                                       | `generate/handler.ts:388`                     |
| V-14 | D    | ?     | Geri yükleme ortasında çıkış engellenmiyor                                                                                                 | `main/app.ts:722`                             |
| V-15 | D    | ?     | Sır kaydında oku, bekle, yaz yarışı bir sırrı kaybedebiliyor                                                                               | `accounts/secrets.ts:69`                      |
| V-16 | D    | A     | Instagram'dan içe alınan postlar hiç silinemiyor                                                                                           | `lib/instagram-import.ts:326`                 |
| V-17 | D    | A     | Postlar ve takvim 1000 içerikte, planlar 300'de, iş listesi 200'de uyarısız kesiliyor                                                      | `posts/data.ts:40`, `state/jobs.ts`           |

## E. Üretim motorları

| No   | Önem | Güven | Bulgu                                                                                                     | Yer                                                  |
| ---- | ---- | ----- | --------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| U-01 | O    | A     | Varyantlar tasarım yönlerini paylaşıyor; biri iptal edilince kardeşleri de "Post üretilemedi" ile düşüyor | `generate/craft/directions.ts:454`                   |
| U-02 | O    | ✓     | Kullanıcının mesajı yeni Claude oturumunda 3.000 karakterde kesiliyor; Gemini'de kesilmiyor               | `chat/prompt.ts:204`                                 |
| U-03 | O    | A     | Yapay zekâ görsel yuvası yalnızca 4:5, 9:16 ve 1:1; yatay yuvada görselin yarıdan fazlası kırpılıyor      | `generate/slot-images.ts`, `contract/src/job.ts:417` |
| U-04 | O    | A     | HTML motoru yayımlanmış postu erken reddetmiyor; bütün model turları harcandıktan sonra 409               | `generate/handler.ts`                                |
| U-05 | O    | A     | Açıklama tonu düzeltme turları varsayılan motor Wecra'da yok                                              | `generate/wecra/agent.ts`                            |
| U-06 | O    | A     | `content.render` tuval sürümünü HTML gibi işliyor; yuvaya konan görsel görünmez kalıyor                   | `render/handler.ts:1007`                             |
| U-07 | D    | A     | HTML motoru "kare format" isteğini yok sayıyor                                                            | `generate/pipeline.ts:209`                           |
| U-08 | D    | A     | HTML'de tur sınırı 4, diğer motorlarda 3                                                                  | `generate/pipeline.ts:734`                           |
| U-09 | D    | A     | Ürün gerçekleri talimata revizyon tespitinden önce ekleniyor; talimatsız iş "revizyon" sayılıyor          | `generate/handler.ts:288`                            |
| U-10 | D    | A     | Wecra tek atış yeniden denemesi seri referanslarını düşürüyor                                             | `generate/wecra/engine.ts:764`                       |
| U-11 | D    | A     | Düzeltilemeyen lint hataları (eksik font gibi) bütün turları boşa harcıyor                                | `design-kit/src/lint/rules.ts:134`                   |
| U-12 | D    | A     | Gemini, OpenAI ve Codex yollarında araçların döndürdüğü görseller modele gitmiyor                         | `gemini/api-runner.ts:397`                           |
| U-13 | D    | ?     | `generate_reel` ücretli seslendirme için izin kartı göstermiyor                                           | `chat/tools.ts`                                      |
| U-14 | D    | A     | HTML, SVG ve Kod 1x JPEG, Wecra 2x PNG kaydediyor; aynı akışta netlik farkı                               | `design-kit/src/render`                              |

## F. iPhone

| No   | Önem | Güven | Bulgu                                                                                                 | Yer                              |
| ---- | ---- | ----- | ----------------------------------------------------------------------------------------------------- | -------------------------------- |
| T-01 | O    | A     | Mac'te kaldırılmış telefon "bağlı" ile "tanınmıyor" arasında gidip geliyor; eski akış 401 ile dönüyor | `IOSAppModel.swift:529-598`      |
| T-02 | O    | A     | Yoklamaya düşünce ya da yeniden bağlanınca biten işler bildirilmiyor, ızgara yenilenmiyor             | `IOSAppModel.swift:771`          |
| T-03 | O    | A     | Açılan her sohbetin soketi uygulama kapanana kadar açık kalıyor                                       | `IOSAppModel.swift:871`          |
| T-04 | O    | ?     | Paylaşım uzantısından kalan paylaşım iki kez teslim edilebilir                                        | `IOSShareInbox.swift`            |
| T-05 | O    | A     | 24 eşzamanlılık uyarısı; 17'si tek dosyada. Sonraki derleyicide hataya dönebilir                      | `ComposerSlideTransition.swift`  |
| T-06 | D    | A     | Post listesi her yüklemede sürüm başına ayrı istek atıyor                                             | `IOSPostsModel.swift:84`         |
| T-07 | D    | ?     | Yükleme yeniden denemesi tekilleştirilmiyor; aynı dosya iki kez oluşabilir                            | `APIClient.swift:598`            |
| T-08 | D    | A     | Video akışı bayt bayt okunuyor                                                                        | `AuthenticatedMediaLoader.swift` |
| T-09 | D    | A     | Listeler 2.000 kayıtta sessizce kesiliyor                                                             | `APIClient.swift:158`            |
| T-10 | D    | A     | Eskimiş mesajlar: "kararı Mac'ten ver", "bütçe Mac'te ayarlanır"                                      | `IOSAppModel.swift:397`          |

## G. Mac arayüzü ve altyapı (düşük önemli)

| No   | Güven | Bulgu                                                                               | Yer                               |
| ---- | ----- | ----------------------------------------------------------------------------------- | --------------------------------- |
| M-01 | A     | Yeni sohbette "Markasız" seçimi aynı anda ilk markaya geri dönüyor                  | `chat/new-chat-view.tsx:84`       |
| M-02 | A     | ⌘K araması yalnızca son 100 post ve 100 görselde arıyor                             | `shell/overlays.tsx:167`          |
| M-03 | A     | SVG ve Kod düzenleyicileri ham İngilizce hata gösteriyor                            | `adapter/document-session.ts:49`  |
| M-04 | A     | ⌘↩ onay engelliyken hiçbir geri bildirim vermiyor                                   | `post-editor/workspace.tsx:468`   |
| M-05 | A     | Pencere kapalıyken menü komutları ve ikinci açılış hiçbir şey yapmıyor              | `main/app.ts:136`                 |
| M-06 | A     | Geliştirme ve paket kopyası aynı anda açılamıyor; belge tersini söylüyor            | `main/index.ts:30`                |
| M-07 | A     | Öne gelince bulut eşitleme API hazır olmadan çalışıyor; her açılışta "fetch failed" | `main/app.ts:491`                 |
| M-08 | A     | Tünel henüz bağlanmadan "Açık" görünüyor                                            | `host/local-host.ts:874`          |
| M-09 | A     | LinkedIn sırrını Mac arayüzünden silmenin yolu yok                                  | `shared/accounts-ipc.ts`          |
| M-10 | A     | Geliştirmede kaydedilen galeri rotası pakette boş ekran açıyor                      | `state/app-store.ts:125`          |
| M-11 | A     | Wecra kopyası yoksa HTML, SVG ve Kod postları da açılmıyor                          | `post-detail/post-detail.tsx:403` |
| M-12 | A     | Demo sohbet kodu (`/demo`, `/test`) üretim paketinde                                | `features/chat-demo`              |
| M-13 | A     | "Sesle yaz" düğmesi yer tutucu                                                      | `chat/composer.tsx:612`           |

## H. Testler ve depo

| No   | Önem | Güven | Bulgu                                                                                      |
| ---- | ---- | ----- | ------------------------------------------------------------------------------------------ |
| D-01 | O    | A     | `engagement.test.ts:420` Türkiye saatiyle 23:00–24:00 arasında kalıyor (Y-06 ile aynı kök) |
| D-02 | O    | A     | `pnpm test` ilk hatada turu kesiyor; masaüstü testleri sonuç veremeden öldürülüyor         |
| D-03 | O    | A     | Yayın durum makineleri ve Hub için doğrudan birim testi yok                                |
| D-04 | D    | A     | 21 birleşmiş worktree 24 GB tutuyor; `spikes/` git'te 45 MB                                |
| D-05 | D    | A     | Dört belgede eskimiş bilgi var (bulut yayıncı, MCP, Kod motoru, paketleme)                 |

---

## Müşteri paneli dalındaki bulgular

`musteri-paneli` dalı ana dalda değil. Web arayüzü atılacak olsa da arka uç müşteri uygulamasına taşınacağı için bu bulgular geçerliliğini koruyor.

| No   | Önem | Güven | Bulgu                                                                                                                 |
| ---- | ---- | ----- | --------------------------------------------------------------------------------------------------------------------- |
| P-01 | O    | A     | `gemini`'den bulut yayıncı dağıtılırsa panel sessizce kaybolur; oradaki yapılandırmada D1 ve statik dosya bağları yok |
| P-02 | O    | A     | Giriş e-posta sayacı Turnstile'dan önce artıyor; biri müşterinin hesabını kilitleyebilir                              |
| P-03 | O    | ?     | Mac yorumları `updated_at` imleciyle çekiyor; yarışta bir revize isteği Mac'e hiç düşmeyebilir                        |
| P-04 | O    | A     | Sohbette sınır aşıldıktan sonra da her istek D1'e iki satır yazıyor                                                   |
| P-05 | O    | A     | Herhangi bir admin, başka bir admin için davet üretip hesabını devralabiliyor                                         |
| P-06 | D    | A     | Her etkin markanın adı ve logosu, onay bekleyen postlar, iç başlıklar ve sahibin Gemini anahtarı buluta çıkıyor       |
| P-07 | D    | A     | Arşivlenen markanın bulut verisi silinmiyor; hesap silme ucu yok                                                      |
| P-08 | D    | A     | Sohbet süzgeçleri kolay atlanıyor ve yanlış pozitif veriyor                                                           |
| P-09 | D    | A     | Göç numarası çakışıyor: dalda 0028, ana dalda 0028–0030 dolu                                                          |

---

## Düzeltme planı

Fazlar bağımlılık sırasına göre. Her faz kendi worktree'sinde, ayrı ajanla yürütülebilir; aynı dosyalara dokunan fazlar sırayla gitmeli.

### Faz 0 — Acil güvenlik ve disk (yarım gün)

- G-03: davet ve bootstrap dosyalarını sil.
- G-01: bağlantıyla gelen davette onay sayfası, `replacesToken` koşulu.
- G-02: bulut yayıncı ayarı için `requireLocal`.
- C-01: yerel çalışma zamanında gözlem izlerini kapat, mevcut dosyayı sil.
- D-01 ve D-02: saate bağlı testi sabitle, test turunu kesintisiz yap.

Bitti sayılır: iki güvenlik düzeltmesinin testi var, tam test turu gece yarısına yakın da geçiyor, gözlem klasörü büyümüyor.

### Faz 1 — Yayın güvenilirliği (1–2 gün)

- Y-01, Y-02, Y-03: sonuç eşitlemesi, adres değişimi, açık "yeniden dene" niyeti. Üçü aynı dosyalarda; tek ajan.
- Y-04: "Şimdi yayınla" mevcut zamanlamayı öne çeksin, Türkçe hata versin.
- Y-06, Y-07, Y-08, Y-13: küçük düzeltmeler.
- G-05 ve G-09: MCP kuralları, hesap PATCH'inin daraltılması.

Bitti sayılır: bulut sonuç eşitlemesi için "API yazımı başarısız" testi var; adres değişimi ya bekleyen siparişleri taşıyor ya reddediyor.

### Faz 2 — Tuval hattı ve kuyruk (3–4 gün)

En çok kullanıcı etkisi burada.

- C-02, C-03, C-04, C-05: tuval için gerçek bekleme kuyruğu, süresi dolan işin iptali, kısa kapanış, tekrar çağrı kimliği.
- C-07, C-08: etkileşimli Claude yuvası, yayın ve kontrol için ayrılmış worker yuvası.
- C-09, C-10, C-17: Hub'da kira ve deneme sayımı (API tarafı).
- C-11, C-19: worker'a süreç düzeyi hata işleyicisi, sohbet turunun süreç kaybında "yarıda kaldı" ile kapanması.
- C-12, C-16: sağlık bekçisi ve iş başına üst süre.
- C-13: iş yoklamasını Hub olaylarına taşı.

Bitti sayılır: on postluk bir plan üretilirken sohbet birkaç saniyede cevap veriyor; `canvas.session` başarısız iş sayısı sıfıra yakın.

### Faz 3 — Veri bütünlüğü ve yedek (2 gün)

- V-01, V-02: göç seviyesine bağlı kopya, günlük derinlik, medya için haftalık otomatik yedek.
- V-03, V-04, V-05: onay ve sürüm yazımlarında önce durum kilidi.
- V-06, V-07, V-14: bakım kilidi, geri yüklemede anahtar tutarlılığı.
- V-08, V-17: render dosyalarını ayrı kaynakla işaretle, listeleri sunucudan sayfala.
- V-09, V-10: motor başına taslak, beklenen sürüm denetimi.

### Faz 4 — Üretim motorları (2–3 gün)

- Ortak motor iskeleti: ön kontrol, yeniden kullanım, açıklama sonlandırma tek yerde. U-04, U-05, U-07, U-08, U-10, V-13 bununla birlikte kapanır.
- U-01, U-02, U-03, U-06, U-11.
- G-04: web aracı kullanılan turda yazma kilidi, yayına çıkan metinde izin kartı.

### Faz 5 — iPhone ve arayüz (2 gün)

- T-01, T-02, T-03, T-04, T-05.
- G-06, G-07, G-08: cihaz anahtarına süre ve yenileme, kendi kendini iptal eden çıkış ucu.
- M-01 – M-13 ve kalan düşük önemliler.

### Faz 6 — Hijyen (yarım gün, onayınla)

- D-04: worktree ve dal temizliği. Silme işlemi olduğu için ayrıca onayını isteyeceğim.
- D-05: belgeleri güncelle. C-15: model listesini güncelle. Kullanımdan kalkmış iki paketi değiştir.

### Fazlar arasında dikkat edilecekler

- Faz 1 ve Faz 2, `publish/` ile `hub/` dosyalarında ayrışıyor; paralel yürüyebilir.
- Faz 2 ve Faz 4, `generate/wecra/` klasöründe çakışıyor; sırayla gitmeli.
- Canlı Studio çalışma ağacından yeniden yüklendiği için (C-14) birleştirmeler sen Studio'yu kullanmıyorken yapılmalı; kalıcı çözüm canlı kopyayı paketten çalıştırmak.
