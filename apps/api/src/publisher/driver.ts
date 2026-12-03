/**
 * The API publisher's round (cloud mode, `STUDIO_DIRECT_PUBLISH=1`): one pass over what is due,
 * run by the `Publisher` Durable Object's alarm (object.ts). D1 stays the single source of truth;
 * every transition is the same compare-and-set the worker routes use (worker-schedules.ts
 * `applyOutcome`), so a schedule is published at most once whoever looks at it.
 *
 * A round:
 * 1. Takes over (`publisher = 'api'`) pending schedules of the earlier paths. One that may have an
 *    order at the cloud publisher is published only after the cloud publisher confirmed it holds
 *    none it will publish (the order cancelled there, or never there, `cloud_check_after`); one
 *    that already started there stays there and is followed (5).
 * 2. Claims due schedules: lateness (S6), the approval gate, the account and its token (expiry
 *    included), the platform rules (preflight) and the media, then the atomic
 *    `pending → publishing`. A refusal fails the schedule with a Turkish reason; nothing is sent.
 * 3. Steps publishing schedules (`@studio/publishers`), each step under a lease, its state saved
 *    before the next one (the state machines reconcile with the platform before any publish
 *    call, so a crash never posts twice). A failure that needs a manual check, or any final one,
 *    fails the schedule; it is never published again without the owner scheduling it again.
 * 4. Writes every result at once (publish log, content status, statistics row, audit) and tells
 *    the apps and the Hub (statistics read an hour later).
 * 5. Follows orders still at the cloud publisher (taken over too late) until they finish there.
 * 6. Removes publish copies of media a day after the publish ended.
 * It returns when it wants to run next; the object sets its alarm there (no polling).
 */

import {
  DEFAULT_TENANT_ID,
  missedScheduleMessage,
  resolvePublishDetails,
  type ScheduleWarning,
  selectPublishKind,
} from "@studio/contract";
import {
  type Clock,
  PublishError,
  type PublishErrorData,
  type Publishers,
  type PublishState,
  postPublishWarnings,
  toPublishError,
} from "@studio/publishers";
import { and, asc, eq, inArray, isNotNull, isNull, lt, lte, ne, or, sql } from "drizzle-orm";
import { createDb, type Db } from "../db/client.ts";
import { contentVersionSlides, contentVersions, schedules } from "../db/schema.ts";
import type { AuditActor } from "../lib/audit.ts";
import { announceChange } from "../lib/changes.ts";
import { apiPublishes, publicBaseUrl } from "../lib/mode.ts";
import { readPublishDetails } from "../lib/publish-details.ts";
import {
  cancelCloudOrdersNow,
  cloudCredentials,
  loadPublishingSettings,
  maxLatenessMinutes,
  type PublishingSettingsRow,
} from "../lib/publishing.ts";
import { approvalMatchesCurrent, type LoadedContent, loadContent } from "../routes/contents.ts";
import { runPreflight } from "../routes/schedules.ts";
import { loadSocialAccountWithToken, readAccountToken } from "../routes/social-accounts.ts";
import { applyOutcome, logAttempt, outcomeAllowed } from "../routes/worker-schedules.ts";
import {
  deletePreparedMedia,
  MediaNotReady,
  type PreparedMedia,
  prepareMedia,
  r2MediaReader,
  readPreparedMedia,
} from "./media.ts";
import { refreshMediaUrls, signMediaUrl } from "./media-url.ts";
import { buildPublishRequest, hasAiGeneratedMarker, requestIdentity } from "./request.ts";

export interface PublisherDeps {
  clock: Clock;
  publisher: Publishers;
  /** Calls to the cloud publisher (taking schedules over, following its orders). */
  fetch: typeof fetch;
  /** Test hook: after a step returned, before its result is saved. Throw to simulate a crash. */
  beforePersist?: (info: { scheduleId: string; status: string }) => void;
}

type ScheduleRow = typeof schedules.$inferSelect;

/** Who the audit log names for what the API publisher does. */
export const API_PUBLISHER_ACTOR: AuditActor = {
  kind: "worker",
  id: null,
  label: "Bulut yayın",
  tenantId: DEFAULT_TENANT_ID,
};

/** Y-08: a schedule this close to its time counts as due (the alarm may fire a moment early). */
export const DUE_SKEW_MS = 2_000;
/** A run may step a schedule this long without renewing its lease (a dead run's lease expires). */
export const LEASE_MS = 5 * 60_000;
/** Driver-level restarts after a retryable failure the state machine gave up on. */
export const MAX_RESUMES = 6;
export const RESUME_DELAY_MS = 15 * 60_000;
export const QUOTA_RETRY_MS = 60 * 60_000;
/** Media that could not be prepared (storage, the Images service) is tried again this soon. */
export const PREPARE_RETRY_MS = 60_000;
/**
 * A taken-over schedule that may have an order at the cloud publisher waits this long before the
 * check: a worker that read it just before the takeover finishes its push within its 30-second
 * timeout, so a "no such order" after this is final.
 */
export const CLOUD_CHECK_GRACE_MS = 60_000;
export const CLOUD_RETRY_MS = 60_000;
/** Orders still at the cloud publisher are read this often while they run, for at most a day. */
export const FOLLOW_MS = 60_000;
export const FOLLOW_MAX_MS = 24 * 3600_000;
/** Publish copies of media are removed this long after the publish ended. */
export const MEDIA_RETENTION_MS = 24 * 3600_000;
const CLOUD_TIMEOUT_MS = 15_000;
const MAX_STEPS_PER_ROUND = 60;
const ROUND_BUDGET_MS = 60_000;
const BATCH = 20;

