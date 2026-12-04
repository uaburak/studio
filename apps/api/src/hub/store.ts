import {
  and,
  asc,
  count,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lte,
  min,
  type SQL,
  sql,
} from "drizzle-orm";
import type { Db } from "../db/client.ts";
import type { JobRow } from "../db/mappers.ts";
import { jobs } from "../db/schema.ts";

/** Most queued rows one dispatch looks at for a worker when requirements filter them. */
const QUEUE_SCAN_LIMIT = 500;

/**
 * D1 access for the Hub. D1 is the source of truth for jobs; every state
 * change here is a conditional UPDATE ... WHERE status = <expected> RETURNING,
 * so a duplicate message, a retried alarm or a restarted Hub can never apply
 * a transition twice. A `undefined` return means "the row was not in the
 * expected state" (already handled, or never ours).
 */
export class JobStore {
  constructor(private readonly db: Db) {}

  async get(id: string): Promise<JobRow | undefined> {
    return this.db.query.jobs.findFirst({ where: eq(jobs.id, id) });
  }

  async getMany(ids: string[]): Promise<JobRow[]> {
    if (ids.length === 0) return [];
    return this.db.select().from(jobs).where(inArray(jobs.id, ids));
  }

  /**
   * Next queued jobs for a worker with these capabilities: priority desc, then FIFO. With
   * `accept` (job requirements, worker-features.ts) rows it refuses are skipped, so a waiting
   * Wecra job never hides the HTML job behind it: the queue is read page by page until `limit`
   * rows are accepted (at most `QUEUE_SCAN_LIMIT` rows looked at).
   */
  async nextQueued(
    types: string[],
    limit: number,
    accept?: (row: JobRow) => boolean,
  ): Promise<JobRow[]> {
    if (types.length === 0 || limit <= 0) return [];
    const where = and(eq(jobs.status, "queued"), inArray(jobs.type, types));
    if (!accept) {
      return this.db
        .select()
        .from(jobs)
        .where(where)
        .orderBy(desc(jobs.priority), asc(jobs.id))
        .limit(limit);
    }
    const out: JobRow[] = [];
    const page = Math.max(limit, 50);
    for (let offset = 0; offset < QUEUE_SCAN_LIMIT && out.length < limit; offset += page) {
      const rows = await this.db
        .select()
        .from(jobs)
        .where(where)
        .orderBy(desc(jobs.priority), asc(jobs.id))
        .limit(page)
        .offset(offset);
      for (const row of rows) {
        if (out.length >= limit) break;
        if (accept(row)) out.push(row);
      }
      if (rows.length < page) break;
    }
    return out;
  }

  /** Queued jobs that carry requirements (to tell why they wait). */
  async queuedWithRequirements(limit = QUEUE_SCAN_LIMIT): Promise<JobRow[]> {
    return this.db
      .select()
      .from(jobs)
      .where(and(eq(jobs.status, "queued"), isNotNull(jobs.requirements)))
      .orderBy(desc(jobs.priority), asc(jobs.id))
      .limit(limit);
  }

  /** Every queued job, most urgent first (cloud mode: what the API runs itself, what waits). */
  async queuedForReview(limit = QUEUE_SCAN_LIMIT): Promise<JobRow[]> {
    return this.db
      .select()
      .from(jobs)
      .where(eq(jobs.status, "queued"))
      .orderBy(desc(jobs.priority), asc(jobs.id))
      .limit(limit);
  }

  /** A queued job's progress message (why it waits); `undefined` when it is no longer queued. */
  setQueuedMessage(id: string, message: string | null, now: number) {
    return this.one(
      this.db
        .update(jobs)
        .set({ progressMessage: message, updatedAt: new Date(now) })
        .where(and(eq(jobs.id, id), eq(jobs.status, "queued")))
        .returning(),
    );
  }

  async runningFor(workerId: string): Promise<JobRow[]> {
    return this.db
      .select()
      .from(jobs)
      .where(and(eq(jobs.status, "running"), eq(jobs.workerId, workerId)));
  }

  async running(limit = 100): Promise<JobRow[]> {
    return this.db
      .select()
      .from(jobs)
      .where(eq(jobs.status, "running"))
      .orderBy(asc(jobs.id))
      .limit(limit);
  }

