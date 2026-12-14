/**
 * Shared, provider-agnostic Studio chat tools.
 *
 * Used identically by:
 * - Direct Gemini API (`functionDeclarations` -> `StudioToolExecutor.execute`),
 * - Claude Code CLI (via local MCP bridge `mcp__studio__*`),
 * - Gemini CLI (via local MCP bridge).
 *
 * Every call emits a `tool_step` part (`running` -> `done` / `error`) on the
 * assistant message. Destructive / publishing actions emit a `consent` card
 * (`state: "pending"`) and poll `workerTurns.message(runId)` until the owner
 * allows or denies it, or the 5-minute consent window expires. `ask_user` holds
 * the call the same way until the owner answers its question (10 minutes).
 * `view_alias`, `list_aliases` (thumbnails) and `view_post` return pictures
 * (`images`), which the MCP server sends as image content blocks (A5).
 */
import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  type AgentEffort,
  ApiError,
  type ApprovalTarget,
  type Asset,
  AssetOrientation,
  aiCallCostUsd,
  type BrandProduct,
  type BrandUpdate,
  type Content,
  type ContentGeneratePayload,
  ContentStatus,
  ContentType,
  captionVoiceLines,
  chatOnlyEngineOf,
  checkPlanPeriod,
  computeContentHash,
  DEFAULT_IMAGE_ATTEMPTS,
  DEFAULT_IMAGE_MODEL,
  type EngineSource,
  ESTIMATE_CONFIRM_THRESHOLD,
  elevenLabsCostUsd,
  engineNotReadyError,
  GenerationEngine,
  IMAGE_ASPECT_RATIOS,
  ImageOccasion,
  imageOutputTokens,
  isHandMadeItem,
  isStrongSimilarity,
  isTerminalJobStatus,
  type Job,
  MAX_GENERATION_VARIANTS,
  MAX_IMAGE_ATTEMPTS,
  MAX_IMAGE_VARIANTS,
  MAX_PLAN_ITEM_PRODUCTS,
  MAX_QUESTIONS_PER_CARD,
  OccasionTextArea,
  OccasionTone,
  type Plan,
  type PlanningContext,
  type PlanProposalPut,
  Platform,
  PRODUCT_PACKAGING_LABELS_TR,
  PRODUCT_PHOTO_KIND_LABELS_TR,
  ProductPosition,
  planItemSimilarities,
  productPhotoAngle,
  type QuestionPart,
  resolveGenerationEngine,
  type SlotImageRequest,
  slugify,
  type ToolStepDetail,
} from "@studio/contract";
import { readCanvas } from "@studio/design-kit/canvas";
import { detectDeviceFramesInSlide } from "@studio/design-kit/device-frames";
import { z } from "zod";
import { isTransientApiError, type StudioApi } from "../api.ts";
import { abortableSleep } from "../claude/gate.ts";
import type { TurnWaits } from "../claude/turn-waits.ts";
import { goesToPostTemplate, slotImageAspectRatio } from "../generate/wecra/post-template.ts";
import { assessPhotoQuality, type PhotoQuality } from "../image/photo-quality.ts";
import { type ProductPhotoRef, selectProductReferences } from "../image/references.ts";
import type { Logger } from "../log.ts";
import { silentLogger } from "../log.ts";
import { prepareModelImage } from "../media.ts";
import { ELEVENLABS_DEFAULT_MODEL } from "../video/tts.ts";
import {
  BRAND_ADMIN_CONSENT_TOOLS,
  BRAND_ADMIN_STEP_LABELS,
  BRAND_ADMIN_TOOLS,
  type BrandAdminToolEnv,
  isBrandAdminTool,
  runBrandAdminTool,
} from "./brand-admin-tools.ts";
import {
  addSocialAccountTool,
  BRAND_SETUP_TOOLS,
  type BrandSetupToolEnv,
  createProductTool,
  importMediaFromUrlTool,
  inspectInstagramTool,
  inspectWebsiteTool,
  updateBrandKitTool,
  updateProductTool,
} from "./brand-setup-tools.ts";
import {
  analyzeBriefs,
  answerLines,
  assumptionLine,
  BLOCKING_GAPS,
  BRIEF_GAP_LABELS,
  type BriefAnswer,
  type BriefGap,
  type BriefGapKind,
  type BriefItem,
  type BriefLine,
  type BriefMessage,
  briefHistory,
  briefQuestionId,
  briefQuestions,
  hasProductIntent,
  type PriorBriefAnswer,
  priorAnswerFor,
  priorBriefAnswers,
  withLines,
} from "./brief-gaps.ts";
import {
  CANVAS_TOOLS,
  type CanvasToolEnv,
  canvasEditTool,
  canvasOutlineTool,
  canvasScreenshotTool,
} from "./canvas-tools.ts";
import {
  CONTENT_MEDIA_STEP_LABELS,
  CONTENT_MEDIA_TOOL_NAMES,
  CONTENT_MEDIA_TOOLS,
  runContentMediaTool,
} from "./content-media-tools.ts";
import {
  DEVICE_FRAME_INPUT_SCHEMA,
  DeviceFrameInput,
  deviceFrameSummary,
  type OwnerMessage,
  resolveDeviceFrameRequest,
} from "./device-frame.ts";
import {
  ENGAGEMENT_TOOL_LABELS,
  ENGAGEMENT_TOOL_NAMES,
  ENGAGEMENT_TOOLS,
  executeEngagementTool,
} from "./engagement-tools.ts";
import { estimateLine } from "./estimate-text.ts";
import { compactPlanSchedule, planScheduleDetail } from "./plan-schedule.ts";
import {
  historyBlock,
  planItemDetails,
  similarityDetails,
  similarityReport,
  specialDaysBlock,
} from "./planning.ts";
import { PRODUCT_SCENE_DECLINED, productSceneSlot } from "./product-post.ts";
import { profileFacts } from "./prompt.ts";
import { PUBLISH_TOOLS, setPublishDetailsTool } from "./publish-tools.ts";
import {
  CHAT_CONTENT_TYPES,
  CHAT_PLATFORMS,
  convertPlan,
  type KnownAlias,
  toQuestionPart,
} from "./schema.ts";
import type { Skill } from "./skills.ts";
import {
  generateFromTemplateTool,
  listTemplatesTool,
  repurposeContentTool,
  TEMPLATE_TOOLS,
  type TemplateBriefGate,
  type TemplateToolEnv,
} from "./template-tools.ts";
import { type LedgerEntry, ToolCallLedger, toolCallKey } from "./tool-ledger.ts";
import {
  installToolTool,
  listToolsTool,
  TOOL_MANAGER_TOOLS,
  type ToolManagerToolEnv,
} from "./tool-manager-tools.ts";
import type { FetchLike, LookupLike } from "./web-inspect.ts";
import { conversationWorkDir } from "./workdir.ts";
import { RunClosedError, type TurnWriter } from "./writer.ts";

export interface ToolJsonSchema {
  type: "object" | "string" | "number" | "integer" | "boolean" | "array";
  description?: string;
  properties?: Record<string, ToolJsonSchema>;
  required?: readonly string[];
  items?: ToolJsonSchema;
  enum?: readonly string[];
}

export interface StudioToolDefinition {
  name: string;
  description: string;
  inputSchema: ToolJsonSchema;
}

export const DEFAULT_CONSENT_POLL_MS = 400;
export const DEFAULT_CONSENT_TIMEOUT_MS = 5 * 60_000;
/** `ask_user` waits this long for the owner's answer, then the turn ends gracefully. */
export const DEFAULT_ASK_TIMEOUT_MS = 10 * 60_000;
export const DEFAULT_JOB_POLL_MS = 3_000;