const APPROVAL_CHANGED = "İçerik onayı değiştiği için zamanlanmış yayın iptal edildi.";
const TOKEN_UNREADABLE =
  "Sosyal hesabın erişim anahtarı okunamadı (token kasası çözemedi); hesabı yeniden bağlayın.";
const NO_PUBLIC_URL =
  "Bulut API'sinin herkese açık adresi (STUDIO_PUBLIC_URL) ayarlı değil; Instagram ve Facebook görselleri indiremez. Ayar düzeltilip yeniden zamanlanmalı.";
const CLOUD_UNCONFIRMED =
  "Bulut yayıncıdaki eski siparişin iptali doğrulanamadı ve paylaşım saati çok geçti; paylaşılıp paylaşılmadığını platformda kontrol edin, gerekirse yeniden zamanlayın.";
const UNEXPECTED =
  "Yayın beklenmedik bir hatayla durdu; paylaşılıp paylaşılmadığını platformda kontrol edin, gerekirse yeniden zamanlayın.";

/** Kinds where Meta downloads the files from our signed URLs (LinkedIn gets the bytes pushed). */
const needsPublicUrl = (kind: string) =>
  kind.startsWith("instagram.") || kind.startsWith("facebook.");

/** Why an account's token cannot publish at `now` (null: it can). */
export function tokenRefusal(
  account: { status: string },
  token: { health: string; expiresAt: Date | null } | null,
  now: number,
): string | null {
  if (!token) return "Sosyal hesap erişim anahtarı bulunamadı; lütfen hesabı yeniden bağlayın.";
  if (account.status === "needs_reauth" || token.health === "invalid") {
    return "Hesabın erişim anahtarı geçersiz; hesabı yeniden bağlayın.";
  }
  if (token.expiresAt && token.expiresAt.getTime() <= now) {
    return "Hesabın erişim anahtarının süresi dolmuş; hesabı yeniden bağlayıp yeniden zamanlayın.";
  }
  return null;
}

/** True when the content's approval still covers the schedule's frozen version and hash. */
function approvalCovers(loaded: LoadedContent, schedule: ScheduleRow): boolean {
  return (
    approvalMatchesCurrent(loaded) &&
    loaded.row.approvedVersionId === schedule.versionId &&
    loaded.row.approvedHash === schedule.contentHash
  );
}

interface Round {
  env: Env;
  db: Db;
  deps: PublisherDeps;
  runId: string;
  startedAt: number;
  steps: number;
  /** Stopped early (budget): run again right away. */
  more: boolean;
  settings: PublishingSettingsRow | null;
  /** The cloud publisher, when configured and readable (taking over, following). */
  cloud: { url: string; token: string } | null;
  /** A cloud publisher is set but its token cannot be read: take nothing over from it. */
  cloudUnreadable: boolean;
  /** Brands whose calendars changed (one announcement each at the end). */
  changed: Set<string>;
  /** A post went out on Instagram / Facebook: the Hub plans its statistics read. */
  published: boolean;
}

function budgetLeft(r: Round): boolean {
  if (r.steps >= MAX_STEPS_PER_ROUND || Date.now() - r.startedAt >= ROUND_BUDGET_MS) {
    r.more = true;
    return false;
  }
  return true;
}

const now = (r: Round) => r.deps.clock.now();

/** Runs one round; returns when to run next (null: nothing to wait for). */
export async function runPublishRound(
  env: Env,
  deps: PublisherDeps,
  runId: string,
): Promise<{ nextAt: number | null }> {
  const db = createDb(env.DB);
  const settings = await loadPublishingSettings(db);
  let cloud: { url: string; token: string } | null = null;
  let cloudUnreadable = false;
  try {
    cloud = await cloudCredentials(settings, env);
  } catch {
    cloudUnreadable = true;
  }
  const r: Round = {
    env,
    db,
    deps,
    runId,
    startedAt: Date.now(),
    steps: 0,
    more: false,
    settings,
    cloud,
    cloudUnreadable,
    changed: new Set(),
    published: false,
  };
  const direct = apiPublishes(env);
  try {
    if (direct) {
      await adoptEarlierSchedules(r);
      await checkCloudOrders(r);
      await claimDue(r);
    }
    // In-flight publishes are finished even after the switch was turned off (rollback).
    await stepPublishing(r);
    if (direct && r.cloud) {
      await cancelCloudOrdersNow(env, db, deps.fetch);
      await followCloudOrders(r);
    }
    await cleanUp(r);
  } finally {
    await db
      .update(schedules)
      .set({ publishLease: null, publishLeaseUntil: null })
      .where(eq(schedules.publishLease, runId));
    for (const brandId of r.changed) {
      await announceChange(env, { clients: ["schedules"], brandId });
    }
    if (r.published) {
      try {
        await env.HUB.getByName("main").engagementChanged();
      } catch (error) {
        console.warn("publisher: could not tell the Hub about a published post", error);
      }
    }
  }
  if (r.more) return { nextAt: now(r) + 1_000 };
  return { nextAt: await nextWakeAt(env, db, now(r), runId) };
}

// --- 1. taking over --------------------------------------------------------------------------------

