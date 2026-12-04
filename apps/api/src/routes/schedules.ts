import { createRoute, type z } from "@hono/zod-openapi";
import {
  ACTIVE_SCHEDULE_STATUSES,
  JobCreate,
  PLAN_SCHEDULE_SKIP_TEXT,
  type PlanScheduleEntry,
  PlanScheduleInput,
  PlanScheduleResult,
  type PlanScheduleSkipReason,
  type PlanScheduleTarget,
  PublishLogList,
  PublishLogListQuery,
  PublishNowInput,
  PublishNowResult,
  placeAtBestTimes,
  planScheduleSummary,
  SCHEDULABLE_STATUSES,
  Schedule,
  ScheduleCreate,
  ScheduleList,
  ScheduleListQuery,
  SchedulePreflight,
  SchedulePreflightInput,
  type SchedulePreflightTarget,
  ScheduleUpdate,
  statusIn,
} from "@studio/contract";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  lt,
  ne,
  notExists,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { loadPlan } from "../chat/read.ts";
import { createDb, type Db } from "../db/client.ts";
import { toPublishLog, toSchedule } from "../db/mappers.ts";
import {
  contents,
  contentVersionSlides,
  publishLogs,
  schedules,
  socialAccounts,
  socialAccountTokens,
} from "../db/schema.ts";
import { brandScopeOf, pushScope } from "../lib/admin-scope.ts";
import { type AuditActor, type AuditFact, auditActor, auditStatement } from "../lib/audit.ts";
import { announceChange, scheduleChange } from "../lib/changes.ts";
import { ApiProblem, badRequest, conflict, invalidTransition, notFound } from "../lib/errors.ts";
import { newId } from "../lib/ids.ts";
import { bestTimesFor } from "../lib/insights.ts";
import { apiPublishes, isCloud } from "../lib/mode.ts";
import { decodeTimeCursor, encodeTimeCursor, toPage } from "../lib/pagination.ts";
import { preflightTargets } from "../lib/preflight.ts";
import { readPublishDetails } from "../lib/publish-details.ts";
import {
  cloudPublishes,
  loadPublishingSettings,
  publishingMode,
  requestSyncStatement,
} from "../lib/publishing.ts";
import { createRouter, errors, IdParams, json, jsonBody } from "../lib/router.ts";
import { queueSeriesProfile } from "../lib/series-profile.ts";
import { appliesValueFilters, syncFields, syncWindow } from "../lib/sync.ts";
import { kickPublisher } from "../publisher/kick.ts";
import {
  approvalMatchesCurrent,
  assertNotTrashed,
  type LoadedContent,
  loadContent,
} from "./contents.ts";
import { createJob } from "./jobs.ts";
import { loadSocialAccountWithToken, requireSocialAccount } from "./social-accounts.ts";

const tags = ["Schedules"];

type Batch = [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]];

async function requireSchedule(db: Db, id: string) {
  const row = await db.query.schedules.findFirst({ where: eq(schedules.id, id) });
  if (!row) throw notFound("schedule", id);
  return row;
}

/** Preflight the content on the given accounts (or every usable account of its brand). */
export async function runPreflight(
  db: Db,
  env: Env,
  loaded: LoadedContent,
  accountIds?: string[],
  scheduledAt?: Date,
  excludeScheduleId?: string,
): Promise<{
  mode: "cloud" | "local";
  targets: SchedulePreflightTarget[];
  contentErrors: { code: string; path: string; message: string }[];
}> {
  const { row: content, current } = loaded;
  const mode = publishingMode(await loadPublishingSettings(db), Date.now(), env);
  const contentErrors: { code: string; path: string; message: string }[] = [];
  if (!current) {
    contentErrors.push({
      code: "NO_VERSION",
      path: "",
      message: "Bu postun henüz bir tasarım sürümü yok.",
    });
    return { mode, targets: [], contentErrors };
  }
  const slides = await db
    .select({
      html: contentVersionSlides.html,
      width: contentVersionSlides.width,
      height: contentVersionSlides.height,
      renderedAssetId: contentVersionSlides.renderedAssetId,
    })
    .from(contentVersionSlides)
    .where(eq(contentVersionSlides.versionId, current.id))
    .orderBy(asc(contentVersionSlides.position));

  let accounts: {
    account: typeof socialAccounts.$inferSelect;
    token: typeof socialAccountTokens.$inferSelect | null;
  }[];
  if (accountIds?.length) {
    accounts = [];
    for (const id of accountIds) accounts.push(await loadSocialAccountWithToken(db, id));
  } else {
    accounts = await db
      .select({ account: socialAccounts, token: socialAccountTokens })
      .from(socialAccounts)
      .leftJoin(socialAccountTokens, eq(socialAccounts.id, socialAccountTokens.socialAccountId))
      .where(
        and(
          eq(socialAccounts.brandId, content.brandId),
          ne(socialAccounts.status, "disabled"),
          inArray(socialAccounts.platform, content.targetPlatforms),
        ),
      );
  }
  const targets = await preflightTargets({
    db,
    content: {
      type: content.type,
      title: content.title,
      caption: content.caption,
      slides,
      publishDetails: readPublishDetails(content.publishDetails),
    },
    accounts,
    mode,
    allowPrivateMedia: env.STUDIO_ALLOW_PRIVATE_MEDIA_URLS === "1",
    ...(scheduledAt ? { scheduledAt: scheduledAt.getTime() } : {}),
    ...(excludeScheduleId ? { excludeScheduleId } : {}),
  });
  return { mode, targets, contentErrors };
}

