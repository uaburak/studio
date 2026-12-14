// The customer's Sohbet (client-chat.ts): their brand's conversations with the agency (the
// agency's assistant answers; the agency can answer itself). Restricted by the server: the
// assistant only reads posts and passes revision requests / notes on. The transcript loads
// over HTTP and then follows the conversation's stream (`/api/client/conversations/{id}/stream`,
// resumed with `?after=`); a dropped stream reconnects on its own.
import type { ClientConversation, ClientMessage } from "@studio/contract";
import { decodeClientConversationStreamMessage } from "@studio/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useReducer, useRef, useState } from "react";
import { Markdown } from "../../components/chat/markdown.tsx";
import { Button, cn, Spinner, WorkingDots } from "../../components/ui/controls.tsx";
import { describeError, socketClassFor } from "../../lib/api.ts";
import { useHost } from "../../state/studio.tsx";
import {
  applyClientStream,
  CLIENT_AUTHOR_LABEL,
  type ClientChatState,
  EMPTY_CLIENT_CHAT,
  messageText,
  upsertMessage,
} from "./client-chat-model.ts";
import { clientKeys, useClient } from "./client-context.ts";

type Action =
  | { kind: "reset" }
  | { kind: "loaded"; conversation: ClientConversation; messages: ClientMessage[] }
  | { kind: "frame"; raw: unknown }
  | { kind: "sent"; message: ClientMessage };

function reduce(state: ClientChatState, action: Action): ClientChatState {
  switch (action.kind) {
    case "reset":
      return EMPTY_CLIENT_CHAT;
    case "loaded":
      return {
        ...state,
        conversation: action.conversation,
        messages: action.messages.reduce(upsertMessage, state.messages),
        lastSeq: Math.max(state.lastSeq, action.conversation.lastSeq),
      };
    case "frame": {
      const decoded = decodeClientConversationStreamMessage(action.raw);
      return decoded.ok ? applyClientStream(state, decoded.message) : state;
    }
    case "sent":
      return { ...state, messages: upsertMessage(state.messages, action.message) };
  }
}

/** One conversation: HTTP first, then its stream (reconnecting, resumed after the last seq). */
function useClientConversation(id: string | null) {
  const { api } = useClient();
  const host = useHost();
  const [state, dispatch] = useReducer(reduce, EMPTY_CLIENT_CHAT);
  const lastSeq = useRef(0);
  lastSeq.current = state.lastSeq;
  const [error, setError] = useState<string | null>(null);
  const cloudUrl = host?.cloud?.url ?? null;
  const apiPort = host?.apiPort ?? null;

  useEffect(() => {
    dispatch({ kind: "reset" });
    setError(null);
    if (!id) return;
    let alive = true;
    let socket: WebSocket | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let delay = 1_000;
    const connect = () => {
      if (!alive || typeof WebSocket === "undefined") return;
      const Socket = socketClassFor(
        () => apiPort,
        () => cloudUrl,
      );
      try {
        socket = new Socket(`ws://placeholder${api.conversations.streamPath(id, lastSeq.current)}`);
      } catch {
        return;
      }
      socket.onmessage = (event) => {
        delay = 1_000;
        dispatch({ kind: "frame", raw: event.data });
      };
      socket.onclose = () => {
        if (!alive) return;
        timer = setTimeout(connect, delay);
        delay = Math.min(delay * 2, 30_000);
      };
    };
    void (async () => {
      try {
        const [conversation, page] = await Promise.all([
          api.conversations.get(id),
          api.conversations.messages(id, { limit: 50 }),
        ]);
        if (!alive) return;
        dispatch({ kind: "loaded", conversation, messages: [...page.items].reverse() });
        lastSeq.current = conversation.lastSeq;
        connect();
      } catch (e) {
        if (alive) setError(describeError(e));
      }
    })();
    return () => {
      alive = false;
      clearTimeout(timer);
      socket?.close();
    };
  }, [id, api, cloudUrl, apiPort]);

  return { state, error, dispatch };
}

let seq = 0;
const newClientMessageId = () => `client-${Date.now().toString(36)}-${(seq++).toString(36)}`;

function Bubble({ message }: { message: ClientMessage }) {
  const own = message.author === "client";
  const text = messageText(message);
  const status = message.parts.find((p) => p.type === "status");
  const error = message.parts.find((p) => p.type === "error");
  if (!text && !status && !error && message.status !== "streaming") return null;
  return (
    <li
      data-author={message.author}
      className={cn("flex flex-col gap-1", own ? "items-end" : "items-start")}
    >
      <span className="px-1 text-footnote font-medium text-fg-3">
        {CLIENT_AUTHOR_LABEL[message.author]}
      </span>
      {text && (
        <div
          className={cn(
            "selectable max-w-[78%] rounded-[14px] px-3.5 py-2.5 text-prose [overflow-wrap:anywhere]",
            own
              ? "bg-bubble text-fg whitespace-pre-wrap"
              : message.author === "agency"
                ? "bg-accent-subtle text-fg whitespace-pre-wrap"
                : "text-fg",
          )}
        >
          {message.author === "assistant" ? <Markdown source={text} /> : text}
        </div>
      )}
      {status?.type === "status" && (
        <span className="flex items-center gap-1.5 px-1 text-footnote text-fg-2">
          {status.state === "running" && <WorkingDots size={12} />}
          {status.label}
          {status.detail ? ` · ${status.detail}` : ""}
        </span>
      )}
      {error?.type === "error" && (
        <span className="px-1 text-footnote text-danger">{error.message}</span>
      )}
      {!text && !status && message.status === "streaming" && <WorkingDots size={14} />}
    </li>
  );
}