/**
 * Pending schedules of the earlier paths become the API's. Marked first (from then on no worker
 * route hands them out); one that may have reached the cloud publisher is checked there before it
 * is published (`checkCloudOrders`). Nothing is taken over while the cloud publisher's token cannot
 * be read (its orders could not be cancelled), nor an order there when it is not configured any
 * more (it publishes from there).
 */
async function adoptEarlierSchedules(r: Round): Promise<void> {
  if (r.cloudUnreadable) return;
  const rows = await r.db
    .select({ id: schedules.id, delivery: schedules.delivery, brandId: schedules.brandId })
    .from(schedules)
    .where(adoptable())
    .orderBy(asc(schedules.scheduledAt))
    .limit(50);
  for (const row of rows) {
    const atCloud = row.delivery === "cloud";
    if (atCloud && !r.cloud) continue;
    const t = now(r);
    const checkAt = r.cloud ? (atCloud ? t : t + CLOUD_CHECK_GRACE_MS) : null;
    const taken = await r.db
      .update(schedules)
      .set({
        publisher: "api",
        delivery: "cloud",
        cloudSyncedAt: new Date(t),
        cloudCheckAfter: checkAt === null ? null : new Date(checkAt),
        publishNextAt: null,
        publishResumes: 0,
        publishMedia: null,
        publishLease: null,
        publishLeaseUntil: null,
        updatedAt: new Date(t),
      })
      .where(and(eq(schedules.id, row.id), adoptable()))
      .returning({ id: schedules.id });
    if (taken.length) r.changed.add(row.brandId);
  }
}

/**
 * A pending schedule of the earlier paths the API may take over. One whose order already started
 * at the cloud publisher (the check answered 409) carries a follow time (`publish_next_at`) and
 * stays there: it is followed, never taken over again.
 */
function adoptable() {
  return and(
    eq(schedules.status, "pending"),
    isNull(schedules.publisher),
    isNull(schedules.publishNextAt),
  );
}

async function cloudCall(r: Round, path: string, method: "GET" | "POST"): Promise<Response | null> {
  if (!r.cloud) return null;
  return r.deps
    .fetch(`${r.cloud.url}${path}`, {
      method,
      headers: { authorization: `Bearer ${r.cloud.token}`, accept: "application/json" },
      signal: AbortSignal.timeout(CLOUD_TIMEOUT_MS),
    })
    .catch(() => null);
}

/**
 * Taken-over schedules whose check time came: cancel their order at the cloud publisher. Cancelled
 * there (2xx: a cancelled order is never published nor revived there) or never there (404) → the
 * API publishes it. Already publishing there (409) → it stays there and is followed.
 */
async function checkCloudOrders(r: Round): Promise<void> {
  const rows = await r.db
    .select()
    .from(schedules)
    .where(
      and(
        eq(schedules.publisher, "api"),
        eq(schedules.status, "pending"),
        isNotNull(schedules.cloudCheckAfter),
        lte(schedules.cloudCheckAfter, new Date(now(r))),
      ),
    )
    .limit(BATCH);
  for (const row of rows) {
    const res = await cloudCall(r, `/v1/orders/${encodeURIComponent(row.id)}/cancel`, "POST");
    const t = now(r);
    const guard = and(
      eq(schedules.id, row.id),
      eq(schedules.status, "pending"),
      eq(schedules.publisher, "api"),
    );
    if (res && (res.ok || res.status === 404)) {
      await r.db
        .update(schedules)
        .set({ cloudCheckAfter: null, updatedAt: new Date(t) })
        .where(guard);
    } else if (res?.status === 409) {
      await r.db
        .update(schedules)
        .set({
          publisher: null,
          delivery: "cloud",
          cloudCheckAfter: null,
          publishNextAt: new Date(t),
          updatedAt: new Date(t),
        })
        .where(guard);
      r.changed.add(row.brandId);
    } else if (t - row.scheduledAt.getTime() > maxLatenessMinutes(r.settings) * 60_000) {
      // Never confirmed and its time is long gone: the cloud publisher no longer publishes it
      // either (its own lateness limit), so it fails as missed; the owner checks and reschedules.
      await failSchedule(r, row, "pending", { message: CLOUD_UNCONFIRMED });
    } else {
      await r.db
        .update(schedules)
        .set({ cloudCheckAfter: new Date(t + CLOUD_RETRY_MS) })
        .where(guard);
    }
  }
}

// --- 2. claiming ---------------------------------------------------------------------------------------

async function claimDue(r: Round): Promise<void> {
  const t = now(r);
  const rows = await r.db
    .select()
    .from(schedules)
    .where(
      and(
        eq(schedules.publisher, "api"),
        eq(schedules.status, "pending"),
        isNull(schedules.cloudCheckAfter),
        lte(schedules.scheduledAt, new Date(t + DUE_SKEW_MS)),
        or(isNull(schedules.publishNextAt), lte(schedules.publishNextAt, new Date(t))),
      ),
    )
    .orderBy(asc(schedules.scheduledAt), asc(schedules.id))
    .limit(BATCH);
  for (const row of rows) {
    if (!budgetLeft(r)) return;
    try {
      await startPublish(r, row);
    } catch (error) {
      // Unexpected (D1 or storage trouble): nothing was sent; look again soon.
      console.error(`publisher: could not start ${row.id}`, error);
      await r.db
        .update(schedules)
        .set({ publishNextAt: new Date(now(r) + PREPARE_RETRY_MS) })
        .where(and(eq(schedules.id, row.id), eq(schedules.status, "pending")));
    }
  }
}

