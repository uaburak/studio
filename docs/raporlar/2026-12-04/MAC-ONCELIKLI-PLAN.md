# Mac öncelikli Studio: plan (2026-12-04)

Durum: **onaylandı (2026-12-04), uygulanıyor.** Kararlar en altta.

Bu belge 26 Kasım'daki "bulut asıl kaynak" kararının yerine geçer. `06-UYGULAMA-PLANI.md`'deki "Mac'ten buluta yansıtma yapılmayacak" maddesi de bu planla değişir.

## Hedef

- **Bütün veri ve bütün üretim Mac'te.** Mac uygulaması çalışırken buluttan okumaz, buluta yazmaz.
- **iPhone, Mac'in uzaktan kumandası.**
  - Aynı Wi-Fi'de doğrudan Mac'e gider; buluta istek atmaz.
  - Dışarıda ücretsiz Cloudflare tüneliyle (`studio.burakkoc.net`) Mac'e gider.
- **Bulutta yalnızca üç şey kalır:**
  - müşterinin göreceği şeyler,
  - yayınlanacak zamanlamalar,
  - üretimsiz bir sohbet.
- **Ek Cloudflare ücreti yok.** Her şey ödenen Workers Paid (5 $) kotası içinde kalır.

## Kim ne yapabilir

|                    | Mac açık ve erişilebilir                                                                                  | Mac kapalı / ulaşılamıyor                                                                                                                    |
| ------------------ | --------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| **Sen, Mac'te**    | Her şey                                                                                                   | —                                                                                                                                            |
| **Sen, iPhone'da** | Her şey (Mac'e uzaktan)                                                                                   | Bulutta Gemini ile sohbet: onaylı postlar, yayın tarihleri, onay durumları. **Yayın tarihini değiştirme, paylaşımı iptal etme.** Üretim yok. |
| **Müşteri**        | Bulutta: onaya gelen postlar, yorum, onay/ret, Gemini ile sohbet. Üretim isterse istek Mac'e kuyruklanır. | Aynı; istek Mac açılınca işlenir.                                                                                                            |

## Mac uygulamasındaki anahtarlar

1. **Sağ ayrıntılar paneli: "Telefon bağlantısı"** (bugünkü "Uzaktan erişim" anahtarının yerine).
   - Kapalıyken arka planda hiçbir şey çalışmaz: ağda yayın (Bonjour) yok, LAN kapısı yok, tünel yok, eşleme dinleyicisi yok.
   - Açınca aynı Wi-Fi bağlantısı ve tünel birlikte açılır. İstersen "yalnızca Wi-Fi" seçeneği de olabilir.
   - Açıp kapatmak tüm sunucuyu değil, yalnızca bu parçaları yeniden başlatır; Studio kesilmez.
2. **Ayarlar: "Mac uyumasın".**
   - Açıkken Mac Studio çalıştığı sürece uyumaz.
   - Bugünkü "iş varken uyanık tut" davranışı bunun kapalı hâlinde sürer.
   - Kapak kapanınca macOS yine uyutur; bunu engellemek mümkün değil.

## Mac ile bulut arasında ne gider

- **Mac'ten buluta:** müşterinin görmesi gereken postlar, sürümleri ve görselleri, paylaşım bağlantıları, marka bilgisi (ad, logo), zamanlamalar ve yayın için hesap anahtarları, istatistikler.
- **Buluttan Mac'e:** müşterinin onayı, reddi ve yorumları, müşteri sohbetleri, müşteri ve admin üretim istekleri, buluttan yapılan tarih değişikliği ve iptaller, yayın sonuçları.
- **Ne zaman:** yalnızca bir şey değişince ve Mac açıkken. Sürekli yoklama yok. Bulut bir değişiklik olunca Mac'e haber verir, Mac de çeker; 15 dakikada bir küçük bir güvenlik kontrolü yapılır.
- **Çakışma kuralı:**
  - Post içeriğinin sahibi Mac.
  - Müşteri kararlarının ve yayın sonuçlarının sahibi bulut.
  - Yayın tarihi iki taraftan da değişebilir; en son yapılan değişiklik geçerli olur.
  - İptal edilen bir yayın Mac'ten yanlışlıkla geri gelmez.
  - Yayın başladıktan sonra bulutun kaydı geçerlidir.
- **Yayın:** zamanlanmış postları bulut yayınlar; Mac kapalıyken de çıkar. Mac'te yerel yayın kapanır, böylece aynı post iki kez çıkmaz.

## Aşamalar

Her aşama tek başına bitirilebilir ve geri alınabilir.

