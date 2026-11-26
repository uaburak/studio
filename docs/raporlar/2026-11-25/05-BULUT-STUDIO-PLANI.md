# Studio — Bulut Studio Planı

Tarih: 2026-11-26 (üçüncü sürüm) · Set: [1 Teknik rapor](01-TEKNIK-RAPOR.md) · [2 Hatalar](02-HATALAR-VE-DUZELTME-PLANI.md) · [3 Özellikler](03-YENI-OZELLIK-PLANI.md) · [4 Müşteri uygulaması](04-MUSTERI-UYGULAMASI-RAPORU.md) · **5 Bulut Studio**

Bu sürüm, Wecra deposunun (`DesignerV2`, 1.6.4) incelenmesinden sonra yazıldı ve önceki iki sürümün yerine geçer. Wecra incelemesinde hiçbir şey çalıştırılmadı; bulgular kod ve belge okumasına dayanıyor.

## İstenen

- Mac'te yaptığımız her şey bulutta dursun; müşteri kendine ait olanı buluttan okusun.
- Mac kapalıyken telefondan plan hazırlatıp üretim yaptırabileyim.
- Ayrı bir müşteri uygulaması olsun; Studio web'de de çalışsın.
- Mac açıkken öncelik Mac'te olsun; Mac'e ulaşılamazsa sunucu devreye girsin.
- Bütün uygulamaların veri kaynağı web olabilir.

## Karar özeti

1. **Tek doğru kaynak bulut.** Mac, telefon, web ve müşteri uygulaması aynı bulut API'sinin istemcisi. Mac ile bulutu iki eş sistem olarak eşitlemiyoruz.
2. **"Önce Mac" kuralı üretimde uygulanır.** Veri her zaman buluttan okunur ve buluta yazılır. Bir üretim işi istendiğinde kuyruk onu önce Mac'teki worker'a verir (aboneliğin ve yerel araçlarınla); Mac yoksa bulut worker'ı üstlenir.
3. **Eşitleme altyapısı Wecra'dan alınır.** Wecra'da çalışan oda, protokol ve giden kuyruk kodu yeniden yazılmaz.
4. **Bulutta Wecra ile üretim henüz kanıtlanmış değil.** Wecra'nın kendisinde de sunucuda görsel üretimi çözülmemiş. Bu, işe başlamadan önce kısa bir denemeyle ölçülmeli.

## 1. Neden tek kaynak

Wecra bu sorunu çözerken iki eş sistemi eşitlememiş; bulutu tek sıralayıcı yapmış:

- Paylaşılan her dosya için bulutta tek bir yetkili oda var. Sırayı saat değil, sunucunun verdiği sıra numarası belirliyor. Saat tabanlı plan belgede duruyor ama kodda bırakılmış.
- Son yazan kazanır kuralı yalnızca tasarım belgelerinde, katman ve özellik düzeyinde kullanılıyor.
- Wecra'nın kendi ilişkisel verisinde (dosya adı, çöp kutusu, üyelik) son yazan kazanır yok. Orada kural: önce sunucu, çevrimdışıysa reddet.

Studio'nun verisi büyük ölçüde ilişkisel: postlar, sürümler, onaylar, zamanlamalar. Wecra'nın izlediği yol Studio için de doğru olan: bulut sıralar, istemciler giden kuyrukla yazar. Mac'i de sunucu yapmak, Wecra'nın bıraktığı saat tabanlı yola dönmek olurdu.

## 2. Mimari

```
 iPhone (sahip)    Mac uygulaması    Web    Müşteri uygulaması
        └───────────────┴────────────┴───────────┘
                          ▼ hesapla giriş
 ┌──────────────────── Studio Bulut ─────────────────────┐
 │ API: kimlik, rol, marka kapsamı · veri · medya         │
 │ İş kuyruğu · yayın zamanlayıcı · push · gerçek zamanlı │
 └──────────────┬───────────────────────────┬────────────┘
        önce    │                           │  Mac yoksa
        Mac worker'ı                  Bulut worker'ı
        (Mac uygulaması açıkken)      (konteyner)
        abonelik, yerel araçlar,      API anahtarı, HTML ve SVG,
        Wecra tuvali, Apple Vision    Reels, render, eşitleme işleri
```

