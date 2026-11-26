# Studio — Yeni Özellik Planı

Tarih: 2026-11-25 · Set: [1 Teknik rapor](01-TEKNIK-RAPOR.md) · [2 Hatalar](02-HATALAR-VE-DUZELTME-PLANI.md) · **3 Özellikler** · [4 Müşteri uygulaması](04-MUSTERI-UYGULAMASI-RAPORU.md)

Bu plan benim değerlendirmem; mevcut kararlara ya da kısıtlara göre süzülmedi. Müşteri uygulaması ayrı belgede olduğu için burada yalnızca ona bağlanan yerlerde geçiyor.

## Nereden bakıyorum

Studio bugün içeriği **üretiyor** ve **paylaşıyor**. Zayıf kaldığı üç yer var:

1. **Döngü kapanmıyor.** İstatistik toplanıyor ama bir sonraki planı kendiliğinden değiştirmiyor; kullanıcı her ay sohbete yazıp planı kendisi başlatıyor.
2. **Yayın sonrası pasif.** Yorum kutusu var, ama Instagram'da satışın döndüğü yer olan mesajlar ve "yoruma yaz, bağlantıyı göndereyim" akışı yok.
3. **Gerçek dünyayla bağ zayıf.** Ürün kataloğu elle giriliyor, çekim gereken postlar için kimse hatırlatmıyor, sonuçlar kimseye rapor edilmiyor.

Önerilerin çoğu bu üç boşluğu kapatıyor. Efor: **S** birkaç gün · **M** bir iki hafta · **L** üç hafta ve üstü (ajanlarla çalışma hızına göre).

## Önerilen ilk on

| Sıra | Özellik                            | Neden şimdi                                                            | Efor |
| ---- | ---------------------------------- | ---------------------------------------------------------------------- | ---- |
| 1    | Otopilot: haftalık döngü           | Bütün parçalar hazır, yalnızca tetikleyici ve kurallar eksik           | M    |
| 2    | Öğrenen planlama                   | İstatistik zaten toplanıyor, plana bağlanmıyor                         | M    |
| 3    | Seri iskeleti ve önce fotoğraf     | Çıktı kalitesini en çok sınırlayan iki şey                             | M    |
| 4    | Gerçek push bildirimi              | Mac kapalıyken telefon kör; müşteri uygulamasının da ön koşulu         | M    |
| 5    | Çekim listesi                      | Gerçek görüntü isteyen postlar için eksik halka                        | S    |
| 6    | Yorumdan mesaja otomasyon          | Gituar'ın açıklamaları zaten "mesaj at" çağrısı yapıyor                | L    |
| 7    | Aylık rapor                        | Müşteriye gösterilecek somut çıktı                                     | S    |
| 8    | Threads ve LinkedIn şirket sayfası | En ucuz iki platform genişlemesi                                       | M    |
| 9    | Bağlantı sayfası ve tıklama ölçümü | Alan adı ve Worker hazır; "bağlantı profilde" çağrısının karşılığı yok | S    |
| 10   | Ürün kataloğu eşitleme             | Ürün postlarının elle beslenmesini bitirir                             | M    |

---

## 1. Kendi kendine dönen stüdyo

### 1.1 Otopilot: haftalık döngü — M

Her hafta belirlenen günde Studio kendiliğinden çalışır: geçen haftanın sonuçlarına bakar, gelecek haftanın planını önerir, onaylanınca üretir, kontrolleri geçenleri onaya sunar, onaylananları en iyi saate zamanlar.

- Üç seviye: **yalnızca öner** (plan kartı gelir), **üret ve beklet** (postlar onay bekler), **tam otomatik** (yalnızca seriye uyan ve kontrolleri temiz geçen postlar kendiliğinden zamanlanır).
- Koruma kuralları: aylık bütçe tavanı, haftada en çok N post, tam otomatikte ürün iddiası ya da fiyat içeren post her zaman insan onayına düşer.
- Dayandığı parçalar hazır: plan önerme, plan kabulü, üretim, kontrol kapısı, en iyi saat, zamanlama. Eksik olan zamanlanmış tetikleyici ve kural katmanı.
- Ön koşul: hata planının Faz 2'si. Kuyruk sorunları çözülmeden otopilot aynı sorunları her hafta üretir.

### 1.2 Öğrenen planlama — M

