/**
 * Platform rules before scheduling (P3).
 *
 * Builds the request the worker will build at publish time (same publish kind,
 * same media order) from what the API knows — slide sizes, rendered asset
 * metadata, the caption, Reels metadata in the slide — and runs the publishers'
 * `validateRequest`. Instagram images are always sent as JPEG (the worker converts),
 * so their mime type is not held against the content here.
 */
import {
  type PreflightIssue,
  PUBLIC_URL_PUBLISH_KINDS,
  type PublishDetails,
  type PublishingMode,
  type PublishKindName,
  publishDetailIssues,
  type SchedulePreflightTarget,
  selectPublishKind,
} from "@studio/contract";
import {
  charCount,
  FACEBOOK_LIMITS,
  INSTAGRAM_LIMITS,
  LINKEDIN_LIMITS,
  toLittleText,
  validateRequest,
} from "@studio/publishers";
import { and, eq, gt, inArray, lt, ne } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import {
  assets,
  contents,
  schedules,
  type socialAccounts,
  type socialAccountTokens,
} from "../db/schema.ts";

type AccountRow = typeof socialAccounts.$inferSelect;
type TokenRow = typeof socialAccountTokens.$inferSelect;

export interface PreflightSlide {
  html: string;
  width: number;
  height: number;
  renderedAssetId: string | null;
}

export interface PreflightContent {
  type: "post" | "carousel" | "story" | "reel";
  title: string;
  caption: string | null;
  slides: PreflightSlide[];
  /** N13: first comment, location, tags … (checked per platform). */
  publishDetails?: PublishDetails | null;
}

const FAKE_ORIGIN = "https://media.studio.invalid";

function attr(html: string, name: string): string | null {
  const m = new RegExp(`${name}="([^"]+)"`, "i").exec(html);
  return m?.[1] ?? null;
}

interface AssetMeta {
  mimeType: string;
  bytes: number;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  deletedAt: Date | null;
}

async function loadAssetMeta(db: Db, ids: string[]): Promise<Map<string, AssetMeta>> {
  const unique = [...new Set(ids.filter(Boolean))];
  if (unique.length === 0) return new Map();
  const rows = await db
    .select({
      id: assets.id,
      mimeType: assets.mimeType,
      bytes: assets.bytes,
      width: assets.width,
      height: assets.height,
      durationMs: assets.durationMs,
      deletedAt: assets.deletedAt,
    })
    .from(assets)
    .where(inArray(assets.id, unique));
  return new Map(rows.map((r) => [r.id, r]));
}

