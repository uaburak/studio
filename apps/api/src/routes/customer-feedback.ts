/**
 * Customer notes from the web panel (docs/MUSTERI-PANELI-PLANI.md §6, Faz 4).
 *
 * Owner (Mac, paired phone): read a post's notes, the open counts (badges), reply, set status.
 * Worker (token): store pulled notes, read and acknowledge the outbox (replies / statuses set here).
 * Replies are never sent from here: the worker delivers them to the cloud panel.
 */
import { createRoute } from "@hono/zod-openapi";
import {
  CustomerFeedbackList,
  CustomerFeedbackReplyCreate,
  CustomerFeedbackStatusPut,
  CustomerFeedbackSummary,
  CustomerFeedbackSummaryQuery,
  CustomerFeedbackThread,
  WorkerCustomerFeedbackAck,
  WorkerCustomerFeedbackOutbox,
  WorkerCustomerFeedbackOutboxAck,
  WorkerCustomerFeedbackReport,
} from "@studio/contract";
import { createDb } from "../db/client.ts";
import {
  ackOutbox,
  applyReport,
  listForContent,
  outbox,
  queueReply,
  setStatus,
  summary,
} from "../lib/customer-feedback.ts";
import { createRouter, errors, IdParams, json, jsonBody } from "../lib/router.ts";
import { requireWorkerToken } from "../middleware/worker-auth.ts";

const tags = ["Customer notes"];

export const customerFeedbackRoutes = createRouter();
customerFeedbackRoutes.use("/api/worker/customer-feedback", requireWorkerToken);
customerFeedbackRoutes.use("/api/worker/customer-feedback/*", requireWorkerToken);

customerFeedbackRoutes
  .openapi(
    createRoute({
      method: "get",
      path: "/api/contents/{id}/customer-feedback",
      tags,
      summary: "Customer notes of a post (web panel comments and revision requests)",
      request: { params: IdParams },
      responses: { 200: json(CustomerFeedbackList, "Threads, oldest first."), 404: errors[404] },
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      return c.json(await listForContent(createDb(c.env.DB), id), 200);
    },
  )
  .openapi(
    createRoute({
      method: "get",
      path: "/api/customer-feedback/summary",
      tags,
      summary: "Posts with open customer notes (badges)",
      request: { query: CustomerFeedbackSummaryQuery },
      responses: { 200: json(CustomerFeedbackSummary, "Open counts per post."), 400: errors[400] },
    }),
    async (c) => {
      const { brandId } = c.req.valid("query");
      return c.json(await summary(createDb(c.env.DB), brandId), 200);
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/api/customer-feedback/{id}/reply",
      tags,
      summary: "Answer a customer note (the worker delivers it to the web panel)",
      description:
        "The reply is visible to the customer once the worker has sent it (within about 30 s " +
        'while the cloud publisher is set). An open note becomes "Görüldü".',
      request: { params: IdParams, body: jsonBody(CustomerFeedbackReplyCreate) },
      responses: {
        200: json(CustomerFeedbackThread, "The thread with the queued reply."),
        400: errors[400],
        404: errors[404],
      },
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      const { body } = c.req.valid("json");
      return c.json(await queueReply(createDb(c.env.DB), id, body, new Date()), 200);
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/api/customer-feedback/{id}/status",
      tags,
      summary: 'Mark a customer note open / seen ("Görüldü") / resolved ("Çözüldü")',
      request: { params: IdParams, body: jsonBody(CustomerFeedbackStatusPut) },
      responses: {
        200: json(CustomerFeedbackThread, "The thread."),
        400: errors[400],
        404: errors[404],
      },
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      const { status } = c.req.valid("json");
      return c.json(await setStatus(createDb(c.env.DB), id, status), 200);
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/api/worker/customer-feedback",
      tags,
      security: [{ workerToken: [] }],
      summary: "Store customer notes pulled from the cloud panel",
      request: { body: jsonBody(WorkerCustomerFeedbackReport) },
      responses: {
        200: json(WorkerCustomerFeedbackAck, "Stored."),
        400: errors[400],
        401: { description: "Missing or wrong worker token (plain text)." },
      },
    }),
    async (c) => {
      const { items } = c.req.valid("json");
      return c.json(await applyReport(createDb(c.env.DB), items, new Date()), 200);
    },
  )
  .openapi(
    createRoute({
      method: "get",
      path: "/api/worker/customer-feedback/outbox",
      tags,
      security: [{ workerToken: [] }],
      summary: "Replies and statuses set on the Mac, to send to the cloud panel",
      responses: {
        200: json(WorkerCustomerFeedbackOutbox, "Waiting changes."),
        401: { description: "Missing or wrong worker token (plain text)." },
      },
    }),
    async (c) => c.json(await outbox(createDb(c.env.DB)), 200),
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/api/worker/customer-feedback/outbox/ack",
      tags,
      security: [{ workerToken: [] }],
      summary: "These replies / statuses reached the cloud panel",
      request: { body: jsonBody(WorkerCustomerFeedbackOutboxAck) },
      responses: {
        204: { description: "Stored." },
        400: errors[400],
        401: { description: "Missing or wrong worker token (plain text)." },
      },
    }),
    async (c) => {
      await ackOutbox(createDb(c.env.DB), c.req.valid("json"));
      return c.body(null, 204);
    },
  );
