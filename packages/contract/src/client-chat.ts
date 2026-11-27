import { z } from "zod";
import { AssetKind } from "./asset.ts";
import {
  ConversationStatus,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_USER_TEXT_BYTES,
  MessageStatus,
} from "./chat.ts";
import { EntityId, PageQuery, pageOf, Timestamp, utf8Length } from "./common.ts";

/*
 * Customer conversations (client surface, after Aşama 5): a `client` account talks with the
 * agency's agent about ITS brands, and the agency (the owner) can read and answer in the same
 * conversation. Owner chats (`audience: "owner"`) are never visible to a customer.
 *
 * The customer gets reduced shapes (never the owner's `Conversation` / `Message`): no agent
 * session, no run usage or cost, no tool names, no plans, no consent / question / approval cards,
 * no internal error text. Parts keep their index (hidden ones become `{ type: "hidden" }`) so the
 * stream's `part.*` and `text.delta` events line up with the message.
 *
 *   client:  GET  /api/client/conversations?brandId&limit&cursor
 *            POST /api/client/conversations                    { brandId, title? }
 *            GET  /api/client/conversations/{id}
 *            GET  /api/client/conversations/{id}/messages?limit&cursor   (newest first)
 *            POST /api/client/conversations/{id}/messages       { text, attachmentAssetIds?, clientMessageId? }
 *            GET  /api/client/conversations/{id}/stream?after   (WebSocket, ClientConversationStreamMessage)
 *   owner:   GET  /api/conversations?audience=client|all       (default: owner chats only)
 *            GET  /api/conversations/client-summary            (waiting customer conversations)
 *            POST /api/conversations/{id}/agency-reply         { text, clientMessageId? }
 *            POST /api/conversations/{id}/client-read
 *   worker (agent in customer mode; `X-Studio-Run: <runId>` header):
 *            GET  /api/worker/runs/{runId}/client/contents?state&limit&cursor
 *            GET  /api/worker/runs/{runId}/client/contents/{id}
 *            GET  /api/worker/runs/{runId}/client/calendar?from&to
 *            POST /api/worker/runs/{runId}/client/revisions     { contentId, body, slideIndex? }
 *
 * In a customer conversation the agent cannot produce, design, revise, approve, schedule,
 * publish, delete or edit brands / products / accounts / budgets: those tools are not offered to
 * it, and the API refuses such work from a customer run (403) as a second lock.
 */

/** Who wrote a message, as the customer sees it. */
export const ClientMessageAuthor = z
  .enum(["client", "agency", "assistant"])
  .meta({ id: "ClientMessageAuthor" });
export type ClientMessageAuthor = z.infer<typeof ClientMessageAuthor>;

export const ClientConversation = z
  .object({
    id: EntityId,
    brandId: EntityId,
    /** "" until the first message names it. */
    title: z.string(),
    status: ConversationStatus,
    /** The agent is writing an answer (a run is queued or running). */
    agentBusy: z.boolean(),
    /** Seq of the last stream event (resume the stream with `?after=`). */
    lastSeq: z.number().int().min(0),
    lastActivityAt: Timestamp,
    createdAt: Timestamp,
  })
  .meta({ id: "ClientConversation" });
export type ClientConversation = z.infer<typeof ClientConversation>;

export const ClientConversationCreate = z
  .object({
    brandId: EntityId,
    title: z.string().trim().max(200).default(""),
  })
  .meta({ id: "ClientConversationCreate" });
export type ClientConversationCreate = z.input<typeof ClientConversationCreate>;

export const ClientConversationListQuery = PageQuery.extend({ brandId: EntityId.optional() });
export type ClientConversationListQuery = z.input<typeof ClientConversationListQuery>;

/** Most recently active first. */
export const ClientConversationList = pageOf(ClientConversation, "ClientConversationList");
export type ClientConversationList = z.infer<typeof ClientConversationList>;

// --- message parts (index-preserving) -----------------------------------------------------------

export const ClientTextPart = z
  .object({ type: z.literal("text"), text: z.string() })
  .meta({ id: "ClientTextPart" });

/** A file in the conversation (download with `GET /api/client/media/{assetId}`). */
export const ClientAttachmentPart = z
  .object({
    type: z.literal("attachment"),
    assetId: EntityId,
    kind: AssetKind,
    mimeType: z.string(),
    filename: z.string().nullable(),
  })
  .meta({ id: "ClientAttachmentPart" });

