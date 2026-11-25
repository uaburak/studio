import {
  type BrandSeriesProfile,
  DEFAULT_SERIES_SETTINGS,
  SeriesProfileData,
  type SeriesProfilePayload,
  SeriesSettings,
  seriesSlot,
} from "@studio/contract";
import { and, eq } from "drizzle-orm";
import { createDb, type Db } from "../db/client.ts";
import { brandSeriesProfiles, jobs } from "../db/schema.ts";
import { createJob } from "../routes/jobs.ts";
import { newId } from "./ids.ts";

/*
 * The brand's series profile (Faz S, docs/PLAN-2026-11-25-seri-instagram.md): the worker's
 * computed profile and the owner's settings, stored apart; `next` (where the next undated post
 * falls and what it expects) is computed on every read so it always follows the settings.
 */

/** Job types whose success changes a brand's series (imports bring posts: canvas, Instagram history). */
export const SERIES_TRIGGER_JOB_TYPES: readonly string[] = [
  "canvas.import",
  "instagram.import_history",
];

function parseProfile(value: unknown): SeriesProfileData | null {
  const r = SeriesProfileData.safeParse(value);
  return r.success ? r.data : null;
}

function parseSettings(value: unknown): SeriesSettings {
  const r = SeriesSettings.safeParse(value ?? {});
  return r.success ? r.data : { ...DEFAULT_SERIES_SETTINGS };
}

export async function loadSeriesProfile(db: Db, brandId: string): Promise<BrandSeriesProfile> {
  const row = await db.query.brandSeriesProfiles.findFirst({
    where: eq(brandSeriesProfiles.brandId, brandId),
  });
  const profile = parseProfile(row?.profile);
  const settings = parseSettings(row?.settings);
  return {
    brandId,
    profile,
    settings,
    next: profile ? seriesSlot(profile, { type: "post" }, settings) : null,
    updatedAt: row ? row.updatedAt.toISOString() : null,
  };
}

export async function saveSeriesProfile(
  db: Db,
  brandId: string,
  profile: SeriesProfileData,
): Promise<BrandSeriesProfile> {
  const now = new Date();
  const values = { profile, computedAt: now, updatedAt: now };
  await db
    .insert(brandSeriesProfiles)
    .values({ brandId, ...values })
    .onConflictDoUpdate({ target: brandSeriesProfiles.brandId, set: values });
  return loadSeriesProfile(db, brandId);
}

export async function saveSeriesSettings(
  db: Db,
  brandId: string,
  settings: SeriesSettings,
): Promise<BrandSeriesProfile> {
  const now = new Date();
  const values = {
    settings: {
      disabledFamilies: [...new Set(settings.disabledFamilies)],
      rhythm: settings.rhythm,
      customGrounds: settings.customGrounds,
    },
    updatedAt: now,
  };
  await db
    .insert(brandSeriesProfiles)
    .values({ brandId, ...values })
    .onConflictDoUpdate({ target: brandSeriesProfiles.brandId, set: values });
  return loadSeriesProfile(db, brandId);
}

async function waitingJob(db: Db, brandId: string): Promise<string | null> {
  const waiting = await db
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      and(
        eq(jobs.type, "brand.series_profile"),
        eq(jobs.status, "queued"),
        eq(jobs.brandId, brandId),
      ),
    )
    .limit(1);
  return waiting[0]?.id ?? null;
}

/**
 * Inside the Hub (which dispatches it right after): a queued `brand.series_profile` job for the
 * brand, unless one is waiting already (then null).
 */
export async function insertSeriesProfileJob(
  db: Db,
  brandId: string,
  reason: SeriesProfilePayload["reason"],
  now: Date,
): Promise<string | null> {
  if (await waitingJob(db, brandId)) return null;
  const id = newId();
  await db.insert(jobs).values({
    id,
    type: "brand.series_profile",
    status: "queued",
    brandId,
    contentId: null,
    payload: { reason },
    priority: -30,
    maxAttempts: 2,
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

/**
 * Queue a `brand.series_profile` job unless one is already waiting for the brand (a burst of
 * approvals or schedules makes one recompute: the debounce). Behind the owner's work. Never throws
 * (approving or scheduling must not fail because of it); returns the job id or null.
 */
export async function queueSeriesProfile(
  env: Env,
  brandId: string,
  reason: SeriesProfilePayload["reason"],
): Promise<string | null> {
  try {
    const db = createDb(env.DB);
    const waiting = await waitingJob(db, brandId);
    if (waiting) return waiting;
    const job = await createJob(env, {
      type: "brand.series_profile",
      brandId,
      payload: { reason },
      priority: -30,
      maxAttempts: 2,
    });
    return job.id;
  } catch (error) {
    console.warn("api: could not queue brand.series_profile", error);
    return null;
  }
}
