// The conversation as a list of display items (pure values, tested without views). Port of
// StudioMac/Chat/TranscriptModel.swift (TranscriptBuilder + StepSummary), with the Wecra
// design's grouping of progress steps into one "Plan" card.
import {
  type AgentRun,
  type AttachmentPart,
  type ConsentPart,
  type ConversationAlias,
  type ErrorPart,
  type Message,
  type MessageEntityMention,
  type MessageMention,
  type MessagePart,
  type Plan,
  type ProgressPart,
  type QuestionPart,
  resolveAliasMentions,
  scanAliasTokens,
  type ToolStepPart,
} from "@studio/contract";
import { capitalizeTr } from "./format.ts";

export interface ChatImage {
  assetId: string;
  width?: number | null;
  height?: number | null;
  /** `@alias` or the post title: tooltip and lightbox caption. */
  caption?: string | null;
  aliasId?: string | null;
  /** Explicit source (previews, the gallery); default: the asset's content URL. */
  url?: string;
  /** Backdrop behind a transparent picture in the viewer (a logo's light or dark tile). */
  background?: string;
}

export interface StepGroup {
  key: string;
  steps: ToolStepPart[];
  isExpanded: boolean;
  thumbnails: ChatImage[];
  /** The live group of a running reply: its running steps are on the working line. */
  isLive: boolean;
  summary: string;
  hasErrors: boolean;
  /** The posts each step queued or touched (step id → content ids): its jobs show in the details. */
  refs?: Readonly<Record<string, readonly string[]>>;
  /** When each running step was first seen (epoch ms): the row's elapsed time. */
  starts?: Readonly<Record<string, number>>;
}

/** After the owner allowed a consent card: the step that asked, to follow what it does next. */
export interface ConsentFollow {
  step: ToolStepPart | null;
  /** The posts that step queued (their jobs). */
  refs: readonly string[];
  /** The reply is still being written (the run is on). */
  replyActive: boolean;
}

export type AssistantBlock =
  | { kind: "text"; key: string; markdown: string }
  | { kind: "steps"; key: string; group: StepGroup }
  | { kind: "images"; key: string; images: ChatImage[] }
  | {
      kind: "consent";
      key: string;
      consent: ConsentPart;
      busy: boolean;
      follow: ConsentFollow;
    }
  /** One card: the adjacent question parts of a message (one `ask_user` call asks 1–4). */
  | { kind: "question"; key: string; questions: QuestionPart[]; busy: boolean }
  | {
      kind: "plan";
      key: string;
      planId: string;
      plan: Plan | null;
      busy: boolean;
      /** The plan was accepted but its generation could not be started (the reason). */
      generateError: string | null;
    }
  | { kind: "progress"; key: string; steps: ProgressPart[] }
  | { kind: "error"; key: string; error: ErrorPart }
  | { kind: "post"; key: string; contentId: string; version: number | null; note: string | null }
  /** A generated picture waiting for the owner's word (Onayla / Reddet / Yeniden üret). */
  /**
   * Generated pictures (`approval_request`): one, or the pictures of a run of picture messages
   * merged into the first (the chat shows them as one fold, 2026-12-07).
   */
  | { kind: "approvals"; key: string; approvalIds: string[] }
  /**
   * An accepted plan's list at the end of its turn: every post of the plan from the start (in
   * line, being made, ready), its product pictures inside their posts' rows.
   */
  | { kind: "plan_progress"; key: string; plan: Plan; approvalIds: string[] }
  | { kind: "notice"; key: string; text: string }
  | { kind: "unknown"; key: string; text: string };

export interface OutgoingAttachment {
  assetId: string;
  alias?: string;
}

export interface OutgoingMessage {
  clientMessageId: string;
  text: string;
  attachments: OutgoingAttachment[];
}

export type QueuedState =
  | { kind: "waiting" }
  | { kind: "sending" }
  | { kind: "failed"; error: string };

export interface QueuedMessage {
  message: OutgoingMessage;
  state: QueuedState;
  /** "Şimdi gönder": goes before the others once the running reply stops. */
  sendNow: boolean;
}

export type WorkingPhase =
  /** The run waits (for the Mac or in line): grey, static dots. */
  | { kind: "queued"; text: string }
  | { kind: "thinking" }
  | { kind: "step"; label: string }
  | { kind: "writing" };

