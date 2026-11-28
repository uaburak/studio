// Event-driven refresh (request budget): the lists the app shows used to poll the API every
// 20–60 s whether anything changed or not. Now the job stream's `studio.changed` nudge (sent by
// the API when something changes, also from the iPhone) refetches what changed, a reconnect or
// the window coming back to the front refetches once, and a slow safety-net poll catches what a
// lost nudge would miss.
import type { ChangeTopic, Conversation, ConversationList } from "@studio/contract";
import type { QueryClient } from "@tanstack/react-query";

/** Safety-net polls (the nudges do the real work). */
export const LIVE_REFRESH = {
  /** The sidebar's conversation list (every page). */
  conversationsMs: 5 * 60_000,
  /** Comment counts and threads (the worker reads comments every 15 minutes anyway). */
  commentsMs: 10 * 60_000,
  /** The calendar's schedules and posts. */
  calendarMs: 10 * 60_000,
  /** Nudges for the same topic within this window make one refetch. */
  debounceMs: 300,
} as const;

/** The query keys a topic refreshes (prefixes: every brand's copy). */
export const TOPIC_QUERY_KEYS: Partial<Record<ChangeTopic, readonly (readonly unknown[])[]>> = {
  // A schedule's state changes its post's too (scheduled, published).
  schedules: [
    ["calendar", "schedules"],
    ["calendar", "contents"],
    ["posts", "schedules"],
    ["posts", "contents"],
  ],
  comments: [["comments"]],
  publishing: [
    ["calendar", "publishing-status"],
    ["posts", "publishing-status"],
    ["publishing-status"],
  ],
  // A post sent to / withdrawn from the customers, their decision, a note, a verbal approval:
  // the posts' `clientShare` labels (lists and the opened post) and the customer notes.
  "client-shares": [
    ["posts", "contents"],
    ["posts", "content"],
    ["calendar", "contents"],
    ["client-feedback"],
  ],
};

/**
 * Customer conversations (features/client-chat): their list and the waiting summary. A customer's
 * message reaches the owner's apps as `studio.changed` (`conversations`) only, so the same nudge
 * refreshes them (no polling of their own).
 */
export const CLIENT_CONVERSATION_KEY = ["client-conversations"] as const;

function olderThan(c: Conversation, last: Conversation): boolean {
  if (c.lastActivityAt !== last.lastActivityAt) return c.lastActivityAt < last.lastActivityAt;
  return c.id < last.id;
}

/**
 * The cached sidebar list with a fresh first page (most recently active first, as the API sorts):
 * the page replaces everything as recent as its last item, older cached items stay. One request
 * instead of every page; a full refetch (safety net, focus) still drops what was archived or
 * deleted further down.
 */
export function mergeFirstPage(
  cached: readonly Conversation[] | undefined,
  page: ConversationList,
): Conversation[] {
  const last = page.items.at(-1);
  if (!cached || !page.nextCursor || !last) return [...page.items];
  const fresh = new Set(page.items.map((c) => c.id));
  return [...page.items, ...cached.filter((c) => !fresh.has(c.id) && olderThan(c, last))];
}

export interface LiveRefreshDeps {
  queryClient: QueryClient;
  /** The conversations query key (state/studio.tsx `queryKeys.conversations`). */
  conversationsKey: readonly unknown[];
  /** Reads the first page of active conversations. */
  firstConversationPage(): Promise<ConversationList>;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/**
 * Turns nudges into refetches, debounced per topic. `changed(topics)` is fed from the job stream;
 * `resync()` after a (re)connect, when nudges may have been missed.
 */
export class LiveRefresh {
  private readonly timers = new Map<string, unknown>();
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;

  constructor(private readonly deps: LiveRefreshDeps) {
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer =
      deps.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  }

  changed(topics: readonly string[]): void {
    for (const topic of topics) {
      if (topic !== "conversations" && !(topic in TOPIC_QUERY_KEYS)) continue;
      if (this.timers.has(topic)) continue;
      this.timers.set(
        topic,
        this.setTimer(() => {
          this.timers.delete(topic);
          void this.refresh(topic);
        }, LIVE_REFRESH.debounceMs),
      );
    }
  }

  /** After a reconnect: everything a missed nudge could have changed, once. */
  resync(): void {
    const { queryClient, conversationsKey } = this.deps;
    void queryClient.invalidateQueries({ queryKey: conversationsKey });
    void queryClient.invalidateQueries({ queryKey: CLIENT_CONVERSATION_KEY });
    for (const keys of Object.values(TOPIC_QUERY_KEYS)) {
      for (const queryKey of keys ?? []) void queryClient.invalidateQueries({ queryKey });
    }
  }

  stop(): void {
    for (const handle of this.timers.values()) this.clearTimer(handle);
    this.timers.clear();
  }

  private async refresh(topic: string): Promise<void> {
    const { queryClient, conversationsKey } = this.deps;
    if (topic === "conversations") {
      void queryClient.invalidateQueries({ queryKey: CLIENT_CONVERSATION_KEY });
      // Nothing cached yet (the sidebar never asked): nothing to merge into.
      if (queryClient.getQueryData(conversationsKey) === undefined) return;
      try {
        const page = await this.deps.firstConversationPage();
        queryClient.setQueryData<Conversation[]>(conversationsKey, (cached) =>
          mergeFirstPage(cached, page),
        );
      } catch {
        // The next nudge, the window's focus or the safety net tries again.
      }
      return;
    }
    for (const queryKey of TOPIC_QUERY_KEYS[topic as ChangeTopic] ?? []) {
      void queryClient.invalidateQueries({ queryKey });
    }
  }
}
