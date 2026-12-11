import { createRoute, type z } from "@hono/zod-openapi";
import {
  approvalEditBase,
  DEFAULT_JOB_MAX_ATTEMPTS,
  INTERNAL_JOB_TYPES,
  JOB_PAYLOAD_SCHEMAS,
  JOB_TYPE_REQUIREMENTS,
  Job,
  JobCreate,
  JobList,
  JobListQuery,
  JobStreamQuery,
} from "@studio/contract";
import { and, desc, eq, inArray, lt, type SQL } from "drizzle-orm";
import { createDb } from "../db/client.ts";
import { toJob } from "../db/mappers.ts";
import { approvalRequests, assets, conversations, jobs, schedules } from "../db/schema.ts";
import { brandScopeOf, isAdminSession, pushScope } from "../lib/admin-scope.ts";
import { assertPaidWorkAllowed } from "../lib/brand-budget.ts";
import { clientChatForbidden, isClientConversation } from "../lib/client-chat.ts";
import {
  ApiProblem,
  badRequest,
  conflict,
  invalidTransition,
  notFound,
  zodIssues,
} from "../lib/errors.ts";
import { newId } from "../lib/ids.ts";
import { computeRequirements } from "../lib/job-requirements.ts";
import { assertReelMusicTrack } from "../lib/music-library.ts";
import { toPage } from "../lib/pagination.ts";
import { createRouter, errors, IdParams, json, jsonBody } from "../lib/router.ts";
import type { Principal } from "../middleware/access.ts";
import { requireBrand } from "./brands.ts";
import { assertNotTrashed, loadContent } from "./contents.ts";

const tags = ["Jobs"];

/** The single Hub instance that dispatches jobs. */
export const hubStub = (env: Env) => env.HUB.getByName("main");

/**
 * Tag a live stream with who opened it, so revoking that access closes it (streams authenticate
 * only at upgrade): a paired device (G8), an account session and its account (paket 1.3).
 */
export function tagStream(target: URL, principal: Principal | undefined): void {
  if (principal?.kind === "device") target.searchParams.set("device", principal.deviceId);
  if (principal?.kind === "user") {
    target.searchParams.set("session", principal.sessionId);
    target.searchParams.set("user", principal.userId);
  }
  // An Admin: presence without the owner's infrastructure (hub.ts `scopedPresence`).
  if (isAdminSession(principal)) target.searchParams.set("scoped", "1");
}

/** Close the streams of ended account sessions or of a whole account (best effort). */
export async function closeAccountStreams(
  env: Env,
  target: { sessionIds?: string[]; userId?: string },
): Promise<void> {
  try {
    await hubStub(env).closeAccountSockets(target);
  } catch (error) {
    console.warn("api: could not close the streams of ended account sessions", error);
  }
}

/**
 * A picture a paid image job works on: an image (or logo) of the job's own brand, not in the
 * trash — 404 otherwise (another brand's as if it did not exist), 400 for a file that is no
 * picture. Checked before anything is paid.
 */
async function assertBrandPicture(
  db: ReturnType<typeof createDb>,
  brandId: string | undefined,
  value: unknown,
  path: string,
  notPicture: string,
): Promise<void> {
  const id = String(value ?? "");
  const row = await db.query.assets.findFirst({
    columns: { brandId: true, kind: true, deletedAt: true },
    where: eq(assets.id, id),
  });
  if (!row || row.brandId !== brandId || row.deletedAt) throw notFound("asset", id);
  if (row.kind !== "image" && row.kind !== "logo") {
    throw badRequest(`the asset at ${path} is not a picture`, [{ path, message: notPicture }]);
  }
}

/**
 * Validate and persist a job as `queued`, then tell the Hub. The row in D1 is
 * the commitment: if the notification fails (Hub unreachable), the Hub's
 * periodic sweep or the next worker `hello` still dispatches it.
 */
