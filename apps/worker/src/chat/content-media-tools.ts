/**
 * Post, media and music management from the owner's chat — what was only possible in the app:
 *
 * Posts (group 2): `delete_post` (to "Silinenler"), `restore_post`, `duplicate_post`,
 * `list_trash`, `list_post_versions`, `restore_post_version`, `run_content_checks`,
 * `get_content_checks`, `client_share_status`, `share_with_client`, `withdraw_client_share`,
 * `record_verbal_approval`, `save_as_template`, `update_template`, `delete_template`.
 *
 * Media and music (group 5): `delete_media`, `restore_media`, `import_media_from_file` (a file on
 * this Mac, inside the user's home folder only), `list_music`, `update_music_track`,
 * `delete_music_track`, `generate_music` (paid: ElevenLabs Music).
 *
 * Irreversible or outward actions (deleting, sending to the customer, a verbal approval, a paid
 * generation) go through the owner's consent card (`env.consent`); without a card they are
 * refused. These tools are offered in the owner's chat only (`STUDIO_TOOLS`, never `CLIENT_TOOLS`).
 */
import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  ApiError,
  type Asset,
  type AssetKind,
  type AssetMimeRule,
  assetMimeRule,
  CHECK_IDS,
  type ContentCheckRun,
  elevenLabsMusicCostUsd,
  MUSIC_GENERATE_MAX_SEC,
  MUSIC_GENERATE_MIN_SEC,
  type MusicTrack,
  slugify,
  TRASH_RETENTION_DAYS,
} from "@studio/contract";
import sharp from "sharp";
import { z } from "zod";
import type { StudioApi } from "../api.ts";
import { ELEVENLABS_MUSIC_MODEL } from "../video/music-generate.ts";
import type { StudioToolDefinition } from "./tools.ts";
import { sniffImage } from "./web-inspect.ts";

export type ConsentDecision =
  | { allowed: true }
  | { allowed: false; reason: "denied_by_owner" | "expired" };

export interface ContentMediaToolEnv {
  api: StudioApi;
  signal: AbortSignal;
  /** The brand a call means: its `brandId` (id or slug), else the conversation's; throws if none. */
  brandFor(raw: string | undefined): Promise<{ id: string; name: string }>;
  /** The owner's consent card next to the tool's step; absent: guarded actions are refused. */
  consent?: (input: { title: string; detail: string }) => Promise<ConsentDecision>;
  /** `client`: a customer conversation (these tools refuse to run there). */
  audience?: "owner" | "client";
  /** The user's home folder (tests: a temporary folder; default: `os.homedir()`). */
  homeDir?: string;
}

export interface ContentMediaToolResult {
  data: Record<string, unknown>;
  summary: string | null;
  /** Label of the finished step when it differs from the default one. */
  label?: string;
}

// --- definitions ----------------------------------------------------------------------------

const brandIdProp = {
  type: "string",
  description: "Marka id'si ya da slug'ı (boşsa konuşmanın markası).",
} as const;
const contentIdProp = { type: "string", description: "Postun id'si." } as const;

