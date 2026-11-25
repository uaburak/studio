# Seri ritmi, cihaz çerçeveleri ve Instagram geçmişi — Plan (2026-11-25)

Durum: **onaylandı (2026-11-25).** Sıra önerildiği gibi; çerçeve dosyasını Claude indirecek (önce dosya adı ve boyutu sorulur); Instagram geçmişinin tamamı çekilecek.

İlerleme (2026-11-25 akşam): Faz I1–I2, S1–S7 ve C1–C5 bitti, sohbetten çerçeve isteği eklendi ve hepsi
`gemini`'ye birleşti (`b444dbc`, push yok). Tam test turu art arda iki kez temiz geçti (3.072 test).
Studio yeni kodla açıldı: göç 0029 (seri profili) ve 0030 (Instagram aktarımı) uygulandı.

Canlıda Gituar'ın seri profili hesaplandı:

- Aileler: Grafik · çok satırlı başlık (12 post), Telefon çerçeveli · Özellik (8), Bu haftanın şarkısı (5),
  İlham (3).
- Ritim: zemin sırayla değişiyor, güven 1,0.
- Konu kuralları: Özellik → telefonlu aile, Bu haftanın şarkısı → şarkı kartı, Topluluk → çok satırlı
  grafik.
- Markanın kendi telefon görselleri: 10 tane tanındı. Seri telefon gerektirdiğinde önce bunlar
  kullanılır, Apple çerçevesi yedekte kalır.
- 17 yeni taslaktan 11'i seriyi bozuyor; yeniden üretim sahibinin onayını bekliyor.

Güncelleme (2026-11-25 gece): Faz I3–I6 da bitti ve birleşti (`aca4958`). Studio yeni kodla açık.
Canlıda Gituar'ın seri profili açıklama tonuyla birlikte yeniden hesaplandı: 28 açıklama, 4 aile, 5 kategori ve
model özeti var.

Seri kuralları için ek düzeltmeler (`ccf35a8`):

- Postun kategorisi üretimden önce bulunuyor.
- Aile ölçülerek denetleniyor.
- Denetim betiği canlı sıra hesabını kullanıyor.

Seriyi bozan 20 taslak yeniden üretildi; 16 taslağın hepsi artık seriye uyuyor.

## Burak'ın istediği

1. **Seri ritmi.** Gituar'da postlar bir siyah zeminli, bir beyaz zeminli sırayla gidiyor; yeni üretimler
   bunu sürdürmedi. Bu kural Gituar'a özgü. Başka markalarda ritim başka olabilir, bu yüzden her marka
   için önceki postlarına bakılarak öğrenilmeli.
2. **Telefon çerçevesi.** Gituar postlarında telefon çerçeveli tasarımlar var; yeni üretimler bunu da
   sürdürmedi. Studio'nun içinde Apple'ın resmi iPhone çerçeveleri gömülü olsun ve gerektiğinde
   kullanılsın.
3. **Instagram geçmişi.** Yarın bir Instagram hesabı bağlanınca:
   - hesabın önceki paylaşımları açıklamalarıyla birlikte Studio'ya çekilsin;
   - Studio bunları incelesin ve analiz etsin;
   - yeni postlar aynı tonda devam etsin. Hesapta birden çok tarz olabilir.

## Bugünkü durumun eksikleri

- Seri kuralları (Faz 3) postları **tek bir ortalama** olarak özetliyor. "Zeminler: siyah, beyaz"
  biliniyor, ama **sıra** bilinmiyor: hangi postun hangi zeminle geleceği, hangi konuda hangi tarzın
  kullanıldığı.
- Yeni bir postun serideki **yeri** (planlanmış postlar arasında hangi sıraya düştüğü) hiç hesaba
  katılmıyor.
- Cihaz çerçevesi diye bir kavram yok. Telefonlu postlar referans görsel olarak geliyor ama bir kural
  olarak gelmiyor, araç olarak da yok.
- Instagram'dan yalnızca istatistik ve yorum çekiliyor. Geçmiş paylaşımlar, görselleri ve açıklamaları
  Studio'ya hiç gelmiyor.

---

## Faz S — Seri profili ve ritim (her marka)

Bir marka için **seri profili**: markanın paylaşım geçmişinden öğrenilen, sahibinin görüp
düzeltebileceği tek bir kayıt.

