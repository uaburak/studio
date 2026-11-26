# Studio — Müşteri Uygulaması Raporu

Tarih: 2026-11-25 · Set: [1 Teknik rapor](01-TEKNIK-RAPOR.md) · [2 Hatalar](02-HATALAR-VE-DUZELTME-PLANI.md) · [3 Özellikler](03-YENI-OZELLIK-PLANI.md) · **4 Müşteri uygulaması**

Konu: `social.burakkoc.net` üzerindeki web paneli yerine müşteriye de bizimki gibi bir uygulama vermek. Bu rapor benim değerlendirmem; "veri Mac'te kalır" gibi mevcut kararlarla sınırlanmadı. Onlardan ayrıldığım yerleri açıkça yazdım.

## Kısa cevap

- **Web panelinin arayüzünü at, arka ucunu tut.** Panelin yaklaşık 2.500 satırlık web arayüzü gider; kimlik, roller, marka kapsamı, Mac'ten yansıtma, yorum ve revize, medya ve sohbet arka ucu müşteri uygulamasının temeli olur. Bu kod güvenli yazılmış; incelemede marka kapsamı ihlali ya da XSS çıkmadı.
- **Müşteri uygulaması buluta bağlanmalı, senin Mac'ine değil.** Mac'e bağlanan bir müşteri uygulaması Mac kapalıyken çalışmaz ve saldırı yüzeyini senin bilgisayarına taşır.
- **Önce iPhone.** Mevcut iPhone uygulamasının ekranları (postlar, onay, takvim, sohbet) müşterinin ihtiyacının karşılığı; aynı kod tabanından ikinci bir hedef olarak çıkar. Mac sürümü ikinci adım.
- **Tek uygulama değil, tek kod tabanı.** Senin Studio'n ve müşteri uygulaması aynı bileşenleri paylaşır ama ayrı uygulamalardır. Müşteri uygulamasının içinde sahip yetkisi taşıyan hiçbir kod yolu olmamalı.

## 1. Bugün ne var

### 1.1 Web paneli (`musteri-paneli` dalı)

Ana dalda yok; 14 commit ileride, 120 commit geride ayrı bir dalda. Bulut yayıncı Worker'ının içinde çalışıyor.

| Katman             | İçerik                                                                                                                       |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| Roller             | `admin` (her marka, kullanıcı yönetimi) ve `customer` (yalnızca bağlandığı markalar)                                         |
| Müşterinin gördüğü | Kabul edilmiş planlar, incelemedeki ve sonraki postlar (görsel, metin, tarih, yayın bağlantısı), yorum dizisi, kendi sohbeti |
| Müşterinin yaptığı | Yorum, "revize iste" işaretli yorum, yanıt, Gemini ile araçsız sohbet                                                        |
| Veri               | Ayrı D1 veritabanı, 12 tablo; medya R2'de, 15 dakikalık imzalı adreslerle                                                    |
| Yansıtma           | Mac yaklaşık 30 saniyede bir buluta iter; bulut Mac'i hiç çağırmaz                                                           |
| Mac tarafı         | Post ayrıntısında "Müşteri notları" paneli, `customer_feedback` tablosu                                                      |

**Canlı durumu.** Yapılandırmada gerçek veritabanı kimliği ve Turnstile anahtarı var, Mac'te davet ve bootstrap dosyaları duruyor; panel büyük olasılıkla dağıtılmış. Ama çalıştırdığın Studio `gemini` dalından derlendiği için Mac şu an buluta hiçbir şey yansıtmıyor. Yani canlıda boş ya da eski bir panel duruyor olmalı. Bunu dış adrese istek atmadan çıkardım; kesin durum için Cloudflare panelinden bakmak gerekir.

**Eksik kalanlar.** Planın altıncı fazı (sertleştirme ve dağıtım belgesi) yapılmamış. Post listesinde revize rozeti, masaüstü bildirimi, iPhone tarafı, revizenin sohbet ajanına bağlanması ve "Onaylıyorum" düğmesi de yok.

### 1.2 Senin uygulamaların

- **Mac uygulaması** yerel API'ye bağlı ve onu kendisi başlatıyor. Rol kavramı arayüzde de API'de de yok.
- **iPhone uygulaması** Mac'e eşleşiyor; eşli telefon neredeyse tam sahip yetkisinde. Marka kapsamı yok: her kimlik bütün markaları görüyor.
- Sohbetler, iş akışı ve arama markaya göre süzülmüyor.

