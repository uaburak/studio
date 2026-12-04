import { createRoute, z } from "@hono/zod-openapi";
import {
  AgentRun,
  ApiErrorBody,
  ClientCalendar,
  ClientCalendarQuery,
  ClientContent,
  ClientContentList,
  ClientContentListQuery,
  ClientRevisionCreate,
  ClientRevisionResult,
  DEFAULT_TENANT_ID,
  EntityId,
  MacRequestCreate,
  MacRequestQueued,
  PlanProposalPut,
  PlanProposalResult,
  RunComplete,
  RunFail,
  RunStart,
  TurnContext,
  TurnMessageResult,
  TurnOps,
  TurnWriteResult,
} from "@studio/contract";
import { and, eq } from "drizzle-orm";
import { runChat } from "../chat/command.ts";
import { turnContext, turnMessage, withBrandNotes } from "../chat/read.ts";
import { createDb, type Db } from "../db/client.ts";
import {
  agentRuns,
  brands,
  clientFeedback,
  clientShares,
  conversations,
  users,
} from "../db/schema.ts";
import { outOfScope, runScope } from "../lib/admin-scope.ts";
import { auditActor, auditStatement } from "../lib/audit.ts";
import { announceChange, clientShareChange } from "../lib/changes.ts";
import {
  clientChatForbidden,
  clientConversationOfRun,
  isClientConversation,
} from "../lib/client-chat.ts";
import { CLIENT_DECISION, shareVersion, toClientContent } from "../lib/client-portal.ts";
import { type ClientScope, loadVisibleContent } from "../lib/client-scope.ts";
import { ApiProblem, badRequest, invalidTransition, notFound } from "../lib/errors.ts";
import { newId } from "../lib/ids.ts";
import { enqueueMacRequest } from "../lib/mirror/settings.ts";
import { mirrorActive } from "../lib/mirror/tokens.ts";
import { isCloud } from "../lib/mode.ts";
import { createRouter, errors, json, jsonBody } from "../lib/router.ts";
import { requireWorkerToken } from "../middleware/worker-auth.ts";
import { listVisibleContents, visibleCalendar } from "./client.ts";

/*
 * The agent's side of a `chat.turn` job (the Mac worker, task A4):
 *
 *   start (attempt) -> context
 *   ops   (text.delta / part.set, batched)     -- any number of times
 *   plan  (create / replace the run's plan)    -- optional
 *   complete | fail
 *
 * Every write is refused once the run is cancelled or finished (409
 * `invalid_transition`), before `start` (409 `conflict`) and from a stale
 * attempt (409 `conflict`). Retrying any call is safe: deltas carry a
 * per-part seq, part.set / plan with the same content are no-ops, and
 * complete / fail on an already completed / failed run return it unchanged.
 */

const tags = ["Worker turn"];
const RunParams = z.object({ runId: EntityId });
const security = [{ workerToken: [] }];
const unauthorized = { description: "Missing or wrong worker token (plain text)." };

export const workerRunRoutes = createRouter();

workerRunRoutes.openAPIRegistry.registerComponent("securitySchemes", "workerToken", {
  type: "http",
  scheme: "bearer",
  description: "The WORKER_TOKEN shared secret (same as /api/hub).",
});

workerRunRoutes.use("/api/worker/*", requireWorkerToken);