| #   | Aşama                            | Ne değişir                                                                                                                                                                             | Büyüklük   |
| --- | -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| 0   | **Yedek**                        | Bulut veritabanının ve medyanın tam yedeği, Mac'teki eski verinin yedeği                                                                                                               | Kod yok    |
| 1   | **Maliyet temizliği**            | Konteyner bulut çalışanı silinir. Bulut koşucusu yalnızca sohbet yapar; bulut post üretimi ve tarayıcı bağlantısı kaldırılır.                                                          | Küçük      |
| 2   | **Mac anahtarları**              | Sağ panelde "Telefon bağlantısı", Ayarlar'da "Mac uyumasın"                                                                                                                            | Küçük–orta |
| 3   | **Veriyi Mac'e geri alma aracı** | Buluttaki veri ve medya Mac'e iner. Önce deneme klasörüne iner, karşılaştırılır, sonra asıl yere. Hesap anahtarlarının Mac'te açılabildiği önce tek kayıtla denenir.                   | Orta       |
| 4   | **Buluttaki aynalama uçları**    | Bulutun Mac'ten veri alıp değişiklikleri geri verdiği uçlar. Yalnızca ekleme yapar, henüz kullanılmaz.                                                                                 | Orta–büyük |
| 5   | **Mac'teki aynalama**            | Mac değişince gönderir, müşteri cevaplarını çeker; yerel yayın kapanır                                                                                                                 | Büyük      |
| 6   | **Geçiş günü**                   | Yedek → veri Mac'e → Mac yerel kipe → aynalama açılır → kontrol. Bulut verisi silinmez; sorun çıkarsa geri dönülür.                                                                    | İş adımı   |
| 7   | **iPhone'da iki yol**            | Önce Mac'i dener (Wi-Fi'de 2 sn, tünelde 6 sn). Bulamazsa bulut: sohbet, takvim, tarih değiştirme, iptal. Widget ve paylaşım eklentisi de önce Mac'i dener.                            | Orta–büyük |
| 8   | **Bulut sohbet araçları**        | Sohbete "zamanlamaları listele", "tarihi değiştir", "iptal et", "onay durumu" araçları. Müşteri ve admin üretim istekleri Mac kuyruğuna.                                               | Orta       |
| 9   | **Temizlik**                     | Eski `social.burakkoc.net` yayıncısı kapanır. Bulutta aynalanmayan eski veri 30 gün sonra budanır. Web uygulaması müşteri ve "Mac kapalı" görünümüne daraltılır. Belgeler güncellenir. | Küçük–orta |

**Sıra:** 0 → 1 → 2 → 3 → 4 → 5 → 6 → 7 → 8 → 9.

- 1 ve 2 hemen yapılabilir, bağımsızlar.
- 6. aşama 4 ve 5 bitmeden yapılmaz; yoksa müşteri verisi ayrışır ya da post iki kez yayınlanabilir.

## Riskler

- **Mac'teki eski veri.** Mac'teki eski veri 25 Kasım'da kalmış (99 içerik, 59 zamanlama). Asıl veri bulutta. Geri alma aracı (3. aşama) olmadan Mac yerel kipe geçirilmez.
- **Yerel kipte denenmemiş özellikler.** 27 Kasım'dan beri eklenen özellikler (roller, müşteri sohbeti, Wecra medya önbelleği, müzik) yalnızca bulut kipinde denendi. 6. aşamada bunlar yerel kipte tek tek denenecek.
- **Hesap anahtarları.** Bulutta bağlanan sosyal hesapların anahtarları, Mac'teki şifreleme anahtarı buluttakiyle aynıysa sorunsuz taşınır. Değilse Facebook/Instagram yeniden bağlanır.
- **Aynı Wi-Fi'de güvenlik.** Mac ile telefon aynı Wi-Fi'de şifresiz HTTP ile konuşuyor; ortak bir ağda (kafe, otel) dinlenebilir. Öneri: 9. aşamada şifreli bağlantı. O zamana kadar yabancı ağlarda "Telefon bağlantısı" kapalı tutulmalı.
- **Kapak kapalıyken uyku.** Kapak kapalıyken Mac uyur; dışarıdan erişim kesilir.

## Burak'ın kararları (2026-12-04)

1. **İki ayrı anahtar:** "Aynı Wi-Fi" ve "Uzaktan erişim (tünel)" sağ panelde ayrı ayrı açılıp kapanır. İkisi de kapalıyken arka planda hiçbir şey çalışmaz.
2. **Web uygulaması kalıyor:** müşteri ve "Mac kapalı" görünümüyle.
3. **Şifreli bağlantı yok; eşleme şart:**
   - Mac'e yalnızca eşlenmiş telefon erişir.
   - İlk eşlemede Mac'te "Telefon eşle" seçilir, QR kod çıkar ve kısa yönergeler gösterilir. Telefon QR'ı okutur, eşleme tamamlanır.
   - Eşlenmemiş cihaz hiçbir isteği geçiremez.
   - Bu akış eski yerel kipte vardı (`features/devices/phone-pane.tsx`, `/api/pairing/*`); yeni anahtarlara bağlanıp elden geçirilecek.
   - 9. aşamadaki TLS maddesi düştü.