export const STUDIO_TOOLS: readonly StudioToolDefinition[] = [
  {
    name: "list_brands",
    description:
      "Stüdyodaki aktif markaları listeler (id, ad, slug, varsayılan dil). Konuşmanın markası yoksa veya marka seçmek gerektiğinde kullan.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "get_brand_profile",
    description:
      "Bir markanın ayrıntılarını ve onaylı marka profilini (ses tonu, tasarım kuralları, gerçekler/facts) okur.",
    inputSchema: {
      type: "object",
      properties: {
        brandId: {
          type: "string",
          description: "Marka id'si (boş bırakılırsa konuşmanın markası kullanılır).",
        },
      },
    },
  },
  {
    name: "set_conversation_brand",
    description:
      "Henüz markası olmayan bir konuşmaya marka bağlar (yalnızca konuşmanın markası boşken bir kez çağrılabilir).",
    inputSchema: {
      type: "object",
      required: ["brandId"],
      properties: {
        brandId: {
          type: "string",
          description: "Bağlanacak markanın id'si ya da slug'ı.",
        },
      },
    },
  },
  {
    name: "propose_plan",
    description:
      "Belirli bir dönem (hafta/ay) için içerik planı önerir ya da açık planı günceller. Sohbete etkileşimli plan kartı ekler.",
    inputSchema: {
      type: "object",
      required: ["title", "periodStart", "periodEnd", "summary", "items"],
      properties: {
        brandId: {
          type: "string",
          description: "Konuşmanın henüz markası yoksa seçilen markanın id'si.",
        },
        title: {
          type: "string",
          description: "Plan başlığı, ör. 'MTM Agro — Kasım 2026'.",
        },
        periodStart: {
          type: "string",
          description: "Başlangıç tarihi (YYYY-MM-DD).",
        },
        periodEnd: {
          type: "string",
          description: "Bitiş tarihi (YYYY-MM-DD).",
        },
        summary: {
          type: "string",
          description: "Planın stratejik özeti.",
        },
        items: {
          type: "array",
          description: "Plandaki post kalemleri (en az 1, en çok 60).",
          items: {
            type: "object",
            required: ["platforms", "contentType", "title", "brief"],
            properties: {
              date: {
                type: "string",
                description: "Planlanan yayın günü (YYYY-MM-DD).",
              },
              platforms: {
                type: "array",
                items: { type: "string", enum: CHAT_PLATFORMS },
                description: "Hedef platformlar (instagram, facebook, linkedin).",
              },
              contentType: {
                type: "string",
                enum: CHAT_CONTENT_TYPES,
                description: "İçerik türü (post, carousel, story).",
              },
              title: { type: "string", description: "Kısa Türkçe başlık." },
              brief: {
                type: "string",
                description: "Postun ana mesajı, metin yönü ve varsa çağrı (2-4 cümle).",
              },
              pillar: {
                type: "string",
                description: "İçerik sütunu (ör. ürün tanıtımı, uygulama ipuçları).",
              },
              hook: {
                type: "string",
                description:
                  "Postun açılış cümlesi (kanca, tek satır); geçmiş postların kancalarından farklı.",
              },
              imageSlot: {
                type: "string",
                enum: ["none", "user_upload", "ai_generate"],
                description:
                  "Görsel yuvası beklentisi. Ürünlü kalemler (products) her zaman ai_generate olur: ürün sahnesi yapay zekâyla üretilir (kod uygular; none verilse de).",
              },
              imageBrief: {
                type: "string",
                description: "Görselin ne göstermesi gerektiği (none ise boş).",
              },
              imageAliases: {
                type: "array",
                items: { type: "string" },
                description: "Kullanıcının istediği @takma adlar (@ olmadan).",
              },
              products: {
                type: "array",
                items: { type: "string" },
                description:
                  "Postun konusu olan ürünler (@ürün; slug, ad ya da id; en çok 4): kullanıcının @ile andığı ya da brief'in anlattığı ürünler. Ürün bilgileri tasarıma, fotoğrafları AI görsele (birebir tarif) gider.",
              },
              imageView: {
                type: "string",
                description: "AI görselde ürünün hangi yüzü (sol, arka, önden…); boşsa fark etmez.",
              },
              templateId: {
                type: "string",
                description:
                  "Bu post markanın bir şablonuyla yapılacaksa şablon id'si (list_templates; aynı tür). Yerleşim aynen kalır, AI alanları brief'ten doldurur.",
              },
              generate: {
                type: "boolean",
                description:
                  "false: postu kullanıcı hazır getirecek (kendi görseli ve metni); Studio tasarlamaz, plan kabul edilince yalnızca taslağı açılır. Varsayılan true (Studio tasarlar).",
              },
            },
          },
        },
      },
    },
  },
  {
    name: "get_planning_context",
    description:
      "Bir dönemi planlamadan önce: o dönemin Türkiye özel günlerini (markanın sektör etiketleriyle; önem, hazırlık süresi, ton) ve markanın son üç ayının özetini (postlar, sütunlar, kancalar, reddedilen ve silinen konular) getirir.",
    inputSchema: {
      type: "object",
      required: ["periodStart", "periodEnd"],
      properties: {
        periodStart: { type: "string", description: "Dönem başlangıcı (YYYY-MM-DD)." },
        periodEnd: { type: "string", description: "Dönem sonu (YYYY-MM-DD)." },
        brandId: {
          type: "string",
          description: "Marka id'si (boş bırakılırsa konuşmanın markası kullanılır).",
        },
      },
    },
  },
  {
    name: "ask_user",
    description:
      'Kullanıcıya sohbette seçenekli bir soru kartı gösterir ve cevabını bekler; cevaplar bu aracın sonucu olarak gelir. Birkaç karar gerekiyorsa hepsini TEK çağrıda `questions` ile sor (en çok 4 ilgili soru; kart sayfalı gösterilir, cevaplar birlikte gelir). Her soruda 2–4 seçenek ver, önerdiğin seçeneği ilk sıraya koy ve `recommended: true` işaretle (etiketine "(Önerilen)" yazma, kart kendisi ekler), her seçeneğe tek satırlık `description` yaz. Kart her soruya "Diğer" satırı ekler (serbest metin, `allowText` varsayılan evet). Kendin makul biçimde karar verebileceğin şeyi sorma. Kullanıcı bir soruyu atlayabilir (`skipped: true`): o zaman makul bir varsayımla devam et ve yanıtta belirt. Uzun süre cevap gelmezse sonuç `answered: false` olur: o zaman turu kısa bir cümleyle bitir (cevap gelince yeni tur başlar).',
    inputSchema: {
      type: "object",
      properties: {
        questions: {
          type: "array",
          description: "Sorular (1–4, aynı kartta). Tek soru için de bunu kullan.",
          items: {
            type: "object",
            required: ["question"],
            properties: {
              header: {
                type: "string",
                description: 'Sorunun çok kısa adı (en çok 12 karakter; ör. "Motor", "Adet").',
              },
              question: { type: "string", description: "Net Türkçe soru." },
              options: {
                type: "array",
                description:
                  "2–4 seçenek; önerilen ilk sırada. Boşsa yalnızca serbest metin cevabı beklenir.",
                items: {
                  type: "object",
                  required: ["label"],
                  properties: {
                    id: { type: "string", description: "Kısa anahtar (a-z0-9_-); boşsa üretilir." },
                    label: { type: "string", description: "Kısa seçenek adı." },
                    description: {
                      type: "string",
                      description: "Seçeneğin ne demek olduğunu anlatan tek satır.",
                    },
                    recommended: {
                      type: "boolean",
                      description: "Önerdiğin seçenek (yalnızca biri).",
                    },
                    preview: {
                      type: "string",
                      description:
                        "İsteğe bağlı küçük önizleme (düz metin / tek aralıklı taslak; en çok 2000 karakter).",
                    },
                  },
                },
              },
              multiple: { type: "boolean", description: "Birden fazla seçenek seçilebilsin mi." },
              allowText: {
                type: "boolean",
                description: '"Diğer" satırıyla serbest metin cevabı (varsayılan evet).',
              },
            },
          },
        },
        question: {
          type: "string",
          description:
            "Eski biçim: tek soru (`questions` yerine). Yeni sorularda `questions` kullan.",
        },
        options: {
          type: "array",
          description: "Eski biçim: `question` için seçenekler.",
          items: {
            type: "object",
            required: ["label"],
            properties: {
              id: { type: "string" },
              label: { type: "string" },
              description: { type: "string" },
              recommended: { type: "boolean" },
              preview: { type: "string" },
            },
          },
        },
        multiple: { type: "boolean", description: "Eski biçim: çoklu seçim." },
        allowText: { type: "boolean", description: "Eski biçim: serbest metin (varsayılan evet)." },
      },
    },
  },
  {
    name: "list_aliases",
    description:
      "Sohbete eklenen dosyaları @takma adlarıyla listeler (tür, boyut, dosya adı). `withThumbnails: true` ile görsellerin küçük önizlemelerini de gösterir.",
    inputSchema: {
      type: "object",
      properties: {
        withThumbnails: {
          type: "boolean",
          description: "Görsellerin küçük önizlemeleri de gelsin mi (en fazla 8).",
        },
      },
    },
  },
  {
    name: "view_alias",
    description: "Sohbetteki bir görsele @takma adıyla bakar (görseli gösterir).",
    inputSchema: {
      type: "object",
      required: ["alias"],
      properties: {
        alias: { type: "string", description: "Takma ad, ör. 'image' ya da '@image-1'." },
      },
    },
  },
  {
    name: "list_contents",
    description:
      "Markanın son postlarını / içeriklerini durumlarıyla birlikte listeler. Bir markanın postları profil ızgarasının sırasıyla gelir (gridIndex: postun Gönderiler / Reels / Hikâyeler sekmesindeki yeri, 1 sol üst).",
    inputSchema: {
      type: "object",
      properties: {
        brandId: { type: "string", description: "Marka id'si (boşsa konuşmanın markası)." },
        status: {
          type: "string",
          enum: [
            "draft",
            "in_review",
            "approved",
            "scheduled",
            "publishing",
            "published",
            "failed",
          ],
        },
        type: { type: "string", enum: ["post", "carousel", "story", "reel"] },
        limit: {
          type: "integer",
          description: "En fazla kaç içerik dönsün (1..100, varsayılan 20).",
        },
      },
    },
  },
  {
    name: "get_content",
    description:
      "Tek bir postu ve mevcut tasarım sürümünü (slaytlar, başlık, caption, onay durumu) okur.",
    inputSchema: {
      type: "object",
      required: ["contentId"],
      properties: {
        contentId: { type: "string", description: "İçerik id'si." },
        version: { type: "integer", description: "Belirli bir sürüm numarası (boşsa son sürüm)." },
      },
    },
  },
  {
    name: "view_post",
    description:
      "Bir postun render edilmiş slaytlarını sana görsel olarak gösterir (en fazla 10 slayt). Sürüm verilmezse güncel sürüm. `show: true` ile postun kartı kullanıcıya da sohbette gösterilir.",
    inputSchema: {
      type: "object",
      required: ["contentId"],
      properties: {
        contentId: { type: "string", description: "İçerik id'si." },
        version: { type: "integer", description: "Sürüm numarası (boşsa güncel sürüm)." },
        show: {
          type: "boolean",
          description:
            "true: postun kartı yanıtta kullanıcıya da gösterilir. Kullanıcı bir postu sorduğunda ya da görmek istediğinde ver; kendi kontrolün için bakıyorsan verme.",
        },
      },
    },
  },
  {
    name: "generate_post",
    description:
      "Post tasarım üretimini başlatır (`content.generate` işi kuyruğa alınır; tasarım burada yapılmaz). Ya kabul edilmiş bir plan kalemi (`planItemId`) ya da yeni bir brief ver. Çağırmadan önce kullanıcıya hangi motorla (`engine`) ve kaç varyant (`variants`, en çok 4) üretileceğini sor; kullanıcı söylediyse ya da markanın varsayılan motoru varsa sorma. `html`, `wecra`, `svg` ve `code` motorları çalışır (`wecra`: tasarım Mac'teki Wecra tuvalinde boş belgeden Wecra'nın kendi araçlarıyla yapılır, post tuvalde düzenlenebilir; Mac uygulaması açık olmalı. `svg`: her slayt vektör olarak yazılır; hızlı, ucuz, aynı sonuç. `code`: ajan bütün slaytları çizen tek bir Python programı yazar (Pillow, skia, numpy, OpenCV; degrade, doku, ışık, maske, gölge gibi efektler), program Mac'te kapalı bir alanda çalışır; ilk kullanımda Python ortamı birkaç dakikada kurulur. `svg` ve `code` postları yalnızca sohbetten `revise_post` ile düzenlenir, tuvalde açılmaz; Reels üretmezler). Her varyant ayrı bir post ve ayrı bir iştir. Sonuç iş kimliklerini döner; bitmesini `wait_jobs` ile bekle. AI görsel yuvası (`imageSlot: ai_generate`) varsa araç, tasarımla birlikte görseli de üretmek için tek bir ücretli izin kartı gösterir; izin verilirse her postun tasarımı hazır olunca yuvası ürün görseli hattıyla (ürün fotoğraflarından birebir tarif → üretim → yapay zekâ kontrolü) üretilir ve gerekirse kendiliğinden yeniden denenir; en iyi görsel yuvaya kendiliğinden yerleşir, kontrol raporu sohbete kart olarak düşer (sahibe ayrıca sorulmaz). İzin verilmezse post yine üretilir, yuva boş kalır. Brief'te uydurulmaması gereken bir bilgi (ürün, fiyat / oran, tarih / koşul, iletişim) marka bilgisinde ve sohbette yoksa araç tek bir soru kartıyla sorar ve cevabı brief'e yazıp üretir.",
    inputSchema: {
      type: "object",
      properties: {
        brandId: {
          type: "string",
          description:
            "Marka id'si ya da slug'ı (boşsa konuşmanın markası; markasız konuşmada gerekli).",
        },
        planItemId: { type: "string", description: "Kabul edilmiş plan kaleminin id'si." },
        brief: { type: "string", description: "Plan kalemi yoksa: postun ana mesajı ve içeriği." },
        title: { type: "string", description: "Kısa başlık." },
        type: { type: "string", enum: ["post", "carousel", "story"] },
        platforms: {
          type: "array",
          items: { type: "string", enum: ["instagram", "facebook", "linkedin"] },
        },
        imageSlot: { type: "string", enum: ["none", "user_upload", "ai_generate"] },
        imageBrief: {
          type: "string",
          description: "Görsel tarifi; kullanıcı görseli için başına @takma-ad yaz.",
        },
        instructions: { type: "string", description: "Bu üretim için ek talimat." },
        picture: {
          type: "string",
          description:
            "Kullanıcının seçtiği hazır görsel: sohbette üretilmiş ya da yüklenmiş görselin takma adı (ör. '@gorsel-3'). Post / story bu görselle kurulur, yeni görsel üretilmez ve ücret çıkmaz (imageSlot ve imageBrief verme). Story'de görsel tam kadraj zemin olur, logo ve metin şablonla üstüne yerleşir; özel gün ise `occasion` da ver.",
        },
        engine: {
          type: "string",
          enum: ["wecra", "html", "svg", "code"],
          description:
            "Tasarım motoru: kullanıcının seçtiği (Wecra, HTML, SVG, Kod); boşsa markanın varsayılanı, o da yoksa html. Dört motor da hazır.",
        },
        variants: {
          type: "integer",
          description:
            "Kaç varyant üretilsin (1-4, varsayılan 1). Her varyant ayrı bir post olur; yapay zekâ görseli üretilecekse her görsel ücretlidir.",
        },
        products: {
          type: "array",
          items: { type: "string" },
          description:
            "Postun konusu olan ürünler: @ad (ör. 'boro', '@venta-boro') ya da ürün id'si. Ürünlerin bilgileri tasarıma gider; AI görsel yuvası varsa görsel bu ürünlerin fotoğraflarıyla, birebir üretilir.",
        },
        aiImage: {
          type: "boolean",
          description:
            "AI görsel yuvası (imageSlot ai_generate) olan postlarda yuvanın ürün görseli hattıyla doldurulması. Varsayılan true: araç tek bir ücretli izin kartı gösterir ('Ürün görseli de üreteyim mi? Ücretli: …'), kart bütün varyantların yuvalarını kapsar. Kullanıcı görsel istemediğini zaten söylediyse false ver (kart çıkmaz, yuva boş kalır).",
        },
        imageView: {
          type: "string",
          description:
            "AI görseli için ürünün hangi yüzü (ör. 'sola bakan', 'arka', 'önden'); uygun ürün fotoğrafları referans seçilir.",
        },
        imageStyle: {
          type: "string",
          description:
            "AI görselinin stili (ör. 'vintage', 'retro'); boşsa markanın görsel stili ön ayarı, '' = stil yok.",
        },
        occasion: {
          type: "object",
          description:
            "Özel gün içeriği (bayram, anma, kandil, toplumsal gün, geçmiş olsun / başsağlığı): AI görseli ajansın özel gün temel tarifiyle üretilir (tek, tam kadraj, yazısız sinematik fotoğraf; güne göre palet). `imageBrief`'e yalnızca kullanıcının özel isteğini yaz; isteği yoksa boş bırak. Başlığı günün adı olan story'lerde verilmese de gün tanınır.",
          required: ["name"],
          properties: {
            name: { type: "string", description: "Günün adı (ör. 'Regaip Kandili')." },
            tone: { type: "string", enum: [...OccasionTone.options] },
            textArea: { type: "string", enum: [...OccasionTextArea.options] },
            brandWorld: { type: "string" },
          },
        },
        deviceFrame: DEVICE_FRAME_INPUT_SCHEMA,
      },
    },
  },
  {
    name: "list_products",
    description:
      "Markanın ürünlerini @adlarıyla (ör. @boro) listeler: ad, kategori, kısa açıklama, fotoğraf sayısı.",
    inputSchema: {
      type: "object",
      properties: {
        brandId: { type: "string", description: "Marka id'si (boşsa konuşmanın markası)." },
      },
    },
  },
  {
    name: "get_product",
    description:
      "Bir ürünün bütün bilgilerini ve fotoğraflarını (ön, arka, yan etiket… açı ipuçlarıyla) getirir. `withPhotos: true` ile fotoğrafların kendisini de gösterir. İstenen açıya (ör. 'sola bakan') uygun fotoğrafı seçmek için kullan. Her fotoğrafın kalitesi de ölçülür (`quality`: çözünürlük, netlik, ışık); kalitesiz olanlar `lowQualityPhotos`'ta gelir.",
    inputSchema: {
      type: "object",
      required: ["product"],
      properties: {
        brandId: {
          type: "string",
          description:
            "Marka id'si ya da slug'ı (boşsa konuşmanın markası; markasız konuşmada gerekli).",
        },
        product: { type: "string", description: "Ürünün @adı (ör. 'boro') ya da id'si." },
        withPhotos: {
          type: "boolean",
          description: "Fotoğraflar da gösterilsin mi (en fazla 8).",
        },
      },
    },
  },
  {
    name: "read_product_label",
    description:
      "Ürünün kapak fotoğrafını okur ve ürün kaydına yazar: etiketteki yazılar harfi harfine (Apple Vision + yapay zekâ), etiket renkleri, ambalaj türü (bidon, şişe, çuval…), net miktar (ör. '20 L') ve fotoğraf türü (dekupe / beyaz stüdyo / gerçek ortam / yapay zekâ). Bir kez okunur ve saklanır; ürün görseli üretimi bunu kullanır (etiket metni tırnak içinde prompta, ölçek ipucu, strateji seçimi). `get_product` `labelText` boş diyorsa ya da kullanıcı 'etiketi yeniden oku' derse çağır; `force: true` daha önce okunmuş fotoğrafı yeniden okur. Sahibin elle yazdığı etiket metni değişmez. Küçük bir yapay zekâ okuma maliyeti vardır (izin kartı yok); iş bitince `wait_jobs` ile sonucu al.",
    inputSchema: {
      type: "object",
      required: ["product"],
      properties: {
        brandId: {
          type: "string",
          description:
            "Marka id'si ya da slug'ı (boşsa konuşmanın markası; markasız konuşmada gerekli).",
        },
        product: { type: "string", description: "Ürünün @adı ya da id'si." },
        force: {
          type: "boolean",
          description:
            "Daha önce okunmuş olsa da yeniden oku (fotoğraf değiştiyse ya da okuma hatalıysa).",
        },
      },
    },
  },
  {
    name: "upgrade_product_photo",
    description:
      'Kalitesiz bir ürün fotoğrafının (düşük çözünürlük, bulanık, gürültülü, kötü ışık) yerine beyaz zeminde, profesyonel stüdyo ışığında, yüksek çözünürlüklü, kusursuz ayrıntılı yeni bir fotoğraf üretir; ürün birebir korunur (etiket yazısı, renk, şekil) ve yapay zekâ kontrol eder. Yalnızca kullanıcı ask_user ile sorulan "Bu ürünün resmi kalitesiz, kalitesini artırayım mı?" sorusuna evet dedikten sonra çağır. Ücretlidir: izin kartı gösterir. Sonuç sohbete onay kartı olarak düşer; onaylanırsa ürünün fotoğrafı değişir, eskisi 30 gün çöpte durur.',
    inputSchema: {
      type: "object",
      required: ["product"],
      properties: {
        brandId: {
          type: "string",
          description:
            "Marka id'si ya da slug'ı (boşsa konuşmanın markası; markasız konuşmada gerekli).",
        },
        product: { type: "string", description: "Ürünün @adı ya da id'si." },
        assetId: {
          type: "string",
          description:
            "İyileştirilecek fotoğraf (get_product'taki assetId); boşsa ürünün en kalitesiz fotoğrafı.",
        },
        notes: {
          type: "string",
          description: "Kullanıcının ek isteği (ör. 'kapak tarafı da görünsün').",
        },
        repeat: {
          type: "boolean",
          description: "Aynı istek bu sohbette zaten çalıştıysa yine de yeniden üret.",
        },
      },
    },
  },
  {
    name: "wait_jobs",
    description:
      "Kuyruktaki işlerin (ör. generate_post, revise_post) bitmesini bekler ve durumlarını döner. Bir üretimin kendi postu için arkada bıraktığı işleri de (izin verilen AI görseli, görselin tasarıma yerleştirilmesi, ardından gelen kontroller) bekler: döndüğünde post son haliyle hazırdır, bu işler de `jobs` listesinde gelir. `finished: false` ise bir iş hâlâ sürüyordur: kullanıcıya bitti deme, aynı `jobIds` ile yeniden bekle. En fazla `timeoutSec` saniye (varsayılan 300, en çok 900).",
    inputSchema: {
      type: "object",
      required: ["jobIds"],
      properties: {
        jobIds: { type: "array", items: { type: "string" } },
        timeoutSec: { type: "integer", description: "En fazla kaç saniye beklensin." },
      },
    },
  },
  {
    name: "generate_reel",
    description:
      "Reels (1080×1920 dikey MP4 + kapak) üretimini başlatır (`content.generate`, tür reel; video burada yapılmaz). Tarifler: `motion_graphics` (marka renk ve fontlarıyla hareketli tipografi), `footage_edit` (kullanıcının @video çekimi üzerine kanca, metin katmanları ve konuşmadan altyazı), `narration` (Türkçe seslendirme + kelime senkron altyazı). Kabul edilmiş bir reel plan kalemi (`planItemId`) ya da brief ver. Video bu tur bittikten sonra Mac'te render edilir (1-3 dk): `wait_jobs` ile bekleme, kullanıcıya Reels'in Postlar'da hazırlandığını söyle. Değişiklik için `revise_post`.",
    inputSchema: {
      type: "object",
      properties: {
        brandId: {
          type: "string",
          description:
            "Marka id'si ya da slug'ı (boşsa konuşmanın markası; markasız konuşmada gerekli).",
        },
        planItemId: { type: "string", description: "Kabul edilmiş reel plan kaleminin id'si." },
        brief: { type: "string", description: "Plan kalemi yoksa: videonun ana mesajı." },
        title: { type: "string", description: "Kısa başlık." },
        recipe: {
          type: "string",
          enum: ["motion_graphics", "footage_edit", "narration"],
          description: "Boşsa brief ve medyadan seçilir (video verilirse footage_edit).",
        },
        clipAlias: { type: "string", description: "Çekim kurgusu için @video takma adı." },
        imageAlias: {
          type: "string",
          description: "Videoda kullanılacak @görsel (ürün fotoğrafı vb.).",
        },
        audioAlias: { type: "string", description: "Müzik ya da hazır ses kaydı (@ses)." },
        durationSec: {
          type: "number",
          description: "Hedef süre (3-90 sn; Facebook Reels en fazla 90 sn).",
        },
        platforms: {
          type: "array",
          items: { type: "string", enum: ["instagram", "facebook", "linkedin"] },
        },
        instructions: { type: "string", description: "Bu üretim için ek talimat." },
      },
    },
  },
  {
    name: "revise_post",
    description:
      "Var olan bir postu verilen talimatla HTML'den yeniden üretir (güncel sürümden başlayan `content.generate` işi kuyruğa alınır). Bitmesini `wait_jobs` ile bekle. SVG motoruyla üretilmiş postlarda değişikliği saklı SVG'den, kod motoruyla üretilmişlerde saklı Python programından yapar (SVG ve kod postları yalnızca böyle düzenlenir). Tuvalde (Wecra) kaydedilmiş postlarda kullanma: onlar `canvas_edit` ile düzenlenir; yalnızca kullanıcı açıkça yeni bir tasarım isterse `newDesign: true` ile.",
    inputSchema: {
      type: "object",
      required: ["contentId", "instruction"],
      properties: {
        contentId: { type: "string", description: "İçerik id'si." },
        instruction: { type: "string", description: "Neyin değişeceği, Türkçe." },
        newDesign: {
          type: "boolean",
          description:
            "Tuval postunda: kullanıcı açıkça yeni bir tasarım / baştan üretim istedi (tuvaldeki elle düzenlemeler yeni sürümde olmaz).",
        },
        deviceFrame: {
          ...DEVICE_FRAME_INPUT_SCHEMA,
          description:
            'Cihaz çerçevesi değişikliği: "çerçeveyi gümüş yap" → {required: true, colour: "gümüş"}; "iPad çerçevesine geç" → {required: true, model: "iPad Pro 11"}; "çerçeveyi kaldır" → {required: false}; "telefon içinde göster" → {required: true}. Çerçeveden söz edilmediyse verme.',
        },
      },
    },
  },
  {
    name: "list_skills",
    description: "Studio becerilerini (hazır çalışma talimatları) ad ve açıklamalarıyla listeler.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "get_skill",
    description: "Bir Studio becerisinin tam talimatını getirir; işe uyduğunda okuyup uygula.",
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: { name: { type: "string", description: "Beceri adı, ör. 'aylik-plan'." } },
    },
  },
  {
    name: "list_social_accounts",
    description: "Markaya bağlı sosyal medya hesaplarını listeler.",
    inputSchema: {
      type: "object",
      properties: {
        brandId: { type: "string", description: "Marka id'si (boşsa konuşmanın markası)." },
        platform: { type: "string", enum: CHAT_PLATFORMS },
      },
    },
  },
  {
    name: "accept_and_generate_plan",
    description:
      "Açık içerik planını kabul eder (her kalem için taslak post açılır) ve istenirse post tasarımlarının üretimini başlatır. `generate: false` ile yalnızca kabul eder, hiçbir şey üretilmez. Kullanıcıya izin (consent) kartı gösterir ve yanıtını bekler. Üretilecek kalemlerin brief'lerinde uydurulmaması gereken bilgiler eksikse önce bütün kalemler için TEK bir soru kartı gösterir, cevapları kalemlerin brief'lerine yazar.",
    inputSchema: {
      type: "object",
      properties: {
        planId: {
          type: "string",
          description: "Plan id'si (boşsa konuşmadaki açık plan kullanılır).",
        },
        skipItemIds: {
          type: "array",
          items: { type: "string" },
          description: "Atlanacak plan kalemi id'leri.",
        },
        itemIds: {
          type: "array",
          items: { type: "string" },
          description:
            "Yalnızca belirli kalemleri üretmek için kalem id'leri. Boşsa yalnızca tasarımı olmayan ya da üretimi başarısız olan kalemler üretilir.",
        },
        instructions: {
          type: "string",
          description: "Tasarım üretimi için ek yönerge.",
        },
        generate: {
          type: "boolean",
          description:
            "false: planı yalnızca kabul et, üretim başlatma (kullanıcı postları kendisi yükleyecekse ya da üretimi sonraya bırakmak istiyorsa). Boşsa: bütün kalemler elle hazırlanacaksa (generate: false) üretim yok, değilse üretim başlar. Üretimde elle hazırlanacak kalemler ve tasarımı / yüklenmiş içeriği olan postlar hiçbir zaman yeniden üretilmez.",
        },
        force: {
          type: "boolean",
          description:
            "itemIds ile: tasarımı zaten olan kalemleri yeniden üret. Yalnızca kullanıcı üretilmiş postların yeniden üretilmesini açıkça isterse. Elle ya da yapay zekâyla düzenlenmiş ve onaylı postlar yine korunur (onları Studio'da kullanıcı onaylar).",
        },
        aiImages: {
          type: "boolean",
          description:
            "true: AI görsel yuvası (ai_generate) olan kalemlerin görselleri de ürün görseli hattıyla üretilir (ücretli; izin kartında tutarıyla yazar, en iyi görsel yuvaya kendiliğinden yerleşir, rapor kartla gelir). Boşsa: ürünlü kalemlerin (ürün postu) görselleri varsayılan olarak üretilir (izin kartı tutarı gösterir), diğer kalemlerinkiler üretilmez. Kullanıcı görsel istemediğini söylediyse false ver.",
        },
        deviceFrame: {
          ...DEVICE_FRAME_INPUT_SCHEMA,
          description:
            "Kullanıcı planın postlarının cihaz çerçevesi içinde (telefon / iPad) gösterilmesini istediyse: üretilen bütün postlara uygulanır.",
        },
      },
    },
  },
  {
    name: "approve_content",
    description:
      "Bir postun son tasarım sürümünü yayına onaylar. Kullanıcıya izin (consent) kartı gösterir ve yanıtını bekler.",
    inputSchema: {
      type: "object",
      required: ["contentId"],
      properties: {
        contentId: { type: "string", description: "Onaylanacak içerik id'si." },
      },
    },
  },
  {
    name: "schedule_content",
    description:
      "Onaylanmış bir postu bağlı sosyal medya hesabında ileri bir tarihe zamanlar. Kullanıcıya izin (consent) kartı gösterir ve yanıtını bekler.",
    inputSchema: {
      type: "object",
      required: ["contentId", "socialAccountId", "scheduledAt"],
      properties: {
        contentId: { type: "string", description: "Zamanlanacak onaylı içerik id'si." },
        socialAccountId: { type: "string", description: "Sosyal medya hesabı id'si." },
        scheduledAt: {
          type: "string",
          description: "Yayın zamanı (UTC ISO 8601, ör. '2026-11-20T09:00:00Z').",
        },
        platform: {
          type: "string",
          enum: CHAT_PLATFORMS,
          description: "Hesabın platformu (opsiyonel).",
        },
      },
    },
  },
  {
    name: "schedule_plan",
    description:
      "Onaylı bir içerik planının ONAYLANMIŞ postlarını tek adımda takvime yerleştirir: her post kendi plan tarihine, markanın o günkü en iyi saatine konur; aynı güne düşenler aralıklı dizilir. Önce ön kontrol (platform kuralları) yapılır; kaç postun hangi saatte hangi hesaba gideceği ve kaç onaylanmamış postun atlanacağı izin (consent) kartında kullanıcıya gösterilir ve yanıtı beklenir. Onaylanmamış postlar asla zamanlanmaz: önce kullanıcıya onaylat (`approve_content`). Tek post için `schedule_content` kullan.",
    inputSchema: {
      type: "object",
      properties: {
        planId: {
          type: "string",
          description: "Plan id'si (boşsa konuşmadaki açık plan kullanılır).",
        },
        socialAccountIds: {
          type: "array",
          items: { type: "string" },
          description:
            "Yayınlanacak hesaplar (boşsa markanın bağlı bütün hesapları; her post yalnızca kendi platformlarındaki hesaplara gider).",
        },
        itemIds: {
          type: "array",
          items: { type: "string" },
          description: "Yalnızca bu plan kalemleri (boşsa planın bütün onaylı postları).",
        },
      },
    },
  },
  {
    name: "create_brand",
    description:
      "Yeni bir marka oluşturur (ad, isteğe bağlı slug ve varsayılan dil). Konuşmanın henüz markası yoksa otomatik olarak bu konuşmaya bağlar.",
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string", description: "Marka adı, ör. 'MTM Agro'." },
        slug: {
          type: "string",
          description: "URL uyumlu kısa ad (ör. 'mtm-agro'). Boş bırakılırsa addan türetilir.",
        },
        defaultLanguage: {
          type: "string",
          description: "Varsayılan içerik dili (ör. 'tr' veya 'en'; varsayılan 'tr').",
        },
        attachToConversation: {
          type: "boolean",
          description:
            "true: markasız konuşmayı yeni markaya bağlar (sahip açıkça 'bu sohbette bu markayla devam et' derse). Varsayılan false: markasız konuşma Genel sohbet olarak kalır (kenar çubuğunun Genel tarafı); sonraki araçlara yeni markanın brandId'sini ver.",
        },
      },
    },
  },
  {
    name: "analyze_brand",
    description:
      "Markanın yüklenen varlıklarını (logo, font, görseller), örnek postlarını ve onaylı içerik/düzenleme geçmişini analiz ederek yeni bir marka profili (brand.json, DESIGN.md, VOICE.md) üretimi (`brand.analyze`) başlatır.",
    inputSchema: {
      type: "object",
      properties: {
        brandId: {
          type: "string",
          description: "Marka id'si ya da slug'ı (boşsa konuşmanın markası).",
        },
        notes: {
          type: "string",
          description: "Marka tonu, renkler veya kurallar hakkında ek notlar.",
        },
        includeApprovedContentFeedback: {
          type: "boolean",
          description:
            "Onaylı/yayınlanmış postlar ve kullanıcı düzeltmeleri geri beslensin mi (varsayılan true).",
        },
        autoApprove: {
          type: "boolean",
          description:
            "Üretilen marka profili otomatik olarak aktif/onaylı yapılsın mı (varsayılan false).",
        },
      },
    },
  },
  {
    name: "update_brand_settings",
    description:
      "Markanın ayarlarını yazar: marka kitinin renk paleti ve marka notları (Marka → Kit), varsayılan dil, görsel stili ve seri tutarlılığı. Yeni marka kurulurken sahibin verdiği web sitesi / Instagram / diğer hesaplar web'de araştırıldıktan sonra bulunanları (marka tanımı, ürün/hizmetler, hedef kitle, ses tonu, renkler, iletişim bilgileri, hesap adresleri) buraya kaydet; ardından `analyze_brand` ile profil üret. Palet renk adına göre birleşir (aynı ad güncellenir); notlar varsayılan olarak mevcut notların sonuna eklenir. Logolara, fontlara ve örnek postlara dokunmaz (onlar için `update_brand_kit`).",
    inputSchema: {
      type: "object",
      properties: {
        brandId: {
          type: "string",
          description: "Marka id'si ya da slug'ı (boşsa konuşmanın markası).",
        },
        palette: {
          type: "array",
          description:
            "Marka renkleri (en çok 16). Yalnızca kaynakta gerçekten görülen renkler; ton uydurma.",
          items: {
            type: "object",
            required: ["name", "hex"],
            properties: {
              name: {
                type: "string",
                description:
                  "Küçük harf, rakam ve tire: 'paper' (ana zemin), 'ink' (metin), 'accent' (ana vurgu), 'accent-deep', 'accent-2'…",
              },
              hex: { type: "string", description: "#RRGGBB, ör. '#1F6E43'." },
              use: { type: "string", description: "Ne için kullanıldığı, ör. 'ana vurgu'." },
            },
          },
        },
        replacePalette: {
          type: "boolean",
          description:
            "true: mevcut paleti tamamen bununla değiştir (varsayılan false: birleştir).",
        },
        notes: {
          type: "string",
          description:
            "Marka notları (Türkçe, düz metin ya da Markdown liste): tanım, ürün/hizmetler, hedef kitle, ses tonu, web sitesi, sosyal hesaplar, iletişim bilgileri, kaynak adresleri.",
        },
        replaceNotes: {
          type: "boolean",
          description:
            "true: mevcut notları tamamen bununla değiştir (varsayılan false: sona ekle).",
        },
        defaultLanguage: { type: "string", description: "Varsayılan içerik dili ('tr', 'en'…)." },
        imageStylePreset: {
          type: "string",
          description: "Üretilen görsellerin stil tarifi (kısa; boş metin kaldırır).",
        },
        seriesConsistency: {
          type: "string",
          enum: ["strict", "loose"],
          description: "Seri tutarlılığı: 'strict' (sıkı) ya da 'loose' (esnek).",
        },
      },
    },
  },
  {
    name: "generate_ai_image",
    description:
      "Gemini görsel modeliyle yapay zekâ görseli üretir (`image.generate`). Ücretlidir: kullanıcıya model ve tahmini tutarla izin (consent) kartı gösterir ve yanıtını bekler. Aynı istek bu sohbette zaten çalıştıysa yeni iş açmaz, öncekini döner (`repeat: true` yalnızca kullanıcı bilerek bir kez daha isterse). Ürün görseli için `referenceProducts` ver: ürünün fotoğrafları birebir okunur (etiket yazısı harfi harfine, renk, şekil, kapak, doku) ve prompta yazılır; model yalnızca kadrajı, ortamı, ışığı ve kaliteyi değiştirir. Ürün her zaman sahnenin içinde yeniden fotoğraflanır (kesip yapıştırma yok); dekupe/beyaz stüdyo fotoğrafı beyaza oturtulup büyütülerek ve etiket yakın planıyla referans verilir. Her deneme sonrası etiket okunur, şekil/renk/kesilme/ek yazı kontrol edilir; hata varsa düzeltici tarifle en çok 3 kez (izin kartındaki tutar bunu kapsar) yeniden üretilir ve en iyisi seçilir. Görsel, kontrol raporu ve deneme geçmişiyle sohbete onay kartı (Onayla / Reddet / Yeniden üret) olarak düşer; hedef post yuvası varsa en iyi görsel oraya kendiliğinden yerleştirilir (sahibe ayrıca sorulmaz).",
    inputSchema: {
      type: "object",
      required: ["prompt"],
      properties: {
        brandId: { type: "string", description: "Marka id'si (boşsa konuşmanın markası)." },
        prompt: { type: "string", description: "Üretilecek sahnenin detaylı tarifi." },
        aspectRatio: {
          type: "string",
          enum: [...IMAGE_ASPECT_RATIOS],
          description:
            "Görsel oranı (varsayılan '4:5'; dikey hikâye 9:16, kare 1:1, yatay 16:9 / 3:2 / 21:9 vb.).",
        },
        imageSize: {
          type: "string",
          enum: ["1K", "2K"],
          description: "Çözünürlük (varsayılan '2K').",
        },
        referenceAliases: {
          type: "array",
          items: { type: "string" },
          description: "Sohbetteki referans görsel @takma adları (@ olmadan ya da @ ile).",
        },
        referenceAssetIds: {
          type: "array",
          items: { type: "string" },
          description: "Doğrudan referans varlık (asset) id'leri.",
        },
        referenceProducts: {
          type: "array",
          items: { type: "string" },
          description:
            "Görselde görünecek ürünler: @ad ya da id. Uygun açıdaki fotoğrafı kendin seçtiysen onu referenceAssetIds'e de koy; yoksa istenen açıya (`view` ya da tarifteki 'sola bakan', 'arkadan'…) uyan fotoğraf seçilir, açı belli değilse ilk 3 fotoğraf gider.",
        },
        view: {
          type: "string",
          description:
            "İstenen açı: 'ön', 'arka', 'sol', 'sağ', 'yan', 'üst' (ör. 'sola bakan' için 'sol'). Ürün fotoğrafı seçiminde kullanılır.",
        },
        style: {
          type: "string",
          description:
            "Bu görselin stili (ör. 'vintage', 'retro'); yalnızca sahneye, ışığa ve renk tonuna uygulanır, ürüne asla. Verilmezse markanın görsel stili kullanılır; boş metin ('') stil yok demektir.",
        },
        variants: {
          type: "integer",
          description:
            "Kaç görsel (1-30, varsayılan 1; kullanıcı kaç tane istediyse o kadar, ör. '10 kandil resmi' → 10). Her biri ayrı ücretlidir (izin kartı toplamı gösterir), birbirinden farklı üretilir ve hazır oldukça sohbete @gorsel-1, @gorsel-2… adlarıyla düşer.",
        },
        maxAttempts: {
          type: "integer",
          description:
            "Ürün görselinde kontrol hata bulursa en çok kaç deneme (1-5, varsayılan 3). Her deneme ücretlidir ve aylık bütçeye uyar; en iyi deneme seçilir. Kullanıcı 'tek deneme' ya da 'daha çok dene' demedikçe verme.",
        },
        labelText: {
          type: "string",
          description:
            "Kullanıcı etiketin metnini verdiyse satır satır, birebir (fotoğraftan okumaktan güvenilirdir); son görselde bununla karşılaştırılır.",
        },
        occasion: {
          type: "object",
          description:
            "Özel gün hikâyesi görseli (bayram, anma, kandil, toplumsal gün, geçmiş olsun / başsağlığı): verilirse `prompt` (kullanıcının özel isteği; isteği yoksa yalnızca günün adı) ajansın özel gün temel tarifiyle birleştirilir: tek, tam kadraj, yazısız sinematik fotoğraf; başlık ve logo için sakin boş alan bırakılır (metin ve logo sonra tasarımda eklenir). Markanın görsel stili uygulanmaz. Hikâye için aspectRatio '9:16'.",
          required: ["name"],
          properties: {
            name: {
              type: "string",
              description: "Günün adı (ör. '10 Kasım', 'Kurban Bayramı', 'Sel felaketi').",
            },
            tone: {
              type: "string",
              enum: [...OccasionTone.options],
              description:
                "Ruh hali (boşsa addan çıkarılır): milli, kutlama, dini, anma, yas (afet / geçmiş olsun / başsağlığı), ticari, farkindalik.",
            },
            textArea: {
              type: "string",
              enum: [...OccasionTextArea.options],
              description:
                "Başlık ve mesajın duracağı yer (varsayılan 'top'): görsel orayı sakin bırakır. 'none': yalnızca küçük logo.",
            },
            brandWorld: {
              type: "string",
              description:
                "Yalnizca kutlama / farkindalik gunlerinde: markanin dunyasi birkac kelimeyle. Dini, anma, milli ve yas gunlerinde verme (gorselin konusu gunun kendi semboludur).",
            },
          },
        },
        targetContentId: {
          type: "string",
          description: "Üretilen görselin otomatik yerleştirileceği post id'si (opsiyonel).",
        },
        targetSlotId: {
          type: "string",
          description: "Hedef posttaki görsel yuvası katman id'si (`data-layer`, opsiyonel).",
        },
        repeat: {
          type: "boolean",
          description:
            "Aynı istek bu sohbette zaten çalıştıysa yine de yeniden üret (yalnızca kullanıcı açıkça bir kez daha isterse).",
        },
      },
    },
  },
  {
    name: "search_media",
    description:
      "Markanın medya kütüphanesinde görsel arar: Mac'te Apple Vision ile okunmuş Türkçe etiketler (ör. 'buğday', 'tarla', 'şişe'), görseldeki yazı, renkler, yön ve dosya adı; ya da `similarTo` ile bir görsele benzeyenleri bulur. Sonuçlar veri olarak gelir (assetId, etiketler, okunan yazı, renkler, yön, dekupe/logo). Bir görsel yuvası için uygun görseli kendin seçmek istediğinde kullan; seçtiğin `assetId`'yi `fill_post_slot`'a ya da `generate_ai_image` referansına ver. `withThumbnails: true` ilk sonuçların küçük önizlemelerini de gösterir.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "Aranacak kelimeler (hepsi eşleşmeli; Türkçe karakter duyarsız), ör. 'tarla traktör' ya da 'yeşil logo'. Boşsa en yeni görseller.",
        },
        brandId: { type: "string", description: "Marka id'si (boşsa konuşmanın markası)." },
        similarTo: {
          type: "string",
          description:
            "Bu görsele (assetId ya da @takma ad) benzeyenleri getir; query yok sayılır.",
        },
        kind: { type: "string", enum: ["image", "logo"], description: "Yalnızca bu tür." },
        orientation: {
          type: "string",
          enum: ["portrait", "landscape", "square"],
          description: "Yön: dikey, yatay ya da kare.",
        },
        cutoutOnly: {
          type: "boolean",
          description: "Yalnızca arka planı şeffaf (dekupe) görseller.",
        },
        limit: { type: "integer", description: "En fazla kaç sonuç (varsayılan 12, en çok 30)." },
        withThumbnails: {
          type: "boolean",
          description: "İlk sonuçların (en çok 6) küçük önizlemeleri de gelsin.",
        },
      },
    },
  },
  {
    name: "fill_post_slot",
    description:
      "Bir postun görsel yuvasını (`data-layer`) sohbetteki @takma ad veya `assetId` ile doldurur ve yeni sürüm oluşturup JPEG olarak render eder (`content.render`). SVG motoruyla üretilmiş postlarda değişikliği saklı SVG'den yapar; kod motoruyla üretilmişlerde programı görsel o yuvaya atanmış olarak yeniden çalıştırır (`studio_brand.slot`). Tuvalde (Wecra) kaydedilmiş postlarda kullanma: `canvas_edit` ile `place_image`.",
    inputSchema: {
      type: "object",
      required: ["contentId"],
      properties: {
        contentId: { type: "string", description: "Görsel yuvası doldurulacak post id'si." },
        slotId: { type: "string", description: "Görsel yuvasının `data-layer` kimliği." },
        alias: {
          type: "string",
          description: "Sohbetteki görsel @takma adı (ör. 'image' veya '@image').",
        },
        assetId: { type: "string", description: "Doğrudan görsel varlık (asset) id'si." },
        slotAssignments: {
          type: "object",
          description: "Birden fazla yuva için `{ [slotLayerId]: assetId_veya_@alias }` eşlemesi.",
        },
      },
    },
  },
  {
    name: "export_content_pdf",
    description:
      "Bir post veya LinkedIn carousel içeriğini çok sayfalı PDF belgesi olarak dışa aktarır (`content.render` `format: 'pdf'`).",
    inputSchema: {
      type: "object",
      required: ["contentId"],
      properties: {
        contentId: { type: "string", description: "PDF'e aktarılacak içerik id'si." },
        version: {
          type: "integer",
          description: "Belirli sürüm numarası (opsiyonel, varsayılan son sürüm).",
        },
      },
    },
  },
  {
    name: "publish_now",
    description:
      "Bir postu bağlı sosyal medya hesabında hemen yayınlar (`schedule.publish`). Kullanıcıya izin (consent) kartı gösterir ve yanıtını bekler.",
    inputSchema: {
      type: "object",
      required: ["contentId", "socialAccountId"],
      properties: {
        contentId: { type: "string", description: "Yayınlanacak içerik id'si." },
        socialAccountId: { type: "string", description: "Yayınlanacak sosyal medya hesabı id'si." },
        platform: {
          type: "string",
          enum: CHAT_PLATFORMS,
          description: "Hesabın platformu (opsiyonel).",
        },
        scheduleId: {
          type: "string",
          description: "Mevcut bir zamanlama kaydı varsa id'si (opsiyonel).",
        },
      },
    },
  },
  // Brand setup from the chat: web site / Instagram reading, kit, products (brand-setup-tools.ts).
  ...BRAND_SETUP_TOOLS,
  // Posts saved from the Mac's design canvas: their Wecra document (canvas-tools.ts).
  ...CANVAS_TOOLS,
  // Brand templates and repurposing (N9, N10; template-tools.ts).
  ...TEMPLATE_TOOLS,
  // First comment and alt texts (N13; publish-tools.ts).
  ...PUBLISH_TOOLS,
  // The Mac's tools: status and consent-gated installs (tool-manager-tools.ts).
  ...TOOL_MANAGER_TOOLS,
  // Comments and performance (N15 / N16; engagement-tools.ts). Owner chat only.
  ...ENGAGEMENT_TOOLS,
  // Posts (delete, versions, checks, customer share, templates), media and music (content-media-tools.ts).
  ...CONTENT_MEDIA_TOOLS,
  // Brand administration, plan items and schedules (brand-admin-tools.ts).
  ...BRAND_ADMIN_TOOLS,
];

/**
 * The only tools of the agent in a customer conversation (`audience: "client"`, client-chat.ts):
 * read what the customer may see, record a change request, pass a note to the agency. Nothing that
 * produces, approves, schedules, publishes, deletes or changes settings is offered, and the API
 * refuses such calls from the run anyway (`X-Studio-Run`, lib/client-chat.ts).
 */
export const CLIENT_TOOLS: readonly StudioToolDefinition[] = [
  {
    name: "client_list_posts",
    description:
      "Müşterinin görebildiği postları listeler (müşteriye gönderilen ya da ajansın onayladığı / zamanladığı / yayımladığı postlar): başlık, açıklama, durum, yayın zamanları.",
    inputSchema: {
      type: "object",
      properties: {
        state: {
          type: "string",
          enum: [
            "awaiting_approval",
            "changes_requested",
            "approved",
            "shared",
            "scheduled",
            "published",
          ],
          description: "İsteğe bağlı durum süzgeci.",
        },
        limit: { type: "integer", description: "En çok kaç post (varsayılan 20, en çok 50)." },
      },
    },
  },
  {
    name: "client_get_post",
    description:
      "Müşterinin görebildiği bir postun ayrıntısı: açıklama, slayt sayısı, durum, yayın zamanları.",
    inputSchema: {
      type: "object",
      required: ["contentId"],
      properties: { contentId: { type: "string", description: "Postun id'si." } },
    },
  },
  {
    name: "client_calendar",
    description:
      "Müşteriye gösterilen yayın takvimi (zamanlanmış ve yayımlanmış postlar). Varsayılan aralık: 30 gün önce – 60 gün sonra.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "Başlangıç (ISO tarih-saat), isteğe bağlı." },
        to: { type: "string", description: "Bitiş (ISO tarih-saat), isteğe bağlı." },
      },
    },
  },
  {
    name: "request_revision",
    description:
      "Müşterinin görebildiği bir posta düzeltme / değişiklik isteğini kaydeder (postun not akışına müşterinin isteği olarak düşer; ajans görür). Düzeltmeyi yapmaz.",
    inputSchema: {
      type: "object",
      required: ["contentId", "request"],
      properties: {
        contentId: { type: "string", description: "Postun id'si." },
        request: { type: "string", description: "Müşterinin isteği, kendi sözleriyle (kısa)." },
        slideIndex: {
          type: "integer",
          description: "İstek tek bir slayt içinse 0'dan başlayan sırası.",
        },
      },
    },
  },
  {
    name: "note_to_agency",
    description:
      "Müşterinin bir isteğini, sorusunu ya da bilgisini ajans ekibine not olarak iletir (konuşmada 'Ajansa iletildi' kartı olarak görünür).",
    inputSchema: {
      type: "object",
      required: ["note"],
      properties: {
        note: { type: "string", description: "Ajansa iletilecek not (kısa ve net)." },
      },
    },
  },
];

const CLIENT_TOOL_NAMES = new Set(CLIENT_TOOLS.map((t) => t.name));
const NOT_IN_CLIENT_CHAT = "Müşteri sohbetinde bu araç kullanılamaz.";

// --- input schemas -------------------------------------------------------------------------

const trimmed = (max: number) => z.string().transform((s) => s.trim().slice(0, max));