/** Fails a schedule still in `expected` (compare-and-set); nothing was or will be sent. */
async function failSchedule(
  r: Round,
  row: ScheduleRow,
  expected: "pending" | "publishing",
  error: { message: string; reauth?: boolean },
): Promise<void> {
  const attempt = await logAttempt(r.db, { id: row.id, status: expected }, 1);
  const moved = await applyOutcome(
    r.db,
    row,
    expected,
    {
      status: "failed",
      attempt,
      error: error.message.slice(0, 4000),
      accountNeedsReauth: error.reauth ?? false,
    },
    new Date(now(r)),
    { publishLease: null, publishLeaseUntil: null, publishNextAt: null },
    API_PUBLISHER_ACTOR,
  );
  if (moved) r.changed.add(row.brandId);
}

interface PublishContext {
  kind: ReturnType<typeof selectPublishKind>;
  externalId: string;
  accessToken: string;
  media: PreparedMedia[];
  loaded: LoadedContent;
  slides: { html: string; width: number; height: number; renderedAssetId: string | null }[];
  note: string | null;
}

async function loadVersion(r: Round, versionId: string) {
  const version = await r.db.query.contentVersions.findFirst({
    where: eq(contentVersions.id, versionId),
  });
  const slides = await r.db
    .select({
      html: contentVersionSlides.html,
      width: contentVersionSlides.width,
      height: contentVersionSlides.height,
      renderedAssetId: contentVersionSlides.renderedAssetId,
    })
    .from(contentVersionSlides)
    .where(eq(contentVersionSlides.versionId, versionId))
    .orderBy(asc(contentVersionSlides.position));
  return { version: version ?? null, slides };
}

/** The account's token for a publish, or why there is none (Turkish). */
async function accessTokenFor(
  r: Round,
  row: ScheduleRow,
): Promise<
  { ok: true; token: string; externalId: string } | { ok: false; message: string; reauth: boolean }
> {
  const { account, token } = await loadSocialAccountWithToken(r.db, row.socialAccountId);
  if (account.status === "disabled") {
    return {
      ok: false,
      message: `${account.handle}: hesabın bağlantısı kesilmiş; bu hesapta yayın yapılmaz.`,
      reauth: false,
    };
  }
  if (!account.externalId) {
    return {
      ok: false,
      message: "Sosyal hesabın platform kimliği (externalId) eksik; hesabı yeniden bağlayın.",
      reauth: true,
    };
  }
  const refused = tokenRefusal(account, token, now(r));
  if (refused || !token) {
    return { ok: false, message: refused ?? TOKEN_UNREADABLE, reauth: true };
  }
  try {
    return {
      ok: true,
      token: await readAccountToken(r.db, r.env, token),
      externalId: account.externalId,
    };
  } catch {
    return { ok: false, message: TOKEN_UNREADABLE, reauth: true };
  }
}

/**
 * Every check, then the claim and the first state. A refusal fails the schedule (still `pending`,
 * compare-and-set); a temporary problem (media storage) leaves it pending for a later round.
 */
