/**
 * Instagram history import (Faz I1–I2; contract: instagram-import.ts). The API's side:
 *
 * - queueing `instagram.import_history` (after an Instagram account is connected, and from
 *   "Geçmiş paylaşımları çek"), at most one waiting or running per account;
 * - what the worker needs (the account with its token, which media are already in Studio and
 *   which files an interrupted import already uploaded);
 * - writing one Instagram media as a Studio post in one batch: the ledger row
 *   (`instagram_imports`, keyed by account + media id), the post (`published`, the caption), a
 *   `manual_edit` version whose slides are the pictures (each slide's render is the picture
 *   itself), the published schedule with the media id / permalink / original time, its publish
 *   log and its statistics row — so the post is recorded exactly like one Studio published, and
 *   the statistics and comment syncs read it (I2);
 * - the account's import status for Ayarlar → Hesaplar and the manager.
 */
import {
  computeContentHash,
  INSTAGRAM_IMPORT_JOB_TYPE,
  type InstagramImportOutput,
  type InstagramImportReason,
  type InstagramImportStatus,
  instagramContentType,
  instagramImportSlideHtml,
  instagramImportSlideLayout,
  instagramImportTitle,
  type JobStatus,
  parseInstagramImportFilename,
  SLIDE_LIMITS,
  type WorkerInstagramImportContext,
  type WorkerInstagramImportItem,
  type WorkerInstagramImportItemResult,
  type WorkerInstagramImportKnown,
} from "@studio/contract";
import { and, count, desc, eq, inArray, isNull, like, max } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { createDb, type Db } from "../db/client.ts";
import {
  assets,
  contents,
  contentVersionSlides,
  contentVersions,
  instagramImports,
  jobs,
  publishLogs,
  schedules,
  socialAccounts,
  socialAccountTokens,
} from "../db/schema.ts";
import { createJob } from "../routes/jobs.ts";
import { readAccountToken } from "../routes/social-accounts.ts";
import { badRequest, conflict, notFound } from "./errors.ts";
import { newId } from "./ids.ts";
import { insightRowFor } from "./insights.ts";
import type { VaultEnv } from "./token-vault.ts";

type Batch = [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]];
type AccountRow = typeof socialAccounts.$inferSelect;

/** Attempts of an import job: a Mac or worker restart hands it back; it resumes each time. */
const IMPORT_MAX_ATTEMPTS = 5;

export async function requireInstagramAccount(db: Db, id: string): Promise<AccountRow> {
  const row = await db.query.socialAccounts.findFirst({ where: eq(socialAccounts.id, id) });
  if (!row) throw notFound("social account", id);
  if (row.platform !== "instagram") {
    throw conflict("Geçmiş paylaşımlar yalnızca Instagram hesaplarından çekilebilir.");
  }
  if (row.status === "disabled") {
    throw conflict("Hesabın bağlantısı kesilmiş; önce yeniden bağlayın.");
  }
  if (!row.externalId) throw conflict("Hesabın Instagram kimliği yok; hesabı yeniden bağlayın.");
  return row;
}

/** The account's import jobs, newest first (the brand's jobs of the type, by payload). */
async function importJobsOf(db: Db, account: Pick<AccountRow, "id" | "brandId">, limit = 50) {
  const rows = await db
    .select()
    .from(jobs)
    .where(and(eq(jobs.type, INSTAGRAM_IMPORT_JOB_TYPE), eq(jobs.brandId, account.brandId)))
    .orderBy(desc(jobs.id))
    .limit(limit);
  return rows.filter(
    (j) => (j.payload as { socialAccountId?: unknown }).socialAccountId === account.id,
  );
}

/**
 * Queue the account's history import, or return the one already waiting / running. Throws for
 * an account that cannot be imported (not Instagram, disconnected).
 */