**Mac uygulaması** arayüz olarak buluta bağlanır; açıkken bir de worker çalıştırır. Bu worker bugünkü worker'ın aynısı, yalnızca yerel API yerine bulut kuyruğuna bağlanır. Kuyruk bugün de worker'ları yapabildikleri iş türlerine göre ayırıyor; Mac'teki tuval çalıştırıcısı şimdiden ayrı bir worker.

**Mac çevrimdışıyken:** tuval düzenlemeleri bugünkü gibi yerel taslağa yazılır ve bağlanınca kaydedilir. Diğer işlemler (onay, zamanlama, üretim başlatma) bağlantı ister. Wecra'nın kuralı da bu.

**iPhone** her zaman buluta bağlanır. "Önce Mac" telefonda bağlantı seçimi olarak değil, üretimin nerede yapılacağı olarak karşılanır: telefondan başlattığın iş Mac açıksa Mac'te, kapalıysa bulutta çalışır. Böylece eşleştirme, tünel ve yerel ağ geçidi kalkar.

## 3. Wecra'dan alınacaklar

| Parça                                                                            | Wecra'daki yeri                                                              | Studio'da kullanımı                                          |
| -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Oda ve protokol                                                                  | `src/shared/multiplayer/room.ts`, `protocol.ts`, `fileRoom.ts`, `roomBox.ts` | Marka başına gerçek zamanlı kanal ve sıralı değişiklik akışı |
| Giden kuyruk, onay kaydı, sıralı yeniden gönderim                                | `src/store/personal/service.ts` içindeki `Link`                              | Mac ve telefon istemcisinde yazma kuyruğu                    |
| Oturum belirteci ve Google girişi                                                | `server/`                                                                    | Hesap ve oturum                                              |
| İçerik özetiyle adreslenen medya, referans sayımı, yükleme ve indirme kuyrukları | `server/`, `src/store/`                                                      | Medya deposu ve Mac'te yerel önbellek                        |
| Kesirli sıralama                                                                 | `fractionalIndex.ts`                                                         | Plan kalemleri ve slayt sırası                               |
| Web font kaynağı                                                                 | `createWebFontSource`                                                        | Studio'nun kendi font sunucusuyla                            |
| Web derlemesi ve Worker'dan sunma                                                | `vite.webapp.config.ts`, `server/src/webApp.ts`                              | Studio web arayüzü için örnek                                |

Uymayanlar: Wecra'nın belge biçimi, ağaç onarımı ve istemcinin anlık görüntü üretmesi. Studio post tuvallerini zaten değişmez sürüm dosyası olarak saklıyor; bunlar için oda eşitlemesi gerekmez, özetle adreslenen medya deposu yeter. Oda yalnızca aynı post iki kişi tarafından aynı anda düzenlenecekse gerekir.

Müşteri paneli dalındaki kimlik, rol ve marka kapsamı kodu da buraya taşınır.

## 4. Veri kuralları

Tek kaynak olsa da aynı anda birden çok istemci yazabilir. Wecra incelemesinin Studio için çıkardığı kurallar:

| Veri                            | Kural                                                                                                                                                                    |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Marka ve ürün alanları, ayarlar | Alan başına son yazan kazanır; satırın ya da JSON'un tamamı değil                                                                                                        |
| **Post sürümleri**              | Bugün `en büyük numara + 1` ile numaralanıyor; iki worker aynı numarayı üretebilir. Kimlik rastgele olmalı, numarayı bulut vermeli, iki dal oluşursa ikisi de saklanmalı |
| **Onay**                        | Belirli bir sürüme bağlı, koşullu yazım. Bayat onay uygulanamaz (bugünkü ilke)                                                                                           |
| **Zamanlama ve yayın**          | Yalnızca bulut yazar ve yayınlar; tekrar gönderime dayanıklı; iptal yayından önce gelir                                                                                  |
| **İş kuyruğu**                  | Son yazan kazanır değil, kiralama (bugünkü gibi)                                                                                                                         |
| Sohbet                          | Tur hangi worker'da çalışıyorsa o yazar; sıra numarası buluttan                                                                                                          |
| Medya                           | Özetle adreslenir; aynı dosya iki kez yüklenmez                                                                                                                          |

