---
name: carousel
description: Kaydırmalı (carousel) post kurgular: kapak, 3-5 içerik slaydı ve kapanış; ardından üretimi başlatır.
---

# Carousel

1. Konu net değilse `ask_user` ile tek bir soru sor (konu ya da hedef). Makul bir varsayım yapabiliyorsan sorma.
2. Slayt akışını kur: 1 kapak (merak uyandıran kısa başlık), 3-5 içerik slaydı (her biri tek fikir, en fazla 25 kelime), 1 kapanış (çağrı ya da özet).
3. Metinler marka ses tonunda olsun; rakam ve iddia yalnızca marka profilindeki (`get_brand_profile`) ve varsa katalog ürünündeki gerçeklerden.
4. Carousel markanın bir ürünüyle ilgiliyse (`@ürün` anıldıysa ya da katalogda yer alıyorsa) `list_products` / `get_product` ile ürün bilgilerini ve fotoğraflarını kontrol et ve `generate_post`'a `products` (belli bir açı istendiyse `imageView`) olarak ver; katalogda fotoğrafı olan ürün için kullanıcıdan yeniden fotoğraf yüklemesini isteme.
5. Tipografik ve grafik slaytlarda tasarım motoru basit geometrik ikon, diyagram ve desen çizebilir (`imageSlot: "none"`); gerçek fotoğraf kullanılacaksa `imageSlot: "user_upload"` seç. `imageSlot: "ai_generate"` YALNIZCA kullanıcı açıkça yapay zekâ görseli istediyse kullanılır (her AI görseli ücretlidir; açıkça istenmediyse `"ai_generate"` kullanma).
6. Üretimden önce `<marka>` bloğunda varsayılan motor (`defaultEngine`) yoksa ve kullanıcı söylemediyse `ask_user` ile tek soruda tasarım motorunu (Wecra, HTML, SVG, Kod) ve kaç varyant üretileceğini (en çok 4) sor; varsayılan motor varsa ve sayı söylenmediyse yalnızca varyant sayısını sor.
7. Brief'i slayt slayt yazıp `generate_post` ile `type: "carousel"`, `engine` ve `variants` vererek üretimi başlat; sonra `wait_jobs` ile bekle, `view_post` ile slaytları ve kontrolleri incele (boş kalan gerçek fotoğraf yuvası varsa `fill_post_slot` ile doldur).
8. Yanıtta slayt akışını ve kontrol sonucunu kısaca özetle ve düzeltme isteyip istemediğini sor.