Sonuç: müşteri modu, mevcut uygulamada ekran gizleyerek kurulamaz. Yetki sunucuda zorlanmak zorunda.

## 2. "Bizimki gibi uygulama" iki anlama gelir

|                      | A — Müşteri istemcisi                                         | B — Müşterinin kendi Studio'su                                                                                            |
| -------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Müşteri ne yapar     | Senin ürettiğin içeriği görür, onaylar, revize ister, konuşur | Kendi içeriğini kendisi üretir                                                                                            |
| Üretim nerede        | Senin Mac'inde                                                | Müşterinin Mac'inde ya da bulutta                                                                                         |
| Bugünkü koda uzaklık | Yakın: arka ucun çoğu var                                     | Çok uzak: tek sahip varsayımı her katmanda                                                                                |
| Gerekenler           | Rol ve marka kapsamı, bulut kimliği, push, müşteri arayüzü    | Çok kiracılı API, yapay zekâ için API anahtarı ve faturalama, Meta uygulama incelemesi, imza ve güncelleme, Wecra lisansı |
| Süre (ajanlarla)     | Haftalar                                                      | Aylar                                                                                                                     |

**Önerim A, ve A'yı B'nin ilk adımı olacak şekilde kurmak.** Gerekçe:

- Söylediğin şey ("müşteri tarafında da uygulama") web panelinin yerine geçen bir şey; panelin işi de A.
- A'nın kurduğu şeyler (hesap, rol, marka kapsamı, bulutta kimlik, push, denetim kaydı) B'nin de ön koşulu. Boşa gitmez.
- B'nin önünde kod dışı engeller var: sohbet ve tasarım bugün senin kişisel Claude aboneliğinle çalışıyor ve bu başkalarına hizmet vermek için kullanılamaz; Meta uygulaman geliştirme modunda ve başkalarının hesabını bağlayabilmesi için incelemeden geçmesi gerekir; pakette kapalı kaynak Wecra ve Apple cihaz çerçeveleri var.

B'yi istiyorsan bunu ayrı bir ürün kararı olarak ele almak gerekir; son bölümde ne gerektirdiğini özetledim. Raporun geri kalanı A'yı anlatıyor.

## 3. Önerilen mimari

```
 Müşteri uygulaması (iPhone, sonra Mac)          Senin Studio'n (Mac + iPhone)
        │  hesapla giriş, HTTPS                          │ yerel API (bugünkü gibi)
        ▼                                                 ▼
 ┌──────────────── Studio Bulut (Cloudflare) ────────────────┐      Mac'teki worker
 │ Kimlik: kullanıcı, oturum, cihaz, davet                    │◄──── yansıtma: plan, post,
 │ Yetki: rol + marka kapsamı (her sorguda)                   │      görsel, istatistik
 │ Müşteri verisi: plan, post, medya, yorum, onay, sohbet     │────► geri akış: onay,
 │ Gerçek zamanlı kanal (marka başına) + push (APNs)          │      revize, yorum
 │ Yayın siparişleri (bugünkü bulut yayıncı)                  │
 └────────────────────────────────────────────────────────────┘
```

### 3.1 Bulut arka ucu

Panelin arka ucu aynen taşınır, şunlar eklenir:

| Parça                    | Durum       | Yapılacak                                                                                      |
| ------------------------ | ----------- | ---------------------------------------------------------------------------------------------- |
| Kullanıcı, davet, şifre  | Var         | Davet bağlantısı web sayfası yerine uygulamayı açsın; kod girişi de olsun                      |
| Oturum                   | Çerezli     | Erişim ve yenileme token'ına çevir; mantık (özet saklama, kayan ömür, toplu iptal) aynen kalır |
| Yetki katmanı            | Var, sağlam | Aynen; en değerli parça                                                                        |
| Bot koruması             | Turnstile   | Uygulamada karşılığı yok; iPhone'da App Attest, ayrıca hız sınırı                              |
| Plan, post, medya okuma  | Var         | Sayfalama ve "şundan sonrası" imleci ekle                                                      |
| Yorum ve revize          | Var         | İmleci sıra numarasına çevir (bugünkü zaman damgası imleci revize kaçırabiliyor)               |
| Sohbet                   | Var         | Kelime süzgeçlerini ikincil yap; asıl kararı model versin                                      |
| **Müşteri onayı**        | Yok         | Yeni: onay kaydı, post özetine bağlı                                                           |
| **Cihaz kaydı ve push**  | Yok         | Yeni: cihaz tablosu, APNs gönderici                                                            |
| **Gerçek zamanlı kanal** | Yok         | Yeni: marka başına Durable Object ve WebSocket                                                 |
| **Sürüm uyumu**          | Yok         | İstemci sürümü başlığı, en düşük desteklenen sürüm                                             |
| **Hesap silme**          | Yok         | App Store şartı ve KVKK gereği                                                                 |