## 5. Bulutta ne çalışır

| İş                                                                     | Bulut worker'ı | Not                                                                    |
| ---------------------------------------------------------------------- | -------------- | ---------------------------------------------------------------------- |
| Sohbet ve planlama                                                     | ✓              | Gemini ve OpenAI API yolları kodda var; Claude için API yolu yazılmalı |
| HTML ve SVG motorları, kontroller, PDF                                 | ✓              | Chromium'lu konteyner                                                  |
| Reels                                                                  | ✓              | ffmpeg; seslendirme ücretli ses hizmetiyle                             |
| Yapay zekâ görseli                                                     | ✓              | Zaten doğrudan API                                                     |
| Yayın, istatistik, yorumlar                                            | ✓              | Yalnızca ağ ister                                                      |
| **Wecra ile üretim**                                                   | Denenecek      | Aşağıda                                                                |
| Abonelikle çalışan araçlar (Claude Code, Antigravity)                  | ✗              | Mac worker'ında                                                        |
| Etiketi birebir koruyan ürün görseli, Kod motoru, ücretsiz seslendirme | ✗              | Apple Vision ve macOS'a bağlı; Mac worker'ında                         |

### Wecra ile bulutta üretim: bilinenler ve bilinmeyenler

Lehte:

- Gizli tuval çalıştırıcısının kullandığı Wecra parçalarının hepsi tarayıcı kodu. Electron'a bağlı üç şey var: Mac'in font servisi, marka fontlarını ayrıştıran kod (tarayıcıya taşınabilir) ve çalıştırıcının ilerleme bildirimi.
- Motor tek iş parçacıklı; özel tarayıcı başlıkları gerekmiyor.
- Motor ekransız Chromium'da, yazılımla çizimle (WebGL2) Mac'te düzenli olarak test ediliyor.

Aleyhte:

- Motorun işlemciyle çizim yolu yok; görsel üretmek için WebGL2 ya da WebGPU gerekiyor. Wecra'nın kendi sunucu tarafı görsel üretimi de açık bir istemciye yaptırılıyor; "konteynerde ekransız Chromium" bir deneme notunda öneri olarak duruyor, kurulmamış.
- Mac'teki gizli pencere WebGPU ile, bulut WebGL2 ile çizecek. İkisi arasındaki piksel farkı ölçülmemiş.
- Mac'te kurulu fontlar bulutta yok; metin yedek fonta düşer.
- Google font dosyaları sabitlenmemiş bir kaynaktan geliyor; Mac indirdiğini süresiz saklıyor, yani iki taraf farklı sürüm kullanabilir.

### Fontlar

Metnin şekillendirilmesi motorun içinde yapılıyor, tarayıcıya bırakılmıyor. Bu iyi haber: aynı font dosyası verildiğinde yerleşim her yerde aynı olur. Çözüm fontları tek yerde toplamak:

- Marka fontları (yüklenen dosyalar) medya deposunda durur ve her worker'a oradan verilir.
- Google fontları sabit sürümle bulutta barındırılır; Mac de oradan alır.
- Yalnızca Mac'te kurulu olan fontla yapılmış tasarım bulutta üretilemez; marka kitinde böyle bir font seçiliyse uyarı gösterilir ve dosyanın yüklenmesi istenir.

### Deneme (işe başlamadan önce, yaklaşık bir iki gün)

