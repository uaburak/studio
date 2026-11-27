import { createRoute, z } from "@hono/zod-openapi";
import {
  ACTIVE_RUN_STATUSES,
  AgencyReplyCreate,
  AgentRunList,
  AgentRunListQuery,
  ApiErrorBody,
  ClientConversationSummary,
  ConsentDecisionCreate,
  ConsentDecisionResult,
  Conversation,
  ConversationAlias,
  ConversationAliasList,
  ConversationAliasUpdate,
  ConversationCreate,
  ConversationList,
  ConversationListQuery,
  ConversationStreamQuery,
  ConversationUpdate,
  EntityId,
  Message,
  MessageList,
  MessageListQuery,
  QuestionAnswerCreate,
  QuestionAnswerResult,
  QuestionAnswersCreate,
  UserMessageCreate,
  UserMessageResult,
} from "@studio/contract";
import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  lt,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { runChat } from "../chat/command.ts";
import { conversationView, loadAliases, requireConversation } from "../chat/read.ts";
import { createDb } from "../db/client.ts";
import { toAgentRun, toConversation, toConversationAlias, toMessage } from "../db/mappers.ts";
import { agentRuns, conversations, messages } from "../db/schema.ts";
import {
  brandScopeOf,
  isAdminSession,
  pushScope,
  scopeCondition,
  scopeUserIdOf,
} from "../lib/admin-scope.ts";
import { announceWrites } from "../lib/changes.ts";
import { ApiProblem, badRequest, conflict, zodIssues } from "../lib/errors.ts";
import { newId } from "../lib/ids.ts";
import { decodeTimeCursor, encodeTimeCursor, toPage } from "../lib/pagination.ts";
import { createRouter, errors, IdParams, json, jsonBody } from "../lib/router.ts";
import { appliesValueFilters, syncFields, syncWindow } from "../lib/sync.ts";
import { isOwner, type Principal } from "../middleware/access.ts";
import { requireBrand } from "./brands.ts";
import { hubStub, tagStream } from "./jobs.ts";

const tags = ["Conversations"];
const MessageParams = z.object({ id: EntityId, messageId: EntityId });
const AliasParams = z.object({ id: EntityId, aliasId: EntityId });

export const conversationRoutes = createRouter();

// The apps' conversation lists refresh after a conversation is created, renamed, archived or
// written to (also from another device); they no longer poll every 20 s.
conversationRoutes.use("/api/conversations/*", announceWrites(["conversations"]));

// --- GET /api/conversations/{id}/stream (WebSocket) ----------------------------------
// Documented by hand: a WebSocket upgrade has no JSON response to validate.

conversationRoutes.openAPIRegistry.registerPath({
  method: "get",
  path: "/api/conversations/{id}/stream",
  tags,
  summary: "Follow a conversation live (WebSocket)",
  description:
    "WebSocket upgrade. Without `after` the server sends `conversation.snapshot`; with `after` " +
    "(the last seq the client applied) it replays the stored events after it, then " +
    "`conversation.resumed` (or a snapshot when `after` is too far behind). Live events follow, " +
    "each with a gap-free `seq`. Schema: `ConversationStreamMessage` in @studio/contract. " +
    "Clients may send `ping`.",
  request: { params: IdParams, query: ConversationStreamQuery },
  responses: {
    101: { description: "Switching protocols." },
    400: errors[400],
    404: errors[404],
    426: { description: "Not a WebSocket upgrade request." },
  },
});

conversationRoutes.get("/api/conversations/:id/stream", async (c) => {
  if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") {
    return c.text("Expected WebSocket upgrade", 426);
  }
  const query = ConversationStreamQuery.safeParse(c.req.query());
  if (!query.success) throw badRequest("invalid request query", zodIssues(query.error));
  const id = c.req.param("id");
  await requireConversation(createDb(c.env.DB), id);
  const target = new URL("https://hub.internal/conversations");
  target.searchParams.set("conversationId", id);
  if (query.data.after !== undefined) target.searchParams.set("after", String(query.data.after));
  // A device's or session's sockets are tagged so revoking it closes them (G8, paket 1.3).
  tagStream(target, c.get("principal"));
  return hubStub(c.env).fetch(target.toString(), { headers: c.req.raw.headers });
});