async function startPublish(r: Round, row: ScheduleRow): Promise<void> {
  const t = now(r);
  // S6 / Y-08: lateness on the API's own clock (no Mac clock involved any more).
  const limit = maxLatenessMinutes(r.settings);
  if (t - row.scheduledAt.getTime() > limit * 60_000) {
    await failSchedule(r, row, "pending", { message: missedScheduleMessage(limit) });
    return;
  }
  // The approval gate: the approval must still cover the frozen version and hash.
  const loaded = await loadContent(r.db, row.contentId);
  if (!approvalCovers(loaded, row)) {
    await failSchedule(r, row, "pending", { message: APPROVAL_CHANGED });
    return;
  }
  const access = await accessTokenFor(r, row);
  if (!access.ok) {
    await failSchedule(r, row, "pending", { message: access.message, reauth: access.reauth });
    return;
  }
  // The platform rules again, at the publish time (the post or the account may have changed).
  const preflight = await runPreflight(
    r.db,
    r.env,
    loaded,
    [row.socialAccountId],
    new Date(t),
    row.id,
  );
  const target = preflight.targets[0];
  const problems = [
    ...preflight.contentErrors.map((e) => e.message),
    ...(target && !target.ok ? target.errors.map((e) => e.message) : []),
  ];
  if (problems.length > 0) {
    await failSchedule(r, row, "pending", { message: `Ön kontrol: ${problems.join(" ")}` });
    return;
  }
  const { version, slides } = await loadVersion(r, row.versionId);
  if (!version) {
    await failSchedule(r, row, "pending", { message: APPROVAL_CHANGED });
    return;
  }
  const kind = selectPublishKind(row.platform, loaded.row.type, slides.length);
  const base = publicBaseUrl(r.env);
  if (!base && needsPublicUrl(kind)) {
    await failSchedule(r, row, "pending", { message: NO_PUBLIC_URL });
    return;
  }
  const details = resolvePublishDetails(
    readPublishDetails(loaded.row.publishDetails),
    kind,
    slides.length,
  );

  let media = readPreparedMedia(row.publishMedia);
  if (media.length === 0 && kind !== "linkedin.text") {
    try {
      media = await prepareMedia(r.env, r.db, { scheduleId: row.id, kind, slides, details });
    } catch (error) {
      if (error instanceof MediaNotReady) {
        await failSchedule(r, row, "pending", { message: error.message });
        return;
      }
      console.warn(`publisher: media of ${row.id} not ready yet`, error);
      await r.db
        .update(schedules)
        .set({ publishNextAt: new Date(now(r) + PREPARE_RETRY_MS) })
        .where(and(eq(schedules.id, row.id), eq(schedules.status, "pending")));
      return;
    }
    await r.db
      .update(schedules)
      .set({ publishMedia: media as unknown as Record<string, unknown>[] })
      .where(and(eq(schedules.id, row.id), eq(schedules.status, "pending")));
  }

  // Preparing took a while: the approval must still hold right before the claim.
  if (!approvalCovers(await loadContent(r.db, row.contentId), row)) {
    await failSchedule(r, row, "pending", { message: APPROVAL_CHANGED });
    return;
  }

  // The claim: `pending → publishing`, atomically. A cancel, a move or another run that came
  // first wins; then nothing is sent.
  const claimAt = now(r);
  const attempt = await logAttempt(r.db, { id: row.id, status: "pending" }, 1);
  const claimed = await applyOutcome(
    r.db,
    row,
    "pending",
    { status: "publishing", attempt },
    new Date(claimAt),
    {
      delivery: "cloud",
      claimedAt: new Date(claimAt),
      lastError: null,
      publishLease: r.runId,
      publishLeaseUntil: new Date(claimAt + LEASE_MS),
      publishNextAt: new Date(claimAt),
      publishResumes: 0,
    },
    API_PUBLISHER_ACTOR,
  );
  if (!claimed) return;
  r.changed.add(row.brandId);

  const ctx: PublishContext = {
    kind,
    externalId: access.externalId,
    accessToken: access.token,
    media,
    loaded,
    slides,
    note: version.note,
  };
  let state: PublishState;
  try {
    state = await initialState(r, row, ctx, base);
  } catch (error) {
    const data = error instanceof PublishError ? error.data : toPublishError(error, [access.token]);
    await failSchedule(r, row, "publishing", { message: data.message });
    return;
  }
  const saved = await r.db
    .update(schedules)
    .set({ publishState: state as unknown as Record<string, unknown> })
    .where(
      and(
        eq(schedules.id, row.id),
        eq(schedules.status, "publishing"),
        eq(schedules.publishLease, r.runId),
      ),
    )
    .returning({ id: schedules.id });
  if (saved.length === 0) return;
  // Stepped right away by stepPublishing (publish_next_at = now) in this round.
}

/**
 * The first state: the saved one of an earlier try with the same design (a retry the owner asked
 * for) when it did not end in a final failure and its texts and account still match, so it
 * resumes and reconciles; otherwise a fresh one (`publisher.start` validates the request).
 */
async function initialState(
  r: Round,
  row: ScheduleRow,
  ctx: PublishContext,
  base: string | null,
): Promise<PublishState> {
  const t = now(r);
  const urls = new Map<string, string>();
  for (const m of ctx.media) {
    urls.set(
      m.id,
      base ? await signMediaUrl(r.env, base, row.id, m.id, t) : `https://media.invalid/${m.id}`,
    );
  }
  const request = buildPublishRequest({
    kind: ctx.kind,
    externalId: ctx.externalId,
    content: {
      caption: ctx.loaded.row.caption,
      title: ctx.loaded.row.title,
      isAiGenerated: hasAiGeneratedMarker(
        ctx.note,
        ctx.slides.map((s) => s.html),
      ),
    },
    media: ctx.media,
    details: resolvePublishDetails(
      readPublishDetails(ctx.loaded.row.publishDetails),
      ctx.kind,
      ctx.slides.length,
    ),
    urlOf: (id) => urls.get(id) ?? "",
  });
  const saved = row.publishState as unknown as PublishState | null;
  if (
    saved &&
    saved.phase !== "failed" &&
    saved.phase !== "done" &&
    requestIdentity(saved.request) === requestIdentity(request)
  ) {
    return saved;
  }
  return r.deps.publisher.start(request);
}

// --- 3. stepping -----------------------------------------------------------------------------------------

async function stepPublishing(r: Round): Promise<void> {
  const t = now(r);
  const rows = await r.db
    .select({ id: schedules.id })
    .from(schedules)
    .where(
      and(
        eq(schedules.publisher, "api"),
        eq(schedules.status, "publishing"),
        or(isNull(schedules.publishNextAt), lte(schedules.publishNextAt, new Date(t))),
      ),
    )
    .orderBy(asc(schedules.publishNextAt))
    .limit(BATCH);
  for (const { id } of rows) {
    if (!budgetLeft(r)) return;
    await advance(r, id);
  }
}

/** Takes the schedule's lease (free, expired or already ours); false when another run holds it. */
async function lease(r: Round, id: string): Promise<boolean> {
  const t = now(r);
  const taken = await r.db
    .update(schedules)
    .set({ publishLease: r.runId, publishLeaseUntil: new Date(t + LEASE_MS) })
    .where(
      and(
        eq(schedules.id, id),
        eq(schedules.status, "publishing"),
        eq(schedules.publisher, "api"),
        or(
          isNull(schedules.publishLease),
          eq(schedules.publishLease, r.runId),
          isNull(schedules.publishLeaseUntil),
          lt(schedules.publishLeaseUntil, new Date(t)),
        ),
      ),
    )
    .returning({ id: schedules.id });
  return taken.length > 0;
}