export async function queueInstagramImport(
  env: Env,
  accountId: string,
  reason: InstagramImportReason,
): Promise<{ jobId: string; created: boolean }> {
  const db = createDb(env.DB);
  const account = await requireInstagramAccount(db, accountId);
  const active = (await importJobsOf(db, account)).find(
    (j) => j.status === "queued" || j.status === "running",
  );
  if (active) return { jobId: active.id, created: false };
  const job = await createJob(
    env,
    {
      type: INSTAGRAM_IMPORT_JOB_TYPE,
      brandId: account.brandId,
      payload: { socialAccountId: account.id, reason },
      priority: 0,
      maxAttempts: IMPORT_MAX_ATTEMPTS,
    },
    { allowInternal: true },
  );
  return { jobId: job.id, created: true };
}

/**
 * Right after an Instagram account was connected (Meta login, a token put): bring its past posts
 * in. Never fails the connect: a problem is logged and the owner can start it from Ayarlar.
 */
export async function queueImportAfterConnect(
  env: Env,
  account: { id: string; platform: string },
): Promise<string | null> {
  if (account.platform !== "instagram") return null;
  try {
    return (await queueInstagramImport(env, account.id, "connect")).jobId;
  } catch (error) {
    console.warn(`api: could not queue the Instagram history import of ${account.id}`, error);
    return null;
  }
}

export async function instagramImportStatus(
  db: Db,
  accountId: string,
): Promise<InstagramImportStatus> {
  const account = await db.query.socialAccounts.findFirst({
    where: eq(socialAccounts.id, accountId),
  });
  if (!account) throw notFound("social account", accountId);
  const [ledger] = await db
    .select({ n: count(), last: max(instagramImports.createdAt) })
    .from(instagramImports)
    .where(eq(instagramImports.socialAccountId, accountId));
  const [job] = await importJobsOf(db, account, 50);
  const output = (job?.status === "succeeded" ? job.output : null) as InstagramImportOutput | null;
  const lastRaw = ledger?.last as Date | number | null | undefined;
  const last = lastRaw == null ? null : lastRaw instanceof Date ? lastRaw : new Date(lastRaw);
  return {
    socialAccountId: accountId,
    importedCount: ledger?.n ?? 0,
    lastImportedAt: last ? last.toISOString() : null,
    jobId: job?.id ?? null,
    jobStatus: (job?.status as JobStatus | undefined) ?? null,
    progress:
      job && (job.status === "running" || job.status === "queued") ? (job.progress ?? 0) : null,
    message: !job
      ? null
      : job.status === "succeeded"
        ? (output?.summary ?? "Geçmiş paylaşımlar çekildi.")
        : job.status === "failed"
          ? (job.error ?? "Geçmiş paylaşımlar çekilemedi.")
          : job.status === "cancelled"
            ? "Durduruldu."
            : (job.progressMessage ??
              (job.status === "queued" ? "Sırada bekliyor" : "Geçmiş paylaşımlar çekiliyor")),
    output: output && typeof output.summary === "string" ? output : null,
  };
}

// --- the worker's side ----------------------------------------------------------------------------

export async function workerImportContext(
  db: Db,
  env: VaultEnv,
  accountId: string,
): Promise<WorkerInstagramImportContext> {
  const account = await requireInstagramAccount(db, accountId);
  const token = await db.query.socialAccountTokens.findFirst({
    where: eq(socialAccountTokens.socialAccountId, accountId),
  });
  let accessToken: string | null = null;
  if (token) {
    try {
      accessToken = await readAccountToken(db, env, token);
    } catch {
      accessToken = null;
    }
  }
  return {
    socialAccountId: account.id,
    brandId: account.brandId,
    igUserId: account.externalId ?? "",
    handle: account.handle,
    accessToken,
  };
}

