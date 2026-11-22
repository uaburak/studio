---
name: urun-postu
description: Katalogdaki (@ürün) ya da kullanıcının yüklediği ürün fotoğrafıyla tek görselli ürün tanıtım postu hazırlar.
---

# Ürün postu

1. Ürünü ve fotoğrafını bul:
   - Mesajda `@ürün` anıldıysa (`<anilan_urunler>`) ya da ürün markanın kataloğundaysa `list_products` ve `get_product` (gerekiyorsa `withPhotos: true`) ile ürün bilgilerini ve fotoğraflarını oku; katalogda fotoğrafı olan ürün için kullanıcıdan yeniden fotoğraf yüklemesini isteme.
   - Sohbete eklenmiş bir fotoğraf varsa `list_aliases` ve `view_alias` ile `@takma-ad` görseline bak; medya kütüphanesinde uygun fotoğraf aramak için gerekirse `search_media` kullan.
   - Ne ürün kataloğunda ne sohbette/kütüphanede fotoğraf varsa kullanıcıdan ürün fotoğrafı yüklemesini iste ve dur; ürün görseli uydurma.
2. `get_brand_profile` ile marka ses tonunu ve izinli gerçekleri oku. Etiketteki ürün adını ve yazıları değiştirme; profilde veya ürün kaydında olmayan rakam, doz ya da iddia yazma.
3. Görsel yuvasını belirle:
   - Varsayılan olarak katalogdaki ya da kullanıcının yüklediği gerçek ürün fotoğrafıyla `imageSlot: "user_upload"` kullan.
   - `imageSlot: "ai_generate"` YALNIZCA kullanıcı açıkça yapay zekâ ile ürün sahnesi/görseli üretilmesini istediyse kullanılır (her AI görseli ücretlidir; açıkça istenmediyse `"ai_generate"` kullanma).
4. Tasarım motorunu ve varyant sayısını netleştir: `<marka>` bloğunda varsayılan motor (`defaultEngine`) yoksa ve kullanıcı belirtmediyse `ask_user` ile tek soruda hangi motorla (Wecra, HTML, SVG, Kod) ve kaç varyant (en çok 4) üretileceğini sor; varsayılan motor varsa ve sayı belirtilmediyse yalnızca varyant sayısını sor.
5. Kısa bir başlık (en fazla 6 kelime), bir yan cümle ve bir çağrı belirle; `generate_post` ile `type: "post"`, seçilen `engine`, `variants`, `imageSlot` ve katalog ürünü varsa `products` (açı istendiyse `imageView`, stil istendiyse `imageStyle`; sohbet görseli kullanılacaksa görsel tarifinde `@takma-ad`) vererek üretimi başlat.
6. `wait_jobs` ile bekle, `view_post` ile sonuca ve kontrollere bak; gerçek fotoğraf kullanılacak yuva boş kaldıysa sohbet `@takma-ad`'ı ya da ürünün katalog `assetId`'si ile `fill_post_slot` çağır.
7. Yanıtta postu ve kontrol sonucunu kısaca anlat, onay ya da düzeltme iste. Onay ve zamanlama yalnızca kullanıcı isterse ve izin kartıyla.
