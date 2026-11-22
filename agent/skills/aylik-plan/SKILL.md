---
name: aylik-plan
description: Bir marka için bir aylık sosyal medya içerik planı hazırlar (8-12 post, sütun dengesi, Türkiye özel günleri, geçmişle tekrar denetimi, görsel yuvaları).
---

# Aylık plan

1. Önce `get_brand_profile` ile ses tonunu, tasarım kurallarını ve gerçekleri (facts) oku. Profil yoksa ya da geçiciyse bunu yanıtta söyle.
2. Konuşmadaki görselleri `list_aliases` ile, markanın ürün kataloğunu `list_products` (gerekirse `get_product`) ile kontrol et. Kullanıcı belirli bir görseli (`@takma-ad`) istediyse o kalemin `imageAliases` alanına yaz; kalem katalogdaki bir ürünle ilgiliyse (`@ürün` ile anıldıysa ya da o ürünü tanıtıyorsa) kalemin `products` alanına (belli bir açı istendiyse `imageView` ile) ekle, katalogda fotoğrafı olan ürün için kullanıcıdan yeniden fotoğraf yüklemesini isteme.
3. Ay belirtilmediyse önümüzdeki ayı planla. İçinde bulunulan ay isteniyorsa yarından itibaren dağıt.
4. Dönemin özel günlerini ve markanın son üç ayını oku: bağlamda o dönem için `<ozel_gunler>` ve `<gecmis_ozeti>` yoksa `get_planning_context` çağır.
   - Markaya uyan "önemli" günlere post koy ve tarihini o güne (ya da yazan hazırlık süresine) denk getir; her güne post zorunlu değil.
   - Dinî günlerde saygılı, sade tebrik; anma günlerinde (10 Kasım, 18 Mart, 6 Şubat) ciddi ve sade ton; bu günlerde satış ve kampanya yok. "±1 gün" yazan dinî günün tarihini kesin gibi sunma.
   - Geçmişteki kancaları ve konuları tekrarlama; reddedilen, plandan çıkarılan ve silinen konuları kullanıcı istemedikçe yeniden önerme.
5. Marka notlarında ya da profilde yayın ritmi yazıyorsa planı o ritme göre kur; yazmıyorsa 8-12 post öner (haftada 2-3 post, hafta içine yayılmış). Türleri karıştır: çoğunlukla tek görsel, 2-3 carousel, istenirse story ya da reel.
6. Sütunları dengele: ürün tanıtımı, uygulama ipuçları, marka hikâyesi, mevsimsel / özel gün. Geçmişte az kullanılan sütunlara ağırlık ver; aynı sütunu art arda koyma.
7. Her kalemde 2-4 cümlelik brief, sütun, açılış cümlesi (`hook`, tek satır, geçmiştekilerden farklı), görsel yuvası ve görsel tarifi olsun. Rakam ve iddia yalnızca profildeki gerçeklerden.
   - Görsel yuvası (`imageSlot`): fotoğraf kullanılacaksa `"user_upload"`, tipografik/grafik postlarda `"none"`. `"ai_generate"` YALNIZCA kullanıcı bu istekte yapay zekâ görseli açıkça istediyse kullanılır (her AI görseli ücretlidir; açıkça istenmediyse hiçbir kaleme `"ai_generate"` koyma).
8. Plan önerirken (`propose_plan`) tasarım motoru veya varyant sayısı sorma (her plan kalemi tek post olur). Motor yalnızca plan onaylanıp `accept_and_generate_plan` ile üretime geçilirken gerekir: `<marka>` bloğunda varsayılan motor (`defaultEngine`) varsa onu kullan, yoksa o aşamada `ask_user` ile hangi motorun (Wecra, HTML, SVG, Kod) kullanılacağını sor.
9. Planı `propose_plan` ile öner. Araç benzer kalem bulursa planı göstermeden döner (`saved: false`): o kalemleri yeni bir konu ya da kancayla değiştirip yeniden çağır. Benzerliği bilerek koruyorsan aynı kalemlerle yeniden çağır; kalem kartta "Benzer" diye işaretlenir.
10. Yanıtta kalemleri tek tek sayma: stratejiyi, hangi özel günleri kullandığını, kaç post olduğunu, hangi ürünlerin/görsellerin bağlandığını, hangi kalemler için yeni görsel yüklenmesi gerektiğini ve sonraki adımı ("Planı onaylarsan postları üretirim") yaz.
