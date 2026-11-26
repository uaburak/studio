# Bulut worker'ı (Aşama 4) — dağıtım kılavuzu

**Durum (2026-11-26): dağıtılmadı.** Kod ve yapılandırma hazır, birim testleri geçiyor. İmaj hiç
derlenmedi (bu Mac'te Docker yok); ilk derleme aşağıdaki 2. adımda GitHub'da yapılır.

## Ne yapar

Mac kapalıyken işleri bulutta yapar: sohbet ve planlama (Gemini API anahtarıyla), HTML ve SVG
motorları, render (başsız Chromium), Reels (ffmpeg), istatistik ve yorum eşitleme. Wecra, Kod motoru,
Claude aboneliği ve Apple Vision isteyen işler Mac'i bekler (bugünkü gibi).

## Nasıl çalışır: yalnızca iş varken açık

```
iPhone → bulut API (Hub) ── iş kuyruğa girdi; bağlı hiçbir worker alamıyor, bulut worker'ı alabilir
                 │
                 └─ POST /wake (servis bağlantısı) → studio-cloud-worker (Worker + Durable Object)
                                                        └─ konteyneri başlatır
konteyner: worker Hub'a bağlanır → işleri alır → 5 dk işsiz kalınca kendisi kapanır → konteyner durur
```

- **Hub tarafı** (`apps/api/src/hub/cloud-wake.ts`): yeni iş açıldığında, bir worker ayrıldığında ya
  da bir işin kirası dolup kuyruğa döndüğünde bakar. Uyandırır yalnızca: bağlı (ve kapanmakta
  olmayan) hiçbir worker işi alamıyorsa **ve** bulut worker'ı alabiliyorsa (iş türü, son bağlantısında
  bildirdiği türlerde; gereksinimleri bulut özellikleriyle karşılanıyor). Bulut worker'ı zaten
  bağlıysa hiçbir şey yapmaz. Yeni işler için dakikada en fazla bir uyandırma. Servis bağlantısı yoksa
  (bugünkü durum) hiçbir şey yapmaz, veritabanına bile bakmaz.
- **Konteyner tarafı** (`src/host.ts`, `src/index.ts`): durmuşsa başlatır; çalışıyorsa açık tutar ve
  "kapanırken mi geldi" diye 15 sn arayla en fazla 8 kez bakar. Güvenlik sınırları: bir konteyner yeni
  uyandırma olmadan en fazla 3 saat yaşar (takılırsa); saatte en fazla 6, günde en fazla 48 başlatma
  (çökme döngüsü fatura çıkaramaz).
- **Worker tarafı** (`apps/worker/src/idle-exit.ts`): `STUDIO_IDLE_EXIT_S=300` ile, çalışan iş ve
  Hub'ın onaylamadığı sonuç yokken 5 dakika geçince işleri geri verip düzenli kapanır.

**Boş bir gün ≈ 0 istek:** zamanlanmış görev (cron) yok, yoklama yok, genel adres yok. Hub'daki
kontrol yalnızca yukarıdaki olaylarda çalışır.

## Neden Cloudflare Containers