workerRunRoutes
  .openapi(
    createRoute({
      method: "post",
      path: "/api/worker/runs/{runId}/start",
      tags,
      security,
      summary: "Start (or restart) a run and get the turn context",
      description:
        "`attempt` is the attempt number from `job.dispatch`. Queued -> running. Repeating it with " +
        "the same attempt only returns the context. A higher attempt (the job was retried) clears " +
        "the assistant message written by the previous attempt — unless that attempt already wrote " +
        "output (text, a tool step, a plan, a card): then the run is completed with a " +
        "`turn_interrupted` note (what was written stays) and the call answers 409 " +
        "`invalid_transition`, so the turn is not run again.",
      request: { params: RunParams, body: jsonBody(RunStart) },
      responses: {
        200: json(TurnContext, "The context for this turn."),
        400: errors[400],
        401: unauthorized,
        404: errors[404],
        409: errors[409],
      },
    }),
    async (c) => {
      const context = await runChat(c.env, {
        kind: "startRun",
        runId: c.req.valid("param").runId,
        attempt: c.req.valid("json").attempt,
      });
      return c.json(TurnContext.parse(await withBrandNotes(c.env.MEDIA, context)), 200);
    },
  )
  .openapi(
    createRoute({
      method: "get",
      path: "/api/worker/runs/{runId}/context",
      tags,
      security,
      summary: "Read the turn context again (no state change)",
      description: "Use it to pick up a question's answer while the run waits for it.",
      request: { params: RunParams },
      responses: {
        200: json(TurnContext, "The context."),
        401: unauthorized,
        404: errors[404],
      },
    }),
    async (c) => {
      const context = await turnContext(createDb(c.env.DB), c.req.valid("param").runId);
      return c.json(await withBrandNotes(c.env.MEDIA, context), 200);
    },
  )
  .openapi(
    createRoute({
      method: "get",
      path: "/api/worker/runs/{runId}/message",
      tags,
      security,
      summary: "Read the run and its assistant message (no state change)",
      description:
        "Cheaper than `context`: what the worker polls while a question or a consent card waits " +
        "for the owner. `message` is null before the first write.",
      request: { params: RunParams },
      responses: {
        200: json(TurnMessageResult, "The run and its message."),
        401: unauthorized,
        404: errors[404],
      },
    }),
    async (c) => {
      const result = await turnMessage(createDb(c.env.DB), c.req.valid("param").runId);
      return c.json(TurnMessageResult.parse(result), 200);
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/api/worker/runs/{runId}/ops",
      tags,
      security,
      summary: "Write to the run's assistant message (text deltas, parts)",
      description:
        "Ops apply in order, all or nothing. The assistant message is created by the first write. " +
        "`text.delta` appends to a text part (seq per part from 1; an applied seq is skipped, a gap " +
        "is 409). `part.set` appends at the next index or replaces a part of the same type. " +
        "Deltas are at most 16 KiB, a text part 100 KB, a message 512 KB (413 beyond).",
      request: { params: RunParams, body: jsonBody(TurnOps) },
      responses: {
        200: json(TurnWriteResult, "The run and the message after the ops."),
        400: errors[400],
        401: unauthorized,
        404: errors[404],
        409: errors[409],
        413: json(ApiErrorBody, "Too large (`payload_too_large`)."),
      },
    }),
    async (c) => {
      const result = await runChat(c.env, {
        kind: "applyOps",
        runId: c.req.valid("param").runId,
        input: c.req.valid("json"),
      });
      return c.json(TurnWriteResult.parse(result), 200);
    },
  )
  .openapi(
    createRoute({
      method: "put",
      path: "/api/worker/runs/{runId}/plan",
      tags,
      security,
      summary: "Create or replace the run's plan proposal",
      description:
        "First call: a new plan (other open plans of the conversation become `superseded`) and a " +
        "`plan_proposal` part on the assistant message. Later calls replace the same plan while it " +
        "is draft/proposed (revision + 1); an identical body changes nothing. Sets the " +
        "conversation's brand from `brandId` when it has none.",
      request: { params: RunParams, body: jsonBody(PlanProposalPut) },
      responses: {
        200: json(PlanProposalResult, "The plan and the assistant message."),
        400: errors[400],
        401: unauthorized,
        404: errors[404],
        409: errors[409],
      },
    }),
    async (c) => {
      const result = await runChat(c.env, {
        kind: "putPlan",
        runId: c.req.valid("param").runId,
        input: c.req.valid("json"),
      });
      return c.json(PlanProposalResult.parse(result), 200);
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/api/worker/runs/{runId}/complete",
      tags,
      security,
      summary: "Finish the run successfully (with model / usage)",
      request: { params: RunParams, body: jsonBody(RunComplete) },
      responses: {
        200: json(AgentRun, "Completed."),
        400: errors[400],
        401: unauthorized,
        404: errors[404],
        409: errors[409],
      },
    }),
    async (c) => {
      const run = await runChat(c.env, {
        kind: "completeRun",
        runId: c.req.valid("param").runId,
        input: c.req.valid("json"),
      });
      return c.json(AgentRun.parse(run), 200);
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/api/worker/runs/{runId}/fail",
      tags,
      security,
      summary: "Finish the run with an error",
      description: "The error is also appended to the assistant message as an `error` part.",
      request: { params: RunParams, body: jsonBody(RunFail) },
      responses: {
        200: json(AgentRun, "Failed."),
        400: errors[400],
        401: unauthorized,
        404: errors[404],
        409: errors[409],
      },
    }),
    async (c) => {
      const run = await runChat(c.env, {
        kind: "failRun",
        runId: c.req.valid("param").runId,
        input: c.req.valid("json"),
      });
      return c.json(AgentRun.parse(run), 200);
    },
  );