export interface WorkingItem {
  phase: WorkingPhase;
  /** Elapsed time counts from here (epoch ms; null: no time shown). */
  since: number | null;
  cancellable: boolean;
  /** The step group the "›" opens. */
  groupKey: string | null;
}

export type TranscriptItem =
  | { kind: "loading"; key: string; trouble: boolean }
  | { kind: "empty"; key: string }
  | {
      kind: "user";
      key: string;
      id: string;
      /** When it was sent (a turn's jobs are the ones queued after it). */
      at: string;
      text: string;
      mentions: MessageMention[];
      /** `@product` / `@post` references the server resolved. */
      entityMentions: MessageEntityMention[];
      images: ChatImage[];
      /**
       * A customer conversation's user message: the customer (`client`) or the agency's own
       * reply (`agency`); null in the owner's own chats.
       */
      authorKind?: "client" | "agency" | null;
    }
  | {
      kind: "assistant";
      key: string;
      message: Message;
      blocks: AssistantBlock[];
      copyText: string;
      isStreaming: boolean;
    }
  | { kind: "event"; key: string; text: string }
  | {
      kind: "queued";
      key: string;
      id: string;
      text: string;
      images: ChatImage[];
      state: QueuedState;
      canEdit: boolean;
      sendNow: boolean;
    }
  | { kind: "working"; key: string; working: WorkingItem };

export interface TranscriptInput {
  hasState: boolean;
  connectionTrouble?: boolean;
  messages?: Message[];
  plans?: Plan[];
  aliases?: ConversationAlias[];
  activeRun?: AgentRun | null;
  runWaitingForMac?: boolean;
  isOnline?: boolean;
  expandedSteps?: ReadonlySet<string>;
  busyPlans?: ReadonlySet<string>;
  busyQuestions?: ReadonlySet<string>;
  busyConsents?: ReadonlySet<string>;
  planErrors?: Readonly<Record<string, string>>;
  queue?: QueuedMessage[];
  /** When each running step was first seen (the working line's elapsed time). */
  stepStarts?: Readonly<Record<string, number>>;
}

const EMPTY_SET: ReadonlySet<string> = new Set();

export function plainText(message: Message): string {
  return message.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n");
}

/** The synthetic "Düşünüyor…" step is hidden once it is done. */
export function isHiddenInChat(part: MessagePart): boolean {
  return part.type === "progress" && part.stepId === "thinking" && part.state !== "running";
}

export function chatImage(part: AttachmentPart, aliases: ConversationAlias[]): ChatImage {
  const alias =
    aliases.find((a) => a.id === part.aliasId) ?? aliases.find((a) => a.assetId === part.assetId);
  const name = alias?.alias ?? part.alias;
  return {
    assetId: part.assetId,
    width: part.width,
    height: part.height,
    caption: name ? `@${name}` : part.filename,
    aliasId: alias?.id ?? part.aliasId ?? null,
  };
}

/** The reply being written by the active run. */
export function liveMessageId(input: TranscriptInput): string | null {
  const run = input.activeRun;
  if (run?.status !== "running") return null;
  const messages = input.messages ?? [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (
      m &&
      m.role !== "user" &&
      m.status === "streaming" &&
      (m.runId === null || m.runId === run.id)
    ) {
      return m.id;
    }
  }
  return null;
}

/** Ids of running tool / progress steps in the live reply (their start times are remembered). */
export function runningStepKeys(input: TranscriptInput): string[] {
  const live = liveMessageId(input);
  const message = (input.messages ?? []).find((m) => m.id === live);
  if (!message) return [];
  const keys: string[] = [];
  for (const part of message.parts) {
    if (part.type === "tool_step" && part.state === "running") keys.push(part.id);
    if (part.type === "progress" && part.state === "running" && part.stepId !== "thinking") {
      keys.push(`progress-${part.stepId}`);
    }
  }
  return keys;
}