/** Which of these media are in Studio already, and files an earlier run uploaded for the rest. */
export async function knownMedia(
  db: Db,
  accountId: string,
  mediaIds: readonly string[],
): Promise<WorkerInstagramImportKnown> {
  const account = await requireInstagramAccount(db, accountId);
  const ids = [...new Set(mediaIds)];
  const imported = await db
    .select({ id: instagramImports.mediaId })
    .from(instagramImports)
    .where(
      and(eq(instagramImports.socialAccountId, accountId), inArray(instagramImports.mediaId, ids)),
    );
  // Posts Studio published itself on this account carry the same media id.
  const published = await db
    .select({ id: schedules.externalPostId })
    .from(schedules)
    .where(and(eq(schedules.socialAccountId, accountId), inArray(schedules.externalPostId, ids)));
  const known = new Set<string>([
    ...imported.map((r) => r.id),
    ...published.map((r) => r.id).filter((v): v is string => !!v),
  ]);
  const wanted = new Set(ids.filter((id) => !known.has(id)));
  const uploaded: WorkerInstagramImportKnown["uploaded"] = [];
  if (wanted.size) {
    const files = await db
      .select({ id: assets.id, name: assets.originalFilename })
      .from(assets)
      .where(
        and(
          eq(assets.brandId, account.brandId),
          isNull(assets.deletedAt),
          like(assets.originalFilename, "instagram-%"),
        ),
      )
      .orderBy(desc(assets.id));
    const seen = new Set<string>();
    for (const f of files) {
      const parsed = f.name ? parseInstagramImportFilename(f.name) : null;
      if (!parsed || !wanted.has(parsed.mediaId) || !f.name || seen.has(f.name)) continue;
      seen.add(f.name);
      uploaded.push({ filename: f.name, assetId: f.id });
    }
  }
  return { known: [...known], uploaded };
}

const isUniqueViolation = (error: unknown) =>
  /UNIQUE constraint failed|PRIMARYKEY|PRIMARY KEY constraint/i.test(
    `${(error as Error)?.message ?? ""} ${String((error as { cause?: unknown })?.cause ?? "")}`,
  );

