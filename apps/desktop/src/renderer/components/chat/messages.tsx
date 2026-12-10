// Messages of the chat (Wecra "User bubble", markdown, image tiles): the user's bubble on the
// right, the agent's reply without a bubble with an action row on hover, the queued bubble with
// "Şimdi gönder". What a turn produced is products.tsx.
import type { ConversationAlias, MessageEntityMention, MessageMention } from "@studio/contract";
import { type ReactNode, useState } from "react";
import { formatAgoLong } from "../../lib/format.ts";
import type { AssistantBlock, ChatImage, QueuedState } from "../../lib/transcript.ts";
import type { ChatItem, Reply } from "../../lib/turns.ts";
import type { ConversationController } from "../../state/conversation.ts";
import { cn, IconButton } from "../ui/controls.tsx";
import { IconCheck, IconClose, IconCopy, IconPencil, IconRetry } from "../ui/icons.tsx";
import { useNow } from "./blocks-clock.ts";
import { ConsentCard, ErrorBlock, NoticeLine } from "./cards.tsx";
import { ImageGrid } from "./images.tsx";
import { Markdown, MentionPill } from "./markdown.tsx";
import { MentionTag, useEntityCandidate } from "./mention-tag.tsx";
import { PlanProposalCard } from "./plan-card.tsx";
import { QuestionCard } from "./question-card.tsx";
import { ProgressCard, StepLine } from "./steps.tsx";

type TextMention =
  | { type: "file"; start: number; end: number; mention: MessageMention }
  | { type: "entity"; start: number; end: number; mention: MessageEntityMention };

/** File and product / post mentions in text order (overlaps: the earlier one wins). */
export function textMentions(
  mentions: readonly MessageMention[],
  entityMentions: readonly MessageEntityMention[],
): TextMention[] {
  const all: TextMention[] = [
    ...mentions.map((m) => ({ type: "file" as const, start: m.start, end: m.end, mention: m })),
    ...entityMentions.map((m) => ({
      type: "entity" as const,
      start: m.start,
      end: m.end,
      mention: m,
    })),
  ].sort((a, b) => a.start - b.start);
  const out: TextMention[] = [];
  let cursor = 0;
  for (const m of all) {
    if (m.start < cursor) continue;
    out.push(m);
    cursor = m.end;
  }
  return out;
}

/** User text with the server's resolved mentions as pills (files) and chips (products, posts). */
function MentionedText({
  text,
  mentions,
  entityMentions,
  aliases,
  onMention,
  onEntity,
}: {
  text: string;
  mentions: MessageMention[];
  entityMentions: MessageEntityMention[];
  aliases: ConversationAlias[];
  onMention(aliasId: string): void;
  onEntity?: ((mention: MessageEntityMention) => void) | undefined;
}) {
  const list = textMentions(mentions, entityMentions);
  if (list.length === 0) return <>{text}</>;
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const m of list) {
    if (m.start > cursor) parts.push(text.slice(cursor, m.start));
    if (m.type === "file") {
      const aliasId = m.mention.aliasId;
      const alias = aliases.find((a) => a.id === aliasId);
      parts.push(
        <MentionPill
          key={`${m.start}`}
          alias={alias?.alias ?? m.mention.alias}
          assetId={alias?.assetId}
          lead={m.start === 0}
          onClick={() => onMention(aliasId)}
        />,
      );
    } else {
      const mention = m.mention;
      parts.push(
        <EntityPill
          key={`${m.start}`}
          kind={mention.kind}
          id={mention.id}
          name={mention.name}
          lead={m.start === 0}
          onClick={onEntity ? () => onEntity(mention) : undefined}
        />,
      );
    }
    cursor = m.end;
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  return <>{parts}</>;
}

/** An `@product` / `@post` chip: its kind's mark and the name. */
export function EntityPill({
  kind,
  id,
  name,
  lead = false,
  onClick,
}: {
  kind: MessageEntityMention["kind"];
  /** The product's or post's id: its kind of post and its cover come from the brand's `@` list. */
  id?: string | undefined;
  name: string;
  lead?: boolean;
  onClick?: (() => void) | undefined;
}) {
  const known = useEntityCandidate(id ?? null);
  const what = kind === "product" ? "Ürün" : "Post";
  return (
    <MentionTag
      kind={kind}
      alias={name}
      contentType={known?.contentType}
      assetId={known?.imageAssetId}
      lead={lead}
      title={`${what}: @${name}`}
      label={`${what} @${name}`}
      onClick={onClick}
    />
  );
}