const mine = (r: Round, id: string) =>
  and(
    eq(schedules.id, id),
    eq(schedules.status, "publishing"),
    eq(schedules.publishLease, r.runId),
  );

/** Steps one publishing schedule as far as it goes now (until it waits, ends or the budget ends). */
async function advance(r: Round, id: string): Promise<void> {
  if (!(await lease(r, id))) return;
  try {
    while (budgetLeft(r)) {
      const row = await r.db.query.schedules.findFirst({ where: mine(r, id) });
      if (!row) return;
      const keepGoing = await stepOnce(r, row);
      if (!keepGoing) return;
    }
  } catch (error) {
    // Unexpected (a crash in the middle of a step): the saved state is where the next run starts
    // (it reconciles first). Bounded: after MAX_RESUMES such stops the owner checks.
    console.error(`publisher: step of ${id} stopped`, error);
    const row = await r.db.query.schedules.findFirst({ where: eq(schedules.id, id) });
    if (row?.status !== "publishing") return;
    if (row.publishResumes >= MAX_RESUMES) {
      await failSchedule(r, row, "publishing", { message: UNEXPECTED });
      return;
    }
    await r.db
      .update(schedules)
      .set({
        publishNextAt: new Date(now(r) + CLOUD_RETRY_MS),
        publishResumes: row.publishResumes + 1,
      })
      .where(and(eq(schedules.id, id), eq(schedules.status, "publishing")));
  } finally {
    await r.db
      .update(schedules)
      .set({ publishLease: null, publishLeaseUntil: null })
      .where(and(eq(schedules.id, id), eq(schedules.publishLease, r.runId)));
  }
}

/** One step; true when the next one may run right away. */
async function stepOnce(r: Round, row: ScheduleRow): Promise<boolean> {
  r.steps++;
  const state = row.publishState as unknown as PublishState | null;
  if (!state?.kind) {
    await finishFailed(r, row, {
      message: "Yayın durumu bulunamadı; gönderiyi platformda kontrol edip yeniden zamanlayın.",
      action: "manual_check",
    });
    return false;
  }
  const access = await accessTokenFor(r, row);
  if (!access.ok) {
    // Once a publish call may have gone out, the owner must look before anything is sent again.
    await finishFailed(r, row, {
      message: access.message,
      action: state.intentAt === null ? "reauth" : "manual_check",
    });
    return false;
  }
  const limit = maxLatenessMinutes(r.settings);
  if (state.intentAt === null && now(r) - row.scheduledAt.getTime() > limit * 60_000) {
    await finishFailed(r, row, { message: missedScheduleMessage(limit), action: "manual_check" });
    return false;
  }
  const media = readPreparedMedia(row.publishMedia);
  const base = publicBaseUrl(r.env);
  const fresh = base ? await refreshMediaUrls(r.env, base, row.id, state, now(r)) : state;
  const out = await r.deps.publisher.step(fresh, {
    accessToken: access.token,
    media: r2MediaReader(r.env, media),
  });
  r.deps.beforePersist?.({ scheduleId: row.id, status: out.status });

  const t = now(r);
  const persisted = await r.db
    .update(schedules)
    .set({
      publishState: out.state as unknown as Record<string, unknown>,
      publishNextAt: new Date(out.status === "wait" ? out.resumeAt : t),
      publishLeaseUntil: new Date(t + LEASE_MS),
      claimedAt: new Date(t),
      updatedAt: new Date(t),
    })
    .where(mine(r, row.id))
    .returning({ id: schedules.id });
  if (persisted.length === 0) return false; // the lease went to another run

  switch (out.status) {
    case "continue":
      return true;
    case "wait":
      return false;
    case "done": {
      const result = out.result;
      const warnings: ScheduleWarning[] = postPublishWarnings(result.warnings);
      const attempt = await logAttempt(r.db, { id: row.id, status: "publishing" }, 1);
      const moved = await applyOutcome(
        r.db,
        row,
        "publishing",
        {
          status: "published",
          attempt,
          externalPostId: result.postId ?? result.externalId,
          permalink: result.permalink,
          ...(warnings.length ? { warnings } : {}),
        },
        new Date(t),
        { publishLease: null, publishLeaseUntil: null, publishNextAt: null },
        API_PUBLISHER_ACTOR,
      );
      if (moved) {
        r.changed.add(row.brandId);
        if (row.platform === "instagram" || row.platform === "facebook") r.published = true;
      }
      return false;
    }
    case "failed": {
      const e = out.error;
      const canResume =
        out.state.phase !== "failed" &&
        e.retryable &&
        e.action !== "manual_check" &&
        row.publishResumes < MAX_RESUMES;
      if (!canResume) {
        await finishFailed(r, row, e);
        return false;
      }
      const delay =
        e.action === "wait_quota" ? QUOTA_RETRY_MS : Math.max(RESUME_DELAY_MS, e.retryAfterMs ?? 0);
      await r.db
        .update(schedules)
        .set({
          publishNextAt: new Date(t + delay),
          publishResumes: row.publishResumes + 1,
          lastError: `${e.message} Yeniden denenecek.`.slice(0, 4000),
          updatedAt: new Date(t),
        })
        .where(mine(r, row.id));
      r.changed.add(row.brandId);
      return false;
    }
  }
}