1. Wecra'nın mevcut motor ekran görüntüsü betiğini Linux konteynerinde çalıştır; çiziyor mu, ne kadar sürüyor.
2. Studio'nun gerçek tuval çalıştırıcısını aynı konteynerde, font köprüsü web kaynağıyla değiştirilmiş olarak çalıştır.
3. Onaylı bir Gituar postunu üç yerde üret: Mac (WebGPU), Mac (WebGL2), Linux (WebGL2). Piksel farkını ölç.

Sonuç olumluysa bulut worker'ı Wecra ile de üretir. Olumsuzsa Mac kapalıyken HTML ve SVG motorları kullanılır, Wecra üretimi Mac'i bekler.

## 6. Yapay zekâ ve ücret

- **Mac worker'ı** aboneliğinle çalışır; kullanım başına ücret doğmaz. Mac açık olduğu sürece işler oraya gider.
- **Bulut worker'ı** API anahtarıyla çalışır. İlk sürümde Gemini yolu hazır; Claude için API yolu ayrıca yazılır.
- Aboneliğin sunucuda kullanımı resmî belgelerden doğrulandı: teknik olarak mümkün (`claude setup-token`, bir yıllık token), ama kullanım politikası ürün ya da hizmet geliştirenlerin API anahtarı kullanmasını istiyor. Müşteriye hizmet veren her çağrı API anahtarıyla yapılmalı; bulut worker'ını aboneliğe dayandırmayı önermiyorum.
- Aylık bütçe ve "bütçe dolunca dur" bulut worker'ındaki bütün çağrılara uygulanır.

## 7. Web arayüzü ve müşteri uygulaması

- **Web:** Mac uygulamasının arayüzü React; Electron'a doğrudan dokunan dosya sayısı 289'da 6. Wecra web'de aynı şeyi "köprü var mı" denetimiyle yapıyor ve Electron'a özgü özellikleri gizliyor. Studio web arayüzü aynı kod tabanından derlenir ve buluttan sunulur.
- **Müşteri uygulaması:** ayrı bir yerel uygulama. Aynı bulut API'sine müşteri rolü ve marka kapsamıyla bağlanır. Dördüncü belgedeki roller, onay ve revize akışı, ekranlar ve dağıtım bölümleri geçerli; "Mac'ten buluta yansıtma" bölümleri geçersiz, çünkü veri zaten bulutta.

## 8. Riskler

- **Geçiş büyük.** Mac uygulaması bugün kendi sunucusunu çalıştırıyor; tek kaynağa geçiş kimliği, bağlantıyı ve worker'ın bağlandığı yeri değiştirir. Adım adım yapılmalı; her adımda yerelde çalışır hâl korunmalı.
- **İnternet bağımlılığı.** Tuval düzenleme dışındaki işlemler bağlantı ister.
- **Hız.** Yerel API 10 ms'de cevap veriyor; bulutta her istek ağdan geçer. Medya için Mac'te yerel önbellek şart.
- **Aylık gider.** Cloudflare'in ücretli planı, bulut worker'ı için sunucu ve Mac kapalıyken yapılan üretimin yapay zekâ ücreti. Rakam vermiyorum; karar öncesinde güncel fiyatlarla tahmin çıkarılmalı.
- **Gizlilik.** Taslaklar, marka kitleri ve sosyal hesap token'ları bulutta durur. Müşteri verisi için KVKK yükümlülükleri doğar.
- **Güvenlik.** İnternete açık API'de rol modeli ve hız sınırı zorunlu.

## 9. Yol haritası