export function buildTranscript(input: TranscriptInput): TranscriptItem[] {
  if (!input.hasState)
    return [{ kind: "loading", key: "loading", trouble: input.connectionTrouble ?? false }];
  const messages = input.messages ?? [];
  const aliases = input.aliases ?? [];
  const queue = input.queue ?? [];
  const items: TranscriptItem[] = [];
  const live = liveMessageId(input);

  for (const message of messages) {
    if (message.role === "user") {
      const text = plainText(message);
      items.push({
        kind: "user",
        key: `m-${message.id}`,
        id: message.id,
        at: message.createdAt,
        text,
        mentions: message.mentions ?? resolveAliasMentions(text, aliases),
        entityMentions: message.entityMentions ?? [],
        images: message.parts.flatMap((p) =>
          p.type === "attachment" ? [chatImage(p, aliases)] : [],
        ),
        authorKind: message.authorKind ?? null,
      });
    } else if (message.role === "system") {
      const text = plainText(message).trim();
      if (text) items.push({ kind: "event", key: `m-${message.id}`, text });
    } else {
      items.push(assistantItem(message, input, message.id === live));
    }
  }

  items.splice(0, items.length, ...mergePictureRuns(foldPlanTurns(items)));
  if (messages.length === 0 && queue.length === 0 && !input.activeRun) {
    items.push({ kind: "empty", key: "empty" });
  }
  const working = workingItem(input, live);
  if (working) items.push({ kind: "working", key: "working", working });
  for (const queued of queue) {
    items.push({
      kind: "queued",
      key: `q-${queued.message.clientMessageId}`,
      id: queued.message.clientMessageId,
      text: queued.message.text,
      images: queued.message.attachments.map((a) => ({
        assetId: a.assetId,
        caption: a.alias ? `@${a.alias}` : null,
      })),
      state: queued.state,
      canEdit: queued.message.attachments.length === 0 && queued.state.kind !== "sending",
      sendNow: queued.sendNow,
    });
  }
  return items;
}

function assistantItem(message: Message, input: TranscriptInput, isLive: boolean): TranscriptItem {
  const blocks: AssistantBlock[] = [];
  const parts = message.parts;
  const aliases = input.aliases ?? [];
  const expanded = input.expandedSteps ?? EMPTY_SET;
  let index = 0;
  while (index < parts.length) {
    const part = parts[index] as MessagePart;
    if (part.type === "tool_step") {
      const start = index;
      const steps: ToolStepPart[] = [];
      while (index < parts.length && parts[index]?.type === "tool_step") {
        steps.push(parts[index] as ToolStepPart);
        index += 1;
      }
      const key = stepGroupKey(message.id, start);
      const refs: Record<string, readonly string[]> = {};
      for (let i = start; i < index; i++) {
        const step = parts[i] as ToolStepPart;
        const found = stepRefs(parts, i, message, input.plans ?? []);
        if (found.length > 0) refs[step.id] = found;
      }
      const withDetails = steps.map((step) => withPlanDetails(step, message, input.plans ?? []));
      steps.splice(0, steps.length, ...withDetails);
      const starts: Record<string, number> = {};
      for (const step of steps) {
        const at = input.stepStarts?.[step.id];
        if (at !== undefined) starts[step.id] = at;
      }
      const isExpanded = expanded.has(key);
      const summarized = isLive ? steps.filter((s) => s.state !== "running") : steps;
      // A live group with only running steps lives on the working line.
      if (summarized.length === 0 && !isExpanded) continue;
      blocks.push({
        kind: "steps",
        key,
        group: {
          key,
          steps,
          isExpanded,
          thumbnails: stepThumbnails(steps, aliases),
          isLive,
          summary: stepSummary(summarized.length > 0 ? summarized : steps),
          hasErrors: steps.some((s) => s.state === "error"),
          refs,
          starts,
        },
      });
      continue;
    }
    if (part.type === "attachment") {
      const start = index;
      const images: ChatImage[] = [];
      while (index < parts.length && parts[index]?.type === "attachment") {
        images.push(chatImage(parts[index] as AttachmentPart, aliases));
        index += 1;
      }
      blocks.push({ kind: "images", key: `images-${start}`, images });
      continue;
    }
    if (part.type === "progress") {
      const start = index;
      const steps: ProgressPart[] = [];
      while (index < parts.length && parts[index]?.type === "progress") {
        const p = parts[index] as ProgressPart;
        if (p.stepId !== "thinking") steps.push(p);
        index += 1;
      }
      // One running step of a live reply is on the working line; two or more form the plan card.
      if (steps.length === 1 && isLive && steps[0]?.state === "running") continue;
      if (steps.length > 0) blocks.push({ kind: "progress", key: `progress-${start}`, steps });
      continue;
    }
    if (part.type === "question") {
      const questions: QuestionPart[] = [];
      while (index < parts.length && parts[index]?.type === "question") {
        questions.push(parts[index] as QuestionPart);
        index += 1;
      }
      const busy = input.busyQuestions ?? EMPTY_SET;
      blocks.push({
        kind: "question",
        key: `question-${questions[0]?.questionId}`,
        questions,
        busy: questions.some((q) => busy.has(message.id + q.questionId)),
      });
      continue;
    }
    const at = index;
    index += 1;
    if (isHiddenInChat(part)) continue;
    switch (part.type) {
      case "text":
        if (part.text.trim()) blocks.push({ kind: "text", key: `text-${at}`, markdown: part.text });
        break;
      case "consent":
        blocks.push({
          kind: "consent",
          key: `consent-${part.consentId}`,
          consent: part,
          busy: (input.busyConsents ?? EMPTY_SET).has(message.id + part.consentId),
          follow: consentFollow(parts, at, message, input.plans ?? []),
        });
        break;
      case "plan_proposal":
        blocks.push({
          kind: "plan",
          key: `plan-${part.planId}`,
          planId: part.planId,
          plan: (input.plans ?? []).find((p) => p.id === part.planId) ?? null,
          busy: (input.busyPlans ?? EMPTY_SET).has(part.planId),
          generateError: input.planErrors?.[part.planId] ?? null,
        });
        break;
      case "error":
        blocks.push({ kind: "error", key: `error-${at}`, error: part });
        break;
      case "content_ref":
        blocks.push({
          kind: "post",
          key: `post-${at}-${part.contentId}`,
          contentId: part.contentId,
          version: part.version,
          note: part.note,
        });
        break;
      case "approval_request": {
        // Pictures side by side in one message are one fold too.
        const last = blocks[blocks.length - 1];
        if (last?.kind === "approvals") {
          last.approvalIds = [...last.approvalIds, part.approvalId];
          break;
        }
        blocks.push({
          kind: "approvals",
          key: `approval-${part.approvalId}`,
          approvalIds: [part.approvalId],
        });
        break;
      }
      default:
        blocks.push({
          kind: "unknown",
          key: `unknown-${at}`,
          text: `Bu sürümün gösteremediği bir içerik (${(part as { type: string }).type}).`,
        });
    }
  }
  pictureMessageOnly(blocks);
  if (message.status === "failed")
    blocks.push({ kind: "notice", key: "status", text: "Yanıt yarıda kaldı." });
  if (message.status === "cancelled")
    blocks.push({ kind: "notice", key: "status", text: "Yanıt durduruldu." });
  return {
    kind: "assistant",
    key: `m-${message.id}`,
    message,
    blocks,
    // A picture's own message is its row: nothing to copy (and no empty row under it).
    copyText: isPictureItem(blocks) ? "" : plainText(message).trim(),
    isStreaming: message.status === "streaming",
  };
}