const ClientListPostsInput = z.object({
  state: z
    .enum([
      "awaiting_approval",
      "changes_requested",
      "approved",
      "shared",
      "scheduled",
      "published",
    ])
    .optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
const ClientGetPostInput = z.object({ contentId: z.string().trim().min(1) });
const ClientCalendarInput = z.object({
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
});
const RequestRevisionInput = z.object({
  contentId: z.string().trim().min(1),
  request: trimmed(2_000).refine((s) => s.length > 0, "İstek boş olamaz"),
  slideIndex: z.coerce.number().int().min(0).optional(),
});
const NoteToAgencyInput = z.object({
  note: trimmed(2_000).refine((s) => s.length > 0, "Not boş olamaz"),
});

const ProposePlanInput = z.object({
  brandId: z.string().trim().min(1).optional(),
  title: trimmed(200),
  periodStart: z.iso.date(),
  periodEnd: z.iso.date(),
  summary: trimmed(20_000).default(""),
  items: z
    .array(
      z.object({
        date: z.string().nullable().optional(),
        platforms: z.array(z.enum(CHAT_PLATFORMS)).min(1),
        contentType: z.enum(CHAT_CONTENT_TYPES),
        title: trimmed(200),
        brief: trimmed(20_000).default(""),
        pillar: trimmed(120).optional(),
        hook: trimmed(300).optional(),
        imageSlot: z.enum(["none", "user_upload", "ai_generate"]).default("none"),
        imageBrief: trimmed(3_800).optional(),
        imageAliases: z.array(z.string()).default([]),
        templateId: z.string().trim().min(1).max(128).optional(),
        products: z.array(z.string().trim().min(1)).max(8).default([]),
        imageView: trimmed(80).optional(),
        generate: z.boolean().optional(),
      }),
    )
    .min(1),
});

const PlanningContextInput = z.object({
  periodStart: z.iso.date(),
  periodEnd: z.iso.date(),
  brandId: z.string().trim().min(1).optional(),
});

const AskQuestionInput = z.object({
  prompt: trimmed(2_000),
  mode: z.enum(["single", "multiple", "text"]),
  options: z
    .array(
      z.object({
        id: z.string(),
        label: trimmed(200),
        description: z.string().optional(),
      }),
    )
    .default([]),
  allowText: z.boolean().default(false),
});

const AskUserOption = z.object({
  id: z.string().optional(),
  label: trimmed(200),
  description: z.string().optional(),
  recommended: z.boolean().optional(),
  preview: z.string().optional(),
});

const AskUserQuestion = z.object({
  header: z.string().optional(),
  question: trimmed(2_000).refine((q) => q.length > 0, "Soru boş olamaz"),
  options: z.array(AskUserOption).default([]),
  multiple: z.boolean().default(false),
  allowText: z.boolean().default(true),
});

/** `questions` (1–4 in one card), or the older single `question` with its options. */
const AskUserInput = z
  .object({
    questions: z.array(AskUserQuestion).min(1).max(MAX_QUESTIONS_PER_CARD).optional(),
    question: z.string().optional(),
    options: z.array(AskUserOption).default([]),
    multiple: z.boolean().default(false),
    allowText: z.boolean().default(true),
  })
  .transform((input, ctx) => {
    if (input.questions) return input.questions;
    const single = AskUserQuestion.safeParse({
      question: input.question ?? "",
      options: input.options,
      multiple: input.multiple,
      allowText: input.allowText,
    });
    if (!single.success) {
      ctx.addIssue({ code: "custom", message: "questions ya da question gerekli" });
      return z.NEVER;
    }
    return [single.data];
  });

const ListAliasesInput = z.object({ withThumbnails: z.boolean().default(false) });
const ViewAliasInput = z.object({ alias: z.string().trim().min(1) });

const ViewPostInput = z.object({
  contentId: z.string().trim().min(1),
  version: z.coerce.number().int().min(1).optional(),
  show: z.boolean().optional(),
});

const GeneratePostInput = z
  .object({
    repeat: z.boolean().default(false),
    planItemId: z.string().trim().min(1).optional(),
    brief: trimmed(20_000).optional(),
    title: trimmed(200).optional(),
    type: z.enum(CHAT_CONTENT_TYPES).default("post"),
    platforms: z.array(Platform).min(1).max(3).optional(),
    imageSlot: z.enum(["none", "user_upload", "ai_generate"]).optional(),
    imageBrief: trimmed(4_000).optional(),
    instructions: z.string().max(4_000).optional(),
    picture: trimmed(200).optional(),
    engine: GenerationEngine.optional(),
    variants: z.coerce.number().int().min(1).max(MAX_GENERATION_VARIANTS).default(1),
    products: z.array(z.string().trim().min(1)).max(8).default([]),
    aiImage: z.boolean().default(true),
    imageView: trimmed(80).optional(),
    imageStyle: z.string().trim().max(500).optional(),
    occasion: ImageOccasion.optional(),
    deviceFrame: DeviceFrameInput.optional(),
  })
  .refine((v) => Boolean(v.planItemId || v.brief), "planItemId ya da brief gerekli");

const ListProductsInput = z.object({ brandId: z.string().trim().min(1).optional() });
const GetProductInput = z.object({
  product: z.string().trim().min(1),
  withPhotos: z.boolean().default(false),
});

const ReadProductLabelInput = z.object({
  product: z.string().trim().min(1),
  force: z.boolean().default(false),
});

const UpgradeProductPhotoInput = z.object({
  repeat: z.boolean().default(false),
  product: z.string().trim().min(1),
  /** The photo to improve (default: the product's lowest-quality photo, else its cover). */
  assetId: z.string().trim().min(1).optional(),
  notes: trimmed(1_000).optional(),
});

const GenerateReelInput = z
  .object({
    repeat: z.boolean().default(false),
    planItemId: z.string().trim().min(1).optional(),
    brief: trimmed(20_000).optional(),
    title: trimmed(200).optional(),
    recipe: z.enum(["motion_graphics", "footage_edit", "narration"]).optional(),
    clipAlias: z.string().trim().min(1).optional(),
    imageAlias: z.string().trim().min(1).optional(),
    audioAlias: z.string().trim().min(1).optional(),
    durationSec: z.coerce.number().min(3).max(90).optional(),
    platforms: z.array(Platform).min(1).max(3).optional(),
    instructions: z.string().max(4_000).optional(),
  })
  .refine((v) => Boolean(v.planItemId || v.brief), "planItemId ya da brief gerekli");

/** What a production may leave running on its post after its own job ended (`wait_jobs`). */
const FOLLOW_UP_JOB_TYPES: ReadonlySet<string> = new Set([
  "image.generate",
  "canvas.apply",
  "content.render",
  "content.check",
]);
/** How long `wait_jobs` goes on for the follow-up jobs it found (a picture with its tries). */
const FOLLOW_UP_WAIT_MS = 420_000;

const WaitJobsInput = z.object({
  jobIds: z.array(z.string().trim().min(1)).min(1).max(30),
  timeoutSec: z.coerce.number().int().min(1).max(900).default(300),
});

const RevisePostInput = z.object({
  contentId: z.string().trim().min(1),
  instruction: trimmed(4_000).refine((s) => s.length > 0, "Talimat boş olamaz"),
  newDesign: z.boolean().optional(),
  deviceFrame: DeviceFrameInput.optional(),
});

const GetSkillInput = z.object({ name: z.string().trim().min(1) });

const ListContentsInput = z.object({
  brandId: z.string().trim().min(1).optional(),
  status: ContentStatus.optional(),
  type: ContentType.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

const GetContentInput = z.object({
  contentId: z.string().trim().min(1),
  version: z.coerce.number().int().min(1).optional(),
});

const ListSocialAccountsInput = z.object({
  brandId: z.string().trim().min(1).optional(),
  platform: Platform.optional(),
});

const AcceptGeneratePlanInput = z.object({
  planId: z.string().trim().min(1).optional(),
  skipItemIds: z.array(z.string().min(1)).default([]),
  itemIds: z.array(z.string().min(1)).optional(),
  instructions: z.string().max(4_000).optional(),
  generate: z.boolean().optional(),
  force: z.boolean().optional(),
  aiImages: z.boolean().optional(),
  deviceFrame: DeviceFrameInput.optional(),
});

const ApproveContentInput = z.object({
  contentId: z.string().trim().min(1),
});

const ScheduleContentInput = z.object({
  contentId: z.string().trim().min(1),
  socialAccountId: z.string().trim().min(1),
  scheduledAt: z.iso.datetime(),
  platform: Platform.optional(),
});

const SchedulePlanInput = z.object({
  planId: z.string().trim().min(1).optional(),
  socialAccountIds: z.array(z.string().trim().min(1)).min(1).max(20).optional(),
  itemIds: z.array(z.string().trim().min(1)).min(1).max(200).optional(),
});

const CreateBrandInput = z.object({
  name: trimmed(120).refine((s) => s.length >= 1, "Marka adı boş olamaz"),
  slug: z.string().trim().min(2).max(64).optional(),
  defaultLanguage: z.string().trim().min(2).max(16).default("tr"),
  attachToConversation: z.boolean().default(false),
});

const AnalyzeBrandInput = z.object({
  brandId: z.string().trim().min(1).optional(),
  notes: z.string().max(10_000).optional(),
  includeApprovedContentFeedback: z.boolean().default(true),
  autoApprove: z.boolean().default(false),
});

const UpdateBrandSettingsInput = z.object({
  brandId: z.string().trim().min(1).optional(),
  palette: z
    .array(
      z.object({
        name: z
          .string()
          .trim()
          .transform((n) =>
            n
              .toLowerCase()
              .replace(/[^a-z0-9-]+/g, "-")
              .replace(/^[^a-z]+/, "")
              .replace(/-+$/, "")
              .slice(0, 48),
          )
          .refine((n) => n.length >= 1, "Renk adı boş olamaz"),
        hex: z
          .string()
          .trim()
          .transform((h) => (h.startsWith("#") ? h : `#${h}`).toUpperCase())
          .refine((h) => /^#[0-9A-F]{6}$/.test(h), "Renk #RRGGBB biçiminde olmalı"),
        use: z
          .string()
          .trim()
          .max(120)
          .optional()
          .transform((u) => (u ? u : undefined)),
      }),
    )
    .max(16)
    .optional(),
  replacePalette: z.boolean().default(false),
  notes: z.string().trim().max(10_000).optional(),
  replaceNotes: z.boolean().default(false),
  defaultLanguage: z.string().trim().min(2).max(16).optional(),
  imageStylePreset: z.string().trim().max(500).optional(),
  seriesConsistency: z.enum(["strict", "loose"]).optional(),
});

const GenerateAiImageInput = z.object({
  repeat: z.boolean().default(false),
  brandId: z.string().trim().min(1).optional(),
  prompt: trimmed(4_000).refine((s) => s.length >= 1, "Görsel tarifi (prompt) boş olamaz"),
  aspectRatio: z.enum(IMAGE_ASPECT_RATIOS).default("4:5"),
  imageSize: z.enum(["1K", "2K"]).default("2K"),
  referenceAliases: z.array(z.string()).default([]),
  referenceAssetIds: z.array(z.string().trim().min(1)).default([]),
  referenceProducts: z.array(z.string().trim().min(1)).max(4).default([]),
  view: trimmed(80).optional(),
  style: trimmed(500).optional(),
  variants: z.coerce.number().int().min(1).max(MAX_IMAGE_VARIANTS).default(1),
  // Ignored (cut-and-paste is not used any more, 2026-11-30); kept so older calls still parse.
  preserveProductLabel: z.boolean().default(false),
  targetContentId: z.string().trim().min(1).optional(),
  targetSlotId: z.string().trim().min(1).max(128).optional(),
  productPosition: ProductPosition.optional(),
  productScale: z.coerce.number().min(0.2).max(0.9).optional(),
  labelText: trimmed(4_000).optional(),
  strategy: z.string().optional(),
  maxAttempts: z.coerce.number().int().min(1).max(MAX_IMAGE_ATTEMPTS).optional(),
  occasion: ImageOccasion.optional(),
});

/** N12: `search_media`. */
const SearchMediaInput = z.object({
  query: trimmed(200).optional(),
  brandId: z.string().trim().min(1).optional(),
  similarTo: z.string().trim().min(1).optional(),
  kind: z.enum(["image", "logo"]).optional(),
  orientation: AssetOrientation.optional(),
  cutoutOnly: z.boolean().default(false),
  limit: z.coerce.number().int().min(1).max(30).default(12),
  withThumbnails: z.boolean().default(false),
});

const FillPostSlotInput = z.object({
  contentId: z.string().trim().min(1),
  slotId: z.string().trim().min(1).optional(),
  alias: z.string().trim().min(1).optional(),
  assetId: z.string().trim().min(1).optional(),
  slotAssignments: z.record(z.string(), z.string()).optional(),
});

const ExportContentPdfInput = z.object({
  contentId: z.string().trim().min(1),
  version: z.coerce.number().int().min(1).optional(),
});

const PublishNowInput = z.object({
  contentId: z.string().trim().min(1),
  socialAccountId: z.string().trim().min(1),
  platform: Platform.optional(),
  scheduleId: z.string().trim().min(1).optional(),
});

// --- executor ------------------------------------------------------------------------------

/** What the API's approval gate (E7) said: its message and the blocking checks. */
interface ChecksGate {
  message: string;
  issues: string[];
}

/** The approval was refused by the checks (409 about "kontrol"), not by anything else. */
function checksGateOf(error: unknown): ChecksGate | null {
  if (!(error instanceof ApiError) || error.status !== 409) return null;
  if (error.code !== undefined && error.code !== "conflict") return null;
  if (!/kontrol/i.test(error.message)) return null;
  return {
    message: error.message.replace(/^\/api\/[^:]*: /, ""),
    issues: (error.issues ?? []).map((i) => i.message).slice(0, 10),
  };
}

/** A picture in a tool result (base64), sent to MCP clients as an image content block. */
export interface StudioToolImage {
  mediaType: string;
  data: string;
}

export interface StudioToolExecutionResult {
  data: Record<string, unknown>;
  isError: boolean;
  /** Pictures for the model (view_alias, list_aliases thumbnails, view_post). */
  images?: StudioToolImage[];
}

export interface StudioToolOutcome {
  action: "none" | "plan" | "question";
  planId?: string;
  planItems?: number;
  planNotes?: string[];
  toolCalls: string[];
}

export interface StudioToolExecutorOptions {
  api: StudioApi;
  writer: TurnWriter;
  runId: string;
  conversationId: string;
  initialBrandId: string | null;
  initialOpenPlan: Plan | null;
  aliases: readonly KnownAlias[];
  signal: AbortSignal;
  logger?: Logger;
  /** Passed to `plans.generate` when the chat run picked a Claude model/effort. */
  generationChoice?: {
    model?: "opus" | "sonnet" | "haiku" | undefined;
    effort?: AgentEffort | undefined;
  };
  consentPollIntervalMs?: number;
  consentTimeoutMs?: number;
  /** `ask_user`: how long to wait for the answer (default 10 min). */
  askTimeoutMs?: number;
  /** `wait_jobs`: poll interval (default 3 s). */
  jobPollIntervalMs?: number;
  /** Runtime skills (`list_skills` / `get_skill`). */
  skills?: readonly Skill[];
  /** Long edge of pictures returned to the model (default 1568). */
  imageMaxEdge?: number;
  now?: () => Date;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /**
   * The turn's waits: consent cards, `ask_user` and `wait_jobs` run inside it, so the turn's time
   * cap stops and its Claude slot is free meanwhile (U1, U6).
   */
  waits?: TurnWaits;
  /** Where the conversation's tool ledger lives (idempotent generate tools, U7); none = memory. */
  stateDir?: string;
  /**
   * An ElevenLabs key is set: a narration Reels pays for its voice-over, so `generate_reel` with
   * that recipe asks on a consent card first (U-13). False / absent: the free macOS voice.
   */
  paidNarration?: boolean;
  /** Gemini image model `image.generate` will use (shown with its estimated cost). */
  imageModel?: string;
  /** Product pictures: the worker's tries per picture (the consent card's upper cost). */
  imageMaxAttempts?: number;
  /**
   * The owner's message that started this turn (its words and attachments): a device frame it
   * asks for is never lost when the agent leaves `deviceFrame` out (chat/device-frame.ts).
   */
  ownerMessage?: OwnerMessage | null;
  /** Brand setup web reads (`inspect_website`, `import_media_from_url`); tests: fakes. */
  webFetch?: FetchLike;
  dnsLookup?: LookupLike;
  /** `inspect_instagram`'s Meta Graph calls; tests: the fake Graph API. */
  graphFetch?: FetchLike;
  /**
   * `client`: a customer conversation (client-chat.ts): only `CLIENT_TOOLS` are offered and run;
   * every other tool name is refused. Absent / `owner`: the owner's chat (unchanged).
   */
  audience?: "owner" | "client";
  /** `import_media_from_file`'s home folder (tests: a temporary folder; default: the user's). */
  homeDir?: string;
  /**
   * What the brief gate (chat/brief-gaps.ts) reads besides the brief: the conversation (the
   * owner's messages and answers) and the conversation brand's facts and kit notes.
   */
  briefContext?: {
    messages: readonly BriefMessage[];
    facts?: unknown;
    brandNotes?: string | undefined;
    brandName?: string | undefined;
  };
}

/** A plan item (or the post) the brief gate holds back: what only the owner can say. */
export interface BriefWaiting {
  key: string;
  title: string;
  /** Turkish labels ("Ürün", "Konu"). */
  missing: string[];
}

interface BriefGateGo {
  kind: "go";
  /** Lines to append to each item's brief (by item key: "post" or the plan item id). */
  lines: Map<string, string[]>;
  /** A product the owner named for an item. */
  productIds: Map<string, string>;
  /** A card was shown (and answered) now. */
  asked: boolean;
  /** Safe assumptions made without asking ("Varsayım"). */
  assumed: string[];
  waiting: BriefWaiting[];
}

type BriefGateOutcome = BriefGateGo | { kind: "unanswered"; data: Record<string, unknown> };

/** What a generation's result says about its brief (only when the gate did something). */
function briefNote(gate: BriefGateGo, keys: readonly string[]): Record<string, unknown> {
  const added = keys.flatMap((k) => gate.lines.get(k) ?? []);
  if (!gate.asked && added.length === 0 && gate.waiting.length === 0) return {};
  return {
    brief: {
      asked: gate.asked,
      ...(added.length ? { added: added.map((l) => l.slice(0, 300)) } : {}),
      ...(gate.assumed.length
        ? {
            assumptions: gate.assumed,
            note: "Bu bilgiler sorulmadı (bu turda zaten bir soru kartı vardı); postta yazılmayacak. Kullanıcıya tek cümleyle söyle.",
          }
        : {}),
    },
  };
}

/** The result of a generation the brief gate held back (no card could be shown this turn). */
function briefWaitingData(waiting: readonly BriefWaiting[]): Record<string, unknown> {
  return {
    ok: false,
    reason: "brief_incomplete",
    waiting,
    note: `Brief'te uydurulamayacak bilgi eksik (${waiting.map((w) => `“${w.title}”: ${w.missing.join(", ")}`).join("; ")}) ve bu turda zaten bir soru kartı gösterildi; ikinci kart açılmadı, üretim başlamadı. Eksiği kullanıcıya tek cümleyle sor ve turu bitir; cevap gelince brief'e yazıp aracı yeniden çağır.`,
  };
}

export class StudioToolExecutor {
  private brandId: string | null;
  private openPlan: Plan | null;
  /** Planning contexts fetched this turn (`brandId|start|end`). */
  private readonly planningContexts = new Map<string, Promise<PlanningContext>>();
  /** `propose_plan` already handed near-duplicates back once this turn (N6). */
  private similarityReturned = false;
  private stepSeq = 0;
  private questionSeq = 0;
  private consentSeq = 0;
  /** A web tool (WebFetch / WebSearch) ran in this turn (G-04). */
  private webContentRead = false;
  /** Brief questions answered on this turn's card (later calls of the turn reuse them). */
  private readonly turnBriefAnswers: PriorBriefAnswer[] = [];
  private readonly logger: Logger;
  private readonly now: () => Date;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly outcome: StudioToolOutcome = {
    action: "none",
    toolCalls: [],
  };

  /** Calls that create work or spend money, per conversation (U7). */
  private readonly ledger: ToolCallLedger;
  /** Posts whose card is already in this reply (`showPost`). */
  private readonly shownPosts = new Set<string>();

  constructor(private readonly options: StudioToolExecutorOptions) {
    this.brandId = options.initialBrandId;
    this.openPlan = options.initialOpenPlan;
    this.logger = options.logger ?? silentLogger;
    this.now = options.now ?? (() => new Date());
    this.sleep = options.sleep ?? abortableSleep;
    this.ledger = new ToolCallLedger(
      options.stateDir
        ? path.join(
            conversationWorkDir(options.stateDir, options.conversationId),
            "tool-calls.json",
          )
        : undefined,
      () => new Date(),
    );
  }

  /** Run a wait for the owner / other jobs (the turn's clock stops, the Claude slot is free). */
  private idle<T>(fn: () => Promise<T>): Promise<T> {
    return this.options.waits ? this.options.waits.around(fn) : fn();
  }

  /** The earlier identical call of this conversation, as the result to give back (U7). */
  private async earlierCall(
    tool: string,
    key: string,
    repeat: boolean,
  ): Promise<LedgerEntry | null> {
    if (repeat) return null;
    const found = await this.ledger.find(key).catch(() => null);
    if (found) this.logger.info(`tool ${tool}: same call as ${found.at}; not run again`);
    return found;
  }

  /** A customer conversation: only `CLIENT_TOOLS` (client-chat.ts). */
  get clientMode(): boolean {
    return this.options.audience === "client";
  }

  private definitions(): readonly StudioToolDefinition[] {
    return this.clientMode ? CLIENT_TOOLS : STUDIO_TOOLS;
  }

  toolNames(): string[] {
    return this.definitions().map((t) => t.name);
  }

  mcpTools(): StudioToolDefinition[] {
    return [...this.definitions()];
  }

  geminiFunctionDeclarations(): {
    name: string;
    description: string;
    parameters: ToolJsonSchema;
  }[] {
    return this.definitions().map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.inputSchema,
    }));
  }

  async execute(
    rawName: string,
    rawArgs: unknown,
    rawCallId?: string,
  ): Promise<StudioToolExecutionResult> {
    const name = rawName.replace(/^mcp__studio__/, "");
    const args =
      rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
        ? (rawArgs as Record<string, unknown>)
        : {};
    this.outcome.toolCalls.push(name);
    const stepId = this.makeStepId(rawCallId);

    if (this.clientMode) return this.executeClientTool(name, args, stepId);
    if (CLIENT_TOOL_NAMES.has(name)) {
      return {
        data: { ok: false, error: "Bu araç yalnızca müşteri sohbetlerinde var." },
        isError: true,
      };
    }

    // Comments and performance (engagement-tools.ts): replies and moderation ask on a card.
    if (ENGAGEMENT_TOOL_NAMES.has(name)) return this.runEngagementTool(stepId, name, args);

    if (CONTENT_MEDIA_TOOL_NAMES.has(name)) return this.contentMediaStep(stepId, name, args);

    switch (name) {
      case "list_brands":
        return this.runSafe(stepId, name, "Markalar listeleniyor…", "Markalar okundu", () =>
          this.listBrands(),
        );
      case "get_brand_profile":
        return this.runSafe(stepId, name, "Marka profili okunuyor…", "Marka profili okundu", () =>
          this.getBrandProfile(args),
        );
      case "set_conversation_brand":
        return this.runSafe(
          stepId,
          name,
          "Sohbet markası ayarlanıyor…",
          "Sohbet markası ayarlandı",
          () => this.setConversationBrand(args),
        );
      case "propose_plan":
        return this.runSafe(
          stepId,
          name,
          "İçerik planı hazırlanıyor…",
          "İçerik planı hazırlandı",
          () => this.proposePlan(args),
        );
      case "get_planning_context":
        return this.runSafe(
          stepId,
          name,
          "Özel günler ve geçmiş okunuyor…",
          "Özel günler ve geçmiş okundu",
          () => this.getPlanningContext(args),
        );
      case "ask_question":
        // Older name (no longer listed): adds the card without waiting for the answer.
        return this.runSafe(stepId, name, "Soru hazırlanıyor…", "Soru eklendi", () =>
          this.askQuestion(args),
        );
      case "ask_user":
        return this.runSafe(stepId, name, "Cevabın bekleniyor…", "Cevap alındı", () =>
          this.askUser(args),
        );
      case "list_aliases":
        return this.runSafe(stepId, name, "Görseller listeleniyor…", "Görseller listelendi", () =>
          this.listAliases(args),
        );
      case "search_media":
        return this.runSafe(stepId, name, "Medyada aranıyor…", "Medyada arandı", () =>
          this.searchMedia(args),
        );
      case "view_alias":
        return this.runSafe(stepId, name, "Görsele bakılıyor…", "Görsele bakıldı", () =>
          this.viewAlias(args),
        );
      case "view_post":
        return this.runSafe(stepId, name, "Posta bakılıyor…", "Posta bakıldı", () =>
          this.viewPost(args),
        );
      case "generate_post": {
        // The step names what is made ("Story üretimi…"): the chat's summary row reads it.
        const noun =
          typeof args.type === "string"
            ? contentNoun(args.type)
            : typeof args.planItemId === "string"
              ? "İçerik"
              : "Post";
        return this.runSafe(
          stepId,
          name,
          `${noun} üretimi başlatılıyor…`,
          `${noun} üretimi kuyruğa alındı`,
          () => this.generatePost(args, rawCallId, stepId),
        );
      }
      case "list_products":
        return this.runSafe(stepId, name, "Ürünler listeleniyor…", "Ürünler listelendi", () =>
          this.listProducts(args),
        );
      case "get_product":
        return this.runSafe(stepId, name, "Ürün okunuyor…", "Ürün okundu", () =>
          this.getProduct(args),
        );
      case "generate_reel":
        return this.generateReelStep(stepId, args, rawCallId);
      case "wait_jobs":
        return this.runSafe(stepId, name, "Üretim bekleniyor…", "Üretim bitti", () =>
          this.waitJobs(args),
        );
      case "revise_post":
        return this.runSafe(stepId, name, "Düzeltme başlatılıyor…", "Düzeltme kuyruğa alındı", () =>
          this.revisePost(args),
        );
      case "list_skills":
        return this.runSafe(stepId, name, "Beceriler listeleniyor…", "Beceriler listelendi", () =>
          this.listSkills(),
        );
      case "get_skill":
        return this.runSafe(stepId, name, "Beceri okunuyor…", "Beceri okundu", () =>
          this.getSkill(args),
        );
      case "list_contents":
        return this.runSafe(stepId, name, "Postlar listeleniyor…", "Postlar okundu", () =>
          this.listContents(args),
        );
      case "get_content":
        return this.runSafe(stepId, name, "Post inceleniyor…", "Post incelendi", () =>
          this.getContent(args),
        );
      case "list_social_accounts":
        return this.runSafe(
          stepId,
          name,
          "Sosyal hesaplar kontrol ediliyor…",
          "Sosyal hesaplar okundu",
          () => this.listSocialAccounts(args),
        );
      case "create_brand":
        return this.runSafe(stepId, name, "Marka oluşturuluyor…", "Marka oluşturuldu", () =>
          this.createBrand(args),
        );
      case "update_brand_settings":
        return this.runSafe(
          stepId,
          name,
          "Marka ayarları kaydediliyor…",
          "Marka ayarları kaydedildi",
          () => this.updateBrandSettings(args),
        );
      case "analyze_brand":
        return this.runSafe(
          stepId,
          name,
          "Marka analizi başlatılıyor…",
          "Marka analizi kuyruğa alındı",
          () => this.analyzeBrand(args),
        );
      case "inspect_website":
        return this.runSafe(stepId, name, "Web sitesi inceleniyor…", "Web sitesi incelendi", () => {
          this.webContentRead = true;
          return inspectWebsiteTool(this.brandSetupEnv(), args);
        });
      case "inspect_instagram":
        return this.runSafe(
          stepId,
          name,
          "Instagram hesabı inceleniyor…",
          "Instagram hesabı incelendi",
          () => {
            this.webContentRead = true;
            return inspectInstagramTool(this.brandSetupEnv(), args);
          },
        );
      case "import_media_from_url":
        return this.runSafe(stepId, name, "Görsel alınıyor…", "Görsel medyaya eklendi", () =>
          importMediaFromUrlTool(this.brandSetupEnv(), args),
        );
      case "update_brand_kit":
        return this.runSafe(
          stepId,
          name,
          "Marka kiti güncelleniyor…",
          "Marka kiti güncellendi",
          () => updateBrandKitTool(this.brandSetupEnv(), args),
        );
      case "create_product":
        return this.runSafe(stepId, name, "Ürün ekleniyor…", "Ürün eklendi", () =>
          createProductTool(this.brandSetupEnv(), args),
        );
      case "update_product":
        return this.runSafe(stepId, name, "Ürün güncelleniyor…", "Ürün güncellendi", () =>
          updateProductTool(this.brandSetupEnv(), args),
        );
      case "add_social_account":
        return this.runSafe(stepId, name, "Sosyal hesap ekleniyor…", "Sosyal hesap eklendi", () =>
          addSocialAccountTool(this.brandSetupEnv(), args),
        );
      case "generate_ai_image":
        return this.generateAiImage(stepId, args, rawCallId);
      case "upgrade_product_photo":
        return this.upgradeProductPhoto(stepId, args, rawCallId);
      case "read_product_label":
        return this.runSafe(
          stepId,
          name,
          "Ürün etiketi okunuyor…",
          "Etiket okuma kuyruğa alındı",
          () => this.readProductLabel(args),
        );
      case "fill_post_slot":
        return this.runSafe(
          stepId,
          name,
          "Görsel yuvası dolduruluyor…",
          "Görsel yuvası doldurma kuyruğa alındı",
          () => this.fillPostSlot(args),
        );
      case "export_content_pdf":
        return this.runSafe(
          stepId,
          name,
          "PDF dışa aktarımı başlatılıyor…",
          "PDF dışa aktarımı kuyruğa alındı",
          () => this.exportContentPdf(args),
        );
      case "accept_and_generate_plan":
        return this.acceptAndGeneratePlan(stepId, args);
      case "approve_content":
        return this.approveContent(stepId, args);
      case "schedule_content":
        return this.scheduleContent(stepId, args);
      case "schedule_plan":
        return this.schedulePlan(stepId, args);
      case "publish_now":
        return this.publishNow(stepId, args);
      case "list_tools":
        return this.runSafe(stepId, name, "Araçlara bakılıyor…", "Araçlara bakıldı", () =>
          listToolsTool(this.toolManagerEnv(stepId, name, null)),
        );
      case "install_tool":
        return this.installTool(stepId, args);
      case "canvas_outline":
        return this.runSafe(stepId, name, "Tuval belgesi okunuyor…", "Tuval belgesi okundu", () =>
          canvasOutlineTool(this.canvasEnv(), args),
        );
      case "canvas_edit":
        return this.runSafe(stepId, name, "Tuvalde düzenleniyor…", "Tuval düzenlendi", async () => {
          const out = await canvasEditTool(this.canvasEnv(), args);
          if (out.version !== undefined) {
            await this.options.writer
              .setPart({
                type: "content_ref",
                contentId: String(out.data.contentId),
                version: out.version,
                note: "Tuvalde düzenlendi",
              })
              .catch((error: unknown) => {
                if (error instanceof RunClosedError) throw error;
              });
          }
          return out;
        });
      case "canvas_screenshot":
        return this.runSafe(stepId, name, "Karelere bakılıyor…", "Karelere bakıldı", () =>
          canvasScreenshotTool(this.canvasEnv(), args),
        );
      case "set_publish_details":
        return this.setPublishDetails(stepId, args);
      case "list_templates":
        return this.runSafe(stepId, name, "Şablonlar okunuyor…", "Şablonlar okundu", () =>
          listTemplatesTool(this.templateEnv(), args),
        );
      case "generate_from_template":
        return this.runSafe(
          stepId,
          name,
          "Şablonla post başlatılıyor…",
          "Şablonla post kuyruğa alındı",
          () => this.onceThenRef(name, args, rawCallId, generateFromTemplateTool, stepId),
        );
      case "repurpose_content":
        return this.runSafe(
          stepId,
          name,
          "Dönüştürme başlatılıyor…",
          "Dönüştürme kuyruğa alındı",
          () => this.onceThenRef(name, args, rawCallId, repurposeContentTool),
        );
      default:
        // Brand administration, plan items and schedules (brand-admin-tools.ts).
        if (isBrandAdminTool(name)) return this.brandAdminStep(stepId, name, args);
        return {
          data: { ok: false, error: `Bilinmeyen araç: ${name}` },
          isError: true,
        };
    }
  }

  /** What the tool-manager tools use of this turn (tool-manager-tools.ts). */
  private toolManagerEnv(
    stepId: string,
    tool: string,
    step: { index: number; runningLabel: string; doneLabel: string } | null,
  ): ToolManagerToolEnv {
    return {
      api: this.options.api,
      signal: this.options.signal,
      consent: (input) => {
        if (!step) throw new Error("consent needs a step");
        return this.awaitConsent({
          tool,
          title: input.title,
          detail: input.detail,
          stepId,
          stepIndex: step.index,
          doneLabel: step.doneLabel,
        });
      },
      idle: (fn) => this.idle(fn),
      sleep: (ms, signal) => this.sleep(ms, signal),
      progress: async (summary) => {
        if (!step) return;
        await this.options.writer.setPart(
          {
            type: "tool_step",
            id: stepId,
            name: tool,
            label: step.runningLabel,
            state: "running",
            summary: summary.slice(0, 300),
          },
          step.index,
        );
      },
      ...(this.options.jobPollIntervalMs !== undefined
        ? { jobPollMs: this.options.jobPollIntervalMs }
        : {}),
    };
  }

  /** `install_tool`: a consent card with source and size, then the `tool.install` job. */
  private async installTool(
    stepId: string,
    args: Record<string, unknown>,
  ): Promise<StudioToolExecutionResult> {
    const tool = "install_tool";
    const runningLabel = "Araç kuruluyor…";
    const stepIndex = await this.options.writer.setPart({
      type: "tool_step",
      id: stepId,
      name: tool,
      label: runningLabel,
      state: "running",
      summary: null,
    });
    try {
      const out = await installToolTool(
        this.toolManagerEnv(stepId, tool, {
          index: stepIndex,
          runningLabel,
          doneLabel: "Araç kurulumu",
        }),
        args,
      );
      await this.options.writer.setPart(
        {
          type: "tool_step",
          id: stepId,
          name: tool,
          label: out.label ?? "Araç kuruldu",
          state: "done",
          summary: out.summary.slice(0, 300),
        },
        stepIndex,
      );
      return { data: out.data, isError: false };
    } catch (error) {
      return this.failStep(stepId, tool, runningLabel, stepIndex, error);
    }
  }

  /**
   * `set_publish_details`: on an approved / scheduled post a first-comment change goes through a
   * consent card first (G-04); the card warns when web content was read in this turn.
   */
  private async setPublishDetails(
    stepId: string,
    args: Record<string, unknown>,
  ): Promise<StudioToolExecutionResult> {
    const tool = "set_publish_details";
    const runningLabel = "Yayın ayrıntıları kaydediliyor…";
    const doneLabel = "Yayın ayrıntıları kaydedildi";
    this.options.signal.throwIfAborted();
    const stepIndex = await this.options.writer.setPart({
      type: "tool_step",
      id: stepId,
      name: tool,
      label: runningLabel,
      state: "running",
      summary: null,
    });
    try {
      const out = await setPublishDetailsTool(
        {
          api: this.options.api,
          signal: this.options.signal,
          consent: (input) =>
            this.awaitConsent({
              tool,
              title: input.title,
              detail: input.detail,
              stepId,
              stepIndex,
              doneLabel: "Yayın ayrıntıları",
            }),
          webContentRead: () => this.webContentRead,
        },
        args,
      );
      if (out.data.allowed === false) return { data: out.data, isError: false };
      await this.options.writer.setPart(
        {
          type: "tool_step",
          id: stepId,
          name: tool,
          label: doneLabel,
          state: "done",
          summary: out.summary.slice(0, 300),
        },
        stepIndex,
      );
      return { data: out.data, isError: false };
    } catch (error) {
      return this.failStep(stepId, tool, runningLabel, stepIndex, error);
    }
  }

  /**
   * Comments and performance (engagement-tools.ts): one step per call; replying, moderating and
   * retrying go through a consent card on that step (the card warns after web reads).
   */
  private async runEngagementTool(
    stepId: string,
    tool: string,
    args: Record<string, unknown>,
  ): Promise<StudioToolExecutionResult> {
    const [runningLabel, doneLabel] = ENGAGEMENT_TOOL_LABELS[tool] ?? ["Çalışıyor…", "Bitti"];
    this.options.signal.throwIfAborted();
    const stepIndex = await this.options.writer.setPart({
      type: "tool_step",
      id: stepId,
      name: tool,
      label: runningLabel,
      state: "running",
      summary: null,
    });
    try {
      const out = await executeEngagementTool(
        {
          api: this.options.api,
          signal: this.options.signal,
          brandFor: async (raw) => {
            const brand = await this.resolveBrand(await this.requireBrandId(raw));
            return { id: brand.id, name: brand.name };
          },
          brandIdOrNull: (raw) => this.brandIdFor(raw),
          consent: (input) =>
            this.awaitConsent({
              tool,
              title: input.title,
              detail: input.detail,
              stepId,
              stepIndex,
              doneLabel,
            }),
          webContentRead: () => this.webContentRead,
        },
        tool,
        args,
      );
      // A declined card already closed the step ("Kullanıcı izin vermedi" / "Onay süresi doldu").
      if (out.data.allowed === false) return { data: out.data, isError: false };
      await this.options.writer.setPart(
        {
          type: "tool_step",
          id: stepId,
          name: tool,
          label: doneLabel,
          state: "done",
          summary: out.summary ? out.summary.slice(0, 300) : null,
        },
        stepIndex,
      );
      return { data: out.data, isError: false };
    } catch (error) {
      return this.failStep(stepId, tool, runningLabel, stepIndex, error);
    }
  }

  /**
   * A post / media / music tool (content-media-tools.ts) in its chat step; a guarded one shows its
   * consent card next to the step (the card's answer closes the step when it is not a yes).
   */
  private async contentMediaStep(
    stepId: string,
    tool: string,
    args: Record<string, unknown>,
  ): Promise<StudioToolExecutionResult> {
    const [runningLabel, doneLabel, noun] = CONTENT_MEDIA_STEP_LABELS[tool] ?? [
      "Çalışıyor…",
      "Bitti",
      tool,
    ];
    this.options.signal.throwIfAborted();
    const stepIndex = await this.options.writer.setPart({
      type: "tool_step",
      id: stepId,
      name: tool,
      label: runningLabel,
      state: "running",
      summary: null,
    });
    try {
      const out = await runContentMediaTool(
        {
          api: this.options.api,
          signal: this.options.signal,
          audience: this.options.audience ?? "owner",
          ...(this.options.homeDir ? { homeDir: this.options.homeDir } : {}),
          brandFor: async (raw) => {
            const brand = await this.resolveBrand(await this.requireBrandId(raw));
            return { id: brand.id, name: brand.name };
          },
          consent: (input) =>
            this.awaitConsent({ tool, ...input, stepId, stepIndex, doneLabel: noun }),
        },
        tool,
        args,
      );
      if (out.data.allowed === false) return { data: out.data, isError: false };
      await this.options.writer.setPart(
        {
          type: "tool_step",
          id: stepId,
          name: tool,
          label: out.data.ok === false ? noun : (out.label ?? doneLabel),
          state: "done",
          summary: out.summary ? out.summary.slice(0, 300) : null,
        },
        stepIndex,
      );
      return { data: out.data, isError: false };
    } catch (error) {
      return this.failStep(stepId, tool, runningLabel, stepIndex, error);
    }
  }

  /**
   * A brand-admin tool's step (brand-admin-tools.ts): its consent card, when it has one, goes next
   * to the step; a denied or expired card leaves the step as `awaitConsent` closed it.
   */
  private async brandAdminStep(
    stepId: string,
    tool: string,
    args: Record<string, unknown>,
  ): Promise<StudioToolExecutionResult> {
    const [runningLabel, doneLabel] = BRAND_ADMIN_STEP_LABELS[tool] ?? ["Çalışıyor…", "Bitti"];
    this.options.signal.throwIfAborted();
    const stepIndex = await this.options.writer.setPart({
      type: "tool_step",
      id: stepId,
      name: tool,
      label: runningLabel,
      state: "running",
      summary: BRAND_ADMIN_CONSENT_TOOLS.has(tool) ? "Kullanıcı izni bekleniyor…" : null,
    });
    try {
      const env: BrandAdminToolEnv = {
        api: this.options.api,
        signal: this.options.signal,
        brandFor: async (raw) => {
          const brand = await this.resolveBrand(await this.requireBrandId(raw));
          return { id: brand.id, name: brand.name };
        },
        brandIdOrNull: (raw) => this.brandIdFor(raw),
        productRef: (raw, brandId) => this.productRef(raw, brandId),
        openPlanId: () => this.openPlan?.id ?? null,
        planChanged: (plan) => {
          if (this.openPlan?.id === plan.id) this.openPlan = plan;
        },
        consent: (input) =>
          this.awaitConsent({
            tool,
            title: input.title,
            detail: input.detail,
            stepId,
            stepIndex,
            doneLabel,
          }),
      };
      const out = await runBrandAdminTool(env, tool, args);
      if (out.data.allowed === false) return { data: out.data, isError: false };
      await this.options.writer.setPart(
        {
          type: "tool_step",
          id: stepId,
          name: tool,
          label: out.label ?? doneLabel,
          state: "done",
          summary: out.summary ? out.summary.slice(0, 300) : null,
        },
        stepIndex,
      );
      return { data: out.data, isError: false };
    } catch (error) {
      return this.failStep(stepId, tool, runningLabel, stepIndex, error);
    }
  }

  /** What the brand setup tools use of this turn (brand-setup-tools.ts). */
  private brandSetupEnv(): BrandSetupToolEnv {
    return {
      api: this.options.api,
      signal: this.options.signal,
      logger: this.logger,
      brandFor: async (raw) => {
        const id = await this.requireBrandId(raw);
        const brand = await this.resolveBrand(id);
        return { id: brand.id, name: brand.name };
      },
      productRef: (raw, brandId) => this.productRef(raw, brandId),
      webFetch: this.options.webFetch,
      dnsLookup: this.options.dnsLookup,
      graphFetch: this.options.graphFetch,
    };
  }

  /**
   * The brand a call means (the central resolver for brand-bound tools): its `brandId` argument
   * (id or slug; another brand than the conversation's, or a brandless conversation), else the
   * conversation's brand. The conversation's own brand is never changed here.
   */
  private async brandIdFor(raw: unknown): Promise<string | null> {
    if (typeof raw === "string" && raw.trim()) return (await this.resolveBrand(raw.trim())).id;
    return this.brandId;
  }

  private async requireBrandId(raw: unknown): Promise<string> {
    const id = await this.brandIdFor(raw);
    if (!id) throw new Error(NO_BRAND_ERROR);
    return id;
  }

  /**
   * Marks that a web tool (WebFetch / WebSearch) ran in this turn; consent cards that change
   * public post fields then say so (G-04).
   */
  noteWebContentRead(): void {
    this.webContentRead = true;
  }

  /** A version of a post (null: not there). */
  private async versionOrNull(contentId: string, version: number) {
    try {
      return await this.options.api.client.contents.versions.get(contentId, version, {
        signal: this.options.signal,
      });
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return null;
      throw error;
    }
  }

  /** What the template tools use of this turn (template-tools.ts). */
  private templateEnv(stepId?: string): TemplateToolEnv {
    return {
      api: this.options.api,
      signal: this.options.signal,
      conversationId: this.options.conversationId,
      brandId: this.brandId,
      resolveAlias: (alias) => this.resolveAliasToAssetId(alias),
      ...this.generationPayloadExtras(),
      briefGate: (input) => this.templateBriefGate(input),
      ...(stepId
        ? {
            slotImageConsent: (input) =>
              this.slotImageConsent(stepId, { ...input, posts: 1 }, "generate_from_template"),
          }
        : {}),
    };
  }

  /**
   * A tool that queues work, run once per conversation for the same arguments (U7); the post it
   * made goes into the message as a card.
   */
  private async onceThenRef(
    tool: string,
    args: Record<string, unknown>,
    callId: string | undefined,
    run: (
      env: TemplateToolEnv,
      args: Record<string, unknown>,
    ) => Promise<{ data: Record<string, unknown>; summary: string; contentId: string | null }>,
    /** The tool's step: a paid-consent card it may show goes next to it. */
    stepId?: string,
  ) {
    const { repeat, ...rest } = args;
    const key = toolCallKey(tool, { ...rest, brandId: this.brandId });
    const earlier = await this.earlierCall(tool, key, repeat === true);
    if (earlier) {
      return {
        data: {
          ...earlier.data,
          duplicate: true,
          note: "Bu istek bu sohbette zaten kuyruğa alınmıştı; ikinci kez açılmadı. Bitmesini wait_jobs ile bekle. Kullanıcı bilerek bir tane daha isterse repeat: true ile çağır.",
        },
        summary: "zaten kuyrukta",
      };
    }
    const out = await run(this.templateEnv(stepId), rest);
    // Nothing was made (the brief gate held it back): not remembered, the same call may come again.
    if (out.contentId === null) return { data: out.data, summary: out.summary };
    await this.ledger.put({ key, tool, callId: callId ?? null, data: out.data });
    await this.options.writer
      .setPart({ type: "content_ref", contentId: out.contentId, version: null, note: "Üretiliyor" })
      .catch((error: unknown) => {
        if (error instanceof RunClosedError) throw error;
      });
    return { data: out.data, summary: out.summary };
  }

  /** What the canvas tools use of this turn (canvas-tools.ts). */
  private canvasEnv(): CanvasToolEnv {
    return {
      api: this.options.api,
      signal: this.options.signal,
      conversationId: this.options.conversationId,
      sleep: this.sleep,
      pollMs: Math.min(this.options.jobPollIntervalMs ?? DEFAULT_JOB_POLL_MS, 1_500),
      resolveAlias: (alias) => this.resolveAliasToAssetId(alias),
      picture: (assetId, maxEdge) => this.pictureOf(assetId, maxEdge),
      ...(this.options.imageMaxEdge ? { imageMaxEdge: this.options.imageMaxEdge } : {}),
    };
  }

  // --- safe tools --------------------------------------------------------------------------

  private async runSafe(
    stepId: string,
    name: string,
    runningLabel: string,
    doneLabel: string,
    fn: () => Promise<{
      data: Record<string, unknown>;
      summary: string | null;
      images?: StudioToolImage[];
      /** Label of the finished step when it differs from `doneLabel`. */
      label?: string;
      /** What the step found or made, for its row in the chat to open into. */
      details?: ToolStepDetail[];
    }>,
  ): Promise<StudioToolExecutionResult> {
    this.options.signal.throwIfAborted();
    const stepIndex = await this.options.writer.setPart({
      type: "tool_step",
      id: stepId,
      name,
      label: runningLabel,
      state: "running",
      summary: null,
    });
    try {
      const { data, summary, images, label, details } = await fn();
      await this.options.writer.setPart(
        {
          type: "tool_step",
          id: stepId,
          name,
          label: label ?? doneLabel,
          state: "done",
          summary: summary ? summary.slice(0, 300) : null,
          ...(details?.length ? { details: details.slice(0, 60) } : {}),
        },
        stepIndex,
      );
      return { data, isError: false, ...(images?.length ? { images } : {}) };
    } catch (error) {
      if (this.options.signal.aborted || error instanceof RunClosedError) throw error;
      const msg = error instanceof Error ? error.message : String(error);
      this.logger.warn(`tool ${name} failed: ${msg}`);
      await this.options.writer.setPart(
        {
          type: "tool_step",
          id: stepId,
          name,
          label: runningLabel,
          state: "error",
          summary: msg.slice(0, 300),
        },
        stepIndex,
      );
      return { data: { ok: false, error: msg.slice(0, 1_000) }, isError: true };
    }
  }

  // --- customer mode (client-chat.ts) --------------------------------------------------------

  /** A customer conversation's tool call: only `CLIENT_TOOLS`; everything else is refused. */
  private async executeClientTool(
    name: string,
    args: Record<string, unknown>,
    stepId: string,
  ): Promise<StudioToolExecutionResult> {
    if (!CLIENT_TOOL_NAMES.has(name)) {
      this.logger.warn(`tool ${name} refused: customer conversation`);
      return { data: { ok: false, error: NOT_IN_CLIENT_CHAT }, isError: true };
    }
    const turns = this.options.api.client.workerTurns.client;
    const runId = this.options.runId;
    const init = { signal: this.options.signal };
    switch (name) {
      case "client_list_posts":
        return this.runSafe(stepId, name, "Postlara bakılıyor…", "Postlara bakıldı", async () => {
          const input = ClientListPostsInput.parse(args);
          const page = await turns.contents(
            runId,
            { limit: input.limit, ...(input.state ? { state: input.state } : {}) },
            init,
          );
          return {
            data: {
              posts: page.items.map((p) => ({
                contentId: p.id,
                type: p.type,
                title: p.title,
                caption: p.caption.slice(0, 300),
                state: p.state,
                sharedAt: p.sharedAt,
                scheduledAt: p.scheduledAt,
                publishedAt: p.publishedAt,
              })),
              more: page.nextCursor !== null,
            },
            summary: `${page.items.length} post`,
          };
        });
      case "client_get_post":
        return this.runSafe(stepId, name, "Posta bakılıyor…", "Posta bakıldı", async () => {
          const input = ClientGetPostInput.parse(args);
          const post = await turns.content(runId, input.contentId, init);
          return {
            data: {
              contentId: post.id,
              type: post.type,
              title: post.title,
              caption: post.caption,
              state: post.state,
              slides: post.slides.length,
              schedules: post.schedules,
              message: post.message,
            },
            summary: post.title ?? post.id,
          };
        });
      case "client_calendar":
        return this.runSafe(stepId, name, "Takvime bakılıyor…", "Takvime bakıldı", async () => {
          const input = ClientCalendarInput.parse(args);
          const calendar = await turns.calendar(
            runId,
            { ...(input.from ? { from: input.from } : {}), ...(input.to ? { to: input.to } : {}) },
            init,
          );
          return {
            data: {
              from: calendar.from,
              to: calendar.to,
              items: calendar.items.map((i) => ({
                contentId: i.contentId,
                title: i.title,
                type: i.type,
                platform: i.platform,
                scheduledAt: i.scheduledAt,
                status: i.status,
              })),
            },
            summary: `${calendar.items.length} kayıt`,
          };
        });
      case "request_revision":
        return this.runSafe(
          stepId,
          name,
          "İstek kaydediliyor…",
          "İstek ajansa iletildi",
          async () => {
            const input = RequestRevisionInput.parse(args);
            const result = await turns.revision(
              runId,
              {
                contentId: input.contentId,
                body: input.request,
                ...(input.slideIndex !== undefined ? { slideIndex: input.slideIndex } : {}),
              },
              init,
            );
            return {
              data: { ok: true, recordedAs: result.kind },
              summary: result.kind === "changes_requested" ? "düzeltme istendi" : "not bırakıldı",
            };
          },
        );
      default: {
        // note_to_agency: an "Ajansa iletildi" card in the conversation (the agency sees it, and the
        // customer's message already flagged the conversation for it).
        let input: z.output<typeof NoteToAgencyInput>;
        try {
          input = NoteToAgencyInput.parse(args);
        } catch (error) {
          return {
            data: { ok: false, error: (error as Error).message.slice(0, 500) },
            isError: true,
          };
        }
        await this.options.writer.setPart({
          type: "progress",
          stepId: `agency-note-${stepId}`.slice(0, 64),
          label: "Ajansa iletildi",
          state: "done",
          detail: input.note,
          current: null,
          total: null,
        });
        return { data: { ok: true, delivered: true }, isError: false };
      }
    }
  }

  private async listBrands() {
    const res = await this.options.api.client.brands.list(
      { status: "active", limit: 100 },
      { signal: this.options.signal },
    );
    const brands = res.items.map((b) => ({
      id: b.id,
      name: b.name,
      slug: b.slug,
      defaultLanguage: b.defaultLanguage,
    }));
    const summary = brands.length === 0 ? "Aktif marka yok" : `${brands.length} aktif marka`;
    return { data: { ok: true, brands }, summary };
  }

  private async getBrandProfile(args: Record<string, unknown>) {
    const rawId =
      typeof args.brandId === "string" && args.brandId.trim() ? args.brandId.trim() : null;
    const targetId = rawId ?? this.brandId;
    if (!targetId) {
      throw new Error("Marka seçilmedi; brandId verin veya önce list_brands ile markaları okuyun.");
    }
    const brand = await this.resolveBrand(targetId);
    let profile = null;
    try {
      profile = await this.options.api.client.brandProfiles.current(brand.id, {
        signal: this.options.signal,
      });
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 404)) throw error;
    }
    const summary = profile
      ? `${brand.name} (sürüm ${profile.version})`
      : `${brand.name} (onaylı profil yok)`;
    const pf = profile ? profileFacts(profile.tokens) : null;
    // I3: the caption voice learned from the brand's published posts (the series profile).
    let captionVoice: Record<string, unknown> | null = null;
    try {
      const series = await this.options.api.client.brandSeries.get(brand.id, {
        signal: this.options.signal,
      });
      const v = series.profile?.voice;
      if (v?.overall) {
        const off = new Set(series.settings.disabledFamilies);
        const fresh = v.summary && v.summary.hash === v.hash ? v.summary : null;
        captionVoice = {
          overall: captionVoiceLines(v.overall),
          ...(fresh?.overall ? { guidance: fresh.overall } : {}),
          families: v.families
            .filter((f) => !off.has(f.key))
            .map((f) => ({
              id: f.key,
              name: f.label,
              lines: captionVoiceLines(f.voice),
              exemplars: f.voice.exemplars.slice(0, 2).map((e) => e.caption),
            })),
          exemplars: v.overall.exemplars
            .filter((e) => !e.familyId || !off.has(e.familyId))
            .slice(0, 3)
            .map((e) => e.caption),
        };
      }
    } catch (error) {
      if (this.options.signal?.aborted) throw error;
    }
    return {
      data: {
        ok: true,
        brand: {
          id: brand.id,
          name: brand.name,
          slug: brand.slug,
          defaultLanguage: brand.defaultLanguage,
        },
        profile: profile
          ? {
              version: profile.version,
              status: profile.status,
              provisional: pf?.provisional ?? false,
              voice: profile.voice,
              designRules: profile.designRules,
              facts: pf?.facts ?? null,
            }
          : null,
        ...(captionVoice ? { captionVoice } : {}),
      },
      summary,
    };
  }

  private async setConversationBrand(args: Record<string, unknown>) {
    const raw = typeof args.brandId === "string" ? args.brandId.trim() : "";
    if (!raw) throw new Error("brandId gerekli.");
    const brand = await this.resolveBrand(raw);
    const updated = await this.options.api.client.conversations.update(
      this.options.conversationId,
      { brandId: brand.id },
      { signal: this.options.signal },
    );
    this.brandId = updated.brandId;
    return {
      data: {
        ok: true,
        conversationId: updated.id,
        brandId: updated.brandId,
        brandName: brand.name,
      },
      summary: brand.name,
    };
  }

  private async proposePlan(args: Record<string, unknown>) {
    const parsed = ProposePlanInput.safeParse(args);
    if (!parsed.success) {
      throw new Error(`Geçersiz plan verisi: ${z.prettifyError(parsed.error).slice(0, 300)}`);
    }
    const input = parsed.data;
    let explicitBrandId: string | undefined;
    if (!this.brandId) {
      if (input.brandId) {
        const brand = await this.resolveBrand(input.brandId);
        explicitBrandId = brand.id;
      } else {
        const active = (
          await this.options.api.client.brands.list(
            { status: "active", limit: 100 },
            { signal: this.options.signal },
          )
        ).items;
        if (active.length === 1 && active[0]) {
          explicitBrandId = active[0].id;
        } else {
          throw new Error(
            "Konuşmanın henüz markası yok; brandId belirtin ya da ask_user ile hangi marka olduğunu sorun.",
          );
        }
      }
    }
    const { plan, notes } = convertPlan(input, {
      aliases: this.options.aliases,
      ...(explicitBrandId ? { brandId: explicitBrandId } : {}),
    });
    // The items' products (`@ürün`): named by the agent, or @slug mentions in the item's texts.
    const planBrand = explicitBrandId ?? this.brandId;
    if (planBrand) {
      const known = await this.productsOf(planBrand).catch((error: unknown) => {
        this.options.signal.throwIfAborted();
        this.logger.warn(`plan products not resolved: ${(error as Error).message}`);
        return null;
      });
      if (known) {
        plan.items.forEach((item, i) => {
          const given = input.items[i];
          if (!given) return;
          const picked = planItemProducts(known, given, notes, i);
          if (picked.length) item.productIds = picked;
          if (given.imageView) item.imageView = given.imageView;
        });
      }
    }
    // A product item's picture is the AI scene (product-post.ts), never a template cut-out.
    plan.items.forEach((item, i) => {
      const scene = productSceneSlot(item);
      if (!scene) return;
      item.imageSlot = scene.imageSlot;
      item.imageBrief = scene.imageBrief;
      notes.push(
        `${i + 1}. kalem ürün postu: görsel yuvası "ai_generate" yapıldı (ürün sahnesi yapay zekâyla üretilir; ücreti onay kartında sorulur).`,
      );
    });
    if (notes.length > 0) {
      this.logger.info(`plan fixes (${this.options.runId}): ${notes.join("; ")}`);
    }
    // N6: strong near-duplicates of the brand's posts (or of each other) go back to the agent
    // once, before the plan is shown; a second proposal is saved and the API marks what is left.
    // Weaker resemblances are only marks on the card: they must not make the agent rewrite a
    // good plan.
    const brandForCheck = explicitBrandId ?? this.brandId;
    if (brandForCheck && !this.similarityReturned) {
      const marks = await this.nearDuplicates(brandForCheck, plan).catch((error: unknown) => {
        this.logger.warn(`similarity check skipped: ${(error as Error).message}`);
        return null;
      });
      const strong = marks?.map((list) => list.filter(isStrongSimilarity)) ?? [];
      const flagged = strong.filter((m) => m.length > 0).length;
      if (flagged > 0) {
        this.similarityReturned = true;
        return {
          data: {
            ok: false,
            saved: false,
            reason: "similar",
            message: `Plan henüz gösterilmedi: ${flagged} kalem markanın yayınlanmış / hazır postlarından birini ya da plandaki başka bir kalemi neredeyse aynen tekrarlıyor. Yalnızca bu kalemlere bak: gerçekten aynı konuysa yeni bir konu ya da kancayla değiştir; bilerek tekrarlıyorsan (ör. bir seri) aynı kalemlerle yeniden çağır, plan kaydedilir. Diğer kalemlere dokunma.`,
            similar: similarityReport(plan.items, strong),
          },
          summary: `${flagged} kalem önceki bir postu tekrarlıyor`,
          label: "Tekrarlanan kalemler bulundu",
          details: similarityDetails(plan.items, strong),
        };
      }
    }
    const saved = await this.options.writer.putPlan(plan);
    this.openPlan = saved.plan;
    this.brandId = saved.plan.brandId;
    this.outcome.action = "plan";
    this.outcome.planId = saved.plan.id;
    this.outcome.planItems = saved.plan.items.length;
    if (notes.length > 0) this.outcome.planNotes = notes;
    return {
      data: {
        ok: true,
        planId: saved.plan.id,
        brandId: saved.plan.brandId,
        revision: saved.plan.revision,
        status: saved.plan.status,
        itemCount: saved.plan.items.length,
        periodStart: saved.plan.periodStart,
        periodEnd: saved.plan.periodEnd,
        notes,
      },
      summary: `${saved.plan.items.length} post önerildi`,
      details: planItemDetails(saved.plan.items),
    };
  }

  /** The brand's planning context for a period (cached for the turn). */
  private async planningContextFor(
    brandId: string,
    periodStart: string,
    periodEnd: string,
  ): Promise<PlanningContext> {
    const key = `${brandId}|${periodStart}|${periodEnd}`;
    let pending = this.planningContexts.get(key);
    if (!pending) {
      pending = this.options.api.client.planning.context(
        brandId,
        { periodStart, periodEnd },
        { signal: this.options.signal },
      );
      this.planningContexts.set(key, pending);
      pending.catch(() => this.planningContexts.delete(key));
    }
    return pending;
  }

  /** Near-duplicate marks of a proposed plan's items (history + the plan itself). */
  private async nearDuplicates(brandId: string, plan: PlanProposalPut) {
    const ctx = await this.planningContextFor(brandId, plan.periodStart, plan.periodEnd);
    return planItemSimilarities(
      plan.items.map((item) => ({
        title: item.title,
        hook: item.hook ?? null,
        brief: item.brief ?? "",
        pillar: item.pillar ?? null,
        date: item.date ?? null,
      })),
      ctx.history.entries,
    );
  }

  private async getPlanningContext(args: Record<string, unknown>) {
    const parsed = PlanningContextInput.safeParse(args);
    if (!parsed.success) {
      throw new Error(`Geçersiz dönem: ${z.prettifyError(parsed.error).slice(0, 300)}`);
    }
    const input = parsed.data;
    const period = checkPlanPeriod(input.periodStart, input.periodEnd);
    if (period) throw new Error(`Geçersiz dönem: ${period}`);
    const brandId = input.brandId ? (await this.resolveBrand(input.brandId)).id : this.brandId;
    if (!brandId) {
      throw new Error("Konuşmanın markası yok; brandId ver ya da önce markayı belirle.");
    }
    const ctx = await this.planningContextFor(brandId, input.periodStart, input.periodEnd);
    return {
      data: {
        ok: true,
        brandId,
        periodStart: ctx.periodStart,
        periodEnd: ctx.periodEnd,
        specialDays: specialDaysBlock(ctx),
        history: historyBlock(ctx),
      },
      summary: `${ctx.specialDays.length} özel gün, ${ctx.history.entries.length} geçmiş kayıt`,
    };
  }

  private async askQuestion(args: Record<string, unknown>) {
    const parsed = AskQuestionInput.safeParse(args);
    if (!parsed.success) {
      throw new Error(`Geçersiz soru verisi: ${z.prettifyError(parsed.error).slice(0, 300)}`);
    }
    const n = ++this.questionSeq;
    const suffix = this.options.runId.replace(/[^A-Za-z0-9_-]/g, "").slice(-8) || "run";
    const questionId = n === 1 ? `q-${suffix}` : `q-${suffix}-${n}`;
    const part = toQuestionPart(parsed.data, questionId);
    if (!part) throw new Error("Soru metni boş olamaz.");
    await this.options.writer.setPart(part);
    if (this.outcome.action === "none") this.outcome.action = "question";
    return {
      data: {
        ok: true,
        questionId: part.questionId,
        mode: part.mode,
        optionCount: part.options?.length ?? 0,
      },
      summary: part.prompt.slice(0, 140),
    };
  }

  private async listContents(args: Record<string, unknown>) {
    const parsed = ListContentsInput.parse(args);
    const brandId = parsed.brandId ?? this.brandId ?? undefined;
    const res = await this.options.api.client.contents.list(
      {
        ...(brandId ? { brandId } : {}),
        ...(parsed.status ? { status: parsed.status } : {}),
        ...(parsed.type ? { type: parsed.type } : {}),
        limit: parsed.limit,
      },
      { signal: this.options.signal },
    );
    // The profile grid's order (Postlar: Gönderiler / Reels / Hikâyeler), when one brand is
    // listed: each post's place in its tab (`gridIndex`, 1 = top left), the list in that order.
    const places = brandId ? await this.gridPlaces(brandId) : null;
    const contents = res.items.map((c) => ({
      id: c.id,
      brandId: c.brandId,
      type: c.type,
      title: c.title,
      status: c.status,
      targetPlatforms: c.targetPlatforms,
      caption: c.caption.slice(0, 300),
      currentVersion: c.currentVersion,
      approval: c.approval,
      updatedAt: c.updatedAt,
      ...(places?.has(c.id)
        ? { gridTab: places.get(c.id)?.tab, gridIndex: places.get(c.id)?.index }
        : {}),
    }));
    if (places) {
      const rank = (id: string) => places.get(id)?.rank ?? Number.MAX_SAFE_INTEGER;
      contents.sort((a, b) => rank(a.id) - rank(b.id));
    }
    const summary = contents.length === 0 ? "Kayıtlı post yok" : `${contents.length} post okundu`;
    return {
      data: {
        ok: true,
        ...(places
          ? {
              gridOrder:
                "Liste profil ızgarasının sırasında: gridIndex postun kendi sekmesindeki (gonderiler / reels / hikayeler) yeri, 1 sol üst. Sırayı reorder_posts ya da move_post ile değiştirebilirsin.",
            }
          : {}),
        contents,
      },
      summary,
    };
  }

  /** Each post's place in the brand's profile grid (null when the grid cannot be read). */
  private async gridPlaces(
    brandId: string,
  ): Promise<Map<string, { tab: string; index: number; rank: number }> | null> {
    try {
      const grid = await this.options.api.client.contents.gridOrder(brandId, {
        signal: this.options.signal,
      });
      const counts: Record<string, number> = {};
      const places = new Map<string, { tab: string; index: number; rank: number }>();
      grid.items.forEach((item, rank) => {
        const tab =
          item.type === "reel" ? "reels" : item.type === "story" ? "hikayeler" : "gonderiler";
        counts[tab] = (counts[tab] ?? 0) + 1;
        places.set(item.id, { tab, index: counts[tab], rank });
      });
      return places;
    } catch (error) {
      this.options.signal.throwIfAborted();
      if (error instanceof ApiError) return null;
      throw error;
    }
  }

  private async getContent(args: Record<string, unknown>) {
    const parsed = GetContentInput.parse(args);
    parsed.contentId = await this.contentRef(parsed.contentId);
    const content = await this.options.api.client.contents.get(parsed.contentId, {
      signal: this.options.signal,
    });
    const verNum = parsed.version ?? content.currentVersion?.version;
    const version = verNum
      ? await this.options.api.client.contents.versions.get(parsed.contentId, verNum, {
          signal: this.options.signal,
        })
      : null;
    const summary = `${content.title} (${content.status}${version ? `, s${version.version}` : ""})`;
    return {
      data: {
        ok: true,
        content,
        version: version
          ? {
              id: version.id,
              version: version.version,
              origin: version.origin,
              contentHash: version.contentHash,
              slideCount: version.slideCount,
              note: version.note,
              slides: version.slides.map((s, i) => ({
                index: i + 1,
                width: s.width,
                height: s.height,
                renderedAssetId: s.renderedAssetId,
                htmlPreview: s.html.slice(0, 1_500),
              })),
            }
          : null,
      },
      summary,
    };
  }

  /** Question card (1–4 questions), then wait for the owner's answers (or give up after the timeout). */
  private async askUser(args: Record<string, unknown>) {
    const parsed = AskUserInput.safeParse(args);
    if (!parsed.success) {
      throw new Error(`Geçersiz soru verisi: ${z.prettifyError(parsed.error).slice(0, 300)}`);
    }
    const suffix = this.options.runId.replace(/[^A-Za-z0-9_-]/g, "").slice(-8) || "run";
    const parts = parsed.data.map((input) => {
      const mode = input.options.length >= 2 ? (input.multiple ? "multiple" : "single") : "text";
      const n = ++this.questionSeq;
      const questionId = n === 1 ? `q-${suffix}` : `q-${suffix}-${n}`;
      const part = toQuestionPart(
        {
          ...(input.header ? { header: input.header } : {}),
          prompt: input.question,
          mode,
          options: input.options.map((o, i) => ({
            id: o.id?.trim() || `secenek-${i + 1}`,
            label: o.label,
            ...(o.description ? { description: o.description } : {}),
            ...(o.recommended ? { recommended: true } : {}),
            ...(o.preview ? { preview: o.preview } : {}),
          })),
          allowText: mode === "text" ? false : input.allowText,
        },
        questionId,
      );
      if (!part) throw new Error("Soru metni boş olamaz.");
      return part;
    });
    // One write: the questions appear together as one card.
    await this.options.writer.appendParts(parts);
    if (this.outcome.action === "none") this.outcome.action = "question";

    const pollMs = Math.max(this.options.consentPollIntervalMs ?? 1_000, 100);
    // A wait, not a business date: the real clock (the injected `now` may be frozen in tests).
    const deadline = Date.now() + (this.options.askTimeoutMs ?? DEFAULT_ASK_TIMEOUT_MS);
    return this.idle(() =>
      this.pollAnswers(
        parts.map((p) => p.questionId),
        pollMs,
        deadline,
      ),
    );
  }

  /** `ask_user`'s wait until every question of the card is answered or skipped (a turn wait: U1, U6). */
  private async pollAnswers(questionIds: string[], pollMs: number, deadline: number) {
    const single = questionIds.length === 1;
    for (;;) {
      this.options.signal.throwIfAborted();
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return {
          data: {
            ok: true,
            answered: false,
            ...(single ? { questionId: questionIds[0] } : { questionIds }),
            note: "Kullanıcı henüz cevaplamadı. Turu şimdi tek kısa cümleyle bitir; cevap gelince yeni bir tur başlar.",
          },
          summary: "Cevap gelmedi; tur bitiyor",
          label: "Cevap beklenmedi",
        };
      }
      await this.sleep(Math.min(pollMs, remaining), this.options.signal);
      const snapshot = await this.pollTurnMessage();
      if (!snapshot) continue;
      if (["cancelled", "failed", "completed"].includes(snapshot.run.status)) {
        throw new RunClosedError(`run ${this.options.runId} is ${snapshot.run.status}`);
      }
      const cards = questionIds.map((id) =>
        snapshot.message?.parts.find((p) => p.type === "question" && p.questionId === id),
      );
      if (cards.some((card) => card?.type !== "question" || !card.answer)) continue;
      const answers = cards.map((card) => {
        const q = card as Extract<typeof card, { type: "question" }> & {
          answer: NonNullable<QuestionPart["answer"]>;
        };
        const labels = q.answer.optionIds.map(
          (id) => q.options.find((o) => o.id === id)?.label ?? id,
        );
        return {
          questionId: q.questionId,
          ...(q.header ? { header: q.header } : {}),
          question: q.prompt,
          optionIds: q.answer.optionIds,
          labels,
          text: q.answer.text,
          ...(q.answer.skipped ? { skipped: true } : {}),
        };
      });
      const said = answers
        .map((a) =>
          a.skipped ? "atlandı" : [...a.labels, a.text ?? ""].filter(Boolean).join(", "),
        )
        .join(" · ");
      if (this.outcome.action === "question") this.outcome.action = "none";
      const first = answers[0];
      return {
        data: {
          ok: true,
          answered: true,
          ...(single && first
            ? {
                questionId: first.questionId,
                optionIds: first.optionIds,
                labels: first.labels,
                text: first.text,
                ...(first.skipped ? { skipped: true } : {}),
              }
            : {}),
          answers,
        },
        summary: said.slice(0, 140) || "Cevap alındı",
      };
    }
  }

  private async aliasList() {
    return (
      await this.options.api.client.conversations.aliases.list(this.options.conversationId, {
        signal: this.options.signal,
      })
    ).items;
  }

  /** Download an asset and shrink it for the model; null when it is not a picture. */
  private async pictureOf(assetId: string, maxEdge: number): Promise<StudioToolImage | null> {
    const { bytes } = await this.options.api.downloadAsset(assetId, {
      maxBytes: 25 * 1024 * 1024,
      signal: this.options.signal,
    });
    const image = await prepareModelImage(bytes, { maxEdge });
    return image
      ? { mediaType: image.mediaType, data: Buffer.from(image.data).toString("base64") }
      : null;
  }

  private async listAliases(args: Record<string, unknown>) {
    const parsed = ListAliasesInput.parse(args);
    const list = await this.aliasList();
    const aliases = list.map((a) => ({
      alias: a.alias,
      previousAliases: a.previousAliases,
      kind: a.kind,
      mimeType: a.mimeType,
      width: a.width,
      height: a.height,
      filename: a.filename,
    }));
    const images: StudioToolImage[] = [];
    const shown: string[] = [];
    if (parsed.withThumbnails) {
      for (const a of list.filter((x) => x.kind === "image").slice(0, 8)) {
        const picture = await this.pictureOf(a.assetId, 384).catch(() => null);
        if (picture) {
          images.push(picture);
          shown.push(a.alias);
        }
      }
    }
    return {
      data: {
        ok: true,
        aliases,
        ...(parsed.withThumbnails ? { thumbnailsInOrder: shown.map((x) => `@${x}`) } : {}),
      },
      summary:
        list.length === 0 ? "Sohbette görsel yok" : list.map((a) => `@${a.alias}`).join(", "),
      images,
    };
  }

  /** N12: the brand's library by Vision tags, text, colours and name (or similar pictures). */
  private async searchMedia(args: Record<string, unknown>) {
    const parsed = SearchMediaInput.parse(args);
    const brandId = parsed.brandId ? (await this.resolveBrand(parsed.brandId)).id : this.brandId;
    if (!brandId) throw new Error("Medya araması için marka seçilmedi; brandId belirtin.");
    const init = { signal: this.options.signal };
    let found: { asset: Asset; similarity?: number }[];
    let note: string | null = null;
    if (parsed.similarTo) {
      const id = parsed.similarTo.startsWith("@")
        ? await this.resolveAliasToAssetId(parsed.similarTo)
        : parsed.similarTo;
      const res = await this.options.api.client.assets.similar(id, { limit: 30 }, init);
      found = res.items.map((i) => ({ asset: i.asset, similarity: i.similarity }));
      note = res.note;
    } else {
      const res = await this.options.api.client.assets.list(
        {
          brandId,
          limit: 100,
          ...(parsed.query ? { q: parsed.query } : {}),
          ...(parsed.kind ? { kind: parsed.kind } : {}),
        },
        init,
      );
      found = res.items.map((asset) => ({ asset }));
    }
    const pictures = found
      .filter(({ asset }) => asset.brandId === brandId)
      .filter(({ asset }) => asset.kind === "image" || asset.kind === "logo")
      .filter(({ asset }) => asset.mimeType.startsWith("image/"))
      .filter(({ asset }) => !parsed.kind || asset.kind === parsed.kind)
      .filter(
        ({ asset }) => !parsed.orientation || asset.analysis?.orientation === parsed.orientation,
      )
      .filter(({ asset }) => !parsed.cutoutOnly || asset.analysis?.isCutout === true)
      .slice(0, parsed.limit);
    const results = pictures.map(({ asset, similarity }) => {
      const a = asset.analysis;
      return {
        assetId: asset.id,
        filename: asset.originalFilename,
        kind: asset.kind,
        source: asset.source,
        width: asset.width,
        height: asset.height,
        createdAt: asset.createdAt,
        ...(similarity !== undefined ? { similarity: Math.round(similarity * 100) / 100 } : {}),
        analyzed: Boolean(a && a.status !== "failed"),
        ...(a
          ? {
              tags: a.tags.slice(0, 8).map((t) => t.label),
              text: a.text.slice(0, 200),
              colors: a.colors.map((c) => c.name),
              orientation: a.orientation,
              isCutout: a.isCutout,
              isLogoLike: a.isLogoLike,
              ...(a.caption ? { caption: a.caption } : {}),
            }
          : {}),
      };
    });
    const images: StudioToolImage[] = [];
    const shown: string[] = [];
    if (parsed.withThumbnails) {
      for (const { asset } of pictures.slice(0, 6)) {
        const picture = await this.pictureOf(asset.id, 384).catch(() => null);
        if (picture) {
          images.push(picture);
          shown.push(asset.id);
        }
      }
    }
    const unanalyzed = results.filter((r) => !r.analyzed).length;
    return {
      data: {
        ok: true,
        brandId,
        ...(parsed.query ? { query: parsed.query } : {}),
        ...(parsed.similarTo ? { similarTo: parsed.similarTo } : {}),
        count: results.length,
        results,
        ...(parsed.withThumbnails ? { thumbnailsInOrder: shown } : {}),
        ...(note ? { note } : {}),
        ...(unanalyzed > 0
          ? {
              hint: `${unanalyzed} görsel henüz okunmadı (etiketsiz); yalnızca dosya adıyla bulunur.`,
            }
          : {}),
      },
      summary:
        results.length === 0
          ? (note ?? "Eşleşen görsel yok")
          : `${results.length} görsel bulundu${parsed.query ? ` (“${parsed.query}”)` : ""}`,
      ...(images.length > 0 ? { images } : {}),
    };
  }

  private async viewAlias(args: Record<string, unknown>) {
    const { alias } = ViewAliasInput.parse(args);
    const cleaned = alias.replace(/^@/, "").toLowerCase();
    const match = (await this.aliasList()).find(
      (a) => a.alias === cleaned || a.previousAliases.includes(cleaned),
    );
    if (!match) throw new Error(`Görsel takma adı bulunamadı: @${cleaned}`);
    const picture = await this.pictureOf(match.assetId, this.options.imageMaxEdge ?? 1568);
    if (!picture) throw new Error(`@${match.alias} bir görsel değil (${match.mimeType}).`);
    return {
      data: {
        ok: true,
        alias: match.alias,
        mimeType: match.mimeType,
        width: match.width,
        height: match.height,
        filename: match.filename,
      },
      summary: `@${match.alias}`,
      label: `@${match.alias} görseline bakıldı`,
      images: [picture],
    };
  }

  /**
   * A post's card in the reply, once (2026-12-10, Burak: "@post bu neydi" → "postu da getirsin"):
   * the turn shows the posts the owner named in the message, `view_post` the one it is asked to.
   */
  async showPost(contentId: string, version: number | null): Promise<void> {
    if (this.shownPosts.has(contentId)) return;
    this.shownPosts.add(contentId);
    await this.options.writer
      .setPart({ type: "content_ref", contentId, version, note: null })
      .catch((error: unknown) => {
        if (error instanceof RunClosedError) throw error;
      });
  }

  private async viewPost(args: Record<string, unknown>) {
    const parsed = ViewPostInput.parse(args);
    parsed.contentId = await this.contentRef(parsed.contentId);
    const content = await this.options.api.client.contents.get(parsed.contentId, {
      signal: this.options.signal,
    });
    const versionNumber = parsed.version ?? content.currentVersion?.version;
    if (!versionNumber) throw new Error(`"${content.title}" postunun henüz tasarımı yok.`);
    const version = await this.options.api.client.contents.versions.get(
      parsed.contentId,
      versionNumber,
      { signal: this.options.signal },
    );
    const images: StudioToolImage[] = [];
    const missing: number[] = [];
    for (const [i, slide] of version.slides.slice(0, 10).entries()) {
      const picture = slide.renderedAssetId
        ? await this.pictureOf(slide.renderedAssetId, 1080).catch(() => null)
        : null;
      if (picture) images.push(picture);
      else missing.push(i + 1);
    }
    if (parsed.show) await this.showPost(content.id, version.version);
    return {
      data: {
        ok: true,
        contentId: content.id,
        title: content.title,
        status: content.status,
        version: version.version,
        slideCount: version.slideCount,
        shownSlides: images.length,
        ...(missing.length ? { notRendered: missing } : {}),
        note: version.note,
      },
      summary: `${content.title} · s${version.version} · ${images.length} slayt`,
      images,
    };
  }

  // --- brief eksikleri (chat/brief-gaps.ts) ------------------------------------------------------

  /**
   * Reads the briefs of what is about to be generated (a post, a Reel, plan items) for what the
   * design would have to invent. Values the brand profile, the kit notes, the catalogue or the
   * conversation already give are written into the brief; what only the owner can say is asked on
   * ONE card (when this turn showed no question yet; at most four questions), and the answers are
   * written into the brief too. Without a card a missing price / date / contact becomes a safe
   * assumption, a missing subject or product leaves the item waiting. `unanswered`: the card was
   * not answered in time — nothing is generated, the next turn reuses the answers.
   */
  private async briefGate(items: BriefItem[], brandId: string): Promise<BriefGateOutcome> {
    const lines = new Map<string, string[]>();
    const productIds = new Map<string, string>();
    const go = (asked: boolean, assumed: string[], waiting: BriefWaiting[]): BriefGateOutcome => ({
      kind: "go",
      lines,
      productIds,
      asked,
      assumed,
      waiting,
    });
    if (this.clientMode || items.length === 0) return go(false, [], []);
    const ctx = this.options.briefContext;
    const messages = ctx?.messages ?? [];
    const catalog = items.some(hasProductIntent)
      ? await this.productsOf(brandId).catch((error: unknown) => {
          this.options.signal.throwIfAborted();
          this.logger.debug(`brief gate: products unreadable: ${(error as Error).message}`);
          return null;
        })
      : null;
    const sameBrand = brandId === this.options.initialBrandId;
    const analysis = analyzeBriefs(items, {
      catalog,
      brandText: sameBrand
        ? [ctx?.facts ? JSON.stringify(ctx.facts) : "", ctx?.brandNotes ?? ""].join("\n")
        : "",
      history: briefHistory(messages),
      brandName: sameBrand ? ctx?.brandName : undefined,
    });
    const add = (l: BriefLine) => lines.set(l.itemKey, [...(lines.get(l.itemKey) ?? []), l.line]);
    const apply = (res: ReturnType<typeof answerLines>) => {
      for (const l of res.lines) add(l);
      for (const [key, id] of res.productIds) productIds.set(key, id);
    };
    for (const f of analysis.found) add(f);
    const byKey = new Map(items.map((i) => [i.key, i]));
    // Answered before (an earlier turn's card, this turn's card): never asked again.
    const prior = [...this.turnBriefAnswers, ...priorBriefAnswers(messages)];
    let gaps: BriefGap[] = [];
    for (const g of analysis.gaps) {
      const earlier = priorAnswerFor(g, byKey.get(g.itemKey), prior, catalog ?? []);
      if (earlier) apply(answerLines(earlier.question, earlier.answer, catalog ?? []));
      else gaps.push(g);
    }

    let asked = false;
    if (gaps.length > 0 && this.questionSeq === 0) {
      const { questions, overflow } = briefQuestions(gaps, items, catalog ?? []);
      const suffix = this.options.runId.replace(/[^A-Za-z0-9_-]/g, "").slice(-8) || "run";
      const parts = questions.map((q) => {
        const choice = q.options.length >= 2;
        const part = toQuestionPart(
          {
            header: q.header,
            prompt: q.prompt,
            mode: choice ? "single" : "text",
            options: q.options.map((o) => ({
              id: o.id,
              label: o.label,
              ...(o.description ? { description: o.description } : {}),
              ...(o.recommended ? { recommended: true } : {}),
            })),
            allowText: choice,
          },
          briefQuestionId(q, suffix, ++this.questionSeq),
        );
        if (!part) throw new Error("Brief sorusu boş olamaz.");
        return part;
      });
      // One write: the questions appear together as one card.
      await this.options.writer.appendParts(parts);
      if (this.outcome.action === "none") this.outcome.action = "question";
      const pollMs = Math.max(this.options.consentPollIntervalMs ?? 1_000, 100);
      // A wait, not a business date: the real clock (the injected `now` may be frozen in tests).
      const deadline = Date.now() + (this.options.askTimeoutMs ?? DEFAULT_ASK_TIMEOUT_MS);
      const ids = parts.map((p) => p.questionId);
      const res = await this.idle(() => this.pollAnswers(ids, pollMs, deadline));
      if (res.data.answered !== true) {
        return {
          kind: "unanswered",
          data: {
            ok: false,
            reason: "brief_waiting",
            answered: false,
            questions: questions.map((q) => q.prompt),
            note: "Brief'te uydurulmaması gereken bilgiler için soru kartı gösterildi; kullanıcı henüz cevaplamadı, hiçbir şey üretilmedi. Turu tek kısa cümleyle bitir. Cevap gelince aynı aracı aynı girdiyle yeniden çağır: cevaplar kullanılır, yeniden sorulmaz.",
          },
        };
      }
      const answers = ("answers" in res.data ? res.data.answers : []) as {
        questionId: string;
        optionIds: string[];
        labels: string[];
        text: string | null;
        skipped?: boolean;
      }[];
      questions.forEach((q, i) => {
        const a = answers.find((x) => x.questionId === ids[i]);
        const answer: BriefAnswer = a
          ? {
              optionIds: a.optionIds,
              labels: a.labels,
              text: a.text,
              ...(a.skipped ? { skipped: true } : {}),
            }
          : { optionIds: [], labels: [], text: null, skipped: true };
        apply(answerLines(q, answer, catalog ?? []));
        this.turnBriefAnswers.push({
          kinds: q.kinds,
          position: q.position ?? null,
          options: q.options.map((o) => ({ id: o.id, label: o.label })),
          answer,
        });
      });
      gaps = overflow;
      asked = true;
    }

    // No card (this turn already asked something) or more gaps than one card holds.
    const assumed: string[] = [];
    const waiting = new Map<string, BriefGapKind[]>();
    for (const g of gaps) {
      if (BLOCKING_GAPS.has(g.kind)) {
        waiting.set(g.itemKey, [...(waiting.get(g.itemKey) ?? []), g.kind]);
        continue;
      }
      const l = assumptionLine(g);
      add(l);
      assumed.push(`${byKey.get(g.itemKey)?.title ?? ""}: ${l.line}`.slice(0, 300));
    }
    return go(
      asked,
      assumed,
      [...waiting].map(([key, kinds]) => ({
        key,
        title: byKey.get(key)?.title ?? "",
        missing: kinds.map((k) => BRIEF_GAP_LABELS[k]),
      })),
    );
  }

  /**
   * `generate_from_template` with an AI fill: the same brief gate as `generate_post` (one card per
   * turn, nothing asked that the profile, the catalogue or the conversation already says).
   */
  private async templateBriefGate(input: {
    title: string;
    brief: string;
    givenTexts: readonly string[];
    imageBrief: string | null;
    instructions: string | null;
    products: readonly string[];
  }): Promise<TemplateBriefGate> {
    const brandId = this.brandId;
    if (!brandId) return { kind: "go", brief: input.brief, productId: null, note: {} };
    const productIds: string[] = [];
    for (const ref of input.products) {
      const product = await this.productRef(ref, brandId);
      if (!productIds.includes(product.id)) productIds.push(product.id);
    }
    const gate = await this.briefGate(
      [
        {
          key: "post",
          title: input.title,
          brief: [input.brief, ...input.givenTexts].filter((t) => t.trim()).join("\n"),
          imageBrief: input.imageBrief,
          instructions: input.instructions,
          productIds,
          contentType: "post",
        },
      ],
      brandId,
    );
    if (gate.kind === "unanswered")
      return {
        kind: "stop",
        data: gate.data,
        summary: `${input.title} · brief için cevap bekleniyor`,
      };
    if (gate.waiting.length > 0)
      return {
        kind: "stop",
        data: briefWaitingData(gate.waiting),
        summary: `${input.title} · bilgi bekliyor`,
      };
    return {
      kind: "go",
      brief: withLines(input.brief, gate.lines.get("post") ?? []).slice(0, 20_000),
      productId: gate.productIds.get("post") ?? null,
      note: briefNote(gate, ["post"]),
    };
  }

  /** The gate's lines and products written into plan items (their draft posts follow). */
  private async applyBriefToItems(plan: Plan, gate: BriefGateGo): Promise<Plan> {
    let current = plan;
    for (const item of plan.items) {
      const add = gate.lines.get(item.id) ?? [];
      const product = gate.productIds.get(item.id);
      if (add.length === 0 && !product) continue;
      const brief = withLines(item.brief, add).slice(0, 20_000);
      const productIds =
        product && !(item.productIds ?? []).includes(product)
          ? [...(item.productIds ?? []), product]
          : undefined;
      const scene = productIds
        ? productSceneSlot({
            imageSlot: item.imageSlot,
            imageBrief: item.imageBrief,
            productIds,
            contentType: item.contentType,
            generate: item.generate,
            templateId: item.templateId,
          })
        : null;
      const patch = {
        ...(brief !== item.brief ? { brief } : {}),
        ...(productIds ? { productIds } : {}),
        ...(scene ? { imageSlot: scene.imageSlot, imageBrief: scene.imageBrief } : {}),
      };
      if (Object.keys(patch).length === 0) continue;
      current = await this.options.api.client.plans.updateItem(current.id, item.id, patch, {
        signal: this.options.signal,
      });
    }
    return current;
  }

  private generationPayloadExtras(): Pick<ContentGeneratePayload, "model" | "effort"> {
    const choice = this.options.generationChoice;
    return {
      ...(choice?.model ? { model: choice.model } : {}),
      ...(choice?.effort ? { effort: choice.effort } : {}),
    };
  }

  private async generatePost(args: Record<string, unknown>, callId?: string, stepId = "step") {
    const parsed = GeneratePostInput.safeParse(args);
    if (!parsed.success) {
      throw new Error(`Geçersiz üretim isteği: ${z.prettifyError(parsed.error).slice(0, 300)}`);
    }
    const input = parsed.data;
    // A device frame the owner asked for (or asked to remove): never lost (chat/device-frame.ts).
    const deviceFrame = await this.deviceFrameRequest(input.deviceFrame);
    const deviceNote = deviceFrameSummary(deviceFrame);
    if (input.planItemId) {
      const has = (p: Plan) => p.items.some((i) => i.id === input.planItemId);
      let plan = this.openPlan && has(this.openPlan) ? this.openPlan : undefined;
      if (!plan) {
        const listed = (
          await this.options.api.client.plans.list(
            { conversationId: this.options.conversationId, limit: 20 },
            { signal: this.options.signal },
          )
        ).items;
        plan = listed.find(has);
      }
      if (!plan) throw new Error(`Plan kalemi bulunamadı: ${input.planItemId}`);
      let item = plan.items.find((i) => i.id === input.planItemId);
      if (plan.status !== "accepted" || item?.status !== "accepted") {
        throw new Error(
          "Plan henüz kabul edilmedi; önce accept_and_generate_plan ile (izin kartıyla) planı kabul et.",
        );
      }
      // Brief eksikleri: asked (one card) or found, written into the item before it is made.
      const gate = await this.briefGate(
        [
          {
            key: item.id,
            position: item.position + 1,
            title: item.title,
            brief: item.brief,
            imageBrief: item.imageBrief,
            instructions: input.instructions,
            pillar: item.pillar,
            hook: item.hook,
            productIds: item.productIds ?? [],
            contentType: item.contentType,
          },
        ],
        plan.brandId,
      );
      if (gate.kind === "unanswered")
        return { data: gate.data, summary: `${item.title} · brief için cevap bekleniyor` };
      if (gate.waiting.length > 0)
        return { data: briefWaitingData(gate.waiting), summary: `${item.title} · bilgi bekliyor` };
      if (gate.lines.size > 0 || gate.productIds.size > 0) {
        plan = await this.applyBriefToItems(plan, gate);
        item = plan.items.find((i) => i.id === input.planItemId) ?? item;
        this.openPlan = plan;
      }
      const gateNote = briefNote(gate, [item.id]);
      const planEngine = input.engine
        ? (await this.engineFor(plan.brandId, input.engine)).engine
        : undefined;
      // The item's "AI görsel" slot: one paid-consent card, the picture after the design.
      // The item's own products (and side) unless the call names others.
      const slotProducts = input.products.length ? input.products : (item.productIds ?? []);
      const wantsSlot =
        item.imageSlot === "ai_generate" && item.contentType !== "reel" && input.aiImage;
      // A product post on Wecra goes to the post template (3:4): the card says what it will make.
      const templatePost =
        wantsSlot &&
        goesToPostTemplate({
          engine: planEngine ?? (await this.planEngine(plan.brandId, undefined)),
          imageSlot: item.imageSlot,
          contentType: item.contentType,
          // The job's products: the item's own, else the picture's (generatePlan, the API).
          productIds: item.productIds?.length ? item.productIds : slotProducts,
          templateId: item.templateId,
          deviceFrame,
        });
      const planSlot = wantsSlot
        ? await this.slotImageConsent(stepId, {
            brandId: plan.brandId,
            posts: 1,
            title: item.title,
            imageBrief: item.imageBrief ?? null,
            products: slotProducts,
            view: input.imageView ?? item.imageView ?? undefined,
            style: input.imageStyle,
            aspectRatio: slotImageAspectRatio(templatePost),
            contentType: item.contentType,
            ...(input.occasion ? { occasion: input.occasion } : {}),
          })
        : null;
      const gen = await this.options.api.client.plans.generate(
        plan.id,
        {
          itemIds: [input.planItemId],
          ...(input.instructions ? { instructions: input.instructions } : {}),
          ...this.generationPayloadExtras(),
          ...(planEngine ? { engine: planEngine } : {}),
          ...(planSlot?.request ? { slotImage: planSlot.request } : {}),
          ...(deviceFrame ? { deviceFrame } : {}),
        },
        { signal: this.options.signal },
      );
      this.openPlan = gen.plan;
      return {
        data: {
          ok: true,
          planId: plan.id,
          contentId: item.contentId,
          jobIds: gen.jobs.map((j) => j.id),
          note:
            gen.jobs.length === 0 ? "Bu kalemin üretimi zaten sürüyor ya da sırada." : undefined,
          ...(planSlot ? { slotImage: planSlot.result } : {}),
          ...(deviceNote ? { deviceFrame: deviceNote } : {}),
          ...gateNote,
        },
        summary: `${item.title} · ${gen.jobs.length} iş`,
      };
    }
    const brandId = await this.requireBrandId(args.brandId);
    const { engine, source: engineSource } = await this.engineFor(
      brandId,
      input.engine,
      input.type,
    );
    const productIds: string[] = [];
    for (const ref of input.products) {
      const product = await this.productRef(ref, brandId);
      if (!productIds.includes(product.id)) productIds.push(product.id);
    }
    // A product post's picture is the AI scene (product-post.ts), never a template cut-out.
    let scene = productSceneSlot({
      imageSlot: input.imageSlot,
      imageBrief: input.imageBrief,
      productIds,
      contentType: input.type,
    });
    if (scene) {
      input.imageSlot = scene.imageSlot;
      input.imageBrief = scene.imageBrief;
    }
    const title = input.title || (input.brief ?? "").split("\n")[0]?.slice(0, 80) || "Yeni post";
    const platforms = input.platforms ?? ["instagram"];
    // The same brief again (a continued turn, a repeated call) does not make a second post (U7).
    const key = toolCallKey("generate_post", {
      brandId,
      type: input.type,
      title,
      brief: input.brief ?? "",
      platforms,
      imageSlot: input.imageSlot,
      imageBrief: input.imageBrief,
      instructions: input.instructions,
      ...(engine ? { engine } : {}),
      ...(input.variants > 1 ? { variants: input.variants } : {}),
      ...(productIds.length ? { productIds } : {}),
      ...(input.imageView ? { imageView: input.imageView } : {}),
      ...(input.imageStyle !== undefined ? { imageStyle: input.imageStyle } : {}),
      ...(deviceFrame ? { deviceFrame } : {}),
    });
    const earlier = await this.earlierCall("generate_post", key, input.repeat);
    if (earlier) {
      return {
        data: {
          ...earlier.data,
          duplicate: true,
          note: "Bu post bu sohbette zaten üretime alınmıştı; ikinci kez açılmadı. Bitmesini wait_jobs ile bekle. Kullanıcı bilerek bir tane daha isterse repeat: true ile çağır.",
        },
        summary: `${title} · zaten üretimde`,
      };
    }
    // Brief eksikleri: what the design would invent is asked (one card) or found, then written
    // into the brief; a product the owner names makes it a product post (its AI scene below).
    const gate = await this.briefGate(
      [
        {
          key: "post",
          title,
          brief: input.brief ?? "",
          imageBrief: input.imageBrief,
          instructions: input.instructions,
          productIds,
          contentType: input.type,
        },
      ],
      brandId,
    );
    if (gate.kind === "unanswered")
      return { data: gate.data, summary: `${title} · brief için cevap bekleniyor` };
    if (gate.waiting.length > 0)
      return { data: briefWaitingData(gate.waiting), summary: `${title} · bilgi bekliyor` };
    const brief = withLines(input.brief ?? "", gate.lines.get("post") ?? []).slice(0, 20_000);
    const namedProduct = gate.productIds.get("post");
    if (namedProduct && !productIds.includes(namedProduct)) {
      productIds.push(namedProduct);
      scene = productSceneSlot({
        imageSlot: input.imageSlot,
        imageBrief: input.imageBrief,
        productIds,
        contentType: input.type,
      });
      if (scene) {
        input.imageSlot = scene.imageSlot;
        input.imageBrief = scene.imageBrief;
      }
    }
    // A picture the owner chose (made earlier in this chat, or uploaded): the post is made with it.
    // Nothing is generated, so no consent card. The alias is named in the instructions too, so
    // every engine gets the file (a story on Wecra places it straight into its template).
    let pictureAssetId: string | undefined;
    if (input.picture) {
      const alias = input.picture.trim().replace(/^@/, "");
      pictureAssetId = await this.resolveAliasToAssetId(alias);
      input.imageSlot = "user_upload";
      input.imageBrief = undefined;
      input.instructions = [
        input.instructions?.trim(),
        `Görsel olarak @${alias} kullanılacak: tam kadraj, kırpmadan önce konusu görünür kalsın; başka fotoğraf ya da AI görsel yuvası ekleme.`,
      ]
        .filter(Boolean)
        .join("\n")
        .slice(0, 4_000);
    }
    // The "AI görsel" slot: one paid-consent card for every variant's picture (asked with the
    // post request); declined, the posts are made with the slot left empty.
    // A product post on Wecra is built from the brand's post template (3:4, its picture 3:4 too).
    const templatePost = goesToPostTemplate({
      engine,
      imageSlot: input.imageSlot,
      contentType: input.type,
      productIds,
      deviceFrame,
    });
    const slot =
      input.imageSlot === "ai_generate" && input.aiImage
        ? await this.slotImageConsent(stepId, {
            brandId,
            posts: input.variants,
            title,
            imageBrief: input.imageBrief ?? null,
            products: namedProduct ? [...input.products, namedProduct] : input.products,
            view: input.imageView,
            style: input.imageStyle,
            aspectRatio: slotImageAspectRatio(templatePost),
            contentType: input.type,
            ...(input.occasion ? { occasion: input.occasion } : {}),
          })
        : null;
    // A product post is made only with its AI scene picture (product-post.ts): no consent, no post
    // (never a design with the catalogue photo or an empty scene).
    if (scene || (productIds.length > 0 && input.imageSlot === "ai_generate")) {
      if (input.type !== "reel" && !slot?.request) {
        return {
          data: {
            ok: false,
            reason: "product_scene_needs_image",
            message: PRODUCT_SCENE_DECLINED,
            ...(slot ? { slotImage: slot.result } : {}),
          },
          summary: "Ürün postu üretilmedi (görsel izni yok)",
        };
      }
    }
    // Each variant is its own post and job; they arrive in the chat one by one. The variants of
    // one request share a group: the worker plans one set of design directions for the group and
    // gives each variant a different one (generate/craft/directions.ts). The design title stays
    // the post's own; only the post's name carries "Varyant i/N".
    const contentIds: string[] = [];
    const jobIds: string[] = [];
    const chosenPicture = pictureAssetId
      ? { assetId: pictureAssetId, ...(input.occasion ? { occasion: input.occasion } : {}) }
      : undefined;
    const variantGroup = input.variants > 1 ? randomUUID() : undefined;
    for (let index = 1; index <= input.variants; index++) {
      const variantTitle =
        input.variants > 1 ? `${title} · Varyant ${index}/${input.variants}`.slice(0, 200) : title;
      const content = await this.options.api.client.contents.create(
        {
          brandId,
          type: input.type,
          title: variantTitle,
          brief,
          targetPlatforms: platforms,
        },
        { signal: this.options.signal },
      );
      const payload: ContentGeneratePayload & { variantGroup?: string } = {
        brandId,
        contentId: content.id,
        title,
        brief,
        type: input.type,
        targetPlatforms: platforms,
        ...(input.imageSlot ? { imageSlot: input.imageSlot } : {}),
        ...(input.imageBrief ? { imageBrief: input.imageBrief } : {}),
        conversationId: this.options.conversationId,
        ...(input.instructions ? { instructions: input.instructions } : {}),
        ...this.generationPayloadExtras(),
        ...(engine ? { engine, engineSource } : {}),
        ...(input.variants > 1
          ? { variants: input.variants, variantIndex: index, variantGroup }
          : {}),
        ...(productIds.length ? { productIds } : {}),
        ...(slot?.request ? { slotImage: slot.request } : {}),
        ...(chosenPicture ? { picture: chosenPicture } : {}),
        ...(deviceFrame ? { deviceFrame } : {}),
      };
      const job = await this.options.api.client.jobs.create(
        { type: "content.generate", brandId, contentId: content.id, payload },
        { signal: this.options.signal },
      );
      contentIds.push(content.id);
      jobIds.push(job.id);
      await this.options.writer
        .setPart({ type: "content_ref", contentId: content.id, version: null, note: "Üretiliyor" })
        .catch((error: unknown) => {
          if (error instanceof RunClosedError) throw error;
        });
    }
    const data = {
      ok: true,
      contentId: contentIds[0],
      jobIds,
      ...(input.variants > 1 ? { contentIds, variants: input.variants } : {}),
      ...(slot ? { slotImage: slot.result } : {}),
      ...(deviceNote ? { deviceFrame: deviceNote } : {}),
      ...briefNote(gate, ["post"]),
    };
    await this.ledger.put({ key, tool: "generate_post", callId: callId ?? null, data });
    return {
      data,
      summary: `${title} · ${jobIds.length} iş`,
    };
  }

  /**
   * The paid "AI görsel" of a post's slot (docs/URETIM-RESIM.md §11): one consent card, asked
   * with the post request, covers every variant's slot picture. Allowed: the `slotImage` request
   * the generation carries (the worker queues the product-image job once the design exists);
   * declined or expired: null, and the slot stays empty.
   */
  private async slotImageConsent(
    stepId: string,
    input: {
      brandId: string;
      posts: number;
      title: string;
      imageBrief: string | null;
      products: readonly string[];
      view?: string | undefined;
      style?: string | undefined;
      /** The picture's ratio on the card (default 4:5; a template product post: 3:4). */
      aspectRatio?: string | undefined;
      /** What is made ("post", "story", "carousel"): the card names it. */
      contentType?: string | undefined;
      /** A special day: the picture uses the special-day base prompt. */
      occasion?: ImageOccasion | undefined;
    },
    tool: "generate_post" | "generate_from_template" = "generate_post",
  ): Promise<{
    request: SlotImageRequest | null;
    result: { consented: boolean; note: string; products?: string[] };
  }> {
    const id = `${stepId}-image`.slice(0, 64);
    const runningLabel = "AI görsel için izin bekleniyor…";
    const doneLabel = "AI görsel izni";
    const products: BrandProduct[] = [];
    for (const ref of input.products) {
      const product = await this.productRef(ref, input.brandId);
      if (!products.some((p) => p.id === product.id)) products.push(product);
    }
    const shown = products.slice(0, 4);
    const stepIndex = await this.options.writer.setPart({
      type: "tool_step",
      id,
      name: tool,
      label: runningLabel,
      state: "running",
      summary: null,
    });
    const model = this.options.imageModel ?? DEFAULT_IMAGE_MODEL;
    const decision = await this.awaitConsent({
      tool,
      title:
        shown.length > 0
          ? "Ürün görseli de üreteyim mi? (ücretli)"
          : `${contentNoun(input.contentType, "için")} AI görsel de üreteyim mi? (ücretli)`,
      detail: slotImageConsentDetail({
        model,
        posts: input.posts,
        products: shown.map((p) => p.name),
        prompt: input.imageBrief || input.title,
        references: shown.reduce((n, p) => n + Math.min(3, p.imageAssetIds.length), 0),
        ...(input.aspectRatio
          ? { aspectRatio: input.aspectRatio }
          : input.contentType === "story"
            ? { aspectRatio: "9:16" }
            : {}),
      }),
      stepId: id,
      stepIndex,
      doneLabel,
    });
    if (!decision.allowed) {
      return {
        request: null,
        result: { consented: false, note: SLOT_IMAGE_DECLINED_NOTE },
      };
    }
    await this.options.writer.setPart(
      {
        type: "tool_step",
        id,
        name: tool,
        label: doneLabel,
        state: "done",
        summary:
          input.posts > 1
            ? `${input.posts} görsel, tasarımlar hazır olunca üretilecek`
            : "Görsel, tasarım hazır olunca üretilecek",
      },
      stepIndex,
    );
    return {
      request: {
        consented: true,
        ...(shown.length > 0 ? { productIds: shown.map((p) => p.id) } : {}),
        ...(input.view ? { view: input.view } : {}),
        ...(input.style !== undefined ? { style: input.style } : {}),
        ...(input.occasion ? { occasion: input.occasion } : {}),
        conversationId: this.options.conversationId,
      },
      result: {
        consented: true,
        note: SLOT_IMAGE_ALLOWED_NOTE,
        ...(shown.length > 0 ? { products: shown.map((p) => p.name) } : {}),
      },
    };
  }

  /**
   * The engine of a new design: the owner's choice, else the brand's default, else the default
   * engine (Wecra; a Reel: HTML — `resolveGenerationEngine`). Always named in the payload, so the
   * worker never guesses. A not-ready engine fails here, never falls back to another engine.
   * `source` says how it was chosen (`engineSource` in the payload): a Wecra post nobody chose
   * Wecra for may be made with HTML by the cloud worker while the Mac is off.
   */
  private async engineFor(
    brandId: string,
    requested: GenerationEngine | undefined,
    type?: ContentType,
  ): Promise<{ engine: GenerationEngine; source: EngineSource }> {
    let brandDefault: GenerationEngine | null = null;
    if (!requested) {
      try {
        const brand = await this.options.api.client.brands.get(brandId, {
          signal: this.options.signal,
        });
        brandDefault = brand.defaultEngine ?? null;
      } catch (error) {
        this.options.signal.throwIfAborted();
        this.logger.warn(`brand ${brandId}: default engine unknown (${(error as Error).message})`);
      }
    }
    const engine = resolveGenerationEngine({ requested, brandDefault, type });
    const notReady = engineNotReadyError(engine);
    if (notReady) {
      throw new Error(
        `${notReady}. Kullanıcıya söyle ve başka bir motor öner; kendiliğinden motor değiştirme.`,
      );
    }
    return { engine, source: requested ? "requested" : brandDefault ? "brand" : "default" };
  }

  /**
   * The engine a plan generation's jobs will carry (the API's `generatePlan`: asked for, else the
   * brand's default, else the default engine) — for the consent card only, so it never throws: an
   * engine that is not ready fails at the API, as before. Unknown: null.
   */
  private async planEngine(
    brandId: string,
    requested: GenerationEngine | undefined,
  ): Promise<GenerationEngine | null> {
    try {
      return (await this.engineFor(brandId, requested)).engine;
    } catch {
      this.options.signal.throwIfAborted();
      return null;
    }
  }

  /** The brand's products with their @names (oldest first). */
  private async productsOf(brandId: string): Promise<BrandProduct[]> {
    const out: BrandProduct[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const res = await this.options.api.client.brandProducts.list(
        brandId,
        { limit: 100, ...(cursor ? { cursor } : {}) },
        { signal: this.options.signal },
      );
      out.push(...res.items);
      if (!res.nextCursor) break;
      cursor = res.nextCursor;
    }
    return out;
  }

  /** A product by `@name`, name or id. */
  private async productRef(raw: string, brandId: string): Promise<BrandProduct> {
    const cleaned = raw.trim().replace(/^@/, "");
    const lower = cleaned.toLocaleLowerCase("tr-TR");
    const products = await this.productsOf(brandId);
    const hit =
      products.find((p) => p.id === cleaned) ??
      products.find((p) => p.slug === lower) ??
      products.find((p) => p.name.toLocaleLowerCase("tr-TR") === lower);
    if (!hit) throw new Error(`Ürün bulunamadı: @${cleaned} (list_products ile bak).`);
    return hit;
  }

  /** A post by `@name` (its mention name) or id; anything else is passed on as an id. */
  private async contentRef(raw: string): Promise<string> {
    const cleaned = raw.trim().replace(/^@/, "");
    if (!this.brandId || !/^[a-z][a-z0-9-]*$/.test(cleaned)) return cleaned;
    try {
      const { items } = await this.options.api.client.brands.mentionCandidates(this.brandId, {
        signal: this.options.signal,
      });
      return items.find((c) => c.kind === "content" && c.slug === cleaned)?.id ?? cleaned;
    } catch (error) {
      this.options.signal.throwIfAborted();
      if (error instanceof ApiError) return cleaned;
      throw error;
    }
  }

  private async listProducts(args: Record<string, unknown>) {
    const parsed = ListProductsInput.parse(args);
    const brandId = parsed.brandId ? (await this.resolveBrand(parsed.brandId)).id : this.brandId;
    if (!brandId) throw new Error("Konuşmanın markası yok; önce set_conversation_brand kullan.");
    const products = await this.productsOf(brandId);
    return {
      data: {
        ok: true,
        products: products.map((p) => ({
          id: p.id,
          mention: p.slug ? `@${p.slug}` : null,
          name: p.name,
          category: p.category,
          description: p.description,
          photos: p.imageAssetIds.length,
        })),
      },
      summary: `${products.length} ürün`,
      details: products.map((p) => ({
        title: p.name,
        sub: p.category ?? null,
        assetId: p.imageAssetIds[0] ?? null,
        contentId: null,
      })),
    };
  }

  /**
   * `read_product_label` (docs/URETIM-RESIM.md "Ürün postu hattı", step 1): queue a
   * `product.label_read` job — the cover's label text verbatim, colours, packaging, net content
   * and kind of photo, stored on the product once.
   */
  private async readProductLabel(args: Record<string, unknown>) {
    const parsed = ReadProductLabelInput.parse(args);
    const brandId = await this.requireBrandId(args.brandId);
    const product = await this.productRef(parsed.product, brandId);
    if (product.imageAssetIds.length === 0) {
      throw new Error(`"${product.name}" ürününün fotoğrafı yok; önce ürüne fotoğraf eklenmeli.`);
    }
    const job = await this.options.api.client.jobs.create(
      {
        type: "product.label_read",
        brandId,
        payload: { productId: product.id, force: parsed.force },
      },
      { signal: this.options.signal },
    );
    return {
      data: {
        ok: true,
        jobId: job.id,
        productId: product.id,
        status: job.status,
        ownerText: product.labelSource === "owner",
        note:
          product.labelSource === "owner"
            ? "Etiket metnini sahip elle yazmış: metin değişmez, yalnızca renk, ambalaj, miktar ve fotoğraf türü okunur. Sonuç için wait_jobs."
            : "Okuma bitince ürün kaydına yazılır; sonucu wait_jobs ile al ve okunan etiket satırlarını kullanıcıya kısaca göster (yanlışsa ürün ayrıntısından düzeltebilir).",
      },
      summary: `${product.name} etiketi okunuyor (${job.id})`,
    };
  }

  private async getProduct(args: Record<string, unknown>) {
    const parsed = GetProductInput.parse(args);
    const brandId = await this.requireBrandId(args.brandId);
    const product = await this.productRef(parsed.product, brandId);
    const photos = [];
    const images: StudioToolImage[] = [];
    for (const photo of await this.productPhotoRefs(product)) {
      // Is it good enough to work from (docs/URETIM-RESIM.md §13)? Measured here, on this Mac.
      const quality = await this.photoQuality(photo.assetId);
      photos.push({
        ...photo,
        ...(quality
          ? {
              quality: {
                lowQuality: quality.lowQuality,
                reasons: quality.reasons,
                sharpness: quality.sharpness,
                brightness: quality.brightness,
              },
            }
          : {}),
      });
      if (parsed.withPhotos && images.length < 8) {
        const picture = await this.pictureOf(photo.assetId, 768);
        if (picture) images.push(picture);
      }
    }
    const lowQuality = photos.filter((p) => p.quality?.lowQuality);
    return {
      data: {
        ok: true,
        product: {
          id: product.id,
          mention: product.slug ? `@${product.slug}` : null,
          name: product.name,
          description: product.description,
          category: product.category,
          tags: product.tags,
          notes: product.notes,
          labelText: product.labelText ?? "",
          labelSource: product.labelSource ?? null,
          labelReadAt: product.labelReadAt ?? null,
          labelColors: product.labelColors ?? [],
          packaging: PRODUCT_PACKAGING_LABELS_TR[product.packaging ?? "unknown"],
          netQuantity: product.netQuantity ?? "",
          photoKind: PRODUCT_PHOTO_KIND_LABELS_TR[product.photoKind ?? "unknown"],
          imageStrategy:
            "Ürün sahnenin içinde yeniden fotoğraflanır (kesip yapıştırma yok); dekupe/beyaz stüdyo fotoğrafı beyaza oturtulup büyütülerek ve etiket yakın planıyla referans olur.",
          ...(product.labelText
            ? {}
            : {
                // An API without the label fields (migration 0041 not applied) returns none of
                // them: a reading would not be kept, the image pipeline reads the label itself.
                labelNote:
                  product.labelText === undefined && product.packaging === undefined
                    ? "Sunucu etiket alanlarını henüz saklamıyor: read_product_label çağırma (okuma kaydedilmez); ürün görseli hattı etiketi her üretimde kendisi okur (Mac'teki önbellekten)."
                    : "Etiket henüz okunmadı: read_product_label ile okuyabilirsin (ilk üretim de okur).",
              }),
        },
        photos,
        ...(lowQuality.length > 0
          ? {
              lowQualityPhotos: lowQuality.map((p) => p.assetId),
              note: `Bu ürünün ${lowQuality.length} fotoğrafı kalitesiz (${[
                ...new Set(lowQuality.flatMap((p) => p.quality?.reasons ?? [])),
              ].join(
                ", ",
              )}). Kullanıcıya ask_user ile "Bu ürünün resmi kalitesiz, kalitesini artırayım mı?" diye sor; evet derse upgrade_product_photo.`,
            }
          : {}),
      },
      summary: `${product.name} · ${photos.length} fotoğraf${lowQuality.length > 0 ? ` · ${lowQuality.length} kalitesiz` : ""}`,
      ...(images.length ? { images } : {}),
    };
  }

  /** A product's photos still in the library, with the side each shows (by file name). */
  private async productPhotoRefs(
    product: BrandProduct,
  ): Promise<
    (ProductPhotoRef & { filename: string | null; width: number | null; height: number | null })[]
  > {
    const out = [];
    for (const [position, assetId] of product.imageAssetIds.entries()) {
      const asset = await this.options.api.client.assets
        .get(assetId, { signal: this.options.signal })
        .catch((error: unknown) => {
          this.options.signal.throwIfAborted();
          if (error instanceof ApiError && error.status === 404) return null;
          throw error;
        });
      if (!asset || asset.deletedAt) continue;
      out.push({
        assetId,
        position,
        filename: asset.originalFilename ?? null,
        width: asset.width,
        height: asset.height,
        angleHint: productPhotoAngle(asset.originalFilename ?? null),
      });
    }
    return out;
  }

  /** Resolution and sharpness of a photo (null: it could not be read). */
  private async photoQuality(assetId: string): Promise<PhotoQuality | null> {
    try {
      const { bytes } = await this.options.api.downloadAsset(assetId, {
        maxBytes: 25 * 1024 * 1024,
        signal: this.options.signal,
      });
      return await assessPhotoQuality(bytes);
    } catch (error) {
      this.options.signal.throwIfAborted();
      this.logger.warn(`photo quality of ${assetId}: ${(error as Error).message}`);
      return null;
    }
  }

  /**
   * `upgrade_product_photo` (docs/URETIM-RESIM.md §13): after the owner said yes to "Bu ürünün
   * resmi kalitesiz, kalitesini artırayım mı?", a paid generation (consent card) of the same
   * product on a clean white background in studio light, read and checked like every product
   * picture. Its result is a `product_photo_upgrade` approval request in this chat: approved, it
   * replaces the photo (the old one stays 30 days in the trash).
   */
  private async upgradeProductPhoto(
    stepId: string,
    args: Record<string, unknown>,
    callId?: string,
  ): Promise<StudioToolExecutionResult> {
    const tool = "upgrade_product_photo";
    const runningLabel = "Ürün fotoğrafı iyileştirme için izin bekleniyor…";
    const doneLabel = "Ürün fotoğrafı iyileştirme kuyruğa alındı";
    const stepIndex = await this.options.writer.setPart({
      type: "tool_step",
      id: stepId,
      name: tool,
      label: runningLabel,
      state: "running",
      summary: null,
    });
    try {
      const parsed = UpgradeProductPhotoInput.parse(args);
      const brandId = await this.requireBrandId(args.brandId);
      const product = await this.productRef(parsed.product, brandId);
      const photos = await this.productPhotoRefs(product);
      if (photos.length === 0) throw new Error(`"${product.name}" ürününün fotoğrafı yok.`);
      let target = parsed.assetId ? photos.find((p) => p.assetId === parsed.assetId) : undefined;
      if (parsed.assetId && !target) {
        throw new Error(`Bu fotoğraf "${product.name}" ürününün değil: ${parsed.assetId}`);
      }
      let quality: PhotoQuality | null = null;
      if (!target) {
        // The worst photo (low quality first, then the least sharp), else the cover.
        let worst: { photo: (typeof photos)[number]; q: PhotoQuality } | null = null;
        for (const photo of photos) {
          const q = await this.photoQuality(photo.assetId);
          if (!q) continue;
          const worse =
            !worst ||
            (q.lowQuality && !worst.q.lowQuality) ||
            (q.lowQuality === worst.q.lowQuality && q.sharpness < worst.q.sharpness);
          if (worse) worst = { photo, q };
        }
        target = worst?.photo ?? photos[0];
        quality = worst?.q ?? null;
      } else {
        quality = await this.photoQuality(target.assetId);
      }
      if (!target) throw new Error(`"${product.name}" ürününün fotoğrafı yok.`);

      const payload = {
        prompt: parsed.notes || "Aynı ürünün profesyonel stüdyo çekimi.",
        aspectRatio: "1:1" as const,
        imageSize: "2K" as const,
        referenceAssetIds: [target.assetId],
        preserveProductLabel: false,
        productIds: [product.id],
        style: "",
        approval: {
          kind: "product_photo_upgrade" as const,
          conversationId: this.options.conversationId,
          productId: product.id,
          replacesAssetId: target.assetId,
        },
      };
      const key = toolCallKey(tool, { brandId, ...payload });
      const earlier = await this.earlierCall(tool, key, parsed.repeat);
      if (earlier) {
        await this.options.writer.setPart(
          {
            type: "tool_step",
            id: stepId,
            name: tool,
            label: "Ürün fotoğrafı zaten iyileştiriliyor",
            state: "done",
            summary: "Aynı istek bu sohbette zaten çalıştı; ikinci kez ücret ödenmedi",
          },
          stepIndex,
        );
        return {
          data: {
            ...earlier.data,
            duplicate: true,
            note: "Bu fotoğraf bu sohbette zaten iyileştirmeye alınmıştı; ikinci kez ücret ödenmedi. Kullanıcı bilerek bir kez daha isterse repeat: true ile çağır.",
          },
          isError: false,
        };
      }

      const model = this.options.imageModel ?? DEFAULT_IMAGE_MODEL;
      const decision = await this.awaitConsent({
        tool,
        title: `"${product.name}" fotoğrafını iyileştir (ücretli)`,
        detail: [
          quality?.lowQuality ? `Fotoğraf kalitesiz: ${quality.reasons.join(", ")}.` : "",
          "Beyaz zeminde, stüdyo ışığında, yüksek çözünürlüklü yeni bir ürün fotoğrafı üretilir; ürün birebir korunur ve yapay zekâ kontrol eder. Onaylarsan ürünün fotoğrafı değişir, eskisi 30 gün çöpte durur.",
          aiImageConsentDetail({
            model,
            prompt: payload.prompt,
            aspectRatio: payload.aspectRatio,
            imageSize: payload.imageSize,
            references: 1,
            preserveLabel: false,
          }),
        ]
          .filter(Boolean)
          .join("\n"),
        stepId,
        stepIndex,
        doneLabel,
      });
      if (!decision.allowed) return { data: decision, isError: false };

      const job = await this.options.api.client.jobs.create(
        { type: "image.generate", brandId, payload },
        { signal: this.options.signal },
      );
      const data = {
        ok: true,
        jobId: job.id,
        brandId,
        status: job.status,
        productId: product.id,
        replacesAssetId: target.assetId,
        ...(quality
          ? { quality: { lowQuality: quality.lowQuality, reasons: quality.reasons } }
          : {}),
        note: "Yeni fotoğraf hazır olunca kontrol raporuyla bu sohbete onay kartı olarak düşecek ve kullanıcıya 'Olmuş mu?' diye sorulacak. Onaylanırsa ürünün fotoğrafı değişir.",
      };
      await this.ledger.put({ key, tool, callId: callId ?? null, data });
      await this.options.writer.setPart(
        {
          type: "tool_step",
          id: stepId,
          name: tool,
          label: doneLabel,
          state: "done",
          summary: `Ürün fotoğrafı işi (${job.id})`,
        },
        stepIndex,
      );
      return { data: { allowed: true, ...data }, isError: false };
    } catch (error) {
      return this.failStep(stepId, tool, runningLabel, stepIndex, error);
    }
  }

  /**
   * `generate_reel` as a step (U-13): a narration Reels with an ElevenLabs key set pays for the
   * voice-over, so a consent card with the estimated cost comes first (like `generate_ai_image`);
   * every other recipe, and narration with the free macOS voice, starts without a card.
   */
  private async generateReelStep(
    stepId: string,
    args: Record<string, unknown>,
    callId?: string,
  ): Promise<StudioToolExecutionResult> {
    const tool = "generate_reel";
    const doneLabel = "Reels üretimi kuyruğa alındı";
    const parsed = GenerateReelInput.safeParse(args);
    const paid =
      parsed.success && parsed.data.recipe === "narration" && this.options.paidNarration === true;
    if (!paid) {
      return this.runSafe(stepId, tool, "Reels üretimi başlatılıyor…", doneLabel, () =>
        this.generateReel(args, callId),
      );
    }
    const runningLabel = "Seslendirme için izin bekleniyor…";
    this.options.signal.throwIfAborted();
    const stepIndex = await this.options.writer.setPart({
      type: "tool_step",
      id: stepId,
      name: tool,
      label: runningLabel,
      state: "running",
      summary: "Kullanıcı izni bekleniyor…",
    });
    try {
      const decision = await this.awaitConsent({
        tool,
        title: "Ücretli seslendirmeli Reels üretilsin mi?",
        detail: narrationConsentDetail({
          title: parsed.data.title || parsed.data.brief?.split("\n")[0]?.slice(0, 80) || null,
          durationSec: parsed.data.durationSec,
        }),
        stepId,
        stepIndex,
        doneLabel: "Reels üretimi",
      });
      if (!decision.allowed) {
        return {
          data: {
            ...decision,
            ok: false,
            note:
              decision.reason === "denied_by_owner"
                ? "Kullanıcı ücretli seslendirmeye izin vermedi; Reels başlatılmadı. İsterse seslendirmesiz bir tarif (motion_graphics) öner."
                : "Kullanıcı izin kartını yanıtlamadı; Reels başlatılmadı.",
          },
          isError: false,
        };
      }
      const out = await this.generateReel(args, callId);
      await this.options.writer.setPart(
        {
          type: "tool_step",
          id: stepId,
          name: tool,
          label: doneLabel,
          state: "done",
          summary: out.summary ? out.summary.slice(0, 300) : null,
        },
        stepIndex,
      );
      return { data: { allowed: true, ...out.data }, isError: false };
    } catch (error) {
      return this.failStep(stepId, tool, runningLabel, stepIndex, error);
    }
  }

  private async generateReel(args: Record<string, unknown>, callId?: string) {
    const parsed = GenerateReelInput.safeParse(args);
    if (!parsed.success) {
      throw new Error(`Geçersiz Reels isteği: ${z.prettifyError(parsed.error).slice(0, 300)}`);
    }
    const input = parsed.data;
    const recipeWords = {
      motion_graphics: "Reels tarifi: hareketli grafik (motion_graphics).",
      footage_edit: "Reels tarifi: çekim kurgusu (footage).",
      narration: "Reels tarifi: seslendirmeli anlatım (narration).",
    } as const;
    if (input.planItemId) {
      // The plan path creates the job; the recipe travels in the instructions.
      return this.generatePost({
        planItemId: input.planItemId,
        aiImage: false,
        instructions: [input.recipe ? recipeWords[input.recipe] : "", input.instructions ?? ""]
          .filter(Boolean)
          .join(" "),
      });
    }
    const brandId = await this.requireBrandId(args.brandId);
    const clipAssetId = input.clipAlias
      ? await this.resolveAliasToAssetId(input.clipAlias)
      : undefined;
    const heroAssetId = input.imageAlias
      ? await this.resolveAliasToAssetId(input.imageAlias)
      : undefined;
    const audioAssetId = input.audioAlias
      ? await this.resolveAliasToAssetId(input.audioAlias)
      : undefined;
    const brief = input.brief ?? "";
    const title = input.title || brief.split("\n")[0]?.slice(0, 80) || "Yeni Reels";
    const platforms = input.platforms ?? ["instagram"];
    // The same Reels brief again does not make a second Reels (U7).
    const key = toolCallKey("generate_reel", {
      brandId,
      title,
      brief,
      platforms,
      recipe: input.recipe,
      clipAssetId,
      heroAssetId,
      audioAssetId,
      durationSec: input.durationSec,
      instructions: input.instructions,
    });
    const earlier = await this.earlierCall("generate_reel", key, input.repeat);
    if (earlier) {
      return {
        data: {
          ...earlier.data,
          duplicate: true,
          note: "Bu Reels bu sohbette zaten üretime alınmıştı; ikinci kez açılmadı. Kullanıcı bilerek bir tane daha isterse repeat: true ile çağır.",
        },
        summary: `${title} · zaten üretimde`,
      };
    }
    // Brief eksikleri (a Reel names its product in the brief: it has no product picture).
    const gate = await this.briefGate(
      [
        {
          key: "post",
          title,
          brief,
          instructions: input.instructions,
          productIds: [],
          contentType: "reel",
        },
      ],
      brandId,
    );
    if (gate.kind === "unanswered")
      return { data: gate.data, summary: `${title} · brief için cevap bekleniyor` };
    if (gate.waiting.length > 0)
      return { data: briefWaitingData(gate.waiting), summary: `${title} · bilgi bekliyor` };
    const reelBrief = withLines(brief, gate.lines.get("post") ?? []).slice(0, 20_000);
    const content = await this.options.api.client.contents.create(
      { brandId, type: "reel", title, brief: reelBrief, targetPlatforms: platforms },
      { signal: this.options.signal },
    );
    const payload: ContentGeneratePayload = {
      brandId,
      contentId: content.id,
      title,
      brief: reelBrief,
      type: "reel",
      targetPlatforms: platforms,
      conversationId: this.options.conversationId,
      ...(input.instructions ? { instructions: input.instructions } : {}),
      reel: {
        ...(input.recipe ? { recipe: input.recipe } : {}),
        ...(clipAssetId ? { clipAssetId } : {}),
        ...(heroAssetId ? { heroAssetId } : {}),
        ...(audioAssetId ? { audioAssetId } : {}),
        ...(input.durationSec ? { durationSec: input.durationSec } : {}),
      },
      ...this.generationPayloadExtras(),
    };
    const job = await this.options.api.client.jobs.create(
      { type: "content.generate", brandId, contentId: content.id, payload },
      { signal: this.options.signal },
    );
    const data = {
      ok: true,
      contentId: content.id,
      jobIds: [job.id],
      recipe: input.recipe ?? "otomatik",
      ...briefNote(gate, ["post"]),
    };
    await this.ledger.put({ key, tool: "generate_reel", callId: callId ?? null, data });
    await this.options.writer
      .setPart({
        type: "content_ref",
        contentId: content.id,
        version: null,
        note: "Reels üretiliyor",
      })
      .catch((error: unknown) => {
        if (error instanceof RunClosedError) throw error;
      });
    return {
      data,
      summary: `${title} · Reels · 1 iş`,
    };
  }

  private async waitJobs(args: Record<string, unknown>) {
    // Waiting for other jobs is a turn wait: the clock stops, the Claude slot is free (U1, U6).
    return this.idle(() => this.waitJobsNow(args));
  }

  private async waitJobsNow(args: Record<string, unknown>) {
    const parsed = WaitJobsInput.parse(args);
    const pollMs = this.options.jobPollIntervalMs ?? DEFAULT_JOB_POLL_MS;
    let deadline = Date.now() + parsed.timeoutSec * 1000;
    // The asked jobs, then what they left running for the same posts (the consented picture of a
    // design, its placing, the checks after it): a production is over when its post stands
    // finished, not when the first job is (2026-12-10, Burak: "üretim bitmeden bitti demesin").
    const ids = [...parsed.jobIds];
    let jobs: Job[] = [];
    let settled = false;
    for (;;) {
      this.options.signal.throwIfAborted();
      jobs = await Promise.all(
        ids.map((id) => this.options.api.client.jobs.get(id, { signal: this.options.signal })),
      );
      const remaining = deadline - Date.now();
      if (jobs.every((j) => isTerminalJobStatus(j.status))) {
        const more = (await this.followUpJobs(jobs)).filter((id) => !ids.includes(id));
        if (more.length > 0) {
          ids.push(...more);
          settled = false;
          // A picture takes its own time (up to three tries): the wait is not cut at the design's.
          deadline = Math.max(deadline, Date.now() + FOLLOW_UP_WAIT_MS);
          continue;
        }
        // One more look after a pause: a job that ends may queue the next one a moment later.
        if (settled || ids.length === parsed.jobIds.length || remaining <= 0) break;
        settled = true;
        await this.sleep(Math.min(pollMs, Math.max(remaining, 1)), this.options.signal);
        continue;
      }
      settled = false;
      if (remaining <= 0) break;
      await this.sleep(Math.min(pollMs, remaining), this.options.signal);
    }
    const done = jobs.filter((j) => j.status === "succeeded").length;
    const finished = jobs.every((j) => isTerminalJobStatus(j.status));
    return {
      data: {
        ok: true,
        finished,
        jobs: jobs.map((j) => ({
          id: j.id,
          type: j.type,
          status: j.status,
          contentId: j.contentId ?? null,
          ...(j.progressMessage ? { progress: j.progressMessage } : {}),
          ...(j.error ? { error: j.error.slice(0, 500) } : {}),
          ...(j.output ? { output: j.output } : {}),
        })),
      },
      summary: `${done}/${jobs.length} tamamlandı${finished ? "" : " (süre doldu)"}`,
      label: finished ? "Üretim bitti" : "Üretim sürüyor",
    };
  }

  /**
   * The jobs a finished production left working on its posts: the picture jobs it queued
   * (`slotImages` in its output) and whatever still runs on those posts (placing the picture,
   * rendering, the checks).
   */
  private async followUpJobs(jobs: readonly Job[]): Promise<string[]> {
    const out = new Set<string>();
    const contentIds = new Set<string>();
    for (const job of jobs) {
      if (job.contentId) contentIds.add(job.contentId);
      const slot = (job.output as { slotImages?: { jobs?: unknown } } | null | undefined)
        ?.slotImages;
      if (!Array.isArray(slot?.jobs)) continue;
      for (const entry of slot.jobs) {
        const id = (entry as { jobId?: unknown } | null)?.jobId;
        if (typeof id === "string" && id) out.add(id);
      }
    }
    for (const contentId of contentIds) {
      for (const status of ["queued", "running"] as const) {
        try {
          const page = await this.options.api.client.jobs.list(
            { contentId, status, limit: 20 },
            { signal: this.options.signal },
          );
          for (const job of page.items) if (FOLLOW_UP_JOB_TYPES.has(job.type)) out.add(job.id);
        } catch (error) {
          this.options.signal.throwIfAborted();
          this.logger.warn(`wait_jobs: follow-up jobs not listed: ${(error as Error).message}`);
        }
      }
    }
    return [...out];
  }

  private async revisePost(args: Record<string, unknown>) {
    const parsed = RevisePostInput.parse(args);
    parsed.contentId = await this.contentRef(parsed.contentId);
    const content = await this.options.api.client.contents.get(parsed.contentId, {
      signal: this.options.signal,
    });
    const current = content.currentVersion?.version;
    if (!current) {
      throw new Error(
        `"${content.title}" postunun düzeltilecek bir tasarımı yok; generate_post kullan.`,
      );
    }
    // A version saved from the canvas: its Wecra document is the design (S1). Regenerating it from
    // HTML drops the hand edits, so only when a new design was asked for — and then from the HTML
    // version the canvas started from (the canvas slide HTML only describes a render).
    let baseVersion: number | undefined = current;
    const shown = await this.versionOrNull(content.id, current);
    if (shown?.editorDocument?.kind === "wecra") {
      if (!parsed.newDesign) {
        throw new Error(
          `"${content.title}" tuvalde düzenlenmiş (v${current}, Wecra belgesi): değişikliği canvas_outline + canvas_edit ile yap. Kullanıcı açıkça yeni bir tasarım istediyse newDesign: true ile çağır (tuvaldeki elle düzenlemeler yeni sürümde olmaz).`,
        );
      }
      const origin = readCanvas(shown.slides[0]?.html);
      const source = origin.kind === "none" ? null : origin.sourceVersion;
      baseVersion = source && source !== current ? source : undefined;
    }
    // A device frame to add, change ("çerçeveyi gümüş yap") or remove ("çerçeveyi kaldır"): the
    // post's own frame makes "çerçeve" alone mean it.
    const hasDevice = (shown?.slides ?? []).some(
      (s) => detectDeviceFramesInSlide(s.html).length > 0,
    );
    const deviceFrame = await this.deviceFrameRequest(parsed.deviceFrame, hasDevice);
    const deviceNote = deviceFrameSummary(deviceFrame);
    // An SVG post (Faz 3) is revised by the SVG engine from its stored SVG, a code post (Faz 4)
    // by the code engine from its stored program.
    const chatOnly = chatOnlyEngineOf(shown?.slides);
    const payload: ContentGeneratePayload = {
      ...(chatOnly ? { engine: chatOnly } : {}),
      brandId: content.brandId,
      contentId: content.id,
      title: content.title,
      brief: content.brief || content.title,
      type: content.type,
      targetPlatforms: content.targetPlatforms,
      ...(baseVersion !== undefined ? { baseVersion } : {}),
      conversationId: this.options.conversationId,
      instructions: parsed.instruction,
      ...this.generationPayloadExtras(),
      ...(deviceFrame ? { deviceFrame } : {}),
    };
    const job = await this.options.api.client.jobs.create(
      { type: "content.generate", brandId: content.brandId, contentId: content.id, payload },
      { signal: this.options.signal },
    );
    return {
      data: {
        ok: true,
        contentId: content.id,
        baseVersion: baseVersion ?? null,
        jobIds: [job.id],
        ...(deviceNote ? { deviceFrame: deviceNote } : {}),
      },
      summary: baseVersion
        ? `${content.title} · s${baseVersion} üzerinden`
        : `${content.title} · yeni tasarım`,
    };
  }

  private async listSkills() {
    const skills = this.options.skills ?? [];
    return {
      data: { ok: true, skills: skills.map((s) => ({ name: s.name, description: s.description })) },
      summary: skills.length ? skills.map((s) => s.name).join(", ") : "Beceri yok",
    };
  }

  private async getSkill(args: Record<string, unknown>) {
    const { name } = GetSkillInput.parse(args);
    const wanted = name.replace(/^\//, "").toLowerCase();
    const skill = (this.options.skills ?? []).find((s) => s.name === wanted);
    if (!skill) throw new Error(`Beceri bulunamadı: ${name}`);
    return {
      data: {
        ok: true,
        name: skill.name,
        description: skill.description,
        instructions: skill.text,
      },
      summary: skill.name,
      label: `/${skill.name} becerisi okundu`,
    };
  }

  private async listSocialAccounts(args: Record<string, unknown>) {
    const parsed = ListSocialAccountsInput.parse(args);
    const brandId = parsed.brandId ?? this.brandId ?? undefined;
    const res = await this.options.api.client.socialAccounts.list(
      {
        ...(brandId ? { brandId } : {}),
        ...(parsed.platform ? { platform: parsed.platform } : {}),
        limit: 100,
      },
      { signal: this.options.signal },
    );
    const summary =
      res.items.length === 0 ? "Sosyal hesap yok" : `${res.items.length} sosyal hesap`;
    return { data: { ok: true, accounts: res.items }, summary };
  }

  // --- consent-gated tools -----------------------------------------------------------------

  private async acceptAndGeneratePlan(
    stepId: string,
    args: Record<string, unknown>,
  ): Promise<StudioToolExecutionResult> {
    const tool = "accept_and_generate_plan";
    const runningLabel = "Plan onayı bekleniyor…";
    const stepIndex = await this.options.writer.setPart({
      type: "tool_step",
      id: stepId,
      name: tool,
      label: runningLabel,
      state: "running",
      summary: "Kullanıcı izni bekleniyor…",
    });

    try {
      const parsed = AcceptGeneratePlanInput.parse(args);
      // A device frame the owner asked for applies to every post generated now.
      const deviceFrame = await this.deviceFrameRequest(parsed.deviceFrame);
      const planId = parsed.planId ?? this.openPlan?.id;
      if (!planId) {
        throw new Error("Bu konuşmada onaylanacak açık bir plan bulunamadı.");
      }
      let plan = await this.options.api.client.plans.get(planId, { signal: this.options.signal });
      if (!["proposed", "draft", "accepted"].includes(plan.status)) {
        throw new Error(`Plan durumu onay için uygun değil: ${plan.status}`);
      }
      const skipSet = new Set(parsed.skipItemIds);
      const kept = plan.items.filter((i) => !skipSet.has(i.id));
      const count = kept.length;
      // Accepting never has to generate: a plan whose posts the user makes by hand defaults to
      // accepting only; otherwise the agent says (`generate`), else the design is made.
      const generate =
        parsed.generate ?? (plan.status === "accepted" || !kept.every((i) => isHandMadeItem(i)));
      if (!generate && plan.status === "accepted") {
        throw new Error("Plan zaten onaylı; üretim istenmediği için yapılacak bir şey yok.");
      }
      // What will be generated (N4): named items, else what still needs a design (the API
      // decides; failed / stopped and never generated items, never hand-made ones).
      const candidates = (p: Plan) =>
        !generate
          ? []
          : parsed.itemIds?.length
            ? p.items.filter((i) => parsed.itemIds?.includes(i.id))
            : p.items.filter(
                (i) =>
                  !isHandMadeItem(i) &&
                  (p.status === "accepted"
                    ? i.status === "accepted" &&
                      (i.generation === null ||
                        i.generation.status === "failed" ||
                        i.generation.status === "cancelled")
                    : !skipSet.has(i.id)),
              );
      // Brief eksikleri of every item to make: ONE card for all of them (never one per item);
      // the answers go into the items' briefs. An item that still misses what only the owner
      // can say (no card possible this turn) waits: accepted, not generated.
      let waiting: BriefWaiting[] = [];
      let gateNote: Record<string, unknown> = {};
      const pending = candidates(plan).filter((i) => !isHandMadeItem(i));
      if (pending.length > 0) {
        const gate = await this.briefGate(
          pending.map((i) => ({
            key: i.id,
            position: i.position + 1,
            title: i.title,
            brief: i.brief,
            imageBrief: i.imageBrief,
            instructions: parsed.instructions,
            pillar: i.pillar,
            hook: i.hook,
            productIds: i.productIds ?? [],
            contentType: i.contentType,
          })),
          plan.brandId,
        );
        if (gate.kind === "unanswered") {
          await this.options.writer.setPart(
            {
              type: "tool_step",
              id: stepId,
              name: tool,
              label: "Brief için cevap bekleniyor",
              state: "done",
              summary: "Plan onaylanmadı; cevap gelince yeniden çağrılır",
            },
            stepIndex,
          );
          return { data: gate.data, isError: false };
        }
        waiting = gate.waiting;
        if (gate.lines.size > 0 || gate.productIds.size > 0) {
          plan = await this.applyBriefToItems(plan, gate);
          this.openPlan = plan;
        }
        gateNote = briefNote(
          gate,
          pending.map((i) => i.id),
        );
      }
      const waitingIds = new Set(waiting.map((w) => w.key));
      const toGenerate = candidates(plan).filter((i) => !waitingIds.has(i.id));
      const name = plan.title || `${plan.periodStart} – ${plan.periodEnd}`;
      let detail = generate
        ? `${name} (${count} post kabul edilecek ve ${toGenerate.length} post için tasarım üretimi kuyruğa alınacak)`
        : `${name} (${count} post taslak olarak açılacak; tasarım üretimi başlamayacak)`;
      if (plan.status === "accepted") {
        detail = `${name} (${toGenerate.length} post için tasarım üretimi kuyruğa alınacak)`;
      }
      if (waiting.length > 0) {
        detail = `${detail}\n${waiting.length} kalem bilgi bekliyor, şimdi üretilmeyecek: ${waiting
          .slice(0, 4)
          .map((w) => `“${w.title}” (${w.missing.join(", ")})`)
          .join(", ")}`;
      }
      const doneLabel = generate ? "Plan onaylandı ve üretim başlatıldı" : "Plan onaylandı";
      if (toGenerate.length > ESTIMATE_CONFIRM_THRESHOLD) {
        try {
          const estimate = await this.options.api.client.estimates.generation(
            {
              count: toGenerate.length,
              brandId: plan.brandId,
              imageSlots: toGenerate.filter((i) => i.imageSlot === "ai_generate").length,
              reels: toGenerate.filter((i) => i.contentType === "reel").length,
            },
            { signal: this.options.signal },
          );
          detail = `${detail} · ${estimateLine(estimate)}`;
        } catch {
          // An estimate never blocks the card.
        }
      }
      // The items' "AI görsel" slots, when the owner wants the pictures too (paid, same card).
      // Product posts want them by default (product-post.ts): their design is made around the
      // AI scene; the card states the price and the owner still decides.
      const wantsImages =
        parsed.aiImages ??
        toGenerate.some(
          (i) =>
            i.imageSlot === "ai_generate" &&
            i.contentType !== "reel" &&
            (i.productIds?.length ?? 0) > 0,
        );
      const productItems = toGenerate.filter(
        (i) =>
          i.imageSlot === "ai_generate" &&
          i.contentType !== "reel" &&
          (i.productIds?.length ?? 0) > 0,
      );
      if (!wantsImages && productItems.length > 0) {
        throw new Error(
          `${productItems.length} ürün postu yapay zekâ sahne görseli olmadan üretilemez; aiImages verme (ya da true ver) ya da bu kalemleri skipItemIds ile atla.`,
        );
      }
      const slotPosts = wantsImages
        ? toGenerate.filter((i) => i.imageSlot === "ai_generate" && i.contentType !== "reel").length
        : 0;
      if (slotPosts > 0) {
        // The pictures show each item's own products (`productIds`, from its @ürün mentions).
        const slotItems = toGenerate.filter(
          (i) => i.imageSlot === "ai_generate" && i.contentType !== "reel",
        );
        const wanted = new Set(slotItems.flatMap((i) => i.productIds ?? []));
        const named =
          wanted.size > 0
            ? (await this.productsOf(plan.brandId).catch(() => [] as BrandProduct[])).filter((p) =>
                wanted.has(p.id),
              )
            : [];
        const photos = new Map(named.map((p) => [p.id, Math.min(3, p.imageAssetIds.length)]));
        // Each item's picture has the ratio of the line it goes to: a product post on Wecra the
        // post template's 3:4, the others the card's default (the same decision as the worker).
        const engine = await this.planEngine(plan.brandId, undefined);
        const ratios = slotItems.map(
          (i) =>
            slotImageAspectRatio(
              goesToPostTemplate({
                engine,
                imageSlot: i.imageSlot,
                contentType: i.contentType,
                productIds: i.productIds ?? [],
                templateId: i.templateId,
                deviceFrame,
              }),
            ) ?? DEFAULT_SLOT_IMAGE_ASPECT_RATIO,
        );
        detail = `${detail}\n${slotImageConsentDetail({
          aspectRatio: slotAspectLabel(ratios),
          model: this.options.imageModel ?? DEFAULT_IMAGE_MODEL,
          posts: slotPosts,
          products: named.map((p) => p.name),
          prompt: plan.title || "plan görselleri",
          references: Math.round(
            slotItems.reduce(
              (n, i) => n + (i.productIds ?? []).reduce((m, id) => m + (photos.get(id) ?? 0), 0),
              0,
            ) / slotPosts,
          ),
        })}`;
      }

      const decision = await this.awaitConsent({
        tool,
        title: generate
          ? "Planı onayla ve post üretimini başlat"
          : "Planı onayla (üretim başlamaz)",
        detail,
        stepId,
        stepIndex,
        doneLabel,
      });
      if (!decision.allowed) {
        return { data: decision, isError: false };
      }

      if (plan.status !== "accepted") {
        plan = await this.options.api.client.plans.accept(
          plan.id,
          { revision: plan.revision, skipItemIds: parsed.skipItemIds },
          { signal: this.options.signal },
        );
      }
      if (!generate) {
        this.openPlan = plan;
        await this.options.writer.setPart(
          {
            type: "tool_step",
            id: stepId,
            name: tool,
            label: doneLabel,
            state: "done",
            summary: `${plan.items.filter((i) => i.status === "accepted").length} taslak post açıldı; üretim yok`,
          },
          stepIndex,
        );
        return {
          data: {
            allowed: true,
            ok: true,
            planId: plan.id,
            status: plan.status,
            generated: false,
            queuedJobs: 0,
            contentIds: plan.items.flatMap((i) => (i.contentId ? [i.contentId] : [])),
          },
          isError: false,
        };
      }
      const waitingNote =
        waiting.length > 0
          ? {
              waiting,
              waitingNote:
                "Bu kalemler bilgi bekliyor: onaylandı ama üretilmedi (bu turda zaten bir soru kartı vardı). Eksikleri kullanıcıya tek cümleyle sor; cevap gelince brief'e yazıp accept_and_generate_plan'ı itemIds ile yeniden çağır.",
            }
          : {};
      if (waiting.length > 0 && toGenerate.length === 0) {
        this.openPlan = plan;
        await this.options.writer.setPart(
          {
            type: "tool_step",
            id: stepId,
            name: tool,
            label: "Plan onaylandı",
            state: "done",
            summary: `${waiting.length} kalem bilgi bekliyor; üretim başlamadı`,
          },
          stepIndex,
        );
        return {
          data: {
            allowed: true,
            ok: true,
            planId: plan.id,
            status: plan.status,
            queuedJobs: 0,
            ...waitingNote,
            ...gateNote,
          },
          isError: false,
        };
      }
      // Items waiting for information are left out by name (the rest is generated).
      const itemIds = waiting.length > 0 ? toGenerate.map((i) => i.id) : parsed.itemIds;
      const choice = this.options.generationChoice;
      const gen = await this.options.api.client.plans.generate(
        plan.id,
        {
          ...(itemIds?.length ? { itemIds } : {}),
          ...(parsed.itemIds?.length && parsed.force ? { force: true } : {}),
          ...(parsed.instructions ? { instructions: parsed.instructions } : {}),
          ...(choice?.model ? { model: choice.model } : {}),
          ...(choice?.effort ? { effort: choice.effort } : {}),
          ...(slotPosts > 0
            ? { slotImage: { consented: true, conversationId: this.options.conversationId } }
            : {}),
          ...(deviceFrame ? { deviceFrame } : {}),
        },
        { signal: this.options.signal },
      );
      this.openPlan = gen.plan;
      await this.options.writer.setPart(
        {
          type: "tool_step",
          id: stepId,
          name: tool,
          label: doneLabel,
          state: "done",
          summary: `${gen.jobs.length} post üretimi başlatıldı${gen.skipped.length ? `; ${gen.skipped.length} kalem atlandı` : ""}${waiting.length ? `; ${waiting.length} kalem bilgi bekliyor` : ""}`,
        },
        stepIndex,
      );
      return {
        data: {
          allowed: true,
          ok: true,
          planId: gen.plan.id,
          status: gen.plan.status,
          queuedJobs: gen.jobs.length,
          jobIds: gen.jobs.map((j) => j.id),
          // generated / edited / approved posts are kept (not regenerated); generating = busy.
          skipped: gen.skipped,
          ...(slotPosts > 0
            ? { slotImage: { consented: true, posts: slotPosts, note: SLOT_IMAGE_ALLOWED_NOTE } }
            : {}),
          ...waitingNote,
          ...gateNote,
        },
        isError: false,
      };
    } catch (error) {
      return this.failStep(stepId, tool, runningLabel, stepIndex, error);
    }
  }

  private async approveContent(
    stepId: string,
    args: Record<string, unknown>,
  ): Promise<StudioToolExecutionResult> {
    const tool = "approve_content";
    const runningLabel = "Post yayına onaylanıyor…";
    const doneLabel = "Post yayına onaylandı";
    const stepIndex = await this.options.writer.setPart({
      type: "tool_step",
      id: stepId,
      name: tool,
      label: runningLabel,
      state: "running",
      summary: "Kullanıcı izni bekleniyor…",
    });

    try {
      const parsed = ApproveContentInput.parse(args);
      const content = await this.options.api.client.contents.get(parsed.contentId, {
        signal: this.options.signal,
      });
      if (!content.currentVersion) {
        throw new Error("Bu postun henüz üretilmiş bir tasarım sürümü yok.");
      }
      const detail = `"${content.title}" (sürüm ${content.currentVersion.version}, ${content.targetPlatforms.join(", ") || content.type}) yayına onaylanacak.`;

      const decision = await this.awaitConsent({
        tool,
        title: "Postu yayına onayla",
        detail,
        stepId,
        stepIndex,
        doneLabel,
      });
      if (!decision.allowed) {
        return { data: decision, isError: false };
      }

      const fresh = await this.options.api.client.contents.get(parsed.contentId, {
        signal: this.options.signal,
      });
      if (!fresh.currentVersion) {
        throw new Error("Postun aktif sürümü bulunamadı.");
      }
      let hash = fresh.currentVersion.contentHash;
      if (!hash) {
        const ver = await this.options.api.client.contents.versions.get(
          parsed.contentId,
          fresh.currentVersion.version,
          { signal: this.options.signal },
        );
        hash = await computeContentHash(ver.slides);
      }
      const outcome = await this.approveThroughChecks(parsed.contentId, hash, {
        tool,
        stepId,
        stepIndex,
        doneLabel,
      });
      if ("blocked" in outcome) return { data: outcome.blocked, isError: false };
      const approved = outcome.approved;
      await this.options.writer.setPart(
        {
          type: "tool_step",
          id: stepId,
          name: tool,
          label: doneLabel,
          state: "done",
          summary: `${approved.title} onaylandı${outcome.acknowledged ? " (kontrollere rağmen)" : ""}`,
        },
        stepIndex,
      );
      return {
        data: {
          allowed: true,
          ok: true,
          contentId: approved.id,
          status: approved.status,
          approval: approved.approval,
          ...(outcome.acknowledged ? { approvedDespiteChecks: outcome.acknowledged } : {}),
        },
        isError: false,
      };
    } catch (error) {
      return this.failStep(stepId, tool, runningLabel, stepIndex, error);
    }
  }

  private async scheduleContent(
    stepId: string,
    args: Record<string, unknown>,
  ): Promise<StudioToolExecutionResult> {
    const tool = "schedule_content";
    const runningLabel = "Post zamanlanıyor…";
    const doneLabel = "Post zamanlandı";
    const stepIndex = await this.options.writer.setPart({
      type: "tool_step",
      id: stepId,
      name: tool,
      label: runningLabel,
      state: "running",
      summary: "Kullanıcı izni bekleniyor…",
    });

    try {
      const parsed = ScheduleContentInput.parse(args);
      const [content, account] = await Promise.all([
        this.options.api.client.contents.get(parsed.contentId, { signal: this.options.signal }),
        this.options.api.client.socialAccounts.get(parsed.socialAccountId, {
          signal: this.options.signal,
        }),
      ]);
      const detail = `"${content.title}" postu ${account.handle} (${account.platform}) hesabında ${parsed.scheduledAt} zamanında yayınlanacak.`;

      const decision = await this.awaitConsent({
        tool,
        title: "Postu zamanla",
        detail,
        stepId,
        stepIndex,
        doneLabel,
      });
      if (!decision.allowed) {
        return { data: decision, isError: false };
      }

      const schedule = await this.options.api.client.schedules.create(
        {
          contentId: parsed.contentId,
          socialAccountId: parsed.socialAccountId,
          ...(parsed.platform ? { platform: parsed.platform } : {}),
          scheduledAt: parsed.scheduledAt,
        },
        { signal: this.options.signal },
      );
      await this.options.writer.setPart(
        {
          type: "tool_step",
          id: stepId,
          name: tool,
          label: doneLabel,
          state: "done",
          summary: `${schedule.platform} · ${schedule.scheduledAt}`,
        },
        stepIndex,
      );
      return {
        data: {
          allowed: true,
          ok: true,
          schedule,
        },
        isError: false,
      };
    } catch (error) {
      return this.failStep(stepId, tool, runningLabel, stepIndex, error);
    }
  }

  /**
   * `schedule_plan`: the API's preview of the plan on the calendar (approved posts only, best
   * times, spaced days) on the consent card; only the owner's yes schedules them. The API applies
   * the approval gate and the roles again (customers never; an Admin only on its own brand).
   */
  private async schedulePlan(
    stepId: string,
    args: Record<string, unknown>,
  ): Promise<StudioToolExecutionResult> {
    const tool = "schedule_plan";
    const runningLabel = "Plan takvime yerleştiriliyor…";
    const doneLabel = "Plan takvime yerleştirildi";
    const stepIndex = await this.options.writer.setPart({
      type: "tool_step",
      id: stepId,
      name: tool,
      label: runningLabel,
      state: "running",
      summary: "Ön kontrol yapılıyor…",
    });

    try {
      const parsed = SchedulePlanInput.parse(args);
      const planId = parsed.planId ?? this.openPlan?.id;
      if (!planId) {
        throw new Error("Bu konuşmada takvime yerleştirilecek bir plan bulunamadı; planId ver.");
      }
      const request = {
        ...(parsed.socialAccountIds ? { socialAccountIds: parsed.socialAccountIds } : {}),
        ...(parsed.itemIds ? { itemIds: parsed.itemIds } : {}),
      };
      const preview = await this.options.api.client.plans.schedule(
        planId,
        { ...request, dryRun: true },
        { signal: this.options.signal },
      );
      if (preview.counts.posts === 0) {
        await this.options.writer.setPart(
          {
            type: "tool_step",
            id: stepId,
            name: tool,
            label: "Zamanlanacak post yok",
            state: "done",
            summary: preview.summary,
          },
          stepIndex,
        );
        return {
          data: {
            ok: false,
            nothingToSchedule: true,
            note: "Hiçbir post zamanlanmadı. Onaylanmamış postlar zamanlanmaz; nedenleri kullanıcıya söyle.",
            ...compactPlanSchedule(preview),
          },
          isError: false,
        };
      }

      const decision = await this.awaitConsent({
        tool,
        title: "Planı takvime yerleştir",
        detail: planScheduleDetail(preview),
        stepId,
        stepIndex,
        doneLabel,
      });
      if (!decision.allowed) return { data: decision, isError: false };

      const result = await this.options.api.client.plans.schedule(
        planId,
        { ...request, dryRun: false },
        { signal: this.options.signal },
      );
      await this.options.writer.setPart(
        {
          type: "tool_step",
          id: stepId,
          name: tool,
          label: doneLabel,
          state: "done",
          summary: result.summary,
        },
        stepIndex,
      );
      return {
        data: { allowed: true, ok: result.counts.posts > 0, ...compactPlanSchedule(result) },
        isError: false,
      };
    } catch (error) {
      return this.failStep(stepId, tool, runningLabel, stepIndex, error);
    }
  }

  private async createBrand(args: Record<string, unknown>) {
    const parsed = CreateBrandInput.parse(args);
    const derivedSlug = parsed.slug ? slugify(parsed.slug) : slugify(parsed.name);
    const created = await this.options.api.client.brands.create(
      {
        name: parsed.name,
        ...(derivedSlug.length >= 2 ? { slug: derivedSlug } : {}),
        defaultLanguage: parsed.defaultLanguage,
      },
      { signal: this.options.signal },
    );

    if (!this.brandId && parsed.attachToConversation) {
      await this.options.api.client.conversations
        .update(
          this.options.conversationId,
          { brandId: created.id },
          { signal: this.options.signal },
        )
        .catch(() => undefined);
      this.brandId = created.id;
    }

    return {
      data: {
        ok: true,
        brand: created,
        attachedToConversation: this.brandId === created.id,
        ...(this.brandId === created.id
          ? {}
          : {
              note: `Konuşma bu markaya bağlanmadı: bu markanın işlerinde brandId "${created.id}" ver.`,
            }),
      },
      summary: `${created.name} (${created.slug})`,
    };
  }

  private async updateBrandSettings(args: Record<string, unknown>) {
    const parsed = UpdateBrandSettingsInput.parse(args);
    const targetRef = parsed.brandId ?? this.brandId;
    if (!targetRef) {
      throw new Error("Marka seçilmedi; brandId belirtin ya da önce marka oluşturun.");
    }
    const brand = await this.resolveBrand(targetRef);
    const init = { signal: this.options.signal };
    const changed: string[] = [];

    const brandUpdate: BrandUpdate = {};
    if (parsed.defaultLanguage && parsed.defaultLanguage !== brand.defaultLanguage) {
      brandUpdate.defaultLanguage = parsed.defaultLanguage;
    }
    if (parsed.imageStylePreset !== undefined) {
      brandUpdate.imageStylePreset = parsed.imageStylePreset;
    }
    if (parsed.seriesConsistency) brandUpdate.seriesConsistency = parsed.seriesConsistency;
    if (Object.keys(brandUpdate).length > 0) {
      await this.options.api.client.brands.update(brand.id, brandUpdate, init);
      changed.push("marka");
    }

    let palette: { name: string; hex: string; use?: string }[] | undefined;
    let notes: string | undefined;
    if (parsed.palette?.length || parsed.notes) {
      const kit = await this.options.api.client.brandKits.get(brand.id, init);
      palette = kit.palette.map((c) => ({ ...c }));
      if (parsed.palette?.length) {
        const incoming = new Map<string, { name: string; hex: string; use?: string }>();
        for (const c of parsed.palette) {
          incoming.set(c.name, { name: c.name, hex: c.hex, ...(c.use ? { use: c.use } : {}) });
        }
        if (parsed.replacePalette) palette = [...incoming.values()];
        else {
          palette = palette.map((c) => incoming.get(c.name) ?? c);
          for (const c of incoming.values()) {
            if (!palette.some((p) => p.name === c.name)) palette.push(c);
          }
        }
        palette = palette.slice(0, 16);
        changed.push("palet");
      }
      notes = kit.notes;
      if (parsed.notes) {
        notes = (
          parsed.replaceNotes || !kit.notes.trim()
            ? parsed.notes
            : `${kit.notes.trim()}\n\n${parsed.notes}`
        ).slice(0, 10_000);
        changed.push("notlar");
      }
      await this.options.api.client.brandKits.put(
        brand.id,
        {
          logos: kit.logos,
          fonts: kit.fonts,
          palette,
          samples: kit.samples,
          notes,
        },
        init,
      );
    }

    if (changed.length === 0) {
      throw new Error("Kaydedilecek bir ayar verilmedi (palet, notlar, dil, görsel stili…).");
    }
    return {
      data: {
        ok: true,
        brandId: brand.id,
        brandName: brand.name,
        updated: changed,
        ...(palette ? { palette } : {}),
        ...(notes !== undefined ? { notesLength: notes.length } : {}),
      },
      summary: `${brand.name}: ${changed.join(", ")}`,
    };
  }

  private async analyzeBrand(args: Record<string, unknown>) {
    const parsed = AnalyzeBrandInput.parse(args);
    const targetRef = parsed.brandId ?? this.brandId;
    if (!targetRef) {
      throw new Error("Marka seçilmedi; brandId belirtin ya da önce marka oluşturun.");
    }
    const brand = await this.resolveBrand(targetRef);
    const job = await this.options.api.client.jobs.create(
      {
        type: "brand.analyze",
        brandId: brand.id,
        payload: {
          ...(parsed.notes ? { notes: parsed.notes } : {}),
          includeApprovedContentFeedback: parsed.includeApprovedContentFeedback,
          autoApprove: parsed.autoApprove,
        },
      },
      { signal: this.options.signal },
    );
    return {
      data: {
        ok: true,
        jobId: job.id,
        brandId: brand.id,
        brandName: brand.name,
        status: job.status,
      },
      summary: `${brand.name} analizi (${job.id})`,
    };
  }

  /** The generation's device frame from the agent's input and the owner's message. */
  private deviceFrameRequest(input: DeviceFrameInput | undefined, hasDevice = false) {
    return resolveDeviceFrameRequest(input, {
      owner: this.options.ownerMessage ?? null,
      hasDevice,
      resolveScreenshot: (ref) => this.screenshotRef(ref),
    });
  }

  /** A screenshot to frame: an attachment of the owner's message, an `@alias` or an asset id. */
  private async screenshotRef(raw: string): Promise<string> {
    const cleaned = raw.trim().replace(/^@/, "");
    const attached = this.options.ownerMessage?.attachments.find(
      (a) => a.assetId === cleaned || a.alias === cleaned,
    );
    if (attached) return attached.assetId;
    try {
      return await this.resolveAliasToAssetId(cleaned);
    } catch (error) {
      // A brand media asset id (search_media) is not an alias.
      if (!raw.trim().startsWith("@") && /^[A-Za-z0-9_-]{6,}$/.test(cleaned)) return cleaned;
      throw error;
    }
  }

  private async resolveAliasToAssetId(rawAlias: string): Promise<string> {
    const cleaned = rawAlias.trim().replace(/^@/, "").toLowerCase();
    const list = (
      await this.options.api.client.conversations.aliases.list(this.options.conversationId, {
        signal: this.options.signal,
      })
    ).items;
    const match = list.find(
      (a) =>
        a.alias.toLowerCase() === cleaned ||
        a.previousAliases.some((old) => old.toLowerCase() === cleaned),
    );
    if (!match) {
      throw new Error(`Görsel takma adı bulunamadı: @${cleaned}`);
    }
    return match.assetId;
  }

  /**
   * `generate_ai_image` (U7): a paid call, so a consent card with the model and the estimated
   * cost comes first; the same request again in this conversation returns the first job instead
   * of paying twice.
   */
  private async generateAiImage(
    stepId: string,
    args: Record<string, unknown>,
    callId?: string,
  ): Promise<StudioToolExecutionResult> {
    const tool = "generate_ai_image";
    const runningLabel = "AI görsel için izin bekleniyor…";
    const doneLabel = "AI görsel üretimi kuyruğa alındı";
    const stepIndex = await this.options.writer.setPart({
      type: "tool_step",
      id: stepId,
      name: tool,
      label: runningLabel,
      state: "running",
      summary: null,
    });
    try {
      const parsed = GenerateAiImageInput.parse(args);
      let brandId = parsed.brandId ? (await this.resolveBrand(parsed.brandId)).id : this.brandId;
      if (!brandId && parsed.targetContentId) {
        const targetContent = await this.options.api.client.contents.get(parsed.targetContentId, {
          signal: this.options.signal,
        });
        brandId = targetContent.brandId;
      }
      if (!brandId) {
        throw new Error("Görsel üretimi için marka seçilmedi; brandId belirtin.");
      }

      const referenceAssetIds: string[] = [...parsed.referenceAssetIds];
      for (const aliasName of parsed.referenceAliases) {
        const assetId = await this.resolveAliasToAssetId(aliasName);
        if (!referenceAssetIds.includes(assetId)) referenceAssetIds.push(assetId);
      }
      // `@ürün` references: the photos that show the asked side (else the first few), unless
      // the agent chose some of the product's photos itself.
      const productIds: string[] = [];
      const referenceNotes: string[] = [];
      for (const ref of parsed.referenceProducts) {
        const product = await this.productRef(ref, brandId);
        if (product.imageAssetIds.length === 0) {
          throw new Error(`"${product.name}" ürününün fotoğrafı yok.`);
        }
        if (!productIds.includes(product.id)) productIds.push(product.id);
        if (product.imageAssetIds.some((id) => referenceAssetIds.includes(id))) continue;
        const choice = selectProductReferences(await this.productPhotoRefs(product), {
          prompt: parsed.prompt,
          view: parsed.view ?? null,
        });
        referenceNotes.push(`${product.name}: ${choice.reason}`);
        for (const id of choice.assetIds) {
          if (referenceAssetIds.length < 10 && !referenceAssetIds.includes(id)) {
            referenceAssetIds.push(id);
          }
        }
      }
      const targetContentId = parsed.targetContentId
        ? await this.contentRef(parsed.targetContentId)
        : undefined;
      const payload = {
        prompt: parsed.prompt,
        aspectRatio: parsed.aspectRatio,
        imageSize: parsed.imageSize,
        referenceAssetIds,
        preserveProductLabel: false,
        ...(targetContentId ? { targetContentId } : {}),
        ...(parsed.targetSlotId ? { targetSlotId: parsed.targetSlotId } : {}),
        ...(parsed.labelText ? { labelText: parsed.labelText } : {}),
        ...(productIds.length > 0 ? { productIds } : {}),
        ...(parsed.style !== undefined ? { style: parsed.style } : {}),
        ...(parsed.maxAttempts !== undefined ? { maxAttempts: parsed.maxAttempts } : {}),
        ...(parsed.occasion ? { occasion: parsed.occasion } : {}),
      };
      const variants = parsed.variants;

      const key = toolCallKey(tool, {
        brandId,
        ...payload,
        ...(variants > 1 ? { variants } : {}),
      });
      const earlier = await this.earlierCall(tool, key, parsed.repeat);
      if (earlier) {
        await this.options.writer.setPart(
          {
            type: "tool_step",
            id: stepId,
            name: tool,
            label: "AI görsel zaten üretimde",
            state: "done",
            summary: "Aynı istek bu sohbette zaten çalıştı; ikinci kez ücret ödenmedi",
          },
          stepIndex,
        );
        return {
          data: {
            ...earlier.data,
            duplicate: true,
            note: "Bu görsel bu sohbette zaten üretime alınmıştı; ikinci kez ücret ödenmedi. Kullanıcı bilerek bir tane daha isterse repeat: true ile çağır.",
          },
          isError: false,
        };
      }

      const model = this.options.imageModel ?? DEFAULT_IMAGE_MODEL;
      const decision = await this.awaitConsent({
        tool,
        title: "AI görsel üret (ücretli)",
        detail: aiImageConsentDetail({
          model,
          prompt: parsed.prompt,
          aspectRatio: parsed.aspectRatio,
          imageSize: parsed.imageSize,
          references: referenceAssetIds.length,
          preserveLabel: false,
          variants,
          ...(productIds.length > 0
            ? {
                attempts:
                  parsed.maxAttempts ?? this.options.imageMaxAttempts ?? DEFAULT_IMAGE_ATTEMPTS,
              }
            : {}),
        }),
        stepId,
        stepIndex,
        doneLabel,
      });
      if (!decision.allowed) {
        return { data: decision, isError: false };
      }

      // Every picture asks for the owner's word in this chat (docs/URETIM-RESIM.md §12).
      const approval: ApprovalTarget = {
        kind: variants > 1 ? "variant" : "product_image",
        conversationId: this.options.conversationId,
        ...(targetContentId ? { contentId: targetContentId } : {}),
        ...(parsed.targetSlotId ? { slotId: parsed.targetSlotId } : {}),
        ...(productIds[0] ? { productId: productIds[0] } : {}),
      };
      const jobs: Job[] = [];
      for (let index = 1; index <= variants; index++) {
        jobs.push(
          await this.options.api.client.jobs.create(
            {
              type: "image.generate",
              brandId,
              payload: {
                ...payload,
                approval,
                ...(variants > 1 ? { variant: { index, count: variants } } : {}),
              },
            },
            { signal: this.options.signal },
          ),
        );
      }
      const job = jobs[0] as Job;
      const data = {
        ok: true,
        jobId: job.id,
        ...(jobs.length > 1 ? { jobIds: jobs.map((j) => j.id) } : {}),
        brandId,
        status: job.status,
        model,
        referenceAssetIds,
        ...(referenceNotes.length > 0 ? { referenceChoice: referenceNotes } : {}),
        preserveProductLabel: false,
        ...(targetContentId ? { targetContentId } : {}),
        ...(parsed.targetSlotId ? { targetSlotId: parsed.targetSlotId } : {}),
        note:
          productIds.length > 0
            ? "Her görsel hazır olunca (kontrol hata bulursa düzeltici tarifle en çok izin verilen deneme kadar yeniden üretilip en iyisi seçilerek) en iyisi post yuvasına kendiliğinden yerleştirilir ve kontrol raporu ve deneme geçmişiyle bu sohbete kart olarak düşer (sahibe ayrıca sorulmaz; kontrol geçmediyse 'kontrol gerekli' notu düşer). Hedef post yoksa görsel kartta bekler."
            : "Görseller bu yanıtın hemen altında, yan yana üretiliyor ve bitince aynı yerde adlarıyla (@gorsel-N) görünüyor; kullanıcıya 'kart olarak düşecek' deme, kısaca 'aşağıda üretiliyor' de. Hedef post yuvası varsa görsel oraya kendiliğinden yerleştirilir.",
      };
      await this.ledger.put({ key, tool, callId: callId ?? null, data });
      await this.options.writer.setPart(
        {
          type: "tool_step",
          id: stepId,
          name: tool,
          label: doneLabel,
          state: "done",
          summary: jobs.length > 1 ? `${jobs.length} AI görsel işi` : `AI görsel işi (${job.id})`,
        },
        stepIndex,
      );
      return { data: { allowed: true, ...data }, isError: false };
    } catch (error) {
      return this.failStep(stepId, tool, runningLabel, stepIndex, error);
    }
  }

  private async fillPostSlot(args: Record<string, unknown>) {
    const parsed = FillPostSlotInput.parse(args);
    parsed.contentId = await this.contentRef(parsed.contentId);
    const content = await this.options.api.client.contents.get(parsed.contentId, {
      signal: this.options.signal,
    });
    const current = content.currentVersion?.version;
    if (current) {
      const shown = await this.versionOrNull(content.id, current);
      if (shown?.editorDocument?.kind === "wecra")
        throw new Error(
          `"${content.title}" tuvalde düzenlenmiş (v${current}, Wecra belgesi): görseli canvas_edit ile yerleştir (place_image {nodeId, assetId ya da alias}).`,
        );
    }

    const slotAssignments: Record<string, string> = {};
    if (parsed.slotAssignments) {
      for (const [slotKey, val] of Object.entries(parsed.slotAssignments)) {
        if (val.startsWith("@")) {
          slotAssignments[slotKey] = await this.resolveAliasToAssetId(val);
        } else {
          slotAssignments[slotKey] = val;
        }
      }
    }
    if (parsed.slotId) {
      if (parsed.assetId) {
        slotAssignments[parsed.slotId] = parsed.assetId;
      } else if (parsed.alias) {
        slotAssignments[parsed.slotId] = await this.resolveAliasToAssetId(parsed.alias);
      }
    }

    if (Object.keys(slotAssignments).length === 0) {
      throw new Error(
        "Doldurulacak görsel yuvası belirtilmedi (`slotId` + `alias`/`assetId` ya da `slotAssignments` verin).",
      );
    }

    const job = await this.options.api.client.jobs.create(
      {
        type: "content.render",
        brandId: content.brandId,
        contentId: content.id,
        payload: {
          format: "jpeg",
          slotAssignments,
        },
      },
      { signal: this.options.signal },
    );

    return {
      data: {
        ok: true,
        jobId: job.id,
        contentId: content.id,
        slotAssignments,
        status: job.status,
      },
      summary: `${content.title} (${Object.keys(slotAssignments).join(", ")})`,
    };
  }

  private async exportContentPdf(args: Record<string, unknown>) {
    const parsed = ExportContentPdfInput.parse(args);
    const content = await this.options.api.client.contents.get(parsed.contentId, {
      signal: this.options.signal,
    });
    const job = await this.options.api.client.jobs.create(
      {
        type: "content.render",
        brandId: content.brandId,
        contentId: content.id,
        payload: {
          format: "pdf",
          ...(parsed.version ? { version: parsed.version } : {}),
        },
      },
      { signal: this.options.signal },
    );
    return {
      data: {
        ok: true,
        jobId: job.id,
        contentId: content.id,
        format: "pdf",
        status: job.status,
      },
      summary: `${content.title} PDF (${job.id})`,
    };
  }

  private async publishNow(
    stepId: string,
    args: Record<string, unknown>,
  ): Promise<StudioToolExecutionResult> {
    const tool = "publish_now";
    const runningLabel = "Anında yayın onayı bekleniyor…";
    const doneLabel = "Yayın başlatıldı";
    const stepIndex = await this.options.writer.setPart({
      type: "tool_step",
      id: stepId,
      name: tool,
      label: runningLabel,
      state: "running",
      summary: "Kullanıcı izni bekleniyor…",
    });

    try {
      const parsed = PublishNowInput.parse(args);
      const [content, account] = await Promise.all([
        this.options.api.client.contents.get(parsed.contentId, { signal: this.options.signal }),
        this.options.api.client.socialAccounts.get(parsed.socialAccountId, {
          signal: this.options.signal,
        }),
      ]);
      if (!content.currentVersion) {
        throw new Error("Bu postun henüz yayınlanacak bir tasarım sürümü yok.");
      }

      const detail = `"${content.title}" postu ${account.handle} (${account.platform}) hesabında hemen yayınlanacak.`;
      const decision = await this.awaitConsent({
        tool,
        title: "Postu şimdi yayınla",
        detail,
        stepId,
        stepIndex,
        doneLabel,
      });
      if (!decision.allowed) {
        return { data: decision, isError: false };
      }

      let fresh = await this.options.api.client.contents.get(parsed.contentId, {
        signal: this.options.signal,
      });
      if (!fresh.currentVersion) {
        throw new Error("Postun aktif sürümü bulunamadı.");
      }
      if (fresh.status === "draft" || fresh.status === "in_review") {
        let hash = fresh.currentVersion.contentHash;
        if (!hash) {
          const ver = await this.options.api.client.contents.versions.get(
            parsed.contentId,
            fresh.currentVersion.version,
            { signal: this.options.signal },
          );
          hash = await computeContentHash(ver.slides);
        }
        const outcome = await this.approveThroughChecks(parsed.contentId, hash, {
          tool,
          stepId,
          stepIndex,
          doneLabel,
        });
        if ("blocked" in outcome) return { data: outcome.blocked, isError: false };
        fresh = outcome.approved;
      }

      const schedule = parsed.scheduleId
        ? await this.options.api.client.schedules.get(parsed.scheduleId, {
            signal: this.options.signal,
          })
        : await this.options.api.client.schedules.create(
            {
              contentId: fresh.id,
              socialAccountId: account.id,
              ...(parsed.platform ? { platform: parsed.platform } : {}),
              scheduledAt: new Date(this.now().getTime() + 5_000).toISOString(),
            },
            { signal: this.options.signal },
          );

      const job = await this.options.api.client.jobs.create(
        {
          type: "schedule.publish",
          brandId: fresh.brandId,
          contentId: fresh.id,
          payload: { scheduleId: schedule.id },
        },
        { signal: this.options.signal },
      );

      await this.options.writer.setPart(
        {
          type: "tool_step",
          id: stepId,
          name: tool,
          label: doneLabel,
          state: "done",
          summary: `${account.handle} (${schedule.platform}) · ${job.id}`,
        },
        stepIndex,
      );

      return {
        data: {
          allowed: true,
          ok: true,
          schedule,
          jobId: job.id,
        },
        isError: false,
      };
    } catch (error) {
      return this.failStep(stepId, tool, runningLabel, stepIndex, error);
    }
  }

  /**
   * Approves a post's version (E7). The API refuses (409) while the version's checks hold its
   * approval back (blocking results, or no finished run yet): then the blocking checks go on a
   * consent card of their own ("Kontroller geçmedi"), and only when the owner allows it is the
   * approval sent again with `acknowledgeChecks: true` — the agent never approves past the checks
   * on its own. Otherwise the checks come back to the model (`blocked`) in Turkish.
   */
  private async approveThroughChecks(
    contentId: string,
    hash: string,
    step: { tool: string; stepId: string; stepIndex: number; doneLabel: string },
  ): Promise<
    { approved: Content; acknowledged: ChecksGate | null } | { blocked: Record<string, unknown> }
  > {
    try {
      const approved = await this.options.api.client.contents.approve(contentId, hash, {
        signal: this.options.signal,
      });
      return { approved, acknowledged: null };
    } catch (error) {
      const gate = checksGateOf(error);
      if (!gate) throw error;
      const decision = await this.awaitConsent({
        tool: step.tool,
        title: "Kontroller geçmedi: yine de onaylansın mı?",
        detail: [gate.message, ...gate.issues.map((i) => `• ${i}`)].join("\n").slice(0, 2_000),
        stepId: step.stepId,
        stepIndex: step.stepIndex,
        doneLabel: step.doneLabel,
      });
      if (!decision.allowed) {
        return {
          blocked: {
            allowed: false,
            ok: false,
            approved: false,
            reason: decision.reason,
            checks: { message: gate.message, issues: gate.issues },
            note:
              decision.reason === "denied_by_owner"
                ? "Post onaylanmadı: kontroller geçmedi ve kullanıcı yine de onaylamadı. Sorunları kullanıcıya söyle; düzeltmeyi öner."
                : "Post onaylanmadı: kontroller geçmedi ve kullanıcı onay kartını yanıtlamadı. Sorunları kullanıcıya söyle.",
          },
        };
      }
      const approved = await this.options.api.client.contents.approve(
        contentId,
        { hash, acknowledgeChecks: true },
        { signal: this.options.signal },
      );
      return { approved, acknowledged: gate };
    }
  }

  /**
   * One poll of the run's message for a consent / question card (C-18). A transient API error
   * (network, 5xx, 429) is skipped (null: poll again on the next tick) so one hiccup does not
   * drop the tool and leave the card "pending"; a lasting error throws as before.
   */
  private async pollTurnMessage() {
    try {
      return await this.options.api.client.workerTurns.message(this.options.runId, {
        signal: this.options.signal,
      });
    } catch (error) {
      if (this.options.signal.aborted || !isTransientApiError(error)) throw error;
      this.logger.warn(
        `run ${this.options.runId}: card poll failed, retrying: ${(error as Error).message}`,
      );
      return null;
    }
  }

  private async awaitConsent(input: {
    tool: string;
    title: string;
    detail: string | null;
    stepId: string;
    stepIndex: number;
    doneLabel: string;
  }): Promise<{ allowed: true } | { allowed: false; reason: "denied_by_owner" | "expired" }> {
    const suffix = this.options.runId.replace(/[^A-Za-z0-9_-]/g, "").slice(-8) || "run";
    const consentId = `consent-${suffix}-${++this.consentSeq}`;
    const consentIndex = await this.options.writer.setPart({
      type: "consent",
      consentId,
      tool: input.tool,
      title: input.title,
      detail: input.detail,
      state: "pending",
    });

    const pollMs = this.options.consentPollIntervalMs ?? DEFAULT_CONSENT_POLL_MS;
    const timeoutMs = this.options.consentTimeoutMs ?? DEFAULT_CONSENT_TIMEOUT_MS;
    const deadline = this.now().getTime() + timeoutMs;
    // Waiting for the owner is a turn wait: the clock stops, the Claude slot is free (U1, U6).
    return this.idle(() => this.pollConsent(input, consentId, consentIndex, pollMs, deadline));
  }

  private async pollConsent(
    input: {
      tool: string;
      title: string;
      detail: string | null;
      stepId: string;
      doneLabel: string;
      stepIndex: number;
    },
    consentId: string,
    consentIndex: number,
    pollMs: number,
    deadline: number,
  ): Promise<{ allowed: true } | { allowed: false; reason: "denied_by_owner" | "expired" }> {
    for (;;) {
      this.options.signal.throwIfAborted();
      const remaining = deadline - this.now().getTime();
      if (remaining <= 0) {
        await this.options.writer.setPart(
          {
            type: "consent",
            consentId,
            tool: input.tool,
            title: input.title,
            detail: input.detail,
            state: "expired",
          },
          consentIndex,
        );
        await this.options.writer.setPart(
          {
            type: "tool_step",
            id: input.stepId,
            name: input.tool,
            label: input.doneLabel,
            state: "done",
            summary: "Onay süresi doldu",
          },
          input.stepIndex,
        );
        return { allowed: false, reason: "expired" };
      }

      await this.sleep(Math.min(pollMs, remaining), this.options.signal);

      const snapshot = await this.pollTurnMessage();
      if (!snapshot) continue;
      if (
        snapshot.run.status === "cancelled" ||
        snapshot.run.status === "failed" ||
        snapshot.run.status === "completed"
      ) {
        throw new RunClosedError(`run ${this.options.runId} is ${snapshot.run.status}`);
      }
      const card = snapshot.message?.parts.find(
        (p) => p.type === "consent" && p.consentId === consentId,
      );
      if (card?.type !== "consent" || card.state === "pending") continue;
      if (card.state === "allowed") return { allowed: true };
      if (card.state === "denied") {
        await this.options.writer.setPart(
          {
            type: "tool_step",
            id: input.stepId,
            name: input.tool,
            label: input.doneLabel,
            state: "done",
            summary: "Kullanıcı izin vermedi",
          },
          input.stepIndex,
        );
        return { allowed: false, reason: "denied_by_owner" };
      }
      // Already marked expired server-side
      await this.options.writer.setPart(
        {
          type: "tool_step",
          id: input.stepId,
          name: input.tool,
          label: input.doneLabel,
          state: "done",
          summary: "Onay süresi doldu",
        },
        input.stepIndex,
      );
      return { allowed: false, reason: "expired" };
    }
  }

  private async failStep(
    stepId: string,
    tool: string,
    runningLabel: string,
    stepIndex: number,
    error: unknown,
  ): Promise<StudioToolExecutionResult> {
    if (this.options.signal.aborted || error instanceof RunClosedError) throw error;
    const msg = error instanceof Error ? error.message : String(error);
    this.logger.warn(`tool ${tool} failed: ${msg}`);
    await this.options.writer.setPart(
      {
        type: "tool_step",
        id: stepId,
        name: tool,
        label: runningLabel,
        state: "error",
        summary: msg.slice(0, 300),
      },
      stepIndex,
    );
    return { data: { ok: false, error: msg.slice(0, 1_000) }, isError: true };
  }

  private async resolveBrand(idOrSlug: string) {
    try {
      return await this.options.api.client.brands.get(idOrSlug, { signal: this.options.signal });
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 404)) throw error;
      const list = await this.options.api.client.brands.list(
        { status: "active", limit: 100 },
        { signal: this.options.signal },
      );
      const found = list.items.find(
        (b) => b.id === idOrSlug || b.slug.toLowerCase() === idOrSlug.toLowerCase(),
      );
      if (!found) throw new Error(`Marka bulunamadı: ${idOrSlug}`);
      return found;
    }
  }

  private makeStepId(rawCallId: string | undefined): string {
    const seq = ++this.stepSeq;
    if (rawCallId) {
      const cleaned = rawCallId.replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, 48);
      if (cleaned) return `${cleaned}-${seq}`;
    }
    return `step-${seq}`;
  }
}