### 3.2 Mac ile bulut arasındaki akış

Bugünkü model doğru: Mac iter, bulut Mac'i asla çağırmaz. Değişecekler:

- **Ayrı anahtar.** Bugün tek `PUBLISHER_TOKEN` hem yayın siparişlerini hem bütün müşteri verisini yetkilendiriyor. Yansıtma için ayrı bir anahtar olmalı.
- **Daha az veri.** Bugün müşterisi olmayan markaların adı ve logosu, postların iç çalışma başlığı ve senin Gemini anahtarın da buluta çıkıyor. Yalnızca müşterisi olan markalar yansısın; müşteriye görünen başlık ayrı bir alan olsun; müşteri sohbeti için ayrı, kotalı bir anahtar kullanılsın.
- **Gecikme.** Otuz saniyelik yoklama yerine Mac de gerçek zamanlı kanala bağlansın; müşterinin onayı Mac'e saniyeler içinde düşsün.

**Mevcut karardan ayrıldığım yer.** "Buluta yalnızca zamanlanmış postlar çıkar" ilkesi bu işle uyuşmuyor; müşteriye gösterilecek her şey bulutta durmak zorunda. Panel dalı bu ilkeyi zaten bilerek genişletmişti. Ben bir adım daha ileri gidip şunu öneriyorum: müşteriye dönük veri için **bulut doğru kaynak** olsun (onay, revize, yorum, sohbet orada doğar), Mac bunların kopyasını tutsun. Üretim verisi (tuval belgeleri, marka kiti, istemler, taslaklar) Mac'te kalır.

### 3.3 Roller

| Yetenek                                  | Sahip       | Ekip üyesi      | Müşteri                      |
| ---------------------------------------- | ----------- | --------------- | ---------------------------- |
| Marka kapsamı                            | Hepsi       | Atanan markalar | Kendi markaları              |
| Plan ve postları görme                   | ✓           | ✓               | Yalnızca müşteriye açılanlar |
| Taslakları, istemleri, maliyeti görme    | ✓           | ✓               | –                            |
| Üretme, tuvalde düzenleme                | ✓           | ✓               | –                            |
| Onay                                     | Ajans onayı | Ajans onayı     | Müşteri onayı                |
| Revize isteme, yorum                     | ✓           | ✓               | ✓                            |
| Zamanlama, yayın                         | ✓           | İsteğe bağlı    | –                            |
| Malzeme yükleme (fotoğraf, video, brief) | ✓           | ✓               | ✓                            |
| Ayarlar, anahtarlar, hesap bağlama       | ✓           | –               | –                            |
| Kullanıcı ve müşteri yönetimi            | ✓           | –               | –                            |

Bugünkü panelde herhangi bir admin başka bir adminin hesabını devralabiliyor; "sahip" ile "ekip üyesi" ayrımı bunu kapatır.

## 4. Müşteri uygulaması

### 4.1 Ekranlar

Hepsinin karşılığı bugünkü iPhone uygulamasında var; müşteri sürümü bunların sadeleşmiş hâli.