/**
 * A picture's own message (its text + its one picture, written by the server when the picture
 * arrives): the text goes (the picture's row says the same), so it is one row in the chat.
 */
function pictureMessageOnly(blocks: AssistantBlock[]): void {
  const pictures = blocks.filter((b) => b.kind === "approvals");
  if (pictures.length !== 1 || blocks.some((b) => b.kind !== "approvals" && b.kind !== "text"))
    return;
  blocks.splice(0, blocks.length, pictures[0] as AssistantBlock);
}

function isPictureItem(blocks: readonly AssistantBlock[]): boolean {
  return blocks.length === 1 && blocks[0]?.kind === "approvals";
}

/**
 * A turn that accepted a plan ends with the plan's list (2026-12-07, Burak: "işi başlamamış olsa
 * bile planı belli olması ve orada sırasını beklemesi lazım"): the turn's picture messages go into
 * it (each picture inside its post's row) and the list sits under the turn's last reply.
 */
export function foldPlanTurns(items: TranscriptItem[]): TranscriptItem[] {
  const out: TranscriptItem[] = [];
  let turnStart = 0;
  const closeTurn = () => {
    const turn = out.slice(turnStart);
    const plans: Plan[] = [];
    for (const item of turn) {
      if (item.kind !== "assistant") continue;
      for (const block of item.blocks)
        if (block.kind === "plan" && block.plan?.status === "accepted") plans.push(block.plan);
    }
    if (plans.length === 0) return;
    const approvalIds: string[] = [];
    const kept = turn.filter((item) => {
      if (item.kind !== "assistant" || !isPictureItem(item.blocks)) return true;
      const block = item.blocks[0] as Extract<AssistantBlock, { kind: "approvals" }>;
      approvalIds.push(...block.approvalIds);
      return false;
    });
    let last = -1;
    kept.forEach((item, i) => {
      if (item.kind === "assistant") last = i;
    });
    const host = kept[last];
    if (host?.kind !== "assistant") return;
    kept[last] = {
      ...host,
      blocks: [
        ...host.blocks,
        ...plans.map((plan, i) => ({
          kind: "plan_progress" as const,
          key: `plan-progress-${plan.id}`,
          plan,
          // The turn's pictures go with its (last) plan.
          approvalIds: i === plans.length - 1 ? approvalIds : [],
        })),
      ],
    };
    out.splice(turnStart, turn.length, ...kept);
  };
  for (const item of items) {
    if (item.kind === "user") {
      closeTurn();
      turnStart = out.length;
    }
    out.push(item);
  }
  closeTurn();
  return out;
}