- Aynı hesap, Workers Paid planı zaten açık; ayrı sunucu ve fatura yok.
- Yalnızca çalıştığı süre ücretlenir (10 ms dilimlerle), uyuyunca ücret durur.
  ([Fiyatlandırma](https://developers.cloudflare.com/containers/pricing/))
- `standard-1` örnek türü: 1/2 vCPU, 4 GiB bellek, 8 GB disk; Chromium + ffmpeg + Node için yeterli
  (`basic` 1 GiB ile Reels kareleri için dar).
  ([Sınırlar](https://developers.cloudflare.com/containers/platform-details/limits/))
- İmaj linux/amd64 olmalı ([Başlangıç](https://developers.cloudflare.com/containers/get-started/)).
- `@cloudflare/containers` paketi kullanımdan kaldırıldı; burada doğrudan Durable Object konteyner
  API'si (`ctx.container`: `start`, `setInactivityTimeout`, en fazla 6 saat) kullanılıyor.
  ([Konteyner API'si](https://developers.cloudflare.com/durable-objects/api/container/),
  [Geçiş kılavuzu](https://developers.cloudflare.com/containers/guides/migrate-to-durable-object-container-api/))
- Disk geçici: her başlatmada boş. Sonuç kutusu bu yüzden boşalmadan worker kapanmaz; medya önbelleği
  her oturumda yeniden iner (R2'den, ücretsiz çıkış).

## Gereken sırlar ve ayarlar

| Ad                                                             | Nerede                                         | Nasıl                                                                 |
| -------------------------------------------------------------- | ---------------------------------------------- | --------------------------------------------------------------------- |
| `STUDIO_WORKER_TOKEN`                                          | Sır (zorunlu)                                  | `wrangler secret put STUDIO_WORKER_TOKEN` (`swt_…` değeri)            |
| `ELEVENLABS_API_KEY`                                           | Sır (isteğe bağlı; Reels'te ücretli ses)       | `wrangler secret put ELEVENLABS_API_KEY`                              |
| `GEMINI_API_KEY`                                               | Sır (isteğe bağlı; yalnızca yedek)             | `wrangler secret put GEMINI_API_KEY`                                  |
| `STUDIO_API_URL`                                               | `wrangler.jsonc` → `vars`                      | `https://studio-api.burakkoc.net` (hazır)                             |
| `STUDIO_WORKER_ID`                                             | `vars`                                         | `cloud-1` (hazır)                                                     |
| `STUDIO_IDLE_EXIT_S`                                           | `vars`                                         | `300` (hazır; 180 daha ucuz, sohbet aralarında daha sık soğuk açılış) |
| `MAX_SESSION_MIN`, `MAX_STARTS_PER_HOUR`, `MAX_STARTS_PER_DAY` | `vars`                                         | 180 / 6 / 48 (hazır)                                                  |
| `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`                | GitHub depo sırları (yalnızca imaj itmek için) | GitHub → Settings → Secrets → Actions                                 |

Yapay zekâ anahtarları konteynere konmaz: worker Gemini / OpenAI anahtarını API'nin şifreli kasasından
okur (Ayarlar → Yapay zekâ). Sırlar yalnızca Cloudflare'de durur; bu depoya hiçbir değer yazılmaz.

## Dağıtım adımları (her biri senin onayınla; her adımın geri alması yanında)

Komutlar deponun kökünden. Hiçbir adım tek başına iş yönlendirmesini değiştirmez; bulut worker'ı ancak
6. adımdan sonra devreye girer.

1. **Bulut worker'ına ayrı anahtar üret.** Studio'da (bulut kipinde, sahip hesabıyla)
   `POST /api/workers/tokens` ile `cloud-1` adlı bir worker anahtarı üret; değeri bir yere not et
   (bir kez gösterilir).
   _Geri alma:_ anahtarı iptal et (`DELETE /api/workers/tokens/{id}`); bağlı soket 4004 ile kapanır.

2. **İmajı GitHub'da derle ve sına (itmeden).** GitHub → Actions → `cloud-worker-image` → Run workflow,
   `push` kapalı. Derler, Chromium'un Türkçe metni çizdiğini, ffmpeg'i, fontları, gsap'ı ve worker
   paketinin açıldığını sınar. Ücretsiz (GitHub'ın kendi dakikaları).
   _Geri alma:_ gerek yok; hiçbir şey saklanmaz.
   Önce dalın GitHub'a itilmesi gerekir (şu an push yok; bu ayrı bir onay).

3. **İmajı Cloudflare'in kayıt deposuna it.** Depo sırlarına `CLOUDFLARE_API_TOKEN` (Workers ve
   Containers düzenleme yetkili) ve `CLOUDFLARE_ACCOUNT_ID` ekle; iş akışını `push` açık çalıştır.
   Çıktıdaki `registry.cloudflare.com/<hesap>/studio-cloud-worker:<sha>` adresini
   `apps/cloud-worker/wrangler.jsonc` → `containers[0].image` alanına yaz (`image_build_context`
   satırını sil). Hiçbir şey başlamaz; yalnızca imaj saklanır (hesap başına 50 GB sınırı).
   _Geri alma:_ `pnpm --filter @studio/cloud-worker exec wrangler containers images delete studio-cloud-worker:<sha>`
   ve GitHub sırlarını sil.

4. **Sırrı koy.** `cd apps/cloud-worker && pnpm exec wrangler secret put STUDIO_WORKER_TOKEN`
   (1. adımdaki değer; isteğe bağlı `ELEVENLABS_API_KEY`). İlk `secret put`, Worker yoksa boş bir
   Worker oluşturabilir; genel adresi yoktur.
   _Geri alma:_ `pnpm exec wrangler secret delete STUDIO_WORKER_TOKEN`.

5. **Bulut worker'ı ana makinesini dağıt.** `cd apps/cloud-worker && pnpm exec wrangler deploy`.
   Worker'ı, Durable Object'i ve konteyner uygulamasını oluşturur; konteyner başlamaz, ücret doğmaz
   (uyandıran yok). `workers_dev: false`: dışarıdan erişilemez.
   _Geri alma:_ `pnpm exec wrangler delete` (Worker, Durable Object ve konteyner uygulaması silinir).

6. **API'yi bağla (devreye alma).** `apps/api/wrangler.cloud.jsonc` dosyasına ekle:
   `"services": [{ "binding": "CLOUD_WORKER", "service": "studio-cloud-worker" }]`, sonra
   `pnpm --filter @studio/api cf-typegen` ve API'yi bilinen dağıtım yoluyla yeniden dağıt
   (`apps/api/README.md` → "Buluta dağıtım"). Kod değişikliği gerekmez; Hub bağlantıyı görünce
   uyandırmaya başlar.
   _Geri alma:_ `services` satırını kaldırıp API'yi yeniden dağıt (ya da Cloudflare panelinde önceki
   API sürümüne dön). Hub anında eski davranışa döner; bekleyen işler Mac'i bekler.

7. **Dene.** Mac'teki Studio'yu kapat, telefondan bir sohbet mesajı gönder. Beklenen: 10–60 sn içinde
   cevap (soğuk açılış), panelde Workers → studio-cloud-worker → Logs'ta `cloud worker wake (job):
   {"action":"started"…}`, 5 dk sonra konteyner durur. Mac'i aç: işler yeniden Mac'e gider.
   _Geri alma:_ 6. adımın geri alması.

8. **Bütçe.** Ayarlar → Yapay zekâ'da aylık yapay zekâ tavanını koy (bulut worker'ındaki her çağrıya
   uygulanır). Cloudflare panelinde Billing → bildirim eşiği koymak da önerilir.

## Tahmini aylık gider

Varsayım: Mac kapalıyken günde ~20 bulut işi, her biri 1–3 dk; `standard-1`; 30 gün. Workers Paid'in
5 $/ay ücreti zaten ödeniyor; aşağıdakiler onun üstüne.

**Konteyner** (bellek ve disk açık kaldığı süre, işlemci yalnızca kullanılan; dahil olanlar: 25 GiB-saat
bellek, 375 vCPU-dakika, 200 GB-saat disk; aşım: 0,0000025 $/GiB-sn, 0,000020 $/vCPU-sn,
0,00000007 $/GB-sn — [kaynak](https://developers.cloudflare.com/containers/pricing/)):

| Senaryo                                                                   | Açık kalma  | Bellek | Disk   | İşlemci | Toplam     |
| ------------------------------------------------------------------------- | ----------- | ------ | ------ | ------- | ---------- |
| Gerçekçi: işler kümelenir (~6 oturum/gün, 2 dk ortalama iş, 5 dk bekleme) | ~73 dk/gün  | 1,09 $ | 0,02 $ | ≤0,27 $ | **~1,4 $** |
| Kötü: her iş ayrı oturum (2 dk iş + 5 dk bekleme + açılış)                | 7,5 dk × 20 | 2,48 $ | 0,10 $ | ≤0,27 $ | **~2,9 $** |
| En kötü: her iş ayrı, 3 dk                                                | 8,5 dk × 20 | 2,84 $ | 0,12 $ | ≤0,63 $ | **~3,6 $** |

İşlemci, iş boyunca 1/2 vCPU'nun tamamı kullanılıyor sayılarak (üst sınır) hesaplandı.
`STUDIO_IDLE_EXIT_S=180` bekleme payını ~%40 azaltır.

**İstekler** (pratikte 0 $):

| Kalem                                                                       | İstek                                                                          |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Boş gün                                                                     | **0** (cron yok, yoklama yok)                                                  |
| Uyandırma                                                                   | Servis bağlantısı Worker isteği sayılmaz; 1 Durable Object isteği              |
| Oturum başı (bağlantı, anahtar okuma, zamanlama turu, 5 dk'da bir yenileme) | ~6–10 Worker isteği + 1 DO                                                     |
| İş başı (iş verisi, medya indirme / yükleme, sonuç)                         | ~5–30 Worker isteği; soket mesajları 20:1 sayılır, canlılık ping'leri ücretsiz |
| Ay toplamı (20 iş/gün)                                                      | ~20–25 bin Worker isteği, ~2 bin DO isteği                                     |

Dahil olan: ayda 10 milyon Worker isteği ve 1 milyon DO isteği
([Workers](https://developers.cloudflare.com/workers/platform/pricing/),
[Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/)) — aşım yok.

**Toplam Cloudflare ek gideri: ayda ~1,5–3,5 $.** Yapay zekâ (Gemini API) ayrı ve modele göre değişir
([Gemini fiyatları](https://ai.google.dev/gemini-api/docs/pricing)); Ayarlar → Yapay zekâ'daki aylık
tavan bunu sınırlar.

## Bilinen eksikler

- **İmaj hiç derlenmedi**; Linux'ta Chromium'un açılması, `--only-shell` kurulumu, sharp'ın Linux
  ikilisi, gsap ve `agent/` klasörü ilk kez 2. adımda sınanacak.
- **Gerçek bulutta denenmedi**: soğuk açılış süresi, `setInactivityTimeout`'un davranışı, konteynerden
  dışarı bağlantı (`enableInternet: true`) ölçülmedi.
- **Mac kapalıyken zamanlama**: telefondan yeni bir zamanlama yapılınca bunu bulut yayıncısına
  gönderen worker'dır; Hub şu an yalnızca kuyruktaki işler için uyandırır, zamanlama bildirimi için
  uyandırmaz. Bulut worker'ı başka bir iş için uyanınca gönderir. (Aşama 6'da ayrı bulut yayıncı
  kalkınca bu konu da kapanır; istenirse `schedules` bildirimi için de uyandırma eklenebilir.)
- **İstatistik ve yorum eşitleme** yalnızca bir worker bağlıyken kuyruğa girer (bugünkü Hub kuralı).
  Mac günlerce kapalıysa eşitleme, bulut worker'ı başka bir iş için uyandığında yapılır.
- Saatlik başlatma sınırına takılan uyandırma, saat dolunca kendiliğinden başlar; günlük sınıra
  takılan ertesi güne kadar başlamaz (panelde log satırı: `"limit":"day"`).
- Marka fontları ve cihaz çerçeveleri imajda yok (önceki notlar geçerli: `apps/worker/README.md`).

## Geliştirme

```sh
pnpm --filter @studio/cloud-worker test        # uyandırma / başlatma kuralları (Node)
pnpm --filter @studio/cloud-worker typecheck   # wrangler types --check + tsc
```

`pnpm --filter @studio/cloud-worker exec wrangler deploy`'u ajan oturumundan çalıştırma.