export const CONTENT_MEDIA_TOOLS: readonly StudioToolDefinition[] = [
  {
    name: "delete_post",
    description: `Bir postu Silinenler'e taşır (${TRASH_RETENTION_DAYS} gün içinde \`restore_post\` ile geri getirilebilir; sonra kalıcı silinir). Postun süren üretim / kontrol işleri durur. Zamanlanmış, yayınlanan ya da yayınlanmış post silinemez. Kullanıcıya izin kartı gösterir.`,
    inputSchema: {
      type: "object",
      required: ["contentId"],
      properties: { contentId: contentIdProp },
    },
  },
  {
    name: "restore_post",
    description:
      "Silinenler'deki bir postu geri getirir (olduğu gibi panoya döner). Ücretsiz, izin kartı yok.",
    inputSchema: {
      type: "object",
      required: ["contentId"],
      properties: { contentId: contentIdProp },
    },
  },
  {
    name: "duplicate_post",
    description:
      "Bir postun güncel sürümüyle yeni bir taslak kopya açar (onay ve zamanlama kopyalanmaz). Başlık verilmezse '(kopya)' eklenir.",
    inputSchema: {
      type: "object",
      required: ["contentId"],
      properties: {
        contentId: contentIdProp,
        title: { type: "string", description: "Kopyanın başlığı (isteğe bağlı)." },
      },
    },
  },
  {
    name: "list_trash",
    description:
      "Silinenler'i listeler: silinmiş postlar (`posts`) ya da medya dosyaları (`media`), silinme tarihi ve kalıcı silinme tarihiyle. Geri getirmek için `restore_post` / `restore_media`.",
    inputSchema: {
      type: "object",
      properties: {
        what: { type: "string", enum: ["posts", "media"], description: "Varsayılan: posts." },
        brandId: brandIdProp,
      },
    },
  },
  {
    name: "list_post_versions",
    description:
      "Bir postun sürümlerini listeler (en yenisi önce): sürüm no, kaynağı (üretim, düzeltme, elle düzenleme, geri yükleme…), kare sayısı, not, tarih ve hangisinin güncel olduğu.",
    inputSchema: {
      type: "object",
      required: ["contentId"],
      properties: { contentId: contentIdProp },
    },
  },
  {
    name: "restore_post_version",
    description:
      "Postu eski bir sürüme döndürür: o sürümün birebir kopyası yeni sürüm olarak eklenir (geçmiş silinmez). Post taslağa döner; onaylıysa onay kalkar.",
    inputSchema: {
      type: "object",
      required: ["contentId", "version"],
      properties: {
        contentId: contentIdProp,
        version: { type: "integer", description: "Dönülecek sürüm numarası (1, 2, 3…)." },
        note: { type: "string", description: "Sürüm notu (boşsa 'vN geri yüklendi.')." },
      },
    },
  },
  {
    name: "run_content_checks",
    description:
      "Postun kontrollerini elle çalıştırır (`content.check` işi: marka uyumu, yerleşim, metin, ürün/iddia doğruluğu, görsel kalite). `fix: true` düzeltilebilir bulguları düzeltip yeni sürüm kaydeder. İşin bitmesini `wait_jobs` ile bekle, sonucu `get_content_checks` ile oku.",
    inputSchema: {
      type: "object",
      required: ["contentId"],
      properties: {
        contentId: contentIdProp,
        version: { type: "integer", description: "Kontrol edilecek sürüm (boşsa güncel sürüm)." },
        fix: {
          type: "boolean",
          description: "Düzeltilebilir bulguları düzelt (yeni sürüm).",
        },
        checks: {
          type: "array",
          items: { type: "string", enum: [...CHECK_IDS] },
          description: "Yalnız bu kontrollerin bulgularını düzelt (`fix` ile).",
        },
      },
    },
  },
  {
    name: "get_content_checks",
    description:
      "Bir postun son kontrol sonucunu okur: özet (geçti / uyarı / başarısız), onayı engelleyen sayısı ve sorunlu bulgular (mesaj, kare, düzeltilebilir mi).",
    inputSchema: {
      type: "object",
      required: ["contentId"],
      properties: {
        contentId: contentIdProp,
        version: { type: "integer", description: "Sürüm (boşsa son kontrol)." },
      },
    },
  },
  {
    name: "client_share_status",
    description:
      "Postun müşteriye gönderilme durumunu okur: gönderildi mi, hangi sürüm, müşterinin kararı (bekliyor / onayladı / değişiklik istedi), sözlü onay notu, daha yeni sürüm var mı.",
    inputSchema: {
      type: "object",
      required: ["contentId"],
      properties: { contentId: contentIdProp },
    },
  },
  {
    name: "share_with_client",
    description:
      "Postun güncel sürümünü markanın müşterilerine gönderir (müşteri uygulamasında görünür). `mode: approval` onay ister, `info` yalnız bilgi verir. Müşteri kararı sıfırlanır. Kullanıcıya izin kartı gösterir.",
    inputSchema: {
      type: "object",
      required: ["contentId"],
      properties: {
        contentId: contentIdProp,
        mode: { type: "string", enum: ["approval", "info"], description: "Varsayılan: approval." },
        title: { type: "string", description: "Müşterinin göreceği başlık (boşsa postun)." },
        message: { type: "string", description: "Müşteriye kısa not." },
      },
    },
  },
  {
    name: "withdraw_client_share",
    description: "Müşteriye gönderilmiş postu geri çeker (müşteri artık görmez). İzin kartı yok.",
    inputSchema: {
      type: "object",
      required: ["contentId"],
      properties: { contentId: contentIdProp },
    },
  },
  {
    name: "record_verbal_approval",
    description:
      "Müşterinin postun güncel sürümünü sözlü onayladığını kaydeder ('telefonda onayladı'). Yalnız kullanıcı müşterinin onayladığını söylediyse kullan. Kullanıcıya izin kartı gösterir.",
    inputSchema: {
      type: "object",
      required: ["contentId"],
      properties: {
        contentId: contentIdProp,
        note: { type: "string", description: "Kısa not (ör. 'telefonda onayladı')." },
      },
    },
  },
  {
    name: "save_as_template",
    description:
      "Onaylı ya da yayınlanmış bir postu markanın şablonu olarak kaydeder (yerleşim korunur, metin ve görseller doldurulabilir alan olur). Sonra `generate_from_template` ile kullanılır.",
    inputSchema: {
      type: "object",
      required: ["contentId"],
      properties: {
        contentId: contentIdProp,
        version: { type: "integer", description: "Sürüm (boşsa güncel)." },
        name: { type: "string", description: "Şablonun adı (boşsa postun başlığı)." },
        description: { type: "string", description: "Ne için kullanılacağı." },
      },
    },
  },
  {
    name: "update_template",
    description:
      "Bir şablonun adını, açıklamasını ya da alanlarını (etiket, otomatik sığdırma, kilit, en küçük yazı boyutu) değiştirir.",
    inputSchema: {
      type: "object",
      required: ["templateId"],
      properties: {
        templateId: { type: "string" },
        name: { type: "string" },
        description: { type: "string" },
        fields: {
          type: "array",
          items: {
            type: "object",
            required: ["key"],
            properties: {
              key: { type: "string", description: "Alan anahtarı (list_templates)." },
              label: { type: "string" },
              autoFit: { type: "boolean" },
              locked: { type: "boolean", description: "AI ile doldururken dokunulmasın." },
              minFontSize: { type: "number" },
            },
          },
        },
      },
    },
  },
  {
    name: "delete_template",
    description:
      "Bir şablonu siler (şablondan üretilmiş postlar kalır). Kullanıcıya izin kartı gösterir.",
    inputSchema: {
      type: "object",
      required: ["templateId"],
      properties: { templateId: { type: "string" } },
    },
  },
  {
    name: "delete_media",
    description: `Markanın medyasından bir dosyayı Silinenler'e taşır (${TRASH_RETENTION_DAYS} gün içinde \`restore_media\` ile geri gelir). Bir post, ürün ya da marka kiti kullanıyorsa silinmez; kullanımlar döner. Kullanıcıya izin kartı gösterir.`,
    inputSchema: {
      type: "object",
      required: ["assetId"],
      properties: { assetId: { type: "string", description: "Medya dosyasının id'si." } },
    },
  },
  {
    name: "restore_media",
    description: "Silinenler'deki bir medya dosyasını geri getirir. İzin kartı yok.",
    inputSchema: {
      type: "object",
      required: ["assetId"],
      properties: { assetId: { type: "string" } },
    },
  },
  {
    name: "import_media_from_file",
    description:
      "Bu Mac'teki bir dosyayı (görsel: png, jpeg, webp, gif, svg; video: mp4, mov; ses: mp3, m4a, aac, wav) markanın medyasına tek dosya olarak ekler ve `assetId` döner (aynı dosya zaten eklendiyse yenisi açılmaz). Yol mutlak olmalı ve kullanıcının ana klasörü içinde olmalı (ör. /Users/ad/Desktop/logo.png); gizli klasörler (nokta ile başlayan) ve sistem klasörleri reddedilir. Tür dosyanın içinden anlaşılır. Görsel 20 MB, video / ses 50 MB'a kadar.",
    inputSchema: {
      type: "object",
      required: ["path"],
      properties: {
        path: { type: "string", description: "Dosyanın mutlak yolu." },
        kind: {
          type: "string",
          enum: ["image", "logo", "video", "audio"],
          description: "Beklenen tür (boşsa dosyadan anlaşılır; 'logo' yalnız görsel için).",
        },
        brandId: brandIdProp,
        name: { type: "string", description: "Dosya adı için kısa ad." },
      },
    },
  },
  {
    name: "list_music",
    description:
      "Müzik kütüphanesini listeler (markanın ve genel parçalar): id, ad, duygu etiketleri, tempo, BPM, süre, kaynak (yükleme / AI). Müzik üretiminin açık olup olmadığını da söyler.",
    inputSchema: {
      type: "object",
      properties: {
        brandId: brandIdProp,
        scope: {
          type: "string",
          enum: ["all", "brand", "global"],
          description: "Varsayılan all (markanın + genel).",
        },
      },
    },
  },
  {
    name: "update_music_track",
    description:
      "Bir müzik parçasını yeniden adlandırır; duygu etiketlerini ya da temposunu değiştirir.",
    inputSchema: {
      type: "object",
      required: ["trackId"],
      properties: {
        trackId: { type: "string" },
        title: { type: "string" },
        moods: { type: "array", items: { type: "string" } },
        tempo: { type: "string", enum: ["slow", "medium", "fast"] },
        license: { type: "string", description: "Lisans / kaynak notu." },
      },
    },
  },
  {
    name: "delete_music_track",
    description:
      "Bir parçayı müzik kütüphanesinden kaldırır (dosyası medya Silinenler'ine gider). Kullanıcıya izin kartı gösterir.",
    inputSchema: {
      type: "object",
      required: ["trackId"],
      properties: { trackId: { type: "string" } },
    },
  },
  {
    name: "generate_music",
    description: `ElevenLabs Music ile yeni bir müzik parçası üretir ve kütüphaneye ekler (\`music.generate\` işi; bitmesini \`wait_jobs\` ile bekle). Ücretlidir: tahmini tutarla izin kartı gösterilir. Müzik üretimi Ayarlar → Yapay zekâ'dan açık olmalı. Süre ${MUSIC_GENERATE_MIN_SEC}-${MUSIC_GENERATE_MAX_SEC} sn.`,
    inputSchema: {
      type: "object",
      required: ["mood"],
      properties: {
        mood: { type: "string", description: "Duygu / tarz (ör. 'sıcak akustik, umutlu')." },
        tempo: { type: "string", enum: ["slow", "medium", "fast"] },
        durationSec: { type: "integer", description: "Süre (sn; varsayılan 30)." },
        title: { type: "string" },
        scope: {
          type: "string",
          enum: ["brand", "global"],
          description: "brand: markanın kütüphanesi (varsayılan); global: genel kütüphane.",
        },
        brandId: brandIdProp,
      },
    },
  },
];