/**
 * Consecutive picture messages (a batch's pictures, each its own message) become one item: the
 * first message keeps the run's pictures in one block, the others go (2026-12-07, Burak: "8 ayrı
 * satır yerine tek akordeon").
 */
export function mergePictureRuns(items: TranscriptItem[]): TranscriptItem[] {
  const out: TranscriptItem[] = [];
  for (const item of items) {
    const prev = out[out.length - 1];
    if (
      item.kind === "assistant" &&
      !item.isStreaming &&
      isPictureItem(item.blocks) &&
      prev?.kind === "assistant" &&
      !prev.isStreaming &&
      isPictureItem(prev.blocks)
    ) {
      const block = prev.blocks[0] as Extract<AssistantBlock, { kind: "approvals" }>;
      const next = item.blocks[0] as Extract<AssistantBlock, { kind: "approvals" }>;
      out[out.length - 1] = {
        ...prev,
        blocks: [{ ...block, approvalIds: [...block.approvalIds, ...next.approvalIds] }],
      };
      continue;
    }
    out.push(item);
  }
  return out;
}

const SHORT_MONTH = [
  "Oca",
  "Şub",
  "Mar",
  "Nis",
  "May",
  "Haz",
  "Tem",
  "Ağu",
  "Eyl",
  "Eki",
  "Kas",
  "Ara",
];
const TYPE_WORD: Record<string, string> = {
  post: "post",
  carousel: "karusel",
  story: "hikâye",
  reel: "reels",
};

/**
 * A plan step of an older reply (no `details`): its row opens to the plan's items, read from the
 * plan the same reply proposed.
 */
function withPlanDetails(
  step: ToolStepPart,
  message: Message,
  plans: readonly Plan[],
): ToolStepPart {
  if (step.details?.length || step.name !== "propose_plan" || step.state !== "done") return step;
  // Only the call that saved the plan (an earlier one may have been sent back as a repeat).
  const last = message.parts.findLast((p) => p.type === "tool_step" && p.name === "propose_plan");
  if (last?.type !== "tool_step" || last.id !== step.id) return step;
  const planId = message.parts.find((p) => p.type === "plan_proposal")?.planId;
  const plan = plans.find((p) => p.id === planId);
  if (!plan || plan.items.length === 0) return step;
  return {
    ...step,
    details: plan.items.map((item) => {
      const [, month, day] = (item.date ?? "").split("-").map(Number);
      const date = month && day ? `${day} ${SHORT_MONTH[month - 1] ?? ""}` : null;
      return {
        title: item.title,
        sub: [date, TYPE_WORD[item.contentType] ?? item.contentType].filter(Boolean).join(" · "),
        assetId: null,
        contentId: item.contentId ?? null,
      };
    }),
  };
}

/** Tools whose step makes a plan's posts (their refs are the plan items' posts). */
const PLAN_TOOLS = new Set(["accept_and_generate_plan"]);

/**
 * The posts a step queued or touched: the `content_ref` cards that follow it before the next
 * step (the worker writes them while the step runs); a plan's generation step: the posts of the
 * plans this reply proposed (else of the conversation's accepted plans) that have a generation.
 */