function buildRequest(
  kind: PublishKindName,
  content: PreflightContent,
  externalId: string,
  meta: Map<string, AssetMeta>,
): unknown {
  const caption = content.caption?.trim() || undefined;
  const isInstagram = kind.startsWith("instagram.");
  const image = (slide: PreflightSlide, i: number) => {
    const m = slide.renderedAssetId ? meta.get(slide.renderedAssetId) : undefined;
    // The worker sends Instagram slides as JPEG (converting PNG), other platforms as rendered.
    const mimeType = isInstagram ? "image/jpeg" : (m?.mimeType ?? "image/jpeg");
    // A render larger than its slide (the post editor's 2x canvas renders) is published at the
    // slide's size (worker publish/handler.ts): its bytes are about the area's share of them.
    const larger =
      !!m?.width &&
      !!m.height &&
      m.width > slide.width &&
      Math.abs(m.width * slide.height - m.height * slide.width) <= Math.max(m.width, m.height);
    const share =
      larger && m?.width && m.height ? (slide.width * slide.height) / (m.width * m.height) : 1;
    return {
      kind: "image" as const,
      url: `${FAKE_ORIGIN}/slide-${i + 1}.${mimeType === "image/png" ? "png" : "jpg"}`,
      mimeType,
      width: larger ? slide.width : (m?.width ?? slide.width),
      height: larger ? slide.height : (m?.height ?? slide.height),
      ...(m && !(isInstagram && m.mimeType !== "image/jpeg")
        ? { bytes: Math.max(1, Math.round(m.bytes * share)) }
        : {}),
    };
  };
  const video = () => {
    const html = content.slides[0]?.html ?? "";
    const videoId = attr(html, "data-video-asset-id");
    const m = videoId ? meta.get(videoId) : undefined;
    const durationRaw = attr(html, "data-duration-ms");
    const durationMs =
      m?.durationMs ?? (durationRaw && /^\d+$/.test(durationRaw) ? Number(durationRaw) : undefined);
    return {
      kind: "video" as const,
      source: { type: "url" as const, url: `${FAKE_ORIGIN}/reel.mp4` },
      mimeType: m?.mimeType ?? "video/mp4",
      width: m?.width ?? 1080,
      height: m?.height ?? 1920,
      ...(m ? { bytes: m.bytes } : {}),
      ...(durationMs ? { durationMs } : {}),
      frameRate: 30,
    };
  };
  const images = content.slides.map(image);
  const first =
    images[0] ?? image({ html: "", width: 1080, height: 1350, renderedAssetId: null }, 0);
  const authorUrn = /^urn:li:/.test(externalId) ? externalId : `urn:li:person:${externalId || "x"}`;
  switch (kind) {
    case "instagram.image":
      return { kind, igUserId: externalId, image: first, ...(caption ? { caption } : {}) };
    case "instagram.carousel":
      return { kind, igUserId: externalId, items: images, ...(caption ? { caption } : {}) };
    case "instagram.story":
      return { kind, igUserId: externalId, media: first };
    case "instagram.reel": {
      const cover =
        content.publishDetails?.reelCover?.kind === "image"
          ? content.publishDetails.reelCover
          : null;
      const coverMeta = cover ? meta.get(cover.assetId) : undefined;
      return {
        kind,
        igUserId: externalId,
        video: video(),
        ...(caption ? { caption } : {}),
        ...(cover && coverMeta && !coverMeta.deletedAt
          ? {
              coverUrl: `${FAKE_ORIGIN}/cover.jpg`,
              coverMimeType: coverMeta.mimeType,
              coverBytes: coverMeta.bytes,
            }
          : {}),
      };
    }
    case "facebook.photo":
      return { kind, pageId: externalId, image: first, ...(caption ? { caption } : {}) };
    case "facebook.multi_photo":
      return { kind, pageId: externalId, images, ...(caption ? { message: caption } : {}) };
    case "facebook.story":
      return { kind, pageId: externalId, media: first };
    case "facebook.video":
    case "facebook.reel":
      return {
        kind,
        pageId: externalId,
        video: video(),
        title: content.title || "Gönderi",
        ...(caption ? { description: caption } : {}),
      };
    case "linkedin.text":
      return { kind, authorUrn, commentary: caption ?? content.title };
    case "linkedin.image":
      return { kind, authorUrn, image: first, ...(caption ? { commentary: caption } : {}) };
    case "linkedin.multi_image":
      return { kind, authorUrn, images, ...(caption ? { commentary: caption } : {}) };
    case "linkedin.document":
      return {
        kind,
        authorUrn,
        document: {
          kind: "document",
          source: { type: "url", url: `${FAKE_ORIGIN}/carousel.pdf` },
          mimeType: "application/pdf",
          title: content.title || "Belge",
        },
        title: content.title || "Belge",
        ...(caption ? { commentary: caption } : {}),
      };
    case "linkedin.video":
      return {
        kind,
        authorUrn,
        video: video(),
        title: content.title || "Video",
        ...(caption ? { commentary: caption } : {}),
      };
  }
}

/** Warnings that only exist because the API does not have the final file. */
const NOISE = new Set(["METADATA_MISSING", "IMAGE_WILL_BE_RESCALED"]);

const DAY_MS = 24 * 3600_000;

/**
 * The most items any 24-hour window containing `at` would hold with one more item at `at`,
 * given the other items' times. Facebook counts Reels per Page in a rolling 24 hours.
 */
export function busiestDayWith(times: readonly number[], at: number): number {
  const near = times.filter((t) => t > at - DAY_MS && t < at + DAY_MS).sort((a, b) => a - b);
  // A window [w, w + 24h) holds `at` when w is in (at - 24h, at]; the fullest one starts at an item.
  const starts = [...near.filter((t) => t <= at), at];
  let best = 0;
  for (const w of starts) {
    const count = near.filter((t) => t >= w && t < w + DAY_MS).length;
    best = Math.max(best, count + 1);
  }
  return best;
}

