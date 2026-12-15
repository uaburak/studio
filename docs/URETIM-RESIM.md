# Resim (post) üretimi — plan ve kararlar

Burak'la 2026-11-20'de kararlaştırıldı. Bu belge resim/post üretiminin yeni halinin tek kaynağıdır;
Reels ve hikâye sonra ayrı ele alınacak.

## Kararlar

1. **Üretim motorunu kullanıcı seçer.** Sohbette üretim istenince ajan sorar: Wecra, HTML, SVG ya da
   Kod. Markaya varsayılan motor kaydedilebilir (isteğe bağlı).
2. **Ortak çıktı.** Her motor aynı şeyi teslim eder: 1080×1350 görsel(ler), açıklama + hashtag'ler,
   motorun kaynağı. Kontroller, onay, zamanlama ve yayın hepsinde aynı çalışır.
3. **Düzenleme.** Wecra ile yapılanlar tuvalde (ve sohbetten `canvas_edit` ile) düzenlenir. HTML, SVG
   ve Kod motorlarının çıktıları yalnızca sohbetten düzenlenir.
4. **İnternet.** Üretim ajanı internete erişir (güncel tasarım trendleri, referans araştırması).
   Kod motoru dilini kendisi seçmez: Python (Pillow, skia-python, numpy, OpenCV), kapalı bir alanda
   (yalnızca kendi geçici klasörüne yazar, süre sınırı, marka yazı tiplerine okuma erişimi,
   internet açık).
5. **Varyant sayısı.** Ajan "Kaç tane üreteyim?" diye sorar (üst sınır 4; her görsel ücretli). Her
   varyant hazır oldukça sohbete düşer ve bir onay bekleyen kayıt olur.
6. **@takma adlar.** Sohbete sürükle-bırak, yapıştır ya da yükleme ile gelen görseller `@image`,
   `@image-1`… olur. Ürünler kendi adlarıyla çağrılır (`@boro`, `@venta-boro`), postlar da
   (`@postadı`). Uygulamada zaten adı olan görseller kendi adlarıyla anılır.
7. **Ürün referansları.** Bir ürünün bütün fotoğrafları (ön, arka, yan etiket…) ajanın elindedir;
   isteğe göre (ör. "sola bakan") uygun açıyı seçer. Karar veremezse en fazla 3 referans iletir.
8. **Birebir tarif.** Gemini'ye gitmeden önce etiketteki her yazı, renk, desen, şişe/paket şekli ve
   doku okunur ve prompta harfi harfine yazılır. Model yalnızca kadrajı, ortamı, ambiyansı, ışığı ve
   kaliteyi değiştirir. Stil (vintage, retro…) isteğe bağlı bir alandır: boş bırakılabilir; markaya
   ön ayar olarak da kaydedilebilir.
9. **Kontrol yapay zekâda.** Çıktı ürünün kendi fotoğraflarıyla ve bilgileriyle karşılaştırılır.
   Ölçüt: "ürünü profesyonel bir ürün fotoğrafçısına vermişim, o çekip teslim etmiş" gibi olmalı —
   fiziksel hiçbir değişim yok (etiket yazısı, şekil, oran, kapak, renk, desen, doku; eklenen ya da
   eksik öğe yok). Kontrol, hatalı kısımları tek tek yazan bir rapor üretir.
10. **Etiketi kesip yapıştırma** (bugünkü `preserveProductLabel`) varsayılan değildir; "Yeniden
    üret" derken ayrı bir seçenek olarak sunulur: "Etiketi birebir koruyarak yerleştir".
11. **Sormadan üretim yok.** Her yeniden üretim kullanıcıya sorulur. Onaylar telefondan da verilir.
12. **Onay akışı.** Sohbette görsel + kontrol raporu ("şu kısımlar hatalı geldi") ve altında
    **Onayla / Reddet / Yeniden üret** düğmeleri. Post bu sürede "Onay bekliyor" olarak postlara
    kaydedilir. Aynı düğmeler Mac'te ayrıntılar panelindeki **Onay bekleyenler** bölümünde ve
    iPhone'da sağ üst ⋯ menüsündeki **Onay bekleyenler** ekranında da çıkar; bir kayda dokununca o
    sohbet mesajına gidilir.
13. **Kalitesiz ürün fotoğrafı.** Ajan sorar: "Bu ürünün resmi kalitesiz, iyileştireyim mi?" Onay
    gelirse beyaz zeminde, stüdyo ışığında, yüksek çözünürlüklü yeni bir görsel üretir ve "Olmuş
    mu?" diye sorar. Onaylanırsa yeni görsel ürüne yüklenir; eskisi 30 gün çöpte durur (geri
    alınabilir), sonra silinir.
14. **Wecra.** Ajan boş bir Wecra belgesinden Wecra'nın kendi araçlarıyla sıfırdan tasarlayabilir.
    Postlar ekranında "Boş tuvalden yeni post" girişi olur (yapay zekâ çalışmaz). Tuvalde
    **Bilgileri üret** düğmesi görsele dokunmadan açıklama, başlık, hashtag'ler ve post bilgilerini
    tasarıma göre ve markanın şablonları, brifleri, kurallarıyla doldurur. Yarım bırakılan bir
    tasarım sohbette "@postadı bu tasarımı geliştir, devamını getir" ile bitirtilebilir.
15. **SVG motoru**: ajan tasarımı vektör olarak yazar; hızlı, ucuz, her seferinde aynı sonuç.

## Fazlar

- **Faz 0 — Ortak temeller:** motor seçimi (yalnızca HTML çalışır halde başlar), varyant sayısı,
  `@ürün` / `@post` takma adları, onay bekleyen kayıtları (veri modeli + API + "Onay bekliyor"
  durumu), üretim ajanına internet.
- **Faz 1 — Ürün görseli hattı:** referans seçimi, birebir tarif, Gemini üretimi, yapay zekâ
  kontrolü, sohbette kart + düğmeler, Mac paneli, iPhone ekranı, kesip yapıştırma seçeneği,
  iyileştirme akışı.
- **Faz 2 — Wecra motoru:** boş belgeden üretim, "Boş tuvalden yeni post", "Bilgileri üret",
  `@post` ile devam ettirme.
- **Faz 3 — SVG motoru.**
- **Faz 4 — Kod motoru** (Python, kapalı alan).

## Faz 0 arka ucu (yapıldı, 2026-11-20) — UI dalgaları için API

- `ApprovalRequest`: `id, brandId, contentId|null, productId|null, conversationId|null, messageId|null,
  kind (product_image|variant|product_photo_upgrade), assetIds[1–4], checkReport {passed, items[{aspect, ok, note}], summary}|null,
  status (pending|approved|rejected|superseded), slotId, replacesAssetId, approvedAssetId, sourceJobId,
  regenerateJobId, decisionNote, canRegenerate, createdAt, updatedAt, decidedAt`.
- `GET /api/approvals?brandId&contentId&conversationId&status(pending varsayılan|all)&limit&cursor` → `{items, nextCursor}`.
- `GET /api/approvals/{id}`; `POST …/approve {assetId?}`, `POST …/reject {note?}`,
  `POST …/regenerate {preserveLabelComposite?, instructions?}` → `{approval, content|null, product|null, job|null}`.
- Worker: `POST /api/worker/approvals` (`ApprovalCreate`).
- `Content.pendingApprovals: number` (liste ve detay). Canlı güncelleme: `/api/jobs/stream` →
  `{type: "approval.updated", approval}`.
- Sohbet mesaj parçası: `{type: "approval_request", approvalId}`.
- `@` adları: `Message.entityMentions [{kind: product|content, id, name, start, end}]` (UTF-16);
  `BrandProduct.slug`; `GET /api/brands/{brandId}/mention-candidates` →
  `{items: [{kind, id, slug, label, imageAssetId|null, detail, pendingApprovals}]}`.
- Motor: `GenerationEngine = wecra|html|svg|code` (hazır: html); `Brand.defaultEngine|null`,
  `Brand.imageStylePreset` (string).

## Faz 1 arka ucu (worker, yapıldı) — ürün görseli hattı

- `ImageGeneratePayload` yeni alanlar: `productIds` (en çok 4; birebir tarif + kontrol açılır), `style`
  (yoksa `Brand.imageStylePreset`; `""` = stil yok), `variant {index, count}`.
- Akış (`apps/worker/src/image/`): `references.ts` (açıya göre fotoğraf seçimi, karar yoksa ilk 3) →
  `product-description.ts` (Apple Vision OCR + Gemini Pro/Claude ile birebir tarif; foto başına
  `stateDir/product-descriptions/<assetId>-<sha256>.json` önbelleği) → `product-prompt.ts` (yalnızca
  kadraj/ortam/ambiyans/ışık/kalite değişir kuralı) → Gemini → `verify.ts` (OCR ile satır satır
  etiket karşılaştırması + model; `checkReport` 8 başlık: Etiket yazısı, Logo, Şekil ve oranlar,
  Kapak, Renkler, Desen ve doku, Eklenen ya da eksik öğe, Gerçekçilik ve kalite) → `approval.ts`.
- `approval` varsa yuva doldurulmaz; `POST /api/worker/approvals` ile kayıt açılır. Hiçbir zaman
  kendiliğinden yeniden üretilmez. Kesip yapıştırma (`preserveProductLabel`) yalnızca istekte açıkça
  varsa çalışır.
- `ApprovalCreate.chatMessage {text}` (yeni, isteğe bağlı): `conversationId` varsa API sohbete
  çalışmadan bağımsız, `complete` bir asistan mesajı ekler: parçalar `[{type:"text", text},
  {type:"approval_request", approvalId}]`, `runId: null`; kaydın `messageId`'si o mesaj olur.
- Sohbet araçları: `generate_ai_image` (`referenceProducts`, `view`, `style`, `variants` 1–4; her
  varyant ayrı iş ve ayrı onay kartı, tür `variant`), `get_product` (foto başına `quality`,
  `lowQualityPhotos`), `upgrade_product_photo` (beyaz zemin stüdyo çekimi →
  `product_photo_upgrade`, `replacesAssetId`).
- HTML postun "AI görsel" yuvası (`generate/slot-images.ts`): `generate_post` (`imageSlot: ai_generate`)
  tek bir ücretli izin kartı gösterir ("Ürün görseli de üreteyim mi?", bütün varyantları kapsar;
  `aiImage: false` ile sorulmaz). İzinle `ContentGeneratePayload.slotImage {consented: true,
  productIds?, view?, style?, prompt?, conversationId?}` gider (plan kalemleri: `PlanGenerate.slotImage`,
  yalnızca `ai_generate` kalemlere kopyalanır; `accept_and_generate_plan {aiImages: true}`). Tasarım
  sürümü kaydedilince worker her boş yuva için bir `image.generate` işi açar: ürün fotoğrafları
  (açıya göre), `approval {kind: product_image, contentId, slotId, conversationId, productId}`, yuva
  oranına en yakın en-boy, varyant postlarda `variant {index, count}`. Yuva yalnızca onayla dolar.
  İzin yoksa iş açılmaz; aynı üretim işinin yeniden denemesi ikinci kez ücret ödetmez
  (`stateDir/slot-images/<jobId>.json`).

## Faz 2 — Wecra motoru (yapıldı)

- `READY_GENERATION_ENGINES = [wecra, html]`. `content.generate` `engine: wecra` (`apps/worker/src/generate/wecra/`):
  worker marka bağlamını, yerleştirilebilir görselleri (logolar/marka görselleri, @görseller, ürün
  fotoğrafları; hepsi assetId ile) okur, modelden boş karelere (`"frame:N"`) Wecra işlemleri + açıklama +
  hashtag ister; Mac'teki tuval çalıştırıcısı `canvas.create` ile boş Wecra belgesini (1080×1350; story
  1080×1920; "kare format" denirse 1080×1080) kurar, işlemleri uygular, kareleri dışa aktarır ve
  `editorDocument`'lı `generated` sürümü kaydeder. Sonra 1 + `designFixPasses` (en çok 3) eleştiri →
  düzeltme turu (`canvas.apply`, `ai_edit`); uygulanamayan düzeltme tasarımı bozmaz. Kontroller son
  sürümde çalışır. `ai_generate` yuvası "AI görsel" adlı katmandır; izin varsa `queueSlotImageJobs` o
  katmanın Wecra id'siyle iş açar. Tuval postunda onay görseli `canvas.apply place_image` ile yerleştirir.
- `canvas.create` (çalıştırıcı işi): boş kareler + isteğe bağlı işlemler; SVG logo `image: {assetId}` ile
  vektör katman olur. Mac'te "+ Yeni post → Boş tuvalden yeni post" aynı işi yapay zekâsız çalıştırır.
- `content.details` ("Bilgileri üret", worker): tasarımın renderları ve metin katmanlarından açıklama,
  hashtag, başlık, alt metin, ilk yorum yazar; sürüm oluşturmaz, onaylı postun açıklamasına ve elle
  yazılmış alt metne dokunmaz. Post düzenleyicisinin Açıklama sekmesinde.
- Sohbet: `@post` satırı tuval postunu "tuvalde" diye işaretler (`TurnContent.canvas`); "devamını getir"
  kuralı canvas araçlarıyla, elle yapılan katmanları koruyarak tamamlatır; `canvas_outline` `brandAssets` verir.

## Wecra motoru gerçek araçlarla (2026-11-24)

- **Varsayılan motor Wecra.** `DEFAULT_GENERATION_ENGINE = wecra`; yeni tasarımın motoru
  `resolveGenerationEngine({ requested, brandDefault, type })`: istenen, yoksa markanın varsayılanı, yoksa
  Wecra — Reels HTML'de kalır (yalnızca HTML Reels yapar). Sohbet aracı (`generate_post`) ve plan üretimi
  motoru işe her zaman yazar; motoru olmayan eski işler ve sohbet düzeltmeleri worker'da HTML sayılır.
  Mac marka ayarında "Wecra (varsayılan)", iOS menüsünde aynı; "Sor" seçiliyse ajan sorar ve Wecra önerir.
- **Tasarım döngüsü.** Worker bir `canvas.session` açar; Claude Code, Studio MCP üzerinden Wecra'nın kendi
  araçlarını (create_nodes, update_nodes, set_auto_layout, apply_style, place_image, get_screenshot …) tek
  tek çağırır, her çağrının sonucunu geri okur. Oturumun çağrıları Mac uygulamasına doğrudan gider
  (127.0.0.1, oturum başına jeton; `apps/desktop/src/main/canvas/session-server.ts`), uç nokta yoksa hub
  üzerinden. Sınırlar: `STUDIO_WECRA_MAX_TOOL_CALLS`, `STUDIO_WECRA_MAX_SCREENSHOTS`, süre; `finish_design`
  somut kontrollerden (taşma, güvenli alan, küçük yazı, eksik font, yüklenmeyen görsel, boş kare, görsel
  alanı üstünde yazı) geçmeden kabul edilmez. Ajan hiçbir şey çizmezse iş hata verir, sürüm kaydedilmez.
- **Eleştiri girdisi.** Tuval gerçekleri (`CanvasFacts`) katman efektlerini (gölge, bulanıklık, GLASS,
  NOISE …) ve blend modunu da taşır (eski gerçeklerde yok, isteğe bağlı alanlar); özet (`canvasOutline`)
  bunları `effects` / `blend`, harf aralığını `text.letterSpacing`, Wecra'nın çözdüğü fontları
  `resolvedFonts` (`resolved: false` = yedek fontla çizildi) olarak verir.
- **Craft / hakem bağlantısı.** `apps/worker/src/generate/wecra/craft-seam.ts`: `setWecraCraft({ guidance,
  judge })` worker açılışında bir kez çağrılır. `guidance` tasarım ajanının sistem istemine eklenir;
  `judge` `finish_design` anında renderlara bakar, `fix` derse sorunlar ajana geri verilir (döngünün
  sınırları içinde). Kayıt yoksa yalnızca somut kontroller çalışır. Craft modülünün kendisi ayrı işte.