export const CONTENT_MEDIA_TOOL_NAMES: ReadonlySet<string> = new Set(
  CONTENT_MEDIA_TOOLS.map((t) => t.name),
);

/** The chat step's labels per tool: [running, done, noun (a refused / unanswered step)]. */
export const CONTENT_MEDIA_STEP_LABELS: Record<string, readonly [string, string, string]> = {
  delete_post: ["Post siliniyor…", "Post Silinenler'e taşındı", "Post silme"],
  restore_post: ["Post geri getiriliyor…", "Post geri getirildi", "Post geri getirme"],
  duplicate_post: ["Post çoğaltılıyor…", "Post çoğaltıldı", "Post çoğaltma"],
  list_trash: ["Silinenler okunuyor…", "Silinenler okundu", "Silinenler"],
  list_post_versions: ["Sürümler okunuyor…", "Sürümler okundu", "Sürümler"],
  restore_post_version: ["Eski sürüme dönülüyor…", "Eski sürüme dönüldü", "Sürüme dönme"],
  run_content_checks: ["Kontroller başlatılıyor…", "Kontroller kuyruğa alındı", "Kontroller"],
  get_content_checks: ["Kontrol sonucu okunuyor…", "Kontrol sonucu okundu", "Kontrol sonucu"],
  client_share_status: [
    "Müşteri paylaşımı okunuyor…",
    "Müşteri paylaşımı okundu",
    "Müşteri paylaşımı",
  ],
  share_with_client: ["Müşteriye gönderiliyor…", "Müşteriye gönderildi", "Müşteriye gönderme"],
  withdraw_client_share: [
    "Paylaşım geri çekiliyor…",
    "Paylaşım geri çekildi",
    "Paylaşımı geri çekme",
  ],
  record_verbal_approval: ["Sözlü onay kaydediliyor…", "Sözlü onay kaydedildi", "Sözlü onay"],
  save_as_template: ["Şablon kaydediliyor…", "Şablon kaydedildi", "Şablon kaydetme"],
  update_template: ["Şablon güncelleniyor…", "Şablon güncellendi", "Şablon güncelleme"],
  delete_template: ["Şablon siliniyor…", "Şablon silindi", "Şablon silme"],
  delete_media: ["Medya siliniyor…", "Medya Silinenler'e taşındı", "Medya silme"],
  restore_media: ["Medya geri getiriliyor…", "Medya geri getirildi", "Medya geri getirme"],
  import_media_from_file: ["Dosya alınıyor…", "Dosya medyaya eklendi", "Dosya alma"],
  list_music: ["Müzikler okunuyor…", "Müzikler okundu", "Müzikler"],
  update_music_track: ["Müzik güncelleniyor…", "Müzik güncellendi", "Müzik güncelleme"],
  delete_music_track: ["Müzik kaldırılıyor…", "Müzik kaldırıldı", "Müzik kaldırma"],
  generate_music: ["Müzik üretimi başlatılıyor…", "Müzik üretimi kuyruğa alındı", "Müzik üretimi"],
};

// --- helpers --------------------------------------------------------------------------------

const Id = z.string().trim().min(1).max(128);

function init(env: ContentMediaToolEnv) {
  return { signal: env.signal };
}

/** Asks the owner; throws when no card can be shown (a guarded action never runs silently). */
async function ask(
  env: ContentMediaToolEnv,
  title: string,
  detail: string,
): Promise<ContentMediaToolResult | null> {
  if (!env.consent) throw new Error("Bu işlem kullanıcının izni olmadan yapılamaz.");
  const decision = await env.consent({ title, detail: detail.slice(0, 2_000) });
  if (decision.allowed) return null;
  return {
    data: {
      ok: false,
      allowed: false,
      reason: decision.reason,
      note:
        decision.reason === "denied_by_owner"
          ? "Kullanıcı izin vermedi; işlem yapılmadı. Aynı turda yeniden deneme."
          : "İzin kartı yanıtlanmadı; işlem yapılmadı.",
    },
    summary: decision.reason === "denied_by_owner" ? "Kullanıcı izin vermedi" : "Onay süresi doldu",
  };
}

const quote = (title: string) => `“${title.slice(0, 120)}”`;

function contentLine(c: { title: string; type: string; status: string }): string {
  return `${quote(c.title || "Başlıksız")} (${c.type}, ${c.status})`;
}

/** A conflict / validation error of the API as data the agent can explain (not a failed step). */
function refusedBy(error: unknown): Record<string, unknown> | null {
  if (!(error instanceof ApiError) || (error.status !== 409 && error.status !== 400)) return null;
  return {
    ok: false,
    error: error.message.replace(/^\S+: /, "").slice(0, 600),
    ...(error.issues?.length
      ? { issues: error.issues.slice(0, 20).map((i) => i.message ?? String(i)) }
      : {}),
  };
}