/** A post the customer can open (`GET /api/client/contents/{contentId}`). */
export const ClientContentRefPart = z
  .object({
    type: z.literal("content_ref"),
    contentId: EntityId,
    note: z.string().nullable(),
  })
  .meta({ id: "ClientContentRefPart" });

/**
 * What the agent is doing, in plain words ("Düşünüyor…", "Bilgilere bakılıyor…"), and the
 * "Ajansa iletildi" card of a note the agent passed on (`detail` = the note).
 */
export const ClientStatusPart = z
  .object({
    type: z.literal("status"),
    label: z.string(),
    state: z.enum(["running", "done", "failed"]),
    detail: z.string().nullable(),
  })
  .meta({ id: "ClientStatusPart" });

export const ClientErrorPart = z
  .object({ type: z.literal("error"), message: z.string() })
  .meta({ id: "ClientErrorPart" });

/** Something only the agency sees; keeps the part's index. Do not render. */
export const ClientHiddenPart = z
  .object({ type: z.literal("hidden") })
  .meta({ id: "ClientHiddenPart" });

export const ClientMessagePart = z
  .discriminatedUnion("type", [
    ClientTextPart,
    ClientAttachmentPart,
    ClientContentRefPart,
    ClientStatusPart,
    ClientErrorPart,
    ClientHiddenPart,
  ])
  .meta({ id: "ClientMessagePart" });
export type ClientMessagePart = z.infer<typeof ClientMessagePart>;

export const ClientMessage = z
  .object({
    id: EntityId,
    conversationId: EntityId,
    /**
     * `client`: a customer of the brand (every customer account of the brand sees the brand's
     * customer conversations); `agency`: the agency's own reply; `assistant`: the agent.
     */
    author: ClientMessageAuthor,
    status: MessageStatus,
    parts: z.array(ClientMessagePart),
    createdAt: Timestamp,
  })
  .meta({ id: "ClientMessage" });
export type ClientMessage = z.infer<typeof ClientMessage>;

export const ClientMessageListQuery = PageQuery;
export type ClientMessageListQuery = z.input<typeof ClientMessageListQuery>;

/** Newest first (page backwards with `cursor`); reverse for display. */
export const ClientMessageList = pageOf(ClientMessage, "ClientMessageList");
export type ClientMessageList = z.infer<typeof ClientMessageList>;

const userText = z
  .string()
  .trim()
  .min(1)
  .max(MAX_USER_TEXT_BYTES)
  .refine((s) => utf8Length(s) <= MAX_USER_TEXT_BYTES, "text is too large");

export const ClientMessageCreate = z
  .object({
    text: userText,
    /** Files this account sent the brand first (`POST /api/client/uploads`). */
    attachmentAssetIds: z
      .array(EntityId)
      .max(MAX_ATTACHMENTS_PER_MESSAGE)
      .refine((ids) => new Set(ids).size === ids.length, "attachments must be unique")
      .default([]),
    /** Idempotency key: the same key answers the original message (`replayed: true`). */
    clientMessageId: z.string().min(1).max(128).optional(),
  })
  .meta({ id: "ClientMessageCreate" });
export type ClientMessageCreate = z.input<typeof ClientMessageCreate>;

export const ClientMessageResult = z
  .object({
    message: ClientMessage,
    /** The agent will answer (a run was queued). */
    agentReplying: z.boolean(),
    replayed: z.boolean(),
  })
  .meta({ id: "ClientMessageResult" });
export type ClientMessageResult = z.infer<typeof ClientMessageResult>;

// --- stream ----------------------------------------------------------------------------------

/*
 * GET /api/client/conversations/{id}/stream[?after=<seq>] (WebSocket): the owner's stream
 * protocol (chat-stream.ts) in the reduced shapes. Every stored event keeps its seq (gap-free):
 * events the customer must not see arrive as `event.hidden` (apply nothing, remember the seq).
 * `presence` carries only whether the agency's agent is online.
 */

const Seq = z.number().int().min(1);