| Ekran                         | İçerik                                                                   | Kaynak                                     |
| ----------------------------- | ------------------------------------------------------------------------ | ------------------------------------------ |
| **Onay bekleyenler** (açılış) | Kararını bekleyen postlar; tek dokunuşla onay ya da revize               | Mevcut onaylar ekranı                      |
| **Profil**                    | Markanın postları Instagram ızgarası gibi; akış, story ve Reels görünümü | Mevcut postlar ekranları                   |
| **Post ayrıntısı**            | Slaytlar, açıklama, tarih, durum, yorum dizisi                           | Mevcut ayrıntı, düzenleme araçları olmadan |
| **Takvim**                    | Ne zaman ne çıkacak                                                      | Mevcut takvim, taşıma ve iptal olmadan     |
| **Planlar**                   | Ayın planı ve kalemleri                                                  | Yeni, küçük                                |
| **Sohbet**                    | Markasıyla ilgili soru; cevaplanamayan sana yönlenir                     | Mevcut sohbet arayüzü, farklı arka uç      |
| **Malzeme gönder**            | Fotoğraf, video, not; paylaşım uzantısından da                           | Mevcut paylaşım uzantısı                   |
| **Sonuçlar**                  | Aylık özet, en iyi postlar, rapor                                        | Yeni; özellik planındaki aylık rapor       |
| **Hesap**                     | Bildirimler, cihazlar, çıkış, hesabı sil                                 | Yeni, küçük                                |

### 4.2 Üç temel akış

**Onay.** Bugün tek bir onay var. İkiye ayrılmalı: sen postu müşteriye gönderirsin ("müşteri onayında"), müşteri onaylar, sonra post zamanlanabilir hâle gelir. Müşteri onayı da senin onayın gibi postun özetine bağlanır: müşteri onayladıktan sonra post değişirse onay düşer ve müşteriye yeniden gider. Marka başına ayar: müşteri onayı zorunlu mu, yoksa bilgilendirme mi.

**Revize.** Müşteri slaytın üstünde bir noktaya dokunup not bırakır. Bu not **yapay zekâya gitmez**, sana gelir. Sen tek dokunuşla "yapay zekâ ile uygula" dersin, post revize edilir, yeni sürüm müşteriye döner. İki nedenle böyle: her yapay zekâ turu senin kotandan harcar, ve müşterinin yazdığı metnin doğrudan araç kullanan bir ajana gitmesi güvenlik açığıdır.

**Sohbet.** Müşteri kendi markasının planını ve postlarını soran, araçsız bir asistanla konuşur. Asistan üretim yapmaz, yayın değiştirmez. Cevaplayamadığını sana yönlendirir ve sen kendi uygulamandan cevaplarsın.

### 4.3 Bildirimler

Push bildirimi bu uygulamanın çalışması için şart; müşteri uygulamayı açık tutmaz.

- Müşteriye: onayını bekleyen post, revizenin tamamlanması, postun yayımlanması, senin yanıtın, aylık rapor.
- Sana: müşteri onayladı, revize istedi, mesaj yazdı, malzeme gönderdi.
- Bildirimden doğrudan eylem: "Onayla", "Aç".

Bu altyapı senin uygulamanın bugünkü eksiğini de kapatır: bulut yayıncı yayın sonucunu Mac'in açılmasını beklemeden telefonuna bildirebilir.

### 4.4 Mac sürümü

"Aynı bizimki gibi" Mac'te de uygulama demekse iki yol var:

- **Kısa yol:** iPhone uygulaması Apple çipli Mac'lerde olduğu gibi çalıştırılabilir. Ek iş neredeyse yok; görünüm telefon uygulaması gibi kalır.
- **Asıl yol:** Electron uygulamasına "istemci modu". Bu modda yerel sunucu, worker ve tuval hiç başlamaz; uygulama buluta bağlanır ve postları render edilmiş görsellerle gösterir. Bugün Wecra kopyası olmadan hiçbir post açılmıyor; istemci modu Wecra'sız çalışmak zorunda, çünkü kapalı kaynak Wecra'yı müşteriye dağıtmak lisans sorunu. Ayrıca Developer ID imzası, notarize ve otomatik güncelleme gerekir.

Önerim: önce iPhone, Mac için başlangıçta kısa yol, müşteri talebi olursa asıl yol.

## 5. Senin tarafında değişecekler

- **Müşteriler ekranı** (Mac ve iPhone): müşteri davet et, markaya bağla, cihazlarını gör, erişimini kaldır. Bugün bunlar yalnızca web panelinde.
- **Müşteriye gönder** düğmesi ve postta "müşteri onayında", "müşteri onayladı", "revize istendi" durumları; listede rozet.
- **Müşteri gelen kutusu:** revize istekleri, yorumlar, sohbet yönlendirmeleri, gelen malzemeler. Marka düzeyinde; bugün postu silinen notlar hiçbir ekranda görünmüyor.
- **"Müşteri gözüyle gör":** müşterinin tam olarak ne gördüğünü önizleme.
- **iPhone'un buluta da bağlanması.** Bugün telefonun Mac'e bağlı; Mac kapalıyken müşteriye cevap verebilmen için telefonun müşteri gelen kutusunu buluttan okuması gerekir. Bu, telefon uygulamasında ikinci bir bağlantı demek.
- **Denetim kaydı:** kim neyi ne zaman onayladı.