// --- posts ----------------------------------------------------------------------------------

const ContentRef = z.object({ contentId: Id });

async function deletePost(env: ContentMediaToolEnv, args: unknown) {
  const { contentId } = ContentRef.parse(args);
  const content = await env.api.client.contents.get(contentId, init(env));
  if (content.deletedAt) {
    return { data: { ok: true, contentId, alreadyDeleted: true }, summary: "Zaten Silinenler'de" };
  }
  const denied = await ask(
    env,
    "Post silinsin mi?",
    [
      `${contentLine(content)} Silinenler'e taşınacak.`,
      `${TRASH_RETENTION_DAYS} gün içinde geri getirilebilir; sonra kalıcı silinir. Süren üretim ve kontrol işleri durur.`,
    ].join("\n"),
  );
  if (denied) return denied;
  try {
    await env.api.client.contents.delete(contentId, init(env));
  } catch (error) {
    const refused = refusedBy(error);
    if (refused) return { data: refused, summary: "Silinemedi" };
    throw error;
  }
  return {
    data: { ok: true, contentId, deleted: true, restoreWith: "restore_post" },
    summary: `${quote(content.title)} Silinenler'de`,
  };
}

async function restorePost(env: ContentMediaToolEnv, args: unknown) {
  const { contentId } = ContentRef.parse(args);
  const content = await env.api.client.contents.restore(contentId, init(env));
  return {
    data: { ok: true, contentId: content.id, title: content.title, status: content.status },
    summary: `${quote(content.title)} geri geldi`,
  };
}

const DuplicateInput = ContentRef.extend({ title: z.string().trim().min(1).max(200).optional() });

async function duplicatePost(env: ContentMediaToolEnv, args: unknown) {
  const { contentId, title } = DuplicateInput.parse(args);
  const copy = await env.api.client.contents.duplicate(
    contentId,
    title ? { title } : {},
    init(env),
  );
  return {
    data: {
      ok: true,
      sourceContentId: contentId,
      contentId: copy.id,
      title: copy.title,
      status: copy.status,
    },
    summary: `${quote(copy.title)} açıldı`,
  };
}

const TrashInput = z.object({
  what: z.enum(["posts", "media"]).default("posts"),
  brandId: z.string().trim().min(1).optional(),
});

const purgeOn = (deletedAt: string | null | undefined) =>
  deletedAt
    ? new Date(Date.parse(deletedAt) + TRASH_RETENTION_DAYS * 86_400_000).toISOString().slice(0, 10)
    : null;

async function listTrash(env: ContentMediaToolEnv, args: unknown) {
  const input = TrashInput.parse(args);
  const brand = await env.brandFor(input.brandId);
  if (input.what === "media") {
    const page = await env.api.client.assets.list(
      { brandId: brand.id, deleted: "only", limit: 50 },
      init(env),
    );
    const items = page.items.map((a: Asset) => ({
      assetId: a.id,
      kind: a.kind,
      name: a.originalFilename ?? null,
      mimeType: a.mimeType,
      deletedAt: a.deletedAt ?? null,
      purgedOn: purgeOn(a.deletedAt),
    }));
    return {
      data: { ok: true, brandId: brand.id, what: "media", items },
      summary: `${items.length} silinmiş dosya`,
    };
  }
  const page = await env.api.client.contents.list(
    { brandId: brand.id, deleted: "only", limit: 50 },
    init(env),
  );
  const items = page.items.map((c) => ({
    contentId: c.id,
    title: c.title,
    type: c.type,
    status: c.status,
    deletedAt: c.deletedAt ?? null,
    purgedOn: purgeOn(c.deletedAt),
  }));
  return {
    data: { ok: true, brandId: brand.id, what: "posts", items },
    summary: `${items.length} silinmiş post`,
  };
}

async function listPostVersions(env: ContentMediaToolEnv, args: unknown) {
  const { contentId } = ContentRef.parse(args);
  const [content, page] = await Promise.all([
    env.api.client.contents.get(contentId, init(env)),
    env.api.client.contents.versions.list(contentId, { limit: 50 }, init(env)),
  ]);
  const current = content.currentVersion?.version ?? null;
  const versions = [...page.items]
    .sort((a, b) => b.version - a.version)
    .map((v) => ({
      version: v.version,
      origin: v.origin,
      slideCount: v.slideCount,
      note: v.note,
      createdAt: v.createdAt,
      current: v.version === current,
    }));
  return {
    data: { ok: true, contentId, title: content.title, currentVersion: current, versions },
    summary: `${versions.length} sürüm (güncel v${current ?? "-"})`,
  };
}

const RestoreVersionInput = ContentRef.extend({
  version: z.coerce.number().int().min(1),
  note: z.string().trim().min(1).max(500).optional(),
});

async function restorePostVersion(env: ContentMediaToolEnv, args: unknown) {
  const { contentId, version, note } = RestoreVersionInput.parse(args);
  const restored = await env.api.client.contents.versions.restore(
    contentId,
    version,
    note ? { note } : {},
    init(env),
  );
  return {
    data: {
      ok: true,
      contentId,
      restoredFrom: version,
      newVersion: restored.version,
      note: "Post taslağa döndü; onaylıysa yeniden onaylanmalı.",
    },
    summary: `v${version} → v${restored.version}`,
  };
}

const RunChecksInput = ContentRef.extend({
  version: z.coerce.number().int().min(1).optional(),
  fix: z.boolean().optional(),
  checks: z.array(z.enum(CHECK_IDS)).max(CHECK_IDS.length).optional(),
});

async function runContentChecks(env: ContentMediaToolEnv, args: unknown) {
  const input = RunChecksInput.parse(args);
  const content = await env.api.client.contents.get(input.contentId, init(env));
  const version = input.version ?? content.currentVersion?.version;
  if (!version)
    throw new Error("Bu postun henüz bir tasarım sürümü yok; kontrol edilecek bir şey yok.");
  const payload: Record<string, unknown> = { version };
  if (input.fix) {
    payload.fix = input.checks?.length ? input.checks : true;
    payload.model = false;
  }
  const job = await env.api.client.jobs.create(
    { type: "content.check", brandId: content.brandId, contentId: content.id, payload },
    init(env),
  );
  return {
    data: {
      ok: true,
      contentId: content.id,
      version,
      jobId: job.id,
      fix: Boolean(input.fix),
      next: "wait_jobs ile bekle, sonucu get_content_checks ile oku.",
    },
    summary: `v${version} kontrolü kuyrukta`,
  };
}

const GetChecksInput = ContentRef.extend({ version: z.coerce.number().int().min(1).optional() });

