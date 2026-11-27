import {
  CLIENT_RUN_HEADER,
  type ClientConversation,
  type ClientConversationStreamMessage,
  type ClientMessage,
  type ClientMessagePart,
  type Conversation,
  type ConversationStreamMessage,
  type Message,
  type MessagePart,
} from "@studio/contract";
import { and, eq, inArray } from "drizzle-orm";
import type { MiddlewareHandler } from "hono";
import { createDb, type Db } from "../db/client.ts";
import type { ConversationRow } from "../db/mappers.ts";
import { agentRuns, conversations } from "../db/schema.ts";
import type { ClientScope } from "./client-scope.ts";
import { ApiProblem, errorBody } from "./errors.ts";
import type { AppEnv } from "./router.ts";

/*
 * Customer conversations (client-chat.ts in @studio/contract): a conversation with
 * `audience = 'client'` belongs to a brand and is shared by that brand's customer accounts and the
 * agency. This module holds the three locks around it:
 *
 *   1. SCOPE: a customer reaches a conversation only through `loadClientConversation` /
 *      `clientConversationCondition`, which put `audience = 'client'` AND the session's brands into
 *      the SQL. An owner chat or another brand's conversation is 404, never 403.
 *   2. SHAPE: what a customer receives (REST and stream) goes through `toClientConversation`,
 *      `toClientMessage` and `toClientFrame`, which keep only what a customer may see (no run usage,
 *      tool names, plans, cards or internal error text; hidden parts keep their index).
 *   3. AGENT: a turn of a customer conversation is the agent in customer mode. The worker names the
 *      run on every call (`X-Studio-Run`); `clientRunGuard` then lets that run reach only its own
 *      turn API (`/api/worker/runs/{runId}/…`), so production, approval, scheduling, publishing,
 *      deletion and settings routes answer 403 even if the worker offered such a tool by mistake.
 *      The chat service refuses cards, plans and approval messages in customer conversations too.
 */

export const CLIENT_AUDIENCE = "client" as const;

export function isClientConversation(row: Pick<ConversationRow, "audience">): boolean {
  return row.audience === CLIENT_AUDIENCE;
}

export function conversationNotFound(): ApiProblem {
  return new ApiProblem("not_found", "Sohbet bulunamadı.");
}

/** The SQL rule for conversations a customer with `brandIds` may see. */
export function clientConversationCondition(brandIds: string[]) {
  return and(eq(conversations.audience, CLIENT_AUDIENCE), inArray(conversations.brandId, brandIds));
}

/** One customer conversation of the scope's brands, or 404 (owner chats and other brands too). */
export async function loadClientConversation(
  db: Db,
  scope: ClientScope,
  id: string,
): Promise<ConversationRow> {
  if (scope.brandIds.length === 0) throw conversationNotFound();
  const row = await db.query.conversations.findFirst({
    where: and(eq(conversations.id, id), clientConversationCondition(scope.brandIds)),
  });
  if (!row) throw conversationNotFound();
  return row;
}

// --- reduced shapes ------------------------------------------------------------------------------

export function toClientConversation(
  row: Pick<
    Conversation,
    | "id"
    | "brandId"
    | "title"
    | "status"
    | "activeRunId"
    | "lastSeq"
    | "lastActivityAt"
    | "createdAt"
  >,
): ClientConversation {
  return {
    id: row.id,
    // Customer conversations always have a brand (created with one, never moved).
    brandId: row.brandId ?? "",
    title: row.title,
    status: row.status,
    agentBusy: row.activeRunId !== null,
    lastSeq: row.lastSeq,
    lastActivityAt: row.lastActivityAt,
    createdAt: row.createdAt,
  };
}

const HIDDEN: ClientMessagePart = { type: "hidden" };

/** Progress rows a customer may see: the "thinking" row and notes passed on to the agency. */
export const AGENCY_NOTE_STEP_PREFIX = "agency-note";

const GENERIC_ERROR = "Yanıt tamamlanamadı. Biraz sonra yeniden yazabilirsiniz; ajans da görüyor.";