## Wecra font uyumu, 2x önizleme ve çıktı (2026-11-24)

- **Fontlar Wecra'daki gibi.** Wecra'nın ana süreç font servisi (`src/main/fonts.ts`, `googleFonts.ts`,
  `net.ts`) düzenleyiciyle birlikte kopyalanır (`apps/desktop/scripts/vendor-wecra.mjs`); Studio'nun ana
  süreci onu `window.designer.fonts` olarak post düzenleyicisine ve gizli tuval çalıştırıcısına verir
  (`apps/desktop/src/main/designer-fonts.ts`): Mac'te kurulu fontlar, Google Fonts kataloğu ve indirmeleri,
  Noto yedekleri. Marka font dosyaları kendi tablolarından okunur (`sfnt.ts`); latin + latin-ext alt
  kümeleri tek fonta birleşir (Türkçe harfler aynı fontla çizilir). Kurulu bir fontun PostScript adı
  her ad olabilir: yalnızca uzunluk (≤ 256) ve denetim karakterleri reddedilir (`isPostScriptNameArg`).
- **2x render, belgenin renk profili.** Post düzenleyicisi kareleri 2x dışa aktarır (`SLIDE_SCALE`, 1080 ×
  1350 → 2160 × 2700 PNG; `wecra/save.ts`), belgenin profilinde ve onunla etiketli (Display P3 belge P3
  kalır, 144 DPI). Varlık PNG'nin kendi boyutuyla, kare çerçevenin boyutuyla kaydedilir.
- **Yayın.** Worker (`publish/handler.ts`) kareden büyük ve aynı oranlı bir renderı bir kez karenin
  boyutuna küçültür (lanczos3), sRGB'ye çevirir ve etiketler; Instagram JPEG alır, diğerleri PNG kalır.
  Instagram'ın 1440 sınırı ve JPEG dönüşümü aynı adımdadır; yerel kipte dönüştürülen varlık
  `ig-media-cache.json`'da kaynak renderın id'siyle tutulur (PNG çıktısı ayrı anahtarla: `<id>:png`).
  Yayın ön kontrolü (`apps/api/src/lib/preflight.ts`) böyle bir renderı karenin boyutunda ve bayt payıyla
  hesaplar.
- **Kontroller.** Kontrol hattı (`checks/pipeline.ts` `canvasRaster`) 2x renderı karenin boyutunda okur
  (olguların birimleri); renk profilini yok sayar: P3 belgenin piksel sayıları olgulardaki metin
  renkleriyle aynı sayılardır, yalnızca pikselleri sRGB'ye çevirmek mürekkebi metnin renginden ayırırdı.
- **WebGPU yedek sayacı pencere başına.** Wecra iki WebGPU → WebGL2 düşüşünden sonra WebGPU'yu kapatır;
  sayaç localStorage'da `designer.gfx.webgpuFallbacks.<editor|canvas-runner>` (gfx.ts yaması,
  `__wecraEmbed.gfxScope`; gizli çalıştırıcı `setGfxScope("canvas-runner")`). Biri diğerini kapatmaz.
  Yama kopyada: birleştirmeden sonra `node apps/desktop/scripts/vendor-wecra.mjs` yeniden çalışmalı.

## Faz 3 — SVG motoru (yapıldı)