/** Write one Instagram media as a published Studio post (or say it is already there). */
export async function commitImportedMedia(
  db: Db,
  accountId: string,
  item: WorkerInstagramImportItem,
  now: Date,
): Promise<WorkerInstagramImportItemResult> {
  const account = await requireInstagramAccount(db, accountId);
  const duplicate = { status: "duplicate", contentId: null, scheduleId: null } as const;
  const known = await knownMedia(db, accountId, [item.mediaId]);
  if (known.known.includes(item.mediaId)) return duplicate;

  // Every file must be one of the brand's.
  const fileIds = [
    ...new Set(
      item.slides.flatMap((s) => [s.imageAssetId, ...(s.videoAssetId ? [s.videoAssetId] : [])]),
    ),
  ];
  const found = await db
    .select({ id: assets.id, brandId: assets.brandId, mime: assets.mimeType })
    .from(assets)
    .where(inArray(assets.id, fileIds));
  for (const id of fileIds) {
    const asset = found.find((a) => a.id === id);
    if (!asset) throw notFound("asset", id);
    if (asset.brandId !== account.brandId) {
      throw badRequest(`asset ${id} belongs to another brand`, [
        { path: "slides", message: "assets must belong to the account's brand" },
      ]);
    }
  }

  const type = instagramContentType(item.mediaType, item.productType, item.slides.length);
  const slides = item.slides.slice(0, SLIDE_LIMITS[type].max);
  const postedAt = new Date(item.timestamp);
  const caption = item.caption;
  const handle = account.handle.startsWith("@") ? account.handle : `@${account.handle}`;
  const title = instagramImportTitle(caption, item.timestamp);
  const stored = slides.map((s) => {
    const reel = type === "reel" || (type === "story" && !!s.videoAssetId);
    return {
      html: instagramImportSlideHtml({
        mediaId: item.mediaId,
        imageAssetId: s.imageAssetId,
        width: s.width,
        height: s.height,
        reel,
        videoAssetId: s.videoAssetId ?? null,
        durationMs: s.durationMs ?? null,
        alt: title,
      }),
      width: s.width,
      height: s.height,
      renderedAssetId: s.imageAssetId,
      layers: instagramImportSlideLayout(s.width, s.height, reel),
    };
  });
  const contentHash = await computeContentHash(stored);
  const day = postedAt.toLocaleDateString("tr-TR", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "Europe/Istanbul",
  });
  const note = [`Instagram'dan çekildi (${handle}, ${day}).`, item.note?.trim()]
    .filter(Boolean)
    .join(" ")
    .slice(0, 2_000);

  const contentId = newId();
  const versionId = newId();
  const scheduleId = newId();
  const stmts: BatchItem<"sqlite">[] = [
    db.insert(contents).values({
      id: contentId,
      brandId: account.brandId,
      type,
      title,
      brief: `Instagram'dan çekilen geçmiş paylaşım (${handle})${item.permalink ? `: ${item.permalink}` : "."}`,
      status: "published",
      targetPlatforms: ["instagram"],
      caption,
      createdAt: now,
      updatedAt: now,
    }),
    db.insert(contentVersions).values({
      id: versionId,
      contentId,
      version: 1,
      origin: "manual_edit",
      contentHash,
      slideCount: stored.length,
      note,
      jobId: null,
      createdAt: now,
      updatedAt: now,
    }),
    // One statement per slide: D1 caps bound parameters per query at 100.
    ...stored.map((slide, position) =>
      db.insert(contentVersionSlides).values({
        versionId,
        position,
        html: slide.html,
        width: slide.width,
        height: slide.height,
        renderedAssetId: slide.renderedAssetId,
        layers: slide.layers,
      }),
    ),
    // Published as it is: the version is the approved one, like a post Studio published.
    db
      .update(contents)
      .set({
        currentVersionId: versionId,
        approvedVersionId: versionId,
        approvedHash: contentHash,
        approvedAt: postedAt,
      })
      .where(eq(contents.id, contentId)),
    db.insert(schedules).values({
      id: scheduleId,
      contentId,
      brandId: account.brandId,
      platform: "instagram",
      socialAccountId: account.id,
      versionId,
      contentHash,
      scheduledAt: postedAt,
      status: "published",
      permalink: item.permalink,
      delivery: null,
      externalPostId: item.mediaId,
      publishedAt: postedAt,
      createdAt: now,
      updatedAt: now,
    }),
    db.insert(publishLogs).values({
      id: newId(),
      scheduleId,
      attempt: 1,
      status: "succeeded",
      externalPostId: item.mediaId,
      permalink: item.permalink,
      error: null,
      startedAt: postedAt,
      finishedAt: postedAt,
      createdAt: now,
    }),
    // I2: statistics like any published post; a past post is read once now (then daily within
    // 90 days of posting), not ahead of fresh posts' due reads.
    insightRowFor(db, {
      scheduleId,
      brandId: account.brandId,
      contentId,
      socialAccountId: account.id,
      platform: "instagram",
      externalPostId: item.mediaId,
      publishedAt: postedAt,
      now,
      notBefore: now,
    }),
    // The ledger (after the rows it points to): its primary key makes a concurrent second write
    // of the same media fail the whole batch, so nothing is half-written.
    db.insert(instagramImports).values({
      socialAccountId: account.id,
      mediaId: item.mediaId,
      brandId: account.brandId,
      contentId,
      scheduleId,
      mediaType: item.mediaType,
      productType: item.productType,
      permalink: item.permalink,
      postedAt,
      assetIds: fileIds,
      jobId: item.jobId ?? null,
      createdAt: now,
    }),
  ];
  try {
    await db.batch(stmts as Batch);
  } catch (error) {
    if (isUniqueViolation(error)) return duplicate;
    throw error;
  }
  return { status: "imported", contentId, scheduleId };
}