// --- customer conversations, the agency's side (client-chat.ts) -------------------------------
// Registered before /api/conversations/{id} so `client-summary` is not read as an id.

const ownerOnly = json(ApiErrorBody, "Only the owner (`forbidden`).");

function assertOwner(principal: Principal | undefined): void {
  // An Admin answers the customers of its brands (the brand is checked by lib/admin-scope.ts).
  if (!isOwner(principal) && !isAdminSession(principal)) {
    throw new ApiProblem("forbidden", "Bu işlemi yalnızca ajans (sahip) yapabilir.");
  }
}

conversationRoutes.openapi(
  createRoute({
    method: "get",
    path: "/api/conversations/client-summary",
    tags,
    summary: "Customer conversations waiting for the agency",
    description:
      "Customer conversations with a customer message the agency has not answered " +
      "(`agency-reply`) or marked read (`client-read`), oldest wait first (at most 100). The " +
      "badge count of the owner's apps; refetch on `studio.changed` with `conversations`.",
    responses: {
      200: json(ClientConversationSummary, "The waiting conversations."),
      403: ownerOnly,
    },
  }),
  async (c) => {
    assertOwner(c.get("principal"));
    const db = createDb(c.env.DB);
    const waitingWhere = and(
      eq(conversations.audience, "client"),
      isNotNull(conversations.clientWaitingAt),
      scopeCondition(c, conversations.brandId),
    );
    const [counted] = await db.select({ n: count() }).from(conversations).where(waitingWhere);
    const rows = await db
      .select({
        id: conversations.id,
        brandId: conversations.brandId,
        title: conversations.title,
        since: conversations.clientWaitingAt,
      })
      .from(conversations)
      .where(waitingWhere)
      .orderBy(asc(conversations.clientWaitingAt), asc(conversations.id))
      .limit(100);
    return c.json(
      ClientConversationSummary.parse({
        waitingCount: counted?.n ?? 0,
        waiting: rows.map((r) => ({
          conversationId: r.id,
          brandId: r.brandId,
          title: r.title,
          since: (r.since as Date).toISOString(),
        })),
      }),
      200,
    );
  },
);

conversationRoutes
  .openapi(
    createRoute({
      method: "post",
      path: "/api/conversations/{id}/agency-reply",
      tags,
      summary: "Answer the customer in a customer conversation (no agent run)",
      description:
        "The agency's own message (`authorKind: agency`), seen by the brand's customers. Clears " +
        "`clientWaitingSince`. 409 for the owner's own chats and archived conversations. A " +
        "repeated `clientMessageId` answers the original message.",
      request: { params: IdParams, body: jsonBody(AgencyReplyCreate) },
      responses: {
        201: json(Message, "Sent."),
        400: errors[400],
        403: ownerOnly,
        404: errors[404],
        409: errors[409],
      },
    }),
    async (c) => {
      assertOwner(c.get("principal"));
      const message = await runChat(c.env, {
        kind: "sendAgencyReply",
        conversationId: c.req.valid("param").id,
        input: c.req.valid("json"),
      });
      return c.json(Message.parse(message), 201);
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/api/conversations/{id}/client-read",
      tags,
      summary: "Mark a customer conversation read without answering",
      request: { params: IdParams },
      responses: {
        200: json(Conversation, "The conversation (`clientWaitingSince: null`)."),
        403: ownerOnly,
        404: errors[404],
        409: errors[409],
      },
    }),
    async (c) => {
      assertOwner(c.get("principal"));
      const result = await runChat(c.env, {
        kind: "markClientRead",
        conversationId: c.req.valid("param").id,
      });
      return c.json(Conversation.parse(result), 200);
    },
  );