export function stepRefs(
  parts: readonly MessagePart[],
  stepIndex: number,
  message: Pick<Message, "parts">,
  plans: readonly Plan[],
): string[] {
  const step = parts[stepIndex];
  if (step?.type !== "tool_step") return [];
  const ids: string[] = [];
  const add = (id: string | null | undefined) => {
    if (id && !ids.includes(id)) ids.push(id);
  };
  if (PLAN_TOOLS.has(step.name)) {
    const proposed = new Set(
      message.parts.flatMap((p) => (p.type === "plan_proposal" ? [p.planId] : [])),
    );
    const own = plans.filter((p) => proposed.has(p.id));
    const chosen = own.length > 0 ? own : plans.filter((p) => p.status === "accepted");
    for (const plan of chosen) {
      for (const item of plan.items) if (item.generation) add(item.contentId);
    }
    return ids;
  }
  for (let i = stepIndex + 1; i < parts.length; i++) {
    const part = parts[i];
    if (part?.type === "tool_step") break;
    if (part?.type === "content_ref") add(part.contentId);
  }
  return ids;
}

/** The step that asked for consent card `consentIndex` (the nearest step before it). */
function consentFollow(
  parts: readonly MessagePart[],
  consentIndex: number,
  message: Message,
  plans: readonly Plan[],
): ConsentFollow {
  for (let i = consentIndex - 1; i >= 0; i--) {
    const part = parts[i];
    if (part?.type === "tool_step") {
      return {
        step: part,
        refs: stepRefs(parts, i, message, plans),
        replyActive: message.status === "streaming",
      };
    }
  }
  return { step: null, refs: [], replyActive: message.status === "streaming" };
}

/** Unique per message and position (tool call ids repeat across turns). */
export function stepGroupKey(messageId: string, startIndex: number): string {
  return `steps-${messageId}-${startIndex}`;
}

/** "Görsel üretiliyor…" reads badly before a timer: the time follows the label. */
export function stepLabel(label: string): string {
  if (label.endsWith("…")) return label.slice(0, -1);
  if (label.endsWith("...")) return label.slice(0, -3);
  return label;
}

/** What the agent does now: queued, thinking, a running step, or writing. */
export function workingItem(input: TranscriptInput, live: string | null): WorkingItem | null {
  const run = input.activeRun;
  if (!run) return null;
  if (run.status !== "running") {
    const text = input.runWaitingForMac
      ? input.isOnline === false
        ? "Mac sırada bekliyor: Mac çevrimdışı."
        : "Mac sırada bekliyor: sohbet ajanı henüz kurulu değil."
      : "Sırada";
    return { phase: { kind: "queued", text }, since: null, cancellable: true, groupKey: null };
  }
  const starts = input.stepStarts ?? {};
  const runStart = run.startedAt ? Date.parse(run.startedAt) : (starts[`run-${run.id}`] ?? null);
  const message = (input.messages ?? []).find((m) => m.id === live);
  if (!live || !message) {
    return { phase: { kind: "thinking" }, since: runStart, cancellable: false, groupKey: null };
  }
  let groupKey: string | null = null;
  let currentGroupKey: string | null = null;
  let phase: WorkingPhase | null = null;
  let since = runStart;
  let sawText = false;
  let previousWasStep = false;
  for (const [partIndex, part] of message.parts.entries()) {
    if (part.type === "tool_step") {
      if (!previousWasStep) currentGroupKey = stepGroupKey(message.id, partIndex);
      previousWasStep = true;
      if (part.state === "running") {
        phase = { kind: "step", label: stepLabel(part.label) };
        since = starts[part.id] ?? runStart;
        groupKey = currentGroupKey;
      }
      continue;
    }
    if (part.type === "progress" && part.state === "running") {
      if (part.stepId === "thinking") {
        if (!phase) phase = { kind: "thinking" };
      } else {
        let label = stepLabel(part.label);
        if (part.current !== null && part.total !== null) label += ` ${part.current}/${part.total}`;
        phase = { kind: "step", label };
        since = starts[`progress-${part.stepId}`] ?? runStart;
        groupKey = null;
      }
    } else if (part.type === "text" && part.text.trim()) {
      sawText = true;
    }
    previousWasStep = false;
  }
  if (phase) return { phase, since, cancellable: false, groupKey };
  return {
    phase: sawText ? { kind: "writing" } : { kind: "thinking" },
    since: runStart,
    cancellable: false,
    groupKey: null,
  };
}

export function workingLabel(phase: WorkingPhase): string {
  switch (phase.kind) {
    case "queued":
      return phase.text;
    case "thinking":
      return "Düşünüyor…";
    case "step":
      return phase.label;
    case "writing":
      return "Yazıyor…";
  }
}

// --- step summaries ---------------------------------------------------------------------------