  async queueLength(): Promise<number> {
    const [row] = await this.db.select({ n: count() }).from(jobs).where(eq(jobs.status, "queued"));
    return row?.n ?? 0;
  }

  /** Jobs for a stream snapshot, newest first. */
  async recent(filter: { jobId?: string; brandId?: string }, limit: number): Promise<JobRow[]> {
    const where: SQL[] = [];
    if (filter.jobId) where.push(eq(jobs.id, filter.jobId));
    if (filter.brandId) where.push(eq(jobs.brandId, filter.brandId));
    return this.db
      .select()
      .from(jobs)
      .where(and(...where))
      .orderBy(desc(jobs.id))
      .limit(limit);
  }

  async expiredLeases(now: number): Promise<JobRow[]> {
    return this.db
      .select()
      .from(jobs)
      .where(and(eq(jobs.status, "running"), lte(jobs.leaseExpiresAt, new Date(now))));
  }

  async nextLeaseDeadline(): Promise<number | null> {
    const [row] = await this.db
      .select({ at: min(jobs.leaseExpiresAt) })
      .from(jobs)
      .where(eq(jobs.status, "running"));
    const at = row?.at;
    return at ? at.getTime() : null;
  }

  // --- transitions -------------------------------------------------------------

  /** queued -> running (assigned, not yet acknowledged). Consumes an attempt; refunded if never acked. */
  claim(id: string, workerId: string, now: number, ackDeadline: number) {
    return this.one(
      this.db
        .update(jobs)
        .set({
          status: "running",
          workerId,
          attempts: sql`${jobs.attempts} + 1`,
          dispatchedAt: new Date(now),
          ackedAt: null,
          leaseExpiresAt: new Date(ackDeadline),
          // A waiting reason ("Bekliyor: Mac'teki Studio açılınca …") ends with the dispatch.
          progressMessage: null,
          updatedAt: new Date(now),
        })
        .where(and(eq(jobs.id, id), eq(jobs.status, "queued")))
        .returning(),
    );
  }

  /**
   * The worker confirmed it holds the job (ack, progress or heartbeat).
   * Starts/extends the lease, except after a cancel request: then the cancel
   * grace deadline stays in force.
   */
  touch(
    id: string,
    workerId: string,
    now: number,
    leaseUntil: number,
    progress?: { value: number; message: string | null },
  ) {
    return this.one(
      this.db
        .update(jobs)
        .set({
          ackedAt: sql`coalesce(${jobs.ackedAt}, ${now})`,
          startedAt: sql`coalesce(${jobs.startedAt}, ${now})`,
          leaseExpiresAt: sql`case when ${jobs.cancelRequestedAt} is null then ${leaseUntil} else ${jobs.leaseExpiresAt} end`,
          updatedAt: new Date(now),
          ...(progress ? { progress: progress.value, progressMessage: progress.message } : {}),
        })
        .where(and(eq(jobs.id, id), eq(jobs.status, "running"), eq(jobs.workerId, workerId)))
        .returning(),
    );
  }

  /**
   * Worker holds the job again (after a reconnect, or it reports on it) although the Hub had
   * requeued it. The attempt goes on: its count stays (at least 1, an unacked requeue refunded it).
   */
  reclaim(id: string, workerId: string, now: number, leaseUntil: number) {
    return this.one(
      this.db
        .update(jobs)
        .set({
          status: "running",
          attempts: sql`max(${jobs.attempts}, 1)`,
          ackedAt: new Date(now),
          dispatchedAt: sql`coalesce(${jobs.dispatchedAt}, ${now})`,
          leaseExpiresAt: new Date(leaseUntil),
          updatedAt: new Date(now),
        })
        .where(and(eq(jobs.id, id), eq(jobs.status, "queued"), eq(jobs.workerId, workerId)))
        .returning(),
    );
  }

  /**
   * A fresh (not yet acked) dispatch reached a worker that was still running the job: the
   * re-dispatch is not a new attempt, give back the one `claim` counted (C-10).
   */
  refundResumed(id: string, workerId: string, now: number) {
    return this.one(
      this.db
        .update(jobs)
        .set({ attempts: sql`max(${jobs.attempts} - 1, 1)`, updatedAt: new Date(now) })
        .where(
          and(
            eq(jobs.id, id),
            eq(jobs.status, "running"),
            eq(jobs.workerId, workerId),
            isNull(jobs.ackedAt),
          ),
        )
        .returning(),
    );
  }