function checkRunData(run: ContentCheckRun) {
  return {
    version: run.version,
    trigger: run.trigger,
    createdAt: run.createdAt,
    summary: run.summary,
    blocking: run.blocking,
    strictness: run.strictness,
    fixedVersion: run.fixedVersion,
    problems: run.results
      .filter((r) => r.status !== "pass")
      .slice(0, 30)
      .map((r) => ({
        checkId: r.checkId,
        status: r.status,
        message: r.message,
        fixable: r.fixable,
        slides: [...new Set(r.refs.map((x) => x.slide))].filter(
          (s): s is number => typeof s === "number",
        ),
      })),
  };
}

async function getContentChecks(env: ContentMediaToolEnv, args: unknown) {
  const { contentId, version } = GetChecksInput.parse(args);
  const page = await env.api.client.contents.checks.list(
    contentId,
    { limit: 1, ...(version !== undefined ? { version } : {}) },
    init(env),
  );
  const run = page.items[0];
  if (!run) {
    return {
      data: { ok: true, contentId, found: false, note: "Bu post (sürüm) henüz kontrol edilmedi." },
      summary: "Kontrol yok",
    };
  }
  const s = run.summary;
  return {
    data: { ok: true, contentId, found: true, ...checkRunData(run) },
    summary: `v${run.version}: ${s.fail} başarısız, ${s.warn} uyarı, ${s.pass} geçti`,
  };
}

async function clientShareStatus(env: ContentMediaToolEnv, args: unknown) {
  const { contentId } = ContentRef.parse(args);
  try {
    const share = await env.api.client.clientShares.get(contentId, init(env));
    return {
      data: { ok: true, shared: true, ...share },
      summary: `v${share.version}: ${share.state}${share.stale ? " (daha yeni sürüm var)" : ""}`,
    };
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      return { data: { ok: true, contentId, shared: false }, summary: "Müşteriye gönderilmedi" };
    }
    throw error;
  }
}

const ShareInput = ContentRef.extend({
  mode: z.enum(["approval", "info"]).default("approval"),
  title: z.string().trim().min(1).max(200).optional(),
  message: z.string().trim().max(2_000).optional(),
});

async function shareWithClient(env: ContentMediaToolEnv, args: unknown) {
  const input = ShareInput.parse(args);
  const content = await env.api.client.contents.get(input.contentId, init(env));
  if (!content.currentVersion) throw new Error("Bu postun henüz bir tasarım sürümü yok.");
  const denied = await ask(
    env,
    "Post müşteriye gönderilsin mi?",
    [
      `${contentLine(content)} v${content.currentVersion.version} markanın müşterilerine gönderilecek (${input.mode === "approval" ? "onay istenecek" : "yalnız bilgi"}).`,
      ...(input.title ? [`Müşterinin göreceği başlık: ${quote(input.title)}`] : []),
      ...(input.message ? [`Not: ${input.message.slice(0, 500)}`] : []),
      "Müşterinin önceki kararı sıfırlanır.",
    ].join("\n"),
  );
  if (denied) return denied;
  try {
    const share = await env.api.client.clientShares.send(
      input.contentId,
      {
        mode: input.mode,
        ...(input.title ? { title: input.title } : {}),
        ...(input.message ? { message: input.message } : {}),
      },
      init(env),
    );
    return {
      data: { ok: true, shared: true, ...share },
      summary: `v${share.version} müşteriye gönderildi`,
    };
  } catch (error) {
    const refused = refusedBy(error);
    if (refused) return { data: refused, summary: "Gönderilemedi" };
    throw error;
  }
}

async function withdrawClientShare(env: ContentMediaToolEnv, args: unknown) {
  const { contentId } = ContentRef.parse(args);
  try {
    await env.api.client.clientShares.withdraw(contentId, init(env));
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      return { data: { ok: true, contentId, wasShared: false }, summary: "Zaten paylaşılmamış" };
    }
    throw error;
  }
  return { data: { ok: true, contentId, withdrawn: true }, summary: "Geri çekildi" };
}

const VerbalInput = ContentRef.extend({ note: z.string().trim().max(500).optional() });

async function recordVerbalApproval(env: ContentMediaToolEnv, args: unknown) {
  const { contentId, note } = VerbalInput.parse(args);
  const content = await env.api.client.contents.get(contentId, init(env));
  if (!content.currentVersion) throw new Error("Bu postun henüz bir tasarım sürümü yok.");
  const denied = await ask(
    env,
    "Müşterinin sözlü onayı kaydedilsin mi?",
    [
      `${contentLine(content)} v${content.currentVersion.version} için "Müşteri onayladı (sözlü)" kaydedilecek.`,
      ...(note ? [`Not: ${note}`] : []),
    ].join("\n"),
  );
  if (denied) return denied;
  try {
    const share = await env.api.client.clientShares.verbalApproval(
      contentId,
      note ? { note } : {},
      init(env),
    );
    return {
      data: { ok: true, ...share },
      summary: `v${share.version} sözlü onaylandı`,
    };
  } catch (error) {
    const refused = refusedBy(error);
    if (refused) return { data: refused, summary: "Kaydedilemedi" };
    throw error;
  }
}

const SaveTemplateInput = ContentRef.extend({
  version: z.coerce.number().int().min(1).optional(),
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().max(500).optional(),
});

async function saveAsTemplate(env: ContentMediaToolEnv, args: unknown) {
  const input = SaveTemplateInput.parse(args);
  try {
    const template = await env.api.client.templates.create(
      {
        contentId: input.contentId,
        ...(input.version !== undefined ? { version: input.version } : {}),
        ...(input.name ? { name: input.name } : {}),
        ...(input.description ? { description: input.description } : {}),
      },
      init(env),
    );
    return {
      data: {
        ok: true,
        templateId: template.id,
        name: template.name,
        brandId: template.brandId,
        contentType: template.contentType,
        slideCount: template.slideCount,
        fields: template.fields.map((f) => ({ key: f.key, label: f.label, kind: f.kind })),
      },
      summary: `${quote(template.name)} şablonu`,
    };
  } catch (error) {
    const refused = refusedBy(error);
    if (refused) return { data: refused, summary: "Şablon kaydedilemedi" };
    throw error;
  }
}

const UpdateTemplateInput = z.object({
  templateId: Id,
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().max(500).optional(),
  fields: z
    .array(
      z.object({
        key: z.string().trim().min(1).max(64),
        label: z.string().trim().min(1).max(80).optional(),
        autoFit: z.boolean().optional(),
        locked: z.boolean().optional(),
        minFontSize: z.number().min(8).max(400).nullable().optional(),
      }),
    )
    .max(60)
    .optional(),
});