conversationRoutes
  .openapi(
    createRoute({
      method: "get",
      path: "/api/conversations",
      tags,
      summary: "List conversations (most recently active first)",
      request: { query: ConversationListQuery },
      responses: { 200: json(ConversationList, "A page of conversations."), 400: errors[400] },
    }),
    async (c) => {
      const { limit, cursor, brandId, status, updatedSince, audience } = c.req.valid("query");
      const window = syncWindow(updatedSince);
      const where: SQL[] = [];
      // Default: the owner's own chats only, as before customer conversations existed.
      if (audience !== "all") where.push(eq(conversations.audience, audience ?? "owner"));
      if (brandId) where.push(eq(conversations.brandId, brandId));
      // An Admin: its brands only (brandless chats are the owner's), in the SQL.
      pushScope(c, where, conversations.brandId);
      if (status && appliesValueFilters(window)) where.push(eq(conversations.status, status));
      if (window?.mode === "delta") {
        // The list shows the last activity and the running turn (`activeRunId`) too.
        where.push(
          or(
            gte(conversations.updatedAt, window.since),
            gte(conversations.lastActivityAt, window.since),
            sql`${conversations.id} in (select ${agentRuns.conversationId} from ${agentRuns} where ${agentRuns.updatedAt} >= ${window.sinceMs})`,
          ) as SQL,
        );
      }
      if (cursor) {
        const at = decodeTimeCursor(cursor);
        if (!at) throw badRequest("invalid cursor", [{ path: "cursor", message: "malformed" }]);
        const when = new Date(at.ms);
        const older = or(
          lt(conversations.lastActivityAt, when),
          and(eq(conversations.lastActivityAt, when), lt(conversations.id, at.id)),
        );
        if (older) where.push(older);
      }
      const db = createDb(c.env.DB);
      const rows = await db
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
        .limit(limit + 1);
      return c.json(
        {
          ...toPage(
            rows,
            limit,
            (r) => toConversation(r.row, r.activeRunId),
            (r) => encodeTimeCursor(r.row.lastActivityAt.getTime(), r.row.id),
          ),
          ...(await syncFields(db, "conversations", window, {
            scopeId: brandId,
            firstPage: !cursor,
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
      path: "/api/conversations",
      tags,
      summary: "Start a conversation (brand optional)",
      request: { body: jsonBody(ConversationCreate) },
      responses: {
        201: json(Conversation, "Created."),
        400: errors[400],
        404: errors[404],
        409: errors[409],
      },
    }),
    async (c) => {
      const input = c.req.valid("json");
      const db = createDb(c.env.DB);
      if (input.brandId) {
        const brand = await requireBrand(db, input.brandId);
        if (brand.status !== "active") throw conflict(`brand ${brand.id} is archived`);
      }
      const now = new Date();
      const [row] = await db
        .insert(conversations)
        .values({
          id: newId(),
          brandId: input.brandId ?? null,
          title: input.title,
          status: "active",
          lastSeq: 0,
          lastActivityAt: now,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      if (!row) throw new Error("insert returned no row");
      return c.json(toConversation(row, null), 201);
    },
  )
  .openapi(
    createRoute({
      method: "get",
      path: "/api/conversations/{id}",
      tags,
      summary: "Get a conversation",
      request: { params: IdParams },
      responses: { 200: json(Conversation, "The conversation."), 404: errors[404] },
    }),
    async (c) => {
      const db = createDb(c.env.DB);
      const row = await requireConversation(db, c.req.valid("param").id);
      return c.json(await conversationView(db, row), 200);
    },
  )
  .openapi(
    createRoute({
      method: "patch",
      path: "/api/conversations/{id}",
      tags,
      summary: "Rename, archive / unarchive, or set the brand once",
      description:
        "`brandId` is accepted only while the conversation has no brand (409 otherwise). " +
        "An archived conversation accepts no new messages until it is unarchived.",
      request: { params: IdParams, body: jsonBody(ConversationUpdate) },
      responses: {
        200: json(Conversation, "Updated."),
        400: errors[400],
        404: errors[404],
        409: errors[409],
      },
    }),
    async (c) => {
      const result = await runChat(c.env, {
        kind: "updateConversation",
        id: c.req.valid("param").id,
        input: c.req.valid("json"),
      });
      return c.json(Conversation.parse(result), 200);
    },
  )
  .openapi(
    createRoute({
      method: "get",
      path: "/api/conversations/{id}/messages",
      tags,
      summary: "List messages (newest first; page backwards with cursor)",
      request: { params: IdParams, query: MessageListQuery },
      responses: {
        200: json(MessageList, "A page of messages."),
        400: errors[400],
        404: errors[404],
      },
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      const { limit, cursor } = c.req.valid("query");
      const db = createDb(c.env.DB);
      await requireConversation(db, id);
      const where: SQL[] = [eq(messages.conversationId, id)];
      if (cursor) where.push(lt(messages.id, cursor));
      const rows = await db
        .select()
        .from(messages)
        .where(and(...where))
        .orderBy(desc(messages.id))
        .limit(limit + 1);
      return c.json(
        toPage(rows, limit, toMessage, (r) => r.id),
        200,
      );
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/api/conversations/{id}/messages",
      tags,
      summary: "Send a user message (starts an agent run)",
      description:
        "Stores the message, creates an agent run and a `chat.turn` job (dispatched to the Mac " +
        "worker now or when it connects). 409 `conflict` while another run of the conversation " +
        "is queued or running, or when the conversation is archived. Attachments must be " +
        "existing assets of the conversation's brand. Each attachment gets a conversation alias " +
        "(`image`, `image-1`, ...; or the one requested in `attachments[].alias`, 409 if taken) " +
        "and `@alias` tokens in the text are resolved into `message.mentions`. With a repeated " +
        "`clientMessageId` the original message and run come back (200, `replayed: true`).",
      request: { params: IdParams, body: jsonBody(UserMessageCreate) },
      responses: {
        200: json(UserMessageResult, "Replayed (same clientMessageId)."),
        201: json(UserMessageResult, "Created."),
        400: errors[400],
        404: errors[404],
        409: errors[409],
      },
    }),
    async (c) => {
      const result = UserMessageResult.parse(
        await runChat(c.env, {
          kind: "sendUserMessage",
          scopeUserId: scopeUserIdOf(c),
          conversationId: c.req.valid("param").id,
          input: c.req.valid("json"),
        }),
      );
      return result.replayed ? c.json(result, 200) : c.json(result, 201);
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/api/conversations/{id}/messages/{messageId}/answer",
      tags,
      summary: "Answer a question part of an assistant message",
      description:
        "Records the answer on the question part (final; repeating the same answer is a no-op, a " +
        "different one is 409). When no run is active and no question of the message is left " +
        "open, the answer starts a new agent run.",
      request: { params: MessageParams, body: jsonBody(QuestionAnswerCreate) },
      responses: {
        200: json(QuestionAnswerResult, "Answered."),
        400: errors[400],
        404: errors[404],
        409: errors[409],
      },
    }),
    async (c) => {
      const { id, messageId } = c.req.valid("param");
      const result = await runChat(c.env, {
        kind: "answerQuestion",
        scopeUserId: scopeUserIdOf(c),
        conversationId: id,
        messageId,
        input: c.req.valid("json"),
      });
      return c.json(QuestionAnswerResult.parse(result), 200);
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/api/conversations/{id}/messages/{messageId}/answers",
      tags,
      summary: "Answer / skip several question parts of an assistant message at once",
      description:
        "A multi-question card sends every answer here once. All answers are checked first and " +
        "written together (all or nothing). `skipped` question ids are recorded as answers with " +
        "no options, text null and `skipped: true`. Repeating an answer already recorded is a " +
        "no-op, a different one is 409. The asking run reads the answers itself; when no run is " +
        "active and every question of the message has its answer, one new agent run starts.",
      request: { params: MessageParams, body: jsonBody(QuestionAnswersCreate) },
      responses: {
        200: json(QuestionAnswerResult, "Answered."),
        400: errors[400],
        404: errors[404],
        409: errors[409],
      },
    }),
    async (c) => {
      const { id, messageId } = c.req.valid("param");
      const result = await runChat(c.env, {
        kind: "answerQuestions",
        scopeUserId: scopeUserIdOf(c),
        conversationId: id,
        messageId,
        input: c.req.valid("json"),
      });
      return c.json(QuestionAnswerResult.parse(result), 200);
    },
  )
  .openapi(
    createRoute({
      method: "post",
      path: "/api/conversations/{id}/messages/{messageId}/consent",
      tags,
      summary: "Allow once / deny a consent card of the running agent",
      description:
        "The agent waits on a `consent` part before an action that needs the owner's go (schedule, " +
        "approve). `allow: true` lets it go ahead once; `false` denies it. Final: repeating the same " +
        "decision is a no-op, a different one is 409, and an `expired` card (not answered in time, " +
        "or its run ended) is 409. Unlike a question, a decision never starts a new run.",
      request: { params: MessageParams, body: jsonBody(ConsentDecisionCreate) },
      responses: {
        200: json(ConsentDecisionResult, "Recorded."),
        400: errors[400],
        404: errors[404],
        409: errors[409],
      },
    }),
    async (c) => {
      const { id, messageId } = c.req.valid("param");
      const result = await runChat(c.env, {
        kind: "decideConsent",
        scopeUserId: scopeUserIdOf(c),
        conversationId: id,
        messageId,
        input: c.req.valid("json"),
      });
      return c.json(ConsentDecisionResult.parse(result), 200);
    },
  )
  .openapi(
    createRoute({
      method: "get",
      path: "/api/conversations/{id}/aliases",
      tags,
      summary: "List attachment aliases (oldest first, not paginated)",
      description:
        "Every alias of the conversation with its asset metadata, a path that streams the file " +
        "(`contentPath`), earlier names (`previousAliases`) and the message that introduced it.",
      request: { params: IdParams },
      responses: { 200: json(ConversationAliasList, "The aliases."), 404: errors[404] },
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      const db = createDb(c.env.DB);
      await requireConversation(db, id);
      const items = (await loadAliases(db, id)).map(toConversationAlias);
      return c.json({ items }, 200);
    },
  )
  .openapi(
    createRoute({
      method: "patch",
      path: "/api/conversations/{id}/aliases/{aliasId}",
      tags,
      summary: "Rename an attachment alias",
      description:
        "The alias keeps its id; its old name stays reserved for it (it still resolves in new " +
        "text and is never given to another attachment). 409 `conflict` when the name is or was " +
        "used by another alias of the conversation. Stored messages keep their text: clients " +
        "show the current name by looking up `aliasId` of mentions and attachment parts.",
      request: { params: AliasParams, body: jsonBody(ConversationAliasUpdate) },
      responses: {
        200: json(ConversationAlias, "Renamed (or unchanged)."),
        400: errors[400],
        404: errors[404],
        409: errors[409],
      },
    }),
    async (c) => {
      const { id, aliasId } = c.req.valid("param");
      const result = await runChat(c.env, {
        kind: "renameAlias",
        conversationId: id,
        aliasId,
        input: c.req.valid("json"),
      });
      return c.json(ConversationAlias.parse(result), 200);
    },
  )
  .openapi(
    createRoute({
      method: "get",
      path: "/api/conversations/{id}/runs",
      tags,
      summary: "List agent runs of a conversation (newest first)",
      request: { params: IdParams, query: AgentRunListQuery },
      responses: {
        200: json(AgentRunList, "A page of runs."),
        400: errors[400],
        404: errors[404],
      },
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      const { limit, cursor } = c.req.valid("query");
      const db = createDb(c.env.DB);
      await requireConversation(db, id);
      const where: SQL[] = [eq(agentRuns.conversationId, id)];
      if (cursor) where.push(lt(agentRuns.id, cursor));
      const rows = await db
        .select()
        .from(agentRuns)
        .where(and(...where))
        .orderBy(desc(agentRuns.id))
        .limit(limit + 1);
      return c.json(
        toPage(rows, limit, toAgentRun, (r) => r.id),
        200,
      );
    },
  );