| No  | Yapılacak                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S1  | **Post özellikleri.** Her geçmiş post için sabit bir özellik kaydı tutulur: zemin sınıfı (koyu / açık / renkli / fotoğraf), baskın renkler, düzen ailesi, cihaz çerçevesi var mı ve hangi model, fotoğraf mı grafik mi, yazı yoğunluğu, kategori (başlıktan ya da açıklamadan), yayın sırası. Wecra postlarında tuval bilgilerinden, HTML / SVG / Kod postlarında render'dan, Instagram'dan gelen görsellerde ise görü modeliyle (vision) çıkarılır. |
| S2  | **Tarz aileleri.** Postlar benzerliklerine göre ailelere ayrılır ("telefonlu özellik postu", "haftanın şarkısı kartı", "fotoğraflı ilham" gibi). Her ailenin payı, örnek postları, kuralları (zemin, tipografi, kenar boşlukları, logo yeri, çerçeve) ve hangi konularda kullanıldığı tutulur.                                                                                                                                                       |
| S3  | **Ritim.** Zaman sırasındaki desenler bulunur: dönüşümlü gidiş (siyah/beyaz, A-B-A-B), döngü (A-B-C), kategoriye bağlı aile ("Bu haftanın şarkısı" hep aynı kart). Yalnızca güvenilir desenler kural olur; az örnekli ya da düzensiz olanlar kural olmaz.                                                                                                                                                                                            |
| S4  | **Postun serideki yeri.** Yeni bir post için takvimdeki yeri bulunur: planlanmış saati varsa o, yoksa son postun ardı. Önceki ve sonraki postlara göre zemini, ailesi ve çerçevesi belirlenir, örneğin "bu post koyu zeminli, telefon çerçeveli özellik ailesi". Bu, tasarımın kesin koşulu olarak her motora gider. Hakem de buna uymayan tasarımı P0 sayar.                                                                                        |
| S5  | **Toplu üretim.** Bir plandaki postlar birlikte üretilirken sıra kendi içinde de tutar: 15 postluk bir planda zeminler sırayla dağıtılır.                                                                                                                                                                                                                                                                                                            |
| S6  | **Marka ayarında "Seri".** Ayarlar → Marka → Seri sekmesinde aileler (örnek küçük resimleriyle), bulunan ritim, açıklama tonu ve "bir sonraki post" önizlemesi gösterilir. Sahip bir aileyi kapatabilir ya da ritmi düzeltebilir. Mac'te ve iPhone'da okunur; düzenleme Mac'te yapılır.                                                                                                                                                              |
| S7  | **Gituar.** Profil, Gituar'ın 28 Wecra postundan ve 17 yeni taslağından çıkarılır. Siyah/beyaz dönüşümü ve telefonlu aile görülmeli. Uymayan taslaklar için yeniden üretim önerilir.                                                                                                                                                                                                                                                                 |

## Faz C — Cihaz çerçeveleri (Apple'ın resmi çerçeveleri)

