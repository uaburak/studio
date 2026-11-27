// The customer's conversation as the page keeps it (pure, tested): the stream's frames
// (client-chat.ts ClientConversationStreamMessage) applied to a small state, the message list
// merged with sent and loaded messages, and the words for who wrote what.
import type {
  ClientConversation,
  ClientConversationStreamMessage,
  ClientMessage,
  ClientMessageAuthor,
  ClientMessagePart,
} from "@studio/contract";

export interface ClientChatState {
  conversation: ClientConversation | null;
  /** Oldest first. */
  messages: ClientMessage[];
  /** Highest stream seq applied (resume with `?after=`). */
  lastSeq: number;
  online: boolean;
}

export const EMPTY_CLIENT_CHAT: ClientChatState = {
  conversation: null,
  messages: [],
  lastSeq: 0,
  online: true,
};

/** A message put in its place (by id; new ones in time order). */
export function upsertMessage(messages: readonly ClientMessage[], message: ClientMessage) {
  const index = messages.findIndex((m) => m.id === message.id);
  if (index >= 0) {
    const next = [...messages];
    next[index] = message;
    return next;
  }
  return [...messages, message].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

function withPart(
  messages: readonly ClientMessage[],
  messageId: string,
  index: number,
  change: (part: ClientMessagePart | undefined) => ClientMessagePart,
): ClientMessage[] {
  return messages.map((m) => {
    if (m.id !== messageId) return m;
    const parts = [...m.parts];
    while (parts.length < index) parts.push({ type: "hidden" });
    parts[index] = change(parts[index]);
    return { ...m, parts };
  });
}

/** One stream frame applied. */
export function applyClientStream(
  state: ClientChatState,
  frame: ClientConversationStreamMessage,
): ClientChatState {
  const seq = "seq" in frame ? frame.seq : null;
  const advanced = seq !== null ? Math.max(state.lastSeq, seq) : state.lastSeq;
  switch (frame.type) {
    case "conversation.snapshot":
      return {
        conversation: frame.conversation,
        messages: [...frame.messages],
        lastSeq: frame.seq,
        online: frame.online,
      };
    case "conversation.resumed":
      return { ...state, lastSeq: Math.max(state.lastSeq, frame.seq), online: frame.online };
    case "message.created":
    case "message.updated":
      return {
        ...state,
        messages: upsertMessage(state.messages, frame.message),
        lastSeq: advanced,
      };
    case "part.added":
    case "part.updated":
      return {
        ...state,
        messages: withPart(state.messages, frame.messageId, frame.index, () => frame.part),
        lastSeq: advanced,
      };
    case "text.delta":
      return {
        ...state,
        messages: withPart(state.messages, frame.messageId, frame.index, (part) =>
          part?.type === "text"
            ? { type: "text", text: part.text + frame.text }
            : { type: "text", text: frame.text },
        ),
        lastSeq: advanced,
      };
    case "conversation.updated":
      return { ...state, conversation: frame.conversation, lastSeq: advanced };
    case "event.hidden":
      return { ...state, lastSeq: advanced };
    case "presence":
      return { ...state, online: frame.online };
    case "pong":
      return state;
  }
}

/** The text a message shows (its text parts in order). */
export function messageText(message: ClientMessage): string {
  return message.parts
    .flatMap((p) => (p.type === "text" ? [p.text] : []))
    .join("\n\n")
    .trim();
}

/**
 * "Müşteri" (the brand's customers: every customer account of the brand sees these chats),
 * "Ajans" (the agency's own reply), "Ajans asistanı" (the agency's agent).
 */
export const CLIENT_AUTHOR_LABEL: Record<ClientMessageAuthor, string> = {
  client: "Müşteri",
  agency: "Ajans",
  assistant: "Ajans asistanı",
};