/** One conversation with the agency (also the web app's phone layout: client-mobile.tsx). */
export function Transcript({ id }: { id: string }) {
  const { api, brandId } = useClient();
  const queryClient = useQueryClient();
  const { state, error, dispatch } = useClientConversation(id);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const pending = useRef<string | null>(null);
  const bottom = useRef<HTMLDivElement | null>(null);
  const count = state.messages.length;
  useEffect(() => {
    if (count > 0) bottom.current?.scrollIntoView?.({ block: "end" });
  }, [count]);
  const send = async () => {
    const body = text.trim();
    if (!body || busy) return;
    setBusy(true);
    setSendError(null);
    pending.current ??= newClientMessageId();
    try {
      const result = await api.conversations.send(id, {
        text: body,
        clientMessageId: pending.current,
      });
      pending.current = null;
      dispatch({ kind: "sent", message: result.message });
      setText("");
      void queryClient.invalidateQueries({ queryKey: clientKeys.conversations(brandId) });
    } catch (e) {
      setSendError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="scroll-area min-h-0 flex-1">
        <div className="mx-auto w-full max-w-[720px] px-6 pt-6 pb-6">
          {error ? (
            <p role="alert" className="text-body text-danger">
              {error}
            </p>
          ) : !state.conversation ? (
            <p className="flex items-center gap-2 text-body text-fg-2">
              <Spinner /> Yükleniyor…
            </p>
          ) : state.messages.length === 0 ? (
            <p className="py-10 text-center text-body text-fg-3">
              Ajansına postların, takvimin ya da isteklerin hakkında yaz.
            </p>
          ) : (
            <ul aria-label="Mesajlar" className="flex flex-col gap-4">
              {state.messages.map((m) => (
                <Bubble key={m.id} message={m} />
              ))}
            </ul>
          )}
          {state.conversation?.agentBusy && (
            <p className="mt-3 flex items-center gap-2 text-footnote text-fg-2">
              <WorkingDots size={12} /> Ajans asistanı yazıyor…
            </p>
          )}
          <div ref={bottom} />
        </div>
      </div>
      <div data-mobile-foot="" className="mx-auto w-full max-w-[720px] px-6 pb-4">
        <div className="glass-composer flex items-end gap-2 rounded-[22px] py-1.5 pr-1.5 pl-4">
          <textarea
            aria-label="Mesaj"
            placeholder="Ajansa yaz…"
            rows={1}
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              pending.current = null;
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void send();
              }
            }}
            className="selectable max-h-40 min-h-8 flex-1 resize-none bg-transparent py-1.5 text-prose text-fg outline-none placeholder:text-fg-3"
          />
          <Button variant="primary" disabled={busy || !text.trim()} onClick={() => void send()}>
            Gönder
          </Button>
        </div>
        {sendError && (
          <p role="alert" className="mt-1 px-3 text-footnote text-danger">
            {sendError}
          </p>
        )}
      </div>
    </div>
  );
}

export function ClientChat() {
  const { api, brandId } = useClient();
  const queryClient = useQueryClient();
  const [openId, setOpenId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const list = useQuery({
    queryKey: clientKeys.conversations(brandId),
    queryFn: async () =>
      (await api.conversations.list({ ...(brandId ? { brandId } : {}), limit: 50 })).items,
    enabled: brandId !== null,
    staleTime: 30_000,
  });
  const items = list.data ?? [];
  const current = openId ?? items[0]?.id ?? null;
  const create = async () => {
    if (!brandId) return;
    setCreating(true);
    setError(null);
    try {
      const conversation = await api.conversations.create({ brandId });
      await queryClient.invalidateQueries({ queryKey: clientKeys.conversations(brandId) });
      setOpenId(conversation.id);
    } catch (e) {
      setError(describeError(e));
    } finally {
      setCreating(false);
    }
  };
  return (
    <div className="flex min-h-0 flex-1">
      <aside
        aria-label="Sohbetler"
        className="flex w-[240px] shrink-0 flex-col border-r border-hairline"
      >
        <div className="flex items-center gap-2 px-4 pt-5 pb-2">
          <h1 className="flex-1 text-heading font-semibold text-fg">Sohbet</h1>
          <Button size="sm" disabled={creating || !brandId} onClick={() => void create()}>
            Yeni
          </Button>
        </div>
        {error && <p className="px-4 text-footnote text-danger">{error}</p>}
        <ul className="scroll-area min-h-0 flex-1 px-2 pb-3">
          {list.isLoading && <li className="px-2 text-footnote text-fg-3">Yükleniyor…</li>}
          {items.map((c) => (
            <li key={c.id}>
              <button
                type="button"
                aria-current={c.id === current ? "page" : undefined}
                data-selected={c.id === current || undefined}
                onClick={() => setOpenId(c.id)}
                className="flex h-8 w-full items-center rounded-full px-2.5 text-left text-body text-fg hover:bg-control data-[selected]:bg-selected"
              >
                <span className="truncate">{c.title || "Yeni sohbet"}</span>
              </button>
            </li>
          ))}
        </ul>
      </aside>
      {current ? (
        <Transcript key={current} id={current} />
      ) : (
        <div className="flex min-w-0 flex-1 flex-col items-center justify-center gap-3 px-8 text-center">
          <p className="text-body text-fg-2">
            Ajansınla buradan yazışırsın: postların, takvimin ya da isteklerin hakkında sor.
          </p>
          <Button variant="primary" disabled={creating || !brandId} onClick={() => void create()}>
            Sohbet başlat
          </Button>
        </div>
      )}
    </div>
  );
}