async function updateTemplate(env: ContentMediaToolEnv, args: unknown) {
  const { templateId, ...patch } = UpdateTemplateInput.parse(args);
  if (patch.name === undefined && patch.description === undefined && !patch.fields?.length) {
    throw new Error("Değiştirilecek bir şey yok (name, description ya da fields ver).");
  }
  try {
    const template = await env.api.client.templates.update(templateId, patch, init(env));
    return {
      data: { ok: true, templateId: template.id, name: template.name },
      summary: quote(template.name),
    };
  } catch (error) {
    const refused = refusedBy(error);
    if (refused) return { data: refused, summary: "Güncellenemedi" };
    throw error;
  }
}

async function deleteTemplate(env: ContentMediaToolEnv, args: unknown) {
  const { templateId } = z.object({ templateId: Id }).parse(args);
  const template = await env.api.client.templates.get(templateId, init(env));
  const denied = await ask(
    env,
    "Şablon silinsin mi?",
    `${quote(template.name)} şablonu silinecek (${template.contentType}, ${template.slideCount} kare). Şablondan üretilmiş postlar kalır. Geri alınamaz.`,
  );
  if (denied) return denied;
  await env.api.client.templates.delete(templateId, init(env));
  return {
    data: { ok: true, templateId, deleted: true },
    summary: `${quote(template.name)} silindi`,
  };
}

// --- media ----------------------------------------------------------------------------------

const AssetRef = z.object({ assetId: Id });

async function deleteMedia(env: ContentMediaToolEnv, args: unknown) {
  const { assetId } = AssetRef.parse(args);
  const asset = await env.api.client.assets.get(assetId, init(env));
  if (asset.deletedAt) {
    return { data: { ok: true, assetId, alreadyDeleted: true }, summary: "Zaten Silinenler'de" };
  }
  // Used by a post, a product or the kit: the API refuses; say so before asking.
  const usage = await env.api.client.assets.usage(assetId, init(env)).catch(() => null);
  const blocking = (usage?.usages ?? []).filter((u) => u.blocking);
  if (blocking.length > 0) {
    return {
      data: {
        ok: false,
        assetId,
        deletable: false,
        usedBy: blocking.slice(0, 20).map((u) => u.label),
        note: "Bu dosya kullanılıyor; önce kullanıldığı yerden çıkarılmalı.",
      },
      summary: "Kullanımda, silinmedi",
    };
  }
  const name = asset.originalFilename ?? asset.id;
  const denied = await ask(
    env,
    "Medya dosyası silinsin mi?",
    `${quote(name)} (${asset.kind}, ${Math.max(1, Math.round(asset.bytes / 1024))} KB) Silinenler'e taşınacak; ${TRASH_RETENTION_DAYS} gün içinde geri getirilebilir.`,
  );
  if (denied) return denied;
  try {
    await env.api.client.assets.delete(assetId, init(env));
  } catch (error) {
    const refused = refusedBy(error);
    if (refused) return { data: { ...refused, assetId, deletable: false }, summary: "Silinemedi" };
    throw error;
  }
  return {
    data: { ok: true, assetId, deleted: true, restoreWith: "restore_media" },
    summary: `${quote(name)} Silinenler'de`,
  };
}

async function restoreMedia(env: ContentMediaToolEnv, args: unknown) {
  const { assetId } = AssetRef.parse(args);
  const asset = await env.api.client.assets.restore(assetId, init(env));
  return {
    data: { ok: true, assetId: asset.id, kind: asset.kind, name: asset.originalFilename ?? null },
    summary: `${quote(asset.originalFilename ?? asset.id)} geri geldi`,
  };
}

// --- import_media_from_file -----------------------------------------------------------------

/** Largest local file read (the asset rules allow 50 MB for video and audio, 20 MB for pictures). */
export const MAX_LOCAL_FILE_BYTES = 50 * 1024 * 1024;

/**
 * `~/Library` holds keychains, cookies, mail and app data: only the cloud drive folders in it
 * (iCloud Drive, Google Drive / Dropbox through File Provider) may be read.
 */
const LIBRARY_ALLOWED = new Set(["Mobile Documents", "CloudStorage"]);

export class LocalFileError extends Error {
  override name = "LocalFileError";
}

/** Why a path relative to the home folder may not be read (null: it may). */
function forbiddenSegment(relative: string): string | null {
  const parts = relative.split(path.sep).filter(Boolean);
  const dirs = parts.slice(0, -1);
  const file = parts.at(-1) ?? "";
  if (dirs.some((p) => p.startsWith("."))) return "gizli klasör";
  if (file.startsWith(".")) return "gizli dosya";
  if (parts[0] === "Library" && !LIBRARY_ALLOWED.has(parts[1] ?? "")) return "sistem klasörü";
  return null;
}

/**
 * The real path of a file the chat may read: absolute (or `~/…`), inside the home folder after
 * every symlink is resolved, never in a hidden folder or `~/Library` (except cloud drives), a
 * regular file. Throws a Turkish `LocalFileError` otherwise.
 */
export async function resolveLocalFile(
  raw: string,
  homeDir: string,
): Promise<{ real: string; size: number }> {
  const text = raw.trim();
  if (!text || text.includes("\0")) throw new LocalFileError("Geçerli bir dosya yolu değil.");
  const expanded = text === "~" || text.startsWith("~/") ? path.join(homeDir, text.slice(1)) : text;
  if (!path.isAbsolute(expanded)) {
    throw new LocalFileError("Dosya yolu mutlak olmalı (ör. /Users/ad/Desktop/logo.png).");
  }
  const home = await fs.realpath(homeDir);
  const lexical = path.resolve(expanded);
  // The path as asked must not go through a hidden or system folder either.
  const asked = path.relative(path.resolve(homeDir), lexical);
  const askedInHome = !asked.startsWith("..") && !path.isAbsolute(asked);
  if (askedInHome && asked) {
    const why = forbiddenSegment(asked);
    if (why) throw new LocalFileError(`Bu yol okunamaz (${why}).`);
  }
  let real: string;
  try {
    real = await fs.realpath(lexical);
  } catch {
    throw new LocalFileError("Dosya bulunamadı.");
  }
  const rel = path.relative(home, real);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new LocalFileError("Yalnız kullanıcının ana klasöründeki dosyalar alınabilir.");
  }
  const why = forbiddenSegment(rel);
  if (why) throw new LocalFileError(`Bu yol okunamaz (${why}).`);
  const stat = await fs.stat(real);
  if (!stat.isFile()) throw new LocalFileError("Bu bir dosya değil.");
  if (stat.size === 0) throw new LocalFileError("Dosya boş.");
  if (stat.size > MAX_LOCAL_FILE_BYTES) {
    throw new LocalFileError(
      `Dosya çok büyük (${Math.round(stat.size / 1024 / 1024)} MB; sınır ${MAX_LOCAL_FILE_BYTES / 1024 / 1024} MB).`,
    );
  }
  return { real, size: stat.size };
}

