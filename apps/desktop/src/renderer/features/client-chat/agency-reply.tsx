// A customer conversation, the agency's side: the owner cannot talk to the agent here (the API
// answers 409); the composer is "Müşteriye cevap" and sends the agency's own reply
// (`agency-reply`, no agent run). The reply arrives in the transcript through the conversation's
// stream like any message. Opening the conversation marks it read (`client-read`).
import type { Conversation } from "@studio/contract";
import { useEffect, useRef, useState } from "react";
import { Button, cn } from "../../components/ui/controls.tsx";
import { describeError } from "../../lib/api.ts";
import { useClientChatActions } from "./owner-client-chats.ts";

let replySeq = 0;
const newClientMessageId = () => `agency-${Date.now().toString(36)}-${(replySeq++).toString(36)}`;

/** Marks a waiting customer conversation read once it is on screen. */
export function useMarkClientRead(conversation: Conversation | null | undefined): void {
  const actions = useClientChatActions();
  const done = useRef<string | null>(null);
  const id = conversation?.id ?? null;
  const waiting = conversation?.audience === "client" && conversation.clientWaitingSince != null;
  useEffect(() => {
    if (!id || !waiting || done.current === id) return;
    done.current = id;
    void actions.markRead(id).catch(() => {
      done.current = null;
    });
  }, [id, waiting, actions]);
}

export function AgencyReplyComposer({ conversation }: { conversation: Conversation }) {
  const actions = useClientChatActions();
  useMarkClientRead(conversation);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pendingId = useRef<string | null>(null);
  const send = async () => {
    const body = text.trim();
    if (!body || busy) return;
    setBusy(true);
    setError(null);
    // The same key after a network error answers the original message (no duplicate).
    pendingId.current ??= newClientMessageId();
    try {
      await actions.reply(conversation.id, body, pendingId.current);
      pendingId.current = null;
      setText("");
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-col gap-1.5">
      <div className="px-3 text-footnote text-fg-3">
        Müşteriye cevap · Bu sohbette ajanla konuşulmaz; yazdığın doğrudan müşteriye gider.
      </div>
      <div className="glass-composer flex items-end gap-2 rounded-[22px] py-1.5 pr-1.5 pl-4">
        <textarea
          aria-label="Müşteriye cevap"
          placeholder="Müşteriye cevap yaz…"
          rows={1}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            pendingId.current = null;
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send();
            }
          }}
          className={cn(
            "selectable max-h-40 min-h-8 flex-1 resize-none bg-transparent py-1.5 text-prose text-fg outline-none placeholder:text-fg-3",
          )}
        />
        <Button variant="primary" disabled={busy || !text.trim()} onClick={() => void send()}>
          Gönder
        </Button>
      </div>
      {error && (
        <p role="alert" className="px-3 text-footnote text-danger">
          {error}
        </p>
      )}
    </div>
  );
}
