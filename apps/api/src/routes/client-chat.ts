import { createRoute, z } from "@hono/zod-openapi";
import {
  ACTIVE_RUN_STATUSES,
  ApiErrorBody,
  ClientConversation,
  ClientConversationCreate,
  ClientConversationList,
  ClientConversationListQuery,
  ClientMessageCreate,
  ClientMessageList,
  ClientMessageListQuery,
  ClientMessageResult,
  ConversationStreamQuery,
  EntityId,
} from "@studio/contract";
import { and, desc, eq, inArray, lt, or, type SQL } from "drizzle-orm";
import { runChat } from "../chat/command.ts";
import { createDb } from "../db/client.ts";
import { toConversation, toMessage } from "../db/mappers.ts";
import { agentRuns, brands, conversations, messages } from "../db/schema.ts";
import { announceChange } from "../lib/changes.ts";
import {
  CLIENT_AUDIENCE,
  clientConversationCondition,
  loadClientConversation,
  toClientConversation,
  toClientMessage,
} from "../lib/client-chat.ts";
import {
  brandNotFound,
  clientScope,
  limitClientWrite,
  requireClient,
  scopedBrands,
} from "../lib/client-scope.ts";
import { badRequest, conflict, zodIssues } from "../lib/errors.ts";
import { newId } from "../lib/ids.ts";
import { decodeTimeCursor, encodeTimeCursor } from "../lib/pagination.ts";
import { createRouter, errors, json, jsonBody } from "../lib/router.ts";
import { hubStub, tagStream } from "./jobs.ts";

/*
 * Customer conversations (client-chat.ts in @studio/contract): a `client` session lists, opens,
 * follows and writes in the customer conversations of ITS brands. Separate, reduced routes rather
 * than the owner's /api/conversations/* (which stay owner-only): the allow-list (`CLIENT_ROUTES`)
 * stays an explicit /api/client/* list, every query here carries `audience = 'client'` and the
 * session's brands in SQL (`clientConversationCondition`), and every response is a reduced shape,
 * so an owner field added later cannot reach a customer. An owner chat or another brand's
 * conversation answers 404.
 *
 * A customer message starts the agent (customer mode: read-only tools, no production; see
 * lib/client-chat.ts) and flags the conversation for the agency (`clientWaitingSince`, the owner's
 * `GET /api/conversations/client-summary`). The owner's apps are told with a data-less
 * `studio.changed` nudge (`conversations`) on the owner's job stream, which customers cannot open.
 */

const tags = ["Client"];
const forbidden = json(ApiErrorBody, "Not a client session (`forbidden`).");
const notFoundRes = json(ApiErrorBody, "Not visible to this account (`not_found`).");
const limitedRes = json(ApiErrorBody, "Too many writes (`rate_limited`).");
const IdParams = z.object({ id: EntityId });

export const clientChatRoutes = createRouter();
clientChatRoutes.use("/api/client/conversations", requireClient);
clientChatRoutes.use("/api/client/conversations/*", requireClient);

/** Tell the owner's apps (never customers: they have no job stream) that conversations changed. */
async function tellOwner(env: Env): Promise<void> {
  await announceChange(env, { clients: ["conversations"] });
}

// --- GET /api/client/conversations/{id}/stream (WebSocket) -----------------------------------

clientChatRoutes.openAPIRegistry.registerPath({
  method: "get",
  path: "/api/client/conversations/{id}/stream",
  tags,
  summary: "Follow a customer conversation live (WebSocket)",
  description:
    "Same protocol as the owner's conversation stream in reduced shapes " +
    "(`ClientConversationStreamMessage`): `conversation.snapshot`, or the events after `after` " +
    "then `conversation.resumed`; events hidden from customers arrive as `event.hidden` (seq " +
    "only). Clients may send `ping`.",
  request: { params: IdParams, query: ConversationStreamQuery },
  responses: {
    101: { description: "Switching protocols." },
    400: errors[400],
    403: forbidden,
    404: notFoundRes,
    426: { description: "Not a WebSocket upgrade request." },
  },
});

