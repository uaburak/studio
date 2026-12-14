/**
 * Brand administration, plans and schedules from the chat: the work that was only possible in
 * the app's screens (Marka → Kit / Skill'ler / Profil / Ayarlar / Kullanıcılar, Planlar, Takvim).
 *
 * - Brand skills: list, read, create, edit, switch on / off, versions, restore; an AI draft
 *   (`brand.skill_draft`, paid: a consent card first).
 * - Brand profile versions: list, read, correct (a draft in place; an approved one as a new draft),
 *   approve.
 * - The brand: rename, default language, archive (consent) / bring back.
 * - Settings: planning (sector tags, special-day categories), content checks, the monthly AI cap,
 *   the series settings and a recompute, publish locations.
 * - Products: delete (consent).
 * - Brand users: list, add (consent; an invite, never a password), new invite (consent).
 * - Plans: reject (consent), add / edit / remove (consent) an item.
 * - Schedules: list, cancel (consent), move, preflight.
 * - Special-day overrides (bayram dates, every brand).
 *
 * Owner conversations only (they are in STUDIO_TOOLS, never in CLIENT_TOOLS). Every brand-bound
 * tool takes an optional `brandId`, so the general (brandless) conversation can use them too.
 */
import {
  ApiError,
  type BrandCheckSettingsPut,
  type BrandProduct,
  type BrandProfile,
  type BrandSkill,
  BrandSkillName,
  CHECK_IDS,
  CheckStrictness,
  ContentType,
  type GridOrder,
  ImageSlotExpectation,
  MAX_GRID_REORDER,
  MAX_SKILL_BODY_CHARS,
  MAX_SKILL_DESCRIPTION_CHARS,
  type Plan,
  type PlanItemPatch,
  Platform,
  SECTOR_TAGS,
  type SectorTag,
  type SeriesSettingsPut,
  SPECIAL_DAY_CATEGORIES,
  type SpecialDayCategory,
} from "@studio/contract";
import { z } from "zod";
import type { StudioApi } from "../api.ts";
import type { StudioToolDefinition } from "./tools.ts";

export type BrandAdminConsent =
  | { allowed: true }
  | { allowed: false; reason: "denied_by_owner" | "expired" };

export interface BrandAdminToolEnv {
  api: StudioApi;
  signal: AbortSignal;
  /** The brand a call means: its `brandId` (id or slug), else the conversation's; throws if none. */
  brandFor(raw: string | undefined): Promise<{ id: string; name: string }>;
  /** Like `brandFor`, but null in a brandless conversation without `brandId` (no filter). */
  brandIdOrNull(raw: string | undefined): Promise<string | null>;
  /** A product of the brand by `@name` or id (throws a Turkish error when not found). */
  productRef(raw: string, brandId: string): Promise<BrandProduct>;
  /** The conversation's open plan (null: none). */
  openPlanId(): string | null;
  /** A plan changed here: the executor keeps its open plan current. */
  planChanged(plan: Plan): void;
  /** The owner's consent card next to this tool's step. */
  consent(input: { title: string; detail: string | null }): Promise<BrandAdminConsent>;
}

export interface BrandAdminToolResult {
  data: Record<string, unknown>;
  summary: string | null;
  /** Label of the finished step when it differs from the default. */
  label?: string;
}

// --- definitions ----------------------------------------------------------------------------

const brandIdProp = {
  type: "string",
  description: "Marka id'si ya da slug'ı (boşsa konuşmanın markası).",
} as const;
const skillProp = {
  type: "string",
  description: "Marka skill'inin adı (ör. 'carousel-formati') ya da id'si.",
} as const;
const planIdProp = {
  type: "string",
  description: "Plan id'si (boşsa konuşmanın açık planı).",
} as const;

const PLAN_ITEM_PROPS = {
  date: { type: "string", description: "Yayın günü (YYYY-MM-DD, plan dönemi içinde)." },
  platforms: {
    type: "array",
    items: { type: "string", enum: Platform.options },
    description: "Platformlar (1-3).",
  },
  contentType: { type: "string", enum: ContentType.options, description: "İçerik türü." },
  title: { type: "string", description: "Kalemin başlığı." },
  brief: { type: "string", description: "Tasarımcıya brief." },
  pillar: { type: "string", description: "İçerik sütunu / tema." },
  hook: { type: "string", description: "Planlanan açılış cümlesi." },
  imageSlot: {
    type: "string",
    enum: ImageSlotExpectation.options,
    description: "Görsel yuvası: yok, kullanıcı yükler, yapay zekâ üretir.",
  },
  imageBrief: { type: "string", description: "Görselde ne olmalı." },
  products: {
    type: "array",
    items: { type: "string" },
    description: "Postun ürünleri (@ad, ad ya da id; en çok 4).",
  },
  generate: {
    type: "boolean",
    description: "false: postu kullanıcı kendisi getirir (Studio tasarlamaz).",
  },
} as const satisfies Record<string, StudioToolDefinition["inputSchema"]>;