async function finishFailed(
  r: Round,
  row: ScheduleRow,
  e: Pick<PublishErrorData, "message" | "action">,
): Promise<void> {
  await failSchedule(r, row, "publishing", {
    message: e.message,
    reauth: e.action === "reauth",
  });
}

// --- 5. orders still at the cloud publisher --------------------------------------------------------

type CloudTarget = {
  id: string;
  status: string;
  attempts: number;
  nextRunAt: string | null;
  externalId: string | null;
  postId: string | null;
  permalink: string | null;
  error: { message?: string; action?: string } | null;
  warnings?: { code: string; message: string }[];
};

/**
 * Schedules whose order stays at the cloud publisher (it had started there when the API took over,
 * or a cancel came too late there): read the order and write what really happened, as the worker's
 * sync did. Read again every minute while it runs, for at most a day after its time.
 */
async function followCloudOrders(r: Round): Promise<void> {
  const t = now(r);
  const rows = await r.db
    .select()
    .from(schedules)
    .where(
      and(
        isNull(schedules.publisher),
        eq(schedules.delivery, "cloud"),
        inArray(schedules.status, ["pending", "publishing", "cancelled"]),
        sql`${schedules.scheduledAt} > ${t - FOLLOW_MAX_MS}`,
        // Its follow time came; without one (never read yet): its own time came.
        or(
          lte(schedules.publishNextAt, new Date(t)),
          and(
            isNull(schedules.publishNextAt),
            lte(schedules.scheduledAt, new Date(t + DUE_SKEW_MS)),
          ),
        ),
      ),
    )
    .limit(BATCH);
  for (const row of rows) {
    if (!budgetLeft(r)) return;
    r.steps++;
    const res = await cloudCall(r, `/v1/orders/${encodeURIComponent(row.id)}`, "GET");
    const later = (ms: number) =>
      r.db
        .update(schedules)
        .set({ publishNextAt: new Date(now(r) + ms) })
        .where(eq(schedules.id, row.id));
    if (res?.status === 404) {
      if (row.status === "pending") {
        // Never there: the API takes it (after the same grace as any takeover).
        await r.db
          .update(schedules)
          .set({
            publisher: "api",
            cloudSyncedAt: new Date(now(r)),
            cloudCheckAfter: new Date(now(r) + CLOUD_CHECK_GRACE_MS),
            publishNextAt: null,
            updatedAt: new Date(now(r)),
          })
          .where(
            and(
              eq(schedules.id, row.id),
              eq(schedules.status, "pending"),
              isNull(schedules.publisher),
            ),
          );
      } else if (row.status === "cancelled") {
        await r.db
          .update(schedules)
          .set({ delivery: "local", cloudSyncedAt: null, publishNextAt: null })
          .where(and(eq(schedules.id, row.id), eq(schedules.status, "cancelled")));
      } else {
        await later(FOLLOW_MS);
      }
      continue;
    }
    if (!res?.ok) {
      await later(FOLLOW_MS);
      continue;
    }
    let target: CloudTarget | undefined;
    try {
      const order = (await res.json()) as { targets?: CloudTarget[] };
      target = order.targets?.find((x) => x.id === row.id);
    } catch {
      await later(FOLLOW_MS);
      continue;
    }
    if (!target) {
      await later(FOLLOW_MS);
      continue;
    }
    const attempt = Math.max(1, target.attempts);
    if (target.status === "published" || target.status === "failed") {
      const status = target.status;
      const verdict = outcomeAllowed(row, status);
      if (verdict === "apply") {
        const logged = await logAttempt(r.db, row, attempt);
        const moved = await applyOutcome(
          r.db,
          row,
          row.status,
          status === "published"
            ? {
                status,
                attempt: logged,
                externalPostId: target.postId ?? target.externalId,
                permalink: target.permalink,
                ...(target.warnings?.length ? { warnings: target.warnings.slice(0, 20) } : {}),
              }
            : {
                status,
                attempt: logged,
                error: target.error?.message ?? "Bulut yayıncı hatası.",
                accountNeedsReauth: target.error?.action === "reauth",
              },
          new Date(now(r)),
          { publishNextAt: null },
          API_PUBLISHER_ACTOR,
        );
        if (moved) {
          r.changed.add(row.brandId);
          if (
            status === "published" &&
            (row.platform === "instagram" || row.platform === "facebook")
          ) {
            r.published = true;
          }
        }
      } else {
        await r.db.update(schedules).set({ publishNextAt: null }).where(eq(schedules.id, row.id));
      }
      continue;
    }
    if (target.status === "publishing") {
      if (row.status === "pending") {
        const logged = await logAttempt(r.db, row, attempt);
        if (
          await applyOutcome(
            r.db,
            row,
            "pending",
            { status: "publishing", attempt: logged },
            new Date(now(r)),
            {},
            API_PUBLISHER_ACTOR,
          )
        ) {
          r.changed.add(row.brandId);
        }
      }
      await later(FOLLOW_MS);
      continue;
    }
    if (target.status === "cancelled" && row.status === "pending") {
      // Cancelled there (it can never publish from there now): the API takes it, no grace needed.
      await r.db
        .update(schedules)
        .set({
          publisher: "api",
          cloudSyncedAt: new Date(now(r)),
          cloudCheckAfter: null,
          publishNextAt: null,
          updatedAt: new Date(now(r)),
        })
        .where(
          and(
            eq(schedules.id, row.id),
            eq(schedules.status, "pending"),
            isNull(schedules.publisher),
          ),
        );
      r.changed.add(row.brandId);
      continue;
    }
    if (target.status === "cancelled" && row.status === "cancelled") {
      // Cancelled on both sides: nothing more to follow.
      await r.db
        .update(schedules)
        .set({ delivery: "local", cloudSyncedAt: null, publishNextAt: null })
        .where(and(eq(schedules.id, row.id), eq(schedules.status, "cancelled")));
      continue;
    }
    // Still waiting there (a cancel here is sent again by the next round): look again at its
    // time, or in a minute.
    const nextRun = target.nextRunAt ? Date.parse(target.nextRunAt) : Number.NaN;
    await later(Number.isNaN(nextRun) ? FOLLOW_MS : Math.max(FOLLOW_MS, nextRun - now(r)));
  }
}