// --- the agent in a customer conversation (client-chat.ts) ---------------------------------------
//
// What the agent may read and record while it answers a customer: the same reduced views the
// customer gets (posts sent to them or settled by the agency, the publishing calendar) of the
// conversation's brand only, and the customer's change request on such a post. Only for runs of
// customer conversations (403 for any other run); `clientRunGuard` already keeps such a run away
// from every other route.

const ClientContentParams = z.object({ runId: EntityId, id: EntityId });
const notClientRun = json(ApiErrorBody, "Not a run of a customer conversation (`forbidden`).");

/** The customer conversation of the run and the scope its customers have (its brand only). */
async function clientRunScope(db: Db, runId: string) {
  const run = await db.query.agentRuns.findFirst({ where: eq(agentRuns.id, runId) });
  if (!run) throw notFound("agent run", runId);
  const conversation = await clientConversationOfRun(db, runId);
  if (!conversation?.brandId) {
    throw clientChatForbidden("Bu uçlar yalnızca müşteri sohbetlerinin turları içindir.");
  }
  const scope: ClientScope = {
    userId: conversation.clientUserId ?? "",
    tenantId: DEFAULT_TENANT_ID,
    sessionId: "",
    brandIds: [conversation.brandId],
  };
  return { run, conversation, scope };
}