clientChatRoutes.get("/api/client/conversations/:id/stream", async (c) => {
  const scope = clientScope(c);
  if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") {
    return c.text("Expected WebSocket upgrade", 426);
  }
  const query = ConversationStreamQuery.safeParse(c.req.query());
  if (!query.success) throw badRequest("Geçersiz istek.", zodIssues(query.error));
  const row = await loadClientConversation(createDb(c.env.DB), scope, c.req.param("id"));
  const target = new URL("https://hub.internal/conversations");
  target.searchParams.set("conversationId", row.id);
  // Always the reduced shape for customers (set here, never taken from the request).
  target.searchParams.set("audience", CLIENT_AUDIENCE);
  if (query.data.after !== undefined) target.searchParams.set("after", String(query.data.after));
  tagStream(target, c.get("principal"));
  return hubStub(c.env).fetch(target.toString(), { headers: c.req.raw.headers });
});

// --- list / create / get ---------------------------------------------------------------------

clientChatRoutes.openapi(
  createRoute({
    method: "get",
    path: "/api/client/conversations",
    tags,
    summary: "The customer conversations of the account's brands (most recently active first)",
    request: { query: ClientConversationListQuery },
    responses: {
      200: json(ClientConversationList, "A page."),
      400: errors[400],
      403: forbidden,
      404: notFoundRes,
    },
  }),
  async (c) => {
    const scope = clientScope(c);
    const q = c.req.valid("query");
    const brandIds = scopedBrands(scope, q.brandId);
    if (brandIds.length === 0) return c.json({ items: [], nextCursor: null }, 200);
    const where: SQL[] = [clientConversationCondition(brandIds) as SQL];
    if (q.cursor) {
      const at = decodeTimeCursor(q.cursor);
      if (!at) throw badRequest("Geçersiz sayfa imleci.", [{ path: "cursor", message: "bad" }]);
      const when = new Date(at.ms);
      where.push(
        or(
          lt(conversations.lastActivityAt, when),
          and(eq(conversations.lastActivityAt, when), lt(conversations.id, at.id)),
        ) as SQL,
      );
    }
    const rows = await createDb(c.env.DB)
      .select({ row: conversations, activeRunId: agentRuns.id })
      .from(conversations)
      .leftJoin(
        agentRuns,
        and(
          eq(agentRuns.conversationId, conversations.id),
          inArray(agentRuns.status, [...ACTIVE_RUN_STATUSES]),
        ),
      )
      .where(and(...where))
      .orderBy(desc(conversations.lastActivityAt), desc(conversations.id))
      .limit(q.limit + 1);
    const hasMore = rows.length > q.limit;
    const page = hasMore ? rows.slice(0, q.limit) : rows;
    const last = page.at(-1);
    return c.json(
      ClientConversationList.parse({
        items: page.map((r) => toClientConversation(toConversation(r.row, r.activeRunId))),
        nextCursor:
          hasMore && last ? encodeTimeCursor(last.row.lastActivityAt.getTime(), last.row.id) : null,
      }),
      200,
    );
  },
);

clientChatRoutes.openapi(
  createRoute({
    method: "post",
    path: "/api/client/conversations",
    tags,
    summary: "Open a customer conversation in one of the account's brands",
    request: { body: jsonBody(ClientConversationCreate) },
    responses: {
      201: json(ClientConversation, "Created."),
      400: errors[400],
      403: forbidden,
      404: notFoundRes,
      409: errors[409],
      429: limitedRes,
    },
  }),
  async (c) => {
    const scope = clientScope(c);
    const input = c.req.valid("json");
    const [brandId] = scopedBrands(scope, input.brandId);
    if (!brandId) throw brandNotFound();
    limitClientWrite(scope);
    const db = createDb(c.env.DB);
    const brand = await db.query.brands.findFirst({
      where: and(eq(brands.id, brandId), eq(brands.tenantId, scope.tenantId)),
    });
    if (!brand) throw brandNotFound();
    if (brand.status !== "active") throw conflict("Bu marka arşivlendi; yeni sohbet açılamaz.");
    const now = new Date();
    const [row] = await db
      .insert(conversations)
      .values({
        id: newId(),
        brandId,
        title: input.title,
        status: "active",
        lastSeq: 0,
        lastActivityAt: now,
        createdAt: now,
        updatedAt: now,
        audience: CLIENT_AUDIENCE,
        clientUserId: scope.userId,
        clientWaitingAt: null,
      })
      .returning();
    if (!row) throw new Error("insert returned no row");
    await tellOwner(c.env);
    return c.json(ClientConversation.parse(toClientConversation(toConversation(row, null))), 201);
  },
);

