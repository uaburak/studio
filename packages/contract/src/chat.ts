import { z } from "zod";
import {
  AgentSession,
  ConsentPart,
  ConsentPartInput,
  RunSessionInput,
  ToolStepPart,
  ToolStepPartInput,
} from "./agent.ts";
import { Asset, AssetKind } from "./asset.ts";
import { Brand } from "./brand.ts";
import { BrandProduct } from "./brand-product.ts";
import { BrandProfile } from "./brand-profile.ts";
import { BrandSkill } from "./brand-skill.ts";
import { AttachmentAlias, MessageMention, TurnAlias } from "./chat-alias.ts";
import {
  AgentEffort,
  AgentModel,
  EntityId,
  jsonWithin,
  nonEmptyUpdate,
  PageQuery,
  pageOf,
  SyncQuery,
  syncPageOf,
  Timestamp,
  utf8Length,
} from "./common.ts";
import { Content } from "./content.ts";
import { MessageEntityMention } from "./mention.ts";
import { MAX_PLAN_ITEMS, Plan, PlanItemInput } from "./plan.ts";
import { PlanningContext } from "./planning.ts";

/*
 * Conversations (task A2): the AI chat that is Studio's main surface.
 *
 * A conversation holds ordered messages. A message has a role, a status and
 * an ordered list of typed parts (text, attachment, plan proposal, content
 * reference, question, progress, error). Every user message starts an agent
 * run, which the API turns into a `chat.turn` job; the Mac worker runs the
 * agent and writes the assistant message back through the turn API
 * (`/api/worker/runs/{runId}/...`). Clients follow everything live on
 * `/api/conversations/{id}/stream` (see chat-stream.ts).
 */

// --- limits ---------------------------------------------------------------------

/** User message text (UTF-8 bytes). */
export const MAX_USER_TEXT_BYTES = 20_000;
export const MAX_ATTACHMENTS_PER_MESSAGE = 10;
/** One text part of an assistant message (UTF-8 bytes). */
export const MAX_TEXT_PART_BYTES = 100_000;
/** One streamed text delta (UTF-8 bytes). Batch more often rather than sending bigger deltas. */
export const MAX_TEXT_DELTA_BYTES = 16_384;
export const MAX_PARTS_PER_MESSAGE = 64;
/** Whole message as stored (JSON of all parts). */
export const MAX_MESSAGE_BYTES = 512_000;
/** Operations in one `POST /api/worker/runs/{id}/ops` call. */
export const MAX_TURN_OPS = 100;
/** Messages handed to the agent in the turn context (newest ones). */
export const TURN_CONTEXT_MESSAGES = 100;

/** Agent-chosen identifiers inside a message (question ids, option ids, progress step ids). */
export const PartKey = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_.:-]+$/, "letters, digits and _ . : - only");

const bytesAtMost = (max: number) => (s: string) => utf8Length(s) <= max;

// --- conversations ------------------------------------------------------------------

export const ConversationStatus = z.enum(["active", "archived"]).meta({ id: "ConversationStatus" });
export type ConversationStatus = z.infer<typeof ConversationStatus>;

const ConversationTitle = z.string().trim().max(200);

/**
 * Who a conversation is for: `owner` (the owner's own chat with the agent; never shown to a
 * customer) or `client` (a customer's chat, opened from the client surface: brand-scoped, the
 * agent answers in customer mode and cannot produce, approve, schedule or publish; see
 * client-chat.ts).
 */
export const ConversationAudience = z
  .enum(["owner", "client"])
  .meta({ id: "ConversationAudience" });
export type ConversationAudience = z.infer<typeof ConversationAudience>;

/** Who wrote a user message of a customer conversation; null / absent: the owner (own chats). */
export const MessageAuthorKind = z.enum(["client", "agency"]).meta({ id: "MessageAuthorKind" });
export type MessageAuthorKind = z.infer<typeof MessageAuthorKind>;