/** A brand-bound tool in a conversation without a brand, called without `brandId` (Turkish). */
const NO_BRAND_ERROR =
  "Bu konuşmanın markası yok: brandId ver (list_brands ile bul) ya da kullanıcıya hangi marka olduğunu sor. Marka hiç yoksa kurulumunu öner.";

/** What the agent tells the owner after a yes to the slot picture (Turkish). */
const SLOT_IMAGE_ALLOWED_NOTE =
  "Her postun tasarımı hazır olunca AI görsel yuvası ürün görseli hattıyla üretilecek (ürün fotoğraflarından birebir tarif → üretim → yapay zekâ kontrolü). Kontrol hata bulursa düzeltici tarifle en çok 3 kez yeniden denenir; en iyi görsel yuvaya kendiliğinden yerleştirilir ve kontrol raporuyla bu sohbete kart olarak düşer (sahibe sorulmaz; kontrol geçmediyse 'kontrol gerekli' notu). wait_jobs görsel işini ve yerleştirilmesini de bekler: döndüğünde görsel posttadır (`jobs` içindeki image.generate işinin `output` alanı: kontrol raporu, denemeler, `placed`). Görsel gelmeden 'hazır' ya da 'görsel arka planda geliyor' deme; `finished: false` ise yeniden bekle.";