- Her ay "ne işe yaradı" özeti: hangi içerik sütunu, hangi görsel aile, hangi kanca, hangi saat ortalamanın üstünde kaldı. Plan önerisi bu özeti açıkça kullanır ve gerekçesini kartta yazar.
- İçerik sütunu dengesi: eğitici, ürün, topluluk gibi sütunların oranı markaya hedef olarak tanımlanır, plan sapınca uyarır.
- Kaydırılan slayt ve izleme süresi gibi sinyallerle carousel uzunluğu ve Reels süresi önerisi.
- A/B: aynı post için iki kanca ya da iki kapak üretilir, farklı günlerde yayımlanır, kazanan seri kurallarına işlenir.

### 1.3 Yeniden değerlendirme kuyruğu — S

İyi sonuç almış eski postları, belirli bir süre sonra yeni tasarım ve yeni açıklamayla yeniden öneren kuyruk. Instagram geçmişi zaten içe alınıyor; kaynak hazır.

### 1.4 Kampanya modu — M

Tek tek post yerine bir hikâye: ürün lansmanı, indirim haftası, etkinlik. Kullanıcı hedefi ve tarihleri verir; Studio ısındırma, duyuru, hatırlatma ve kapanış postlarından oluşan, birbirine görsel olarak bağlı bir dizi kurar. Story'ler ve Reels aynı kampanyaya bağlanır, performans kampanya düzeyinde toplanır.

## 2. Çıktı kalitesi

### 2.1 Seri iskeleti — M

Wecra ajanı bugün her postu boş tuvalden kuruyor ve bir carousel için kırk araç çağrısı ile altı ekran görüntüsü bütçesi var. Seri kurallarından çıkan iskelet (logo yeri, başlık bölgesi, kenar boşlukları, renk düzeni) belgeye önceden yerleştirilirse ajan yalnızca içeriği doldurur. Hem devamlılık güçlenir hem bütçe içeriğe kalır.

### 2.2 Önce fotoğraf — S

Bugün yerleşim gerçek fotoğrafı görmeden yapılıyor, yuva sonradan doluyor. Ürün postlarında görseli önce üretip yerleşimi ona göre kurmak tek başına en büyük kalite kazancı olabilir. Seçenek kodda var ama kapalı; açmadan önce ağır işin ağır işi beklemesi sorunu çözülmeli. Yatay görsel oranları da bu işle birlikte eklenmeli.

### 2.3 İkinci hakem turu — S

Hakem bugün yalnızca en ağır kusurlarda geri gönderiyor. Zayıf hiyerarşi ve ürkek ölçek gibi orta kusurlar düzeltilmeden geçiyor; asıl estetik fark orada. Bütçe varken bir tur daha.

### 2.4 Tek çözünürlük — S

Bütün motorlar 1440 piksel genişlikte kaydetsin. Bugün üç motor 1080, biri 2160 üretiyor.

### 2.5 Reels'te Wecra hareketi — L

Wecra'nın kendi hareket araçları var ve hiç kullanılmıyor. Onaylı bir carousel'in katmanlarını hareketlendirip Reels yapmak, aynı tasarımın videoya dönüşmesini sağlar ve iki ayrı hattı tek hatta indirir. Önce bir deneme ile kaliteyi ölç.

### 2.6 Altyazı ve ses stilleri — S

Markaya bağlı altyazı stili (font, vurgu rengi, konum), birkaç seslendirme sesi arasında seçim, Reels'te ses seviyesi önizlemesi.

## 3. Yayın sonrası: konuşma ve satış

### 3.1 Yorumdan mesaja otomasyon — L

Postun altına belirlenen kelimeyi yazan kişiye otomatik özel mesaj gönderilir: bağlantı, fiyat listesi, akor kâğıdı. Gituar'ın açıklamaları bugün zaten bu çağrıyı yapıyor; karşılığı elle veriliyor.

- Gerekenler: Instagram mesajlaşma izni, Meta uygulamasının incelemeden geçmesi, gerçek zamanlı çalışması için webhook.
- Bu, bulut tarafına yeni bir sorumluluk getirir: webhook'u bulut karşılar, kuralı bulut uygular. Mac'in açık olmasını bekleyemez.
- Meta incelemesi haftalar sürebilir; başvuru erken yapılmalı.

### 3.2 Birleşik gelen kutusu — M

