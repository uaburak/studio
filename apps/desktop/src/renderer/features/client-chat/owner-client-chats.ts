// The agency's side of customer conversations (packages/contract client-chat.ts): the list
// (`GET /api/conversations?audience=client`) for the sidebar's "Müşteriler" group, the waiting
// summary (`client-summary`) for its badge, the agency's own reply (`agency-reply`, no agent
// run) and "read" (`client-read`). No polling of its own: a customer's message sends the owner's
// apps `studio.changed` (`conversations`), and state/live-refresh.ts refetches these keys.
import type { ClientConversationSummary, Conversation } from "@studio/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useApi } from "../../lib/api.ts";
import { isHostUp, useHost } from "../../state/studio.tsx";
import { can } from "../access/access.ts";
import { useAccess } from "../access/use-access.tsx";

export const clientChatKeys = {
  all: ["client-conversations"] as const,
  list: ["client-conversations", "list"] as const,
  summary: ["client-conversations", "summary"] as const,
};

/** A customer conversation (`audience: "client"`). */
export function isClientConversation(
  conversation: Pick<Conversation, "audience"> | null | undefined,
) {
  return conversation?.audience === "client";
}

function useEnabled(): boolean {
  const up = isHostUp(useHost());
  // Read before the `&&`: a hook behind a short circuit runs only once the host is up, and the
  // sidebar's hooks changed order at startup.
  const access = useAccess();
  return up && can(access, "studio");
}

/** Active customer conversations, most recently active first (first 100). */
export function useClientConversations() {
  const api = useApi();
  const enabled = useEnabled();
  return useQuery({
    queryKey: clientChatKeys.list,
    queryFn: async (): Promise<Conversation[]> =>
      (await api.conversations.list({ audience: "client", status: "active", limit: 100 })).items,
    enabled,
    staleTime: 30_000,
  });
}

/** Customer conversations with an unanswered customer message. */
export function useClientSummary() {
  const api = useApi();
  const enabled = useEnabled();
  return useQuery({
    queryKey: clientChatKeys.summary,
    queryFn: (): Promise<ClientConversationSummary> => api.conversations.clientSummary(),
    enabled,
    staleTime: 30_000,
  });
}

/** Ids of the conversations waiting for the agency. */
export function waitingIds(summary: ClientConversationSummary | undefined): ReadonlySet<string> {
  return new Set((summary?.waiting ?? []).map((w) => w.conversationId));
}

export function useClientChatActions() {
  const api = useApi();
  const queryClient = useQueryClient();
  const refresh = () => queryClient.invalidateQueries({ queryKey: clientChatKeys.all });
  return {
    /** The agency answers the customer itself (no agent run); clears the waiting mark. */
    async reply(conversationId: string, text: string, clientMessageId: string) {
      const message = await api.conversations.agencyReply(conversationId, {
        text,
        clientMessageId,
      });
      void refresh();
      return message;
    },
    /** Opened without answering: no longer waiting. */
    async markRead(conversationId: string) {
      await api.conversations.clientRead(conversationId);
      void refresh();
    },
  };
}