export const BRAND_ADMIN_TOOLS: readonly StudioToolDefinition[] = [
  // Brand skills
  {
    name: "list_brand_skills",
    description:
      "Markanın skill'lerini listeler (Marka Kiti → Skill'ler): ad, açıklama, açık/kapalı, sürüm, kaynak (elle / AI taslağı / geri yükleme). Bunlar markaya özel talimat belgeleridir; `list_skills` / `get_skill`'deki genel becerilerle karıştırma. Gövdeyi okumak için `get_brand_skill`.",
    inputSchema: { type: "object", properties: { brandId: brandIdProp } },
  },
  {
    name: "get_brand_skill",
    description:
      "Bir marka skill'inin tam metnini (Markdown gövde) okur; `version` verilirse o eski sürümü okur.",
    inputSchema: {
      type: "object",
      required: ["skill"],
      properties: {
        brandId: brandIdProp,
        skill: skillProp,
        version: { type: "integer", description: "Eski bir sürüm numarası (isteğe bağlı)." },
      },
    },
  },
  {
    name: "create_brand_skill",
    description:
      "Markaya yeni bir skill yazar: ajanın ve tasarım motorunun o markada uyacağı kurallar (format ölçüleri, yerleşim, tipografi, renk kullanımı, ton, yapılacaklar / yapılmayacaklar). Kalıcı kuralları marka notlarına değil buraya yaz. Ad kebab-case (küçük harf, rakam, tire), markada tek olmalı. Varsayılan olarak açık oluşturulur.",
    inputSchema: {
      type: "object",
      required: ["name", "body"],
      properties: {
        brandId: brandIdProp,
        name: { type: "string", description: "kebab-case ad (ör. 'carousel-formati')." },
        description: {
          type: "string",
          description: `Tek cümle: skill ne zaman kullanılır (en çok ${MAX_SKILL_DESCRIPTION_CHARS} karakter).`,
        },
        body: { type: "string", description: "Markdown talimat metni." },
        enabled: { type: "boolean", description: "Açık mı (varsayılan true)." },
        note: { type: "string", description: "Sürüm notu (isteğe bağlı)." },
      },
    },
  },
  {
    name: "update_brand_skill",
    description:
      "Bir marka skill'ini düzenler: ad, açıklama, gövde (her metin değişikliği yeni sürüm olur) ya da `enabled` ile aç / kapat (kapalı skill ajana ulaşmaz, silinmez). Yalnızca verdiğin alanlar değişir; gövdeyi değiştirirken önce `get_brand_skill` ile oku, tam yeni metni ver.",
    inputSchema: {
      type: "object",
      required: ["skill"],
      properties: {
        brandId: brandIdProp,
        skill: skillProp,
        name: { type: "string", description: "Yeni ad (kebab-case)." },
        description: { type: "string", description: "Yeni açıklama." },
        body: { type: "string", description: "Yeni Markdown gövdenin tamamı." },
        enabled: { type: "boolean", description: "true: aç, false: kapat." },
        note: { type: "string", description: "Bu sürümde ne değişti (kısa)." },
      },
    },
  },
  {
    name: "list_brand_skill_versions",
    description:
      "Bir marka skill'inin sürüm geçmişi (en yeni önce): sürüm, ad, kaynak, not, tarih. Eski sürüme dönmek için `restore_brand_skill_version`.",
    inputSchema: {
      type: "object",
      required: ["skill"],
      properties: { brandId: brandIdProp, skill: skillProp },
    },
  },
  {
    name: "restore_brand_skill_version",
    description:
      "Bir marka skill'ini eski bir sürüme döndürür (o sürümün kopyası yeni sürüm olur; geçmiş silinmez).",
    inputSchema: {
      type: "object",
      required: ["skill", "version"],
      properties: {
        brandId: brandIdProp,
        skill: skillProp,
        version: { type: "integer", description: "Dönülecek sürüm numarası." },
      },
    },
  },
  {
    name: "draft_brand_skill",
    description:
      "Yapay zekâya markanın kitinden, profilinden ve örnek postlarından bir skill taslağı yazdırır (`brand.skill_draft` işi). Taslak KAPALI kaydedilir; sahip okuyup `update_brand_skill` ile açar. Yapay zekâ çağrısıdır: önce izin kartı gösterir. Kurallar sohbette zaten belliyse bunun yerine `create_brand_skill` ile kendin yaz. İş bitince `wait_jobs` ile bekle, sonra `list_brand_skills`.",
    inputSchema: {
      type: "object",
      properties: {
        brandId: brandIdProp,
        focus: {
          type: "string",
          description: "Skill neyi kapsasın (ör. 'carousel formatı', 'ürün postları').",
        },
        name: { type: "string", description: "Yeni skill'in adı (kebab-case, isteğe bağlı)." },
      },
    },
  },
  // Brand profile versions
  {
    name: "list_brand_profiles",
    description:
      "Markanın profil sürümlerini listeler (taslak / onaylı, hangisi güncel, tarihler, metin boyları). Güncel onaylı profili okumak için `get_brand_profile`, bir sürümün metni için `get_brand_profile_version`.",
    inputSchema: { type: "object", properties: { brandId: brandIdProp } },
  },
  {
    name: "get_brand_profile_version",
    description:
      "Bir marka profili sürümünü okur: tasarım kuralları (DESIGN), ses tonu (VOICE) ve tokenlar.",
    inputSchema: {
      type: "object",
      required: ["version"],
      properties: {
        brandId: brandIdProp,
        version: { type: "integer", description: "Sürüm numarası." },
      },
    },
  },
  {
    name: "update_brand_profile",
    description:
      "Marka profilini düzeltir: tasarım kuralları (`designRules`), ses tonu (`voice`) ya da tokenlar. Taslak sürüm yerinde değişir; onaylı bir sürüm değişmez, düzeltmeyle yeni bir TASLAK açılır (onaylamak için `approve_brand_profile`). Metin alanlarının TAMAMINI ver (önce `get_brand_profile_version` ile oku). `version` boşsa: en yeni taslak, yoksa güncel onaylı sürüm.",
    inputSchema: {
      type: "object",
      properties: {
        brandId: brandIdProp,
        version: { type: "integer", description: "Düzeltilecek sürüm (isteğe bağlı)." },
        designRules: { type: "string", description: "Tasarım kurallarının yeni tam metni." },
        voice: { type: "string", description: "Ses tonunun yeni tam metni." },
        tokens: { type: "object", description: "Yeni token nesnesinin tamamı (renk, font…)." },
      },
    },
  },
  {
    name: "approve_brand_profile",
    description:
      "Bir marka profili sürümünü onaylar ve güncel yapar (eski onaylı bir sürümü yeniden onaylamak geri dönüştür). `version` boşsa en yeni taslak.",
    inputSchema: {
      type: "object",
      properties: {
        brandId: brandIdProp,
        version: { type: "integer", description: "Onaylanacak sürüm (isteğe bağlı)." },
      },
    },
  },
  // The brand
  {
    name: "update_brand",
    description:
      "Markanın adını ya da varsayılan dilini değiştirir. Arşivlemek için `archive_brand`; palet, notlar ve görsel stil için `update_brand_settings`.",
    inputSchema: {
      type: "object",
      properties: {
        brandId: brandIdProp,
        name: { type: "string", description: "Yeni marka adı." },
        defaultLanguage: { type: "string", description: "Varsayılan dil (ör. 'tr', 'en')." },
      },
    },
  },
  {
    name: "archive_brand",
    description:
      "Markayı arşivler (`archived: true`, izin kartı gösterir: marka listelerden kalkar) ya da arşivden geri alır (`archived: false`, izin istemez). Markalar silinmez.",
    inputSchema: {
      type: "object",
      required: ["archived"],
      properties: {
        brandId: brandIdProp,
        archived: { type: "boolean", description: "true: arşivle, false: geri al." },
      },
    },
  },
  // Kit (read)
  {
    name: "get_brand_kit",
    description:
      "Markanın kitini okur: notlar (update_brand_settings ile yazılan kurallar ve bilgiler, tam metin), renk paleti, logolar, yazı tipleri, örnek postlar (açıklamalarıyla) ve profil resmi. Notlardaki kuralları skill'e taşımadan ya da kiti düzenlemeden önce bununla oku.",
    inputSchema: { type: "object", properties: { brandId: brandIdProp } },
  },
  // Profile grid order (the Postlar screen's grid, like Instagram's grid planner)
  {
    name: "reorder_posts",
    description:
      "Profil ızgarasındaki (Postlar ekranı: Gönderiler / Reels / Hikâyeler) postların sırasını değiştirir. Verdiğin postlar ızgarada şu an durdukları yerlere, verdiğin sırayla yerleşir; vermediğin postlar yerinde kalır. İki postun yerini değiştirmek için ikisini yeni sırasıyla ver (ör. Hierro'yu Boro'nun önüne almak: [hierroId, boroId]). Izgarada ilk post sol üstteki karedir. Önce list_contents ile güncel sırayı (gridIndex) oku. Sıra Mac'teki ızgarada, iPhone'da ve sürükle-bırakta aynıdır; uygulamada elle sürüklenen sıra da buraya yazılır.",
    inputSchema: {
      type: "object",
      required: ["contentIds"],
      properties: {
        brandId: brandIdProp,
        contentIds: {
          type: "array",
          items: { type: "string" },
          description: "Postların id'leri, yeni sırasıyla (en az 1).",
        },
      },
    },
  },
  {
    name: "move_post",
    description:
      "Tek bir postu profil ızgarasında başka bir postun hemen önüne (`beforeId`) ya da hemen arkasına (`afterId`) taşır; aradaki postlar bir kayar. Yalnızca birini ver. Önce list_contents ile güncel sırayı oku.",
    inputSchema: {
      type: "object",
      required: ["contentId"],
      properties: {
        brandId: brandIdProp,
        contentId: { type: "string", description: "Taşınacak postun id'si." },
        beforeId: { type: "string", description: "Bu postun hemen önüne koy." },
        afterId: { type: "string", description: "Bu postun hemen arkasına koy." },
      },
    },
  },
  // Settings
  {
    name: "get_brand_admin_settings",
    description:
      "Markanın yönetim ayarlarını tek seferde okur: planlama (sektör etiketleri, kapalı özel gün kategorileri), içerik kontrolleri (kapalı kontroller, yasaklı kelimeler, sıkılık, otomatik düzeltme), aylık AI harcaması ve sınırı, seri ayarları (aileler, ritim) ve yayın konumları.",
    inputSchema: { type: "object", properties: { brandId: brandIdProp } },
  },
  {
    name: "update_planning_settings",
    description:
      "Markanın planlama ayarları: sektör etiketleri (o sektörün özel günleri plana girer) ve kapatılan özel gün kategorileri. Verdiğin liste o alanın tamamının yerine geçer; vermediğin alan aynı kalır.",
    inputSchema: {
      type: "object",
      properties: {
        brandId: brandIdProp,
        sectorTags: {
          type: "array",
          items: { type: "string", enum: SECTOR_TAGS },
          description: "Sektör etiketleri.",
        },
        disabledCategories: {
          type: "array",
          items: { type: "string", enum: SPECIAL_DAY_CATEGORIES },
          description: "Plana girmeyecek özel gün kategorileri.",
        },
      },
    },
  },
  {
    name: "update_check_settings",
    description:
      "Markanın içerik kontrol ayarları: kapatılan kontroller, yasaklı kelimeler (`addBannedWords` / `removeBannedWords` ile ekle-çıkar ya da `bannedWords` ile tamamını değiştir), sıkılık (relaxed / standard / strict) ve üretim sonrası otomatik düzeltme. Vermediğin alan aynı kalır.",
    inputSchema: {
      type: "object",
      properties: {
        brandId: brandIdProp,
        disabledChecks: {
          type: "array",
          items: { type: "string", enum: CHECK_IDS },
          description: "Kapalı kontrollerin tam listesi.",
        },
        bannedWords: {
          type: "array",
          items: { type: "string" },
          description: "Yasaklı kelimelerin tam listesi.",
        },
        addBannedWords: { type: "array", items: { type: "string" } },
        removeBannedWords: { type: "array", items: { type: "string" } },
        strictness: { type: "string", enum: CheckStrictness.options },
        autoFix: { type: "boolean" },
      },
    },
  },
  {
    name: "set_brand_ai_cap",
    description:
      "Markanın aylık yapay zekâ harcama sınırını (USD) koyar ya da kaldırır (`remove: true`). Sınıra ulaşan markanın yeni ücretli işleri reddedilir.",
    inputSchema: {
      type: "object",
      properties: {
        brandId: brandIdProp,
        monthlyUsd: { type: "number", description: "Aylık sınır, USD (0 ve üstü)." },
        remove: { type: "boolean", description: "true: sınırı kaldır." },
      },
    },
  },
  {
    name: "update_series_settings",
    description:
      "Markanın seri (feed düzeni) ayarları: yeni postlarda kullanılmayacak aileler (`disabledFamilies`, aile id'leri `get_brand_admin_settings`'te), ritim (`auto`: öğrenilen, `off`: zaman kuralı yok, `custom`: `customGrounds` sırası döngüyle) ve özel zemin sırası (dark / light / colour / photo). Vermediğin alan aynı kalır.",
    inputSchema: {
      type: "object",
      properties: {
        brandId: brandIdProp,
        disabledFamilies: { type: "array", items: { type: "string" } },
        rhythm: { type: "string", enum: ["auto", "off", "custom"] },
        customGrounds: {
          type: "array",
          items: { type: "string", enum: ["dark", "light", "colour", "photo"] },
        },
      },
    },
  },
  {
    name: "refresh_series_profile",
    description:
      "Markanın seri profilini (aileler, ritim, caption sesi) yayımlanmış / zamanlanmış postlardan yeniden hesaplatır (`brand.series_profile` işi; görselden okuma küçük bir yapay zekâ maliyeti doğurabilir).",
    inputSchema: { type: "object", properties: { brandId: brandIdProp } },
  },
  {
    name: "add_publish_location",
    description:
      "Markanın kayıtlı yayın konumlarına (Instagram / Facebook konum etiketi) bir Facebook sayfa konumu ekler: sayısal sayfa id'si ve adı.",
    inputSchema: {
      type: "object",
      required: ["id", "name"],
      properties: {
        brandId: brandIdProp,
        id: { type: "string", description: "Facebook sayfa (konum) id'si, yalnız rakam." },
        name: { type: "string", description: "Konumun adı." },
      },
    },
  },
  {
    name: "remove_publish_location",
    description: "Markanın kayıtlı yayın konumlarından birini çıkarır.",
    inputSchema: {
      type: "object",
      required: ["locationId"],
      properties: { brandId: brandIdProp, locationId: { type: "string" } },
    },
  },
  // Products
  {
    name: "delete_product",
    description:
      "Markanın bir ürününü siler. Geri alınamaz: izin kartı gösterir ve sahibin yanıtını bekler.",
    inputSchema: {
      type: "object",
      required: ["product"],
      properties: {
        brandId: brandIdProp,
        product: { type: "string", description: "Ürün (@ad, ad ya da id)." },
      },
    },
  },
  // Brand users
  {
    name: "list_brand_users",
    description:
      "Markanın admin ve müşteri hesaplarını listeler (ad, kullanıcı adı, e-posta, rol, durum).",
    inputSchema: { type: "object", properties: { brandId: brandIdProp } },
  },
  {
    name: "add_brand_user",
    description:
      "Markaya bir müşteri (`client`) ya da admin (`member`) hesabı açar ve tek kullanımlık davet bağlantısı üretir (şifreyi kişi daveti açınca kendisi belirler; şifre belirleme yok). E-posta gerekir. İzin kartı gösterir. Dönen davet bağlantısını sahibe ilet; e-posta kendiliğinden gitmez.",
    inputSchema: {
      type: "object",
      required: ["name", "email", "role"],
      properties: {
        brandId: brandIdProp,
        name: { type: "string", description: "Kişinin adı." },
        email: { type: "string", description: "E-posta adresi." },
        username: { type: "string", description: "Giriş kullanıcı adı (isteğe bağlı)." },
        role: {
          type: "string",
          enum: ["client", "member"],
          description: "'client': müşteri, 'member': marka admini.",
        },
      },
    },
  },
  {
    name: "invite_brand_user",
    description:
      "Markadaki bir hesaba yeni tek kullanımlık davet bağlantısı üretir (eski davetler geçersiz olur; şifre sıfırlama da budur). İzin kartı gösterir. Bağlantıyı sahibe ilet.",
    inputSchema: {
      type: "object",
      required: ["userId"],
      properties: {
        brandId: brandIdProp,
        userId: { type: "string", description: "Hesabın id'si (`list_brand_users`)." },
      },
    },
  },
  // Plans
  {
    name: "reject_plan",
    description:
      "Bir içerik planını reddeder (kalemleri üretime geçmez). İzin kartı gösterir. Planı düzeltmek için reddetme: `propose_plan` ya da kalem araçlarını kullan.",
    inputSchema: {
      type: "object",
      properties: {
        planId: planIdProp,
        reason: { type: "string", description: "Neden (isteğe bağlı)." },
      },
    },
  },
  {
    name: "add_plan_item",
    description:
      "Plana sona bir kalem ekler. Onaylanmış planda kalem hemen onaylanır ve taslak postu açılır (üretim için `accept_and_generate_plan` ya da `generate_post`).",
    inputSchema: {
      type: "object",
      required: ["platforms", "contentType", "title"],
      properties: { planId: planIdProp, ...PLAN_ITEM_PROPS },
    },
  },
  {
    name: "update_plan_item",
    description:
      'Bir plan kalemini düzenler (tarih, platform, tür, başlık, brief, sütun, açılış, görsel yuvası, ürünler…); yalnızca verdiğin alanlar değişir. Onaylanmış planda kalemin taslak postu da güncellenir. `date: ""` tarihi kaldırır.',
    inputSchema: {
      type: "object",
      required: ["itemId"],
      properties: {
        planId: planIdProp,
        itemId: { type: "string", description: "Kalemin id'si." },
        ...PLAN_ITEM_PROPS,
      },
    },
  },
  {
    name: "remove_plan_item",
    description:
      "Bir kalemi plandan çıkarır (tasarımı olmayan taslak postu çöpe gider; tasarımı olan post panoda kalır). İzin kartı gösterir.",
    inputSchema: {
      type: "object",
      required: ["itemId"],
      properties: { planId: planIdProp, itemId: { type: "string" } },
    },
  },
  // Schedules
  {
    name: "list_schedules",
    description:
      "Zamanlanmış yayınları listeler (en yakın önce): id, post, platform, hesap, zaman, durum, son hata. Varsayılan: konuşmanın markası (Genel sohbette bütün markalar), bekleyenler.",
    inputSchema: {
      type: "object",
      properties: {
        brandId: brandIdProp,
        contentId: { type: "string" },
        status: {
          type: "string",
          enum: ["pending", "publishing", "published", "failed", "cancelled", "any"],
          description: "Durum (varsayılan pending; 'any': hepsi).",
        },
        from: { type: "string", description: "Başlangıç (ISO tarih-saat)." },
        to: { type: "string", description: "Bitiş (ISO tarih-saat)." },
        limit: { type: "integer", description: "En çok kaç kayıt (varsayılan 30, en çok 100)." },
      },
    },
  },
  {
    name: "cancel_schedule",
    description:
      "Zamanlanmış bir yayını iptal eder (post yayımlanmaz). İzin kartı gösterir ve sahibin yanıtını bekler.",
    inputSchema: {
      type: "object",
      required: ["scheduleId"],
      properties: { scheduleId: { type: "string", description: "Zamanlama id'si." } },
    },
  },
  {
    name: "reschedule",
    description:
      "Bekleyen bir zamanlanmış yayının saatini değiştirir (ISO tarih-saat, saat dilimiyle; ör. '2026-12-20T18:30:00+03:00').",
    inputSchema: {
      type: "object",
      required: ["scheduleId", "scheduledAt"],
      properties: {
        scheduleId: { type: "string" },
        scheduledAt: { type: "string", description: "Yeni yayın zamanı (ISO)." },
      },
    },
  },
  {
    name: "preflight_schedule",
    description:
      "Yayın öncesi kontrol: postun platform kurallarına (boyut, süre, slayt sayısı, onay, günlük sınır…) her hesapta uyup uymadığını söyler. Zamanlamadan önce kullan; hata varsa zamanlama.",
    inputSchema: {
      type: "object",
      required: ["contentId"],
      properties: {
        contentId: { type: "string" },
        socialAccountIds: {
          type: "array",
          items: { type: "string" },
          description: "Kontrol edilecek hesaplar (boşsa markanın uygun bütün bağlı hesapları).",
        },
        scheduledAt: {
          type: "string",
          description: "Planlanan zaman (ISO; günlük sınırlar için).",
        },
      },
    },
  },
  // Special days
  {
    name: "list_special_day_overrides",
    description:
      "Bayram tarihlerine sahibin yaptığı düzeltmeleri okur (Ramazan ve Kurban Bayramı'nın ilk günü, yıl yıl; bütün markalar için).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "set_special_day_override",
    description:
      "Bir yılın Ramazan ve/veya Kurban Bayramı ilk gününü düzeltir (Diyanet'in açıkladığı tarih hesaplanandan farklıysa). `remove: true` o yılın düzeltmesini kaldırır. Bütün markaların planlamasını etkiler.",
    inputSchema: {
      type: "object",
      required: ["year"],
      properties: {
        year: { type: "integer" },
        ramazanBayrami: { type: "string", description: "YYYY-MM-DD (boş metin: düzeltmeyi sil)." },
        kurbanBayrami: { type: "string", description: "YYYY-MM-DD (boş metin: düzeltmeyi sil)." },
        remove: { type: "boolean" },
      },
    },
  },
];