/** What the agent tells the owner after a no (Turkish): how to fill the slot later. */
const SLOT_IMAGE_DECLINED_NOTE =
  "Kullanıcı ücretli AI görseline izin vermedi: post üretiliyor, görsel yuvası boş kalacak. Sonra doldurmak için: kendi fotoğrafıyla fill_post_slot, ya da istediğinde (yeni izin kartıyla) generate_ai_image (targetContentId + targetSlotId, ürün varsa referenceProducts).";

/** The slot picture's ratio on the consent card when the post is not made from the template. */
export const DEFAULT_SLOT_IMAGE_ASPECT_RATIO = "4:5";

/**
 * The ratio a consent card names for several posts' pictures: one ratio when they share it,
 * else each with its count, most first ("3:4 ×2, 4:5 ×1").
 */
export function slotAspectLabel(ratios: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const r of ratios) counts.set(r, (counts.get(r) ?? 0) + 1);
  if (counts.size === 0) return DEFAULT_SLOT_IMAGE_ASPECT_RATIO;
  if (counts.size === 1) return [...counts.keys()][0] ?? DEFAULT_SLOT_IMAGE_ASPECT_RATIO;
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([r, n]) => `${r} ×${n}`)
    .join(", ");
}

/**
 * The consent card's detail for the slot pictures of a post request: how many (one per post /
 * variant), which products, and the cost of them all.
 */