- `READY_GENERATION_ENGINES = [wecra, html, svg]` (Mac ayarları ve iOS `GenerationEngine.ready` aynı).
  `content.generate` `engine: svg` (`apps/worker/src/generate/svg/`): HTML/Wecra ile aynı marka girdileri
  (onaylı profil belirteçleri, renkler, fontlar, logolar, facts/izinli sayılar, ses, skill'ler, @görseller,
  ürün fotoğrafları, internet). Model her slaytı tek bir `<svg>` olarak (1080×1350; story 1080×1920; "kare
  format" denirse 1080×1080) ve açıklama + hashtag'leri yazar. Görseller yol ile: `/brand/logos/…`,
  `/media/<assetId>.<ext>`; fontlar `style="font-family: var(--font-<rol>)"` ile brand.css'in
  `@font-face`'lerinden.
- Saklanan slayt: `<html data-studio-engine="svg">` içinde brand.css bağlantısı, SVG'nin kendi `<style>`'ı
  (başa taşınır) ve `<svg>` — motorun kaynağı budur (`readSvgSlide`, `isSvgSlideHtml`). Temizlik iki kat:
  SVG geçişi (tek kök, artboard ölçüsü, `@import`/`@font-face` yok, `<a>` açılır, yalnızca markanın ve
  sunulan `/media` görselleri) + design-kit HTML temizleyicisi (script, foreignObject, on…, animasyon,
  dış adresler gider; SVG `<image>` yalnızca `/brand/`, `/media/` ile kalır) + son denetim.
- Render: Chromium (design-kit `Renderer.renderAndInspect`). resvg seçilmedi: marka fontları WOFF2 ve
  `@font-face` ile geliyor (resvg ikisini de okumaz), metin ölçümü ve kontrast için sayfa gerekiyor.
  Aynı sayfada her `<text>` kutusu, fontu, boyutu, rengi, görseller ve yuva işaretleri ölçülür; yazısız
  ikinci çekimle kontrast. Bulgular design-kit kural adlarıyla (`text-outside-artboard`, `safe-area`,
  `min-font-size`, `font-family`, `font-load`, `text-overlap`, `text-logo-overlap`, `image-distorted`,
  `slot-empty`, `slot-ratio-mismatch`, `unverified-number`, `contrast`, `network-request`) LintReport olur.
- Döngü: üretim → eleştiri/düzeltme (render + rapor) bir kez her zaman, sonra hata kaldıkça; toplam
  1 + `designFixPasses` (en çok 3) tur. En iyi sürüm (önce yapılamayan slayt, sonra hata sayısı) yüklenir,
  `generated` sürüm kaydedilir, kontroller motorun raporlarıyla çalışır (SVG'ye otomatik HTML yaması yok;
  `content.check` ve render sonrası kontroller de SVG ölçümünü kullanır).
- Düzenleme yalnızca sohbetten: `revise_post` SVG sürümünde `engine: svg` gönderir; motor belirtilmemiş
  bir `baseVersion + instructions` işi de taban sürüm SVG ise SVG motoruna gider (toplu düzeltme dahil).
  Saklı SVG + render'lar + talimat → tek düzenleme çağrısı → `ai_edit` sürüm. Mac'te SVG sürümü tuvalde
  salt okunur açılır ("SVG motoruyla üretildi; … sohbetten iste"), sohbet notu `revise_post` der.
- "AI görsel" yuvası: `<rect data-slot="ai-image" data-slot-ratio="W:H" data-slot-label="AI görsel" …/>`.
  İzin varsa `queueSlotImageJobs` bu işaretle iş açar; onay (`approvals.ts`) SVG sürümünde
  `content.render {version, slotAssignments}` kuyruğa alır, worker işareti aynı kutuda
  `<image … preserveAspectRatio="xMidYMid slice">` yapar (yuvarlak köşe clipPath ile korunur), yeniden
  render eder, yeni sürüm. Reels SVG ile üretilmez.

## Faz 4 — Kod motoru (yapıldı)

- `READY_GENERATION_ENGINES = [wecra, html, svg, code]` (Mac ayarları ve iOS `GenerationEngine.ready` aynı;
  dört motor da hazır). `content.generate` `engine: code` (`apps/worker/src/generate/code/`): diğer motorlarla
  aynı marka girdileri (onaylı profil belirteçleri, renkler, marka yazı tipleri **dosya olarak**, logolar,
  marka görselleri, facts/izinli sayılar, ses, skill'ler, @görseller, ürün fotoğrafları, internet). Model post
  başına **tek bir Python 3 programı** yazar (Pillow, skia-python, numpy, OpenCV); program bütün slaytları
  artboard ölçüsünde (1080×1350; story 1080×1920; "kare format" 1080×1080) çizip PNG olarak kaydeder; açıklama ve
  hashtag'ler yapılandırılmış çıktıdadır.
- Yardımcı modül `apps/worker/code-engine/studio_brand.py` (`import studio_brand as sb`): `sb.W/H`, güvenli
  alan (`sb.SAFE_*`), renkler (`sb.color("ink")`), marka yazı tipleri (`sb.font(rol, boyut, ağırlık)`; değişken
  font ağırlığı ayarlanır; latin / latin-ext alt kümelerine bölünmüş fontlarda her harf onu içeren dosyadan
  çizilir), görseller adıyla (`sb.place(img, "logo/…" | "@image" | "product/…-1", …)`), `sb.text(...)` (sarar,
  çizer ve **kaydeder**: kutu, font, boyut, renk, altındaki zemin), `sb.measure` / `sb.fit_size`,
  `sb.slot(img, x, y, w, h, ratio, label="AI görsel", id="ai-image")`, efektler (doğrusal/radyal degrade,
  yuvarlak maske, gren, gölge, vinyet, skia yüzeyi), `sb.canvas(n)` / `sb.save(img)`. Kayıt `out/record.json`.
- **Kapalı alan** (`code/sandbox.ts`, karar 4): macOS `sandbox-exec` profili `(deny default)` ile başlar ve
  yalnızca şunlara izin verir: okuma — venv, temel Python, işin `input/` klasörü (input.json, program.py,
  fontlar, görseller, run.py + studio_brand.py kopyası), `out/` ve `tmp/`, sistem kütüphaneleri ve fontları
  (`/System`, `/usr/lib`, `/usr/share`, `/Library/Fonts`); yazma — **yalnızca** işin `out/` ve `tmp/`
  klasörleri; çalıştırma — yalnızca Python yorumlayıcısı (fork yok, başka program yok); ağ — yalnızca giden
  (dinleme/gelen bağlantı yok). Kullanıcının ev klasörüne iş klasörü dışında erişim yok. Ortam değişkenleri
  temizlenir (anahtar/jeton gitmez), 60 sn duvar saati sınırı (aşılırsa süreç grubu öldürülür), 2 GB bellek
  tavanı (RSS izlenir), dosya başına 64 MB, `out/` toplam 200 MB, CPU sınırı. İkinci kat: statik denetim —
  önce TypeScript'te (`code/check.ts`), sonra kapalı alanda `run.py` sözdizim ağacıyla: izinli modüller
  PIL, skia, numpy, cv2, math, random, json, os.path, pathlib, studio_brand, colorsys, typing, dataclasses,
  functools, itertools (+ collections, statistics, textwrap, unicodedata, string, re, enum, copy); `subprocess`,
  `os.*` (os.path dışı), `ctypes`, soket, `eval/exec/compile/open/getattr`, dunder kaçışları, `Image.show`,
  `cv2.VideoCapture` reddedilir.
- Döngü: program → ön denetim → kapalı alanda çalıştırma → çıktı denetimi (slayt sayısı, ölçü, boş olmama) +
  kayıttan lint (SVG motorunun kuralları: `text-outside-artboard`, `safe-area`, `min-font-size`,
  `font-family`, `text-overlap`, `unverified-number`, `slot-empty`, `slot-ratio-mismatch`; ayrıca
  kaydedilen zeminden `contrast` ve sarma genişliğini aşan `text-overflow-box`). `sb.text` mürekkep kutusunun
  yanında satır kutularını da kaydeder (`lineBox`: ilk satırın üstünden son satırın satır aralığına; `next_y` döner);
  iki metnin satır kutuları 1 px'ten fazla çakışırsa `text-overlap` (harfler birbirine değmese de, örn. bir satır
  fazla saran paragraf alttaki başlığa biniyor). `allow_overlap=True` bilerek üst üste binen metni işaretler. Render'lar + rapor modele
  gider; 1 + `designFixPasses` (en çok 3) turda program yeniden yazılır. Python hatası (traceback) ya da
  reddedilen program da modele döner ve bir tur sayılır. En iyi sürüm yüklenir.
- Sürüm: slaytlar render'ı gösteren küçük HTML belgeleridir (`<html data-studio-engine="code">`,
  `<img src="/media/<assetId>.jpg">`); `<meta name="studio:code-record">` programın o slayta çizdiklerini,
  ilk slaytta `studio:code-program` (base64 Python) ve `studio:code-inputs` (görseller, dolu yuvalar, ölçü,
  güvenli alan, profil sürümü) taşır (`isCodeSlideHtml`, `codeSlideSlots`, `chatOnlyEngineOf` sözleşmede;
  `readCodeSource` worker'da). Kontroller ve sonraki render'lar Python çalıştırmadan kayıttan lint eder.
- Düzenleme yalnızca sohbetten: `revise_post` kod sürümünde `engine: code` gönderir (motorsuz
  `baseVersion + instructions` de kod sürümünde koda gider); saklı program + render'lar + talimat → program
  yeniden yazılır → `ai_edit`. Mac'te kod sürümü tuvalde salt okunur açılır ("Kod motoruyla üretildi;
  tuvalde düzenlenmez…", SVG kilidiyle aynı `chatOnlyEngineOf`), sohbet notu `revise_post` der. Katman yaması
  kod sürümünde reddedilir.
- "AI görsel" yuvası: `sb.slot(...)` yer tutucu çizer ve kaydeder; izin varsa `queueSlotImageJobs` iş açar.
  Onay (`approvals.ts` `engineSlot`) kod sürümünde `content.render {version, slotAssignments}` kuyruğa alır;
  worker saklı programı görsel o yuvaya atanmış olarak **yeniden çalıştırır** (`executeCodeSlotFill`), yeni
  `manual_edit` sürüm, kontroller. Varyantlar (1–4) ve plan üretimi `engine: code` ile çalışır; Reels reddedilir.

### Kod motorunun Python ortamı (kurulum)

- Ortam, worker'ın durum klasöründe proje-yerel bir virtualenv'dir: Mac uygulamasında
  `~/Library/Application Support/Studio/worker/code-engine/venv` (genel olarak `<STUDIO_STATE_DIR>/code-engine/venv`).
  Sabitlenmiş paketler `apps/worker/code-engine/requirements.txt` (Pillow 11.3.0, numpy 2.0.2 / 2.2.6,
  opencv-python-headless 5.1.0.95, skia-python 144.1; yalnızca hazır wheel). Global kurulum ya da sudo yok.
- Temel Python: `STUDIO_CODE_PYTHON`, yoksa Homebrew `python3`, yoksa Xcode Komut Satırı Araçları'nın
  `/usr/bin/python3`'ü (3.9+; araçlar kurulu değilse kullanılmaz, kurulum penceresi açılmasın diye).
- İlk kod işinde worker ortamı kendisi kurar (paketler bir kez indirilir, ~1 dk); iş bu sürede "Kod motoru
  için Python ortamı hazırlanıyor" der. Kurulamazsa iş açık bir Türkçe hatayla biter.
- Tek seferlik elle kurulum / onarım: proje klasöründe `pnpm -C apps/worker code-engine:setup` (önce
  `STUDIO_STATE_DIR`, yoksa Mac uygulamasının worker klasörü). Ortamı kurar ve kapalı alanda küçük bir deneme
  programı çalıştırır. `requirements.txt` değişirse ortam yeniden kurulur (`runtime.json` özeti).
- Paketlenmiş uygulamada `code-engine/` klasörü `worker/main.js`'in yanına kopyalanır (`build-host.mjs`).

## Kapanan boşluklar (2026-11-20)

- **Şablondan post → AI görsel yuvası.** Şablonla üretilen postta boş kalan görsel yuvası (resim
  verilmemiş, kilitsiz `slot` alanı; tuval şablonunda ayrıca resimsiz "AI görsel" katmanı) motorlarla
  aynı hattan dolar: izin varsa sürüm kaydedilince `queueSlotImageJobs` iş açar (`template.ts`
  `templateHtmlSlots` / `templateCanvasSlots`; tuvalde `slotId` = Wecra katman id'si, onay `canvas.apply
  place_image` ile yerleştirir). Sohbette `generate_from_template` boş yuva varsa `generate_post` gibi tek
  ücretli izin kartı gösterir (yeni argümanlar `products`, `imageView`, `imageStyle`, `imageBrief`,
  `aiImage`; sonuçta `emptySlots`, `slotImage`). API'de `TemplateUse` yeni alanlar: `slotImage`
  (`SlotImageRequest`, açıkça verilmezse ücretli görsel yok; verilince iş `imageSlot: ai_generate` olur,
  `conversationId` istekten tamamlanır) ve `imageBrief`. Ürünler markanın olmalı (400).
- **Plan kalemleri ürünlerini tutar.** `PlanItem.productIds: string[]` (eski kalemler `[]`) ve
  `imageView: string|null`; `PlanItemInput` / `PlanItemPatch` isteğe bağlı aynı alanlar (en çok 4,
  tekrarsız, markanın ürünü; alanı içermeyen toplu düzenleme mevcut ürünleri korur). Migration
  `0025_plan_item_products` (`plan_items.product_ids`, `image_view`). `propose_plan` kalemi `products`
  (slug/ad/id) ve metinlerdeki `@slug`'lardan doldurur, `imageView` alır. `plans.generate` her kalemin
  (hâlâ var olan) ürünlerini `ContentGeneratePayload.productIds`'e ve istek ürün söylemiyorsa
  `slotImage.productIds` / `view`'e koyar; `accept_and_generate_plan` izin kartında ürün adlarını yazar.
- **Reddedilen adaylar çöpe.** Onay isteği reddedilince, yerine yenisi gelince (`supersedesId`,
  "Yeniden üret") ya da çok adaylı istekte seçilmeyen adaylar için: başka yerde kullanılmayan aday
  görseller `deletedAt` ile 30 günlük çöpe gider (`trashUnusedCandidates`). Korunanlar: onaylanan görsel,
  sürümde/üründe/şablonda/marka kitinde kullanılan, başka bekleyen istekte aday olan, onaylanmış bir
  istekte seçilen, ya da bekleyen/reddedilmiş bir isteğin (kendisininki dahil) saklı `request`
  yükünde geçen görseller — "Yeniden üret" referanslarla çalışmaya devam eder.

## Ortak tasarım zekâsı (A2)

- **Craft modülü (`apps/worker/src/generate/craft/`)**: HTML, SVG, Kod ve Wecra motorlarının ortak
  tasarım rehberi (`guide.ts`), 18 adlandırılmış yerleşim arketipi (`archetypes.ts`), yasaklı varsayılan
  görünümler (`banned.ts`), piksel öncesi tasarım yönü planlayıcısı (`directions.ts`; varyantlar ortak
  çağrıyla farklı yönler alır), bağımsız görsel hakem (`judge.ts`; tam boy + 360 px akış genişliği,
  P0/P1/P2 notları) ve render → hakem → düzeltme döngüsü (`loop.ts`).
- **Wecra bağlantısı (`craft/wecra.ts`)**: `AgentRuntime` açılışında `registerWecraCraft` bir kez
  `setWecraCraft` (`generate/wecra/craft-seam.ts`) çağırır; Wecra tasarım ajanına `craftGuidance("canvas")`
  rehberini ve `finish_design` kapısında bağımsız görsel hakemi bağlar.
- **Referans postlar (`craft/references.ts`)**: Marka kitindeki örnek postlar + Studio'da
  yayınlanmış/zamanlanmış/onaylanmış postlar otomatik yüklenir; arketipe göre küratörlü referanslar
  `<stateDir>/references/<arketip>/`, `STUDIO_REFERENCES_DIR` ve `agent/references/<arketip>/`
  klasörlerinden okunur (internetten indirme yapılmaz; bkz. `agent/references/README.md`).
- **Gevşetilmiş marka sistemi**: `brand/handler.ts` ve `@studio/design-kit/brand` artık markayı açık
  zeminli 7 sabit renk rolüne ve tek vurguya zorlamaz; koyu/renkli zemin (`ground-dark`, `ground-color`),
  ikincil vurgu (`accent-2` / `usage.accentSecondary`) desteklenir; rozet/bant/imza satırı isteğe bağlı
  araçlardır.
- **Gemini yedeği Pro**: Tasarım ve marka analizi çağrıları (`generate/handler.ts`, `svg/engine.ts`,
  `code/engine.ts`, `wecra/engine.ts`, `brand/handler.ts`) Claude sınırı/yokluğunda `DESIGN_GEMINI_ALIAS`
  (`gemini-pro`) kullanır.
- **Skill ve sohbet metinleri**: `agent/skills/carousel/SKILL.md` ve `apps/worker/src/chat/prompt.ts`
  tasarım motorlarının tipografik/grafik postlarda basit geometrik ikon, diyagram ve desen çizebildiğini
  yansıtacak biçimde güncellendi.

## Reels kompozisyon motoru (A5)

- **Hareket rehberi ve storyboard (`apps/worker/src/video/craft/`, `compose/storyboard.ts`)**:
  Reels üretimi önce sahne planı (arketip, geçiş, metin, ses satırları, müzik ruh hâli) çıkarır,
  planı izinli sayılar ve süre sınırlarına göre denetleyip gerekirse bir kez düzeltir.
- **GSAP kompozisyon sayfası ve kilitli Chromium (`compose/page.ts`, `sanitize.ts`, `session.ts`)**:
  Model HTML/CSS + GSAP zaman çizelgesi üretir; `sanitizeComposition` harici URL, `<script>` ve
  tehlikeli çağrıları reddeder; ağsız/CSP'li Chromium oturumu zaman çizelgesini kare kare (`seek`)
  ölçer ve render eder. Başarısız olursa eski şablon yoluna düşülür.
- **Otomatik kontroller + kare kare görsel inceleme döngüsü (`compose/checks.ts`, `compose/review.ts`, `compose/engine.ts`)**:
  `runAutomatedChecks` boş 0. kare, güvenli alan dışı taşma, okuma süresi, metin boyutu ve eksik
  medya sorunlarını `P0/P1/P2` notlarına döker. `reviewSheetPlans` + `renderSheet` sahne başlangıç/orta
  kareleri (`beats`), kesme şeritleri (`cuts`, −0.2/0/+0.2 sn) ve 360 px telefon genişliği (`phone`)
  kontakt sayfaları üretip bağımsız görsel hakeme gönderir. `P0` kaldıkça en çok `MAX_FIX_PASSES`
  düzeltme turu yapılır ve en iyi aday (`pickBest`) seçilir.
- **Ses karışımı, loudnorm ve altyazı hizalama (`video/audio-mix.ts`, `video/beats.ts`, `video/voice-align.ts`, `video/tts.ts`)**:
  Anlatımlı Reels'lerde macOS `say` tahminleri yerel `whisper` ile hizalanır; Türkçe metinde
  Türkçe ses yüklü değilse (`MAC_TURKISH_VOICE_MISSING`) ya da yabancı ses seçildiyse açık Türkçe
  hata/uyarı verilir. Seslendirme ve müzik sidechain ducking ile karıştırılır ve iki geçişli ffmpeg
  `loudnorm` ile −14 LUFS / TP ≤ −1 dBTP hedefine çekilir; öncesi/sonrası ölçümler günlüğe yazılır.
  Hareketli grafik Reels'lerinde sahne kesmeleri müzik vuruşlarına (`snapDurationsToBeats`) hizalanır.

## Ortak düzenleyici kabuğu ve HTML adaptörü (A4)

- **Motor adaptörü arayüzü (`apps/desktop/src/renderer/features/post-editor/adapter/`)**:
  `EngineSession`, `EngineAdapter` ve `EditableDocument` arayüzleri; ortak katman paneli
  (`layers-panel.tsx`), ortak Tasarım paneli (`design-panel.tsx`), araç çubuğu ve yakınlaştırma
  menüsü (`toolbar.tsx`), ortak klavye yardımcısı (`keys.ts`).
- **Motora göre adaptör seçimi (`adapter/engine.ts`, `workspace.tsx`)**:
  `editorEngineOf` ve `adapterFor` sürümü üreten motora göre açar. HTML sürümleri artık Wecra'ya
  çevrilmeden doğrudan canlı HTML tuvalinde (`html/canvas.tsx`, `html/session.ts`, `html/adapter.tsx`)
  düzenlenir; Tasarım paneli başlığındaki "Wecra'da düzenle (dönüştür)" düğmesi isteğe bağlı olarak
  sürümü Wecra adaptörüne (`wecra/adapter.tsx`) geçirir.
- **Kaydetme ve kilitler**:
  HTML düzenlemeleri Mac'te taslak olarak tutulur; kaydetme `contents.versions.editHtml` uç noktasına
  gider ve worker'da `editedFrom` ile yalnızca değişen slaytlar yeniden render edilip kontrol edilir.
  Yayınlı / zamanlanmış / onaylı / eski sürüm / SVG / Kod düzenleme kilitleri (`edit-lock.ts`)
  kabukta tüm motorlar için ortaktır.

## Dalga B — SVG ve Kod adaptörleri

- **SVG adaptörü (`apps/desktop/src/renderer/features/post-editor/svg/`)**:
  A4'ün `EngineAdapter` ve `EditableDocument` arayüzü üstüne kurulu; `SvgDocument` slayt içindeki
  `<svg>` öğelerini ortak Katmanlar, Tasarım paneli, araç çubuğu ve klavye kısayollarıyla düzenler,
  değişen slaytları `contents.versions.editHtml` ile kaydeder.
- **Kod adaptörü (`apps/desktop/src/renderer/features/post-editor/code/` + `studio_brand.py`)**:
  `CodeDocument`, `studio:code-record` katmanlarını okur ve düzenlemeleri `CodeParamOverride`
  haritasında tutar. Kaydetme `content.render` işine `codeParams` gönderir; worker bunu
  `input/params.json` dosyasına yazıp Python programını yeniden çalıştırır (`studio_brand.py`
  `PARAMS` / `param()` ve `sb.text` / `sb.place` / `sb.slot` otomatik parametre uygulamasıyla).
- **Motora göre yönlendirme**: `adapter/engine.ts` (`adapterFor`) artık 4 motoru da (`wecra`,
  `html`, `svg`, `code`) kendi adaptöründe açar; SVG ve Kod sürümleri `edit-lock.ts`'te artık
  salt okunur kilitli değildir.

## Faz 4 düzeltmeleri (DENETIM-2026-11-25, E1–E15)

- **Kabuk motor değişiminde kalır** (`workspace.tsx`): dört adaptör de hazır durur, yalnızca
  gösterilen sürümün oturumu açılır. Başka motordaki bir sürüme geçmek kabuğu, sohbeti ve sürüm
  listesini yeniden kurmaz; ayrılan motorun kaydedilmemiş düzenlemeleri taslağa yazılır (`park`),
  sürüm oluşturulmaz. Düzenleme varken başka motordan daha yeni bir sürüm gelirse önce sorulur
  (`chooseEngine`). Eski sürümler salt okunur açılır.
- **Taslaklar** (`adapter/drafts.ts`, `adapter/document-session.ts`): SVG ve Kod da HTML ve Wecra
  gibi taslak yazar (⌘Q, pencere kapanması dahil). Her motor taslağını kendi işaretiyle yazar;
  başka motorun taslağı okunmaz, üzerine yazılmaz, yalnızca önerilir.
- **Seçim katmanı** (`adapter/selection-overlay.tsx`): SVG ve Kod tuvalinde tıkla-seç (⇧ ekler,
  ⌘ en içteki), sürükle-taşı (canlı önizleme, bırakınca tek geri alma adımı), çift tıkla metin.
  Ok tuşları tek adımda birleşir. Motorun yapamadığı düğmeler gösterilmez (`EditableDocument.can`).
- **SVG** (`svg/model.ts`): metin satır satır (tspan) ve tam hâliyle düzenlenir; boya ve yazı
  özellikleri `style` içine yazılır; taşıma dönüşüm sırasını korur ve `matrix()` okunur; yuvaya
  görsel `<image>` olarak yerleşir (yuvarlak köşe kırpma yoluyla), "Kaldır" yuvayı boşaltır.
- **Kod** (`studio_brand.py`, `code/`): gizlenen katman da kayda girer (`hidden`; otomatik
  kimlikler kaymaz, geri açılabilir); her katman `rect` ile birlikte programın koyduğu yeri
  (`baseRect`) ve metnin verilen hâlini (`source`) yazar. Editör değerleri sözleşme sınırlarında
  tutar, renkleri marka anahtarı ya da `#RRGGBB` yapar; Python `rgb()`/`rgba()` okur, çizemediği
  rengi uyarıyla atlar. Kaydetme işin bitmesini bekler (ilk çalıştırmada Python ortamı kurulabilir);
  başarısızlıkta düzenleme kirli kalır ve sebep görünür. İş, düzenlemenin yapıldığı güncel sürümü
  (`expectedCurrentVersion`) taşır; araya giren sohbet düzeltmesi sessizce ezilmez. Sohbet
  düzeltmesi elle yapılan düzenlemeleri (`params`) korur ve modele söyler.
- **HTML**: "Wecra'da düzenle (dönüştür)" kaydın döndürdüğü sürümü işaretler ve bu bilgi Mac'te
  kalıcıdır; yuva doldurma, Medya sürükle-bırak, "Görsel ekle" ve "Logo ekle" geri geldi
  (`adapter/document-assets.tsx`, SVG de kullanır).

## Ürün postu hattı (2026-11-30; MTM Agro, Partner Agro)

Gübre / bitki besleme markalarının postları ve story'leri ürünün kendisidir: bidon, şişe, çuval ya da
kutu, ürünle ilgili bir ortamda (sera, tarla, laboratuvar, cam yüzey); üstte büyük başlık ve alt başlık,
altta logolar. Sorun: yapay zekâ ürünü yeniden çizerken etiket yazısı, oran ve şekil bozuluyordu. Bu
hat §10 ve §11'i ürün görselleri için şöyle değiştirir (Burak'ın isteği): ürün görseli **her zaman
tam üretimdir** (A); kesip yapıştırma (B) ürün görsellerinde **hiç kullanılmaz** (2026-11-30 kararı,
aşağıda). Kontrol hata bulursa iş, aynı izin içinde düzeltici tarifle **kendiliğinden** en çok N kez
yeniden üretir (izin kartındaki tutar en çok N denemeyi gösterir) ve en iyi görseli yuvaya yerleştirir.

1. **Ürünü ve fotoğrafını anla.** Ürün kaydı (0041) bir kez okunanı saklar: `labelText` (etiket
   yazıları satır satır, harfi harfine; `labelSource: owner` sahibin yazdığı — okuma bunu asla ezmez —
   ya da `vision`), `labelReadAt`, `labelColors`, `packaging` (bidon, şişe, çuval…), `netQuantity`
   ("20 L", ölçek ipucu) ve `photoKind` (dekupe / beyaz stüdyo / gerçek ortam / yapay zekâ). Okuma
   `product.label_read` işiyle (Mac'te ürün sayfasında "Etiketi yeniden oku", sohbette
   `read_product_label`) ya da ilk ürün görseli üretiminde kendiliğinden yapılır (açıklama zaten
   okunuyordu; ek çağrı yok). Fotoğraf türü piksellerden ölçülür (`image/strategy.ts`
   `classifyProductPhoto`: kenarın ≥ %60'ı şeffaf → dekupe, ≥ %85'i düz beyaz → beyaz stüdyo);
   yapay zekâ üretimi olduğunu model söyler (`aiGenerated`, tarif sürümü 2).
2. **Strateji: her zaman A** (`chooseProductStrategy`): model ürünü sahnenin içinde yeniden
   fotoğraflar. Ürünün fotoğrafları her işte piksellerden ölçülür; dekupe ya da beyaz stüdyo olan
   en iyi referanstır (`reference-prep.ts`): beyaza 60 px payla oturtulup 2× büyütülür (Image 1) ve
   etiketin orta bölümü 3× yakın plan olarak eklenir (Image 2); diğer fotoğraflar sonra gelir.
   Model `gemini-nano-banana-3`, `imageConfig {aspectRatio, imageSize: 2K}`, `responseModalities:
   [IMAGE]`. `strategy` ve `preserveProductLabel` istek alanları eski çağrılar için durur ama yok
   sayılır; sohbet aracında ve Mac'in "Yeniden üret" formunda kesip yapıştırma seçeneği yoktur.
3. **Prompt** (`product-prompt.ts`, Wecra'da işe yarayan Harvest More tarifi): "photorealistic
   commercial product photograph, shot in camera on location, not a composite"; REFERENCES (Image 1
   ürün: aynı şekil/oran/renk/logo/etiket düzeni; Image 2 etiket yakın planı) + "Do NOT paste or cut
   out the reference photo. Re-photograph the real product physically inside the scene…"; ürün kuralı;
   SCENE (isteğin kendisi, stil); "Physical integration (very important)" (ağırlıkla oturma, temas ve
   ambient-occlusion gölgesi, yansımalar, kavise uyan gölgeleme, aynı gren, ürünü kısmen örten bir sahne
   öğesi; ambalaj türüne göre); ölçek ipucu; kamera (full-frame 85mm f/2.8, göz hizası); kompozisyon
   **göreli** ("medium-wide shot, camera pulled back", ürün alt yarıda, üstte ürünün kendi boyu kadar
   sakin alan — Nano Banana yüzdeye uymaz; iş `zone` taşıyorsa bunun yerine aşağıdaki "Bölge şablonu"
   kompozisyonu gelir); "no people, hands, other products, text…"; LABEL:
   REPRODUCE EXACTLY (ana yazılar satır satır, Latin etikette "write I without a dot", Türkçe etikette
   harfler aynen, kritik değerler). Yeniden denemede başa düzeltici blok gelir.
4. **Doğrulama ve yeniden deneme** (`image/attempts.ts`, `image/geometry.ts`): her denemeden sonra
   etiket OCR ile okunup beklenen metinle karşılaştırılır (`label-check.ts`: tr-TR küçük harf,
   noktalama, birleşik birimler; aksan kaybı yarım harf; rakamlar birebir), görsel model 8 başlıkta
   karşılaştırır, A'da Vision maskesiyle ürünün kutu oranı (±%20), ana rengi (RGB uzaklığı 70),
   kadraj kenarından kesilmesi ve ürün boyutunda ikinci nesne (≥ %55) ölçülür (Apple Vision varsa).
   Karar: sorun yok ve kontrol bakabildi → geçti; sorun varsa ve deneme hakkı kaldıysa
   (`maxAttempts`, varsayılan 3, `STUDIO_IMAGE_MAX_ATTEMPTS`, en çok 5) düzeltici tarifle yeniden;
   hiçbir şey bakamadıysa (Vision ve model yok) körlemesine yeniden denenmez. Her deneme ücretli
   çağrıdan önce aylık bütçeyi (genel + markanın tavanı) rezerve eder; reddedilirse denemeler durur,
   o ana kadarki en iyi görsel korunur ("2. deneme yapılmadı: …"). En iyi deneme seçilir (geçen, sonra
   en hafif sorunlar, sonra etiket okuma puanı); hepsi kalırsa `checkReport.needsReview` ve özet
   "Kontrol gerekli: 3 denemenin hiçbiri kontrolden geçmedi; en iyisi gösteriliyor (etiket hatası
   (etiket farklı: beklenen 'X', okunan 'Y'))". `checkReport.attempts` her denemeyi tutar; Mac'te onay
   kartında "Üretim ayrıntısı · N deneme", sohbet mesajında "Deneme 1: etiket hatası → yeniden üretildi
   · Deneme 2: geçti → seçildi". Her denemenin ham görseli ücretten hemen sonra saklanır
   (`raw-<n>.json`): yeniden başlatılan iş aynı denemeye ikinci kez ödeme yapmaz.