| Adım                    | İçerik                                                                                                                                                          | Sonunda                                                            |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| **B0. Deneme**          | Wecra tuvalinin Linux'ta çizimi ve piksel farkı                                                                                                                 | Bulutta Wecra üretimi var mı, bilinir                              |
| **B1. Kimlik**          | API'ye hesap, oturum, rol, marka kapsamı, kiracı kimliği; worker'a kapsamlı anahtar                                                                             | Yerelde, yeni kimlikle bugünkü gibi çalışır                        |
| **B2. Veri kuralları**  | Sürüm numaralama, koşullu onay, yayının tek yetkilisi, alan başına yazım                                                                                        | Çok istemcili yazmaya hazır                                        |
| **B3. Buluta taşıma**   | API'nin dağıtımı, veri ve medya taşıma (18 MB ve 474 MB), Mac ve telefonun buluta bağlanması, Mac worker'ının bulut kuyruğuna bağlanması, push, medya önbelleği | **Mac kapalıyken okuma, onay, zamanlama.** Üretim için Mac gerekir |
| **B4. Bulut worker'ı**  | Konteyner: sohbet ve plan, HTML ve SVG, render, Reels, eşitleme işleri; "önce Mac" yönlendirmesi; deneme olumluysa Wecra                                        | **Telefondan, Mac kapalıyken plan ve üretim**                      |
| **B5. Müşteri**         | Müşteri rolü, onay ve revize, ayrı müşteri uygulaması                                                                                                           | Müşteri kendi telefonundan onay verir                              |
| **B6. Web ve temizlik** | Web arayüzü; tünel, eşleştirme, yerel ağ geçidi ve ayrı bulut yayıncının kaldırılması                                                                           | Tek sistem                                                         |
| **B7. İsteğe bağlı**    | Claude için API yolu; Kod motoru ve etiket koruma için Linux karşılıkları                                                                                       | Mac'e bağlı iş azalır                                              |

Servisteki senaryon B4'ün sonunda çalışır. B3 tek başına da değerli.

## 10. Diğer planlara etkisi

- **Hata planı.** Faz 3'teki Mac yedeği işleri (V-01, V-02, V-06, V-07, V-14) anlamını yitirir; yapılmamalı. API bütünlüğü düzeltmeleri (V-03, V-04, V-05, V-08) B2 ile birleşir. Faz 4 (üretim motorları) aynen geçerli. Faz 5'teki cihaz anahtarı işleri B1 ile birleşir.
- **Müşteri uygulaması raporu.** Yansıtma, ayrı veritabanı ve ayrı anahtar bölümleri geçersiz; gerisi geçerli.
- **Özellik planı.** Otopilot, yorumdan mesaja otomasyon, webhook ve push Mac'in açık olmasına bağlı olmaktan çıkar.

## 11. Senden beklenen kararlar

1. **"Önce Mac" yorumu doğru mu?** Telefonun her zaman buluta bağlanması ve önceliğin üretimde uygulanması (Mac açıksa iş Mac'te çalışır) istediğini karşılıyor mu? Yoksa telefonun veriyi de doğrudan Mac'ten okumasını mı istiyorsun? İkincisi iki eş sistemi eşitlemeyi geri getirir.
2. **Mac çevrimdışı çalışma.** Tuval düzenleme dışındaki işlemlerin bağlantı istemesi kabul edilebilir mi?
3. **Bulutta ilk model.** Gemini ile başlayıp Claude'u sonra eklemek uygun mu?
4. **Aylık gider ve yapay zekâ tavanı.**

## Ek: değerlendirilip bırakılan seçenekler

- **İki eş Studio (Mac ve bulut ayrı ayrı sunucu, iki yönlü eşitleme).** Mac internetsiz tam çalışırdı. Bırakıldı: Wecra'nın da terk ettiği saat tabanlı sıralamayı gerektirir, hataları sessiz veri kaybı olarak görünür.
- **Mac'ten buluta tek yönlü yansıtma (panel dalındaki yapı).** Bulutta üretim yapılamaz; istenen senaryoyu karşılamaz.
- **Sürekli açık ayrı bir Mac.** Bütün yerel araçlar değişmeden çalışır, kullanım başına ücret doğmaz. Müşteri tarafını çözmez. Bu plana ek olarak hâlâ geçerli bir seçenek: Mac worker'ı sürekli açık bir Mac'te çalışırsa bulut worker'ı yalnızca yedek kalır.