const NAMES = new Set(BRAND_ADMIN_TOOLS.map((t) => t.name));

export function isBrandAdminTool(name: string): boolean {
  return NAMES.has(name);
}

/** Running / done labels of each tool's step (Turkish). */
export const BRAND_ADMIN_STEP_LABELS: Readonly<Record<string, readonly [string, string]>> = {
  list_brand_skills: ["Marka skill'leri okunuyor…", "Marka skill'leri okundu"],
  get_brand_skill: ["Marka skill'i okunuyor…", "Marka skill'i okundu"],
  create_brand_skill: ["Marka skill'i yazılıyor…", "Marka skill'i eklendi"],
  update_brand_skill: ["Marka skill'i güncelleniyor…", "Marka skill'i güncellendi"],
  list_brand_skill_versions: ["Skill sürümleri okunuyor…", "Skill sürümleri okundu"],
  restore_brand_skill_version: ["Skill eski sürüme dönüyor…", "Skill eski sürüme döndü"],
  draft_brand_skill: ["Skill taslağı başlatılıyor…", "Skill taslağı kuyruğa alındı"],
  list_brand_profiles: ["Profil sürümleri okunuyor…", "Profil sürümleri okundu"],
  get_brand_profile_version: ["Profil sürümü okunuyor…", "Profil sürümü okundu"],
  update_brand_profile: ["Marka profili düzeltiliyor…", "Marka profili düzeltildi"],
  approve_brand_profile: ["Marka profili onaylanıyor…", "Marka profili onaylandı"],
  update_brand: ["Marka güncelleniyor…", "Marka güncellendi"],
  archive_brand: ["Marka arşivi değişiyor…", "Marka arşivi değişti"],
  get_brand_kit: ["Marka kiti okunuyor…", "Marka kiti okundu"],
  reorder_posts: ["Izgara sırası değişiyor…", "Izgara sırası değişti"],
  move_post: ["Post ızgarada taşınıyor…", "Post ızgarada taşındı"],
  get_brand_admin_settings: ["Marka ayarları okunuyor…", "Marka ayarları okundu"],
  update_planning_settings: ["Planlama ayarları kaydediliyor…", "Planlama ayarları kaydedildi"],
  update_check_settings: ["Kontrol ayarları kaydediliyor…", "Kontrol ayarları kaydedildi"],
  set_brand_ai_cap: ["AI harcama sınırı kaydediliyor…", "AI harcama sınırı kaydedildi"],
  update_series_settings: ["Seri ayarları kaydediliyor…", "Seri ayarları kaydedildi"],
  refresh_series_profile: ["Seri profili hesaplatılıyor…", "Seri profili kuyruğa alındı"],
  add_publish_location: ["Yayın konumu ekleniyor…", "Yayın konumu eklendi"],
  remove_publish_location: ["Yayın konumu çıkarılıyor…", "Yayın konumu çıkarıldı"],
  delete_product: ["Ürün siliniyor…", "Ürün silindi"],
  list_brand_users: ["Marka kullanıcıları okunuyor…", "Marka kullanıcıları okundu"],
  add_brand_user: ["Kullanıcı ekleniyor…", "Kullanıcı eklendi"],
  invite_brand_user: ["Davet hazırlanıyor…", "Davet hazırlandı"],
  reject_plan: ["Plan reddediliyor…", "Plan reddedildi"],
  add_plan_item: ["Plana kalem ekleniyor…", "Plana kalem eklendi"],
  update_plan_item: ["Plan kalemi güncelleniyor…", "Plan kalemi güncellendi"],
  remove_plan_item: ["Plan kalemi çıkarılıyor…", "Plan kalemi çıkarıldı"],
  list_schedules: ["Zamanlamalar okunuyor…", "Zamanlamalar okundu"],
  cancel_schedule: ["Zamanlama iptal ediliyor…", "Zamanlama iptal edildi"],
  reschedule: ["Yayın saati değiştiriliyor…", "Yayın saati değişti"],
  preflight_schedule: ["Yayın öncesi kontrol yapılıyor…", "Yayın öncesi kontrol bitti"],
  list_special_day_overrides: ["Bayram düzeltmeleri okunuyor…", "Bayram düzeltmeleri okundu"],
  set_special_day_override: ["Bayram tarihi düzeltiliyor…", "Bayram tarihi düzeltildi"],
};