workerRunRoutes
  .openapi(
    createRoute({
      method: "get",
      path: "/api/worker/runs/{runId}/client/contents",
      tags,
      security,
      summary: "Posts the conversation's customers see (customer-mode agent)",
      request: { params: RunParams, query: ClientContentListQuery.omit({ brandId: true }) },
      responses: {
        200: json(ClientContentList, "A page."),
        401: unauthorized,
        403: notClientRun,
        404: errors[404],
      },
    }),
    async (c) => {
      const db = createDb(c.env.DB);
      const { scope } = await clientRunScope(db, c.req.valid("param").runId);
      return c.json(await listVisibleContents(db, scope.brandIds, c.req.valid("query")), 200);
    },
  )
  .openapi(
    createRoute({
      method: "get",
      path: "/api/worker/runs/{runId}/client/contents/{id}",
      tags,
      security,
      summary: "One post as the conversation's customers see it (customer-mode agent)",
      request: { params: ClientContentParams },
      responses: {
        200: json(ClientContent, "The post."),
        401: unauthorized,
        403: notClientRun,
        404: errors[404],
      },
    }),
    async (c) => {
      const db = createDb(c.env.DB);
      const { scope } = await clientRunScope(db, c.req.valid("param").runId);
      const { content, share } = await loadVisibleContent(db, scope, c.req.valid("param").id);
      return c.json(ClientContent.parse(await toClientContent(db, content, share)), 200);
    },
  )
  .openapi(
    createRoute({
      method: "get",
      path: "/api/worker/runs/{runId}/client/calendar",
      tags,
      security,
      summary: "The publishing calendar the conversation's customers see (customer-mode agent)",
      request: { params: RunParams, query: ClientCalendarQuery.omit({ brandId: true }) },
      responses: {
        200: json(ClientCalendar, "Oldest first."),
        400: errors[400],
        401: unauthorized,
        403: notClientRun,
        404: errors[404],
      },
    }),
    async (c) => {
      const db = createDb(c.env.DB);
      const { scope } = await clientRunScope(db, c.req.valid("param").runId);
      return c.json(await visibleCalendar(db, scope.brandIds, c.req.valid("query")), 200);
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/api/worker/runs/{runId}/client/revisions",
      tags,
      security,
      summary: "Record the customer's change request on a post they see (customer-mode agent)",
      description:
        "On a post sent for approval and not yet published: `changes_requested` (the share's state " +
        "changes as if the customer pressed it). Otherwise a note (`comment`). Written as the " +
        "customer who opened the conversation, on the post's note thread; audit-logged. 409 when " +
        "the run is no longer running.",
      request: { params: RunParams, body: jsonBody(ClientRevisionCreate) },
      responses: {
        201: json(ClientRevisionResult, "Recorded."),
        400: errors[400],
        401: unauthorized,
        403: notClientRun,
        404: errors[404],
        409: errors[409],
      },
    }),
    async (c) => {
      const db = createDb(c.env.DB);
      const { run, conversation, scope } = await clientRunScope(db, c.req.valid("param").runId);
      if (run.status !== "running") {
        throw invalidTransition(`run ${run.id} is ${run.status}; it accepts no more writes`);
      }
      const input = c.req.valid("json");
      const { content, share } = await loadVisibleContent(db, scope, input.contentId);
      const slides = (await shareVersion(db, share.versionId)).slideCount;
      if (input.slideIndex !== undefined && input.slideIndex >= slides) {
        throw badRequest("Bu postta o numarada bir slayt yok.", [
          { path: "slideIndex", message: `0–${slides - 1}` },
        ]);
      }
      const decision = share.mode === "approval" && content.status !== "published";
      const kind = decision ? ("changes_requested" as const) : ("comment" as const);
      const customer = conversation.clientUserId
        ? await db.query.users.findFirst({
            columns: { name: true },
            where: eq(users.id, conversation.clientUserId),
          })
        : undefined;
      const now = new Date();
      const feedbackId = newId();
      const actor = await auditActor(db, c.get("principal"));
      await db.batch([
        db.insert(clientFeedback).values({
          id: feedbackId,
          contentId: content.id,
          brandId: content.brandId,
          versionId: share.versionId,
          userId: conversation.clientUserId,
          authorKind: "client",
          authorName: customer?.name ?? "Müşteri",
          kind,
          body: input.body,
          slideIndex: input.slideIndex ?? null,
          x: null,
          y: null,
          createdAt: now,
        }),
        ...(decision
          ? [
              db
                .update(clientShares)
                .set({
                  state: "changes_requested",
                  decidedAt: now,
                  decidedBy: conversation.clientUserId,
                  ...CLIENT_DECISION,
                  updatedAt: now,
                })
                .where(
                  and(
                    eq(clientShares.contentId, content.id),
                    eq(clientShares.versionId, share.versionId),
                  ),
                ),
            ]
          : []),
        auditStatement(
          db,
          actor,
          {
            action: decision ? "client.request_changes" : "client.comment",
            entityType: "content",
            entityId: content.id,
            brandId: content.brandId,
            detail: {
              feedbackId,
              versionId: share.versionId,
              via: "agent",
              conversationId: conversation.id,
            },
          },
          { at: now },
        ),
      ]);
      await announceChange(c.env, clientShareChange(content.brandId));
      return c.json(ClientRevisionResult.parse({ kind, feedbackId }), 201);
    },
  );