## 6. Web panelinin kaldırılması

1. Mac'teki `portal-admin-invite.txt` ve `portal-bootstrap-token` dosyalarını sil; davet kullanılmadıysa geçersiz kıl.
2. Tek dağıtım kaynağı belirle. Bugün iki dal aynı Worker'ı farklı yapılandırmayla dağıtabiliyor; `gemini`'den dağıtım paneli sessizce kaldırır, `musteri-paneli`'nden dağıtım `gemini`'deki yayıncı düzeltmelerini geri alır.
3. Dalı olduğu gibi birleştirme; **seçerek taşı.** Arka uç dosyaları temiz gelir (ana dal bulut yayıncıya hiç dokunmamış). Çatışan dört dosya veritabanı göçüyle ilgili; müşteri geri bildirimi göçü 0031 olarak yeniden üretilmeli.
4. `public/` altındaki web arayüzünü taşıma. Yerinde küçük bir statik sayfa kalsın: davet karşılama sayfası ("uygulamayı indir"), evrensel bağlantı dosyası, gizlilik politikası, hesap silme. App Store bunları ister.
5. Veritabanını tut; şema müşteri uygulamasının temeli.

## 7. Dağıtım

- **Apple Developer Programı** üyeliği gerekir (yıllık ücretli). Push bildirimi, App Store ve Mac imzası için ön koşul.
- **iPhone:** önce TestFlight (ilk müşterilerle deneme), sonra App Store'da **listelenmemiş dağıtım**. Uygulama mağazada aranarak bulunmaz, yalnızca bağlantıyla kurulur; kapalı bir müşteri uygulaması için doğru kanal.
- **App Store incelemesi için:** uygulama içinden hesap silme, gizlilik bildirimi dosyası, gizlilik politikası adresi, inceleme ekibi için deneme hesabı, yerel ağ izinlerinin müşteri sürümünden çıkarılması, demo ve örnek veri kodunun yayın sürümünden çıkarılması.
- **Ad ve görünüm:** tek uygulama, girişten sonra ajansın ve markanın logosu yüklenir. Müşteri başına ayrı uygulama gereksiz.
- **KVKK:** müşteri verisi (ad, e-posta, yorumlar, sohbet) bulutta tutulacak. Saklama süresi, silme talebi ve aydınlatma metni gerekir. Bu konuda bir hukukçuya danışmanı öneririm.

## 8. Güvenlik koşulları

Müşteri uygulamasından önce kapatılması gerekenler, hata planındaki numaralarıyla:

- **G-01 ve G-02.** Müşteri uygulaması yayımlanınca bulut alan adın bilinir hâle gelir; sahip tarafındaki bu iki açık daha değerli hedef olur.
- **G-07 ve G-08.** Süresiz cihaz anahtarı ve sunucuda iptal edilmeyen çıkış deseni müşteri uygulamasına taşınmamalı.
- Panel dalındaki P-02 – P-05.

Tasarım kuralları:

- Müşteri token'ı hiçbir zaman sahip yetkisi taşımaz ve senin Mac'ine ulaşamaz.
- Marka kapsamı her sorguda sunucuda uygulanır; istemcinin gönderdiği marka kimliğine güvenilmez.
- Müşterinin yazdığı metin, araç kullanan bir ajana doğrudan gitmez.
- Müşteriye yalnızca senin açıkça gönderdiğin postlar görünür; taslaklar, istemler, maliyet ve başarısız yayın ayrıntıları görünmez.

## 9. Yol haritası

Her adım kendi başına çalışır bir sonuç bırakır.