/** Tools whose step waits for a consent card first (the step's summary says so). */
export const BRAND_ADMIN_CONSENT_TOOLS: ReadonlySet<string> = new Set([
  "draft_brand_skill",
  "archive_brand",
  "delete_product",
  "add_brand_user",
  "invite_brand_user",
  "reject_plan",
  "remove_plan_item",
  "cancel_schedule",
]);

// --- inputs ---------------------------------------------------------------------------------

const Id = z.string().trim().min(1);
const OptBrand = z.object({ brandId: Id.optional() });
const ReorderPostsInput = z.object({
  brandId: Id.optional(),
  contentIds: z.array(Id).min(1).max(MAX_GRID_REORDER),
});
const MovePostInput = z
  .object({
    brandId: Id.optional(),
    contentId: Id,
    beforeId: Id.optional(),
    afterId: Id.optional(),
  })
  .refine((v) => (v.beforeId === undefined) !== (v.afterId === undefined), {
    message: "beforeId ya da afterId'den yalnızca birini ver.",
  });
const Version = z.coerce.number().int().min(1);
const IsoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Tarih YYYY-MM-DD olmalı");

const SkillRefInput = OptBrand.extend({ skill: Id });

const CreateSkillInput = OptBrand.extend({
  name: BrandSkillName,
  description: z.string().trim().max(MAX_SKILL_DESCRIPTION_CHARS).default(""),
  body: z
    .string()
    .max(MAX_SKILL_BODY_CHARS)
    .refine((s) => s.trim().length > 0, "Skill metni boş olamaz"),
  enabled: z.boolean().default(true),
  note: z.string().trim().max(500).optional(),
});

const UpdateSkillInput = OptBrand.extend({
  skill: Id,
  name: BrandSkillName.optional(),
  description: z.string().trim().max(MAX_SKILL_DESCRIPTION_CHARS).optional(),
  body: z.string().max(MAX_SKILL_BODY_CHARS).optional(),
  enabled: z.boolean().optional(),
  note: z.string().trim().max(500).optional(),
});

const DraftSkillInput = OptBrand.extend({
  focus: z.string().trim().max(2_000).optional(),
  name: BrandSkillName.optional(),
});

const ProfileVersionInput = OptBrand.extend({ version: Version.optional() });
const UpdateProfileInput = OptBrand.extend({
  version: Version.optional(),
  designRules: z.string().optional(),
  voice: z.string().optional(),
  tokens: z.record(z.string(), z.unknown()).optional(),
});

const UpdateBrandInput = OptBrand.extend({
  name: z.string().trim().min(1).max(120).optional(),
  defaultLanguage: z.string().trim().min(2).max(16).optional(),
});

const PlanningSettingsInput = OptBrand.extend({
  sectorTags: z.array(z.enum(SECTOR_TAGS)).optional(),
  disabledCategories: z.array(z.enum(SPECIAL_DAY_CATEGORIES)).optional(),
});

const CheckSettingsInput = OptBrand.extend({
  disabledChecks: z.array(z.enum(CHECK_IDS)).optional(),
  bannedWords: z.array(z.string().trim().min(1).max(60)).optional(),
  addBannedWords: z.array(z.string().trim().min(1).max(60)).default([]),
  removeBannedWords: z.array(z.string().trim().min(1)).default([]),
  strictness: CheckStrictness.optional(),
  autoFix: z.boolean().optional(),
});

const AiCapInput = OptBrand.extend({
  monthlyUsd: z.coerce.number().min(0).max(1_000_000).optional(),
  remove: z.boolean().default(false),
});

const SeriesSettingsInput = OptBrand.extend({
  disabledFamilies: z.array(z.string().max(64)).max(12).optional(),
  rhythm: z.enum(["auto", "off", "custom"]).optional(),
  customGrounds: z
    .array(z.enum(["dark", "light", "colour", "photo"]))
    .max(4)
    .optional(),
});

const LocationInput = OptBrand.extend({
  id: z
    .string()
    .trim()
    .regex(/^\d{1,30}$/, "Konum id'si yalnız rakam olmalı"),
  name: z.string().trim().min(1).max(200),
});

const BrandUserInput = OptBrand.extend({
  name: z.string().trim().min(1).max(120),
  email: z.string().trim().email("Geçerli bir e-posta adresi ver"),
  username: z.string().trim().min(1).max(64).optional(),
  role: z.enum(["client", "member"]),
});

const PlanItemFields = {
  date: z.string().trim().optional(),
  platforms: z.array(Platform).min(1).max(3).optional(),
  contentType: ContentType.optional(),
  title: z.string().trim().min(1).max(200).optional(),
  brief: z.string().max(20_000).optional(),
  pillar: z.string().trim().max(120).optional(),
  hook: z.string().trim().max(300).optional(),
  imageSlot: ImageSlotExpectation.optional(),
  imageBrief: z.string().max(4_000).optional(),
  products: z.array(Id).max(4).optional(),
  generate: z.boolean().optional(),
};
const AddPlanItemInput = z.object({ planId: Id.optional(), ...PlanItemFields });
const UpdatePlanItemInput = z.object({ planId: Id.optional(), itemId: Id, ...PlanItemFields });

const ScheduleStatusFilter = z
  .enum(["pending", "publishing", "published", "failed", "cancelled", "any"])
  .default("pending");
const ListSchedulesInput = OptBrand.extend({
  contentId: Id.optional(),
  status: ScheduleStatusFilter,
  from: z.string().trim().optional(),
  to: z.string().trim().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});

const IsoTime = z
  .string()
  .trim()
  .refine((s) => !Number.isNaN(Date.parse(s)), "Geçerli bir ISO tarih-saat ver");

const OverrideInput = z.object({
  year: z.coerce.number().int().min(2000).max(2100),
  ramazanBayrami: z.string().trim().optional(),
  kurbanBayrami: z.string().trim().optional(),
  remove: z.boolean().default(false),
});

// --- helpers --------------------------------------------------------------------------------

const clip = (s: string, max: number) =>
  s.length <= max ? s : `${s.slice(0, max)}\n[… kısaltıldı]`;
const toIso = (s: string) => new Date(s).toISOString();

function denied(decision: BrandAdminConsent & { allowed: false }): BrandAdminToolResult {
  return {
    data: {
      ok: false,
      ...decision,
      note:
        decision.reason === "expired"
          ? "Onay süresi doldu; işlem yapılmadı."
          : "Sahip izin vermedi; işlem yapılmadı.",
    },
    summary: null,
  };
}

/** 403 from the API (owner-only routes the chat agent cannot reach): a Turkish pointer to the UI. */
function forbiddenAsUi(error: unknown, where: string): never {
  if (error instanceof ApiError && error.status === 403) {
    throw new Error(
      `Bu işlem sohbet ajanına kapalı (API yalnızca sahibin uygulamasından kabul ediyor): ${where} ekranından yapılabilir.`,
    );
  }
  throw error;
}