| No  | Yapılacak                                                                                                                                                                                                                                                                                                         |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C1  | **Çerçeve kitaplığı.** Apple Design Resources'taki "Product Bezels" (iPhone 17 ailesi ve gerekirse iPad) Studio'ya gömülür. Her çerçeve için ekranın tam yeri, köşe yarıçapı ve renk seçenekleri bir dizinde tutulur. Dosyalar uygulamayla birlikte paketlenir, internetten yüklenmez.                            |
| C2  | **Kullanım.** Her motora "cihaz çerçevesi koy" aracı: ekran görüntüsü ekrana oturtulur (köşeleri kırpılır), çerçeve üstüne gelir, isteğe bağlı gölge eklenir. Wecra'da gerçek katmanlar olur (görsel + kırpma + çerçeve), böylece Wecra'da düzenlenebilir. HTML / SVG / Kod motorlarında hazır bir yardımcı olur. |
| C3  | **Ekran görüntüleri.** Markanın medyasında ekran görüntüsü olarak etiketlenenler kullanılır; medya etiketleme bunu zaten ayırabiliyor. Ekran görüntüsü yoksa çerçeve kullanılmaz ve bu durum bildirilir.                                                                                                          |
| C4  | **Ne zaman.** Seri profilinde çerçeveli bir aile varsa ve post o aileye düşüyorsa (S4). Konu bir uygulama özelliğiyse, aile kuralları izin verdiğinde de kullanılır.                                                                                                                                              |
| C5  | **Tanıma.** Geçmiş postlarda çerçeve kullanılmış mı: Wecra belgelerinde çerçeve görselinden anlaşılır, Instagram görsellerinde görü modeliyle bulunur (S1'e girer).                                                                                                                                               |

**Senden izin gereken:** Apple'ın çerçeve dosyasını indirmek. Kaynak developer.apple.com/design/resources
("Product Bezels"). Dosya bir zip ya da dmg, birkaç yüz MB olabilir; tam boyutu indirmeden önce
söylerim. Apple'ın kuralı: çerçeveler uygulamanın tanıtım görsellerinde kullanılabilir, değiştirilmeden
kullanılmalıdır.

## Faz I — Instagram geçmişini çekme, analiz, aynı tonda devam

| No  | Yapılacak                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| I1  | **Geçmiş paylaşımları çekme.** Hesap bağlanınca ya da "Geçmiş paylaşımları çek" düğmesiyle, Graph API'den hesabın bütün paylaşımları sayfa sayfa okunur: görsel, carousel kareleri, Reels kapağı ve videosu, açıklama, tarih, kalıcı bağlantı. Her biri Studio'da "yayımlanmış" bir post olur. Görselleri markanın medyasına, açıklaması postun metnine, Instagram kimliği postun kaydına girer; böylece ikinci kez çekmek kopya yaratmaz. İlerleme görünür, yarıda kalırsa kaldığı yerden sürer. |
| I2  | **İstatistikle birleştirme.** Çekilen postlara mevcut istatistik eşitlemesi bağlanır (beğeni, erişim, kaydetme). Böylece analiz "hangi tarz daha iyi gitti" sorusunu da yanıtlar.                                                                                                                                                                                                                                                                                                                 |
| I3  | **Analiz.** Profil (Faz S) çekilen postlardan çıkarılır: aileler, ritim, çerçeve kullanımı. **Açıklama tonu** da çıkarılır: uzunluk, giriş cümlesi, emoji, hashtag sayısı ve türü, çağrı (CTA), hitap (sen / siz), dil, yapı (liste, soru, hikâye). Her tarzın kendi açıklama örnekleri tutulur.                                                                                                                                                                                                  |
| I4  | **Marka analizine bağlama.** Mevcut marka analizi (`brand.analyze`) renkleri, fontları ve sesi bu postlardan da öğrenir. Marka kiti boşsa ilk taslağı oluşturulur, sahibinin onayına sunulur.                                                                                                                                                                                                                                                                                                     |
| I5  | **Aynı tonda devam.** Üretim, postun düştüğü aileyi (S4) ve o ailenin örnek postlarını referans alır. Açıklama, o ailenin açıklama örnekleriyle aynı tonda yazılır. Hakem açıklamayı da tona göre denetler.                                                                                                                                                                                                                                                                                       |
| I6  | **Birden çok tarz.** Hesapta birçok tarz varsa hepsi ayrı aile olur. Ritim ve konu-aile eşleşmesi hangisinin ne zaman kullanılacağını söyler. Sahip istemediği aileyi kapatır (S6).                                                                                                                                                                                                                                                                                                               |

Gerekenler:

- Meta izinleri zaten var (`instagram_basic`, `instagram_manage_insights`); geçmiş paylaşımları okumak
  için yenisi gerekmiyor.
- Hesap bağlama senin işin (Meta oturumu).

---

## Önerilen sıra

1. **Faz I1–I2 (önce):** yarın hesabı bağladığında geçmiş paylaşımlar hemen çekilebilsin.
2. **Faz S:** profil, ritim ve postun yeri. Hem Gituar hem yeni bağlanan hesap için çalışır.
3. **Faz I3–I6:** analiz ve aynı tonda devam (Faz S'nin üstüne kurulur).
4. **Faz C:** çerçeveler (indirme izninden sonra).

Çalışma şekli:

- Ajanlar kendi worktree'lerinde çalışır, ben birleştiririm. Push yapılmaz.
- Testler teknik olur; görsel inceleme senin.
- Gituar'da profil ve ritmin doğru çıktığını canlı veriyle raporlarım: hangi aileler, hangi ritim,
  17 taslaktan hangileri uymuyor.