type Phrase = { counted: boolean; text: string };

const PHRASES: Record<string, Phrase> = {
  list_brands: { counted: false, text: "markaları okudu" },
  get_brand_profile: { counted: false, text: "marka profilini okudu" },
  set_conversation_brand: { counted: false, text: "markayı seçti" },
  propose_plan: { counted: false, text: "plan önerdi" },
  get_planning_context: { counted: false, text: "özel günleri ve geçmişi okudu" },
  ask_user: { counted: true, text: "soru sordu" },
  list_aliases: { counted: false, text: "görselleri listeledi" },
  view_alias: { counted: true, text: "görsele baktı" },
  list_contents: { counted: false, text: "postları listeledi" },
  get_content: { counted: true, text: "posta baktı" },
  view_post: { counted: true, text: "posta baktı" },
  generate_post: { counted: true, text: "post oluşturdu" },
  wait_jobs: { counted: false, text: "üretimi bekledi" },
  generate_reel: { counted: true, text: "Reels oluşturdu" },
  revise_post: { counted: true, text: "post düzeltti" },
  list_skills: { counted: false, text: "becerileri okudu" },
  get_skill: { counted: false, text: "becerileri okudu" },
  list_social_accounts: { counted: false, text: "hesapları okudu" },
  accept_and_generate_plan: { counted: false, text: "planı üretime aldı" },
  approve_content: { counted: true, text: "post onayladı" },
  schedule_content: { counted: true, text: "post zamanladı" },
  schedule_plan: { counted: true, text: "planı takvime yerleştirdi" },
  create_brand: { counted: false, text: "marka oluşturdu" },
  update_brand_settings: { counted: false, text: "marka ayarlarını kaydetti" },
  analyze_brand: { counted: false, text: "markayı analiz etti" },
  generate_ai_image: { counted: true, text: "görsel üretti" },
  fill_post_slot: { counted: true, text: "görsel yerleştirdi" },
  export_content_pdf: { counted: false, text: "PDF hazırladı" },
  publish_now: { counted: true, text: "post yayınladı" },
};

/**
 * "2 görsel üretti, 1 post oluşturdu" (Claude Code's "Ran 3 commands, read 2 files").
 * One step: its own label. Several: grouped phrases in order of first appearance, then
 * the failed count.
 */
export function stepSummary(steps: ToolStepPart[]): string {
  if (steps.length === 0) return "";
  if (steps.length === 1) {
    const step = steps[0] as ToolStepPart;
    const label = step.label.replace(/^[…. ]+|[…. ]+$/g, "");
    return step.state === "error" ? `${label} · başarısız` : step.label;
  }
  const order: string[] = [];
  const counts = new Map<string, number>();
  const counted = new Map<string, boolean>();
  for (const step of steps) {
    // A step's own sub-step (a post's "AI görsel izni", id `<step>-image`) is part of that step:
    // one post asked for is one post made.
    if (steps.some((other) => other !== step && step.id.startsWith(`${other.id}-`))) continue;
    const phrase = PHRASES[step.name] ?? { counted: true, text: "adım tamamladı" };
    if (!counts.has(phrase.text)) order.push(phrase.text);
    counts.set(phrase.text, (counts.get(phrase.text) ?? 0) + 1);
    counted.set(phrase.text, phrase.counted);
  }
  const pieces = order.map((key) => (counted.get(key) ? `${counts.get(key) ?? 1} ${key}` : key));
  const failed = steps.filter((s) => s.state === "error").length;
  if (failed > 0) pieces.push(`${failed} başarısız`);
  return capitalizeTr(pieces.join(", "));
}

/** Images behind finished steps: `@alias` tokens in their summaries (unique, in order). */
export function stepThumbnails(steps: ToolStepPart[], aliases: ConversationAlias[]): ChatImage[] {
  const seen = new Set<string>();
  const result: ChatImage[] = [];
  for (const step of steps) {
    if (step.state !== "done" || !step.summary) continue;
    for (const token of scanAliasTokens(step.summary)) {
      const alias = aliases.find(
        (a) => a.alias === token.alias || a.previousAliases.includes(token.alias),
      );
      if (!alias || seen.has(alias.assetId)) continue;
      seen.add(alias.assetId);
      result.push({
        assetId: alias.assetId,
        width: alias.width,
        height: alias.height,
        caption: `@${alias.alias}`,
        aliasId: alias.id,
      });
    }
  }
  return result;
}