interface ScheduleInput {
  contentId: string;
  socialAccountId: string;
  platform?: string | undefined;
  scheduledAt: Date;
}

/**
 * Every check a new schedule must pass, platform rules (preflight) included; nothing is
 * written. Throws the API's usual errors.
 */
async function checkSchedulable(
  db: Db,
  env: Env,
  input: ScheduleInput,
  opts: { immediate: boolean },
) {
  const loaded = await loadContent(db, input.contentId);
  const { row: content } = loaded;
  assertNotTrashed(content);
  const account = await requireSocialAccount(db, input.socialAccountId);

  const platform = input.platform ?? account.platform;
  if (platform !== account.platform) {
    throw badRequest(`account ${account.id} is a ${account.platform} account`, [
      { path: "platform", message: `must be ${account.platform}` },
    ]);
  }
  if (!opts.immediate && input.scheduledAt.getTime() <= Date.now()) {
    throw badRequest("scheduledAt must be in the future", [
      { path: "scheduledAt", message: "in the past" },
    ]);
  }
  if (account.brandId !== content.brandId) {
    throw conflict("the social account belongs to a different brand");
  }
  if (account.status === "disabled") throw conflict(`social account ${account.id} is disabled`);
  if (!content.targetPlatforms.includes(account.platform)) {
    throw conflict(`${platform} is not one of the content's target platforms`);
  }
  if (!statusIn(content.status, SCHEDULABLE_STATUSES)) {
    throw invalidTransition(`content is ${content.status}; only approved content can be scheduled`);
  }
  const current = loaded.current;
  if (!approvalMatchesCurrent(loaded) || !current) {
    throw new ApiProblem("hash_mismatch", "the approval does not match the current version");
  }

  // One active schedule per post and account (`schedules_active_unique`): say so in plain
  // words instead of letting the insert hit the index. Publish-now moves a pending one up.
  const active = await db.query.schedules.findFirst({
    where: and(
      eq(schedules.contentId, content.id),
      eq(schedules.socialAccountId, account.id),
      inArray(schedules.status, [...ACTIVE_SCHEDULE_STATUSES]),
    ),
  });
  if (active?.status === "publishing") {
    throw conflict(`${account.handle}: bu hesapta bu postun yayını zaten sürüyor.`);
  }
  if (active && !opts.immediate) {
    throw conflict(
      `${account.handle}: bu hesapta bu post için zaten bekleyen bir zamanlama var; ` +
        "saatini değiştirin ya da iptal edin.",
    );
  }
  if (active && active.contentHash !== current.contentHash) {
    // Approval loss cancels pending schedules, so this only guards against a race.
    throw conflict(`${account.handle}: bekleyen zamanlama postun onaylı sürümüyle eşleşmiyor.`);
  }

  // Platform rules (Turkish messages) before anything is written.
  const preflight = await runPreflight(
    db,
    env,
    loaded,
    [account.id],
    input.scheduledAt,
    active?.id,
  );
  const target = preflight.targets[0];
  if (target && !target.ok) {
    throw badRequest(
      `${account.handle}: ${target.errors.map((e) => e.message).join(" ")}`,
      target.errors.map((e) => ({ path: e.path || "content", message: e.message })),
    );
  }
  return { content, current, account, pending: active ?? null };
}

/**
 * Who holds a new (or retried) schedule: in cloud mode with `STUDIO_DIRECT_PUBLISH=1` the API
 * itself (src/publisher; shown as "in the cloud" at once), else nobody yet (the worker decides).
 */
function holderFields(env: Env, now: Date) {
  return apiPublishes(env)
    ? { publisher: "api" as const, delivery: "cloud" as const, cloudSyncedAt: now }
    : { publisher: null, delivery: null, cloudSyncedAt: null };
}

/**
 * A person moved, cancelled, published now or retried a schedule: its time revision goes up by one
 * on this side (0130, lib/mirror). The Mac's and the cloud's copies compare (`rev`, `rev_at`); the
 * higher wins, a cancel is final, and once the cloud started publishing its copy wins.
 */
function revisionFields(env: Env, now: Date) {
  return {
    rev: sql`${schedules.rev} + 1`,
    revAt: now,
    revSource: isCloud(env) ? ("cloud" as const) : ("mac" as const),
  };
}

/** The API publisher's bookkeeping of a schedule, cleared (a new or retried schedule). */
const freshPublishRun = {
  cloudCheckAfter: null,
  publishNextAt: null,
  publishResumes: 0,
  publishMedia: null,
  publishLease: null,
  publishLeaseUntil: null,
};

