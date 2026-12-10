import type { BrandAiSpend, JobType, WorkerBrandBudget } from "@studio/contract";
import { and, eq, gte, inArray, isNotNull, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { agentRuns, aiUsage, brands, conversations, jobs } from "../db/schema.ts";
import {
  budgetExhausted,
  loadSettings,
  periodStarts,
  roundUsd,
  sumTotals,
  toTotals,
} from "./ai-keys.ts";
import { ApiProblem } from "./errors.ts";

/*
 * BRAND CAP (contract ai.ts): an optional monthly AI spend cap per brand (`brands.ai_monthly_cap_usd`,
 * set by the owner only). Spend is attributed to a brand when the worker reports it
 * (`POST /api/worker/ai/usage`): the API derives `ai_usage.brand_id` from the record's job (its
 * brand) or agent run (its conversation's brand), never from the worker. Two locks:
 *
 *   1. the API refuses NEW paid jobs of a brand whose month's spend reached its cap
 *      (`assertBrandBudget` in `createJob`: 409 `brand_budget_exhausted`, Turkish message);
 *   2. the worker reserves paid calls against the brand's cap too (`WorkerAiSettings.brandBudgets`,
 *      apps/worker ai/policy.ts), so work already queued stops at the cap.
 *
 * The owner's overall budget (`ai_settings`) applies on top (U8, contract ai.ts OVERALL BUDGET):
 * with "Bütçe dolunca dur" on and the month's spend at the budget, the API refuses the same new
 * paid work with 409 `ai_budget_exhausted` (`assertAiBudget`); the worker stops queued work.
 * `assertPaidWorkAllowed` applies both locks (job creation, plan generation).
 */

/** The month the server-side checks count in: Europe/Istanbul (UTC+3, no DST). */
export const BRAND_CAP_TZ_OFFSET = -180;

/**
 * Job types that spend on paid AI services (the brand cap and the overall budget refuse new ones
 * once reached).
 */
export const PAID_JOB_TYPES: ReadonlySet<JobType> = new Set<JobType>([
  "content.generate",
  "image.generate",
  "image.layers",
  "image.edit",
  "image.batch_submit",
  "brand.analyze",
  "brand.skill_draft",
  "content.check",
  "comments.suggest",
  "content.details",
  "brand.series_profile",
  "canvas.create",
  "canvas.session",
  "product.label_read",
  "music.generate",
]);

export async function brandCap(db: Db, brandId: string): Promise<number | null> {
  const row = await db.query.brands.findFirst({
    columns: { aiMonthlyCapUsd: true },
    where: eq(brands.id, brandId),
  });
  return row?.aiMonthlyCapUsd ?? null;
}

/** Recorded spend of a brand since `sinceMs`. */
export async function brandSpentSince(db: Db, brandId: string, sinceMs: number): Promise<number> {
  const [row] = await db
    .select({ costUsd: sql<number | null>`sum(${aiUsage.costUsd})` })
    .from(aiUsage)
    .where(and(eq(aiUsage.brandId, brandId), gte(aiUsage.occurredAt, new Date(sinceMs))));
  return roundUsd(Number(row?.costUsd ?? 0));
}

export function brandBudgetMessage(capUsd: number, spentUsd: number): string {
  const fmt = (v: number) => `${v.toFixed(2).replace(".", ",")} $`;
  return (
    `Bu markanın aylık yapay zekâ harcama tavanı doldu (${fmt(spentUsd)} / ${fmt(capUsd)}); ` +
    "yeni ücretli iş başlatılmadı. Tavanı süper admin (sahip) yükseltebilir ya da ay başında " +
    "yeniden açılır."
  );
}

/** 409 `brand_budget_exhausted` when `type` is paid and the brand's cap is reached. */
export async function assertBrandBudget(
  db: Db,
  brandId: string | null | undefined,
  type: JobType,
  nowMs = Date.now(),
): Promise<void> {
  if (!brandId || !PAID_JOB_TYPES.has(type)) return;
  const cap = await brandCap(db, brandId);
  if (cap === null) return;
  const spent = await brandSpentSince(db, brandId, periodStarts(nowMs, BRAND_CAP_TZ_OFFSET).month);
  if (spent >= cap) throw new ApiProblem("brand_budget_exhausted", brandBudgetMessage(cap, spent));
}

/** Recorded spend of every paid service since `sinceMs` (unpriced calls count 0). */
export async function totalSpentSince(db: Db, sinceMs: number): Promise<number> {
  const [row] = await db
    .select({ costUsd: sql<number | null>`sum(${aiUsage.costUsd})` })
    .from(aiUsage)
    .where(gte(aiUsage.occurredAt, new Date(sinceMs)));
  return roundUsd(Number(row?.costUsd ?? 0));
}

export function aiBudgetMessage(monthlyUsd: number, spentUsd: number): string {
  const fmt = (v: number) => `${v.toFixed(2).replace(".", ",")} $`;
  return (
    `Aylık yapay zekâ bütçesi doldu (${fmt(spentUsd)} / ${fmt(monthlyUsd)}) ve “Bütçe dolunca ` +
    "dur” açık; yeni ücretli iş başlatılmadı. Süper admin (sahip) Ayarlar → Kullanım'dan " +
    "bütçeyi yükseltebilir ya da durdurmayı kapatabilir; bütçe ay başında yeniden açılır."
  );
}

/**
 * 409 `ai_budget_exhausted` when `type` is paid, "Bütçe dolunca dur" is on and this month's spend
 * (every brand, Istanbul month) reached the owner's monthly budget.
 */
export async function assertAiBudget(db: Db, type: JobType, nowMs = Date.now()): Promise<void> {
  if (!PAID_JOB_TYPES.has(type)) return;
  const settings = await loadSettings(db);
  const monthlyUsd = settings?.geminiMonthlyBudgetUsd ?? null;
  if (!settings?.stopAtBudget || monthlyUsd === null) return;
  const spent = await totalSpentSince(db, periodStarts(nowMs, BRAND_CAP_TZ_OFFSET).month);
  if (budgetExhausted(monthlyUsd, spent, true)) {
    throw new ApiProblem("ai_budget_exhausted", aiBudgetMessage(monthlyUsd, spent));
  }
}

/** Both locks on new paid work: the brand's cap, then the owner's overall budget. */
export async function assertPaidWorkAllowed(
  db: Db,
  brandId: string | null | undefined,
  type: JobType,
  nowMs = Date.now(),
): Promise<void> {
  await assertBrandBudget(db, brandId, type, nowMs);
  await assertAiBudget(db, type, nowMs);
}

/** The caps the worker enforces (brands with a cap) and their spend since `monthStartMs`. */
export async function workerBrandBudgets(
  db: Db,
  monthStartMs: number,
): Promise<WorkerBrandBudget[]> {
  const capped = await db
    .select({ id: brands.id, cap: brands.aiMonthlyCapUsd })
    .from(brands)
    .where(isNotNull(brands.aiMonthlyCapUsd));
  if (capped.length === 0) return [];
  const spent = await db
    .select({ brandId: aiUsage.brandId, costUsd: sql<number | null>`sum(${aiUsage.costUsd})` })
    .from(aiUsage)
    .where(
      and(
        inArray(
          aiUsage.brandId,
          capped.map((b) => b.id),
        ),
        gte(aiUsage.occurredAt, new Date(monthStartMs)),
      ),
    )
    .groupBy(aiUsage.brandId);
  const byBrand = new Map(spent.map((r) => [r.brandId, roundUsd(Number(r.costUsd ?? 0))]));
  return capped.map((b) => ({
    brandId: b.id,
    monthlyUsd: b.cap ?? 0,
    spentUsd: byBrand.get(b.id) ?? 0,
  }));
}

/**
 * The brand of each usage record: its job's brand, else its run's conversation's brand (null when
 * neither has one). Read from the database, never from the worker.
 */
export async function usageBrands(
  db: Db,
  records: readonly { jobId: string | null; runId: string | null }[],
): Promise<{ byJob: Map<string, string | null>; byRun: Map<string, string | null> }> {
  const jobIds = [...new Set(records.flatMap((r) => (r.jobId ? [r.jobId] : [])))];
  const runIds = [...new Set(records.flatMap((r) => (r.runId ? [r.runId] : [])))];
  const byJob = new Map<string, string | null>();
  const byRun = new Map<string, string | null>();
  for (let i = 0; i < jobIds.length; i += 50) {
    const rows = await db
      .select({ id: jobs.id, brandId: jobs.brandId })
      .from(jobs)
      .where(inArray(jobs.id, jobIds.slice(i, i + 50)));
    for (const r of rows) byJob.set(r.id, r.brandId);
  }
  for (let i = 0; i < runIds.length; i += 50) {
    const rows = await db
      .select({ id: agentRuns.id, brandId: conversations.brandId })
      .from(agentRuns)
      .innerJoin(conversations, eq(conversations.id, agentRuns.conversationId))
      .where(inArray(agentRuns.id, runIds.slice(i, i + 50)));
    for (const r of rows) byRun.set(r.id, r.brandId);
  }
  return { byJob, byRun };
}

const totalsColumns = {
  costUsd: sql<number | null>`sum(${aiUsage.costUsd})`,
  calls: sql<number>`count(*)`,
  unpricedCalls: sql<number>`sum(case when ${aiUsage.costUsd} is null then 1 else 0 end)`,
  inputTokens: sql<number | null>`sum(${aiUsage.inputTokens})`,
  outputTokens: sql<number | null>`sum(${aiUsage.outputTokens})`,
  thoughtsTokens: sql<number | null>`sum(${aiUsage.thoughtsTokens})`,
};

/** `GET /api/brands/{id}/ai-spend`. */
export async function brandSpendSummary(
  db: Db,
  brandId: string,
  tzOffset: number,
  nowMs = Date.now(),
): Promise<BrandAiSpend> {
  const starts = periodStarts(nowMs, tzOffset);
  const [monthRows, todayRows, cap] = await Promise.all([
    db
      .select(totalsColumns)
      .from(aiUsage)
      .where(and(eq(aiUsage.brandId, brandId), gte(aiUsage.occurredAt, new Date(starts.month)))),
    db
      .select(totalsColumns)
      .from(aiUsage)
      .where(and(eq(aiUsage.brandId, brandId), gte(aiUsage.occurredAt, new Date(starts.day)))),
    brandCap(db, brandId),
  ]);
  const month = monthRows[0] ? toTotals(monthRows[0]) : sumTotals([]);
  const today = todayRows[0] ? toTotals(todayRows[0]) : sumTotals([]);
  const usedPercent =
    cap === null
      ? null
      : cap > 0
        ? Math.round((month.costUsd / cap) * 1000) / 10
        : month.costUsd > 0
          ? 100
          : 0;
  return {
    brandId,
    currency: "USD",
    today,
    month,
    monthlyCapUsd: cap,
    remainingUsd: cap === null ? null : roundUsd(cap - month.costUsd),
    usedPercent,
    warning: usedPercent !== null && usedPercent >= 80,
    exhausted: cap !== null && month.costUsd >= cap,
    dayStart: new Date(starts.day).toISOString(),
    monthStart: new Date(starts.month).toISOString(),
  };
}