export function toClientPart(part: MessagePart): ClientMessagePart {
  switch (part.type) {
    case "text":
      return { type: "text", text: part.text };
    case "attachment":
      return {
        type: "attachment",
        assetId: part.assetId,
        kind: part.kind,
        mimeType: part.mimeType,
        filename: part.filename,
      };
    case "content_ref":
      return { type: "content_ref", contentId: part.contentId, note: part.note };
    case "progress": {
      const note = part.stepId.startsWith(AGENCY_NOTE_STEP_PREFIX);
      if (part.stepId !== "thinking" && !note) return HIDDEN;
      const state =
        part.state === "failed"
          ? "failed"
          : part.state === "running" || part.state === "pending"
            ? "running"
            : "done";
      return { type: "status", label: part.label, state, detail: note ? part.detail : null };
    }
    case "tool_step":
      return {
        type: "status",
        label: part.state === "running" ? "Bilgilere bakılıyor…" : "Bilgilere bakıldı",
        state: part.state === "running" ? "running" : part.state === "done" ? "done" : "failed",
        detail: null,
      };
    case "error":
      return { type: "error", message: GENERIC_ERROR };
    default:
      // plan_proposal, question, consent, approval_request: never for customers.
      return HIDDEN;
  }
}

export function toClientMessage(message: Message): ClientMessage {
  return {
    id: message.id,
    conversationId: message.conversationId,
    author:
      message.role === "user"
        ? message.authorKind === "client"
          ? "client"
          : "agency"
        : "assistant",
    status: message.status,
    parts: message.parts.map(toClientPart),
    createdAt: message.createdAt,
  };
}

/**
 * One owner stream frame in the customer's shape (`null`: send nothing). Stored events always map
 * to a frame with the same seq, so the customer's stream stays gap-free.
 */
export function toClientFrame(
  frame: ConversationStreamMessage,
): ClientConversationStreamMessage | null {
  switch (frame.type) {
    case "conversation.snapshot":
      return {
        type: "conversation.snapshot",
        seq: frame.seq,
        conversation: toClientConversation(frame.conversation),
        messages: frame.messages.map(toClientMessage),
        hasMoreMessages: frame.hasMoreMessages,
        online: frame.presence.online,
      };
    case "conversation.resumed":
      return {
        type: "conversation.resumed",
        seq: frame.seq,
        replayed: frame.replayed,
        online: frame.presence.online,
      };
    case "message.created":
    case "message.updated":
      return { type: frame.type, seq: frame.seq, message: toClientMessage(frame.message) };
    case "part.added":
    case "part.updated":
      return {
        type: frame.type,
        seq: frame.seq,
        messageId: frame.messageId,
        index: frame.index,
        part: toClientPart(frame.part),
      };
    case "text.delta":
      return {
        type: "text.delta",
        seq: frame.seq,
        messageId: frame.messageId,
        index: frame.index,
        text: frame.text,
      };
    case "conversation.updated":
      return {
        type: "conversation.updated",
        seq: frame.seq,
        conversation: toClientConversation(frame.conversation),
      };
    case "run.updated":
    case "plan.updated":
      return { type: "event.hidden", seq: frame.seq };
    case "presence":
      return { type: "presence", online: frame.presence.online };
    case "pong":
      return { type: "pong", ts: frame.ts };
  }
}

// --- the agent in customer mode ------------------------------------------------------------------

const NOT_IN_CLIENT_CHAT = "Müşteri sohbetinde bu işlem yapılamaz.";

export function clientChatForbidden(message = NOT_IN_CLIENT_CHAT): ApiProblem {
  return new ApiProblem("forbidden", message);
}

/** The conversation of a run, when it is a customer conversation (else null). */
export async function clientConversationOfRun(
  db: Db,
  runId: string,
): Promise<ConversationRow | null> {
  const [row] = await db
    .select({ conversation: conversations })
    .from(agentRuns)
    .innerJoin(conversations, eq(conversations.id, agentRuns.conversationId))
    .where(eq(agentRuns.id, runId))
    .limit(1);
  return row && isClientConversation(row.conversation) ? row.conversation : null;
}

/**
 * Second lock for the agent in customer mode (see 3. above): a worker request naming a run of a
 * customer conversation in `X-Studio-Run` may reach only that run's own turn API. A run that does
 * not exist is refused as well (a worker never names one it was not given). Requests without the
 * header, and every other principal, pass unchanged.
 */
export const clientRunGuard: MiddlewareHandler<AppEnv> = async (c, next) => {
  const runId = c.req.header(CLIENT_RUN_HEADER)?.trim();
  if (!runId || c.get("principal")?.kind !== "worker") return next();
  const db = createDb(c.env.DB);
  const run = await db.query.agentRuns.findFirst({ where: eq(agentRuns.id, runId) });
  if (!run) return c.json(errorBody("forbidden", NOT_IN_CLIENT_CHAT), 403);
  const conversation = await clientConversationOfRun(db, runId);
  if (!conversation) return next();
  const own = `/api/worker/runs/${runId}`;
  if (c.req.path === own || c.req.path.startsWith(`${own}/`)) return next();
  return c.json(errorBody("forbidden", NOT_IN_CLIENT_CHAT), 403);
};
