# Studio — Teknik Rapor ve Özellik Envanteri

Tarih: 2026-11-25 · Dal: `gemini` (`1111314`) · Bu belge dört belgelik setin ilkidir:

1. **Teknik rapor ve özellik envanteri** (bu belge)
2. [Hatalar ve düzeltme planı](02-HATALAR-VE-DUZELTME-PLANI.md)
3. [Yeni özellik planı](03-YENI-OZELLIK-PLANI.md)
4. [Müşteri uygulaması raporu](04-MUSTERI-UYGULAMASI-RAPORU.md)

## Nasıl incelendi

- Dokuz Opus 5.5 ajanı (orta efor) depoyu alan alan, salt okunur inceledi: API ve sözleşme, worker çekirdeği, üretim motorları, masaüstü ana süreç, masaüstü arayüz, iPhone, yayın hattı ve güvenlik, `musteri-paneli` dalı, otomatik kontroller ile canlı kayıtlar.
- Otomatik kontroller koşuldu, canlı loglar ve veritabanı salt okunur ölçüldü.
- En önemli hata iddialarını kaynak kodda ayrıca kendim doğruladım; bunlar hata belgesinde **✓** ile işaretli.
- Yapılmayanlar: uygulamanın görsel incelemesi, gerçek Meta ve LinkedIn API'siyle canlı deneme, fiziksel iPhone'da deneme. Çalışan Studio'ya dokunulmadı.

## 1. Studio ne yapıyor

Studio, markalar için sosyal medya içeriğini uçtan uca üreten bir stüdyo: yapay zekâ sohbetiyle plan çıkarır, post, carousel, story ve Reels tasarlar, kontrol eder, onaya sunar, Instagram, Facebook ve LinkedIn'e zamanında paylaşır, sonra istatistikleri ve yorumları geri toplar.

Bugün tek sahip için çalışıyor. Veritabanında 3 marka, 99 post, 59 zamanlama ve 513 medya dosyası var; şimdiye kadar 1 post yayımlanmış, 31 post bulut yayıncıda sırasını bekliyor.

## 2. Büyüklük ve sağlık ölçümleri