/**
 * A moved schedule: one the API holds keeps its place (the API reads the new time itself), one at
 * the cloud publisher has a stale copy there until the worker pushes it again.
 */
function movedFields(row: { publisher: string | null }, now: Date) {
  return row.publisher === "api"
    ? { cloudSyncedAt: now, publishNextAt: null }
    : { cloudSyncedAt: null };
}

/**
 * Publish-now on an account that already has a pending schedule of the post: move that
 * schedule to `scheduledAt` the way PATCH does (the cloud copy is pushed again).
 */
async function advanceSchedule(
  db: Db,
  env: Env,
  pending: typeof schedules.$inferSelect,
  scheduledAt: Date,
  actor: AuditActor,
) {
  const now = new Date();
  await db.batch([
    db
      .update(schedules)
      .set({
        scheduledAt,
        ...movedFields(pending, now),
        ...revisionFields(env, now),
        updatedAt: now,
      })
      .where(and(eq(schedules.id, pending.id), eq(schedules.status, "pending"))),
    auditStatement(
      db,
      actor,
      scheduleFact("schedule.publish_now", pending, {
        from: pending.scheduledAt.toISOString(),
        scheduledAt: scheduledAt.toISOString(),
      }),
      { at: now, whenChanged: true },
    ),
    requestSyncStatement(db, now),
  ]);
  const row = await requireSchedule(db, pending.id);
  if (row.status !== "pending" || row.scheduledAt.getTime() !== scheduledAt.getTime()) {
    throw invalidTransition("bekleyen zamanlama bu arada değişti; yeniden deneyin.");
  }
  return row;
}

/** The audit fact of a schedule action (paket 1.3). */
function scheduleFact(
  action: "schedule.create" | "schedule.move" | "schedule.cancel" | "schedule.publish_now",
  schedule: {
    id: string;
    brandId: string;
    contentId: string;
    platform: string;
    socialAccountId: string;
  },
  detail: Record<string, unknown> = {},
): AuditFact {
  return {
    action,
    entityType: "schedule",
    entityId: schedule.id,
    brandId: schedule.brandId,
    detail: {
      contentId: schedule.contentId,
      platform: schedule.platform,
      socialAccountId: schedule.socialAccountId,
      ...detail,
    },
  };
}

/** Insert one schedule (shared by create and publish-now) after `checkSchedulable`. */
async function writeSchedule(
  db: Db,
  env: Env,
  checked: Awaited<ReturnType<typeof checkSchedulable>>,
  scheduledAt: Date,
  audit: { actor: AuditActor; action: "schedule.create" | "schedule.publish_now" },
) {
  const { content, current, account } = checked;
  const now = new Date();
  const holder = holderFields(env, now);
  const recorded = (id: string, whenChanged: boolean) =>
    auditStatement(
      db,
      audit.actor,
      scheduleFact(
        audit.action,
        {
          id,
          brandId: content.brandId,
          contentId: content.id,
          platform: account.platform,
          socialAccountId: account.id,
        },
        { scheduledAt: scheduledAt.toISOString(), version: current.version, retry: whenChanged },
      ),
      { at: now, whenChanged },
    );
  const markScheduled = db
    .update(contents)
    .set({ status: "scheduled", updatedAt: now })
    .where(and(eq(contents.id, content.id), eq(contents.status, content.status)));

  // Retry: a failed schedule of this post on this account is reused (same id, so the same
  // cloud order is replaced) instead of leaving it next to a new one. Its publish logs stay.
  const failed = await db.query.schedules.findFirst({
    where: and(
      eq(schedules.contentId, content.id),
      eq(schedules.socialAccountId, account.id),
      eq(schedules.status, "failed"),
    ),
    orderBy: [desc(schedules.updatedAt), desc(schedules.id)],
  });
  if (failed) {
    await db.batch([
      db
        .update(schedules)
        .set({
          versionId: current.id,
          contentHash: current.contentHash,
          scheduledAt,
          status: "pending",
          permalink: null,
          ...holder,
          ...freshPublishRun,
          lastError: null,
          // The same design keeps the local publisher's state, so the retry resumes and
          // reconciles with the platform (the failed try may have posted after all); a new
          // design starts from scratch.
          ...(failed.contentHash === current.contentHash ? {} : { publishState: null }),
          claimedAt: null,
          cancelledAt: null,
          ...revisionFields(env, now),
          updatedAt: now,
        })
        .where(and(eq(schedules.id, failed.id), eq(schedules.status, "failed"))),
      recorded(failed.id, true),
      markScheduled,
    ]);
    const reused = await requireSchedule(db, failed.id);
    if (reused.status !== "pending") throw conflict("the failed schedule changed meanwhile");
    return reused;
  }

  const id = newId();
  await db.batch([
    db.insert(schedules).values({
      id,
      contentId: content.id,
      brandId: content.brandId,
      platform: account.platform,
      socialAccountId: account.id,
      versionId: current.id,
      contentHash: current.contentHash,
      scheduledAt,
      status: "pending",
      ...holder,
      createdAt: now,
      updatedAt: now,
    }),
    recorded(id, false),
    markScheduled,
  ]);
  return requireSchedule(db, id);
}