export function slotImageConsentDetail(input: {
  model: string;
  posts: number;
  products: readonly string[];
  prompt: string;
  references: number;
  /** Product pictures: the most tries per picture (default: 3 with products, 1 without). */
  attempts?: number;
  /** The picture's ratio (default 4:5; the product post template's: 3:4). */
  aspectRatio?: string;
}): string {
  const count = Math.max(1, input.posts);
  const head =
    `Tasarım hazır olunca AI görsel yuvası ürün görseli hattıyla doldurulur: ${count > 1 ? `${count} görsel (her varyanta bir)` : "1 görsel"}` +
    `${input.products.length > 0 ? `, ürün: ${input.products.join(", ")} (fotoğraflarından birebir)` : ", ürünsüz sahne"}.` +
    " Kontrol hata bulursa kendiliğinden yeniden denenir; en iyi görsel yuvaya yerleştirilir, kontrol raporu sohbete düşer.";
  return [
    head,
    aiImageConsentDetail({
      model: input.model,
      prompt: input.prompt,
      aspectRatio: input.aspectRatio ?? DEFAULT_SLOT_IMAGE_ASPECT_RATIO,
      imageSize: "2K",
      references: input.references,
      preserveLabel: false,
      variants: count,
      attempts: input.attempts ?? (input.products.length > 0 ? DEFAULT_IMAGE_ATTEMPTS : 1),
    }),
  ].join("\n");
}

