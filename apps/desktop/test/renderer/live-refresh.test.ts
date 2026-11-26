// Event-driven refresh of the app's lists (request budget): `studio.changed` nudges refetch what
// changed, the safety-net polls are minutes apart, and an idle hour costs a handful of requests.
import type { ApiClient, Conversation, ConversationList, JobStreamMessage } from "@studio/contract";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { commentSummaryQuery } from "../../src/renderer/features/comments/comments-data.ts";
import { JobsController } from "../../src/renderer/state/jobs.ts";
import {
  LIVE_REFRESH,
  LiveRefresh,
  mergeFirstPage,
} from "../../src/renderer/state/live-refresh.ts";
import { conversationsQuery, queryKeys } from "../../src/renderer/state/studio.tsx";

const T = "2026-11-26T09:00:00.000Z";

function conv(id: string, at: string): Conversation {
  return {
    id,
    brandId: null,
    title: id,
    status: "active",
    lastActivityAt: at,
    createdAt: T,
    updatedAt: at,
  } as unknown as Conversation;
}

describe("mergeFirstPage", () => {
  const old = [
    conv("c6", "2026-11-26T09:06:00.000Z"),
    conv("c5", "2026-11-26T09:05:00.000Z"),
    conv("c4", "2026-11-26T09:04:00.000Z"),
    conv("c3", "2026-11-26T09:03:00.000Z"),
    conv("c2", "2026-11-26T09:02:00.000Z"),
    conv("c1", "2026-11-26T09:01:00.000Z"),
  ];

  it("puts the fresh first page on top and keeps the older cached ones", () => {
    const page: ConversationList = {
      items: [conv("c3", "2026-11-26T09:10:00.000Z"), conv("c5", "2026-11-26T09:05:00.000Z")],
      nextCursor: "next",
    };
    expect(mergeFirstPage(old, page).map((c) => c.id)).toEqual(["c3", "c5", "c4", "c2", "c1"]);
    // c6 was archived meanwhile (it would be on the first page): gone. Older ones stay.
  });

  it("a page without a next cursor is the whole list", () => {
    const page: ConversationList = { items: [conv("c9", T)], nextCursor: null };
    expect(mergeFirstPage(old, page).map((c) => c.id)).toEqual(["c9"]);
  });
});

describe("JobsController: studio.changed", () => {
  it("passes the topics to its listeners and ignores nothing else", () => {
    const jobs = new JobsController({} as ApiClient);
    const seen: [string[], string | null][] = [];
    jobs.onChange((topics, brandId) => seen.push([topics, brandId]));
    jobs.apply({ type: "studio.changed", topics: ["schedules"], brandId: "b1" });
    jobs.apply({ type: "studio.changed", topics: ["conversations"] } as JobStreamMessage);
    expect(seen).toEqual([
      [["schedules"], "b1"],
      [["conversations"], null],
    ]);
  });
});

describe("LiveRefresh", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("a conversations nudge reads the first page only and merges it", async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(queryKeys.conversations, [conv("c1", T)]);
    const firstPage = vi.fn(
      async (): Promise<ConversationList> => ({
        items: [conv("c2", "2026-11-26T09:30:00.000Z"), conv("c1", T)],
        nextCursor: null,
      }),
    );
    const refresh = new LiveRefresh({
      queryClient,
      conversationsKey: queryKeys.conversations,
      firstConversationPage: firstPage,
    });
    refresh.changed(["conversations"]);
    refresh.changed(["conversations"]);
    refresh.changed(["unknown-topic"]);
    await vi.advanceTimersByTimeAsync(LIVE_REFRESH.debounceMs + 10);
    expect(firstPage).toHaveBeenCalledTimes(1);
    expect(
      queryClient.getQueryData<Conversation[]>(queryKeys.conversations)?.map((c) => c.id),
    ).toEqual(["c2", "c1"]);
  });

  it("a schedules nudge invalidates the calendar and posts lists (and not the rest)", async () => {
    const queryClient = new QueryClient();
    const spy = vi.spyOn(queryClient, "invalidateQueries");
    const refresh = new LiveRefresh({
      queryClient,
      conversationsKey: queryKeys.conversations,
      firstConversationPage: vi.fn(),
    });
    refresh.changed(["schedules", "comments"]);
    await vi.advanceTimersByTimeAsync(LIVE_REFRESH.debounceMs + 10);
    const keys = spy.mock.calls.map((c) => JSON.stringify(c[0]?.queryKey));
    expect(keys).toContain(JSON.stringify(["calendar", "schedules"]));
    expect(keys).toContain(JSON.stringify(["posts", "schedules"]));
    expect(keys).toContain(JSON.stringify(["comments"]));
    expect(keys).not.toContain(JSON.stringify(queryKeys.conversations));
  });
});

describe("idle budget of the app's polling lists", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("an idle hour: the sidebar's conversations and comment counts cost 18 requests (was 240)", async () => {
    const calls: string[] = [];
    const api = {
      conversations: {
        list: async () => {
          calls.push("GET /api/conversations");
          return { items: [conv("c1", T)], nextCursor: null };
        },
      },
      comments: {
        summary: async () => {
          calls.push("GET /api/comments/summary");
          return { unread: 0, brands: [], contents: [], lastSyncAt: null, needsReconnect: [] };
        },
      },
    } as unknown as ApiClient;
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const observers = [
      new QueryObserver(queryClient, conversationsQuery(api, true)),
      new QueryObserver(queryClient, commentSummaryQuery(api, null, true)),
    ];
    const unsubscribe = observers.map((o) => o.subscribe(() => undefined));
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    for (const off of unsubscribe) off();
    const conversations = calls.filter((c) => c === "GET /api/conversations").length;
    const comments = calls.filter((c) => c === "GET /api/comments/summary").length;
    // The first load plus the safety nets: every 5 min (13) and every 10 min (7).
    expect(conversations).toBeLessThanOrEqual(13);
    expect(comments).toBeLessThanOrEqual(7);
    expect(conversations + comments).toBeLessThanOrEqual(20);
    // Before: every 20 s (180) and every 60 s (60).
  });
});