export function UserBubble({
  text,
  mentions,
  entityMentions = [],
  images,
  aliases,
  onMention,
  onEntity,
  muted = false,
  author = null,
}: {
  text: string;
  mentions: MessageMention[];
  entityMentions?: MessageEntityMention[];
  images: ChatImage[];
  aliases: ConversationAlias[];
  onMention(aliasId: string): void;
  onEntity?: ((mention: MessageEntityMention) => void) | undefined;
  muted?: boolean;
  /**
   * A customer conversation: the customer's message sits on the left in an outlined bubble
   * ("Müşteri"), the agency's own reply on the right in the accent tint ("Ajans").
   */
  author?: "client" | "agency" | null;
}) {
  const customer = author === "client";
  return (
    <div
      data-author={author ?? undefined}
      className={cn("flex flex-col gap-1.5", customer ? "items-start" : "items-end")}
    >
      {author && (
        <span className="px-1 text-footnote font-medium text-fg-3">
          {customer ? "Müşteri" : "Ajans (sen)"}
        </span>
      )}
      {images.length > 0 && (
        <ImageGrid images={images} className={customer ? "justify-start" : "justify-end"} />
      )}
      {text && (
        <div
          className={cn(
            "selectable max-w-[78%] rounded-[22px] px-3.5 py-2.5 text-prose whitespace-pre-wrap [overflow-wrap:anywhere]",
            customer
              ? "bg-transparent shadow-[inset_0_0_0_1px_var(--border-hairline)]"
              : author === "agency"
                ? "bg-accent-subtle"
                : "bg-bubble",
            muted ? "text-fg-2" : "text-fg",
          )}
        >
          <MentionedText
            text={text}
            mentions={mentions}
            entityMentions={entityMentions}
            aliases={aliases}
            onMention={onMention}
            onEntity={onEntity}
          />
        </div>
      )}
    </div>
  );
}

export function QueuedBubble({
  item,
  controller,
  onEdit,
}: {
  item: Extract<ChatItem, { kind: "queued" }>;
  controller: ConversationController;
  onEdit(text: string): void;
}) {
  const label = queuedLabel(item.state);
  return (
    <div className="my-5 flex flex-col items-end gap-1">
      <UserBubble
        text={item.text}
        mentions={[]}
        images={item.images}
        aliases={[]}
        onMention={() => undefined}
        muted
      />
      <div className="flex items-center gap-0.5 text-footnote">
        <span className={cn("mr-1.5", item.state.kind === "failed" ? "text-danger" : "text-fg-3")}>
          {label}
        </span>
        {item.canEdit && (
          <IconButton
            icon={<IconPencil size={13} strokeWidth={1.75} />}
            label="Düzenle"
            size={24}
            onClick={() => {
              const text = controller.takeQueuedForEdit(item.id);
              if (text !== null) onEdit(text);
            }}
          />
        )}
        {item.state.kind === "failed" && (
          <IconButton
            icon={<IconRetry size={13} strokeWidth={1.75} />}
            label="Yeniden dene"
            size={24}
            onClick={() => controller.retryQueued(item.id)}
          />
        )}
        <IconButton
          icon={<IconCopy size={13} strokeWidth={1.75} />}
          label="Kopyala"
          size={24}
          onClick={() => void navigator.clipboard?.writeText(item.text)}
        />
        {item.state.kind !== "sending" && (
          <IconButton
            icon={<IconClose size={13} strokeWidth={1.75} />}
            label="Sıradan çıkar"
            size={24}
            onClick={() => controller.removeQueued(item.id)}
          />
        )}
        {item.state.kind !== "sending" && !item.sendNow && (
          <button
            type="button"
            onClick={() => void controller.sendQueuedNow(item.id)}
            className="ml-1 rounded-full px-1.5 py-1 font-medium text-accent-text hover:bg-control"
          >
            Şimdi gönder
          </button>
        )}
      </div>
    </div>
  );
}

function queuedLabel(state: QueuedState): string {
  switch (state.kind) {
    case "waiting":
      return "Sırada";
    case "sending":
      return "Gönderiliyor…";
    case "failed":
      return state.error;
  }
}