/** Typical input tokens of one reference picture. */
const REFERENCE_IMAGE_TOKENS = 560;

/** Spoken Turkish characters per second of voice-over (for the narration estimate). */
const NARRATION_CHARS_PER_SEC = 15;
/** Narration Reels length when none is asked (`render-reel.ts`). */
const NARRATION_DEFAULT_SEC = 15;
/** The narration script's limit (`ReelSpec.narrationScript`). */
const NARRATION_MAX_CHARS = 2_000;

/** The consent card's detail for a paid (ElevenLabs) narration Reels: the estimated cost (U-13). */
export function narrationConsentDetail(input: {
  title: string | null;
  durationSec?: number | undefined;
}): string {
  const seconds = input.durationSec ?? NARRATION_DEFAULT_SEC;
  const chars = Math.min(NARRATION_MAX_CHARS, Math.ceil(seconds * NARRATION_CHARS_PER_SEC));
  const usd = elevenLabsCostUsd(ELEVENLABS_DEFAULT_MODEL, chars);
  const max = elevenLabsCostUsd(ELEVENLABS_DEFAULT_MODEL, NARRATION_MAX_CHARS);
  const money = (v: number) => `${Math.max(v, 0.001).toFixed(3).replace(".", ",")} $`;
  const cost =
    usd === null
      ? "tahmini tutar bilinmiyor (model fiyat tablosunda yok)"
      : `tahmini ≈ ${money(usd)} (~${seconds} sn, ~${chars} karakter${max !== null ? `; en çok ${money(max)}` : ""})`;
  return [
    input.title ? `"${input.title}" Reels'i` : "Reels",
    `Seslendirme: ElevenLabs (${ELEVENLABS_DEFAULT_MODEL}), ücretli · ${cost}`,
    "İzin vermezsen Reels başlatılmaz.",
  ].join("\n");
}

