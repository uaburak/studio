# Nano Banana 3 (`gemini-nano-banana-3`) API doğrulama notları — 2026-12-10

Bütün denemeler gerçek API çağrısı. Çözünürlük her yerde 1K (büyütmede çıktı 2K). Depoda hiçbir dosya değişmedi.
Anahtar, worker'ın `getGeminiApiKey()` env yolundan okundu: depo kökündeki `.env` → `GEMINI_API_KEY` (`settings.parentEnv.GEMINI_API_KEY`).
Kasa (Ayarlar → Yapay zekâ) anahtarı API veritabanında AES-GCM ile şifreli durduğu için kullanılmadı. Anahtar hiçbir dosyaya yazılmadı (kontrol edildi).

Ücretsiz model sorgusu (`GET /v1beta/models/gemini-nano-banana-3`): `supportedGenerationMethods: ["generateContent","countTokens","batchGenerateContent"]`, `inputTokenLimit: 131072` (2.1'de 65536), `outputTokenLimit: 65536`, `thinking: true`.

## 1. Özet

| Özellik                | generateContent                                                          | interactions                                                 | Not                                         |
| ---------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------ | ------------------------------------------- |
| Üretim (bugünkü gövde) | ÇALIŞIYOR, gövde değişmeden                                              | ÇALIŞIYOR                                                    | İki uçta da varsayılan çıktı **image/jpeg** |
| Maskeli düzenleme      | ÇALIŞIYOR (`imageMetadata.referenceType`)                                | ÇALIŞIYOR (`annotations[].reference_type`)                   | Maske dışı byte-byte aynı değil (bkz. §3)   |
| Katmanlara ayırma      | ÇALIŞIYOR (3 PNG)                                                        | ÇALIŞIYOR (3 PNG)                                            | 50–71 sn                                    |
| Şeffaf arka plan       | ÇALIŞIYOR (`imageConfig.background: "TRANSPARENT"`)                      | ÇALIŞIYOR (`response_format.background: "transparent"`)      | RGBA PNG                                    |
| Büyütme 1K→2K          | ÇALIŞIYOR (`imageConfig.task: "UPSCALE"`)                                | ÇALIŞIYOR (`generation_config.image_config.task: "upscale"`) | Tam 2 kat: 895x1120 → 1790x2240             |
| PNG çıktı isteme       | ÇALIŞIYOR: `generationConfig.responseFormat.image.mimeType: "IMAGE_PNG"` | ÇALIŞIYOR: `response_format.mime_type: "image/png"`          |                                             |

Bugünkü worker gövdesi NB3'te değişiklik yapmadan çalışıyor. `generateContent` yeterli; özelliklerin hiçbiri için `interactions` zorunlu değil.

## 2. Üretim

### generateContent (bugünkü gövde, model adı değişti) — 200, 9,4 sn

```json
POST https://generativelanguage.googleapis.com/v1beta/models/gemini-nano-banana-3:generateContent
x-goog-api-key: …   content-type: application/json
{"contents":[{"role":"user","parts":[{"text":"…"}]}],
 "generationConfig":{"responseModalities":["IMAGE"],"imageConfig":{"aspectRatio":"4:5","imageSize":"1K"}}}
```

- Görsel: `candidates[0].content.parts[i].inlineData.{mimeType,data}`. Parça anahtarları `inlineData` ve `thoughtSignature` (base64, ~1 MB).
- `modelVersion: "gemini-nano-banana-3"`, `finishReason: "STOP"`.
- Çıktı: **image/jpeg, 895x1120** (2.1'de aynı istem 928x1152 jpeg döndü, piksel ölçüleri farklı).
- `usageMetadata`: `promptTokenCount` 42, `candidatesTokenCount` 1120, `thoughtsTokenCount` 1004, `totalTokenCount` 2166 (= girdi + aday + düşünce), `promptTokensDetails[{modality,tokenCount}]`, `candidatesTokensDetails[{modality:"IMAGE",tokenCount:1120}]`, `serviceTier: "standard"`.

### interactions — 200, 10,1 sn

```json
POST https://generativelanguage.googleapis.com/v1beta/interactions
x-goog-api-key: …   Content-Type: application/json   Api-Revision: 2026-05-20
{"model":"gemini-nano-banana-3",
 "input":[{"type":"text","text":"…"}],
 "response_format":{"type":"image","aspect_ratio":"4:5","image_size":"1K"}}
```

- Yanıtın üst anahtarları: `id`, `status: "completed"`, `usage`, `created`, `updated`, `service_tier`, `steps`, `object: "interaction"`, `model`.
- `steps`: `[{type:"thought", signature:<~1 MB>}, {type:"model_output", content:[{type:"image", mime_type:"image/jpeg", data}]}]`.
- Görsel: `steps[].type=="model_output"` → `content[].type=="image"` → `data`, `mime_type`.
- `usage`: `total_tokens` 1978, `total_input_tokens` 42, `input_tokens_by_modality[{modality:"text",tokens}]`, `total_cached_tokens`, `total_output_tokens` 1120 (düşünce dahil değil), `output_tokens_by_modality[{modality:"image",tokens:1120}]`, `total_tool_use_tokens`, `total_thought_tokens` 816, `initial_input_tokens`.
- `store` gönderilmedi. Belgeye göre varsayılan `store=true`, yani etkileşim Google'da saklanıyor ve `id` dönüyor. Saklamamak için `store:false` gerekir (doğrulanmadı).
- `Api-Revision: 2026-05-20` gönderildi. "Interactions breaking changes" belgesine göre 8 Haziran 2026'dan beri bu başlık gerekmiyor. Başlıksız çağrı denenmedi, **doğrulanamadı**.

## 3. Maskeli düzenleme

Taban: §2'deki görsel (PNG'ye çevrildi, 895x1120). Maske: siyah PNG, ortada 296x296 beyaz kare (x 300, y 412). İstem: tabağa kırmızı elma koy.

### generateContent — 200, 12,3 sn

```json
{
  "contents": [
    {
      "role": "user",
      "parts": [
        {
          "inlineData": { "mimeType": "image/png", "data": "<taban>" },
          "imageMetadata": { "referenceType": "BASE_IMAGE" }
        },
        {
          "inlineData": { "mimeType": "image/png", "data": "<maske>" },
          "imageMetadata": { "referenceType": "MASK" }
        },
        { "text": "…" }
      ]
    }
  ],
  "generationConfig": { "responseModalities": ["IMAGE"], "imageConfig": { "imageSize": "1K" } }
}
```
Çıktı jpeg, 895x1120. Girdi token'ları: 2240 görsel (taban 1120 + maske 1120) ve 35 metin.

### interactions — 200, 14,6 sn

```json
{
  "model": "gemini-nano-banana-3",
  "input": [
    {
      "type": "image",
      "mime_type": "image/png",
      "data": "<taban>",
      "annotations": [{ "type": "image_metadata", "reference_type": "base_image" }]
    },
    {
      "type": "image",
      "mime_type": "image/png",
      "data": "<maske>",
      "annotations": [{ "type": "image_metadata", "reference_type": "mask" }]
    },
    { "type": "text", "text": "…" }
  ],
  "response_format": { "type": "image", "mime_type": "image/png", "image_size": "1K" }
}
```

### Maske dışı pikseller korunuyor mu? (en büyük kanal farkı)

|                                 | gc (JPEG çıktı)          | ia (PNG çıktı)           |
| ------------------------------- | ------------------------ | ------------------------ |
| Maske dışı birebir aynı         | %24,6                    | %53,4                    |
| Maske dışı fark ≤4              | %96,9                    | %97,1                    |
| Maske dışı fark >16             | %1,35                    | %1,13                    |
| Maskeye 0–8 px bantta fark >16  | %33,0                    | %31,1                    |
| Maskeye 8–32 px bantta fark >16 | %18,7                    | %16,6                    |
| Maskeden >32 px uzakta fark >16 | %0,36 (en büyük fark 47) | %0,22 (en büyük fark 37) |
| Maske içi fark >16              | %57,8                    | %55,0                    |

**Sonuç:** Maske geniş ölçüde uygulanıyor ama "sert" değil. Model elmanın gölgesini ve tabak kenarını maskenin dışına, kenardan yaklaşık 30 px kadar taşırdı (ısı haritası `04b-ia-mask-0-diffheat.png`). Ayrıca bütün kare yeniden kodlandığı için ±1–4'lük gürültü var. PNG çıktıda bile maske dışının ancak yarısı birebir aynı kalıyor. Maske dışının byte-byte korunması gerekiyorsa sonucu yerelde, yumuşatılmış maskeyle özgün görselin üstüne bindirmek gerekir.

## 4. Katmanlara ayırma

Kaynak: maskeli düzenlemenin sonucu (tabak + elma, 895x1120 PNG). İstemde 3 katman tek tek adlandırıldı (masa / tabak / elma), ilk 3 katman belgedeki tarife göre istendi.

### interactions — 200, **71,2 sn**

```json
{
  "model": "gemini-nano-banana-3",
  "input": [
    { "type": "image", "mime_type": "image/png", "data": "<kaynak>" },
    {
      "type": "text",
      "text": "Decompose this image into 3 separate full-canvas registered layers … (1) … (2) … (3) …"
    }
  ],
  "generation_config": { "thinking_level": "medium" },
  "response_format": {
    "type": "image",
    "aspect_ratio": "4:5",
    "mime_type": "image/png",
    "image_size": "1K"
  }
}
```

- `steps` sırası: `processing_call, processing_result` ×3, ardından `thought, model_output` ×3. Görseller 3 ayrı `model_output` adımında geliyor.
- 3 görsel z-sırasıyla geldi, hepsi **895x1120**, yani kaynakla aynı:
  - Katman 0: PNG, RGB, alfa yok (opak masa, tabak ve elma silinip doldurulmuş).
  - Katman 1 (tabak): RGBA. Pikselin %83,3'ü tam şeffaf, %0,37'si yarı şeffaf. Opak kutu x219–674, y331–790, kaynaktaki yeriyle aynı.
  - Katman 2 (elma): RGBA. Pikselin %96,4'ü tam şeffaf, %0,85'i yarı şeffaf. Opak kutu x354–538, y454–665.
- Katmanlar yeniden üst üste konunca kaynağa göre ortalama fark 5,9; piksellerin %8,7'sinde fark >16 (katman 0 baştan üretiliyor, gölgeler farklı).
- `usage`: `total_input_tokens` 1224 (görsel 1120 + metin 104), `total_output_tokens` 4207, `output_tokens_by_modality` yalnız görsel 3360 (3×1120), `total_thought_tokens` 3143. **847 çıktı token'ının türü belirtilmiyor**, maliyette metin fiyatından sayıldı.

### generateContent — 200, **50,5 sn**

```json
{
  "contents": [
    {
      "role": "user",
      "parts": [
        { "inlineData": { "mimeType": "image/png", "data": "<kaynak>" } },
        { "text": "…aynı istem…" }
      ]
    }
  ],
  "generationConfig": {
    "responseModalities": ["TEXT", "IMAGE"],
    "imageConfig": { "background": "AUTO", "aspectRatio": "4:5", "imageSize": "1K" },
    "responseFormat": { "image": { "mimeType": "IMAGE_PNG" } }
  }
}
```

- Parçalar sırasıyla: `{thoughtSignature, toolCall:{toolType:"MEDIA_PROCESSING", id}}`, `{thoughtSignature, toolResponse:{toolType:"MEDIA_PROCESSING", id}}`, ardından 3 × `{inlineData(image/png), thoughtSignature}`.
- Sonuç interactions'takiyle aynı yapıda: katman 0 opak PNG, katman 1 ve 2 RGBA (şeffaf oranları %83,4 ve %96,5), hepsi 895x1120.
- `usageMetadata`: `candidatesTokenCount` 3479 (görsel 3360 + 119 türü belirtilmemiş), `thoughtsTokenCount` 1665.
- `responseFormat.image.mimeType: "IMAGE_PNG"` kabul edildi ve katman 0 da PNG geldi. Belge bu alan olmadan katman 0'ın JPEG geleceğini söylüyor.
- **Dikkat:** Bugünkü `callImageModel` yalnız ilk `inlineData` parçasını alıyor. Katmanlar için bütün parçaları dolaşmak gerekir. Önlerinde `toolCall` ve `toolResponse` parçaları da var.

Yanıtlar çok büyük: katman yanıtının JSON'u imzalarla birlikte yaklaşık 20 MB.

## 5. Şeffaf arka plan (1:1, 1K, tek elma)

|                 | İstek                                                                                                                                 | Sonuç                                                                 |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| interactions    | `"response_format":{"type":"image","background":"transparent","aspect_ratio":"1:1","image_size":"1K"}`                                | 200, 12,1 sn. PNG RGBA 1024x1024; %61,0 tam şeffaf, %0,57 yarı şeffaf |
| generateContent | `"generationConfig":{"responseModalities":["IMAGE"],"imageConfig":{"background":"TRANSPARENT","aspectRatio":"1:1","imageSize":"1K"}}` | 200, 10,7 sn. PNG RGBA 1024x1024; %61,0 tam şeffaf, %0,66 yarı şeffaf |

İki uçta da `mime_type` vermeden PNG geldi. Kenarlar temiz (`sheet-transparent.png`). Maliyeti normal 1K görselle aynı.

## 6. Büyütme 1K → 2K (girdi: §2'deki 895x1120 jpeg)

|                 | Asgari istek                                                                                                                                                                                                                           | Sonuç                            |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| interactions    | `{"model":"gemini-nano-banana-3","input":[{"type":"image","mime_type":"image/jpeg","data":"…"}],"generation_config":{"image_config":{"task":"upscale"}},"response_format":{"type":"image","image_size":"2K","mime_type":"image/png"}}` | 200, 16,9 sn. **1790x2240** PNG  |
| generateContent | `{"contents":[{"role":"user","parts":[{"inlineData":{"mimeType":"image/jpeg","data":"…"}}]}],"generationConfig":{"responseModalities":["IMAGE"],"imageConfig":{"task":"UPSCALE","imageSize":"2K"}}}`                                   | 200, 11,8 sn. **1790x2240** JPEG |

- Kullanım sayaçları iki uçta da aynı: girdi **1 token (TEXT)**, çıktı 1680 görsel token'ı, düşünce 0.
- Belge "her girdi görseli 1.120 girdi token'ı" diyor, sayaç ise 1 gösteriyor. Sayaca göre maliyet **0,0504 $**; belgedeki hesapla 0,0504 + 0,00168 = 0,05208 $ olurdu. Hangisinin faturalandığı **doğrulanamadı** (konsol faturasına bakılmadı).
- Sonuç kaynağa sadık: 895x1120'ye geri küçültülünce ortalama fark 4,7, piksellerin %0,6'sında fark >16. Kenarlar belirgin şekilde netleşiyor (`sheet-upscale-crop.png`).
- Ret denemesi: büyütme isteğine metin eklenince **HTTP 400** döndü, 2,9 sn. Gövde `{"error":{"message":"Request contains an invalid argument.","code":"invalid_request"}}`, kullanım yok (ücretsiz).

## 7. Türkçe yazı (bugünkü generateContent gövdesi, 4:5, 1K, aynı istem)

İstem İngilizce, metinler tırnak içinde Türkçe: torba etiketinde "ÇİĞDEM GÜBRE" (marka), "Doğal Güç, Bereketli Hasat" (slogan), köşede "25 KG"; üstte başlık "İyi ki doğdun, Şükrü!". Tire işaretini istemde kullanmadım; marka ve slogan ayrı satırlar olarak istendi.

|                            | `tr-2.1.png` (928x1152)          | `tr-3.png` (895x1120)      |
| -------------------------- | -------------------------------- | -------------------------- |
| İyi ki doğdun, Şükrü!      | Doğru (İ noktalı, ğ, Ş, ü doğru) | Doğru, iki satıra bölünmüş |
| ÇİĞDEM GÜBRE               | Doğru (Ç, İ, Ğ, Ü doğru)         | Doğru (Ç, İ, Ğ, Ü doğru)   |
| Doğal Güç, Bereketli Hasat | Doğru                            | Doğru, iki satır           |
| 25 KG                      | Doğru                            | Doğru                      |

- Harf hatası: **ikisinde de yok.** Yakın kırpmalarla okundu: `zoom-tr-*.png`.
- **ı ve ö bu metinlerde geçmiyor, bu yüzden test edilmedi (doğrulanamadı).**
- NB3 etiket tasarımını daha zengin kurdu (başak, şerit grafikleri).
- Belgenin "en iyi performans" dil listesinde Türkçe yok; bu iki model için de geçerli.
- Maliyetler: 2.1 için 0,04668 $ (`candidatesTokenCount` 1499, bunun 1120'si görsel, **379'unun türü belirtilmiyor**), 3 için 0,04307 $.

## 8. Resmî fiyatlar

Kaynaklar: https://aistudio.google.com/docs/pricing#gemini-nano-banana-3 ve https://aistudio.google.com/docs/models/gemini-nano-banana-3#pricing (2026-12-10'da okundu).

| `gemini-nano-banana-3`       | Standard (1M token başına) | Batch (1M token başına) |
| ---------------------------- | -------------------------- | ----------------------- |
| Girdi (metin, görsel, video) | 1,50 $                     | 0,75 $                  |
| Çıktı: metin ve düşünce      | 7,50 $                     | 3,75 $                  |
| Çıktı: görsel                | 30,00 $                    | 15,00 $                 |
| 1K görsel (1120 tok)         | 0,0336 $                   | 0,0168 $                |
| 2K görsel (1680 tok)         | 0,0504 $                   | 0,0252 $                |
| 4K görsel (3780 tok)         | 0,113 $                    | 0,0567 $                |
| 8K görsel (11340 tok)        | 0,3402 $                   | 0,1701 $                |

- Ücretsiz katman yok. Flex, Priority ve context caching desteklenmiyor; Batch destekleniyor.
- Google Arama: ayda 5.000 istek ücretsiz (Gemini 3 ve sonrası ortak), sonrası 1.000 istek başına 14 $.
- Büyütmenin ayrı fiyatı yok. Belgeye göre girdi görseli başına 1120 girdi token'ı, çıktı ise gerçek çıktı katmanına göre ve istenen katmanla sınırlı. 1K→2K belgeye göre 0,05208 $, sayaca göre 0,0504 $. Batch'te yarı fiyat.
- SVG katmanları standart metin ve görsel çıktı fiyatından.
- `gemini-nano-banana-2.1` fiyatı aynı (1,50 / 7,50 / 30 $; 1K–4K). Tutarsızlık: görsel belgesindeki 2.1 tablosunda 4K = 2520 token, fiyat sayfasında 3780 token ve 0,113 $.
- Düşünce token'ları faturalanıyor (varsayılan seviye `medium`). Bir 1K üretimde 700–1300 düşünce token'ı ölçüldü, görsel başına yaklaşık 0,005–0,01 $ ek.

## 9. Denemelerin gerçek maliyeti

Kullanım sayaçları × resmî Standard fiyat. Konsol faturasıyla karşılaştırılmadı.

| Deneme                    | Uç  | Süre    | $            |
| ------------------------- | --- | ------- | ------------ |
| 02 üretim                 | gc  | 9,4 sn  | 0,04119      |
| 03 üretim                 | ia  | 10,1 sn | 0,03978      |
| 04a maske                 | gc  | 12,3 sn | 0,04430      |
| 04b maske                 | ia  | 14,6 sn | 0,04302      |
| 05 katmanlar              | ia  | 71,2 sn | 0,13256      |
| 05b katmanlar             | gc  | 50,5 sn | 0,11602      |
| 06a şeffaf                | ia  | 12,1 sn | 0,03940      |
| 06b şeffaf                | gc  | 10,7 sn | 0,03872      |
| 07a büyütme 2K            | ia  | 16,9 sn | 0,05040      |
| 07b büyütme 2K            | gc  | 11,8 sn | 0,05040      |
| 08 Türkçe 2.1             | gc  | 14,5 sn | 0,04668      |
| 08 Türkçe 3               | gc  | 10,8 sn | 0,04307      |
| 09a büyütme + metin (400) | ia  | 2,9 sn  | 0            |
| **Toplam**                |     |         | **0,6855 $** |

## 10. Beklenmeyenler ve dikkat edilecekler

1. Varsayılan çıktı **JPEG**: NB3 iki uçta da `image/jpeg` döndürüyor; aynı istemde 2.1 de jpeg döndü, yani bugünkü durum da bu. PNG için gc'de `generationConfig.responseFormat.image.mimeType: "IMAGE_PNG"`, ia'da `response_format.mime_type: "image/png"` kullanılmalı (ikisi de doğrulandı). Şeffaf istekler kendiliğinden PNG geliyor.
2. **Piksel ölçüleri değişti**: 4:5 1K'da 2.1 928x1152, NB3 895x1120. Worker'da sabit ölçü aranmadı ve bulunmadı (grep).
3. **Maske sert değil**: değişiklikler maske kenarından ~30 px dışarı taşıyor, maske dışında tam eşitlik yok (§3).
4. **Türü belirtilmeyen çıktı token'ları**: katmanlarda 847 (ia) ve 119 (gc), 2.1 üretiminde 379. `*_by_modality` / `candidatesTokensDetails` toplamı, toplam çıktıyı tutmuyor.
5. **Büyütmede girdi sayacı 1 token**: belgedeki 1120 görülmüyor (§6).
6. **Büyük yanıtlar**: `thoughtSignature` / `signature` alanları base64 olarak 1–4 MB. Tek görselli yanıt ~2 MB, katman yanıtı ~20 MB JSON.
7. **Katmanlarda araç parçaları**: gc'de `toolCall` / `toolResponse` (`MEDIA_PROCESSING`), ia'da `processing_call` / `processing_result` adımları geliyor. Görselleri toplamak için bütün parçalar dolaşılmalı.
8. **Hata biçimleri farklı**: ia `{"error":{"message","code":"invalid_request"}}`, gc'de worker kodunun beklediği `{"error":{"code","message","status"}}` biçimi geçerli (bu denemelerde gc hatası alınmadı). ia'nın mesajı genel: "Request contains an invalid argument."
9. **Süreler**: tek görsel 9–17 sn, katmanlar 50–71 sn. Belge katman ve 4K/8K işler için en az 300 sn istemci zaman aşımı öneriyor.
10. interactions etkileşimi varsayılan olarak saklıyor (`store=true`, belgeye göre).

## 11. Doğrulanamayanlar

- `Api-Revision` başlığı olmadan interactions çağrısı (belgeye göre gerekmiyor).
- `store:false`.
- `thinking_level` değerlerinin süre ve maliyete etkisi.
- SVG katmanlama.
- 2K, 4K ve 8K üretim.
- Konsoldaki gerçek fatura (büyütmede 1 ile 1120 girdi token'ı farkı).
- Türkçe ı ve ö harfleri.
- Maskesiz, düz "ikinci inlineData" ile maske denemesi (yapılmadı; belgedeki `imageMetadata` yolu doğrulandı).

## 12. Batch (yarı fiyat, Faz 5) — belgeden okundu, gerçek API'de denenmedi

Kaynak: https://aistudio.google.com/docs/batch-api (eski adres ai.google.dev/gemini-api/docs/batch-mode) ve https://aistudio.google.com/api-reference/batch-api, 2026-12-10. Hiçbir ücretli çağrı yapılmadı; aşağıdakilerin hepsi **belgeden**, gerçek yanıtla **doğrulanmadı**.

- **Gönderim**: `POST https://generativelanguage.googleapis.com/v1beta/models/<model>:batchGenerateContent`, başlık `x-goog-api-key`. Gövde: `{"batch":{"display_name":"…","input_config":{"requests":{"requests":[{"request":<GenerateContentRequest>,"metadata":{"key":"…"}}]}}}}`. `request` bugünkü `generateContent` gövdesiyle aynı (`contents`, `generationConfig` + `responseModalities`, `imageConfig`). Belgedeki görsel örneği tam olarak `gemini-nano-banana-3` ile; yani görsel modeli Batch'te destekleniyor (belgeye göre).
- **Sınır**: satır içi (inline) istekler toplam **20 MB**'ın altında olmalı; daha büyüğü için JSONL dosyası Files API ile yüklenip `input_config.file_name` verilir (dosya başına 2 GB). Worker yalnız inline kullanıyor, ~19 MB'ı aşan kalemleri normal yoldan üretiyor (referans görseller base64 olduğu için bir postta 1–3 görsel rahatça sığar).
- **Yanıt**: bir uzun işlem (operation); adı `batches/<id>` (`name`). Worker `name`, yoksa `metadata.name` alanını okuyor.
- **Durum**: `GET /v1beta/batches/<id>`. Belge iki ayrı ad kümesi gösteriyor: rehberde `JOB_STATE_PENDING / RUNNING / SUCCEEDED / FAILED / CANCELLED / EXPIRED`, API başvurusunda `BATCH_STATE_…`. Durum rehberde `metadata.state`, görsel örneğinde üst düzey `state` olarak okunuyor. Worker iki öneki de ve iki yeri de kabul ediyor (**doğrulanmadı**: gerçek yanıtta hangisi).
- **Sonuç (inline)**: `response.inlinedResponses.inlinedResponses[]` (API başvurusu) ya da `response.inlinedResponses[]` (rehberdeki betik). Her öğe `response` (GenerateContentResponse: görsel `inlineData`, `usageMetadata`) ya da `error` taşıyor; sıra girdi sırası. Öğede `metadata` (anahtar) da olabilir. Worker önce anahtarla, yoksa sırayla eşliyor; `metadata.output.inlinedResponses` yolunu da deniyor. Dosya sonucu (`responsesFile` / `dest.fileName`) gelirse `GET /download/v1beta/<file>:download?alt=media` ile JSONL olarak okunuyor (**doğrulanmadı**).
- **İptal**: `POST /v1beta/batches/<id>:cancel`. Silme `DELETE`.
- **Süre**: hedef 24 saat; 48 saatten uzun bekleyen ya da süren iş `EXPIRED` olur. Worker 50 saati aşan bekleyişte iptal edip normal yola düşüyor.
- **Fiyat**: aynı modelin standart fiyatının **%50**'si. `usageMetadata` normal yanıttaki gibi geliyor (belgeye göre); harcama kaydı bu sayılarla `GEMINI_BATCH_PRICE_FACTOR` (0,5) çarpanıyla yazılıyor (`pricingVersion` sonuna `+batch`). Konsoldaki gerçek faturanın yarı fiyat olduğu **doğrulanmadı**.
- **Doğrulanmayanlar**: durum alanının gerçek adı ve yeri, inline sonuçta `metadata.key`'in dönüp dönmediği, görsel modelinin Batch'te 2K `imageConfig`'i kabul edip etmediği, kotalar (eşzamanlı batch sayısı), görsel yanıtlarında `usageMetadata`'nın bulunup bulunmadığı.

## Dosyalar (hepsi bu klasörde)

- Betikler: `nb3.mjs`, `steps2.mjs`, `steps3.mjs`, `analyze-mask.mjs`, `recomp.mjs`, `upcheck.mjs`, `sheet.mjs`
- Ham istekler ve yanıtlar (base64 çıkarılmış, yerine uzunluk yazılmış): `NN-*.request.json`, `NN-*.response.json`
- Maliyet kaydı: `costs.jsonl`
- Görseller ve karşılaştırma panoları: `02-…` ile `08-…` arası dosyalar, `sheet-*.png`, `zoom-*.png`
- Belge kopyaları: `docs/`