5. **Tasarım bileşimi**: mevcut AI görsel yuvası hattı (`generate_post` + `imageSlot: ai_generate`,
   tek izin kartı) aynen kullanılır; yuva görselleri artık yukarıdaki strateji ve denemelerle gelir.
   Başlık, alt başlık ve logolar tasarım motorundadır; logolar marka kitindeki dosyalardan, zemine göre
   açık/koyu sürümle. Düzen sabit kodlanmadı: sohbet ajanı ürün postunda brief'e düzeni (üstte başlık,
   altta solda marka logosu, sağda partner logoları) ve marka kiti notlarındaki bir "Ürün postu
   düzeni" notunu aynen yazar. 3:4 post: brief'te "3:4" ya da "1080x1440" geçerse tuval 1080×1440
   (`canvasFormatFor`, `ARTBOARDS.portrait34`); story 1080×1920.
6. **Sohbet**: "Nitro-Plus için post hazırla" → ürünü bul (ya da sor), etiket okunmamışsa
   `read_product_label`, başlık/konu öner, `generate_post` (ürün + AI görsel yuvası). `get_product`
   etiket, ambalaj, miktar, fotoğraf türü ve seçilecek stratejiyi verir; `generate_ai_image`
   `strategy` ve `maxAttempts` alır; izin kartı "görsel başına en çok 3 deneme: en çok ≈ …" yazar.

Maliyet (fiyat tablosu `@studio/contract` ai-pricing, `gemini-nano-banana-3`): bir 2K deneme ≈ 0,05 $
(görsel çıkışı 1.680 token × 30 $/M + istem; 1K 1.120 token ≈ 0,034 $); kontrol (Gemini Pro görsel
karşılaştırma) ≈ 0,01–0,02 $; etiket okuma ilk seferde ≈ 0,01 $, sonra önbellekten. Görsel başına: tek
denemede ≈ 0,06–0,07 $, en kötü durumda (3 deneme) ≈ 0,18–0,21 $.

### Düzeltme (2026-11-30 akşam, canlı deneme: Partner Agro / Stoller Algrow)

- **Yalnızca ana yazılar denetlenir.** Etiketin ana yazıları (ürün adı, marka ve OCR'da en büyük
  satırın en az yarısı yüksekliğindeki satırlar; `label-check.ts` `mainLabelLines`, tarif sürümü 3
  `mainLines`) prompta tırnakla yazılır ve kontrol edilir. Küçük/ince baskı ("PHYSIOLOGICAL",
  "TECHNOLOGY", "1L") modele yalnızca bilgi olarak verilir; okunamaması hata değildir (okunamayan ≠
  yanlış). Model bir etiket notunda yalnızca "okunamıyor / çok küçük" diyorsa (`unreadableOnly`) hata
  sayılmaz, raporda "küçük yazı okunamadı; hata sayılmadı" diye geçer.
- **Sorulmaz, yerleştirilir.** Post yuvası için üretilen görsel denemeler bitince (geçen ya da en
  iyi) worker tarafından onay isteği açılıp hemen onaylanır (`POST /api/approvals/{id}/approve`, her
  motorda "Onayla" ile aynı yerleştirme). Sohbet mesajı soru sormaz: "Görsel tasarıma yerleştirildi."
  ve gerekirse "Kontrol gerekli". Sahibin onayı yalnızca ücret izin kartındadır; kart "Yeniden üret"
  için durur. Ürün fotoğrafı iyileştirme ("Olmuş mu?") eskisi gibi sorar.