/** The consent card's detail for a paid AI image: model, size and the estimated cost (U7). */
export function aiImageConsentDetail(input: {
  model: string;
  prompt: string;
  aspectRatio: string;
  imageSize: string;
  references: number;
  preserveLabel: boolean;
  /** Pictures asked for at once (each paid). */
  variants?: number;
  /** Product pictures: the most tries per picture (each paid when the check fails). */
  attempts?: number;
}): string {
  const count = Math.max(1, input.variants ?? 1);
  const tries = Math.max(1, input.attempts ?? 1);
  const one = aiCallCostUsd({
    provider: "gemini",
    model: input.model,
    inputTokens: Math.ceil(input.prompt.length / 4) + input.references * REFERENCE_IMAGE_TOKENS,
    imageOutputTokens: imageOutputTokens(input.model, input.imageSize),
  });
  const usd = one === null ? null : one * count;
  const money = (v: number) => `${Math.max(v, 0.001).toFixed(3).replace(".", ",")} $`;
  const cost =
    usd === null
      ? "tahmini tutar bilinmiyor (model fiyat tablosunda yok)"
      : tries > 1
        ? `tahmini ≈ ${money(usd)} (kontrol hata bulursa görsel başına en çok ${tries} deneme: en çok ≈ ${money(usd * tries)})`
        : `tahmini ≈ ${money(usd)}`;
  return [
    `Model: ${input.model} · ${input.imageSize} · ${input.aspectRatio} · ${count > 1 ? `${count} görsel · ` : ""}${cost}`,
    input.references > 0
      ? `${input.references} referans görsel${input.preserveLabel ? " · ürün etiketi korunacak" : ""}`
      : "",
    `Tarif: ${input.prompt.slice(0, 300)}${input.prompt.length > 300 ? "…" : ""}`,
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * A proposed plan item's products (at most MAX_PLAN_ITEM_PRODUCTS): the ones the agent named
 * (`products`: slug, name or id) and the products whose `@slug` its texts mention. Unknown names
 * are left out with a note.
 */
export function planItemProducts(
  known: readonly Pick<BrandProduct, "id" | "slug" | "name">[],
  item: {
    products?: readonly string[] | undefined;
    title?: string | undefined;
    brief?: string | undefined;
    hook?: string | undefined;
    imageBrief?: string | undefined;
  },
  notes: string[],
  index: number,
): string[] {
  const out: string[] = [];
  const add = (id: string) => {
    if (!out.includes(id)) out.push(id);
  };
  for (const raw of item.products ?? []) {
    const cleaned = raw.trim().replace(/^@/, "");
    const lower = cleaned.toLocaleLowerCase("tr-TR");
    const hit =
      known.find((p) => p.id === cleaned) ??
      known.find((p) => p.slug === lower) ??
      known.find((p) => p.name.toLocaleLowerCase("tr-TR") === lower);
    if (hit) add(hit.id);
    else notes.push(`item ${index + 1}: unknown product @${cleaned} dropped`);
  }
  const text = [item.title, item.brief, item.hook, item.imageBrief].filter(Boolean).join("\n");
  for (const m of text.matchAll(/(?:^|[^\p{L}\p{N}_@.-])@([a-z0-9][a-z0-9-]*)/gu)) {
    const slug = m[1]?.toLowerCase();
    const hit = slug ? known.find((p) => p.slug === slug) : undefined;
    if (hit) add(hit.id);
  }
  if (out.length > MAX_PLAN_ITEM_PRODUCTS) {
    notes.push(`item ${index + 1}: products cut to ${MAX_PLAN_ITEM_PRODUCTS}`);
  }
  return out.slice(0, MAX_PLAN_ITEM_PRODUCTS);
}

/** "Post" / "Story" / "Carousel" / "Reels" (+ a suffix: "Story için"), for the chat's labels. */
export function contentNoun(contentType: string | null | undefined, suffix?: string): string {
  const noun =
    contentType === "story"
      ? "Story"
      : contentType === "carousel"
        ? "Carousel"
        : contentType === "reel"
          ? "Reels"
          : "Post";
  if (!suffix) return noun;
  return `${noun} ${suffix}`;
}