// --- production requests for the Mac (cloud chat, Aşama 8) -----------------------------------------
//
// The cloud makes nothing (MAC-ONCELIKLI-PLAN.md): a post the chat is asked for becomes a row of
// `mac_requests`, which the Mac reads from the mirror's change feed, makes and reports back. The
// brand is the run's, never the model's choice: a customer conversation's own brand, an Admin's
// conversation brand (its scope), or for the owner the named brand / the conversation's brand.

workerRunRoutes.openapi(
  createRoute({
    method: "post",
    path: "/api/worker/runs/{runId}/mac-requests",
    tags,
    security,
    summary: "Queue a production request of the run's conversation for the Mac (cloud chat)",
    description:
      "Cloud mode only. Customer conversations: always queued (`mac_requests`) for the " +
      "conversation's brand. Owner and Admin conversations: queued while a Mac mirrors to this " +
      "cloud; otherwise nothing is written and the answer says `mirror_off` (the chat then queues " +
      "a `content.generate` job for a Mac connected as a worker, so a request is never made " +
      "twice). 409 when the run is no longer running.",
    request: { params: RunParams, body: jsonBody(MacRequestCreate) },
    responses: {
      200: json(MacRequestQueued, "Not queued (`mirror_off`)."),
      201: json(MacRequestQueued, "Queued."),
      400: errors[400],
      401: unauthorized,
      404: errors[404],
      409: errors[409],
    },
  }),
  async (c) => {
    if (!isCloud(c.env)) {
      throw new ApiProblem("not_found", "Mac istekleri yalnızca bulutta tutulur.");
    }
    const db = createDb(c.env.DB);
    const { runId } = c.req.valid("param");
    const input = c.req.valid("json");
    const run = await db.query.agentRuns.findFirst({ where: eq(agentRuns.id, runId) });
    if (!run) throw notFound("agent run", runId);
    if (run.status !== "running") {
      throw invalidTransition(`run ${run.id} is ${run.status}; it accepts no more writes`);
    }
    const conversation = await db.query.conversations.findFirst({
      where: eq(conversations.id, run.conversationId),
    });
    if (!conversation) throw notFound("conversation", run.conversationId);

    let brandId: string;
    let requestedBy: string | null;
    let requestedByKind: "client" | "member" | "owner";
    if (isClientConversation(conversation)) {
      if (!conversation.brandId) throw clientChatForbidden();
      brandId = conversation.brandId;
      requestedBy = conversation.clientUserId;
      requestedByKind = "client";
    } else {
      const scope = await runScope(db, runId);
      const wanted = input.brandId ?? conversation.brandId;
      if (!wanted)
        throw badRequest("Önce bir marka seç.", [{ path: "brandId", message: "gerekli" }]);
      if (scope !== null && scope !== "unknown") {
        if (!scope.brandIds.includes(wanted)) throw outOfScope("Marka");
        requestedBy = scope.scopeUserId;
        requestedByKind = "member";
      } else {
        requestedBy = null;
        requestedByKind = "owner";
      }
      const brand = await db.query.brands.findFirst({ where: eq(brands.id, wanted) });
      if (!brand) throw notFound("brand", wanted);
      brandId = wanted;
      if (!(await mirrorActive(c.env.DB))) {
        return c.json(
          MacRequestQueued.parse({ queued: false, requestId: null, brandId, reason: "mirror_off" }),
          200,
        );
      }
    }
    const requestId = await enqueueMacRequest(c.env, {
      brandId,
      payload: {
        brief: input.brief,
        type: input.type ?? "post",
        targetPlatforms: input.targetPlatforms?.length ? input.targetPlatforms : ["instagram"],
        ...(input.title ? { title: input.title } : {}),
        ...(input.instructions ? { instructions: input.instructions } : {}),
      },
      requestedBy,
      requestedByKind,
      conversationId: conversation.id,
    });
    return c.json(MacRequestQueued.parse({ queued: true, requestId, brandId, reason: null }), 201);
  },
);