| Ölçüm                                    | Değer                                                      |
| ---------------------------------------- | ---------------------------------------------------------- |
| Üretim kodu                              | yaklaşık 283 bin satır                                     |
| Test kodu                                | yaklaşık 107 bin satır                                     |
| TypeScript testleri                      | 3.346 test, 1'i kalıyor (saate bağlı bir API testi)        |
| Swift testleri                           | StudioKit 264, vision-helper 9; hepsi geçiyor              |
| Typecheck, lint                          | temiz, 0 uyarı                                             |
| iOS derlemesi                            | geçiyor, 32 derleyici uyarısı (24'ü eşzamanlılık)          |
| Bağımlılık denetimi                      | bilinen açık yok; 24 paket eski, 2'si kullanımdan kalkmış  |
| Kod içi TODO, `@ts-ignore`, atlanan test | 0                                                          |
| Veritabanı                               | 52 tablo, 31 göç, bütünlük denetimi temiz, yetim kayıt yok |
| API                                      | 184 yol, p50 10 ms, p95 24 ms, son günlükte 5xx yok        |
| Başarısız işler                          | 986 işin 347'si; %98'i Wecra tuval hattından               |

Kod disiplini yüksek: sözleşme tek yerde, testler geniş, tip güvenliği sıkı. Zayıf taraf çalışma zamanı: tuval hattı kırılgan, kuyrukta öncelik yok, disk ve log yönetimi eksik.

## 3. Mimari

```
                     ┌──────────────────────── Mac ────────────────────────┐
 iPhone (UIKit) ─LAN─┤ LAN geçidi :8791                                    │
        └─ tünel ────┤   └─ API (Hono, wrangler dev/workerd) :8790         │
   studio.burakkoc.net│        D1 (52 tablo) · R2 (medya) · Hub (DO)       │
                     │   └─ Worker (Node): sohbet ajanı, üretim, render,   │
                     │        Reels, kontroller, yerel yayın, eşitleme     │
 Mac uygulaması ─────┤ Electron ana süreç: alt süreç gözetimi, yedek,      │
 (Electron + React)  │   OAuth, bildirim, gizli Wecra tuval çalıştırıcısı  │
 Claude Code, vb. ───┤ MCP sunucusu (stdio) → yerel API                    │
                     └───────────────────────┬─────────────────────────────┘
                                             │ yayın siparişi + medya (HTTPS)
                              Bulut yayıncı (Cloudflare Worker)
                              social.burakkoc.net · Scheduler DO · R2
                                             │
                              Instagram · Facebook · LinkedIn
```

| Parça          | Klasör                 | Görev                                                                                                                             |
| -------------- | ---------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Mac uygulaması | `apps/desktop`         | Ana yüzey. Yerel sunucuyu başlatır ve gözetir, post tuvalini barındırır.                                                          |
| API            | `apps/api`             | Tek doğru kaynak: D1, R2, iş kuyruğu ve gerçek zamanlı akışlar için Hub Durable Object.                                           |
| Worker         | `apps/worker`          | Bütün ağır işler: yapay zekâ çağrıları, tasarım, render, video, kontrol, yayın.                                                   |
| Bulut yayıncı  | `apps/cloud-publisher` | Mac uyurken zamanı gelen postu paylaşır. Buluttaki tek parça.                                                                     |
| MCP sunucusu   | `apps/mcp`             | Claude Code gibi ajanların Studio'yu sahip olarak kullanması. Yaklaşık 170 üretilmiş, 8 özel araç.                                |
| iPhone         | `apps/apple`           | Uzaktan kumanda: sohbet, postlar, onay, zamanlama, medya, ayarlar.                                                                |
| Ortak paketler | `packages/*`           | `contract` (zod şemaları ve tipli istemci), `design-kit` (slayt sözleşmesi, render, lint), `publishers` (yayın durum makineleri). |

Temel tasarım kararları:

- **Veri Mac'te.** D1 ve R2 yerelde `wrangler dev` altında çalışıyor. Bu, geliştirme aracını üretim çalışma zamanı yapıyor; bugünkü disk şişmesinin ve bazı kırılganlıkların kaynağı.
- **Kimlik üç türlü:** `local` (Mac'teki sahip), `device` (eşli telefon), `worker`. Rol ve marka kapsamı yok; eşli telefon neredeyse tam sahip yetkisinde.
- **İşler kuyruktan geçer.** Hub işi worker'a kiralar (60 sn kira, 15 sn kalp atışı). Worker'da 3 ağır ve 2 hafif yuva var; Claude çağrıları ayrıca 2 yuvalı bir kapıdan geçiyor.
- **Onay hash'e bağlı.** Onaylanan sürümün özeti dondurulur; yayın anında değiştiyse yayın durur. "Neyi onayladıysam o paylaşılır" ilkesi.
- **Yayın durum makinesi.** Her adım kalıcı, kaybolan yanıt sonrası önce platformda aranır. Çift paylaşıma karşı en olgun parça burası.

## 4. Özellik envanteri

### 4.1 Sohbet ajanı

- Yapay zekâ sağlayıcıları: Claude Code (abonelik), Gemini API, Gemini CLI, Codex, OpenAI API, Antigravity (yalnızca metin). Sohbet başına model ve efor seçimi.
- 40 araç: marka oluşturma ve analiz, plan önerme, post ve Reels üretme, revize, şablondan üretme, dönüştürme, tuvalde düzenleme, ekran görüntüsü alma, medya arama, ürün okuma, PDF dışa aktarma, onaylama, zamanlama, şimdi yayınlama, yapay zekâ görseli üretme, araç kurma.
- 7 araç izin kartı ister: plan kabulü, onay, zamanlama, şimdi yayınla, ücretli görsel, ürün fotoğrafı yükseltme, araç kurulumu.
- Kartlar: plan kartı, izin kartı, çok sorulu soru kartı, görsel onay kartı, post kartı.
- Claude sınırı politikası (sor, Gemini'ye geç, bekle), aylık bütçe, harcama kaydı.
- Beceriler: `aylik-plan`, `carousel`, `urun-postu` ve markaya özel, sürümlü skill'ler.
- Web araması ve sayfa okuma açık.

### 4.2 İçerik üretimi

| Motor              | Post | Kare | Carousel | Story | Reels | Düzenleme              |
| ------------------ | ---- | ---- | -------- | ----- | ----- | ---------------------- |
| Wecra (varsayılan) | ✓    | ✓    | ✓        | ✓     | –     | Tuvalde, katman katman |
| HTML               | ✓    | –    | ✓        | ✓     | ✓     | HTML düzenleyici       |
| SVG                | ✓    | ✓    | ✓        | ✓     | –     | SVG düzenleyici        |
| Kod (Python)       | ✓    | ✓    | ✓        | ✓     | –     | Parametre dosyası      |

- Ortak tasarım zekâsı: seri referansları, ölçülmüş seri kuralları, serideki yer, açıklama tonu, tasarım yönleri, bağımsız görsel hakem, düzeltme turları.
- Şablondan post, posttan story ve Reels dönüştürme, 1–4 varyant.
- Reels: hareketli grafik, çekim kurgusu (kullanıcı klibi, kanca, altyazı), seslendirmeli anlatım. GSAP kompozisyonu, müzik ve vuruşa kesme, kelime eşlemeli Türkçe altyazı, ses dengeleme.
- Görsel üretimi: serbest görsel, ürün referanslı görsel, etiketi birebir koruma (ürün kesilip sahneye yerleştirilir, etiket yeniden okunup karşılaştırılır), ürün fotoğrafı iyileştirme.
- "Bilgileri üret": açıklama, hashtag, alt metin, ilk yorum.

### 4.3 Kontroller

- Belirleyici kurallar: taşma, güvenli alan, en küçük yazı boyu, kontrast, font, logo boyutu, palet dışı renk, açıklama uzunluğu, hashtag sayısı, yasak kelime, doğrulanmamış sayı.
- Tek ucuz model çağrısı: yazım, marka sesi, ürün adları, iddialar.
- HTML postlarda otomatik düzeltme. Onayda kontrol kapısı ("Yine de onayla").

### 4.4 Marka

- Marka kiti (renk, font, logo, örnek postlar), sürümlü marka profili, yapay zekâ ile marka analizi.
- Ürünler, şablonlar, skill'ler, kontrol ayarları, sektör ve özel gün takvimi.
- Seri profili: görsel aileler, ritim, açıklama tonu. Instagram geçmişini içe aktarıp bundan öğrenme.
- Wecra dosyasından onaylı tasarımları içe aktarma.

### 4.5 Planlama, onay ve yayın

- Aylık plan: özel günler, geçmiş özeti, benzerlik raporu, süre ve maliyet tahmini.
- Profil panosu (Instagram ızgarası gibi), Takvim (ay, hafta, liste, sürükle-bırak), toplu onay, toplu zamanlama, toplu talimat.
- Yayın: Instagram (görsel, carousel, story, Reels), Facebook Sayfası (foto, çoklu foto, story, Reels), LinkedIn kişisel profil (görsel, belge, video, metin).
- Yayın ayrıntıları: ilk yorum, alt metin, konum, ortak hesap, kişi etiketi, Reels kapağı.
- Ön kontrol, şimdi yayınla, gecikme sınırı, yerel ya da bulut yayın.
- Meta görsel postları için bulut yayıncı fiilen zorunlu, çünkü Meta görseli açık bir adresten çekiyor.

### 4.6 Yayın sonrası

- Performans: erişim, etkileşim, en iyi saat ısı haritası, takipçi, planlamaya geri besleme. LinkedIn istatistiği yok.
- Yorumlar: Instagram ve Facebook yorum kutusu, yanıt, gizle, sil, "Yanıt öner". Yorumlar yoklamayla geliyor, webhook yok.

### 4.7 Mac uygulamasının altyapı özellikleri

- Yerel sunucuyu başlatma ve gözetme, çökeni yeniden başlatma, artık süreç temizliği.
- Yedekle ve geri yükle (tek zip), göç öncesi otomatik veritabanı kopyası.
- Uzaktan erişim (Cloudflare Tunnel), Bonjour, iPhone eşleştirme (QR ve 6 haneli kod).
- Meta ve LinkedIn hesap bağlama, sırlar Anahtar Zinciri'nde.
- Bildirimler, araç kurulumu (Chromium, ffmpeg, Python, Claude Code), uyanık tutma, penceresiz öz sınama.

### 4.8 iPhone

- Tam ekran sohbet (dikte, sesli okuma, ekler), onay bekleyenler, postlar (ızgara, akış, story, Reels), post ayrıntısı, takvim, medya, ürünler, marka sayfası, Mac durumu, ayarlar.
- Paylaşım uzantısı, widget, arka plan yükleme.
- Mac'te olup telefonda olmayanlar: yorumlar, performans, yayın ayrıntıları, yapay zekâ görseli üretme, tuval ve Reels düzenleme, medya silme, içe aktarmalar.
- Gerçek push bildirimi yok; Mac kapalıyken telefona hiçbir şey ulaşmıyor. Çevrimdışı önbellek de yok.

## 5. Güçlü yanlar

- **Yayın çekirdeği sağlam.** Adım adım kalıcı durum, kaybolan yanıtı platformda arama, onay hash'i. Kontrol edilen yarış ve şifreleme noktalarının çoğu temiz çıktı.
- **Tek sözleşme.** TypeScript tarafı tek zod sözleşmesinden besleniyor, Swift aynası bilinmeyen değerde çökmüyor.
- **Electron güvenlik temeli doğru.** Yalıtım, sandbox, sıkı içerik politikası, özel protokolde yol kaçışı yok.
- **Test ve tip disiplini.** 3.600'ü aşkın test, sıfır tip kaçağı.
- **Dört motor, tek düzenleyici kabuğu.** Her motorun çıktısı kendi düzenleyicisinde açılıyor.
- **Müşteri paneli dalı güvenli yazılmış.** Marka kapsamı ihlali ya da XSS bulunmadı.

## 6. Yapısal zayıflıklar

Bunlar tek tek hata değil, hataların kaynağı olan yapılar. Tek tek hatalar ikinci belgede.

1. **Rol modeli yok.** Eşli telefon, worker anahtarı ve MCP neredeyse aynı yetkide. İzin kartı yalnızca worker kodunda bir kapı; sunucu zorlamıyor. Müşteri uygulamasının önündeki en büyük engel de bu.
2. **Wecra tuval hattı kırılgan.** Varsayılan motor, Mac'te açık bir gizli pencereye ve Claude Code oturumuna bağlı. Başarısız işlerin %98'i buradan. Oturum kaybında iş baştan başlıyor.
3. **Kuyrukta öncelik yok.** Sohbet turu ve hızlı kontroller, dakikalarca süren tasarım döngülerinin arkasında bekliyor.
4. **Dört motorda kopyalanmış iskelet.** Ön kontrol, yeniden kullanım, açıklama sonlandırma her motorda ayrı yazılmış; motorlar arası tutarsızlıkların kaynağı.
5. **Üretim çalışma zamanı bir geliştirme aracı.** `wrangler dev` izleri 7 günde 1,2 GB oldu; canlı API çalışma ağacından yeniden yükleniyor, depodaki bir birleştirme çakışması canlı sunucuyu bozdu.
6. **Yedek derinliği yok.** Beş otomatik kopyanın hepsi bugünden. 474 MB medyanın hiç yedeği yok.
7. **Tek sahip varsayımı her katmanda.** Tekil ayar satırları, tek Hub, tek kasa anahtarı, tek Meta uygulaması, sabit UTC+3. Çok müşterili yapıya geçişin maliyetini bu belirliyor.
8. **Dağıtıma hazır değil.** İmza ve notarize yok, otomatik güncelleme kapalı, pakette kapalı kaynak Wecra ve Apple cihaz çerçeveleri var.

## 7. Depo durumu

- 21 ajan worktree'si 24 GB tutuyor; hepsi birleşmiş ve temiz, biri kilitli.
- 26 yerel dal var. `musteri-paneli` ve `backup/demo-on-musteri-paneli` birleşmemiş.
- `spikes/` git'te 252 dosya ve yaklaşık 45 MB.
- Belgelerde eskimiş yerler var: bulut yayıncı README'si "dağıtılmadı" diyor, MCP README'si 7 araç sayıyor (8 var), Kod motoru belgesi "internet açık" diyor (kapalı), paketleme belgesi geliştirme ve paket kopyasının birlikte açılabildiğini söylüyor (açılamıyor).