export const Conversation = z
  .object({
    id: EntityId,
    /** Optional: a chat can start without a brand; the agent or the user sets it later (once). */
    brandId: EntityId.nullable(),
    /** "" until set; the first user message fills it when empty. */
    title: z.string(),
    status: ConversationStatus,
    /** The queued or running agent run, if any (at most one per conversation). */
    activeRunId: EntityId.nullable(),
    /** Sequence number of the last stream event (0 = none yet). */
    lastSeq: z.number().int().min(0),
    /**
     * Claude Code session of the last completed agent turn (task A5); the
     * worker continues it while nothing else was said since. Always sent by
     * the server (null when there is none).
     */
    agentSession: AgentSession.nullable().optional(),
    /** Always sent by this server; absent from older ones (= `owner`). */
    audience: ConversationAudience.optional(),
    /**
     * `client` conversations: when the oldest customer message the agency has not answered (or
     * marked read) arrived; null when nothing waits. Always null for the owner's own chats.
     */
    clientWaitingSince: Timestamp.nullable().optional(),
    lastActivityAt: Timestamp,
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .meta({ id: "Conversation" });
export type Conversation = z.infer<typeof Conversation>;

export const ConversationCreate = z
  .object({
    brandId: EntityId.optional(),
    title: ConversationTitle.default(""),
  })
  .meta({ id: "ConversationCreate" });
export type ConversationCreate = z.input<typeof ConversationCreate>;

/** Rename, archive / unarchive, or set the brand of a brand-less conversation. */
export const ConversationUpdate = z
  .object({
    title: ConversationTitle.optional(),
    status: ConversationStatus.optional(),
    /**
     * Sets the brand while the conversation has none, or moves a conversation that has no
     * messages yet; once a message was sent the brand is never changed (409 `conflict`).
     */
    brandId: EntityId.optional(),
  })
  .refine(nonEmptyUpdate, "at least one field is required")
  .meta({ id: "ConversationUpdate" });
export type ConversationUpdate = z.input<typeof ConversationUpdate>;

export const ConversationListQuery = PageQuery.extend({
  ...SyncQuery.shape,
  brandId: EntityId.optional(),
  status: ConversationStatus.optional(),
  /**
   * `owner` (default): the owner's own chats, as before customer conversations existed;
   * `client`: customer conversations only; `all`: both.
   */
  audience: z.enum(["owner", "client", "all"]).optional(),
});
export type ConversationListQuery = z.input<typeof ConversationListQuery>;

/** Most recently active first. */
export const ConversationList = syncPageOf(Conversation, "ConversationList");
export type ConversationList = z.infer<typeof ConversationList>;

// --- message parts ----------------------------------------------------------------------

export const MessageRole = z.enum(["user", "assistant", "system"]).meta({ id: "MessageRole" });
export type MessageRole = z.infer<typeof MessageRole>;

/**
 * `streaming` while the agent is still writing it; `complete` / `failed` /
 * `cancelled` follow the run. User and system messages are `complete`.
 */
export const MessageStatus = z
  .enum(["streaming", "complete", "failed", "cancelled"])
  .meta({ id: "MessageStatus" });
export type MessageStatus = z.infer<typeof MessageStatus>;

export const MessagePartType = z
  .enum([
    "text",
    "attachment",
    "plan_proposal",
    "content_ref",
    "question",
    "progress",
    "error",
    "tool_step",
    "consent",
    "approval_request",
  ])
  .meta({ id: "MessagePartType" });
export type MessagePartType = z.infer<typeof MessagePartType>;

export const TextPart = z
  .object({ type: z.literal("text"), text: z.string() })
  .meta({ id: "TextPart" });

/** An uploaded asset; the server copies the metadata a chat bubble needs. */
export const AttachmentPart = z
  .object({
    type: z.literal("attachment"),
    assetId: EntityId,
    kind: AssetKind,
    mimeType: z.string(),
    width: z.number().int().nullable(),
    height: z.number().int().nullable(),
    filename: z.string().nullable(),
    /**
     * The attachment's alias in the conversation when the part was stored
     * (`image`, `image-1`, ...). Display the current name: look `aliasId` up
     * in the conversation's aliases. Absent on parts stored before aliases.
     */
    alias: z.string().optional(),
    /** Stable alias id (see ConversationAlias). */
    aliasId: EntityId.optional(),
  })
  .meta({ id: "AttachmentPart" });

/** A plan card; the plan itself comes with the snapshot and `plan.updated` events. */
export const PlanProposalPart = z
  .object({ type: z.literal("plan_proposal"), planId: EntityId })
  .meta({ id: "PlanProposalPart" });

/** Points at a content item (and optionally one version of it). */
export const ContentRefPart = z
  .object({
    type: z.literal("content_ref"),
    contentId: EntityId,
    version: z.number().int().min(1).nullable(),
    note: z.string().nullable(),
  })
  .meta({ id: "ContentRefPart" });

/** `single`: pick one option; `multiple`: pick one or more; `text`: free text only. */
export const QuestionMode = z.enum(["single", "multiple", "text"]).meta({ id: "QuestionMode" });
export type QuestionMode = z.infer<typeof QuestionMode>;

/** Questions one card (one `ask_user` call) holds. */
export const MAX_QUESTIONS_PER_CARD = 4;
/** Short chip text above a question ("Motor", "Adet"). */
export const MAX_QUESTION_HEADER = 12;
export const MAX_QUESTION_PREVIEW = 2_000;

export const QuestionOption = z
  .object({
    id: PartKey,
    label: z.string().trim().min(1).max(200),
    description: z.string().max(1_000).nullable().default(null),
    /** The option the agent recommends (listed first; clients add "(Önerilen)" to its label). */
    recommended: z.boolean().optional(),
    /** Plain / monospace mock of what the option means, shown under the selected option. */
    preview: z.string().max(MAX_QUESTION_PREVIEW).nullable().optional(),
  })
  .meta({ id: "QuestionOption" });
export type QuestionOption = z.output<typeof QuestionOption>;

export const QuestionAnswer = z
  .object({
    optionIds: z.array(PartKey),
    text: z.string().nullable(),
    answeredAt: Timestamp,
    /** True when the owner skipped the question ("Atla"): no options and text null. */
    skipped: z.boolean().optional(),
  })
  .meta({ id: "QuestionAnswer" });
export type QuestionAnswer = z.infer<typeof QuestionAnswer>;

export const QuestionPart = z
  .object({
    type: z.literal("question"),
    /** Unique inside the message; the answer endpoint addresses the question by it. */
    questionId: PartKey,
    /** Short chip text (≤12 chars) naming the question in a multi-question card. */
    header: z.string().max(MAX_QUESTION_HEADER).optional(),
    prompt: z.string(),
    mode: QuestionMode,
    options: z.array(QuestionOption),
    /** Choice questions may also accept a free-text answer ("başka bir şey"). */
    allowText: z.boolean(),
    /** Null until the user answers; an answer is final. */
    answer: QuestionAnswer.nullable(),
  })
  .meta({ id: "QuestionPart" });

export const ProgressState = z
  .enum(["pending", "running", "done", "failed", "skipped"])
  .meta({ id: "ProgressState" });
export type ProgressState = z.infer<typeof ProgressState>;

/** One step of the agent's work ("Marka profili okunuyor", "3/12 post"). Replace it to update. */
export const ProgressPart = z
  .object({
    type: z.literal("progress"),
    stepId: PartKey,
    label: z.string(),
    state: ProgressState,
    detail: z.string().nullable(),
    current: z.number().int().min(0).nullable(),
    total: z.number().int().min(0).nullable(),
  })
  .meta({ id: "ProgressPart" });

export const ErrorPart = z
  .object({
    type: z.literal("error"),
    message: z.string(),
    code: z.string().nullable(),
    retryable: z.boolean(),
  })
  .meta({ id: "ErrorPart" });

/**
 * A generated picture waiting for the owner's word (approval.ts): the card shows the pictures,
 * the check report and Onayla / Reddet / Yeniden üret. Read the request with
 * `GET /api/approvals/{approvalId}`; `approval.updated` on the job stream announces changes.
 */
export const ApprovalRequestPart = z
  .object({ type: z.literal("approval_request"), approvalId: EntityId })
  .meta({ id: "ApprovalRequestPart" });
export type ApprovalRequestPart = z.infer<typeof ApprovalRequestPart>;

export const MessagePart = z
  .discriminatedUnion("type", [
    TextPart,
    AttachmentPart,
    PlanProposalPart,
    ContentRefPart,
    QuestionPart,
    ProgressPart,
    ErrorPart,
    ToolStepPart,
    ConsentPart,
    ApprovalRequestPart,
  ])
  .meta({ id: "MessagePart" });
export type MessagePart = z.infer<typeof MessagePart>;
export type TextPart = z.infer<typeof TextPart>;
export type AttachmentPart = z.infer<typeof AttachmentPart>;
export type PlanProposalPart = z.infer<typeof PlanProposalPart>;
export type ContentRefPart = z.infer<typeof ContentRefPart>;
export type QuestionPart = z.infer<typeof QuestionPart>;
export type ProgressPart = z.infer<typeof ProgressPart>;
export type ErrorPart = z.infer<typeof ErrorPart>;

// --- part inputs (what the agent writes) -------------------------------------------------

export const TextPartInput = z
  .object({
    type: z.literal("text"),
    text: z.string().refine(bytesAtMost(MAX_TEXT_PART_BYTES), "text part is too large"),
  })
  .meta({ id: "TextPartInput" });

/**
 * The asset must belong to the conversation's brand. It gets the next free
 * alias unless it already has one or `alias` asks for a name.
 */
export const AttachmentPartInput = z
  .object({
    type: z.literal("attachment"),
    assetId: EntityId,
    alias: AttachmentAlias.optional(),
  })
  .meta({ id: "AttachmentPartInput" });

/** The plan must belong to the conversation (normally added by `PUT .../plan`). */
export const PlanProposalPartInput = z
  .object({ type: z.literal("plan_proposal"), planId: EntityId })
  .meta({ id: "PlanProposalPartInput" });

export const ContentRefPartInput = z
  .object({
    type: z.literal("content_ref"),
    contentId: EntityId,
    version: z.number().int().min(1).nullable().default(null),
    note: z.string().max(2_000).nullable().default(null),
  })
  .meta({ id: "ContentRefPartInput" });

export const QuestionPartInput = z
  .object({
    type: z.literal("question"),
    questionId: PartKey,
    header: z.string().trim().min(1).max(MAX_QUESTION_HEADER).optional(),
    prompt: z.string().trim().min(1).max(2_000),
    mode: QuestionMode,
    options: z.array(QuestionOption).max(12).default([]),
    allowText: z.boolean().default(false),
  })
  .refine(
    (q) => (q.mode === "text" ? q.options.length === 0 : q.options.length >= 2),
    "choice questions need at least 2 options; text questions take none",
  )
  .refine(
    (q) => new Set(q.options.map((o) => o.id)).size === q.options.length,
    "option ids must be unique",
  )
  .meta({ id: "QuestionPartInput" });

export const ProgressPartInput = z
  .object({
    type: z.literal("progress"),
    stepId: PartKey,
    label: z.string().trim().min(1).max(200),
    state: ProgressState,
    detail: z.string().max(2_000).nullable().default(null),
    current: z.number().int().min(0).nullable().default(null),
    total: z.number().int().min(0).nullable().default(null),
  })
  .meta({ id: "ProgressPartInput" });

export const ErrorPartInput = z
  .object({
    type: z.literal("error"),
    message: z.string().trim().min(1).max(4_000),
    code: z.string().max(100).nullable().default(null),
    retryable: z.boolean().default(false),
  })
  .meta({ id: "ErrorPartInput" });

export const ApprovalRequestPartInput = z
  .object({ type: z.literal("approval_request"), approvalId: EntityId })
  .meta({ id: "ApprovalRequestPartInput" });

export const MessagePartInput = z
  .discriminatedUnion("type", [
    TextPartInput,
    AttachmentPartInput,
    PlanProposalPartInput,
    ContentRefPartInput,
    QuestionPartInput,
    ProgressPartInput,
    ErrorPartInput,
    ToolStepPartInput,
    ConsentPartInput,
    ApprovalRequestPartInput,
  ])
  .meta({ id: "MessagePartInput" });
export type MessagePartInput = z.input<typeof MessagePartInput>;

// --- messages ----------------------------------------------------------------------------

export const Message = z
  .object({
    id: EntityId,
    conversationId: EntityId,
    role: MessageRole,
    status: MessageStatus,
    /** Agent run that produced the message (assistant messages); null for user messages. */
    runId: EntityId.nullable(),
    parts: z.array(MessagePart),
    /**
     * `@alias` references the server resolved in a user message's text part,
     * in text order (repeats included). Always sent by the server (empty for
     * assistant and system messages); optional for older stored events.
     */
    mentions: z.array(MessageMention).optional(),
    /**
     * `@product` / `@post` references the server resolved in a user message's text (mention.ts),
     * in text order. Always sent by this server (empty when none); absent from older ones.
     */
    entityMentions: z.array(MessageEntityMention).optional(),
    /**
     * User messages of a customer conversation: `client` (the customer) or `agency` (the owner's
     * reply). Absent everywhere else.
     */
    authorKind: MessageAuthorKind.nullable().optional(),
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .meta({ id: "Message" });
export type Message = z.infer<typeof Message>;

export const MessageListQuery = PageQuery;
export type MessageListQuery = z.input<typeof MessageListQuery>;

/** Newest first (page backwards with `cursor`); reverse for display. */
export const MessageList = pageOf(Message, "MessageList");
export type MessageList = z.infer<typeof MessageList>;

/** One attachment of a user message, optionally with the alias the owner chose. */
export const UserMessageAttachment = z
  .object({
    assetId: EntityId,
    /** Requested alias; omitted = next free one (`image`, `image-1`, ...). 409 if taken. */
    alias: AttachmentAlias.optional(),
  })
  .meta({ id: "UserMessageAttachment" });
export type UserMessageAttachment = z.input<typeof UserMessageAttachment>;

export const UserMessageCreate = z
  .object({
    text: z
      .string()
      .trim()
      .max(MAX_USER_TEXT_BYTES)
      .refine(bytesAtMost(MAX_USER_TEXT_BYTES), "text is too large")
      .optional(),
    /** Existing assets of the conversation's brand (upload them first with POST /api/assets). */
    attachmentAssetIds: z
      .array(EntityId)
      .max(MAX_ATTACHMENTS_PER_MESSAGE)
      .refine((ids) => new Set(ids).size === ids.length, "attachments must be unique")
      .default([]),
    /**
     * Same as `attachmentAssetIds`, with an optional requested alias per
     * attachment. Use one of the two fields, not both.
     */
    attachments: z
      .array(UserMessageAttachment)
      .max(MAX_ATTACHMENTS_PER_MESSAGE)
      .refine(
        (list) => new Set(list.map((a) => a.assetId)).size === list.length,
        "attachments must be unique",
      )
      .refine((list) => {
        const names = list.flatMap((a) => (a.alias ? [a.alias] : []));
        return new Set(names).size === names.length;
      }, "requested aliases must be unique")
      .optional(),
    /**
     * Client-generated idempotency key. Sending the same key again returns
     * the original message and run (`replayed: true`) instead of a second turn.
     */
    clientMessageId: z.string().min(1).max(128).optional(),
    /** Model the turn should use; absent = the worker's default. Stored on the run as `model`. */
    model: AgentModel.optional(),
    /** Reasoning effort for the turn; absent = the worker's default. Stored on the run as `effort`. */
    effort: AgentEffort.optional(),
  })
  .refine(
    (m) =>
      (m.text !== undefined && m.text.length > 0) ||
      m.attachmentAssetIds.length > 0 ||
      (m.attachments?.length ?? 0) > 0,
    "a message needs text or at least one attachment",
  )
  .refine((m) => !(m.attachmentAssetIds.length > 0 && (m.attachments?.length ?? 0) > 0), {
    message: "use either attachmentAssetIds or attachments, not both",
    path: ["attachments"],
  })
  .meta({ id: "UserMessageCreate" });
export type UserMessageCreate = z.input<typeof UserMessageCreate>;

export const QuestionAnswerCreate = z
  .object({
    questionId: PartKey,
    optionIds: z.array(PartKey).max(12).default([]),
    text: z.string().trim().max(4_000).optional(),
  })
  .meta({ id: "QuestionAnswerCreate" });
export type QuestionAnswerCreate = z.input<typeof QuestionAnswerCreate>;

/**
 * Several answers of one message at once (a multi-question card): applied all or nothing, and
 * the run resumes once. `skipped` questions are recorded as answers with no options, text null
 * and `skipped: true`.
 */
export const QuestionAnswersCreate = z
  .object({
    answers: z.array(QuestionAnswerCreate).max(MAX_PARTS_PER_MESSAGE).default([]),
    skipped: z.array(PartKey).max(MAX_PARTS_PER_MESSAGE).default([]),
  })
  .refine((b) => b.answers.length + b.skipped.length > 0, {
    message: "answer or skip at least one question",
    path: ["answers"],
  })
  .refine(
    (b) => {
      const ids = [...b.answers.map((a) => a.questionId), ...b.skipped];
      return new Set(ids).size === ids.length;
    },
    { message: "each question appears once (answered or skipped)", path: ["answers"] },
  )
  .meta({ id: "QuestionAnswersCreate" });
export type QuestionAnswersCreate = z.input<typeof QuestionAnswersCreate>;

/** Answer check shared by the server and clients; returns an error message or null. */
export function checkQuestionAnswer(
  question: Pick<QuestionPart, "mode" | "options" | "allowText">,
  answer: {
    optionIds: readonly string[];
    text?: string | null | undefined;
    skipped?: boolean | undefined;
  },
): string | null {
  const text = answer.text?.trim() ?? "";
  const ids = answer.optionIds;
  if (answer.skipped) {
    return ids.length > 0 || text ? "a skipped question takes no options or text" : null;
  }
  if (new Set(ids).size !== ids.length) return "option ids must be unique";
  const known = new Set(question.options.map((o) => o.id));
  const unknown = ids.find((id) => !known.has(id));
  if (unknown) return `unknown option ${unknown}`;
  if (question.mode === "text") {
    if (ids.length > 0) return "this question takes a text answer, not options";
    return text ? null : "a text answer is required";
  }
  if (text && !question.allowText) return "this question does not accept free text";
  if (question.mode === "single" && ids.length > 1) return "pick exactly one option";
  if (ids.length === 0 && !text) return "pick an option";
  return null;
}

// --- agent runs ------------------------------------------------------------------------------

export const AgentRunStatus = z
  .enum(["queued", "running", "completed", "failed", "cancelled"])
  .meta({ id: "AgentRunStatus" });
export type AgentRunStatus = z.infer<typeof AgentRunStatus>;

/**
 *   queued  -> running (worker start) | cancelled (user) | failed (job failed before start)
 *   running -> running (new attempt after the worker lost the job) | queued (job requeued)
 *            | completed | failed | cancelled
 *   completed, failed, cancelled: final
 */
export const RUN_TRANSITIONS = {
  queued: ["running", "cancelled", "failed", "completed"],
  running: ["queued", "completed", "failed", "cancelled"],
  completed: [],
  failed: [],
  cancelled: [],
} as const satisfies Record<AgentRunStatus, readonly AgentRunStatus[]>;

export const ACTIVE_RUN_STATUSES = ["queued", "running"] as const satisfies AgentRunStatus[];
export function isActiveRunStatus(status: AgentRunStatus): boolean {
  return (ACTIVE_RUN_STATUSES as readonly AgentRunStatus[]).includes(status);
}

/** Model usage as the worker reports it; known fields are typed, extra numeric/string fields are kept. */
export const RunUsage = z
  .object({
    inputTokens: z.number().int().min(0).optional(),
    outputTokens: z.number().int().min(0).optional(),
    cacheReadTokens: z.number().int().min(0).optional(),
    cacheWriteTokens: z.number().int().min(0).optional(),
    costUsd: z.number().min(0).optional(),
    durationMs: z.number().int().min(0).optional(),
  })
  .catchall(z.union([z.number(), z.string().max(200)]))
  .refine(jsonWithin(4_000), "usage is too large")
  .meta({ id: "RunUsage" });
export type RunUsage = z.infer<typeof RunUsage>;

export const AgentRun = z
  .object({
    id: EntityId,
    conversationId: EntityId,
    /** The user message (or the answered assistant message) that started the run. */
    triggerMessageId: EntityId,
    /** The `chat.turn` job that executes the run. */
    jobId: EntityId.nullable(),
    status: AgentRunStatus,
    /** Worker attempt currently writing (0 until the worker starts). */
    attempt: z.number().int().min(0),
    /**
     * Requested model (`opus` / `sonnet` / `haiku`) from the user's message
     * until the worker finishes the run; `complete` / `fail` may then replace
     * it with the model id actually used. Null = worker default.
     */
    model: z.string().nullable(),
    /** Requested reasoning effort; null = worker default. Always sent by the server. */
    effort: AgentEffort.nullable().optional(),
    usage: RunUsage.nullable(),
    error: z.string().nullable(),
    createdAt: Timestamp,
    updatedAt: Timestamp,
    startedAt: Timestamp.nullable(),
    finishedAt: Timestamp.nullable(),
  })
  .meta({ id: "AgentRun" });
export type AgentRun = z.infer<typeof AgentRun>;

export const AgentRunListQuery = PageQuery;
export type AgentRunListQuery = z.input<typeof AgentRunListQuery>;

export const AgentRunList = pageOf(AgentRun, "AgentRunList");
export type AgentRunList = z.infer<typeof AgentRunList>;

export const UserMessageResult = z
  .object({
    message: Message,
    run: AgentRun,
    /** True when `clientMessageId` matched an earlier send. */
    replayed: z.boolean(),
  })
  .meta({ id: "UserMessageResult" });
export type UserMessageResult = z.infer<typeof UserMessageResult>;

export const QuestionAnswerResult = z
  .object({
    message: Message,
    /** New run started by the answer; null when the asking run is still active (it reads the answer itself) or another run is. */
    run: AgentRun.nullable(),
  })
  .meta({ id: "QuestionAnswerResult" });
export type QuestionAnswerResult = z.infer<typeof QuestionAnswerResult>;

// --- worker turn protocol (/api/worker/runs/{runId}/...) ------------------------------------

/** The attempt number from `job.dispatch`. Writes carrying an older attempt are refused. */
export const RunAttempt = z.number().int().min(1);

export const RunStart = z.object({ attempt: RunAttempt }).meta({ id: "RunStart" });
export type RunStart = z.input<typeof RunStart>;

/** One photo of a mentioned product, with what is known about it (angle, what it shows). */
export const TurnProductPhoto = z
  .object({
    assetId: EntityId,
    mimeType: z.string(),
    width: z.number().int().nullable(),
    height: z.number().int().nullable(),
    filename: z.string().nullable(),
    /** 0-based place in the product's photos (0 = cover). */
    position: z.number().int().min(0),
    /**
     * Which side it shows when the file name or the picture's tags say it ("ön", "arka", "yan",
     * "sol", "sağ", "üst", "alt", "etiket"…); null when unknown.
     */
    angleHint: z.string().nullable(),
    /** The Mac's picture analysis (N12) when there is one. */
    caption: z.string().nullable(),
    tags: z.array(z.string()),
    /** Text read in the photo (OCR, clipped). */
    text: z.string(),
  })
  .meta({ id: "TurnProductPhoto" });
export type TurnProductPhoto = z.infer<typeof TurnProductPhoto>;

export const TurnProduct = z
  .object({
    /** The name it was mentioned with (without `@`). */
    mention: z.string(),
    product: BrandProduct,
    photos: z.array(TurnProductPhoto),
  })
  .meta({ id: "TurnProduct" });
export type TurnProduct = z.infer<typeof TurnProduct>;

export const TurnContent = z
  .object({
    mention: z.string(),
    content: Content,
    /**
     * Its current version was saved on the canvas (a Wecra document: edited and continued with
     * the canvas tools). Absent from older servers.
     */
    canvas: z.boolean().optional(),
  })
  .meta({ id: "TurnContent" });
export type TurnContent = z.infer<typeof TurnContent>;

/** At most this many characters of the brand kit notes go into a turn context. */
export const TURN_BRAND_NOTES_MAX = 5_000;

/** Everything the agent needs for one turn. */
export const TurnContext = z
  .object({
    run: AgentRun,
    conversation: Conversation,
    brand: Brand.nullable(),
    /** The brand's current approved profile; null without brand or approved profile. */
    brandProfile: BrandProfile.nullable(),
    /** Oldest first; the last `TURN_CONTEXT_MESSAGES` messages. */
    messages: z.array(Message),
    /** True when older messages were left out. */
    messagesTruncated: z.boolean(),
    /** Metadata of every asset attached in `messages`. */
    assets: z.array(Asset),
    /** Latest plan of the conversation that is not rejected or superseded. */
    openPlan: Plan.nullable(),
    /** The run's assistant message so far (null before the first write). */
    assistantMessage: Message.nullable(),
    /**
     * Every alias of the conversation (oldest first, also those introduced
     * before the last `TURN_CONTEXT_MESSAGES` messages), with asset metadata
     * and R2 object key. Resolve `messages[].mentions[].aliasId` against it.
     * Always sent by the server.
     */
    aliases: z.array(TurnAlias).optional(),
    /**
     * Number of messages in the whole conversation (also those before
     * `messages`), for the agent session check. Always sent by the server.
     */
    messageCount: z.number().int().min(0).optional(),
    /**
     * The conversation brand's enabled skills (current versions, by name); empty without a
     * brand. The worker puts them into the prompt within a size budget.
     */
    brandSkills: z.array(BrandSkill).optional(),
    /**
     * For a planning turn (the latest message asks for a plan, or an open plan is being
     * revised) of a conversation with a brand: the special days, settings and recent history
     * for the period the message most likely means (N5, N6). Null or absent otherwise.
     */
    planning: PlanningContext.nullable().optional(),
    /**
     * Products `@mentioned` in the turn's user message (`entityMentions`), with every photo.
     * Always sent by this server (empty when none).
     */
    mentionedProducts: z.array(TurnProduct).optional(),
    /** Posts `@mentioned` in the turn's user message. Always sent by this server. */
    mentionedContents: z.array(TurnContent).optional(),
    /**
     * The free notes of the conversation brand's kit (`BrandKit.notes`: posting rhythm,
     * features, caption pattern...), trimmed and clipped to `TURN_BRAND_NOTES_MAX` characters.
     * Absent without a brand or when the kit has no notes.
     */
    brandNotes: z.string().max(TURN_BRAND_NOTES_MAX).optional(),
  })
  .meta({ id: "TurnContext" });
export type TurnContext = z.infer<typeof TurnContext>;

const PartIndex = z
  .number()
  .int()
  .min(0)
  .max(MAX_PARTS_PER_MESSAGE - 1);

/**
 * Append `text` to the text part at `index` (creating it when `index` is the
 * next free position and `seq` is 1). `seq` counts deltas per part from 1:
 * a `seq` already applied is skipped (safe retries), a gap is refused (409).
 */
export const TextDeltaOp = z
  .object({
    op: z.literal("text.delta"),
    index: PartIndex,
    seq: z.number().int().min(1),
    text: z
      .string()
      .min(1)
      .refine(
        bytesAtMost(MAX_TEXT_DELTA_BYTES),
        `a delta is at most ${MAX_TEXT_DELTA_BYTES} bytes`,
      ),
  })
  .meta({ id: "TextDeltaOp" });
export type TextDeltaOp = z.input<typeof TextDeltaOp>;

/**
 * Put a part at `index`: append when `index` is the next free position,
 * replace when a part of the same type is there (identical = no-op). An
 * answered question cannot be replaced.
 */
export const PartSetOp = z
  .object({ op: z.literal("part.set"), index: PartIndex, part: MessagePartInput })
  .meta({ id: "PartSetOp" });
export type PartSetOp = z.input<typeof PartSetOp>;

export const TurnOp = z.discriminatedUnion("op", [TextDeltaOp, PartSetOp]).meta({ id: "TurnOp" });
export type TurnOp = z.input<typeof TurnOp>;

/** Applied in order, all or nothing. */
export const TurnOps = z
  .object({
    attempt: RunAttempt.optional(),
    ops: z.array(TurnOp).min(1).max(MAX_TURN_OPS),
  })
  .meta({ id: "TurnOps" });
export type TurnOps = z.input<typeof TurnOps>;

export const TurnWriteResult = z
  .object({ run: AgentRun, message: Message })
  .meta({ id: "TurnWriteResult" });
export type TurnWriteResult = z.infer<typeof TurnWriteResult>;

/**
 * Create the run's plan proposal, or replace it while it is still draft /
 * proposed (same plan id, revision + 1). Other open plans of the conversation
 * become `superseded`. A `plan_proposal` part is appended to the assistant
 * message the first time. Sending the same body again changes nothing.
 */
export const PlanProposalPut = z
  .object({
    attempt: RunAttempt.optional(),
    /** Needed when the conversation has no brand yet (it then gets this one). */
    brandId: EntityId.optional(),
    title: z.string().trim().max(200).default(""),
    periodStart: z.iso.date(),
    periodEnd: z.iso.date(),
    summary: z.string().max(20_000).default(""),
    status: z.enum(["draft", "proposed"]).default("proposed"),
    items: z
      .array(PlanItemInput.omit({ id: true }))
      .min(1)
      .max(MAX_PLAN_ITEMS),
  })
  .meta({ id: "PlanProposalPut" });
export type PlanProposalPut = z.input<typeof PlanProposalPut>;

export const PlanProposalResult = z
  .object({ plan: Plan, message: Message })
  .meta({ id: "PlanProposalResult" });
export type PlanProposalResult = z.infer<typeof PlanProposalResult>;

export const RunComplete = z
  .object({
    attempt: RunAttempt.optional(),
    model: z.string().max(200).optional(),
    usage: RunUsage.optional(),
    /**
     * The Claude Code session the run used; stored on the conversation as
     * `agentSession` (with the message count after this run) so the next turn
     * can continue it.
     */
    session: RunSessionInput.optional(),
  })
  .meta({ id: "RunComplete" });
export type RunComplete = z.input<typeof RunComplete>;

/** The server appends an `error` part with `error` to the assistant message. */
export const RunFail = z
  .object({
    attempt: RunAttempt.optional(),
    error: z.string().trim().min(1).max(10_000),
    model: z.string().max(200).optional(),
    usage: RunUsage.optional(),
  })
  .meta({ id: "RunFail" });
export type RunFail = z.input<typeof RunFail>;

/** `GET /api/worker/runs/{runId}/message`: the run and its assistant message (null before the first write). */
export const TurnMessageResult = z
  .object({ run: AgentRun, message: Message.nullable() })
  .meta({ id: "TurnMessageResult" });
export type TurnMessageResult = z.infer<typeof TurnMessageResult>;

/** Answer of `POST /api/conversations/{id}/messages/{messageId}/consent`. */
export const ConsentDecisionResult = z
  .object({ message: Message })
  .meta({ id: "ConsentDecisionResult" });
export type ConsentDecisionResult = z.infer<typeof ConsentDecisionResult>;