/** Insert one schedule; throws the API's usual errors. */
async function insertSchedule(
  db: Db,
  env: Env,
  input: ScheduleInput,
  opts: { immediate: boolean },
  actor: AuditActor,
) {
  return writeSchedule(db, env, await checkSchedulable(db, env, input, opts), input.scheduledAt, {
    actor,
    action: "schedule.create",
  });
}

// --- plan → calendar (contract plan-schedule.ts) -----------------------------------------------

type AccountRow = typeof socialAccounts.$inferSelect;

/** The Turkish lines of a refusal (preflight issues when there are any). */
function problemLines(error: unknown): string[] {
  if (error instanceof ApiProblem && error.issues?.length) {
    return [...new Set(error.issues.map((i) => i.message))];
  }
  return [error instanceof Error ? error.message : String(error)];
}

/**
 * `POST /api/plans/{id}/schedule`: the APPROVED posts of an accepted plan on the plan's dates, at
 * the brand's best times, on the chosen accounts (contract plan-schedule.ts). Every target passes
 * `checkSchedulable` (approval, account, platform rules) before it is written; with `dryRun`
 * nothing is written. Unapproved posts are never scheduled.
 */
async function schedulePlan(
  db: Db,
  env: Env,
  planId: string,
  input: z.output<typeof PlanScheduleInput>,
  actor: AuditActor,
  nowMs = Date.now(),
): Promise<PlanScheduleResult> {
  const plan = await loadPlan(db, planId);
  if (plan.status !== "accepted") {
    throw invalidTransition("Plan henüz onaylanmadı; takvime yerleştirmeden önce planı onaylayın.");
  }
  let items = plan.items.filter((i) => i.status === "accepted");
  if (input.itemIds) {
    for (const id of input.itemIds) {
      if (!plan.items.some((i) => i.id === id)) throw notFound(`plan ${planId} item`, id);
    }
    const wanted = new Set(input.itemIds);
    items = items.filter((i) => wanted.has(i.id));
  }

  let accounts: AccountRow[] = [];
  if (input.socialAccountIds) {
    for (const id of new Set(input.socialAccountIds)) {
      const account = await requireSocialAccount(db, id);
      if (account.brandId !== plan.brandId) {
        throw conflict(`${account.handle}: hesap planın markasına ait değil.`);
      }
      if (account.status === "disabled") throw conflict(`${account.handle}: hesap devre dışı.`);
      accounts.push(account);
    }
  } else {
    accounts = await db
      .select()
      .from(socialAccounts)
      .where(and(eq(socialAccounts.brandId, plan.brandId), eq(socialAccounts.status, "connected")));
  }
  accounts.sort((a, b) => a.platform.localeCompare(b.platform) || a.handle.localeCompare(b.handle));

  const entries = new Map<string, PlanScheduleEntry>();
  const target = (
    account: AccountRow,
    status: PlanScheduleTarget["status"],
    scheduleId: string | null = null,
    errors: string[] = [],
  ): PlanScheduleTarget => ({
    socialAccountId: account.id,
    platform: account.platform,
    handle: account.handle,
    status,
    scheduleId,
    errors,
  });
  const skip = (
    item: (typeof items)[number],
    reason: PlanScheduleSkipReason,
    targets: PlanScheduleTarget[] = [],
  ) =>
    entries.set(item.id, {
      itemId: item.id,
      contentId: item.contentId,
      title: item.title,
      date: item.date,
      scheduledAt: null,
      targets,
      skipped: reason,
      note: PLAN_SCHEDULE_SKIP_TEXT[reason],
    });

  interface Candidate {
    item: (typeof items)[number];
    loaded: LoadedContent;
    todo: AccountRow[];
    already: PlanScheduleTarget[];
    /** An existing pending schedule's time: the new accounts go out with it. */
    keepAt: string | null;
  }
  const candidates: Candidate[] = [];
  for (const item of items) {
    if (!item.contentId) {
      skip(item, "no_content");
      continue;
    }
    let loaded: LoadedContent;
    try {
      loaded = await loadContent(db, item.contentId);
    } catch {
      skip(item, "no_content");
      continue;
    }
    const { row } = loaded;
    if (row.deletedAt) skip(item, "no_content");
    else if (row.status === "publishing" || row.status === "published") skip(item, "published");
    // THE APPROVAL GATE: only an approval that matches the current design is scheduled.
    else if (!statusIn(row.status, SCHEDULABLE_STATUSES) || !approvalMatchesCurrent(loaded)) {
      skip(item, "not_approved");
    } else if (!item.date) skip(item, "no_date");
    else {
      const targets = accounts.filter((a) => row.targetPlatforms.includes(a.platform));
      if (targets.length === 0) {
        skip(item, "no_account");
        continue;
      }
      const active = await db
        .select()
        .from(schedules)
        .where(
          and(
            eq(schedules.contentId, row.id),
            inArray(schedules.status, [...ACTIVE_SCHEDULE_STATUSES]),
          ),
        );
      const already = targets.flatMap((a) => {
        const s = active.find((x) => x.socialAccountId === a.id);
        return s ? [target(a, "already", s.id)] : [];
      });
      const todo = targets.filter((a) => !active.some((x) => x.socialAccountId === a.id));
      if (todo.length === 0) {
        skip(item, "already_scheduled", already);
        continue;
      }
      const pending = active
        .filter((x) => x.status === "pending" && x.scheduledAt.getTime() > nowMs + 15 * 60_000)
        .sort((a, b) => a.scheduledAt.getTime() - b.scheduledAt.getTime())[0];
      candidates.push({
        item,
        loaded,
        todo,
        already,
        keepAt: pending ? pending.scheduledAt.toISOString() : null,
      });
    }
  }

  // Times: the brand's best hour of each weekday, posts of one day `gapMinutes` apart; the
  // brand's pending schedules are taken already.
  const best = await bestTimesFor(db, plan.brandId, { days: 180 }, new Date(nowMs));
  const taken = await db
    .select({ at: schedules.scheduledAt })
    .from(schedules)
    .where(
      and(
        eq(schedules.brandId, plan.brandId),
        eq(schedules.status, "pending"),
        gte(schedules.scheduledAt, new Date(nowMs - 86_400_000)),
      ),
    );
  const placements = placeAtBestTimes(
    candidates
      .filter((c) => !c.keepAt)
      .sort((a, b) => (a.item.date ?? "").localeCompare(b.item.date ?? ""))
      .map((c) => ({ key: c.item.id, date: c.item.date })),
    best.suggestions,
    { now: new Date(nowMs), gapMinutes: input.gapMinutes, occupied: taken.map((t) => t.at) },
  );

  let written = 0;
  for (const c of candidates) {
    const placed = placements.get(c.item.id);
    const at = c.keepAt ?? placed?.at ?? null;
    if (!at) {
      skip(c.item, placed?.reason ?? "no_time", c.already);
      continue;
    }
    const scheduledAt = new Date(at);
    const targets: PlanScheduleTarget[] = [...c.already];
    for (const account of c.todo) {
      let checked: Awaited<ReturnType<typeof checkSchedulable>>;
      try {
        checked = await checkSchedulable(
          db,
          env,
          { contentId: c.loaded.row.id, socialAccountId: account.id, scheduledAt },
          { immediate: false },
        );
      } catch (error) {
        if (!(error instanceof ApiProblem)) throw error;
        targets.push(target(account, "blocked", null, problemLines(error)));
        continue;
      }
      if (input.dryRun) {
        targets.push(target(account, "ready"));
        continue;
      }
      try {
        const row = await writeSchedule(db, env, checked, scheduledAt, {
          actor,
          action: "schedule.create",
        });
        written++;
        targets.push(target(account, "scheduled", row.id));
      } catch (error) {
        if (!(error instanceof ApiProblem)) throw error;
        targets.push(target(account, "failed", null, problemLines(error)));
      }
    }
    const firstProblem = targets.find((t) => t.errors.length > 0);
    entries.set(c.item.id, {
      itemId: c.item.id,
      contentId: c.loaded.row.id,
      title: c.item.title,
      date: c.item.date,
      scheduledAt: at,
      targets,
      skipped: null,
      note: firstProblem ? `${firstProblem.handle}: ${firstProblem.errors.join(" ")}` : null,
    });
  }

  const list = items.flatMap((i) => entries.get(i.id) ?? []);
  const going = (e: PlanScheduleEntry) =>
    e.targets.filter((t) => t.status === "ready" || t.status === "scheduled").length;
  const counts = {
    posts: list.filter((e) => going(e) > 0).length,
    schedules: list.reduce((n, e) => n + going(e), 0),
    notApproved: list.filter((e) => e.skipped === "not_approved").length,
    skipped: list.filter((e) => e.skipped !== null && e.skipped !== "not_approved").length,
    problems: list.filter((e) =>
      e.targets.some((t) => t.status === "blocked" || t.status === "failed"),
    ).length,
  };
  if (written > 0) {
    // The posts' places in the feed are known now (Faz S).
    await queueSeriesProfile(env, plan.brandId, "schedule");
    await announceChange(env, scheduleChange(plan.brandId));
    await kickPublisher(env);
  }
  return {
    planId,
    dryRun: input.dryRun,
    basis: best.basis,
    basisNote: best.note,
    entries: list,
    counts,
    summary: planScheduleSummary(counts, input.dryRun),
  };
}