  /**
   * After the Hub itself was suspended (the Mac slept): give every running job whose lease ran
   * out meanwhile one more lease, so its worker can check in before it is requeued.
   */
  async extendExpiredLeases(now: number, leaseUntil: number): Promise<number> {
    const rows = await this.db
      .update(jobs)
      .set({ leaseExpiresAt: new Date(leaseUntil) })
      .where(and(eq(jobs.status, "running"), lte(jobs.leaseExpiresAt, new Date(now))))
      .returning({ id: jobs.id });
    return rows.length;
  }

  /** running -> queued. `refundAttempt` when the attempt never really started (no ack, or released). */
  requeue(id: string, now: number, opts: { refundAttempt: boolean; error?: string | null }) {
    return this.one(
      this.db
        .update(jobs)
        .set({
          status: "queued",
          ...(opts.refundAttempt ? { attempts: sql`max(${jobs.attempts} - 1, 0)` } : {}),
          leaseExpiresAt: null,
          dispatchedAt: null,
          ackedAt: null,
          progress: null,
          progressMessage: null,
          ...(opts.error !== undefined ? { error: opts.error } : {}),
          updatedAt: new Date(now),
        })
        .where(and(eq(jobs.id, id), eq(jobs.status, "running")))
        .returning(),
    );
  }

  /** queued|running -> terminal. The first caller wins; later ones get undefined. */
  finish(
    id: string,
    now: number,
    result:
      | { status: "succeeded"; output: Record<string, unknown> | null }
      | { status: "failed"; error: string }
      | { status: "cancelled"; error?: string | null },
  ) {
    return this.one(
      this.db
        .update(jobs)
        .set({
          status: result.status,
          ...(result.status === "succeeded"
            ? { output: result.output, error: null, progress: 1 }
            : { error: result.error ?? null }),
          leaseExpiresAt: null,
          finishedAt: new Date(now),
          updatedAt: new Date(now),
        })
        .where(and(eq(jobs.id, id), inArray(jobs.status, ["queued", "running"])))
        .returning(),
    );
  }

  /** queued -> cancelled. */
  cancelQueued(id: string, now: number) {
    return this.one(
      this.db
        .update(jobs)
        .set({
          status: "cancelled",
          cancelRequestedAt: new Date(now),
          finishedAt: new Date(now),
          updatedAt: new Date(now),
        })
        .where(and(eq(jobs.id, id), eq(jobs.status, "queued")))
        .returning(),
    );
  }

  /** Mark a running job for cancellation; the lease shrinks to the cancel grace deadline. */
  requestCancel(id: string, now: number, graceUntil: number) {
    return this.one(
      this.db
        .update(jobs)
        .set({
          cancelRequestedAt: sql`coalesce(${jobs.cancelRequestedAt}, ${now})`,
          leaseExpiresAt: sql`min(coalesce(${jobs.leaseExpiresAt}, ${graceUntil}), ${graceUntil})`,
          updatedAt: new Date(now),
        })
        .where(and(eq(jobs.id, id), eq(jobs.status, "running")))
        .returning(),
    );
  }

  /** Extend leases of jobs the worker says it still runs (cancel-pending jobs excluded). */
  async renew(workerId: string, ids: string[], now: number, leaseUntil: number): Promise<void> {
    if (ids.length === 0) return;
    await this.db
      .update(jobs)
      .set({
        ackedAt: sql`coalesce(${jobs.ackedAt}, ${now})`,
        startedAt: sql`coalesce(${jobs.startedAt}, ${now})`,
        leaseExpiresAt: new Date(leaseUntil),
      })
      .where(
        and(
          inArray(jobs.id, ids),
          eq(jobs.status, "running"),
          eq(jobs.workerId, workerId),
          isNull(jobs.cancelRequestedAt),
        ),
      );
  }

  private async one(query: Promise<JobRow[]>): Promise<JobRow | undefined> {
    const rows = await query;
    return rows[0];
  }
}