clientChatRoutes.openapi(
  createRoute({
    method: "get",
    path: "/api/client/conversations/{id}",
    tags,
    summary: "One customer conversation",
    request: { params: IdParams },
    responses: {
      200: json(ClientConversation, "The conversation."),
      403: forbidden,
      404: notFoundRes,
    },
  }),
  async (c) => {
    const scope = clientScope(c);
    const db = createDb(c.env.DB);
    const row = await loadClientConversation(db, scope, c.req.valid("param").id);
    const active = await db.query.agentRuns.findFirst({
      where: and(
        eq(agentRuns.conversationId, row.id),
        inArray(agentRuns.status, [...ACTIVE_RUN_STATUSES]),
      ),
    });
    return c.json(
      ClientConversation.parse(toClientConversation(toConversation(row, active?.id ?? null))),
      200,
    );
  },
);

// --- messages ------------------------------------------------------------------------------------

clientChatRoutes.openapi(
  createRoute({
    method: "get",
    path: "/api/client/conversations/{id}/messages",
    tags,
    summary: "Messages of a customer conversation (newest first; page backwards with cursor)",
    request: { params: IdParams, query: ClientMessageListQuery },
    responses: {
      200: json(ClientMessageList, "A page."),
      400: errors[400],
      403: forbidden,
      404: notFoundRes,
    },
  }),
  async (c) => {
    const scope = clientScope(c);
    const { limit, cursor } = c.req.valid("query");
    const db = createDb(c.env.DB);
    const row = await loadClientConversation(db, scope, c.req.valid("param").id);
    const where: SQL[] = [eq(messages.conversationId, row.id)];
    if (cursor) where.push(lt(messages.id, cursor));
    const rows = await db
      .select()
      .from(messages)
      .where(and(...where))
      .orderBy(desc(messages.id))
      .limit(limit + 1);
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    return c.json(
      ClientMessageList.parse({
        items: page.map((m) => toClientMessage(toMessage(m))),
        nextCursor: hasMore ? (page.at(-1)?.id ?? null) : null,
      }),
      200,
    );
  },
);

clientChatRoutes.openapi(
  createRoute({
    method: "post",
    path: "/api/client/conversations/{id}/messages",
    tags,
    summary: "Write in a customer conversation (the agent answers in customer mode)",
    description:
      "The agent answers unless it is still answering an earlier message (`agentReplying: false`; " +
      "the agency sees the message either way). Attachments must be files this brand's customers " +
      "sent with `POST /api/client/uploads`. A repeated `clientMessageId` answers the original " +
      "message (200, `replayed: true`). 409 when the conversation is archived.",
    request: { params: IdParams, body: jsonBody(ClientMessageCreate) },
    responses: {
      200: json(ClientMessageResult, "Replayed (same clientMessageId)."),
      201: json(ClientMessageResult, "Sent."),
      400: errors[400],
      403: forbidden,
      404: notFoundRes,
      409: errors[409],
      429: limitedRes,
    },
  }),
  async (c) => {
    const scope = clientScope(c);
    const db = createDb(c.env.DB);
    const row = await loadClientConversation(db, scope, c.req.valid("param").id);
    limitClientWrite(scope);
    const result = await runChat(c.env, {
      kind: "sendClientMessage",
      conversationId: row.id,
      userId: scope.userId,
      input: c.req.valid("json"),
    });
    const body = ClientMessageResult.parse({
      message: toClientMessage(result.message),
      agentReplying: result.run !== null,
      replayed: result.replayed,
    });
    if (result.replayed) return c.json(body, 200);
    await tellOwner(c.env);
    return c.json(body, 201);
  },
);