export const scheduleRoutes = createRouter()
  .openapi(
    createRoute({
      method: "get",
      path: "/api/schedules",
      tags,
      summary: "List schedules (by scheduled time, earliest first)",
      request: { query: ScheduleListQuery },
      responses: { 200: json(ScheduleList, "A page of schedules."), 400: errors[400] },
    }),
    async (c) => {
      const q = c.req.valid("query");
      const window = syncWindow(q.updatedSince);
      const values = appliesValueFilters(window);
      const where: SQL[] = [];
      if (q.brandId) where.push(eq(schedules.brandId, q.brandId));
      // An Admin: its brands' schedules only, in the SQL (lib/admin-scope.ts).
      pushScope(c, where, schedules.brandId);
      if (q.contentId) where.push(eq(schedules.contentId, q.contentId));
      if (q.socialAccountId) where.push(eq(schedules.socialAccountId, q.socialAccountId));
      // A delta sends every changed schedule (a cancelled or moved one too): the client filters.
      if (q.status && values) where.push(eq(schedules.status, q.status));
      if (q.from && values) where.push(gte(schedules.scheduledAt, new Date(q.from)));
      if (q.to && values) where.push(lt(schedules.scheduledAt, new Date(q.to)));
      if (window?.mode === "delta") where.push(gte(schedules.updatedAt, window.since));
      if (q.cursor) {
        const cur = decodeTimeCursor(q.cursor);
        if (!cur) throw badRequest("invalid cursor", [{ path: "cursor", message: "malformed" }]);
        const at = new Date(cur.ms);
        const after = or(
          gt(schedules.scheduledAt, at),
          and(eq(schedules.scheduledAt, at), gt(schedules.id, cur.id)),
        );
        if (after) where.push(after);
      }
      const db = createDb(c.env.DB);
      const rows = await db
        .select()
        .from(schedules)
        .where(and(...where))
        .orderBy(asc(schedules.scheduledAt), asc(schedules.id))
        .limit(q.limit + 1);
      return c.json(
        {
          ...toPage(rows, q.limit, toSchedule, (r) =>
            encodeTimeCursor(r.scheduledAt.getTime(), r.id),
          ),
          ...(await syncFields(db, "schedules", window, {
            scopeId: q.brandId,
            firstPage: !q.cursor,
            brandScope: brandScopeOf(c),
          })),
        },
        200,
      );
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/api/schedules",
      tags,
      summary: "Schedule approved content on one social account",
      description:
        "The content must be approved (or already scheduled / failed) and its approval must " +
        "still match the current version; the schedule freezes that version and hash. The " +
        "account must belong to the content's brand, not be disabled, and its platform must " +
        "be one of the content's target platforms. Moves the content to `scheduled`. A " +
        "`failed` schedule of the same content and account is reused (retry): it goes back " +
        "to `pending` with the new time and keeps its id, so its cloud order is replaced " +
        "instead of duplicated. An active (`pending` / `publishing`) schedule of the same " +
        "content and account refuses the request (409): move or cancel that one instead.",
      request: { body: jsonBody(ScheduleCreate) },
      responses: {
        201: json(Schedule, "Created."),
        400: errors[400],
        404: errors[404],
        409: errors[409],
      },
    }),
    async (c) => {
      const input = c.req.valid("json");
      const db = createDb(c.env.DB);
      const row = await insertSchedule(
        db,
        c.env,
        { ...input, scheduledAt: new Date(input.scheduledAt) },
        { immediate: false },
        await auditActor(db, c.get("principal")),
      );
      // The post's place in the feed is known now (Faz S).
      await queueSeriesProfile(c.env, row.brandId, "schedule");
      await announceChange(c.env, scheduleChange(row.brandId));
      await kickPublisher(c.env);
      return c.json(toSchedule(row), 201);
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/api/plans/{id}/schedule",
      tags,
      summary: "Schedule a plan's approved posts on its dates at the brand's best times",
      description:
        "Only an accepted plan. Every APPROVED post of the plan (its approval must still match " +
        "the current design) goes to the chosen accounts whose platform is one of its targets " +
        "(default: every connected account of the brand), on its item's date at the brand's best " +
        "hour of that weekday (`/api/brands/{id}/best-times`); posts of one day are " +
        "`gapMinutes` apart and pending schedules of the brand count as taken. Posts that are " +
        "not approved are never scheduled: they are listed and counted (`notApproved`). Every " +
        "account passes the same checks as `POST /api/schedules` (platform rules included). " +
        "`dryRun: true` is the preflight: nothing is written. A pending schedule of a post on an " +
        "account is left as it is (`already`); the post's other accounts get its time.",
      request: { params: IdParams, body: jsonBody(PlanScheduleInput) },
      responses: {
        200: json(PlanScheduleResult, "What was (or would be) scheduled, item by item."),
        400: errors[400],
        404: errors[404],
        409: errors[409],
      },
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      const input = c.req.valid("json");
      const db = createDb(c.env.DB);
      const result = await schedulePlan(
        db,
        c.env,
        id,
        input,
        await auditActor(db, c.get("principal")),
      );
      return c.json(PlanScheduleResult.parse(result), 200);
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/api/schedules/preflight",
      tags,
      summary: "Check platform rules for a content item on accounts before scheduling",
      description:
        "Runs the publishers' validators (JPEG for Instagram, aspect ratios, caption and " +
        "hashtag limits, carousel size, Reels duration, 30 Facebook Reels per Page in 24 hours " +
        "around `scheduledAt` …) on what the worker would publish. " +
        "Messages are Turkish. In local mode (no cloud publisher) Instagram/Facebook image " +
        "posts are refused: Meta downloads images from a public URL.",
      request: { body: jsonBody(SchedulePreflightInput) },
      responses: {
        200: json(SchedulePreflight, "Per-account result."),
        400: errors[400],
        404: errors[404],
      },
    }),
    async (c) => {
      const input = c.req.valid("json");
      const db = createDb(c.env.DB);
      const loaded = await loadContent(db, input.contentId);
      const { mode, targets, contentErrors } = await runPreflight(
        db,
        c.env,
        loaded,
        input.socialAccountIds,
        input.scheduledAt ? new Date(input.scheduledAt) : undefined,
      );
      return c.json(
        {
          mode,
          ok: contentErrors.length === 0 && targets.length > 0 && targets.every((t) => t.ok),
          errors: contentErrors,
          targets,
        },
        200,
      );
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/api/schedules/publish-now",
      tags,
      summary: "Publish approved content now on accounts (schedule + schedule.publish job)",
      description:
        "Creates a schedule a few seconds from now per account and queues a `schedule.publish` " +
        "job for each. With a cloud publisher the worker hands it to the cloud at once. When " +
        "the cloud API publishes itself (`PublishingStatus.apiPublishes`) the schedule is due " +
        "now, no job is queued (`jobs` is empty) and the API publishes it within seconds, with " +
        "no Mac or worker involved. Every " +
        "account is checked (platform rules included) before any schedule is created. An " +
        "account that already has a `pending` schedule of the content has that schedule moved " +
        "to now instead of a new one; one that is `publishing` refuses the whole request (409).",
      request: { body: jsonBody(PublishNowInput) },
      responses: {
        201: json(PublishNowResult, "Created."),
        400: errors[400],
        404: errors[404],
        409: errors[409],
      },
    }),
    async (c) => {
      const input = c.req.valid("json");
      const db = createDb(c.env.DB);
      const accountIds = [...new Set(input.socialAccountIds)];
      // The API publishes it itself at once (its alarm); the worker needs a few seconds to pick it up.
      // Local mode with mirroring on: the cloud API publishes it as soon as the Mac mirrored it.
      const direct = cloudPublishes(c.env, await loadPublishingSettings(db));
      const scheduledAt = new Date(Date.now() + (direct ? 0 : 5_000));
      // Every account passes every check before anything is queued: a refusal on the second
      // account must not leave the first one publishing.
      const checked = [];
      for (const accountId of accountIds) {
        checked.push(
          await checkSchedulable(
            db,
            c.env,
            { contentId: input.contentId, socialAccountId: accountId, scheduledAt },
            { immediate: true },
          ),
        );
      }
      const created = [];
      const jobs = [];
      const actor = await auditActor(db, c.get("principal"));
      for (const ok of checked) {
        const row = ok.pending
          ? await advanceSchedule(db, c.env, ok.pending, scheduledAt, actor)
          : await writeSchedule(db, c.env, ok, scheduledAt, {
              actor,
              action: "schedule.publish_now",
            });
        created.push(toSchedule(row));
        // No worker job: the API's publisher takes it (a worker must never get it).
        if (direct) continue;
        jobs.push(
          await createJob(
            c.env,
            JobCreate.parse({
              type: "schedule.publish",
              brandId: row.brandId,
              contentId: row.contentId,
              payload: { scheduleId: row.id },
              priority: 20,
            }),
          ),
        );
      }
      await announceChange(c.env, scheduleChange(created[0]?.brandId));
      await kickPublisher(c.env);
      return c.json({ schedules: created, jobs }, 201);
    },
  )
  .openapi(
    createRoute({
      method: "patch",
      path: "/api/schedules/{id}",
      tags,
      summary: "Move a pending schedule to another time (calendar drag)",
      description:
        "Only `pending` schedules move, and only into the future. A schedule already at the " +
        "cloud publisher is pushed again by the worker with the new time.",
      request: { params: IdParams, body: jsonBody(ScheduleUpdate) },
      responses: {
        200: json(Schedule, "Moved."),
        400: errors[400],
        404: errors[404],
        409: errors[409],
      },
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      const input = c.req.valid("json");
      const db = createDb(c.env.DB);
      const schedule = await requireSchedule(db, id);
      if (schedule.status !== "pending") {
        throw invalidTransition(
          `schedule is ${schedule.status}; only pending schedules can be moved`,
        );
      }
      const scheduledAt = new Date(input.scheduledAt);
      if (scheduledAt.getTime() <= Date.now()) {
        throw badRequest("scheduledAt must be in the future", [
          { path: "scheduledAt", message: "in the past" },
        ]);
      }
      const loaded = await loadContent(db, schedule.contentId);
      assertNotTrashed(loaded.row);
      const preflight = await runPreflight(
        db,
        c.env,
        loaded,
        [schedule.socialAccountId],
        scheduledAt,
        schedule.id,
      );
      const target = preflight.targets[0];
      if (target && !target.ok) {
        throw badRequest(
          `${target.handle}: ${target.errors.map((e) => e.message).join(" ")}`,
          target.errors.map((e) => ({ path: e.path || "scheduledAt", message: e.message })),
        );
      }
      const now = new Date();
      const actor = await auditActor(db, c.get("principal"));
      await db.batch([
        db
          .update(schedules)
          .set({
            scheduledAt,
            // The cloud copy has the old time until the worker pushes it again (the API's own
            // schedules read the new time themselves).
            ...movedFields(schedule, now),
            ...revisionFields(c.env, now),
            updatedAt: now,
          })
          .where(and(eq(schedules.id, id), eq(schedules.status, "pending"))),
        auditStatement(
          db,
          actor,
          scheduleFact("schedule.move", schedule, {
            from: schedule.scheduledAt.toISOString(),
            to: scheduledAt.toISOString(),
          }),
          { at: now, whenChanged: true },
        ),
        requestSyncStatement(db, now),
      ]);
      const row = await requireSchedule(db, id);
      if (row.status !== "pending" || row.scheduledAt.getTime() !== scheduledAt.getTime()) {
        throw invalidTransition("schedule is no longer pending");
      }
      await announceChange(c.env, scheduleChange(row.brandId));
      await kickPublisher(c.env);
      return c.json(toSchedule(row), 200);
    },
  )
  .openapi(
    createRoute({
      method: "get",
      path: "/api/schedules/{id}",
      tags,
      summary: "Get a schedule",
      request: { params: IdParams },
      responses: { 200: json(Schedule, "The schedule."), 404: errors[404] },
    }),
    async (c) => {
      const row = await requireSchedule(createDb(c.env.DB), c.req.valid("param").id);
      return c.json(toSchedule(row), 200);
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/api/schedules/{id}/cancel",
      tags,
      summary: "Cancel a pending schedule",
      description:
        "Only `pending` schedules can be cancelled. When the content has no other active " +
        "schedule it returns from `scheduled` to `approved`. Asks the worker for an immediate " +
        "sync, so an order already at the cloud publisher is cancelled there right away.",
      request: { params: IdParams },
      responses: { 200: json(Schedule, "Cancelled."), 404: errors[404], 409: errors[409] },
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      const db = createDb(c.env.DB);
      const schedule = await requireSchedule(db, id);
      if (schedule.status !== "pending") {
        throw invalidTransition(
          `schedule is ${schedule.status}; only pending schedules can be cancelled`,
        );
      }
      const now = new Date();
      const actor = await auditActor(db, c.get("principal"));
      const stmts: Batch = [
        db
          .update(schedules)
          .set({
            status: "cancelled",
            cancelledAt: now,
            ...revisionFields(c.env, now),
            updatedAt: now,
          })
          .where(and(eq(schedules.id, id), eq(schedules.status, "pending"))),
        // Right after the cancel: recorded only when this request cancelled it.
        auditStatement(
          db,
          actor,
          scheduleFact("schedule.cancel", schedule, {
            scheduledAt: schedule.scheduledAt.toISOString(),
          }),
          { at: now, whenChanged: true },
        ),
        db
          .update(contents)
          .set({ status: "approved", updatedAt: now })
          .where(
            and(
              eq(contents.id, schedule.contentId),
              eq(contents.status, "scheduled"),
              notExists(
                db
                  .select({ id: schedules.id })
                  .from(schedules)
                  .where(
                    and(
                      eq(schedules.contentId, schedule.contentId),
                      ne(schedules.id, id),
                      inArray(schedules.status, [...ACTIVE_SCHEDULE_STATUSES]),
                    ),
                  ),
              ),
            ),
          ),
        requestSyncStatement(db, now),
      ];
      await db.batch(stmts);
      await announceChange(c.env, scheduleChange(schedule.brandId));
      await kickPublisher(c.env);
      return c.json(toSchedule(await requireSchedule(db, id)), 200);
    },
  )
  .openapi(
    createRoute({
      method: "get",
      path: "/api/schedules/{id}/logs",
      tags,
      summary: "List publish attempts for a schedule (oldest first)",
      request: { params: IdParams, query: PublishLogListQuery },
      responses: {
        200: json(PublishLogList, "A page of publish log entries."),
        400: errors[400],
        404: errors[404],
      },
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      const { limit, cursor } = c.req.valid("query");
      const db = createDb(c.env.DB);
      await requireSchedule(db, id);
      const where: SQL[] = [eq(publishLogs.scheduleId, id)];
      if (cursor) where.push(gt(publishLogs.id, cursor));
      const rows = await db
        .select()
        .from(publishLogs)
        .where(and(...where))
        .orderBy(asc(publishLogs.id))
        .limit(limit + 1);
      return c.json(
        toPage(rows, limit, toPublishLog, (r) => r.id),
        200,
      );
    },
  );