// --- 6. clean-up -----------------------------------------------------------------------------------

async function cleanUp(r: Round): Promise<void> {
  const rows = await r.db
    .select({ id: schedules.id, media: schedules.publishMedia })
    .from(schedules)
    .where(
      and(
        eq(schedules.publisher, "api"),
        inArray(schedules.status, ["published", "failed", "cancelled"]),
        isNotNull(schedules.publishMedia),
        lt(schedules.updatedAt, new Date(now(r) - MEDIA_RETENTION_MS)),
      ),
    )
    .limit(10);
  for (const row of rows) {
    try {
      if (readPreparedMedia(row.media).some((m) => m.owned)) {
        await deletePreparedMedia(r.env, row.id);
      }
      await r.db
        .update(schedules)
        .set({ publishMedia: null })
        .where(and(eq(schedules.id, row.id), ne(schedules.status, "publishing")));
    } catch (error) {
      console.warn(`publisher: could not clean up media of ${row.id}`, error);
    }
  }
}

// --- planning --------------------------------------------------------------------------------------

/**
 * When the next round must run (null: nothing to wait for). Considers the API's schedules (their
 * time, a retry, a cloud check, another run's lease), orders followed at the cloud publisher and
 * earlier pending schedules still to take over.
 */
export async function nextWakeAt(
  env: Env,
  db: Db,
  nowMs: number,
  runId: string | null = null,
): Promise<number | null> {
  const direct = apiPublishes(env);
  const candidates: number[] = [];
  const first = async (query: Promise<{ at: number | null }[]>) => {
    const [row] = await query;
    if (row?.at !== null && row?.at !== undefined) candidates.push(Number(row.at));
  };
  if (direct) {
    await first(
      db
        .select({
          at: sql<
            number | null
          >`min(case when ${schedules.cloudCheckAfter} is not null then ${schedules.cloudCheckAfter} else max(${schedules.scheduledAt}, coalesce(${schedules.publishNextAt}, 0)) end)`,
        })
        .from(schedules)
        .where(and(eq(schedules.publisher, "api"), eq(schedules.status, "pending"))),
    );
    // Earlier pending schedules the next round can take over (as `adoptEarlierSchedules` does:
    // never while the cloud publisher's token is unreadable, never an order there without it).
    const settings = await loadPublishingSettings(db);
    let cloud = false;
    let unreadable = false;
    try {
      cloud = (await cloudCredentials(settings, env)) !== null;
    } catch {
      unreadable = true;
    }
    if (!unreadable) {
      const legacy = await db
        .select({ id: schedules.id })
        .from(schedules)
        .where(
          and(
            adoptable(),
            cloud ? undefined : or(isNull(schedules.delivery), ne(schedules.delivery, "cloud")),
          ),
        )
        .limit(1);
      if (legacy.length) candidates.push(nowMs + 1_000);
    }
    // Orders followed at the cloud publisher (only while it can be asked): at their time, then
    // as followed; one cancelled here but maybe not there yet within a minute (the round sends
    // the cancel again).
    if (cloud) {
      const followed = (statuses: ("pending" | "publishing" | "cancelled")[]) =>
        and(
          isNull(schedules.publisher),
          eq(schedules.delivery, "cloud"),
          inArray(schedules.status, statuses),
          sql`${schedules.scheduledAt} > ${nowMs - FOLLOW_MAX_MS}`,
        );
      await first(
        db
          .select({
            at: sql<
              number | null
            >`min(coalesce(${schedules.publishNextAt}, ${schedules.scheduledAt}))`,
          })
          .from(schedules)
          .where(followed(["pending", "publishing"])),
      );
      await first(
        db
          .select({
            at: sql<number | null>`min(coalesce(${schedules.publishNextAt}, ${nowMs + FOLLOW_MS}))`,
          })
          .from(schedules)
          .where(followed(["cancelled"])),
      );
    }
  }
  // Publishing ones are finished whatever the switch says.
  await first(
    db
      .select({
        at: sql<
          number | null
        >`min(max(coalesce(${schedules.publishNextAt}, 0), case when ${schedules.publishLease} is not null and ${schedules.publishLease} <> ${runId ?? ""} then coalesce(${schedules.publishLeaseUntil}, 0) else 0 end))`,
      })
      .from(schedules)
      .where(and(eq(schedules.publisher, "api"), eq(schedules.status, "publishing"))),
  );
  if (candidates.length === 0) return null;
  // Never sooner than a second from now: something overdue must not spin the alarm.
  return Math.max(Math.min(...candidates), nowMs + 1_000);
}