async function skillOf(env: BrandAdminToolEnv, brandId: string, ref: string): Promise<BrandSkill> {
  const cleaned = ref.trim().replace(/^\//, "");
  const items: BrandSkill[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 5; page++) {
    const res = await env.api.client.brandSkills.list(
      brandId,
      { limit: 100, ...(cursor ? { cursor } : {}) },
      { signal: env.signal },
    );
    items.push(...res.items);
    if (!res.nextCursor) break;
    cursor = res.nextCursor;
  }
  const hit =
    items.find((s) => s.id === cleaned) ??
    items.find((s) => s.name === cleaned.toLowerCase()) ??
    null;
  if (!hit) {
    const names = items.map((s) => s.name).join(", ") || "yok";
    throw new Error(`Marka skill'i bulunamadı: ${cleaned} (markanın skill'leri: ${names}).`);
  }
  return hit;
}

function skillRow(s: BrandSkill) {
  return {
    id: s.id,
    name: s.name,
    description: s.description,
    enabled: s.enabled,
    version: s.version,
    origin: s.origin,
    bodyChars: s.body.length,
    updatedAt: s.updatedAt,
  };
}

async function profilesOf(env: BrandAdminToolEnv, brandId: string): Promise<BrandProfile[]> {
  const res = await env.api.client.brandProfiles.list(
    brandId,
    { limit: 100 },
    { signal: env.signal },
  );
  return [...res.items].sort((a, b) => b.version - a.version);
}

function profileRow(p: BrandProfile) {
  return {
    version: p.version,
    status: p.status,
    isCurrent: p.isCurrent,
    createdAt: p.createdAt,
    approvedAt: p.approvedAt,
    designRulesChars: p.designRules.length,
    voiceChars: p.voice.length,
    tokenKeys: Object.keys(p.tokens).slice(0, 20),
  };
}

async function planOf(env: BrandAdminToolEnv, raw: string | undefined): Promise<Plan> {
  const id = raw ?? env.openPlanId();
  if (!id) throw new Error("Bu konuşmada açık bir plan yok: planId ver.");
  return env.api.client.plans.get(id, { signal: env.signal });
}

function itemOf(plan: Plan, itemId: string) {
  const item = plan.items.find((i) => i.id === itemId);
  if (!item) {
    const ids = plan.items.map((i) => `${i.id} (${i.title})`).join(", ");
    throw new Error(`Plan kalemi bulunamadı: ${itemId}. Plandaki kalemler: ${ids || "yok"}.`);
  }
  return item;
}

function planRow(plan: Plan) {
  return {
    planId: plan.id,
    status: plan.status,
    revision: plan.revision,
    items: plan.items.map((i) => ({
      id: i.id,
      date: i.date,
      title: i.title,
      contentType: i.contentType,
      platforms: i.platforms,
      status: i.status,
      contentId: i.contentId,
    })),
  };
}

async function productIds(
  env: BrandAdminToolEnv,
  refs: readonly string[] | undefined,
  brandId: string,
): Promise<string[] | undefined> {
  if (refs === undefined) return undefined;
  const out: string[] = [];
  for (const ref of refs) {
    const p = await env.productRef(ref, brandId);
    if (!out.includes(p.id)) out.push(p.id);
  }
  return out;
}

function inviteData(invite: { token: string; expiresAt: string } | null) {
  if (!invite) return null;
  return {
    link: `studio://invite?token=${invite.token}`,
    code: invite.token,
    expiresAt: invite.expiresAt,
    note: "Bu bağlantıyı / kodu yalnızca sahibe ilet; kişi Studio'da daveti açınca kendi şifresini belirler. Tek kullanımlıktır.",
  };
}

// --- the tools ------------------------------------------------------------------------------

export async function runBrandAdminTool(
  env: BrandAdminToolEnv,
  name: string,
  args: Record<string, unknown>,
): Promise<BrandAdminToolResult> {
  const c = env.api.client;
  const init = { signal: env.signal };
  switch (name) {
    // --- brand skills ---
    case "list_brand_skills": {
      const { brandId } = OptBrand.parse(args);
      const brand = await env.brandFor(brandId);
      const res = await c.brandSkills.list(brand.id, { limit: 100 }, init);
      return {
        data: {
          ok: true,
          brandId: brand.id,
          brandName: brand.name,
          skills: res.items.map(skillRow),
        },
        summary: `${brand.name}: ${res.items.length} skill`,
      };
    }
    case "get_brand_skill": {
      const parsed = SkillRefInput.extend({ version: Version.optional() }).parse(args);
      const brand = await env.brandFor(parsed.brandId);
      const skill = await skillOf(env, brand.id, parsed.skill);
      if (parsed.version !== undefined && parsed.version !== skill.version) {
        const v = await c.brandSkills.versions.get(brand.id, skill.id, parsed.version, init);
        return {
          data: {
            ok: true,
            skillId: skill.id,
            currentVersion: skill.version,
            version: v.version,
            name: v.name,
            description: v.description,
            origin: v.origin,
            note: v.note,
            body: v.body,
          },
          summary: `${v.name} v${v.version}`,
        };
      }
      return {
        data: { ok: true, ...skillRow(skill), body: skill.body },
        summary: `${skill.name} v${skill.version}`,
      };
    }
    case "create_brand_skill": {
      const parsed = CreateSkillInput.parse(args);
      const brand = await env.brandFor(parsed.brandId);
      const skill = await c.brandSkills.create(
        brand.id,
        {
          name: parsed.name,
          description: parsed.description,
          body: parsed.body,
          enabled: parsed.enabled,
          ...(parsed.note ? { note: parsed.note } : {}),
        },
        init,
      );
      return {
        data: { ok: true, brandId: brand.id, ...skillRow(skill) },
        summary: `${skill.name} (${skill.enabled ? "açık" : "kapalı"})`,
      };
    }
    case "update_brand_skill": {
      const parsed = UpdateSkillInput.parse(args);
      const brand = await env.brandFor(parsed.brandId);
      const skill = await skillOf(env, brand.id, parsed.skill);
      const patch = {
        ...(parsed.name !== undefined ? { name: parsed.name } : {}),
        ...(parsed.description !== undefined ? { description: parsed.description } : {}),
        ...(parsed.body !== undefined ? { body: parsed.body } : {}),
        ...(parsed.enabled !== undefined ? { enabled: parsed.enabled } : {}),
      };
      if (Object.keys(patch).length === 0) {
        throw new Error("Değişecek bir alan ver (name, description, body ya da enabled).");
      }
      if (patch.body !== undefined && !patch.body.trim())
        throw new Error("Skill metni boş olamaz.");
      const updated = await c.brandSkills.update(
        brand.id,
        skill.id,
        { ...patch, ...(parsed.note ? { note: parsed.note } : {}) },
        init,
      );
      const what =
        Object.keys(patch).length === 1 && patch.enabled !== undefined
          ? updated.enabled
            ? "açıldı"
            : "kapatıldı"
          : `v${updated.version}`;
      return {
        data: { ok: true, ...skillRow(updated) },
        summary: `${updated.name} ${what}`,
      };
    }
    case "list_brand_skill_versions": {
      const parsed = SkillRefInput.parse(args);
      const brand = await env.brandFor(parsed.brandId);
      const skill = await skillOf(env, brand.id, parsed.skill);
      const res = await c.brandSkills.versions.list(brand.id, skill.id, { limit: 50 }, init);
      return {
        data: {
          ok: true,
          skillId: skill.id,
          currentVersion: skill.version,
          versions: res.items.map((v) => ({
            version: v.version,
            name: v.name,
            origin: v.origin,
            note: v.note,
            bodyChars: v.body.length,
            createdAt: v.createdAt,
          })),
        },
        summary: `${skill.name}: ${res.items.length} sürüm`,
      };
    }
    case "restore_brand_skill_version": {
      const parsed = SkillRefInput.extend({ version: Version }).parse(args);
      const brand = await env.brandFor(parsed.brandId);
      const skill = await skillOf(env, brand.id, parsed.skill);
      const restored = await c.brandSkills.versions.restore(
        brand.id,
        skill.id,
        parsed.version,
        init,
      );
      return {
        data: { ok: true, restoredFrom: parsed.version, ...skillRow(restored) },
        summary: `${restored.name}: v${parsed.version} geri yüklendi (v${restored.version})`,
      };
    }
    case "draft_brand_skill": {
      const parsed = DraftSkillInput.parse(args);
      const brand = await env.brandFor(parsed.brandId);
      const decision = await env.consent({
        title: "Skill taslağı yazılsın mı? (yapay zekâ, ücretli olabilir)",
        detail: [
          `${brand.name} için yapay zekâ kit, profil ve örnek postlardan bir skill taslağı yazacak.`,
          parsed.focus ? `Odak: ${parsed.focus.slice(0, 300)}` : "",
          "Marka analiziyle aynı model kullanılır (Claude ya da Gemini); ücretli API'yle çalışırsa tutar markanın aylık AI bütçesine yazılır.",
          "Taslak kapalı kaydedilir; sen açana kadar kullanılmaz.",
        ]
          .filter(Boolean)
          .join("\n"),
      });
      if (!decision.allowed) return denied(decision);
      const job = await c.jobs.create(
        {
          type: "brand.skill_draft",
          brandId: brand.id,
          payload: {
            ...(parsed.focus ? { focus: parsed.focus } : {}),
            ...(parsed.name ? { name: parsed.name } : {}),
          },
        },
        init,
      );
      return {
        data: { allowed: true, ok: true, jobId: job.id, status: job.status, brandId: brand.id },
        summary: `${brand.name} skill taslağı (${job.id})`,
      };
    }

    // --- brand profile ---
    case "list_brand_profiles": {
      const { brandId } = OptBrand.parse(args);
      const brand = await env.brandFor(brandId);
      const items = await profilesOf(env, brand.id);
      return {
        data: { ok: true, brandId: brand.id, profiles: items.map(profileRow) },
        summary: `${brand.name}: ${items.length} profil sürümü`,
      };
    }
    case "get_brand_profile_version": {
      const parsed = OptBrand.extend({ version: Version }).parse(args);
      const brand = await env.brandFor(parsed.brandId);
      const p = await c.brandProfiles.get(brand.id, parsed.version, init);
      return {
        data: {
          ok: true,
          ...profileRow(p),
          designRules: clip(p.designRules, 30_000),
          voice: clip(p.voice, 30_000),
          tokens: p.tokens,
        },
        summary: `${brand.name} profil v${p.version} (${p.status === "approved" ? "onaylı" : "taslak"})`,
      };
    }
    case "update_brand_profile": {
      const parsed = UpdateProfileInput.parse(args);
      const brand = await env.brandFor(parsed.brandId);
      const patch = {
        ...(parsed.designRules !== undefined ? { designRules: parsed.designRules } : {}),
        ...(parsed.voice !== undefined ? { voice: parsed.voice } : {}),
        ...(parsed.tokens !== undefined ? { tokens: parsed.tokens } : {}),
      };
      if (Object.keys(patch).length === 0) {
        throw new Error("Değişecek bir alan ver (designRules, voice ya da tokens).");
      }
      const all = await profilesOf(env, brand.id);
      const target =
        parsed.version !== undefined
          ? all.find((p) => p.version === parsed.version)
          : (all.find((p) => p.status === "draft") ?? all.find((p) => p.isCurrent) ?? all[0]);
      if (!target) {
        // No profile yet: the correction becomes the first draft.
        const created = await c.brandProfiles.create(brand.id, patch, init);
        return {
          data: { ok: true, newDraft: true, ...profileRow(created) },
          summary: `${brand.name}: profil taslağı v${created.version} açıldı`,
        };
      }
      if (target.status === "draft") {
        const updated = await c.brandProfiles.update(brand.id, target.version, patch, init);
        return {
          data: { ok: true, newDraft: false, ...profileRow(updated) },
          summary: `${brand.name}: taslak v${updated.version} düzeltildi`,
        };
      }
      const created = await c.brandProfiles.create(
        brand.id,
        {
          tokens: target.tokens,
          designRules: target.designRules,
          voice: target.voice,
          ...patch,
        },
        init,
      );
      return {
        data: {
          ok: true,
          newDraft: true,
          basedOn: target.version,
          ...profileRow(created),
          note: "Onaylı sürüm değişmedi; düzeltme yeni bir taslak oldu. Geçerli olması için approve_brand_profile ile onayla (sahip isterse).",
        },
        summary: `${brand.name}: v${target.version}'den taslak v${created.version} açıldı`,
      };
    }
    case "approve_brand_profile": {
      const parsed = ProfileVersionInput.parse(args);
      const brand = await env.brandFor(parsed.brandId);
      let version = parsed.version;
      if (version === undefined) {
        const draft = (await profilesOf(env, brand.id)).find((p) => p.status === "draft");
        if (!draft) throw new Error("Onaylanacak taslak profil yok: version ver.");
        version = draft.version;
      }
      const approved = await c.brandProfiles.approve(brand.id, version, init);
      return {
        data: { ok: true, ...profileRow(approved) },
        summary: `${brand.name}: profil v${approved.version} onaylandı`,
      };
    }

    // --- the brand ---
    case "update_brand": {
      const parsed = UpdateBrandInput.parse(args);
      const brand = await env.brandFor(parsed.brandId);
      if (parsed.name === undefined && parsed.defaultLanguage === undefined) {
        throw new Error("Değişecek bir alan ver (name ya da defaultLanguage).");
      }
      const updated = await c.brands.update(
        brand.id,
        {
          ...(parsed.name !== undefined ? { name: parsed.name } : {}),
          ...(parsed.defaultLanguage !== undefined
            ? { defaultLanguage: parsed.defaultLanguage }
            : {}),
        },
        init,
      );
      return {
        data: {
          ok: true,
          brandId: updated.id,
          name: updated.name,
          slug: updated.slug,
          defaultLanguage: updated.defaultLanguage,
        },
        summary: `${updated.name} (${updated.defaultLanguage})`,
      };
    }
    case "archive_brand": {
      const parsed = OptBrand.extend({ archived: z.boolean() }).parse(args);
      const brand = await env.brandFor(parsed.brandId);
      if (parsed.archived) {
        const decision = await env.consent({
          title: `"${brand.name}" markası arşivlensin mi?`,
          detail:
            "Marka listelerden ve yeni işlerden kalkar; verileri silinmez, arşivden geri alınabilir.",
        });
        if (!decision.allowed) return denied(decision);
      }
      const updated = await c.brands.update(
        brand.id,
        { status: parsed.archived ? "archived" : "active" },
        init,
      );
      return {
        data: {
          ...(parsed.archived ? { allowed: true } : {}),
          ok: true,
          brandId: updated.id,
          status: updated.status,
        },
        summary: `${updated.name} ${parsed.archived ? "arşivlendi" : "arşivden çıkarıldı"}`,
        label: parsed.archived ? "Marka arşivlendi" : "Marka arşivden çıkarıldı",
      };
    }

    // --- kit ---
    case "get_brand_kit": {
      const { brandId } = OptBrand.parse(args);
      const brand = await env.brandFor(brandId);
      const kit = await c.brandKits.get(brand.id, init);
      return {
        data: {
          ok: true,
          brandId: brand.id,
          notes: kit.notes,
          palette: kit.palette,
          logos: kit.logos,
          fonts: kit.fonts,
          samples: kit.samples,
          avatarAssetId: kit.avatarAssetId ?? null,
          updatedAt: kit.updatedAt,
        },
        summary: `${brand.name}: ${kit.palette.length} renk, ${kit.logos.length} logo, ${kit.samples.length} örnek, notlar ${kit.notes.length} karakter`,
      };
    }

    // --- profile grid order ---
    case "reorder_posts": {
      const parsed = ReorderPostsInput.parse(args);
      const brand = await env.brandFor(parsed.brandId);
      const grid = await c.contents.reorderGrid(brand.id, { contentIds: parsed.contentIds }, init);
      return {
        data: { ok: true, brandId: brand.id, ...gridByTab(grid) },
        summary: `${brand.name}: ${parsed.contentIds.length} postun ızgara sırası değişti`,
      };
    }
    case "move_post": {
      const parsed = MovePostInput.parse(args);
      const brand = await env.brandFor(parsed.brandId);
      const grid = await c.contents.moveInGrid(
        brand.id,
        {
          contentId: parsed.contentId,
          ...(parsed.beforeId ? { beforeId: parsed.beforeId } : {}),
          ...(parsed.afterId ? { afterId: parsed.afterId } : {}),
        },
        init,
      );
      const moved = grid.items.find((i) => i.id === parsed.contentId);
      return {
        data: { ok: true, brandId: brand.id, ...gridByTab(grid) },
        summary: `${moved?.title ?? "Post"} ızgarada taşındı`,
      };
    }

    // --- settings ---
    case "get_brand_admin_settings": {
      const { brandId } = OptBrand.parse(args);
      const brand = await env.brandFor(brandId);
      const soft = async <T>(fn: () => Promise<T>): Promise<T | { error: string }> => {
        try {
          return await fn();
        } catch (error) {
          env.signal.throwIfAborted();
          if (error instanceof ApiError) {
            return {
              error:
                error.status === 403
                  ? "Sohbet ajanı bunu okuyamıyor (yalnızca sahibin uygulamasında)."
                  : error.message,
            };
          }
          throw error;
        }
      };
      const [planning, checks, aiSpend, series, locations] = await Promise.all([
        soft(() => c.planning.settings(brand.id, init)),
        soft(() => c.brandCheckSettings.get(brand.id, init)),
        soft(() => c.brandUsers.aiSpend(brand.id, {}, init)),
        soft(async () => {
          const s = await c.brandSeries.get(brand.id, init);
          return {
            settings: s.settings,
            families: (s.profile?.families ?? []).map((f) => ({
              id: f.id,
              name: f.name,
              share: f.share,
            })),
            updatedAt: s.updatedAt,
          };
        }),
        soft(() => c.publishLocations.list(brand.id, init)),
      ]);
      return {
        data: { ok: true, brandId: brand.id, planning, checks, aiSpend, series, locations },
        summary: brand.name,
      };
    }
    case "update_planning_settings": {
      const parsed = PlanningSettingsInput.parse(args);
      const brand = await env.brandFor(parsed.brandId);
      if (!parsed.sectorTags && !parsed.disabledCategories) {
        throw new Error("Değişecek bir alan ver (sectorTags ya da disabledCategories).");
      }
      const before = await c.planning.settings(brand.id, init);
      const saved = await c.planning.putSettings(
        brand.id,
        {
          sectorTags: [...new Set<SectorTag>(parsed.sectorTags ?? before.sectorTags)],
          disabledCategories: [
            ...new Set<SpecialDayCategory>(parsed.disabledCategories ?? before.disabledCategories),
          ],
        },
        init,
      );
      return {
        data: {
          ok: true,
          sectorTags: saved.sectorTags,
          disabledCategories: saved.disabledCategories,
        },
        summary: `${brand.name}: ${saved.sectorTags.join(", ") || "sektör yok"}`,
      };
    }
    case "update_check_settings": {
      const parsed = CheckSettingsInput.parse(args);
      const brand = await env.brandFor(parsed.brandId);
      const before = await c.brandCheckSettings.get(brand.id, init);
      const fold = (w: string) => w.toLocaleLowerCase("tr-TR");
      let words = parsed.bannedWords ?? before.bannedWords;
      const drop = new Set(parsed.removeBannedWords.map(fold));
      words = words.filter((w) => !drop.has(fold(w)));
      for (const w of parsed.addBannedWords) {
        if (!words.some((x) => fold(x) === fold(w))) words.push(w);
      }
      const seen = new Set<string>();
      words = words.filter((w) => {
        const k = fold(w);
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
      const body: BrandCheckSettingsPut = {
        disabledChecks: [
          ...new Set(
            (parsed.disabledChecks ?? before.disabledChecks).filter((id) =>
              (CHECK_IDS as readonly string[]).includes(id),
            ),
          ),
        ] as BrandCheckSettingsPut["disabledChecks"],
        bannedWords: words,
        strictness: parsed.strictness ?? before.strictness,
        autoFix: parsed.autoFix ?? before.autoFix,
      };
      const saved = await c.brandCheckSettings.put(brand.id, body, init);
      return {
        data: {
          ok: true,
          disabledChecks: saved.disabledChecks,
          bannedWords: saved.bannedWords,
          strictness: saved.strictness,
          autoFix: saved.autoFix,
        },
        summary: `${brand.name}: ${saved.strictness}, ${saved.bannedWords.length} yasaklı kelime`,
      };
    }
    case "set_brand_ai_cap": {
      const parsed = AiCapInput.parse(args);
      const brand = await env.brandFor(parsed.brandId);
      if (!parsed.remove && parsed.monthlyUsd === undefined) {
        throw new Error("monthlyUsd ver ya da sınırı kaldırmak için remove: true.");
      }
      const monthlyUsd = parsed.remove ? null : (parsed.monthlyUsd as number);
      const spend = await c.brandUsers
        .setAiCap(brand.id, { monthlyUsd }, init)
        .catch((e: unknown) => forbiddenAsUi(e, "Marka → Kullanıcılar → AI harcama"));
      return {
        data: {
          ok: true,
          monthlyCapUsd: spend.monthlyCapUsd,
          monthUsd: spend.month,
          remainingUsd: spend.remainingUsd,
          exhausted: spend.exhausted,
        },
        summary:
          monthlyUsd === null
            ? `${brand.name}: AI sınırı kaldırıldı`
            : `${brand.name}: aylık ${monthlyUsd} $`,
      };
    }
    case "update_series_settings": {
      const parsed = SeriesSettingsInput.parse(args);
      const brand = await env.brandFor(parsed.brandId);
      if (!parsed.disabledFamilies && !parsed.rhythm && !parsed.customGrounds) {
        throw new Error("Değişecek bir alan ver (disabledFamilies, rhythm ya da customGrounds).");
      }
      const before = await c.brandSeries.get(brand.id, init);
      const body: SeriesSettingsPut = {
        disabledFamilies: parsed.disabledFamilies ?? before.settings.disabledFamilies,
        rhythm: parsed.rhythm ?? before.settings.rhythm,
        customGrounds: parsed.customGrounds ?? before.settings.customGrounds,
      };
      if (body.rhythm === "custom" && (body.customGrounds ?? []).length === 0) {
        throw new Error("rhythm 'custom' için customGrounds ver (ör. ['dark','light']).");
      }
      const saved = await c.brandSeries.putSettings(brand.id, body, init);
      return {
        data: { ok: true, settings: saved.settings },
        summary: `${brand.name}: ritim ${saved.settings.rhythm}`,
      };
    }
    case "refresh_series_profile": {
      const { brandId } = OptBrand.parse(args);
      const brand = await env.brandFor(brandId);
      const job = await c.brandSeries.refresh(brand.id, init);
      return {
        data: { ok: true, jobId: job.id, status: job.status },
        summary: `${brand.name} seri profili (${job.id})`,
      };
    }
    case "add_publish_location": {
      const parsed = LocationInput.parse(args);
      const brand = await env.brandFor(parsed.brandId);
      const res = await c.publishLocations.add(
        brand.id,
        { id: parsed.id, name: parsed.name },
        init,
      );
      return { data: { ok: true, locations: res }, summary: `${parsed.name} eklendi` };
    }
    case "remove_publish_location": {
      const parsed = OptBrand.extend({ locationId: Id }).parse(args);
      const brand = await env.brandFor(parsed.brandId);
      const res = await c.publishLocations.remove(brand.id, parsed.locationId, init);
      return { data: { ok: true, locations: res }, summary: `${parsed.locationId} çıkarıldı` };
    }

    // --- products ---
    case "delete_product": {
      const parsed = OptBrand.extend({ product: Id }).parse(args);
      const brand = await env.brandFor(parsed.brandId);
      const product = await env.productRef(parsed.product, brand.id);
      const decision = await env.consent({
        title: `"${product.name}" ürünü silinsin mi?`,
        detail: `${brand.name} markasının ürünü kalıcı olarak silinecek (fotoğrafları medyada kalır). Geri alınamaz.`,
      });
      if (!decision.allowed) return denied(decision);
      await c.brandProducts.delete(brand.id, product.id, init);
      return {
        data: { allowed: true, ok: true, deletedProductId: product.id, name: product.name },
        summary: `${product.name} silindi`,
      };
    }

    // --- brand users ---
    case "list_brand_users": {
      const { brandId } = OptBrand.parse(args);
      const brand = await env.brandFor(brandId);
      const res = await c.brandUsers
        .list(brand.id, init)
        .catch((e: unknown) => forbiddenAsUi(e, "Marka → Kullanıcılar"));
      return {
        data: {
          ok: true,
          users: res.items.map((u) => ({
            id: u.id,
            name: u.name,
            username: u.username ?? null,
            email: u.email ?? null,
            role: u.role,
            roleLabel: u.roleLabel,
            status: u.status,
          })),
        },
        summary: `${brand.name}: ${res.items.length} kullanıcı`,
      };
    }
    case "add_brand_user": {
      const parsed = BrandUserInput.parse(args);
      const brand = await env.brandFor(parsed.brandId);
      const roleLabel = parsed.role === "client" ? "müşteri" : "marka admini";
      const decision = await env.consent({
        title: `${parsed.name} ${brand.name} markasına ${roleLabel} olarak eklensin mi?`,
        detail: `${parsed.email}${parsed.username ? ` · kullanıcı adı ${parsed.username}` : ""}\nHesap açılır ve tek kullanımlık bir davet bağlantısı üretilir; kişi şifresini daveti açınca belirler.`,
      });
      if (!decision.allowed) return denied(decision);
      const created = await c.brandUsers
        .create(
          brand.id,
          {
            name: parsed.name,
            email: parsed.email,
            role: parsed.role,
            ...(parsed.username ? { username: parsed.username } : {}),
          },
          init,
        )
        .catch((e: unknown) => forbiddenAsUi(e, "Marka → Kullanıcılar"));
      return {
        data: {
          allowed: true,
          ok: true,
          userId: created.user.id,
          name: created.user.name,
          role: created.user.role,
          invite: inviteData(created.invite),
        },
        summary: `${created.user.name} (${roleLabel}) eklendi`,
      };
    }
    case "invite_brand_user": {
      const parsed = OptBrand.extend({ userId: Id }).parse(args);
      const brand = await env.brandFor(parsed.brandId);
      const decision = await env.consent({
        title: "Yeni davet bağlantısı üretilsin mi?",
        detail: `${brand.name} markasındaki hesap (${parsed.userId}) için yeni tek kullanımlık davet; eski davetler geçersiz olur, kişi açınca yeni şifresini belirler.`,
      });
      if (!decision.allowed) return denied(decision);
      const res = await c.brandUsers
        .invite(brand.id, parsed.userId, init)
        .catch((e: unknown) => forbiddenAsUi(e, "Marka → Kullanıcılar"));
      return {
        data: {
          allowed: true,
          ok: true,
          userId: res.user.id,
          name: res.user.name,
          invite: inviteData(res.invite),
        },
        summary: `${res.user.name} için davet`,
      };
    }

    // --- plans ---
    case "reject_plan": {
      const parsed = z
        .object({ planId: Id.optional(), reason: z.string().trim().max(2_000).optional() })
        .parse(args);
      const plan = await planOf(env, parsed.planId);
      if (!["draft", "proposed"].includes(plan.status)) {
        throw new Error(`Bu plan reddedilemez (durum: ${plan.status}).`);
      }
      const decision = await env.consent({
        title: "Plan reddedilsin mi?",
        detail: `${plan.items.length} kalemlik plan reddedilecek; kalemleri üretime geçmez.${parsed.reason ? `\nNeden: ${parsed.reason.slice(0, 300)}` : ""}`,
      });
      if (!decision.allowed) return denied(decision);
      const rejected = await c.plans.reject(
        plan.id,
        parsed.reason ? { reason: parsed.reason } : {},
        init,
      );
      env.planChanged(rejected);
      return {
        data: { allowed: true, ok: true, planId: rejected.id, status: rejected.status },
        summary: "Plan reddedildi",
      };
    }
    case "add_plan_item": {
      const parsed = AddPlanItemInput.parse(args);
      if (!parsed.platforms || !parsed.contentType || !parsed.title) {
        throw new Error("platforms, contentType ve title gerekli.");
      }
      const plan = await planOf(env, parsed.planId);
      const ids = await productIds(env, parsed.products, plan.brandId);
      const updated = await c.plans.addItem(
        plan.id,
        {
          platforms: parsed.platforms,
          contentType: parsed.contentType,
          title: parsed.title,
          ...(parsed.date ? { date: parsed.date } : {}),
          ...(parsed.brief !== undefined ? { brief: parsed.brief } : {}),
          ...(parsed.pillar ? { pillar: parsed.pillar } : {}),
          ...(parsed.hook ? { hook: parsed.hook } : {}),
          ...(parsed.imageSlot ? { imageSlot: parsed.imageSlot } : {}),
          ...(parsed.imageBrief ? { imageBrief: parsed.imageBrief } : {}),
          ...(ids ? { productIds: ids } : {}),
          ...(parsed.generate !== undefined ? { generate: parsed.generate } : {}),
        },
        init,
      );
      env.planChanged(updated);
      const added = updated.items[updated.items.length - 1];
      return {
        data: { ok: true, itemId: added?.id ?? null, ...planRow(updated) },
        summary: `"${parsed.title}" eklendi`,
      };
    }
    case "update_plan_item": {
      const parsed = UpdatePlanItemInput.parse(args);
      const plan = await planOf(env, parsed.planId);
      itemOf(plan, parsed.itemId);
      if (parsed.date && !IsoDay.safeParse(parsed.date).success) {
        throw new Error("Tarih YYYY-MM-DD olmalı.");
      }
      const ids = await productIds(env, parsed.products, plan.brandId);
      const patch: PlanItemPatch = {
        ...(parsed.date !== undefined ? { date: parsed.date ? parsed.date : null } : {}),
        ...(parsed.platforms ? { platforms: parsed.platforms } : {}),
        ...(parsed.contentType ? { contentType: parsed.contentType } : {}),
        ...(parsed.title ? { title: parsed.title } : {}),
        ...(parsed.brief !== undefined ? { brief: parsed.brief } : {}),
        ...(parsed.pillar !== undefined ? { pillar: parsed.pillar || null } : {}),
        ...(parsed.hook !== undefined ? { hook: parsed.hook || null } : {}),
        ...(parsed.imageSlot ? { imageSlot: parsed.imageSlot } : {}),
        ...(parsed.imageBrief !== undefined ? { imageBrief: parsed.imageBrief || null } : {}),
        ...(ids ? { productIds: ids } : {}),
        ...(parsed.generate !== undefined ? { generate: parsed.generate } : {}),
      };
      if (Object.keys(patch).length === 0) throw new Error("Değişecek bir alan ver.");
      const updated = await c.plans.updateItem(plan.id, parsed.itemId, patch, init);
      env.planChanged(updated);
      const item = itemOf(updated, parsed.itemId);
      return {
        data: {
          ok: true,
          item: { id: item.id, date: item.date, title: item.title, status: item.status },
        },
        summary: `"${item.title}" güncellendi`,
      };
    }
    case "remove_plan_item": {
      const parsed = z.object({ planId: Id.optional(), itemId: Id }).parse(args);
      const plan = await planOf(env, parsed.planId);
      const item = itemOf(plan, parsed.itemId);
      const decision = await env.consent({
        title: `"${item.title}" plandan çıkarılsın mı?`,
        detail: `${item.date ?? "tarihsiz"} · ${item.contentType}. Tasarımı olmayan taslak postu çöpe gider (Silinenler'den geri alınabilir); tasarımı olan post panoda kalır.`,
      });
      if (!decision.allowed) return denied(decision);
      const res = await c.plans.removeItem(plan.id, item.id, init);
      env.planChanged(res.plan);
      return {
        data: {
          allowed: true,
          ok: true,
          removedItemId: item.id,
          trashedContentId: res.trashedContentId,
          ...planRow(res.plan),
        },
        summary: `"${item.title}" çıkarıldı`,
      };
    }

    // --- schedules ---
    case "list_schedules": {
      const parsed = ListSchedulesInput.parse(args);
      const brandId = await env.brandIdOrNull(parsed.brandId);
      const res = await c.schedules.list(
        {
          limit: parsed.limit,
          ...(brandId ? { brandId } : {}),
          ...(parsed.contentId ? { contentId: parsed.contentId } : {}),
          ...(parsed.status !== "any" ? { status: parsed.status } : {}),
          ...(parsed.from ? { from: toIso(parsed.from) } : {}),
          ...(parsed.to ? { to: toIso(parsed.to) } : {}),
        },
        init,
      );
      const items = [...res.items].sort((a, b) => a.scheduledAt.localeCompare(b.scheduledAt));
      return {
        data: {
          ok: true,
          schedules: items.map((s) => ({
            id: s.id,
            contentId: s.contentId,
            brandId: s.brandId,
            platform: s.platform,
            socialAccountId: s.socialAccountId,
            scheduledAt: s.scheduledAt,
            status: s.status,
            lastError: s.lastError ?? null,
          })),
        },
        summary: `${items.length} zamanlama`,
      };
    }
    case "cancel_schedule": {
      const { scheduleId } = z.object({ scheduleId: Id }).parse(args);
      const s = await c.schedules.get(scheduleId, init);
      if (s.status !== "pending") {
        throw new Error(`Bu zamanlama iptal edilemez (durum: ${s.status}).`);
      }
      const [content, account] = await Promise.all([
        c.contents.get(s.contentId, init).catch(() => null),
        c.socialAccounts.get(s.socialAccountId, init).catch(() => null),
      ]);
      const decision = await env.consent({
        title: "Zamanlanmış yayın iptal edilsin mi?",
        detail: `"${content?.title ?? s.contentId}" · ${account ? `${account.handle} (${s.platform})` : s.platform} · ${s.scheduledAt}. Post bu zamanda yayımlanmaz.`,
      });
      if (!decision.allowed) return denied(decision);
      const cancelled = await c.schedules.cancel(s.id, init);
      return {
        data: { allowed: true, ok: true, scheduleId: cancelled.id, status: cancelled.status },
        summary: `${content?.title ?? s.contentId} iptal edildi`,
      };
    }
    case "reschedule": {
      const parsed = z.object({ scheduleId: Id, scheduledAt: IsoTime }).parse(args);
      const at = toIso(parsed.scheduledAt);
      if (Date.parse(at) <= Date.now()) throw new Error("Yeni zaman gelecekte olmalı.");
      const s = await c.schedules.get(parsed.scheduleId, init);
      if (s.status !== "pending") {
        throw new Error(`Yalnızca bekleyen bir yayının saati değişir (durum: ${s.status}).`);
      }
      const updated = await c.schedules.update(s.id, { scheduledAt: at }, init);
      return {
        data: {
          ok: true,
          scheduleId: updated.id,
          from: s.scheduledAt,
          scheduledAt: updated.scheduledAt,
          status: updated.status,
        },
        summary: `${s.platform} · ${updated.scheduledAt}`,
      };
    }
    case "preflight_schedule": {
      const parsed = z
        .object({
          contentId: Id,
          socialAccountIds: z.array(Id).max(10).optional(),
          scheduledAt: IsoTime.optional(),
        })
        .parse(args);
      const res = await c.schedules.preflight(
        {
          contentId: parsed.contentId,
          ...(parsed.socialAccountIds?.length ? { socialAccountIds: parsed.socialAccountIds } : {}),
          ...(parsed.scheduledAt ? { scheduledAt: toIso(parsed.scheduledAt) } : {}),
        },
        init,
      );
      const problems = res.errors.length + res.targets.reduce((n, t) => n + t.errors.length, 0);
      return {
        data: {
          ok: true,
          publishable: res.ok,
          mode: res.mode,
          errors: res.errors.map((e) => e.message),
          targets: res.targets.map((t) => ({
            socialAccountId: t.socialAccountId,
            platform: t.platform,
            handle: t.handle,
            kind: t.kind,
            ok: t.ok,
            errors: t.errors.map((e) => e.message),
            warnings: t.warnings.map((e) => e.message),
          })),
        },
        summary: res.ok ? "Yayına uygun" : `${problems} sorun`,
      };
    }

    // --- special days ---
    case "list_special_day_overrides": {
      const res = await c.planning.overrides(init);
      return {
        data: { ok: true, overrides: res.overrides, updatedAt: res.updatedAt },
        summary: `${res.overrides.length} yıl düzeltilmiş`,
      };
    }
    case "set_special_day_override": {
      const parsed = OverrideInput.parse(args);
      const day = (v: string | undefined, label: string): string | null | undefined => {
        if (v === undefined) return undefined;
        if (v === "") return null;
        if (!IsoDay.safeParse(v).success || !v.startsWith(`${parsed.year}-`)) {
          throw new Error(`${label} ${parsed.year} yılı içinde YYYY-MM-DD olmalı.`);
        }
        return v;
      };
      const ramazan = day(parsed.ramazanBayrami, "Ramazan Bayramı");
      const kurban = day(parsed.kurbanBayrami, "Kurban Bayramı");
      if (!parsed.remove && ramazan === undefined && kurban === undefined) {
        throw new Error("ramazanBayrami, kurbanBayrami ya da remove: true ver.");
      }
      const current = await c.planning.overrides(init);
      const others = current.overrides.filter((o) => o.year !== parsed.year);
      const prev = current.overrides.find((o) => o.year === parsed.year);
      const next = parsed.remove
        ? null
        : {
            year: parsed.year,
            ramazanBayrami: ramazan === undefined ? (prev?.ramazanBayrami ?? null) : ramazan,
            kurbanBayrami: kurban === undefined ? (prev?.kurbanBayrami ?? null) : kurban,
          };
      const list = [
        ...others,
        ...(next && (next.ramazanBayrami || next.kurbanBayrami) ? [next] : []),
      ].sort((a, b) => a.year - b.year);
      const saved = await c.planning.putOverrides({ overrides: list }, init);
      return {
        data: { ok: true, overrides: saved.overrides },
        summary: next
          ? `${parsed.year} bayram tarihleri düzeltildi`
          : `${parsed.year} düzeltmesi kaldırıldı`,
      };
    }
    default:
      throw new Error(`Bilinmeyen araç: ${name}`);
  }
}

/** Most tiles per tab a grid answer lists (the first ones: the grid's top). */
const GRID_LIST_LIMIT = 60;

/**
 * The brand's grid per profile tab, first tile (top left) first: what the chat reads back after
 * a reorder (`gridIndex` counts from 1 within the tab).
 */
export function gridByTab(grid: GridOrder): Record<string, unknown> {
  const tabs = { gonderiler: [] as unknown[], reels: [] as unknown[], hikayeler: [] as unknown[] };
  const counts = { gonderiler: 0, reels: 0, hikayeler: 0 };
  for (const item of grid.items) {
    const tab = item.type === "reel" ? "reels" : item.type === "story" ? "hikayeler" : "gonderiler";
    counts[tab] += 1;
    if (tabs[tab].length < GRID_LIST_LIMIT)
      tabs[tab].push({
        gridIndex: counts[tab],
        id: item.id,
        title: item.title,
        type: item.type,
        status: item.status,
      });
  }
  return { grid: tabs, gridCounts: counts };
}