/** Read a resolved file without following a link swapped in after the check. */
async function readLocalFile(real: string): Promise<Uint8Array> {
  const handle = await fs.open(real, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new LocalFileError("Bu bir dosya değil.");
    if (stat.size > MAX_LOCAL_FILE_BYTES) throw new LocalFileError("Dosya çok büyük.");
    const buf = Buffer.alloc(stat.size);
    const { bytesRead } = await handle.read(buf, 0, stat.size, 0);
    return new Uint8Array(buf.buffer, buf.byteOffset, bytesRead);
  } finally {
    await handle.close();
  }
}

const ascii = (b: Uint8Array, from: number, to: number) =>
  String.fromCharCode(...b.subarray(from, to));

/** The media type of a file from its bytes (pictures, mp4 / mov, mp3, m4a, aac, wav). */
export function sniffMedia(b: Uint8Array): string | null {
  const image = sniffImage(b, "");
  if (image) return image;
  if (b.length >= 12 && ascii(b, 4, 8) === "ftyp") {
    const brand = ascii(b, 8, 12);
    if (brand === "qt  ") return "video/quicktime";
    if (brand === "M4A " || brand === "M4B ") return "audio/mp4";
    // HEIC / AVIF pictures are ISO files too: not media Studio stores.
    if (/^(heic|heix|hevc|mif1|msf1|avif|avis)$/.test(brand)) return null;
    return "video/mp4";
  }
  if (b.length >= 12 && ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 12) === "WAVE") return "audio/wav";
  if (b.length >= 3 && ascii(b, 0, 3) === "ID3") return "audio/mpeg";
  if (b.length >= 2 && b[0] === 0xff && ((b[1] ?? 0) & 0xe0) === 0xe0) {
    // Frame sync: layer bits 00 are AAC's ADTS header, otherwise an MPEG audio frame.
    return (((b[1] ?? 0) >> 1) & 0x3) === 0 ? "audio/aac" : "audio/mpeg";
  }
  return null;
}

const KIND_LABEL: Record<string, string> = {
  image: "görsel",
  logo: "logo",
  video: "video",
  audio: "ses",
};

const ImportFileInput = z.object({
  path: z.string().min(1).max(4_096),
  kind: z.enum(["image", "logo", "video", "audio"]).optional(),
  brandId: z.string().trim().min(1).optional(),
  name: z.string().trim().max(80).optional(),
});

async function importMediaFromFile(env: ContentMediaToolEnv, args: unknown) {
  if (env.audience === "client") throw new Error("Bu araç müşteri sohbetinde kullanılamaz.");
  const input = ImportFileInput.parse(args);
  const { real } = await resolveLocalFile(input.path, env.homeDir ?? os.homedir());
  const brand = await env.brandFor(input.brandId);
  const bytes = await readLocalFile(real);
  const mime = sniffMedia(bytes);
  const rule: AssetMimeRule | undefined = mime ? assetMimeRule(mime) : undefined;
  if (!mime || !rule) {
    throw new LocalFileError(
      "Bu dosya desteklenen bir görsel, video ya da ses değil (png, jpeg, webp, gif, svg, mp4, mov, mp3, m4a, aac, wav).",
    );
  }
  const detected = rule.defaultKind;
  if (input.kind && !(rule.kinds as readonly string[]).includes(input.kind)) {
    throw new LocalFileError(
      `Dosya bir ${KIND_LABEL[input.kind] ?? input.kind} değil; içeriği ${KIND_LABEL[detected] ?? detected} (${mime}).`,
    );
  }
  if (bytes.byteLength > rule.maxBytes) {
    throw new LocalFileError(
      `Dosya çok büyük (${Math.round(bytes.byteLength / 1024 / 1024)} MB; bu tür için sınır ${Math.round(rule.maxBytes / 1024 / 1024)} MB).`,
    );
  }
  const kind: AssetKind = input.kind ?? detected;

  const sha = createHash("sha256").update(bytes).digest("hex");
  const tag = sha.slice(0, 16);
  const base = path.basename(real, path.extname(real));
  const stem = slugify(input.name || base).slice(0, 40) || KIND_LABEL[kind] || "dosya";
  const filename = `${stem}-${tag}${rule.ext}`;

  // The same file again: the one that is there (one file per picture, no copies).
  const existing = (
    await env.api.client.assets.list({ brandId: brand.id, q: tag, limit: 20 }, init(env))
  ).items.find((a: Asset) => !a.deletedAt && (a.originalFilename ?? "").includes(tag));
  if (existing) {
    return {
      data: {
        ok: true,
        assetId: existing.id,
        brandId: brand.id,
        kind: existing.kind,
        mimeType: existing.mimeType,
        existed: true,
      },
      summary: `${existing.originalFilename ?? existing.id} (zaten vardı)`,
    };
  }

  let width: number | undefined;
  let height: number | undefined;
  if (mime.startsWith("image/")) {
    try {
      const meta = await sharp(bytes).metadata();
      width = meta.width || undefined;
      height = meta.height || undefined;
    } catch {
      // Stored without dimensions; the analysis reads them later.
    }
  }
  const asset = await env.api.client.assets.upload(
    {
      brandId: brand.id,
      kind,
      source: "upload",
      ...(width ? { width } : {}),
      ...(height ? { height } : {}),
      file: new Blob([bytes.slice()], { type: mime }),
      filename,
    },
    init(env),
  );
  return {
    data: {
      ok: true,
      assetId: asset.id,
      brandId: brand.id,
      kind: asset.kind,
      mimeType: asset.mimeType,
      width: asset.width,
      height: asset.height,
      bytes: asset.bytes,
      existed: false,
    },
    summary: `${filename} → ${brand.name}`,
  };
}

// --- music ----------------------------------------------------------------------------------

const ListMusicInput = z.object({
  brandId: z.string().trim().min(1).optional(),
  scope: z.enum(["all", "brand", "global"]).default("all"),
});

function trackData(t: MusicTrack) {
  return {
    trackId: t.id,
    title: t.title,
    library: t.brandId ? "brand" : "global",
    moods: t.moods,
    tempo: t.tempo,
    bpm: t.bpm,
    durationSec: t.durationMs ? Math.round(t.durationMs / 1000) : null,
    origin: t.origin,
  };
}