| Adım                                | İçerik                                                                                                             | Bitti sayılır                                                                                   |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| **0. Temizlik**                     | Davet dosyaları, hata planı Faz 0, tek dağıtım kaynağı                                                             | İki kritik açık kapalı; Worker tek yerden dağıtılıyor                                           |
| **1. Arka ucu taşı**                | Panel arka ucunu ve Mac yansıtmasını ana dala al; web arayüzünü bırak; göçü yeniden üret; panel bulgularını düzelt | Testler ana dalda geçiyor; Mac buluta yansıtıyor                                                |
| **2. Uygulama kimliği**             | Token'lı oturum, cihaz kaydı, uygulamayı açan davet, hesap silme, ayrı yansıtma anahtarı                           | Bir deneme hesabı komut satırından giriş yapıp kendi markasını okuyor, başka markayı okuyamıyor |
| **3. Müşteri onayı ve revize**      | Onay kaydı, post durumları, nokta bırakmalı revize, senin tarafında gelen kutusu ve "yapay zekâ ile uygula"        | Uçtan uca: gönder, revize iste, uygula, onayla, zamanla                                         |
| **4. Push ve gerçek zamanlı**       | APNs gönderici, marka kanalı, bildirim eylemleri                                                                   | Mac kapalıyken yayın sonucu telefona düşüyor                                                    |
| **5. iPhone müşteri uygulaması**    | StudioKit'i ikiye böl (ortak çekirdek ve Mac bağlantısı), yeni hedef, ekranlar                                     | Simülatörde bütün akışlar çalışıyor                                                             |
| **6. Senin uygulamandaki ekranlar** | Müşteriler, gelen kutusu, "müşteri gözüyle gör", telefonun buluta bağlanması                                       | Web paneli olmadan müşteri yönetebiliyorsun                                                     |
| **7. Dağıtım**                      | Developer üyeliği, TestFlight, bir gerçek müşteriyle deneme, listelenmemiş yayın                                   | İlk müşteri kendi telefonundan onay veriyor                                                     |
| **8. Mac istemcisi** (isteğe bağlı) | Electron istemci modu, imza, güncelleme                                                                            | Müşteri Mac'te aynı arayüzü kullanıyor                                                          |

Adım 1–3 ve 6 senin uygulamanı da iyileştirir ve müşteri uygulaması hiç yayımlanmasa bile işe yarar. Adım 4, özellik planındaki push bildirimiyle aynı iş.

## 10. Senden beklenen kararlar

1. **A mı B mi?** Müşteri senin içeriğini mi onaylayacak, yoksa kendi Studio'sunu mu çalıştıracak? Rapor A'yı varsayıyor.
2. **Müşteri onayı zorunlu mu?** Müşteri onaylamadan post zamanlanabilsin mi, marka başına mı ayarlansın?
3. **Müşteri incelemedeki postu görsün mü?** Panel bugün senin onayından önceki postları da gösteriyor. Önerim: yalnızca senin "müşteriye gönder" dediklerin.
4. **Mac sürümü ne kadar önemli?** Kısa yol yeterli mi, yoksa tam Mac istemcisi mi isteniyor?
5. **Apple Developer üyeliği.** Bu olmadan adım 4 ve 7 başlayamaz.

## Ek: B yolu ne gerektirir

Müşterinin kendi Studio'sunu çalıştırması ayrı bir ürün. Başlıca işler:

- **Çok kiracılı API.** Kimlikte kullanıcı ve kiracı yok; sorgular kiracıya göre süzülmüyor (yaklaşık 195 veritabanı çağrısı doğrudan); ayarlar, anahtarlar, Hub ve kasa anahtarı tekil.
- **Yapay zekâ.** Kişisel Claude aboneliği yerine API anahtarıyla çalışan ajan; müşteri başına kota ve faturalama. Bugünkü sınır ve kullanım mantığı aboneliğe göre yazılmış.
- **Mac'e bağlı parçalar.** Wecra tuvali, Apple Vision ile etiket koruma, Kod motorunun kapalı alanı ve `say` seslendirmesi Mac dışında çalışmıyor. HTML ve SVG motorları, Reels ve Gemini görsel üretimi buluta taşınabilir.
- **Sosyal hesaplar.** Ya senin Meta uygulaman incelemeden ve işletme doğrulamasından geçer, ya her müşteri kendi geliştirici uygulamasını açar.
- **Dağıtım.** İmza, notarize, otomatik güncelleme, kurulum sihirbazı, çökme raporu, Wecra ve cihaz çerçeveleri için lisans.

A'nın 1–4. adımları bu yolun da ilk adımları; B'ye karar verirsen o noktadan devam edilir.