export async function createJob(
  env: Env,
  input: z.output<typeof JobCreate>,
  options: { allowInternal?: boolean } = {},
): Promise<Job> {
  const db = createDb(env.DB);
  // Third lock (lib/client-chat.ts): no work is started on behalf of a customer conversation
  // (generation, revisions… name the chat they report back to in `payload.conversationId`).
  const conversationId = input.payload?.conversationId;
  if (typeof conversationId === "string" && conversationId) {
    const conv = await db.query.conversations.findFirst({
      columns: { audience: true },
      where: eq(conversations.id, conversationId),
    });
    if (conv && isClientConversation(conv)) throw clientChatForbidden();
  }
  const needs = JOB_TYPE_REQUIREMENTS[input.type];
  if (!options.allowInternal && (INTERNAL_JOB_TYPES as readonly string[]).includes(input.type)) {
    throw badRequest(`${input.type} jobs are created by the API itself`, [
      {
        path: "type",
        message:
          input.type === "chat.turn"
            ? "send a message with POST /api/conversations/{id}/messages instead"
            : input.type === "instagram.import_history"
              ? "use POST /api/social-accounts/{id}/instagram-import instead"
              : "use POST /api/tools/{id}/install or /uninstall instead",
      },
    ]);
  }

  let brandId = input.brandId;
  if (input.contentId) {
    const { row } = await loadContent(db, input.contentId);
    assertNotTrashed(row);
    if (brandId && brandId !== row.brandId) {
      throw badRequest("contentId belongs to a different brand", [
        { path: "brandId", message: `content ${row.id} belongs to brand ${row.brandId}` },
      ]);
    }
    brandId = row.brandId;
  }
  if (brandId && !input.contentId) await requireBrand(db, brandId);
  if (needs.content && !input.contentId) {
    throw badRequest(`${input.type} jobs need a contentId`, [
      { path: "contentId", message: "required for this job type" },
    ]);
  }
  if (needs.brand && !brandId) {
    throw badRequest(`${input.type} jobs need a brandId`, [
      { path: "brandId", message: "required for this job type" },
    ]);
  }
  // The brand's monthly AI cap and the owner's overall budget with "Bütçe dolunca dur"
  // (lib/brand-budget.ts): no new paid work once either is reached.
  await assertPaidWorkAllowed(db, brandId, input.type);

  const payloadSchema = JOB_PAYLOAD_SCHEMAS[input.type];
  if (payloadSchema) {
    const parsed = payloadSchema.safeParse(input.payload);
    if (!parsed.success) {
      throw badRequest(
        `invalid payload for ${input.type}`,
        zodIssues(parsed.error).map((i) => ({
          ...i,
          path: `payload.${i.path}`.replace(/\.$/, ""),
        })),
      );
    }
  }

  // "Müziği değiştir" on a reel: only a general track or one of the post's own brand (404).
  if (input.type === "content.render") {
    const music = (input.payload.reel as { music?: { trackId?: unknown } } | undefined)?.music;
    if (music && typeof music.trackId === "string") {
      await assertReelMusicTrack(db, music.trackId, brandId);
    }
  }

  // "Katmanlara ayır" / "Alanı düzelt": only pictures of the job's own brand, before anything is
  // paid (404 for another brand's, as if it did not exist).
  if (input.type === "image.layers") {
    await assertBrandPicture(
      db,
      brandId,
      input.payload.sourceAssetId,
      "payload.sourceAssetId",
      "Yalnızca bir görsel katmanlara ayrılabilir.",
    );
  }
  // "Nesne seçimi" (free, Vision on the Mac): the same check, so another brand's picture is a 404.
  if (input.type === "image.segment") {
    await assertBrandPicture(
      db,
      brandId,
      input.payload.sourceAssetId,
      "payload.sourceAssetId",
      "Yalnızca bir görselde nesne seçilebilir.",
    );
  }
  if (input.type === "image.edit") {
    // Every mode but `generate` has a picture; area, erase and expand a mask (the payload's check).
    if (input.payload.baseAssetId !== undefined) {
      await assertBrandPicture(
        db,
        brandId,
        input.payload.baseAssetId,
        "payload.baseAssetId",
        "Yalnızca bir görsel düzeltilebilir.",
      );
    }
    if (input.payload.maskAssetId !== undefined) {
      await assertBrandPicture(
        db,
        brandId,
        input.payload.maskAssetId,
        "payload.maskAssetId",
        "Maske bir görsel olmalı.",
      );
    }
    // "Alanı düzelt" in the chat's viewer: the request's own picture, while it can be corrected.
    if (typeof input.payload.approvalId === "string") {
      const approvalId = input.payload.approvalId;
      const approval = await db.query.approvalRequests.findFirst({
        where: eq(approvalRequests.id, approvalId),
      });
      if (!approval || approval.brandId !== brandId) throw notFound("approval request", approvalId);
      const base = approvalEditBase(approval, String(input.payload.baseAssetId));
      if (!base) {
        throw conflict("Bu görsel artık düzeltilemez: reddedilmiş ya da yeniden üretilmiş.");
      }
      if (base !== input.payload.baseAssetId) {
        throw badRequest("the picture is not the approval request's", [
          { path: "payload.baseAssetId", message: "Düzeltilecek görsel bu onay isteğinin değil." },
        ]);
      }
    }
    const references = Array.isArray(input.payload.referenceAssetIds)
      ? input.payload.referenceAssetIds
      : [];
    for (const [i, id] of references.entries()) {
      await assertBrandPicture(
        db,
        brandId,
        id,
        `payload.referenceAssetIds.${i}`,
        "Referans bir görsel olmalı.",
      );
    }
  }

  if (input.type === "schedule.publish") {
    const scheduleId = String(input.payload.scheduleId ?? "");
    const scheduleRow = await db.query.schedules.findFirst({ where: eq(schedules.id, scheduleId) });
    if (!scheduleRow) throw notFound("schedule", scheduleId);
    if (scheduleRow.contentId !== input.contentId) {
      throw conflict(
        `schedule ${scheduleId} belongs to content ${scheduleRow.contentId}, not ${input.contentId}`,
      );
    }
    if (scheduleRow.status !== "pending") {
      throw invalidTransition(
        `schedule ${scheduleId} is ${scheduleRow.status}; only pending schedules can be published`,
      );
    }
    const activePublishJobs = await db
      .select({ id: jobs.id, payload: jobs.payload })
      .from(jobs)
      .where(and(eq(jobs.type, "schedule.publish"), inArray(jobs.status, ["queued", "running"])));
    if (activePublishJobs.some((j) => j.payload.scheduleId === scheduleId)) {
      throw conflict(`schedule ${scheduleId} already has an active publish job`);
    }
  }

  const now = new Date();
  // What a worker needs besides the type (lib/job-requirements.ts); the Hub matches it.
  const requirements = await computeRequirements(db, input.type, input.payload, input.contentId);
  const [row] = await db
    .insert(jobs)
    .values({
      id: newId(),
      type: input.type,
      status: "queued",
      brandId: brandId ?? null,
      contentId: input.contentId ?? null,
      payload: input.payload,
      requirements,
      priority: input.priority ?? 0,
      maxAttempts: input.maxAttempts ?? DEFAULT_JOB_MAX_ATTEMPTS,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  if (!row) throw new Error("insert returned no row");

  try {
    await hubStub(env).jobCreated(row.id);
  } catch (error) {
    console.warn(
      `api: could not notify the hub about job ${row.id}; the sweep will pick it up`,
      error,
    );
  }
  return toJob(row);
}

/** Upgrade to the Hub's client stream (see JobStreamMessage in the contract). */
async function openStream(
  env: Env,
  request: Request,
  query: z.output<typeof JobStreamQuery>,
  principal: Principal | undefined,
) {
  const target = new URL("https://hub.internal/clients");
  if (query.jobId) target.searchParams.set("jobId", query.jobId);
  if (query.brandId) target.searchParams.set("brandId", query.brandId);
  // A device's or session's sockets are tagged so revoking it closes them (G8, paket 1.3).
  tagStream(target, principal);
  return hubStub(env).fetch(target.toString(), { headers: request.headers });
}

export const jobRoutes = createRouter();

// Documented by hand: a WebSocket upgrade has no JSON response to validate.
jobRoutes.openAPIRegistry.registerPath({
  method: "get",
  path: "/api/jobs/stream",
  tags,
  summary: "Follow jobs live (WebSocket)",
  description:
    "WebSocket upgrade. Optional `jobId` (one job) or `brandId` (one brand); neither = all jobs. " +
    "The server sends `jobs.snapshot` first, then `job.updated` and `presence` frames " +
    "(schema `JobStreamMessage` in @studio/contract). Clients may send `ping`; reconnect and " +
    "use the new snapshot after a drop.",
  request: { query: JobStreamQuery },
  responses: {
    101: { description: "Switching protocols." },
    400: errors[400],
    404: errors[404],
    426: { description: "Not a WebSocket upgrade request." },
  },
});

// Registered before /api/jobs/{id} so "stream" is not taken for an id.
jobRoutes.get("/api/jobs/stream", async (c) => {
  if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") {
    return c.text("Expected WebSocket upgrade", 426);
  }
  const parsed = JobStreamQuery.safeParse(c.req.query());
  if (!parsed.success) throw badRequest("invalid request query", zodIssues(parsed.error));
  const query = parsed.data;
  const db = createDb(c.env.DB);
  if (query.jobId) {
    const row = await db.query.jobs.findFirst({ where: eq(jobs.id, query.jobId) });
    if (!row) throw notFound("job", query.jobId);
  }
  if (query.brandId) await requireBrand(db, query.brandId);
  // An Admin follows one brand of its own or one job of it (the ids were checked against its
  // brands by lib/admin-scope.ts); "every job" would include other brands.
  if (brandScopeOf(c) !== null && !query.jobId && !query.brandId) {
    throw new ApiProblem("forbidden", "Canlı iş akışı için kendi markanızı seçin (brandId).");
  }
  return openStream(c.env, c.req.raw, query, c.get("principal"));
});

jobRoutes
  .openapi(
    createRoute({
      method: "get",
      path: "/api/jobs",
      tags,
      summary: "List jobs (newest first)",
      request: { query: JobListQuery },
      responses: { 200: json(JobList, "A page of jobs."), 400: errors[400] },
    }),
    async (c) => {
      const { limit, cursor, brandId, contentId, status, type } = c.req.valid("query");
      const where: SQL[] = [];
      if (brandId) where.push(eq(jobs.brandId, brandId));
      if (contentId) where.push(eq(jobs.contentId, contentId));
      if (status) where.push(eq(jobs.status, status));
      if (type) where.push(eq(jobs.type, type));
      if (cursor) where.push(lt(jobs.id, cursor));
      // An Admin: its brands' jobs only (brandless jobs are the owner's), in the SQL.
      pushScope(c, where, jobs.brandId);
      const rows = await createDb(c.env.DB)
        .select()
        .from(jobs)
        .where(and(...where))
        .orderBy(desc(jobs.id))
        .limit(limit + 1);
      return c.json(
        toPage(rows, limit, toJob, (r) => r.id),
        200,
      );
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/api/jobs",
      tags,
      summary: "Create a job",
      description:
        "Stores the job as `queued` and notifies the Hub, which dispatches it to the Mac worker " +
        "now or as soon as one connects (priority desc, then FIFO).",
      request: { body: jsonBody(JobCreate) },
      responses: {
        201: json(Job, "Created."),
        400: errors[400],
        404: errors[404],
        409: errors[409],
      },
    }),
    async (c) => {
      const input = c.req.valid("json");
      // An Admin (or an admin's agent run): brand work only; brandless job types (syncs of every
      // account, demo, media backfill) are the owner's.
      if (brandScopeOf(c) !== null && !JOB_TYPE_REQUIREMENTS[input.type].brand) {
        throw new ApiProblem(
          "forbidden",
          "Bu iş türünü yalnızca süper admin (sahip) başlatabilir.",
        );
      }
      const job = await createJob(c.env, input);
      return c.json(job, 201);
    },
  )
  .openapi(
    createRoute({
      method: "get",
      path: "/api/jobs/{id}",
      tags,
      summary: "Get a job",
      request: { params: IdParams },
      responses: { 200: json(Job, "The job."), 404: errors[404] },
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      const row = await createDb(c.env.DB).query.jobs.findFirst({ where: eq(jobs.id, id) });
      if (!row) throw notFound("job", id);
      return c.json(toJob(row), 200);
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/api/jobs/{id}/cancel",
      tags,
      summary: "Cancel a job",
      description:
        "A queued job is cancelled at once. A running job gets `cancelRequestedAt` and stays " +
        "`running` until the worker confirms (or the cancel grace period passes); follow it on " +
        "the stream. 409 `invalid_transition` when the job already finished.",
      request: { params: IdParams },
      responses: {
        200: json(Job, "The job after the cancel request."),
        404: errors[404],
        409: errors[409],
      },
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      const result = await hubStub(c.env).cancelJob(id);
      if ("job" in result) return c.json(Job.parse(result.job), 200);
      if (result.reason === "not_found") throw notFound("job", id);
      throw invalidTransition(`job ${id} is already ${result.status}`);
    },
  );
