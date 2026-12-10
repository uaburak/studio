// One turn of the chat (lib/turns.ts), top to bottom: the owner's message, the agent's replies
// (text, step rows, question and consent cards), what the turn produced, the agent's task list
// and — on the last turn, while the agent works — the working line.
import type { ConversationAlias, ProgressPart } from "@studio/contract";
import type { ReactNode } from "react";
import { openEntityMention } from "../../features/mentions/mentions-data.ts";
import type { Turn } from "../../lib/turns.ts";
import type { ConversationController } from "../../state/conversation.ts";
import { cn } from "../ui/controls.tsx";
import { EventLine } from "./cards.tsx";
import { AssistantMessage, ReplyActions, UserBubble } from "./messages.tsx";
import { TurnProducts } from "./products.tsx";
import { ProgressCard, WorkingLine } from "./steps.tsx";

export function TurnView({
  turn,
  isLast,
  busy,
  aliases,
  controller,
  brandId,
  highlight,
  audience,
  onMention,
  onEditPlan,
}: {
  turn: Turn;
  /** The chat's last turn: its last reply's error offers "Yeniden dene". */
  isLast: boolean;
  /** A reply runs or a message waits: no "Yeniden dene". */
  busy: boolean;
  aliases: ConversationAlias[];
  controller: ConversationController;
  brandId: string | null;
  highlight: string | null;
  audience: "owner" | "client";
  onMention(aliasId: string): void;
  onEditPlan(): void;
}) {
  let lastReply = -1;
  turn.replies.forEach((reply, index) => {
    if (reply.kind === "assistant") lastReply = index;
  });
  // The turn's last reply: its copy / time row closes the turn, under everything it made.
  const last = turn.replies[lastReply];
  const closing = last?.kind === "assistant" ? last : null;
  const user = turn.user;
  const todo = turnTodo(turn);
  return (
    <>
      {user && (
        <MessageAnchor id={user.id} highlighted={highlight === user.id} className="my-5 first:mt-0">
          <UserBubble
            text={user.text}
            mentions={user.mentions}
            entityMentions={user.entityMentions}
            images={user.images}
            aliases={aliases}
            onMention={onMention}
            onEntity={(mention) => openEntityMention(mention, brandId)}
            author={
              audience === "client" ? (user.authorKind === "agency" ? "agency" : "client") : null
            }
          />
        </MessageAnchor>
      )}
      {turn.replies.map((reply, index) =>
        reply.kind === "event" ? (
          <EventLine key={reply.key} text={reply.text} />
        ) : (
          <MessageAnchor
            key={reply.key}
            id={reply.message.id}
            highlighted={highlight === reply.message.id}
          >
            {audience === "client" && (
              <div data-author="assistant" className="mb-1 text-footnote font-medium text-fg-3">
                Ajan · müşteriye cevap
              </div>
            )}
            <AssistantMessage
              reply={withoutTodo(reply)}
              aliases={aliases}
              controller={controller}
              onMention={onMention}
              onEditPlan={onEditPlan}
              actions={reply !== closing}
              onRetry={
                audience !== "client" &&
                isLast &&
                index === lastReply &&
                !busy &&
                !reply.isStreaming
                  ? () => controller.retryLast()
                  : undefined
              }
            />
          </MessageAnchor>
        ),
      )}
      <TurnProducts turn={turn} controller={controller} highlight={highlight} audience={audience} />
      {todo && <ProgressCard steps={todo} />}
      {closing && !turn.working && <ReplyActions reply={closing} last />}
      {turn.working && (
        <WorkingLine
          working={turn.working}
          onOpenGroup={
            turn.working.groupKey
              ? () => controller.toggleSteps(turn.working?.groupKey as string)
              : undefined
          }
          onCancel={() => void controller.cancelRun()}
        />
      )}
    </>
  );
}

type AssistantReply = Extract<Turn["replies"][number], { kind: "assistant" }>;

/**
 * The agent's task list of the turn: its latest one, wherever the agent wrote it. It stands at
 * the bottom of the turn, under the replies and what they made, the way the agent goes on
 * working above it (2026-12-10, Burak: "o anki görevin task'ları altta çıkıyor ya, bu her task
 * için geçerli").
 */
export function turnTodo(turn: Turn): ProgressPart[] | null {
  for (let r = turn.replies.length - 1; r >= 0; r--) {
    const reply = turn.replies[r];
    if (reply?.kind !== "assistant") continue;
    for (let b = reply.blocks.length - 1; b >= 0; b--) {
      const block = reply.blocks[b];
      if (block?.kind === "progress") return block.steps;
    }
  }
  return null;
}

const cleaned = new WeakMap<AssistantReply, AssistantReply>();
/** A reply without its task lists (the turn draws the latest one at its bottom). */
function withoutTodo(reply: AssistantReply): AssistantReply {
  if (!reply.blocks.some((b) => b.kind === "progress")) return reply;
  let out = cleaned.get(reply);
  if (!out) {
    out = { ...reply, blocks: reply.blocks.filter((b) => b.kind !== "progress") };
    cleaned.set(reply, out);
  }
  return out;
}

/** A message's place in the chat: go to message scrolls to it and lights it up for a moment. */
export function MessageAnchor({
  id,
  highlighted,
  className,
  children,
}: {
  id: string;
  highlighted: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      data-message-id={id}
      data-highlighted={highlighted || undefined}
      className={cn(
        "rounded-[14px] transition-[background-color,box-shadow] duration-700 ease-out",
        highlighted &&
          "bg-accent-subtle/40 shadow-[0_0_0_8px_color-mix(in_srgb,var(--accent-subtle)_40%,transparent)]",
        className,
      )}
    >
      {children}
    </div>
  );
}