Yorumlar ve mesajlar tek kutuda. Yapay zekâ her mesajı sınıflar: soru, sipariş niyeti, şikâyet, övgü, spam. Spam kendiliğinden gizlenir, sipariş niyeti öne çıkar. Sık sorulanlara hazır yanıtlar, markanın ürün bilgisiyle doldurulur. Yanıt hâlâ insan onayıyla gider.

### 3.3 Webhook'a geçiş — M

Yorumlar bugün on beş dakikada bir yoklanıyor. Tünel ya da bulut üzerinden Meta webhook'u hem anlık bildirim sağlar hem 3.1'in ön koşuludur.

### 3.4 Bağlantı sayfası ve tıklama ölçümü — S

Marka başına tek bir bağlantı sayfası (`social.burakkoc.net/gituar` gibi ya da markanın kendi alan adında): son postların bağlantıları, ürünler, iletişim. Her bağlantı izlenir; hangi postun kaç tıklama getirdiği performans sayfasına düşer. Bulut Worker'ı ve alan adı hazır.

## 4. Gerçek dünyayla bağ

### 4.1 Çekim listesi — S

Plandaki bazı postlar gerçek görüntü ister: ürün çekimi, atölye, kişi. Studio bunları listeler, telefonda "çekilecekler" olarak gösterir, her kalemde ne çekileceğini ve hangi kadrajı istediğini yazar. Telefonla çekilen görüntü doğrudan o postun yuvasına düşer. Paylaşım uzantısı ve yuva doldurma zaten var; eksik olan liste ve hatırlatma.

### 4.2 Ürün kataloğu eşitleme — M

Mağaza altyapısından (Shopify, WooCommerce, ikas, Ticimax) ürün, fiyat, stok ve fotoğraf çekilir. Yeni ürün gelince taslak post önerilir; stoğu biten ürünün zamanlanmış postu için uyarı verilir; fiyat değişince eski görseldeki fiyat işaretlenir.

### 4.3 Marka kurulum sihirbazı — S

Yeni marka için tek akış: Instagram hesabını bağla, geçmişi içe al, web sitesini oku, logoyu ve renkleri çıkar, marka profilini ve seri profilini kur, ilk haftalık planı öner. Parçaların hepsi ayrı ayrı var; tek akışta değil.

### 4.4 Etiketlenen içerikleri toplama — M

Markanın etiketlendiği ve anıldığı paylaşımlar toplanır, izin isteme mesajı hazırlanır, izin gelince yeniden paylaşım postu üretilir.

## 5. Platformlar

| Platform                | Değer                             | Zorluk | Not                                                             |
| ----------------------- | --------------------------------- | ------ | --------------------------------------------------------------- |
| Threads                 | Orta                              | S      | Instagram'la neredeyse aynı yayın modeli                        |
| LinkedIn şirket sayfası | Yüksek (kurumsal müşteriler için) | M      | Ayrı izin başvurusu gerekir; istatistik ve yorum da gelir       |
| Google İşletme Profili  | Yüksek (yerel işletmeler için)    | M      | Türkiye'deki küçük işletmelerde görünürlüğün büyük kısmı burada |
| YouTube Shorts          | Orta                              | M      | Mevcut Reels dosyası aynen gider                                |
| TikTok                  | Yüksek                            | L      | Denetimden geçmeden paylaşımlar yalnızca özel kalır             |
| Pinterest               | Düşük-orta                        | S      | Görsel ağırlıklı markalar için                                  |

**Ön koşul: token yenileme altyapısı.** Bulut yayıncı bugün token'ı yenileyemiyor. Meta'nın Sayfa token'ı süresiz olduğu için bu çalışıyor; TikTok, YouTube ve Pinterest kısa ömürlü token kullanıyor. Yeni platformlardan önce bulutta platform başına yenileme modülü ve yenileme token'ının nerede saklanacağı kararı gerekir. LinkedIn için de bugün 60 günde bir yeniden bağlanmak gerekiyor ve hatırlatma yok; en azından sona ermeden yedi gün önce bildirim eklenmeli.

## 6. Raporlama

### 6.1 Aylık rapor — S

Marka başına otomatik PDF: ayın özeti, en iyi postlar, takipçi ve erişim eğrisi, önceki aya göre fark, gelecek ayın planı. Markanın renkleri ve logosuyla. Müşteri uygulamasında da aynı rapor görünür.