- **Kesip yapıştırma kaldırıldı (Burak'ın kararı, 2026-11-30 gece).** Kompozit ürün görseli "bantla
  yapıştırılmış gibi" duruyordu: ışık, renk sıcaklığı, perspektif, derinlik, gren, yansıma ve temas
  gölgesi uymuyor, referans düşük çözünürlüklü kalıyordu. Ürün görseli her zaman A'dır; yedek olarak da
  B yoktur. A'nın doğrulaması başarısız olursa yeniden deneme yine A ile, düzeltici tarifle yapılır.
  `label-pipeline.ts` / `compose.ts` kesme ve yapıştırma kodu birim testleriyle depoda durur ama hiçbir
  iş ona ulaşmaz (silmek riskliydi: ortak yardımcılar ve eski testler).

### Bölge şablonu: resim yerine oturacak şekilde üretilir (2026-12-06)

Sahip üretilen resmi elle büyütüp kaydırarak ürünü yerine oturtuyordu; artık istemiyor. Postun düzeni
resimden önce bilinir ve görsel işine `zone` olarak verilir (`@studio/contract` `ImageZone`):
`zone.product` ürünün (ya da yan yana ürün grubunun) dolduracağı kutu, `zone.overlays` metin ve logo
katmanlarının kapladığı bantlar (karenin 0–1 oranları). Resim bu düzene göre **üretilir**; sonradan
ölçekleme, kaydırma, kırpma **yoktur**. Kod: `apps/worker/src/image/zone.ts`.

- **Bantlar boş alan değildir.** Sahne orada devam eder (gökyüzü, sera, bitkiler, tarla; altta ürünün
  durduğu taş/toprak/masa): aynı fotoğraf, alan derinliğiyle yumuşamış, sakin. Bembeyaz boşluk, düz
  renk, ayrı bir görsel ya da çerçeve olmaz; yalnızca ürün ve dikkat çeken yüksek kontrastlı nesneler
  bantlara girmez. Metinsiz postta üst bant yoktur, ürün kutusu daha yukarıdan başlar ve istem "üstte
  boş gökyüzü bırakma" der. Örnek: 1080×1440, iki satır başlık → ürün y 460–1248, üstte bulanık sera,
  altta taş zemin ve onun üstünde logolar.
- **İstem** (`zoneCompositionRule`, `HEADROOM_RULE`'un yerine; `zone` yoksa istem eskisi gibidir):
  fotoğrafçı diliyle, yüzdesiz: kamera mesafesi (ürün yüksekliğinden: yakın / orta / orta-geniş /
  geniş çekim), ürünün kadraj yüksekliğinin ne kadarını doldurduğu ("a little more than half"), üstte
  ne kadar nefes payı ("about a third"), tabanın alt kenardan ne kadar yukarıda durduğu ("about an
  eighth"), yatay konum; her bant için "SAME photograph continues there…", "never blank…". İstekteki
  açık/koyu ton olduğu gibi kalır ("Keep whatever light or dark tone the scene request asks for");
  kural "bright" demez. Bantlar varken `NO_OVERLAY_RULE` de eklenir. Ürün fotoğrafı iyileştirmede
  (beyaz packshot) `zone` yok sayılır.
- **Kılavuz görsel** (`renderZoneGuide`): hedef en-boy oranında (3:4 → 768×1024) düz renkli bir PNG:
  gri sahne, mavi metin bandı, turuncu logo bandı, en üstte macenta ürün kutusu. Referansların **en
  sonuna** eklenir (Image 1 ürün, Image 2 etiket yakın planı numaralarını korur); 10 referans sınırı
  dolmuşsa sondaki fotoğrafın yerine geçer. İstem onu numarasıyla anar: "Image N is a LAYOUT GUIDE,
  not a photo … its flat colours, boxes and straight edges must NOT appear in the photo". Etkisi ücretli
  çağrı yapılmadan doğrulanamadı: `STUDIO_IMAGE_ZONE_GUIDE=0` (ya da `false` / `off` / `no`) kılavuzu
  kapatır, kompozisyon cümleleri kalır.
- **Ölçüm ve yeniden deneme** (`zoneFitFindings`, yalnızca ürünlü işler): ürünün (grubun) kutusu Apple
  Vision ön plan maskesinden (`instances: all`) okunur. Maske önde duran her şeyi kapsar: ürünün
  üstünde durduğu taş ya da beton kaide (sahibin postlarında olağan hal; zemin logo bandına kadar
  iner, bu doğrudur) kutuyu aşağı ve yana büyütür. Bu yüzden Vision'ın yalnızca "oturuyor" hükmüne
  güvenilir; "oturmuyor" derse hüküm verilmeden doğrulama modelinden **yalnızca ürünün / ürün
  grubunun** sınır kutusu istenir (`locateProductWithModel`; taş, kaide, gölge, zemin hariç; alt
  kenar ürünün tabanı) ve karar ona göre verilir. Vision yoksa da aynı model kutusu kullanılır.
  Model kutusu da alınamazsa (model yok ya da çağrı başarısız) yalnızca Vision kutusunun üst kenarı
  denetlenir, gerisi "ölçülemedi" diye raporlanır ve belirsizlik cezası alır (aşağıda "İlk gerçek
  deneme ve düzeltmeler"). Vision örnekleri ayrı ayrı kutu vermediği (yalnızca alanlar)
  için kutuyu ondan daraltmak mümkün değil. Alt taşmada ölçülen ürünün tabanıdır; istem de "ürünün
  durduğu yüzey alt banda doğru devam eder, yalnızca ürünün tabanı yerinin altına oturur" der.
  Toleranslar (karenin oranı):
  bir overlay bandına en çok 0,015 girebilir (yaprak ucu, kapak kenarı); kutusunun dışına her yönde
  en çok 0,04 taşabilir; kutuyu yükseklikte ya da genişlikte en az %80 doldurmalı; merkezi yatayda
  en çok 0,06 kayabilir; tabanı kutunun altından en çok 0,05 yukarıda kalabilir; görselin oranı
  hedef orandan en çok %2 sapabilir. Uymayan deneme "yerleşim hatası" olur ve mevcut deneme hattı
  (`attempts.ts`, `maxAttempts`, bütçe rezervasyonu) içinde, sahibine sorulmadan somut düzeltme notuyla
  yeniden üretilir: ör. "The product reaches up into the headline area at the top (by about 8% of the
  frame height). Pull the camera back and/or lower the product…" (Türkçe not: "ürün üstteki metin
  bandına giriyor (kadraj yüksekliğinin %8 kadarı)"). Sapma miktarı cezaya eklenir; hiçbir deneme
  oturmazsa en yakın aday seçilir ve sapma raporda "yerleşim hatası" satırı olarak durur (görsel
  kırpılıp kaydırılarak "düzeltilmez"). Oturan denemede raporda "Yerleşim: Ürün bölgesine oturdu
  (ölçüm: Apple Vision / yapay zekâ)" görünür; ölçülemezse özet "yerleşime elle bakın" der. Birden çok
  ürünlü işte kutu grubun kutusudur: tek ürünün oran/renk karşılaştırması ve "ikinci ürün" denetimi
  atlanır (yan yana iki ürün hayalet sayılmaz).
- **Boş bant denetimi** (`bandFindings`): her overlay bandı 128 px'e küçültülüp okunur; bandın medyan
  renginden her kanalda en çok 4 farklı piksellerin payı ölçülür. Pay ≥ %95 (tek renk) ya da açık
  bantta (ortalama parlaklık ≥ 235) ≥ %85 (bembeyaz boşluk) ise "boş/düz bant" hatası sayılır ve
  yeniden denenir. Eşik testle belgelendi (`test/image-zone.test.ts`): düz beyaz, hafif gürültülü beyaz
  ve düz bej reddedilir; yukarıdan aşağı ~16 tonluk soluk açık gökyüzü (pay ~%56), mavi gökyüzü
  geçişi ve alan derinliğiyle yumuşamış yaprak lekeleri kabul edilir.
- **Oran**: `zone` hedef karenin oranlarıdır; işin `aspectRatio`'su (3:4, `imageSize: 2K` →
  1536×2048) aynen Gemini'ye gider, ölçümler orandan bağımsızdır. `zone`'un kendi oran alanı yoktur:
  düzeni kuran taraf `aspectRatio`'yu tuvalle aynı vermelidir.
- Ürünsüz (yalnızca sahne) işlerde `zone` istemi ve kılavuzu kullanılır ("the main subject"), ölçüm ve
  yeniden deneme yoktur (ürünsüz işler tek denemedir).

#### İlk gerçek deneme ve düzeltmeler (2026-12-06)

İlk ücretli deneme (Gemini Nano Banana, 3:4 2K, 1 L beyaz şişe; kutu y 0,426–0,867, metin bandı
0,046–0,342, logo bandı 0,909–0,954): 3 denemenin üçünde de ürün **yüksekte** kaldı (gözle: şişe
~0,30–0,75, yüksek bir ahşap kasanın üstünde; kapak metin bandına giriyor, tabanı kutunun altından
~%12 yukarıda). Bantlarda sahnenin devam etmesi doğru çalıştı; o kural aynen kaldı.

- **Model kutusu neden gelmedi** (2. deneme, worker.log: "the model gave no product box"): kayıtta
  "locating the product failed" ya da "Gemini failed, using Claude" uyarısı yok, yani çağrı başarılı
  döndü ve kutuyu **ayrıştırıcı** düşürdü; eski kod nedenini kaydetmiyordu. Eski ayrıştırıcı 1,5'ten
  büyük her değeri yüzde sayıp 100'e bölüyordu: Gemini'nin alıştığı 0–1000 ölçeğindeki bir yanıt
  (üst 300, alt 750) 3 ve 7,5 olup 1'e kırpılıyor, yüksekliği sıfır kutu "kutu yok" oluyordu (ya da
  model `found: false` dedi; ham yanıt kaydedilmediği için ikisi ayırt edilemiyor). Şimdi
  (`locateProductWithModel` / `readLocatedBox`): istem ve şema Gemini'nin kendi biçimini ister
  (`box_2d: [ymin, xmin, ymax, xmax]`, 0–1000; kasa, sandık, kaide, masa hariç); ayrıştırıcı nesne ya
  da metin (``` içinde, çevresinde sözcüklerle), tespit listesi, `box_2d` / `box` / `bbox`, adlı
  kenarlar (`top…`, `ymin…`, `x/y/width/height`) okur; ölçek en büyük değerden: ≤ 1,5 oran, ≤ 100
  yüzde, ≤ 1000 binde, üstü modele giden resmin pikseli. Kutu yoksa kayda neden ve ham yanıtın ilk
  200 karakteri yazılır: `product box not read: model ürünü bulamadığını söyledi (found=false)
  (answer: …)`.
- **Şekil/oran denetimi `zone`'lu işte ürünün kendi kutusuyla.** Vision maskesi kasayı da kapsadığı
  için oran 0,48 (referans 0,36) çıkıp boşuna yeniden üretiliyordu. `zone` varken oran ve kesik
  kenar denetimi yalnızca ürünün kutusuyla yapılır (modelin kutusu, ya da yerine oturan Vision
  kutusu); o yoksa oran hata sayılmaz, rapor özeti "Ürünün oranı ölçülemedi …" der, kesik kenarda
  alt kenar (zemin oraya iner) sayılmaz. `zone` yokken davranış aynıdır.
- **Yalnızca üst kenar** (`zoneTopFindings`): model kutusu da yoksa Vision kutusunun **üst kenarı**
  yine güvenilirdir (ürünün altındaki kasa kutuyu yalnızca aşağı ve yana büyütür). Üst kenar metin
  bandına giriyor ya da kutunun üstünden taşıyorsa bu gerçek "yerleşim hatası"dır ("… (Apple
  Vision'ın üst kenarından ölçüldü)"); taban ve yanlar ölçülmemiş sayılır, özet "yalnızca üst kenarı
  (Apple Vision) denetlendi … yerleşime elle bakın" der.
- **Aday seçimi**: yerleşimi ölçülemeyen (ya da yalnızca üst kenarı ölçülen) deneme belirsiz sayılır
  ve cezasına `UNMEASURED_PLACEMENT_PENALTY` (3,6: orta boy bir yerleşim hatası kadar) eklenir; hata
  sayılmaz, tek başına yeniden üretmez. Hiçbiri geçmeyince ölçülüp az sapan deneme (ör. bantta %2)
  ölçülemeyenden iyi, çok sapan (bantta %16) kötü sayılır.
- **İstem güçlendirildi** (`zoneCompositionRule`): ilk satır **taban çizgisi** ("MOST IMPORTANT —
  the base line: … base stands LOW in the frame, only about an eighth … (just above the bottom
  eighth of the frame), right above the area for the logos. Image models tend to place the product
  too high…"); sonra alçak zemin ("directly on the ground or on a LOW, flat surface … Never on a
  tall crate, box, stool, table, pedestal, plinth…"); üst sınır ("its top (cap, closure…) ends …
  clearly below the area for the headline text with a gap of about a tenth"); kamera ("level with
  the product's middle (not looking down on it), just close enough that the product fills … neither
  smaller nor larger"). Alt bant cümlesi kaide/masa önermez (toprak, çim, düz taş). `zone`'lu işte
  `SCALE` cümlesi de "bench, table" yerine "the soil, the grass or a flat stone slab" der.
- **Düzeltme notu sapmanın yönünü ve miktarını denemeler boyunca verir** (`placementEscalation`):
  her yerleşim bulgusu dikey sapma taşır (`vertical`: + yüksek, − alçak). Düzeltmenin ilk satırı
  "PLACEMENT FIRST: the product stood about 11% of the frame height too HIGH. Place it lower by about
  11% …"; aynı yönde tekrar ederse "in each of the last 2 tries the product stood too HIGH (about
  11%, 9% …). Lowering it a little was not enough … move it down by about 13% …" (istenen kayma her
  tekrarda ×1,5, ×2 … büyür; modeller az düzeltir). Ters yöne dönen deneme diziyi keser.
- **Kılavuz**: macenta kutunun alt kenarında kutudan biraz geniş, kalın beyaz **zemin çizgisi**
  (`GUIDE_COLORS.ground`) ve kutunun içinde ürünün dolduracağı koyu mor çerçeve
  (`GUIDE_COLORS.outline`); istem ikisini de adlandırır ("the white line … is the GROUND LINE").
  Bu denemede kılavuz renkleri sonuca sızmadı; `STUDIO_IMAGE_ZONE_GUIDE=0` anahtarı duruyor.
- Doğrulanamayan: istem ve kılavuz değişikliğinin ürünü gerçekten aşağı indirip indirmediği ücretli
  deneme yapılmadan bilinemez; testler yalnızca metni, kılavuz piksellerini, ayrıştırıcıyı ve karar
  mantığını sahte yanıtlarla doğrular.

#### Altı gerçek post: ürün kutunun üstünden taşıyor (2026-12-06 akşam)

6 post, 14 deneme: 6 işin 5'inde en az bir deneme ürün kutunun **üstünden** taştığı için düştü
(Cellerate 1 L şişe %8, %10, %7 — hiç geçmedi; Maxtech 20 L %5; Stoller iki bidon %5 + taban %7
yukarıda; Perlhumus 25 kg metin bandına %9 + taban %9 yukarıda; metinsiz post 2. denemede geçti).
Kök nedenler ve düzeltmeler:

- **Model istenenden büyük ve yüksek çiziyor; istem ve kılavuz gerçek kutuyu istiyordu.** Ölçüm
  aynı kutuya göre yapıldığından modelin olağan %5–10'luk aşımı doğrudan hata oluyordu. Artık istem
  ve kılavuz **hedef kutuyu** (`aimBox`) ister: üstü gerçek kutunun üstünden `AIM_TOP_MARGIN` (karenin
  0,06'sı; kutu yüksekliğinin en çok %12'si) aşağıda, tabanı `AIM_BASE_DROP` (en çok 0,015; alttaki
  bant boşluğunun %40'ını geçmez) aşağıda. Denetim **gerçek kutuya** göre kalır: hedefe göre %8 büyük
  çizilen şişe gerçek kutuya sığar.
- **Sayılar**: sözcükler tek başına tutulmadı; istemde tek bir satır hedef kutuyu sayıyla verir:
  "MEASURED LIMITS … total height, cap / handle / closure / top edge of the bag included, is at most
  50% of the frame's height; its highest point is at least 38% … below the top edge; its base is 12%
  … above the bottom edge. When unsure, make the product a little smaller and lower". Diğer satırlar
  yüzdesiz kalır (hedef kutunun sözcükleri).
- **Kılavuz** hedef kutuyu çizer (gerçek kutu çizilmez); üst kenarında kutudan geniş, kalın sarı
  **tavan çizgisi** (`GUIDE_COLORS.ceiling`), alt kenarında beyaz zemin çizgisi. İç çerçeve
  (`outline`) kaldırıldı: macenta kutunun kendisi ürünün boyudur ("the magenta box is exactly the
  space the product fills … the yellow line along its top edge is the CEILING").
- **Düzeltme notu boyu ve konumu ayırır, sayı verir.** Eski not her yukarı taşmada "aşağı indir"
  diyordu; Cellerate'te taban yerindeydi, şişe büyüktü, not etkisizdi (%8 → %10 → %7). Artık yukarı
  taşan / metin bandına giren / tabanı yüksek bulgu ölçüyü taşır (`ZoneFinding.adjust`) ve not
  (`highFixText`, `placementEscalation`) ikisini ayrı söyler: "Make the whole product about 20%
  smaller: its total height, cap / handle / top edge included, at most 50% of the frame height (it
  was 63%) … Keep its base on the ground line 12% … Its highest point must stay at least 38% … below
  the top edge (it was 24%)" ya da tabanı yüksekse "Lower it by about 9% … so its base stands on the
  ground line 12% … above the bottom edge". Aynı yönde tekrar ederse istenen küçülme ×1,5, ×2 …
  büyür (en çok %40; hedef boy kutunun %85'inin altına inmez, doluluk denetimi geçsin), indirme
  ×1,5 (ölçülen yükselmenin en çok +0,03 fazlası). Bu bulgular ayrıca ikinci, belirsiz bir satır
  eklemez; Türkçe notları satırın sonuna "(Found: …)" diye eklenir.
- **Tolerans**: kutunun üstüne taşma, üstte metin bandı varsa bant ile kutu arasındaki tasarım
  boşluğunu (`postImageZone` `gapTop` 120 px ≈ 0,089) kullanabilir; ürünün tepesi ile metin bandı
  arasında en az `TEXT_AIR_MIN` (0,03 ≈ 1350 px'lik postta 40 px) kalmalıdır
  (`topOverflowTolerance`: en az 0,04). Gerekçe: metnin altındaki karartma zaten aşağı iner; 40 px
  boşluk metnin altında açık hava olarak okunur. Örnek: 120 px boşlukta %5 taşma (Maxtech, Stoller'ın
  üstü) geçer, %7 hata kalır. **Metin bandına girmek her zaman hatadır** (0,015 tolerans değişmedi);
  metinsiz postta tolerans 0,04 kalır. Yalnızca bu gevşetmeyle geçen taşma (0,04'ten fazla, tolerans
  içinde) kontrol raporunda **uyarı** olarak yazılır (`zoneFitWarnings` → `withZoneNote`): "Yerleşim"
  satırının notuna ve özetin sonuna "Yerleşim uyarısı: ürün kutusunun üstünden %5 taşıyor; metinle
  arasında yeterli boşluk var (kadraj yüksekliğinin %3 kadarı)." Uyarı denemeyi düşürmez; puanlamaya,
  en iyi deneme seçimine ve yeniden deneme kararına girmez.
- Doğrulanamayan: ücretli deneme yapılmadı. Güvenlik payının ve sayıların modelin aşımını gerçekten
  kapatıp kapatmadığı ancak gerçek üretimde görülür; testler (`test/image-zone.test.ts`, "the
  product came out above its box") gerçek ölçülerle metni, kılavuz piksellerini ve kararları doğrular.

#### Etiket okuması: OCR'ın bozduğu satır "beklenen" olmaz (FULVAMIN, 2026-12-06)

Denetim "'FULVA MIN' yazısı 'ISFULVA MIN' olmuş; beklenen 'FENİK TOPRAK DÜZENLEY İE'" yazdı; gerçek
etiket "FULVAMIN", "ORGANİK TOPRAK DÜZENLEYİCİ". Kök neden `product-description.ts`
`mergeLabelLines`: Apple Vision OCR satırları "harf harf doğru" sayılıyor, modelin benzer okuması
(≥ 0,75) OCR'ın yazımıyla eziliyordu; stilize / kavisli başlık yazısında OCR kelimeyi böler, harf
uydurur. Bozuk satır ürünün okumasına (önbellek + ürün kaydı) ana satır olarak girdi; hem istemde
"birebir kopyala" diye görsel modeline verildi (model bozuk harfleri etikete çizdi) hem denetimde
beklenen oldu. Düzeltme:

- `preferModelLine`: OCR satırında daha çok **parça** sözcük varsa (2 harfli, sözcük / birim /
  element simgesi / formülasyon kodu olmayan: "İE"; `label-check.ts` `fragmentTokens`) ya da iki
  okuma yalnızca boşlukta ayrışıyor ve modelinki ürün / marka adıysa modelin okuması alınır. Rakamlar
  farklıysa asla (OCR rakamı iyi okur). Bozuk OCR satırı modelin satırıyla boşluksuz ≥ 0,6 benzerlik
  ve ortak 4+ harfli bir sözcükle ("TOPRAK") eşleşir.
- `joinSplitName`: ürün / marka adı iki parçaya bölünmüş okunmuşsa ("FULVA MIN") birleştirilir.
- `looksGarbled` (sözcüklerin en az beşte biri parça): böyle satır ana satır (beklenen) olmaz,
  istemde harf harf alıntılanmaz ("copy it exactly from the reference photo"); ürün kaydındaki eski
  okumadan ana satır çıkarılırken de elenir.
- Tarif istemi artık Vision satırlarının stilize yazıda yanılabileceğini, düzeltilmiş halin
  yazılmasını söyler. `DESCRIPTION_VERSION` 4: önbellekteki eski okumalar ilk kullanımda (fotoğraf
  başına bir görsel model çağrısı) yeniden okunur.
- Ürün kaydındaki etiket metni (`labelText`, `labelReadAt` dolu) kendiliğinden değişmez: FULVAMIN
  için "Etiketi yeniden oku" (`product.label_read`, `force: true`) çalıştırılmalı.

#### İkinci tur: kalan üç hata (2026-12-06 gece)

Hedef kutu payından sonra 6 posttan 3'ü temiz geçti. Kalan üç hata ve düzeltmeleri
(`test/image-zone-round2.test.ts` gerçek sayılarla):

- **Uzun ambalaj metin bandına giriyor (PERLHUMUS 25 kg, kutu 0,3194–0,8667).** Hedef kutu ürünün
  biçimini bilmiyordu: dik duran dar torba, kutunun boyunu doldurunca kutunun genişliğinin küçük
  bir kısmını tutar, model onu "küçük" bulup büyütüyordu. Artık ürünün referans kesiminin en-boy
  oranı (`referenceMeasure.aspect`) ve ürün sayısı `ZoneSubject` olarak `aimBox`'a girer: hedef
  kutu ürünün o yükseklikteki genişliği kadar daralır (×1,1 üç-çeyrek görünüm payı), istem ve
  düzeltme notu genişliği de sayıyla verir ("its total width is at most 40% of the frame's width").
  Uzun tek ürün (en/boy < `TALL_ASPECT` 0,7) için üst pay `AIM_TOP_MARGIN_TALL` 0,09 (kutu boyunun
  en çok %15'i; hedef boy doluluk denetiminin %85'inin üstünde kalır). İstemde açık izin: "does NOT
  have to dominate or fill the frame … always choose a little too small". Puanlama: metin bandına
  girmenin ağırlığı derinlikle hızlı büyür (`TEXT_INTRUSION_WEIGHT` 20, en çok `SEVERITY_MAX` 2:
  %5 → 1,0, %2 → 0,4); %5 giren deneme artık %2 giren + tabanı %6 yüksek denemeye yenilir. Yerleşim
  düzeltmesi "yalnızca kamera değişir, ürün (etiket, şekil, renk) aynen kalır" cümlesini taşır
  (3. denemede etiket bozulmuştu).
- **İki ürünlü sahnede taban yukarıda (Stoller N-HIB + K-HIB, kutu 0,4257–0,8667).** Ödenmiş görsel
  olmadan kesin kök neden ölçülemedi; koddaki üç zayıflık düzeltildi: (1) model kutusu bir tespit
  listesi dönerse yalnızca İLKİ alınıyordu (iki üründen birinin kutusu: arkadaki bidonun tabanı
  %7 yukarıda okunur); artık listenin ve `products` dizisinin (her ürünün kendi kutusu, istem ve
  şema bunu ister) birleşik kutusu alınır. (2) "Fiziksel bütünleşme" istemi tabanın önüne yaprak /
  taş koyduruyordu; tabanı örten öğe ölçülen tabanı yükseltir: bölge şablonunda öğe tabana yandan
  dokunur, alt kenar görünür kalır (ölçüm istemi de "örtülse bile ymax tabanın yeridir" der).
  (3) İstem grup için açık değildi: artık "EVERY product's base stands on that one ground line …
  Any spare room in that place stays ABOVE the group … never centre the group vertically" ve sayılı
  sınırda "(the base of EVERY product in the group)". Grup kutunun genişliğine sığmıyorsa hedef boy
  genişlikten hesaplanır (`widthLimited`), taban aynı çizgide kalır, istem bunu söyler.
- **Kabartma yazı etiket hatası sayılıyordu ("'Stoller USA' kabartması 'Stoller' olmuş").** Marka
  sözcüğü içeren her satır ana satırdır; OCR'ın ve modelin notu doğrudan etiket hatası oluyordu.
  `minorLabelNote`: notun her parçası (";" ile) kabartma / kalıp yazısıyla ilgiliyse, yalnızca
  okunamamaktan söz ediyorsa ya da alıntılı çift ikincil bir farksa (`minorLabelPair`: okuma
  yalnızca ürün adının sözcüklerini EKLER — "Algrow" → "Algrow NT", ya da ad dışı tek kısa sözcüğü
  (≤ 3 harf: USA, TR, LTD) düşürür ve ad sözcüğü kalır) etiket hatası sayılmaz, raporda uyarı notuyla
  "tamam" görünür. Rakam farkı, adın / markanın bir harfinin değişmesi ya da düşmesi, tip satırı
  ("ORGANİK GÜBRE" → "ORGANİK") her zaman hata kalır; sözcükler birebir karşılaştırılır ("ALGROW" →
  "ALGRAW" hata).
- **Koyu sahnede renk yanlış alarmı (Algrow NT, #697687 / #4E5B64 / #6A3A05, referans #EAF0F4).**
  Renk karşılaştırması ham RGB uzaklığıydı (70): loş ışıktaki beyaz şişe gri okunur. Artık
  `colorsMatch`: ham uzaklık ya da **ışıktan arındırılmış** uzaklık (üretilen renk referans rengin
  parlaklığına ölçeklenir, en çok ×4) 70'in altındaysa aynı renk: #697687 ~22, #4E5B64 ~27. Ton
  değişimi ölçeklemeden sağ çıkar: turuncu, sarı, mavi hâlâ hata. Örnekleme alanı da düzeltildi:
  Vision'ın kesimi ürünün altındaki toprağı / taşı da kapsar; #6A3A05 büyük olasılıkla oradan (ya da
  etiketin turuncu bandından) geldi. Ürünün kendi kutusu biliniyorsa renk yalnızca o bölgeden ölçülür
  (`regionWithin`, `measureCutoutRegion`); referansta turuncu bant varsa loş turuncu ona eşleşir.
- Doğrulanamayan: ücretli deneme yapılmadı. Daraltılmış hedef kutunun ve izin cümlesinin uzun torbayı
  gerçekten küçültüp küçültmediği, iki üründe tabanın asıl hangi nedenle yüksek ölçüldüğü ancak
  gerçek üretimde görülür.

### Etiket onarımı: maskeli düzenleme (2026-12-10)

Bir denemenin kontrolde bulunan sorunlarının **hepsi** etiket türündeyse (`code: "label"`: etiket
yazısı ya da logo; OCR ya da görsel model), bütün görsel yeniden üretilmeden önce yalnız ürünün
bölgesi maskeyle düzeltilir (`image/label-repair.ts`, handler `repairLabel`). Şekil, renk, yerleşim,
kesilme, ikinci ürün gibi başka bir sorun da varsa ya da kontrol bakamadıysa onarım denenmez, eski
yol (düzeltici tarifle tam yeniden üretim) aynen sürer.

1. **Maske**: üretilen görselle aynı piksel boyutunda siyah-beyaz PNG, beyaz = ürün. Ürünün kutusu
   bölge şablonunun ürün kutusu (`productBox`), yoksa Vision'ın kutusu; Vision'ın kesimi biliniyorsa
   onun alfası (ürün silueti) kutusuna yerleştirilir, siluet kutunun %25'inden azını kaplıyorsa kutunun
   dikdörtgeni kullanılır. Maske kutunun uzun kenarının %2'si (en az 4 px) kadar genişletilir.
2. **İstek**: `gemini-image.ts` `edit`: taban (PNG'ye çevrilmiş; maske denemesi PNG tabanla
   doğrulandı), maske, ürünün referans fotoğrafları (üretime gidenlerin ilk 3'ü, düzen kılavuzu hariç),
   İngilizce istem: yalnız maskeli alan; etiketi referanstakiyle birebir yeniden çiz; ana satırlar
   (`mainLines`) tırnak içinde, dil kuralı; kontrolün bulduğu hatalar; şekil, konum, ışık ve sahne
   değişmesin. Çıktı PNG istenir; ücretli sonuç `edit-<n>` adıyla saklanır, yeniden başlatılan iş
   ikinci kez ödemez.
3. **Yerel bindirme**: model maske dışını korumuyor (NB3-API-NOTLARI.md §3: kenardan ~30 px taşma,
   her yerde ±1–4 gürültü). Nihai görsel = taban × (1 − m) + düzenlenmiş × m; `m` maskenin içinde
   birkaç piksel (payın yarısı, en çok 6 px) yumuşatılır, maskenin dışında 0'dır: maske dışındaki
   her piksel tabanın kendisidir. Düzenlenmiş görsel tabanın boyutuna getirilir; çıktı tabanın
   biçiminde kalır (JPEG → JPEG q95 4:4:4, PNG → PNG).
4. **Karar**: bindirilmiş görsel aynı kontrollerden geçer (Vision geometrisi, bölge, yapay zekâ
   kontrolü). `pickBest` ölçütüyle denemeden iyiyse o denemenin sonucu ve kaydı onunla değişir;
   değilse deneme olduğu gibi kalır ve eski yol sürer (o deneme için ikinci onarım yok). Onarım deneme
   hakkından düşmez ama bütçeden düşer: bütçe reddi onarımı sessizce atlar; API hatası ya da içerik
   reddi işi düşürmez (uyarı loglanır).
5. **Rapor**: deneme kaydında `labelRepaired: true` (contract `ApprovalAttempt`, isteğe bağlı alan);
   deneme satırı "Deneme 1: etiket maskeyle düzeltildi, geçti → seçildi", tek denemede özet
   "Etiket maskeyle düzeltildi (yalnız ürün bölgesi yeniden çizildi)." ve sohbet mesajında "(etiket
   maskeyle düzeltildi)". İlerleme: "Etiket düzeltiliyor".
6. **Kapatma**: `STUDIO_IMAGE_LABEL_REPAIR=0` (varsayılan `1`).

Maliyet: bir onarım ≈ bir deneme (2K çıktı ≈ 0,05 $ + girdi görselleri 5 × 1.120 token ≈ 0,008 $) +
kontrol. İzin kartındaki "en çok N deneme" tutarı onarımları saymıyor; aylık bütçe yine sınırlar.
Doğrulanamayan: ücretli deneme yapılmadı. Referans fotoğrafların `edit` isteğindeki yeri (taban ve
maskeden sonra, metinden önce) gerçek API'de denenmedi; onarımın etiketi gerçekten düzeltip
düzeltmediği ve sınırda iz bırakıp bırakmadığı ancak gerçek üretimde görülür.

## Bölge şablonu (2026-12-06; ürün postu, Wecra)

Ürünlü yeni bir **post** (carousel, story ve Reels değil) Wecra motorunda artık tasarım döngüsüne
girmez: Burak'ın Figma iskeleti (1080×1440) kodla, her seferinde aynı kurulur; model yalnızca içeriği
yazar. Koşul `usesPostTemplate` (`apps/worker/src/generate/wecra/post-template.ts`): `engine: wecra`,
`imageSlot: ai_generate`, ürün var, `baseVersion` ve hazır şablon yok, tür `post`; sahibin istediği
cihaz çerçevesi varsa ve Mac uygulaması tuval oturumu (`canvas.session`) sunmuyorsa eski yol sürer.
Sohbet `generate_post`, plan üretimi, toplu üretim ve Mac'teki "Yeniden üret" hepsi aynı
`content.generate` işine düştüğü için yönlendirme tek yerde, Wecra motorundadır. Wecra uygulaması,
hesabı ya da sunucusu gerekmez; Claude CLI de gerekmez (içerik planı Claude yoksa Gemini'yle gelir).

1. **Şablon değerleri** (`packages/contract/src/post-layout.ts`): `DEFAULT_POST_LAYOUT` Figma
   değerleridir; marka kiti isteğe bağlı `postLayout` (`PostLayoutTemplate`, her alan isteğe bağlı)
   taşır ve `resolvePostLayout` onu varsayılanların üstüne yazar. Kitte `postLayout` verilmeyen bir
   kayıt onu korur, `null` kaldırır. Katmanlar alttan üste: `Picture` (tam kare, ölçek/kaydırma yok),
   `Fade` (dikey doğrusal geçiş; koyu: 0 siyah α1 → 0.33 α0 → 0.82 α0 → 1 siyah α1; açık: 0 beyaz α1
   → 0.38 beyaz α0 → 0.82 siyah α0 → 1 siyah α0.9; üst geçişin ucu metin bloğunun gerçek altını
   izler; üstte bir şey yoksa üst geçiş, logo yoksa alt geçiş yok, ikisi de yoksa katman yok),
   metinler (markanın görüntü fontu, x60 w960 ortalı; açık temada #000, koyuda #FFF), `Footer`
   (x59 y1309 961×65, kırpmaz; sol marka yüksekliği 64, orta üretici 65, sağ partner 65). Logo
   yuvaları (`postFooterLogoBoxes`): yükseklik yuvanınki, genişlik şeridin üçte biri (24 px
   aralıkla), sol yuva sola, sağ yuva sağa, orta yuva (ya da tek logo) ortaya yaslı. Figma'daki
   genişlikler örnek logolarındı: farklı orandaki logo yüksekliği korur, genişliği oranından alır
   (üst sınır üçte bir; sığmazsa yükseklik küçülür). Logo katmanları `image: {assetId, scaleMode:
   "FIT", fitLayer: "left" | "center" | "right"}` ile kurulur: Mac'teki tuval yürütücüsü
   (`canvas-runner/operations.ts`) logoyu kendi oranıyla kutuya sığdırır (`fitLogoBox`) ve katmanı
   logonun boyutuna getirir — SVG'nin vektörleri o boyutta çizilir (kök `width`/`height`, viewBox
   korunur ya da eklenir; çerçeve kırpmaz), raster logonun boyutu dosya başlığından okunur. Bir SVG
   create_nodes'a `width`/`height` ile verildiğinde vektörleri her zaman o boyutta çizilir (eskiden
   dosyanın kendi boyutunda kalıp çerçevesince kesiliyordu: ilk gerçek denemede Partner Agro
   283.82×93.15, Corteva 449.29×89.95).
   Düzenler: **ürün** (`Product name` Bold 92 büyük harf y150, `Product type` Medium 48 y282),
   **kampanya** (`Product names` Medium 48 y66, `Headline` Bold 92 büyük harf 1–2 satır y144,
   `Subline` Medium 48 altında), **metinsiz** (metin yok; isteğe bağlı ortalı marka logosu y92,
   yüksekliği 104, en çok karenin yarısı genişliğinde, aynı sığdırmayla: `postTopLogoBox`).
2. **İçerik planı** (tek yapılandırılmış model cevabı, `contentPlanPrompt` + markanın ses/olgu
   blokları + ürünün kapak fotoğrafları): düzen, metinler, alt şerit logoları (kitteki logolardan),
   tema (açık/koyu), sahne (İngilizce 2–4 cümle), açıklama ve etiketler. `readContentPlan` cevabı
   denetler: metinler karakter sınırına kelime ortasından bölmeden kesilir, büyük harf Türkçe
   kurallarıyla, bilinmeyen logo düşer, aynı logo (ya da aynı logonun iki sürümü) iki kez
   kullanılmaz, alt şeritte aynı ailenin koyu zemin sürümü seçilir, başlıksız kampanya ürün düzenine,
   adsız ürün düzeni metinsize döner. Plan işin defterine yazılır
   (`stateDir/post-template/<jobId>.json`): yeniden denemede ikinci model çağrısı yok.
   **Alt şerit sırası kodla** (`orderFooterLogos`, 2026-12-06): plan yalnızca hangi logoların
   olacağını seçer; sıra planın yazdığı sıra değildir. Kitin sabit yuvaları (`postLayout.footer
   .slots[].assetId`) her zaman yerindedir; solda markanın kendi logosu (ailesi marka adı olan logo;
   plan yazmasa da konur); planın seçtiği öteki logolar kitteki sıraya göre (aynı logonun beyaz/siyah
   sürümleri tek sıra) önce ortaya, sonra sağa. Partner Agro kitinin bugünkü sırasıyla sonuç her
   postta "Partner Agro | Corteva Biologicals | Corteva Agriscience"dir; başka sıra isteniyorsa kitteki
   logo sırası değiştirilir ya da yuvalar `postLayout`ta sabitlenir. Plan marka logosundan başka logo
   seçmezse (kitte başka şirket logosu varken) iş çıktısı uyarır ve yuvaları kitte sabitlemeyi önerir;
   kod kendiliğinden logo eklemez (sahibin "yalnızca şu logolar" isteği bozulmasın).
   **Profil karesi kullanılmaz** (`isProfileLogo`): etiketi "profil / kare / avatar / ikon" diyen ya
   da kare (oran 0,8–1,25) raster logo, aynı ailenin yatay sürümü varken ne üst logoda ne alt şeritte
   seçilir (`logoFor`; aynı zemin için SVG sürüm rasterden önce gelir). Kök neden (5. post): plan
   metinsiz düzenin üst logosuna Partner Agro'nun "profil (kare)" PNG'sini (1:1, %93 beyaz)
   yazmıştı; 540×104 yuvaya FIT ile 104×104 kare olarak sığdı, içindeki logo ~50 px kaldı. Sığdırma
   doğruydu; yanlış olan dosya seçimiydi. Kitte başka sürüm yoksa kare kalır ve çıktı uyarır; JPEG
   logo (şeffaf olamaz) da uyarılır. Logonun zemini kodla silinmez. Kit tabanlı bağlamda logonun
   oranı varlık analizinden (`analysis.aspectRatio`) belirteçlere (`aspect`) taşınır.
   Sahne kuralı (sahibin): metin ve logo bantları boş ya da beyaz alan değildir, sahne orada da sürer
   (bulanık sera, bitkiler, zemin). Plan istemi sahnede yalnızca mekânı, ışığı, atmosferi ve ürünün
   durduğu zemini (doğrudan toprak, sera zemini, çim, tezgâh; en fazla zeminle aynı hizada ince düz
   taş plaka) ister; kasa, palet, sandık, kutu, kütük, iri taş, kaide, raf, tabure, masa yasaktır
   (kit notu ya da brief anlatsa da). Gerçek üretimde (6 post) sohbet ajanı 3'ünde "alçak ahşap bir
   kasa/palet", ötekilerde "alçak düz bir taş" yazmıştı; kaide ürünün tabanını kutusunun altından
   %7–9 yukarı itti. Kaynaklardan biri Partner Agro kit notudur ("bir taş veya ahşap kasa üzerinde
   durur"): şablon yolunda not marka bloğuyla plan modeline gider. Güvence kodda
   (`groundedScene`): planın sahnesi, `imageBrief`'in ortam ipucu (`settingHint`) ve izin kartının
   sahnesi (`slotImage.prompt`) görsel işine gitmeden önce yükseltici kaide ifadelerinden arındırılır
   ("on a low wooden crate" → "directly on the ground", "alçak ahşap bir kasanın üstünde" → "doğrudan
   zeminde"; Türkçe ekleriyle: kasanın, paletin, sandığın, kütüğün, kasalarda …); taş plaka, taş
   zemin, toprak, tezgâh ve olumsuz cümleler ("never on a crate", "kasanın üstünde değil") kalır.
   Boş/beyaz/parlak alan, ürünün kadrajdaki yeri ve boyutu istenmez (onu `zone` belirler).
   Brief'teki düzen tarifleri yok sayılır; `imageBrief` plana yalnızca ortam ipucu olarak girer
   (`settingHint`: konum ve boş alan cümleleri atılır). Tema "açık tonlu / koyu tonlu sahne"dir.
   Alt şerit her zaman koyudur: kitte bir logonun koyu zemin sürümü yoksa (üst logo için temanın
   zemini) iş çıktısı `warnings` ve `rationale`'da ("Uyarı: …") bunu söyler; logo kodla
   renklendirilmez ya da ters çevrilmez.
3. **Tuvalde kurulum** (tuval oturumu: `open` → tek `create_nodes` → `check` → `update_nodes` …
   → `commit`): `Picture` boş (gri) kurulur. Metinler Wecra'nın gerçek satırlarına göre sığdırılır
   (`fitPostTexts`): stilin satır sınırını aşan metin %10 küçültülür (en küçük boyuta kadar), sonra
   son kelimesi atılır. **Öksüz kelime** (2026-12-06; önceki üretimde alt başlığın son satırında tek
   "%1,5" kalmıştı): Mac'teki `check` her çok satırlı metnin son satırını ve satır genişliklerini
   verir (`review.ts` `lineFacts`: `lastLine`, `lineWidths`); son satırda tek kısa kelime kalırsa
   (`hasOrphan`, tuval denetiminin `widow` kuralı) metin kutusu sütunda ortalı kalarak daraltılır —
   önce satırların ortalama genişliği +%10, sonra deneme başına %8, sütunun yarısından dar değil, en
   çok 4 deneme; satır sınırı aşılırsa sütuna doğru yarı yarıya geri genişler, denemeler bitince
   sütun genişliğine döner. Çıktıdaki `fitted` notu daraltmayı söyler. Hepsi sığınca gerçek
   yükseklikleriyle üstten dizilir (en çok 14 tur). `Fade`
   bloğun gerçek altına göre güncellenir. Kayıt notu: "Ürün postu şablonuyla kuruldu (…)".
4. **Dinamik bölge** (`postImageZone`): ürün kutusunun üstü = üstteki en alt katmanın altı +
   `gapTop` (120), altı = logo şeridinin üstü − `gapBottom` (61), yanlar 60 px içeride; üstte bir şey
   yoksa üst kenardan 60, logo yoksa alt kenara 60; ürüne en az çeyrek kare kalır. Başvuru: iki
   satırlık ürün düzeninde kutu y460–1248. Bölge kutuları gerçek katman sınırlarından ölçülür;
   `overlays` = metin bandı (`text`) + logo şeridi (`logo`), tam genişlik.
5. **Görsel işi**: mevcut yuva hattı (`queueSlotImageJobs`, tek izin kartı, defterle tek iş) şablonun
   `Picture` katmanı için `zone`, `aspectRatio: "3:4"`, planın sahnesi ve tonuyla ("Ton: açık tonlu, aydınlık bir
   sahne." / "Ton: koyu tonlu, derin bir sahne.") açılır (plan sahne yazmadıysa `imageBrief`'in
   ortam ipucu); onaylanınca `place_image` (FILL) `Picture`'a yerleştirir. Yeniden
   denenen bir iş kayıtlı sürümü yeniden kurmaz; `Picture` boşsa bölgeyi sürümün katmanlarından okur.
6. **Tema düzeltmesi** (`apps/desktop/src/renderer/features/canvas-runner/post-theme.ts`): Mac'teki
   tuval yürütücüsü `Picture`'a bir `place_image` uyguladığında görselin metin bloğunun arkasındaki
   bandının parlaklığını ölçer (60×80 örnek). Açık planlanan post koyu bantta (< 0.18) koyuya, koyu
   planlanan post parlak bantta (≥ 0.45) açığa döner: metin rengi ve `Fade`'in üst rengi aynı
   sürümde, aynı `canvas.apply` içinde bir `update_nodes` ile çevrilir (işin sonuçlarında Türkçe
   özetle). Şablon katmanı olmayan postlara dokunulmaz.
   **Kit değerleri** (2026-12-07): dönüş yalnızca gerektiğinde marka kitini okur
   (`GET /api/brands/{id}/kit`) ve `resolvePostLayout` ile worker'ın kurduğu değerleri kullanır:
   metinler kitin o tema için metin rengini (`postLayout.textColor`; ör. açık zeminde lacivert, koyu
   zeminde krem), `Fade`'in üstü kitin geçiş rengini alır. Kit rengi temanın geçiş rengi üzerinde
   okunmuyorsa (kontrast < 3:1, `MIN_TEXT_CONTRAST`; ölçü `@studio/design-kit/lint`
   `contrastRatio`) metinler siyah / beyaz yapılır ve sonuçta "Uyarı: … okunmuyor" yazar. Kit
   rengi yoksa ya da kit okunamazsa davranış eskisi gibidir (siyah / beyaz).
   **Metinsiz düzen ve üst logo**: metin yoksa ölçülen bant üst `Logo`nun bandıdır, planlanan tema
   `Fade`'in üst renginden okunur. Tema dönünce üst logo aynı logonun karşı zemin sürümüne
   değiştirilir (`logoFor`; logo ailesi, profil karesi ve SVG önceliği kuralları worker'la aynı:
   `packages/contract/src/post-layout.ts`'e taşındı, worker oradan alır). Şu anki logo raster ise
   resminin anahtarından (dosyanın SHA-1'i), SVG ise (vektör katmanları) oranından ve planlanan
   tema için seçilecek sürüm olmasından tanınır. Yeni logo aynı yuvada (`postTopLogoBox`), aynı
   sığdırmayla (`image.fitLayer: "center"`, FIT) kurulur, eskisinin katman sırasına konur, eskisi
   silinir. Kitte karşı sürüm yoksa, logo tanınamazsa ya da etiketi aileyi söylemiyorsa logo kalır
   ve sonuçta "Uyarı: üst logo … kaldı" yazar. Alt şerit logolarına dokunulmaz (alt geçiş her iki
   temada siyah).
   **iPhone**: Mac'te tuval yürütücüsü bağlı değilken hub `canvas.apply` işini telefonun tuval
   worker'ına verir (`apps/apple/WecraWeb/src/jobs.ts`, masaüstünün aynı `runCanvasJob`'u). Önceden
   oraya görsel çözücü verilmediği için tema hiç çevrilmiyordu; artık Mac sayfasının çözücüsü
   (`browserDecodeImage`, OffscreenCanvas) verilir ve dönüş iki yerde aynı kodla çalışır.
7. **Kit notuyla çatışma**: kitteki "Ürün postu düzeni" notu şablon yolunda tasarım talimatına
   eklenmez; şablon kazanır (not HTML/SVG/kod motorlarında ve eski Wecra yolunda geçerli kalır).
8. **Sohbet tarafı**: sohbet istemi (kural 9) ve `agent/skills/urun-postu` ajanın brief'e yalnızca
   içerik yazmasını (ürün, metin önerisi, sahnenin ortamı), düzen/konum/boş alan/kit notu
   yazmamasını, şablonla kurulan postun katmanlarını yeniden kurmamasını ister. İzin kartı şablon
   yolunda görselin gerçek oranını (3:4) gösterir; karar tek yerde verilir (`goesToPostTemplate`:
   işçinin `usesPostTemplate` kararı + sahibin istediği cihaz çerçevesi) ve `generate_post`, plan
   öğesi (`generate_post` + `planItemId`) ve `accept_and_generate_plan` aynı yardımcıyı kullanır.
   Plan yolunda motor API'nin seçtiği gibidir (istenen, yoksa markanın varsayılanı, yoksa Wecra);
   karışık planda kart her oranı sayısıyla yazar ("3:4 ×2, 4:5 ×1"). Varsayılan sahne tarifi
   (`PRODUCT_SCENE_IMAGE_BRIEF`) boş alan istemez.

Sınırlar: tema düzeltmesi yalnızca `canvas.apply` ile yerleşen görselde çalışır; Mac'te ya da
iPhone'da tuvalde elle yerleştirilen görselde çalışmaz. Kit tabanlı logo listesinde logonun oranı
dosyadan okunur (worker varlık analizini kullanır); onaylı profilin logo adları değil kitin
etiketleri kullanılır.

## Katmanlara ayırma (`image.layers`, 2026-12-10, arka uç)

Markanın medyasındaki bir görsel Nano Banana 3 ile 3–6 tam tuval katmana ayrılır ve her katman
markanın medyasına ayrı bir görsel olarak eklenir. İş hiçbir posta dokunmaz; katmanları tuvale
Wecra editörü kendisi yerleştirir (ayrı iş). Modelin davranışı: `docs/NB3-API-NOTLARI.md` §4.

1. **İş**: `POST /api/jobs {type: "image.layers", brandId, contentId?, payload}`. Payload
   (`ImageLayersPayload`): `sourceAssetId` (zorunlu), `contentId` (isteğe bağlı, yalnız kayıt
   için; işin kendi `contentId`'si de verilirse sohbetin görev listesinde postun "Katmanlar"
   aşaması görünür),
   `imageSize` (`"1K"` varsayılan, `"2K"`), `model` (varsayılan `DEFAULT_IMAGE_MODEL`). Görsel
   şeridinde çalışır (`image`, beklemeden başlar), ücretlidir (`PAID_JOB_TYPES`: marka tavanı ve
   "Bütçe dolunca dur" yeni işi 409 ile reddeder), "Yeniden dene" ile yeniden kuyruğa alınabilir,
   MCP'de `confirm: true` ister. API, kaynağın işin markasına ait, çöpte olmayan bir `image` /
   `logo` asset'i olduğunu ücret ödenmeden denetler (başka markanınki ya da olmayan 404, görsel
   olmayan 400).
2. **Worker** (`apps/worker/src/image/layers.ts`): kaynak indirilir, EXIF'e göre dik çevrilir,
   uzun kenarı 2048 px'i geçiyorsa küçültülür. Kaynağın oranı modelin oranlarından birine %1 içinde
   uyuyorsa (`sourceAspectRatio`) o oran istenir, uymuyorsa oran gönderilmez (başka oranda katman
   kaynağın üstüne oturmaz). Tek ücretli çağrı `gemini-image.ts` `layers` (PNG çıktı, en az 300 sn
   zaman sınırı; ölçülen 50–71 sn). İstem `IMAGE_LAYERS_PROMPT`: doğrulanmış "full-canvas registered
   layers" kalıbı, katmanları model seçer; katman 1 opak arka plan (öğeler çıkarılmış, boşluk
   doldurulmuş), sonrakiler şeffaf zeminde birer öğe, aynı yer ve boyutta; hiçbir şey eklenmez,
   değiştirilmez, yazı / logo / etiket olduğu gibi kalır. Model `STUDIO_GEMINI_IMAGE_MODEL`'i
   izlemez: katmanlama yalnız NB3'te doğrulandı.
3. **Asset'ler**: her katman tek dosya, `kind: image`, `source: generated`, adı
   "<kaynak adı> · katman N" (N 1'den başlar, 1 = arka plan). Küçük resim ya da kopya yok.
   2'den az katman Türkçe hatayla biter ("yalnızca 1 katman döndü"), 16'dan fazlası kesilir.
4. **Sonuç** (`ImageLayersOutput`): `{layers: [{assetId, index, width, height, mimeType}], model,
   sourceAssetId, sourceWidth, sourceHeight, reusedGeneration?, notes?}`; `index` 0 alttaki
   (arka plan). Kaynaktan farklı oranda bir katman olursa `notes` bunu söyler.
5. **Yeniden deneme**: ücretli yanıt çağrının hemen ardından işin klasörüne yazılır
   (`image-results/<iş>/layers.json` + görseller), her yüklenen katman da yüklemenin hemen ardından
   `uploaded.json`'a. Aynı iş yeniden çalışırsa (worker yeniden başladı, yükleme 5xx) Gemini'ye
   yeniden ödeme yapılmaz ve yüklenmiş katman yeniden yüklenmez. Klasör iş bitince (başarı ya da
   kalıcı hata) silinir.
6. **Tahmini tutar** (`estimateImageLayersUsd(model, imageSize)`, contract): 1 girdi görseli + istem
   ve 4 çıktı görseli; NB3 1K ≈ 0,137 $, 2K ≈ 0,204 $. Worker çağrıdan önce bütçeden aynı tutarı
   ayırır (test bunu eşitler); kaydedilen tutar gerçek kullanımdır (düşünce token'ları dahil,
   ölçülen 0,116–0,133 $).
7. **Sohbet**: görev listesinde postun aşaması "Katmanlar" (`turn-tasks.ts`). Sohbet aracı yok.

Doğrulanmayanlar: 2K katmanlar (gerçek API'de yalnız 1K denendi); oranı listede olmayan bir
kaynakta modelin oranı koruyup korumadığı; katman sayısının istemle 3–6 arasında kalıp kalmadığı
(denemelerde istem katmanları tek tek adlandırıyordu, burada model seçiyor).

## Alanı düzelt (`image.edit`) ve düzenleyicinin yapay zekâ araçları (2026-12-10)

Wecra düzenleyicisinin bütün yapay zekâ görsel araçları Studio'da Mac'teki worker'la (Gemini,
`gemini-nano-banana-3`) çalışır (2026-12-11'den beri): "Katmanlara ayır" (`split-layers`)
`image.layers` işi, ötekilerin hepsi bir `mode` ile `image.edit` işi olur (aşağıdaki tablo).
Modelin maskeli düzenlemedeki davranışı: `docs/NB3-API-NOTLARI.md` §3.

| Wecra aracı (eylem)                     | `image.edit` `mode`                                                    | İstek (NB3, `generateContent`)                                                                                                                                                                                                          | Sonuç                                                                              |
| --------------------------------------- | ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Alanı düzelt (`edit-area`)              | `area` (varsayılan)                                                    | BASE_IMAGE + MASK + referanslar + istem, PNG                                                                                                                                                                                            | görselin boyutu; Wecra kement içini alır                                           |
| Sil (`erase-object`)                    | `erase`                                                                | BASE_IMAGE + MASK + sabit "sil ve çevresinden doldur" istemi, PNG                                                                                                                                                                       | her zaman composite: maske dışı bayt bayt aynı                                     |
| Arka planı kaldır (`remove-background`) | `remove-background`                                                    | düz görsel parçası + istem, `imageConfig.background: "TRANSPARENT"` (PNG biçimi istenmez: doğrulanan istek böyle)                                                                                                                       | RGBA PNG, görselin boyutu                                                          |
| Ayır (`isolate-object`)                 | `remove-background` (kement kırpıntısı) + ardından `erase` (arka plan) | iki iş                                                                                                                                                                                                                                  | Wecra yanıtın yalnız alfasını kement içinde kırpıntının kendi piksellerine uygular |
| Çözünürlüğü artır (`boost-resolution`)  | `upscale`                                                              | tek görsel parçası, metin YOK, `imageConfig.task: "UPSCALE"` + `imageSize` (2K; Wecra'nın hedefi 2048 px'i aşarsa 4K)                                                                                                                   | yanıtın kendi boyutu (NB3 tam ×2); Wecra kendi hedef boyutuna esnetir              |
| Genişlet (`expand-image`)               | `expand`                                                               | büyütülmüş tuval (yeni alan görselin kenar renkleriyle yayılarak doldurulur, `smearFill`; gri değil: NB3 griyi stüdyo fonu diye sürdürüyordu, iş 01a26322) + MASK (yeni alan) + istem ("çevredeki sahnenin devamı", düz fon değil), PNG | sert maskeyle composite: özgün bölge bayt bayt aynı                                |
| İstemle düzenle (`edit-image`)          | `edit`                                                                 | düz görsel parçası + referans + istem, PNG                                                                                                                                                                                              | görselin boyutu                                                                    |
| Görsel yap (`make-image`)               | `generate`                                                             | referanslar + istem, `aspectRatio` (Wecra'nın istediği, yoksa boyutuna en yakın NB3 oranı, `nearestImageAspect`), uzun kenar ≥ 1448 ise 2K                                                                                              | yanıtın kendi boyutu; ürün doğrulaması YOK (editör aracı)                          |
| Katmanlara ayır (`split-layers`)        | — (`image.layers`)                                                     | aşağıda                                                                                                                                                                                                                                 | katmanlar alttan üste                                                              |

Neden yeni iş tipi değil: yükleme, izleme, iptal, geçici dosya temizliği, bütçe / ücretli iş
listeleri (`PAID_JOB_TYPES`, worker `AI_JOB_TYPES`, MCP `DANGEROUS_JOB_TYPES`), API'nin ücret öncesi
asset denetimi, yeniden denemede ikinci ödeme olmaması ve sonucun biçimi (`ImageEditOutput`)
hepsinde aynı; tek fark modele giden parçalar. Bir `mode` alanı bunları tek yerde tutar.
Wecra tarafı (DesignerV2 `docs/ai.md` §4.1, `docs/studio.md` §10): köprü `supportsImage(action)`
ile her eyleme "evet" der; Wecra bunu görünce yerel modelleri (ISNet, Swin2SR, LaMa) atlayıp
köprüye gelir. Wecra tek başına (kendi uygulamasında) eskisi gibi yerel modellerle çalışır.

**Nesne seçimi** (2026-12-11, Wecra'nın Alan seç › [Kement | Nesne seçimi]): köprünün
`segmentObjects({image, size})` yöntemi. Görsel geçici dosya olarak yüklenir, ÜCRETSİZ
`image.segment` işi (hafif şerit, bütçe denetimi yok) Mac'teki studio-vision'ın `instance-masks`
komutunu (Apple Vision `VNGenerateForegroundInstanceMaskRequest`, nesne başına tam çözünürlük maske,
uzun kenarı en çok 1024 px gri PNG, beyaz = nesne, büyükten küçüğe en çok 16) çalıştırır; maskeler
iş çıktısında (`ImageSegmentOutput.objects[].mask`) döner, köprü onları Wecra'ya olduğu gibi verir.
Hiçbir şey saklanmaz; geçici girdiyi iş siler. Eski studio-vision (1.0.0) komutu bilmez: iş "eski
sürüm" hatasıyla biter (Studio'yu güncelleyin / `swift build -c release --package-path apps/vision-helper`).
Genişlet artık saydam pikselli görselleri reddetmez: Wecra saydam ve boş (çerçeve görselden büyük)
alanları da maskeye koyar, yalnız tam opak özgün pikselleri geri koyar.

1. **İş** `image.edit`: `POST /api/jobs {type: "image.edit", brandId, contentId?, payload}`.
   Payload (`ImageEditPayload`): `mode` (yoksa `area`), `baseAssetId`, `maskAssetId`, `prompt`
   (hangisinin gerektiği moda göre: `IMAGE_EDIT_MODE_NEEDS`; `area` için üçü de zorunlu, `generate`
   görsel almaz, `upscale` / `remove-background` istem ve maske almaz), `aspectRatio` (yalnız
   `generate`), `imageSize` (`"4K"` yalnız `upscale`);
   `maskMode` (`"white"` varsayılan: beyaz = değişecek, Gemini'nin MASK'i; `"alpha"`: şeffaf =
   değişecek, Wecra'nınki), `referenceAssetIds` (en çok 3), `imageSize` (`"1K"` / `"2K"`;
   verilmezse görselin uzun kenarı 1448 px'ten kısaysa 1K), `model`, `contentId`, `composite`,
   `temporary`; `approvalId` yalnız `area`. Görsel şeridi, ücretli (`PAID_JOB_TYPES`, bütçe 409), "Yeniden dene"ye açık, MCP'de
   `confirm: true`. API ücret ödenmeden görselin, maskenin ve referansların işin markasına ait,
   çöpte olmayan `image` / `logo` asset'leri olduğunu denetler (başkasınınki ya da olmayan 404,
   görsel olmayan 400); `generate`'te görsel, maskesiz modlarda maske denetimi atlanır.
2. **Worker** (`apps/worker/src/image/edit.ts`): görsel dik çevrilir, en çok 2048 px gönderilir;
   maske o boyuta getirilip beyaz = değişecek siyah-beyaz PNG'ye çevrilir (boş maske Türkçe hata,
   ücret yok). Tek ücretli çağrı `gemini-image.ts` `edit` (BASE_IMAGE + MASK + referanslar + istem,
   PNG çıktı). Yanıt görselin kendi piksel boyutuna getirilir. `composite: true` ise yalnız maskenin
   içi görselin üstüne konur (kenar içeride 2–8 px yumuşatılır, `featherInside`): maskenin dışı
   bayt bayt görselin kendisidir; yoksa bütün yanıt saklanır (Wecra kendi kementinin içini alır).
   Sonuç tek asset ("<görsel> · düzeltme.png", `source: generated`). Sonuç
   (`ImageEditOutput`): `{assetId, width, height, mimeType, model, baseAssetId?, composited?,
   reusedGeneration?}`. Ücretli yanıt işin klasöründe tutulur (`edit.json`), yüklenen sonuç
   `uploaded.json`'da: yeniden denemede ikinci ödeme ve ikinci yükleme yok. Öteki modlar aynı
   akışla (tablo); dosya adı moda göre ("· silme", "· arka plansız", "· büyütülmüş",
   "· genişletilmiş", "· düzenleme", "<istem> · AI görsel"), sonuçta `mode` (area dışında), anahtar
   hatası ve ilerleme satırı moda göre Türkçe (`IMAGE_EDIT_MODE_TEXT`). İstemci
   (`gemini-image.ts` `edit`) maskesiz de çalışır: görsel `referenceType`'sız düz parça olur.
3. **Tahmini tutar** (`estimateImageEditUsd(model, imageSize, at, references)`): 2 girdi görseli
   (+ referanslar) + istem + 1000 düşünce token'ı + 1 çıktı görseli; NB3 1K ≈ 0,045 $ (ölçülen
   0,044 $), 2K ≈ 0,062 $. Beşinci parametre `mode`: sil / genişlet alanla aynı (≈ 0,045 $);
   arka planı kaldır ve istemle düzenle tek girdi görseli (≈ 0,044 $); görsel yap girdi görselsiz
   (≈ 0,042 $); büyütme metinsiz, düşüncesiz, çıktı 2K (≈ 0,052 $) / 4K (≈ 0,115 $). Düzenleyicide
   her ücretli düğmenin yanında (`editorAiPriceLabel`): Alanı düzelt / Sil / Genişlet "≈ 0,045 $",
   Arka planı kaldır / İstemle düzenle "≈ 0,044 $", Görsel yap "≈ 0,042 $", Çözünürlüğü artır
   "≈ 0,052 $", Ayır (iki iş) "≈ 0,089 $", Katmanlara ayır "≈ 0,14 $". Onay sorulmaz.
4. **Bir görsel = tek dosya** (geçici dosyalar): düzenleyicinin gönderdiği görsel ve maske ile işin
   `temporary` sonuçları `source: generated` ve adı `gecici-` ile başlayan dosyalardır
   (`isTemporaryAsset`, `TEMPORARY_ASSET_PREFIX`). Bunlar markanın medyası sayılmaz: `GET
   /api/assets` hiçbir listede (Medya, arama, kütüphane, eşitleme) göstermez, görsel etiketlemeye
   girmez, tuval kaydı aynı baytlı bir geçici dosyayı yeniden kullanmaz, `DELETE /api/assets/{id}`
   çöpe değil doğrudan kalıcı siler. İş bittiğinde (başarı ya da kalıcı hata) geçici girdilerini
   worker siler (`image.edit` ve `image.layers`; kişinin kendi dosyasına asla dokunulmaz); sonuçları
   düzenleyici okur okumaz siler; iptalde, zaman aşımında ya da iş açılamazsa kendi yüklediklerini
   de o siler. Geride kalan (pencere kapandı, iş hiç çalışmadı) geçici dosyayı Hub'ın saatlik
   temizliği yüklemesinden 6 saat sonra (`TEMPORARY_ASSET_TTL_MS`) siler. Wecra yanıtı kendi
   belgesine yeniden kodlayarak alır; post kaydedilince resim bir kez saklanır (`tuval-gorseli`).
   Neden yeni bir `source` değeri ya da sütun değil: `assets.source` bir CHECK kısıtına bağlı
   (değiştirmek canlı veritabanında tabloyu yeniden kurmayı ister), yeni sütun da göç ve aynalama
   ister; ad ön eki göçsüz çalışır.
5. **Köprü** (`apps/desktop/src/renderer/features/post-editor/wecra/ai-bridge.ts`): Wecra
   `globalThis.designer?.ai ?? __designerAi` okur; Studio `__designerAi`'yi kurar
   (`installEditorAiBridge`), açık post düzenleyicisi markasını ve postunu bağlam olarak verir
   (`setEditorAiContext`, adapter.tsx). Bir çalıştırma: girdiler geçici dosya olarak yüklenir → iş
   açılır (`temporary: true`, `maskMode: "alpha"`) → 400 ms'de bir izlenir (ilerleme `status`
   olarak; en çok 5 dk, katmanlar 7 dk) → sonuç(lar) indirilip `image` olayı olarak gönderilir
   (katmanlar `index` sırasıyla, alttan üste) → `usage` → `done`; işin dosyaları hemen silinir.
   `cancel` işi iptal eder ve hemen `done {cancelled}` gönderir. Hatalar Türkçe ve Wecra'nın kendi
   İngilizce kodları dışında (`no-provider`, `unsupported`) gelir ki metin olduğu gibi görünsün;
   bütçe 409'u API'nin Türkçe cümlesiyle söylenir. Açık post yoksa okunur bir hata döner.
6. **Sohbet**: görev listesinde postun aşaması moda göre (`turn-tasks.ts`): "Düzeltme", "Silme",
   "Arka plan", "Büyütme", "Genişletme", "Düzenleme", "Görsel üretimi"; aynı turda birden çok mod
   "Görsel araçları". İşler listesinde ve sohbetteki iş adlarında (`notices.ts`
   `IMAGE_EDIT_MODE_LABELS`): "Alan düzeltme", "Alan silme", "Arka plan kaldırma", "Görsel
   büyütme", "Görsel genişletme", "Görsel düzenleme", "Düzenleyicide görsel üretimi"; ayrıca
   "Katmanlara ayırma".
7. **Sohbetteki görüntüleyicide "Alanı düzelt"** (Mac, `features/area-fix`): onay kartının görseli,
   tek başına istenmiş bir görsel ya da postun görseli büyütülünce alt çubukta "Alanı düzelt"
   çıkar (yalnız arkasında düzeltilebilir bir yapay zekâ görseli varsa). Görüntüleyici postun
   render'ını gösterse bile düzeltme ham görsele yapılır: onay isteğinin onaylı görseli ya da
   bekleyen adayı; post için her yuvanın en yeni (bekleyen / onaylı) isteği (`postFixChoices`,
   birden çoksa üstte küçük resimlerle seçilir). Fırça (boyut ayarlı, `[` `]`), silgi, geri al,
   temizle; maske görselin kendi piksel boyutunda üretilir (`mask.ts`, beyaz = değişecek). İş
   `image.edit` + `approvalId` + `composite: true` (maske geçici dosya; sonuç tek kalıcı asset),
   onay penceresi açmadan başlar, düğmenin yanında "≈ 0,045 $" (2K'da daha fazla). Sürerken
   işin `progressMessage`'ı ve "İptal"; hatalar Türkçe, bütçe 409'u API'nin cümlesiyle. Yükleme /
   izleme / iptal / temizlik düzenleyici köprüsüyle ortaktır (`lib/studio-image-job.ts`).
   **Sonucun yeri** (`approvalEditPlan`, contract approval.ts; worker `buildEditApprovalCreate`):
   sonuç her zaman aynı tür / post / yuva / ürün / sohbetle yeni bir onay isteği olur (sohbete
   kartıyla bir ileti düşer; `editedFromId` ilk isteğin saklı isteğini korur, "Yeniden üret" ilk
   üretimi çalıştırır). Bekleyen istek → yenisi bekler, eskisi `superseded` (eski kartta "Yeni
   görsele git": `regenerateJobId` = düzeltme işi). Posta yerleşmiş onaylı görsel → yenisi hemen
   onaylanır, `placeApproved` ile aynı yuvaya girer (canvas.apply / content.render): postun yeni
   sürümü, postun onayı düşer (arayüz bunu düğmeden önce söyler). Yuvasız onaylı görsel → yenisi
   onaylı. Onaylı ürün fotoğrafı iyileştirmesi → yenisi onay bekler (onaylanınca şimdiki fotoğrafın
   yerine geçer). API iş açılırken isteğin markayı, durumunu ve görselin o isteğin olduğunu
   denetler (404 / 409 / 400), ücret ödenmeden; worker da aynı denetimi yapar. İstek oluşamazsa
   sonuç dosyası silinir.

Studio'da çalışmayan: Wecra'nın metin eylemleri (katmanları yeniden adlandırma vb.) Wecra'nın
kendi İngilizce iletisiyle durur. Vektörleştir ve Bulanıklaştır yerelde, ücretsiz çalışır.

Doğrulanmayanlar: gerçek API'de `image.edit` (yalnız sahte Gemini'yle test edildi; maske denemesi
§3'teki elle yapılmış çağrıdır); 2K düzeltme; referanslı düzeltmede modelin referansı maskeye
yerleştirmesi. Yeni modlar da yalnız sahte Gemini'yle test edildi: girdi görselli şeffaf arka plan
(NB3 notlarındaki şeffaflık denemesi görselsiz bir üretimdi), 4K büyütme ve 2K'dan büyük girdinin
×2'si, maskeli silmede modelin nesneyi gerçekten kaldırması, griye düzlenmiş tuvalle genişletme,
maskesiz düz parçayla istemli düzenleme.
