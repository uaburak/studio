// "Bulut sohbeti" of the owner in the web app: the one "Mac kapalı" chat with the cloud's Gemini
// (mac-off-model.ts openMacOffConversation, the iPhone's IOSAppModel+MacOff.swift), shown in the
// app's own chat view (components/chat/chat-view.tsx). The cloud's other conversations are never
// listed. The cloud chats; it does not produce (production waits for the Mac).
import { useQuery } from "@tanstack/react-query";
import { ChatView } from "../../components/chat/chat-view.tsx";
import { Button, Spinner } from "../../components/ui/controls.tsx";
import { describeError, useApi } from "../../lib/api.ts";
import { useAccess } from "../access/use-access.tsx";
import { MAC_OFF, macOffConversationKey, openMacOffConversation } from "./mac-off-model.ts";

export function MacOffChat() {
  const api = useApi();
  const access = useAccess();
  const userId = access.userId;
  const conversation = useQuery({
    queryKey: ["mac-off", "conversation", userId],
    queryFn: () =>
      openMacOffConversation(api, macOffConversationKey(window.location.host, userId ?? "")),
    enabled: userId !== null,
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  });
  const id = conversation.data?.id ?? null;
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-page="cloud-chat">
      <p
        role="note"
        className="mx-auto w-full max-w-[758px] shrink-0 px-6 pt-2 pb-1 text-footnote text-fg-2"
      >
        {MAC_OFF.chatNote}
      </p>
      {id ? (
        <div className="relative flex min-h-0 flex-1 flex-col">
          <ChatView key={id} id={id} />
        </div>
      ) : conversation.isError ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 px-8 text-center">
          <p role="alert" className="max-w-[420px] text-body text-danger">
            {describeError(conversation.error)}
          </p>
          <Button onClick={() => void conversation.refetch()}>Tekrar dene</Button>
        </div>
      ) : (
        <div className="flex flex-1 items-center justify-center">
          <Spinner />
        </div>
      )}
    </div>
  );
}