export const ClientConversationStreamMessage = z
  .discriminatedUnion("type", [
    z.object({
      type: z.literal("conversation.snapshot"),
      seq: z.number().int().min(0),
      conversation: ClientConversation,
      /** Oldest first. */
      messages: z.array(ClientMessage),
      hasMoreMessages: z.boolean(),
      online: z.boolean(),
    }),
    z.object({
      type: z.literal("conversation.resumed"),
      seq: z.number().int().min(0),
      replayed: z.number().int().min(0),
      online: z.boolean(),
    }),
    z.object({ type: z.literal("message.created"), seq: Seq, message: ClientMessage }),
    z.object({ type: z.literal("message.updated"), seq: Seq, message: ClientMessage }),
    z.object({
      type: z.literal("part.added"),
      seq: Seq,
      messageId: z.string(),
      index: z.number().int().min(0),
      part: ClientMessagePart,
    }),
    z.object({
      type: z.literal("part.updated"),
      seq: Seq,
      messageId: z.string(),
      index: z.number().int().min(0),
      part: ClientMessagePart,
    }),
    z.object({
      type: z.literal("text.delta"),
      seq: Seq,
      messageId: z.string(),
      index: z.number().int().min(0),
      text: z.string(),
    }),
    z.object({
      type: z.literal("conversation.updated"),
      seq: Seq,
      conversation: ClientConversation,
    }),
    /** A stored event the customer does not see: only advance the seq. */
    z.object({ type: z.literal("event.hidden"), seq: Seq }),
    z.object({ type: z.literal("presence"), online: z.boolean() }),
    z.object({ type: z.literal("pong"), ts: z.number() }),
  ])
  .meta({ id: "ClientConversationStreamMessage" });
export type ClientConversationStreamMessage = z.infer<typeof ClientConversationStreamMessage>;

export function encodeClientConversationStreamMessage(
  message: ClientConversationStreamMessage,
): string {
  return JSON.stringify(ClientConversationStreamMessage.parse(message));
}

/** Parse a frame of the customer conversation stream. Never throws. */
export function decodeClientConversationStreamMessage(
  raw: unknown,
): { ok: true; message: ClientConversationStreamMessage } | { ok: false; error: string } {
  if (typeof raw !== "string") return { ok: false, error: "frame must be a text (JSON) message" };
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { ok: false, error: "frame is not valid JSON" };
  }
  const parsed = ClientConversationStreamMessage.safeParse(data);
  return parsed.success
    ? { ok: true, message: parsed.data }
    : { ok: false, error: z.prettifyError(parsed.error) };
}

// --- owner side --------------------------------------------------------------------------------

/** The agency answers the customer in their conversation (no agent run starts). */
export const AgencyReplyCreate = z
  .object({
    text: userText,
    clientMessageId: z.string().min(1).max(128).optional(),
  })
  .meta({ id: "AgencyReplyCreate" });
export type AgencyReplyCreate = z.input<typeof AgencyReplyCreate>;

/** Customer conversations waiting for the agency (oldest wait first, at most 100). */
export const ClientConversationSummary = z
  .object({
    /** Customer conversations with an unanswered customer message. */
    waitingCount: z.number().int().min(0),
    waiting: z.array(
      z.object({
        conversationId: EntityId,
        brandId: EntityId.nullable(),
        title: z.string(),
        since: Timestamp,
      }),
    ),
  })
  .meta({ id: "ClientConversationSummary" });
export type ClientConversationSummary = z.infer<typeof ClientConversationSummary>;

// --- worker side (agent in customer mode) --------------------------------------------------------

/** Header the worker sends on every API call of a turn: the run it acts for. */
export const CLIENT_RUN_HEADER = "X-Studio-Run";

/** The customer's change request, recorded on the post's note thread (as the customer's). */
export const ClientRevisionCreate = z
  .object({
    contentId: EntityId,
    body: z.string().trim().min(1).max(2_000),
    slideIndex: z.number().int().min(0).optional(),
  })
  .meta({ id: "ClientRevisionCreate" });
export type ClientRevisionCreate = z.input<typeof ClientRevisionCreate>;

export const ClientRevisionResult = z
  .object({
    /** `changes_requested` on a post sent for approval; otherwise a note (`comment`). */
    kind: z.enum(["changes_requested", "comment"]),
    feedbackId: EntityId,
  })
  .meta({ id: "ClientRevisionResult" });
export type ClientRevisionResult = z.infer<typeof ClientRevisionResult>;