export function AssistantMessage({
  reply,
  aliases,
  controller,
  onMention,
  onEditPlan,
  onRetry,
  actions = true,
}: {
  reply: Extract<Reply, { kind: "assistant" }>;
  /** False: the turn draws the reply's last row itself, under what the reply made. */
  actions?: boolean;
  aliases: ConversationAlias[];
  controller: ConversationController;
  onMention(aliasId: string): void;
  onEditPlan(): void;
  /** The last reply, nothing running: its error offers to send the last message again. */
  onRetry?: (() => Promise<unknown>) | undefined;
}) {
  const env = { aliases, onMention };
  return (
    <div className="group/msg relative">
      {reply.blocks.map((block) => (
        <AssistantBlockView
          key={block.key}
          block={block}
          message={reply.message}
          env={env}
          controller={controller}
          onEditPlan={onEditPlan}
          onRetry={onRetry}
        />
      ))}
      {actions && <ReplyActions reply={reply} />}
    </div>
  );
}

/**
 * A reply's last row: copy, and when it was given. Under the turn's last reply it stands at the
 * very end, below the pictures, the posts and the task card (2026-12-10, Burak: "yanıtın en
 * altında olacak, en son nokta"), and is always there; under an earlier one it shows on hover.
 */
export function ReplyActions({
  reply,
  last = false,
}: {
  reply: Extract<Reply, { kind: "assistant" }>;
  last?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  if (reply.isStreaming || !reply.copyText) return null;
  return (
    <div
      data-testid="reply-actions"
      className={cn(
        "flex h-7 items-center gap-0.5",
        last
          ? "mt-1"
          : "-mt-1.5 opacity-0 transition-opacity duration-200 ease-snap group-hover/msg:opacity-100 focus-within:opacity-100",
      )}
    >
      <IconButton
        icon={
          copied ? (
            <IconCheck size={14} strokeWidth={2} />
          ) : (
            <IconCopy size={14} strokeWidth={1.75} />
          )
        }
        label={copied ? "Kopyalandı" : "Kopyala"}
        size={24}
        onClick={() => {
          void navigator.clipboard?.writeText(reply.copyText);
          setCopied(true);
          setTimeout(() => setCopied(false), 1_500);
        }}
      />
      <ReplyTime at={reply.message.updatedAt} />
    </div>
  );
}

/** When the reply was given: "3 dakika önce", the exact time on hover. */
function ReplyTime({ at }: { at: string }) {
  const now = useNow(30_000);
  const date = new Date(at);
  return (
    <time
      dateTime={at}
      title={date.toLocaleString("tr-TR", { dateStyle: "long", timeStyle: "short" })}
      className="ml-1.5 text-footnote text-fg-3 tabular-nums"
    >
      {formatAgoLong(date, new Date(Math.max(now, date.getTime())))}
    </time>
  );
}

function AssistantBlockView({
  block,
  message,
  env,
  controller,
  onEditPlan,
  onRetry,
}: {
  block: AssistantBlock;
  message: Extract<Reply, { kind: "assistant" }>["message"];
  env: { aliases: ConversationAlias[]; onMention(aliasId: string): void };
  controller: ConversationController;
  onEditPlan(): void;
  onRetry?: (() => Promise<unknown>) | undefined;
}) {
  switch (block.kind) {
    case "text":
      return (
        <div className="my-3.5 animate-fade-in">
          <Markdown source={block.markdown} env={env} />
        </div>
      );
    case "steps":
      return (
        <StepLine group={block.group} onToggle={() => controller.toggleSteps(block.group.key)} />
      );
    case "images":
      return <ImageGrid images={block.images} className="my-3.5" />;
    case "consent":
      return (
        <ConsentCard
          message={message}
          consent={block.consent}
          busy={block.busy}
          controller={controller}
        />
      );
    case "question":
      return (
        <QuestionCard
          message={message}
          questions={block.questions}
          busy={block.busy}
          controller={controller}
        />
      );
    case "plan":
      return (
        <PlanProposalCard
          plan={block.plan}
          busy={block.busy}
          controller={controller}
          onEdit={onEditPlan}
          generateError={block.generateError}
        />
      );
    case "progress":
      return <ProgressCard steps={block.steps} />;
    case "error":
      return <ErrorBlock error={block.error} onRetry={onRetry} />;
    case "notice":
    case "unknown":
      return <NoticeLine text={block.text} />;
  }
}