/** Times of the Page's Facebook Reels around `at` that are planned, publishing or published. */
async function facebookReelTimes(
  db: Db,
  socialAccountId: string,
  at: number,
  excludeScheduleId?: string,
): Promise<number[]> {
  const rows = await db
    .select({ scheduledAt: schedules.scheduledAt })
    .from(schedules)
    .innerJoin(contents, eq(schedules.contentId, contents.id))
    .where(
      and(
        eq(schedules.socialAccountId, socialAccountId),
        eq(schedules.platform, "facebook"),
        eq(contents.type, "reel"),
        inArray(schedules.status, ["pending", "publishing", "published"]),
        gt(schedules.scheduledAt, new Date(at - DAY_MS)),
        lt(schedules.scheduledAt, new Date(at + DAY_MS)),
        excludeScheduleId ? ne(schedules.id, excludeScheduleId) : undefined,
      ),
    );
  // A failed schedule does not count: a retry reuses it.
  return rows.map((r) => r.scheduledAt.getTime());
}

export async function preflightTargets(args: {
  db: Db;
  content: PreflightContent;
  accounts: { account: AccountRow; token: TokenRow | null }[];
  mode: PublishingMode;
  allowPrivateMedia: boolean;
  now?: number;
  /** Planned publish time (per-day limits); default `now`. */
  scheduledAt?: number;
  /** Existing schedule being moved (`PATCH /api/schedules/{id}`), excluded from per-day count. */
  excludeScheduleId?: string;
}): Promise<SchedulePreflightTarget[]> {
  const now = args.now ?? Date.now();
  const at = args.scheduledAt ?? now;
  const ids: string[] = [];
  for (const s of args.content.slides) {
    if (s.renderedAssetId) ids.push(s.renderedAssetId);
  }
  const videoId = attr(args.content.slides[0]?.html ?? "", "data-video-asset-id");
  if (videoId) ids.push(videoId);
  const coverAssetId =
    args.content.publishDetails?.reelCover?.kind === "image"
      ? args.content.publishDetails.reelCover.assetId
      : null;
  if (coverAssetId) ids.push(coverAssetId);
  const meta = await loadAssetMeta(args.db, ids);

  const reelTimes = new Map<string, number[]>();
  for (const { account } of args.accounts) {
    if (
      selectPublishKind(account.platform, args.content.type, args.content.slides.length) !==
      "facebook.reel"
    )
      continue;
    reelTimes.set(
      account.id,
      await facebookReelTimes(args.db, account.id, at, args.excludeScheduleId),
    );
  }

  return args.accounts.map(({ account, token }) => {
    const kind = selectPublishKind(account.platform, args.content.type, args.content.slides.length);
    const errors: PreflightIssue[] = [];
    const warnings: PreflightIssue[] = [];

    const report = validateRequest(
      buildRequest(kind, args.content, account.externalId ?? "0", meta),
    );
    for (const issue of report.errors) {
      // The synthetic request has placeholder ids/URLs; schema problems there are ours, not the owner's.
      if (issue.code === "SCHEMA_INVALID" && /igUserId|pageId|authorUrn|url/.test(issue.path))
        continue;
      errors.push({ code: issue.code, path: issue.path, message: issue.message });
    }
    for (const issue of report.warnings) {
      if (NOISE.has(issue.code)) continue;
      warnings.push({ code: issue.code, path: issue.path, message: issue.message });
    }

    if (kind.startsWith("linkedin.")) {
      const linkedinText =
        kind === "linkedin.text"
          ? args.content.caption?.trim() || args.content.title
          : args.content.caption?.trim();
      if (linkedinText) {
        const len = Math.max(charCount(linkedinText), charCount(toLittleText(linkedinText)));
        if (
          len > LINKEDIN_LIMITS.commentary.maxChars &&
          !errors.some((e) => e.code === "CAPTION_TOO_LONG")
        ) {
          errors.push({
            code: "CAPTION_TOO_LONG",
            path: "commentary",
            message: `Açıklama en fazla ${LINKEDIN_LIMITS.commentary.maxChars.toLocaleString("tr-TR")} karakter olabilir (LinkedIn formatında ${len.toLocaleString("tr-TR")}).`,
          });
        }
      }
    }

    // N13: what the publish details ask for on this platform.
    const details = args.content.publishDetails ?? null;
    const detailIssues = publishDetailIssues(details, kind, args.content.slides.length, {
      videoDurationMs: videoId ? (meta.get(videoId)?.durationMs ?? null) : null,
    });
    errors.push(...detailIssues.errors);
    warnings.push(...detailIssues.warnings);
    if (kind === "instagram.reel" && details?.reelCover?.kind === "image") {
      const coverMeta = meta.get(details.reelCover.assetId);
      if (!coverMeta || coverMeta.deletedAt !== null) {
        errors.push({
          code: "COVER_MISSING",
          path: "publishDetails.reelCover.assetId",
          message: "Reels kapak görseli bulunamadı ya da silinmiş.",
        });
      } else {
        if (
          !(INSTAGRAM_LIMITS.cover.mimeTypes as readonly string[]).includes(coverMeta.mimeType) &&
          !errors.some((e) => e.code === "COVER_FORMAT_UNSUPPORTED")
        ) {
          errors.push({
            code: "COVER_FORMAT_UNSUPPORTED",
            path: "publishDetails.reelCover.assetId",
            message: "Reels kapak görseli JPEG olmalı.",
          });
        }
        if (
          coverMeta.bytes > INSTAGRAM_LIMITS.cover.maxBytes &&
          !errors.some((e) => e.code === "IMAGE_TOO_LARGE" && e.path.startsWith("cover"))
        ) {
          errors.push({
            code: "IMAGE_TOO_LARGE",
            path: "publishDetails.reelCover.assetId",
            message: "Reels kapak görseli en fazla 8 MB olabilir.",
          });
        }
      }
    }
    if (
      args.mode === "local" &&
      kind === "instagram.reel" &&
      details?.reelCover?.kind === "image"
    ) {
      warnings.push({
        code: "REEL_COVER_NEEDS_CLOUD",
        path: "publishDetails.reelCover",
        message:
          "Kapak görselini Instagram herkese açık bir adresten indirir; Mac'ten yayında videonun ilk karesi kullanılacak. Kapak görseli için bulut yayıncıyı kurun ya da videodan bir kare seçin.",
      });
    }

    if (
      args.mode === "local" &&
      !args.allowPrivateMedia &&
      PUBLIC_URL_PUBLISH_KINDS.includes(kind)
    ) {
      errors.push({
        code: "LOCAL_MEDIA_NOT_PUBLIC",
        path: "",
        message:
          `${account.platform === "instagram" ? "Instagram" : "Facebook"} görseli herkese açık bir adresten indirir; ` +
          "bu Mac'in adresine dışarıdan ulaşılamaz. Bu yayın için Ayarlar → Yayın'da bulut yayıncıyı kurun.",
      });
    }

    const reels = reelTimes.get(account.id);
    if (reels && busiestDayWith(reels, at) > FACEBOOK_LIMITS.reel.maxPerDay) {
      errors.push({
        code: "FB_REELS_DAILY_LIMIT",
        path: "",
        message:
          `Facebook bir sayfada 24 saat içinde en fazla ${FACEBOOK_LIMITS.reel.maxPerDay} Reels yayınlatır; ` +
          "bu sayfada o saatlere yakın zaten bu kadar Reels var. Başka bir gün ya da saat seçin.",
      });
    }

    if (account.status === "disabled") {
      errors.push({
        code: "ACCOUNT_DISABLED",
        path: "",
        message: "Bu hesabın bağlantısı kesilmiş.",
      });
    } else if (!token || account.status === "needs_reauth" || token.health === "invalid") {
      warnings.push({
        code: "ACCOUNT_NEEDS_REAUTH",
        path: "",
        message:
          "Hesabın erişim anahtarı yok ya da geçersiz; yayından önce hesabı yeniden bağlayın.",
      });
    } else if (token.expiresAt && token.expiresAt.getTime() <= at) {
      // Measured against the publish time, not today: a token that is valid now but runs out
      // before the post goes out would fail it then (the cloud publisher holds a copy of it).
      errors.push({
        code: "TOKEN_EXPIRES_BEFORE_PUBLISH",
        path: "",
        message:
          "Hesabın erişim anahtarı paylaşım saatinden önce doluyor; zamanlamadan önce hesabı yeniden bağlayın.",
      });
    } else if (token.expiresAt && token.expiresAt.getTime() - at < 7 * 24 * 3600_000) {
      warnings.push({
        code: "TOKEN_EXPIRING",
        path: "",
        message:
          "Hesabın erişim anahtarı paylaşım saatinden kısa süre sonra doluyor; yeniden bağlamanız önerilir.",
      });
    }

    return {
      socialAccountId: account.id,
      platform: account.platform,
      handle: account.handle,
      kind,
      ok: errors.length === 0,
      errors,
      warnings,
    };
  });
}