async function listMusic(env: ContentMediaToolEnv, args: unknown) {
  const input = ListMusicInput.parse(args);
  const brand = input.scope === "global" ? null : await env.brandFor(input.brandId);
  const list = await env.api.client.music.list(
    { ...(brand ? { brandId: brand.id } : {}), scope: input.scope },
    init(env),
  );
  const tracks = list.items.slice(0, 100).map(trackData);
  return {
    data: { ok: true, generationEnabled: list.generationEnabled, tracks },
    summary: `${tracks.length} parça`,
  };
}

const UpdateMusicInput = z.object({
  trackId: Id,
  title: z.string().trim().min(1).max(120).optional(),
  moods: z.array(z.string().trim().min(1).max(40)).max(12).optional(),
  tempo: z.enum(["slow", "medium", "fast"]).optional(),
  license: z.string().trim().max(500).optional(),
});

async function updateMusicTrack(env: ContentMediaToolEnv, args: unknown) {
  const { trackId, ...patch } = UpdateMusicInput.parse(args);
  if (Object.values(patch).every((v) => v === undefined)) {
    throw new Error("Değiştirilecek bir şey yok (title, moods, tempo ya da license ver).");
  }
  const track = await env.api.client.music.update(trackId, patch, init(env));
  return { data: { ok: true, ...trackData(track) }, summary: quote(track.title) };
}

async function deleteMusicTrack(env: ContentMediaToolEnv, args: unknown) {
  const { trackId } = z.object({ trackId: Id }).parse(args);
  const track = await env.api.client.music.get(trackId, init(env));
  const denied = await ask(
    env,
    "Müzik kütüphaneden kaldırılsın mı?",
    `${quote(track.title)} ${track.brandId ? "markanın" : "genel"} kütüphaneden kaldırılacak; dosyası medya Silinenler'ine gider.`,
  );
  if (denied) return denied;
  await env.api.client.music.delete(trackId, init(env));
  return {
    data: { ok: true, trackId, deleted: true },
    summary: `${quote(track.title)} kaldırıldı`,
  };
}

const GenerateMusicInput = z.object({
  mood: z.string().trim().min(1).max(200),
  tempo: z.enum(["slow", "medium", "fast"]).default("medium"),
  durationSec: z.coerce
    .number()
    .int()
    .min(MUSIC_GENERATE_MIN_SEC)
    .max(MUSIC_GENERATE_MAX_SEC)
    .default(30),
  title: z.string().trim().max(120).optional(),
  scope: z.enum(["brand", "global"]).default("brand"),
  brandId: z.string().trim().min(1).optional(),
});

const TEMPO_TR = { slow: "yavaş", medium: "orta", fast: "hızlı" } as const;

/** The consent card's detail for a paid music track (ElevenLabs Music): the estimated cost. */
export function musicConsentDetail(input: {
  mood: string;
  tempo: "slow" | "medium" | "fast";
  durationSec: number;
  brandName: string;
  scope: "brand" | "global";
}): string {
  const usd = elevenLabsMusicCostUsd(ELEVENLABS_MUSIC_MODEL, input.durationSec);
  const cost =
    usd === null
      ? "tahmini tutar bilinmiyor"
      : `tahmini ≈ ${Math.max(usd, 0.001).toFixed(3).replace(".", ",")} $`;
  return [
    `Tarz: ${input.mood.slice(0, 200)} · tempo ${TEMPO_TR[input.tempo]} · ${input.durationSec} sn`,
    `Kütüphane: ${input.scope === "global" ? "genel" : input.brandName}`,
    `ElevenLabs Music (${ELEVENLABS_MUSIC_MODEL}), ücretli · ${cost}`,
    "İzin vermezsen üretim başlatılmaz.",
  ].join("\n");
}

async function generateMusic(env: ContentMediaToolEnv, args: unknown) {
  const input = GenerateMusicInput.parse(args);
  const brand = await env.brandFor(input.brandId);
  const list = await env.api.client.music.list({ brandId: brand.id, scope: "all" }, init(env));
  if (!list.generationEnabled) {
    return {
      data: {
        ok: false,
        reason: "generation_disabled",
        note: "Müzik üretimi kapalı. Süper admin Ayarlar → Yapay zekâ'dan açabilir (ElevenLabs, ücretli). Kullanıcıya söyle.",
      },
      summary: "Müzik üretimi kapalı",
    };
  }
  const denied = await ask(
    env,
    "Müzik üretilsin mi? (ücretli)",
    musicConsentDetail({ ...input, brandName: brand.name }),
  );
  if (denied) return denied;
  try {
    const job = await env.api.client.music.generate(
      {
        brandId: brand.id,
        scope: input.scope,
        mood: input.mood,
        tempo: input.tempo,
        durationSec: input.durationSec,
        ...(input.title ? { title: input.title } : {}),
      },
      init(env),
    );
    return {
      data: {
        ok: true,
        jobId: job.id,
        brandId: brand.id,
        next: "wait_jobs ile bekle; bitince list_music ile parçayı gör.",
      },
      summary: `${input.durationSec} sn müzik kuyrukta`,
    };
  } catch (error) {
    const refused = refusedBy(error);
    if (refused) return { data: refused, summary: "Üretim başlatılamadı" };
    throw error;
  }
}

// --- dispatch -------------------------------------------------------------------------------

const RUNNERS: Record<
  string,
  (env: ContentMediaToolEnv, args: unknown) => Promise<ContentMediaToolResult>
> = {
  delete_post: deletePost,
  restore_post: restorePost,
  duplicate_post: duplicatePost,
  list_trash: listTrash,
  list_post_versions: listPostVersions,
  restore_post_version: restorePostVersion,
  run_content_checks: runContentChecks,
  get_content_checks: getContentChecks,
  client_share_status: clientShareStatus,
  share_with_client: shareWithClient,
  withdraw_client_share: withdrawClientShare,
  record_verbal_approval: recordVerbalApproval,
  save_as_template: saveAsTemplate,
  update_template: updateTemplate,
  delete_template: deleteTemplate,
  delete_media: deleteMedia,
  restore_media: restoreMedia,
  import_media_from_file: importMediaFromFile,
  list_music: listMusic,
  update_music_track: updateMusicTrack,
  delete_music_track: deleteMusicTrack,
  generate_music: generateMusic,
};

/** Runs one of `CONTENT_MEDIA_TOOLS` (the executor wraps it in the chat step). */
export async function runContentMediaTool(
  env: ContentMediaToolEnv,
  name: string,
  args: unknown,
): Promise<ContentMediaToolResult> {
  const run = RUNNERS[name];
  if (!run) throw new Error(`Bilinmeyen araç: ${name}`);
  if (env.audience === "client") throw new Error("Bu araç yalnızca sahibin sohbetinde var.");
  return run(env, args);
}