### 6.2 Hedef takibi — S

Marka başına hedef (ayda şu kadar erişim, şu kadar takipçi, şu kadar bağlantı tıklaması) ve ilerleme göstergesi; plan önerisi hedefe göre ağırlık verir.

### 6.3 Marka başına maliyet — S

Harcama kaydı zaten var ama markaya bölünmüyor. Marka başına yapay zekâ maliyeti ve post başına ortalama, ajans işinde kârlılığı gösterir. Claude abonelik kullanımı da tahmini olarak dahil edilmeli.

## 7. Güvenilirlik ve ürünleşme

Bunlar özellikten çok ürün olmanın koşulları; başkasına verilecek her sürümden önce gerekli.

| Özellik                             | Efor | Not                                                                                        |
| ----------------------------------- | ---- | ------------------------------------------------------------------------------------------ |
| Gerçek push bildirimi (APNs)        | M    | Bulut yayıncı yayın sonucunu doğrudan telefona bildirir. İskelet kodda var, sunucu ucu yok |
| Telefonda çevrimdışı önbellek       | M    | Tünel yavaşken her ekran sıfırdan yükleniyor                                               |
| İmza, notarize, otomatik güncelleme | M    | Apple Developer üyeliği gerekir                                                            |
| Zamanlanmış, şifreli yedek          | S    | Medya dahil, harici disk ya da bulut hedefi                                                |
| Depolama ekranı                     | S    | Önbellek, izler, yedekler, eski render'lar; "temizle" düğmesi                              |
| Tanılama paketi                     | S    | Tek tıkla loglar ve sağlık raporu                                                          |
| Denetim kaydı                       | S    | Kim neyi onayladı, zamanladı, sildi. Müşteri uygulamasının da ön koşulu                    |
| Sağlık bekçisi                      | S    | Donan servisi yeniden başlatır (hata planında C-12)                                        |

## 8. iPhone eşitliği

Telefona en uygun eksikler, öncelik sırasıyla:

1. **Yorumlar ve hızlı yanıt** — bildirimle birlikte telefonun doğal işi. S
2. **Yayın ayrıntıları** — zamanlama sayfasına ilk yorum, konum, etiket. S
3. **Performans kartı** — post ayrıntısında küçük istatistik özeti. S
4. **Yapay zekâ görseli üretme** — istemci çağrısı var, arayüz yok. S
5. **Tuval postunda metin düzeltme** — sınırlı yama yeteneği StudioKit'te var, arayüzde kullanılmıyor. M

Mac tarafında: "Sesle yaz" düğmesi yer tutucu; telefondaki dikte Mac'e de gelmeli. S

## 9. Daha sonra

- **Reklam:** iyi giden postu uygulamadan öne çıkarma ve bütçe takibi. Meta Pazarlama API'si ayrı bir inceleme ister.
- **Rakip izleme:** seçilen hesapların paylaşım sıklığı ve içerik türleri. Meta'nın resmî yolu sınırlı; beklenti düşük tutulmalı.
- **Çok dilli içerik:** aynı postun ikinci dilde sürümü, katman metinleri çevrilerek.
- **Ekip rolleri:** editör ve onaylayıcı. Müşteri uygulamasının rol altyapısı kurulunca neredeyse bedava gelir.

## Sıralama önerisi

**Birinci dalga (hata planının Faz 0–2'sinden sonra):** Otopilot'un "yalnızca öner" seviyesi, öğrenen planlama, çekim listesi, aylık rapor, bağlantı sayfası, önce fotoğraf, tek çözünürlük.

**İkinci dalga:** gerçek push bildirimi, seri iskeleti, telefonda yorumlar, Threads, LinkedIn şirket sayfası, token yenileme altyapısı, ürün kataloğu eşitleme. Push bildirimi müşteri uygulamasıyla ortak; ikisi birlikte planlanmalı.

**Üçüncü dalga:** yorumdan mesaja otomasyon, birleşik gelen kutusu, kampanya modu, Otopilot'un tam otomatik seviyesi, Reels'te Wecra hareketi.

Meta incelemesi gerektiren işler (mesajlaşma, reklam) için başvuru birinci dalga sırasında yapılmalı; kod hazır olduğunda onay beklemek haftalar kaybettirir.
