// Root providers and hooks: host status, settings, the API client, server data (react-query),
// the live job feed and open conversations.
import type {
  ApiClient,
  Brand,
  Conversation,
  ConversationList,
  Job,
  SocialAccount,
} from "@studio/contract";
import {
  QueryClient,
  QueryClientProvider,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { DesktopSettings, HostSnapshot, SettingsPatch } from "../../shared/ipc.ts";
import { ME_QUERY_KEY } from "../features/access/access.ts";
import { requestReauth } from "../features/cloud/store.ts";
import { mentionKeys } from "../features/mentions/mentions-data.ts";
import { invalidatePosts } from "../features/posts/data.ts";
import { ApiContext, createStudioClient, useApi } from "../lib/api.ts";
import { bridge, fallbackSettings } from "../lib/bridge.ts";
import { type AgentChoice, choiceFor, saveChoicePatch } from "../lib/models.ts";
import { sessionOf, useAppStore } from "./app-store.ts";
import {
  ConversationCache,
  ConversationController,
  type ConversationSnapshot,
} from "./conversation.ts";
import { JobsController, type JobsSnapshot } from "./jobs.ts";
import { LIVE_REFRESH, LiveRefresh } from "./live-refresh.ts";

// --- host & settings ------------------------------------------------------------------------------

const HostContext = createContext<HostSnapshot | null>(null);

interface SettingsValue {
  settings: DesktopSettings;
  update(patch: SettingsPatch): void;
}

const SettingsContext = createContext<SettingsValue | null>(null);

export function useHost(): HostSnapshot | null {
  return useContext(HostContext);
}

export function isHostUp(host: HostSnapshot | null): boolean {
  // Cloud mode: the data is in the cloud, so "up" is the cloud link (the worker here may be
  // down without the app being unusable).
  if (host?.cloud) return host.cloud.state === "connected";
  return host?.status.kind === "running" || host?.status.kind === "attached";
}

export function useSettings(): SettingsValue {
  const value = useContext(SettingsContext);
  if (!value) throw new Error("SettingsContext missing");
  return value;
}

/** The settings, or null outside the app's providers (the editor demo, component tests). */
export function useOptionalSettings(): SettingsValue | null {
  return useContext(SettingsContext);
}

// --- live controllers ---------------------------------------------------------------------------

interface LiveValue {
  jobs: JobsController;
  conversations: ConversationCache;
}

const LiveContext = createContext<LiveValue | null>(null);

function useLive(): LiveValue {
  const value = useContext(LiveContext);
  if (!value) throw new Error("LiveContext missing");
  return value;
}

export function useJobs(): JobsSnapshot & { controller: JobsController } {
  const { jobs } = useLive();
  const snapshot = useSyncExternalStore(jobs.subscribe, jobs.getSnapshot);
  return { ...snapshot, controller: jobs };
}

/** The live job feed's controller, or null outside the app's providers. */
export function useJobsController(): JobsController | null {
  return useContext(LiveContext)?.jobs ?? null;
}

const NO_JOBS: JobsSnapshot = { jobs: [], presence: null, status: "closed", logs: {} };
const noSubscribe = () => () => undefined;
const noJobs = () => NO_JOBS;

/**
 * The live job list, or an empty one outside the app's providers (parts that are also rendered
 * on their own, e.g. the post detail's Kontroller in component tests).
 */
export function useJobList(): readonly Job[] {
  const live = useContext(LiveContext);
  return useSyncExternalStore(live?.jobs.subscribe ?? noSubscribe, live?.jobs.getSnapshot ?? noJobs)
    .jobs;
}

/**
 * A job list that lives only on this page (the chat demo, features/chat-demo): views under it
 * read these jobs instead of the app's live ones.
 */
export function LocalJobsProvider({
  jobs,
  children,
}: {
  jobs: Pick<JobsController, "subscribe" | "getSnapshot" | "remember">;
  children: ReactNode;
}) {
  const live = useContext(LiveContext);
  const value = useMemo(
    () => (live ? { ...live, jobs: jobs as unknown as JobsController } : null),
    [live, jobs],
  );
  return <LiveContext.Provider value={value}>{children}</LiveContext.Provider>;
}

/** The live jobs and the Mac's presence, or an empty feed outside the app's providers. */
export function useJobsSnapshot(): JobsSnapshot {
  const live = useContext(LiveContext);
  return useSyncExternalStore(
    live?.jobs.subscribe ?? noSubscribe,
    live?.jobs.getSnapshot ?? noJobs,
  );
}

/** The app's open conversations, or null outside its providers (they make their own). */
export function useConversationCache(): ConversationCache | null {
  return useContext(LiveContext)?.conversations ?? null;
}

/**
 * A conversation that lives only on this page (the chat demo, features/chat-demo): views under
 * it get this controller for its id instead of one from the app's cache (no stream, no API).
 */
const LocalConversationContext = createContext<ConversationController | null>(null);
export const LocalConversationProvider = LocalConversationContext.Provider;

export function useConversationController(id: string): ConversationController {
  const local = useContext(LocalConversationContext);
  const live = useContext(LiveContext);
  return useMemo(() => {
    if (local && local.id === id) return local;
    if (!live) throw new Error("LiveContext missing");
    return live.conversations.get(id);
  }, [local, live, id]);
}

export function useConversation(
  id: string,
): ConversationSnapshot & { controller: ConversationController } {
  const controller = useConversationController(id);
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  return { ...snapshot, controller };
}

/** Model / effort for a conversation (null: a new chat), saved per conversation. */
export function useAgentChoice(
  conversationId: string | null,
): [AgentChoice, (c: AgentChoice) => void] {
  const { settings, update } = useSettings();
  const choice = choiceFor(settings, conversationId);
  return [choice, (next) => update(saveChoicePatch(next, conversationId))];
}

// --- server data ------------------------------------------------------------------------------------

export const queryKeys = {
  brands: ["brands"] as const,
  conversations: ["conversations"] as const,
  archivedConversations: ["conversations", "archived"] as const,
  accounts: ["accounts"] as const,
};

/** At most this many pages of 100 for the sidebar (beyond 2 000 the oldest ones wait). */
export const CONVERSATION_PAGES = 20;

export function useBrands() {
  const api = useApi();
  const up = isHostUp(useHost());
  return useQuery({
    queryKey: queryKeys.brands,
    queryFn: async (): Promise<Brand[]> => (await api.brands.list({ limit: 100 })).items,
    enabled: up,
    staleTime: 30_000,
  });
}

/**
 * The sidebar's conversation list: every page on load, on window focus and as a slow safety net;
 * a `studio.changed` nudge refetches only the first page (state/live-refresh.ts).
 */
export function conversationsQuery(api: ApiClient, enabled: boolean) {
  return {
    queryKey: queryKeys.conversations,
    queryFn: async (): Promise<Conversation[]> => {
      const items: Conversation[] = [];
      let cursor: string | undefined;
      // Every page (it stopped at 400 before), up to a generous limit.
      for (let page = 0; page < CONVERSATION_PAGES; page++) {
        const list: ConversationList = await api.conversations.list({
          status: "active",
          limit: 100,
          ...(cursor ? { cursor } : {}),
        });
        items.push(...list.items);
        if (!list.nextCursor) break;
        cursor = list.nextCursor;
      }
      return items;
    },
    enabled,
    refetchInterval: LIVE_REFRESH.conversationsMs,
  };
}

export function useConversations() {
  const api = useApi();
  const up = isHostUp(useHost());
  return useQuery(conversationsQuery(api, up));
}

/** Archived conversations, newest activity first, 50 at a time ("Daha fazla göster"). */
export function useArchivedConversations() {
  const api = useApi();
  const up = isHostUp(useHost());
  return useInfiniteQuery({
    queryKey: queryKeys.archivedConversations,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }): Promise<ConversationList> =>
      api.conversations.list({
        status: "archived",
        limit: 50,
        ...(pageParam ? { cursor: pageParam } : {}),
      }),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: up,
  });
}

export function useAccounts() {
  const api = useApi();
  const up = isHostUp(useHost());
  return useQuery({
    queryKey: queryKeys.accounts,
    queryFn: async (): Promise<SocialAccount[]> =>
      (await api.socialAccounts.list({ limit: 100 })).items,
    enabled: up,
    staleTime: 60_000,
  });
}

/** Put a changed conversation into the cached list (title, activity, active run). */
export function useConversationUpdater(): (conversation: Conversation) => void {
  const queryClient = useQueryClient();
  return (conversation) => {
    queryClient.setQueryData<Conversation[]>(queryKeys.conversations, (list) => {
      if (!list) return list;
      const index = list.findIndex((c) => c.id === conversation.id);
      if (conversation.status === "archived") return list.filter((c) => c.id !== conversation.id);
      if (index === -1) return [conversation, ...list];
      const next = [...list];
      next[index] = conversation;
      return next;
    });
  };
}

// --- provider ---------------------------------------------------------------------------------------

function useBridgeState() {
  const [host, setHost] = useState<HostSnapshot | null>(null);
  const [settings, setSettings] = useState<DesktopSettings | null>(null);
  const settingsRev = useRef(0);
  useEffect(() => {
    const b = bridge();
    let alive = true;
    void b.host.get().then((h) => alive && setHost(h));
    void b.settings.get().then((s) => {
      if (!alive || settingsRev.current > 0) return;
      setSettings(s);
      useAppStore.getState().restore(s.session);
    });
    const offHost = b.host.onChange(setHost);
    const offSettings = b.settings.onChange((next) => {
      settingsRev.current += 1;
      setSettings(next);
    });
    const offWindow = b.onWindowState((state) => useAppStore.getState().setWindowState(state));
    return () => {
      alive = false;
      offHost();
      offSettings();
      offWindow();
    };
  }, []);
  const updateSettings = useCallback((patch: SettingsPatch) => {
    const rev = ++settingsRev.current;
    void bridge()
      .settings.update(patch)
      .then((next) => {
        if (settingsRev.current === rev) setSettings(next);
      });
  }, []);
  return { host, settings, updateSettings };
}

/** Saves the window session (sidebar, panel, route, brand) shortly after it changes. */
function useSessionPersistence(ready: boolean) {
  useEffect(() => {
    if (!ready) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let last = JSON.stringify(sessionOf(useAppStore.getState()));
    const off = useAppStore.subscribe((state) => {
      const next = JSON.stringify(sessionOf(state));
      if (next === last) return;
      last = next;
      clearTimeout(timer);
      timer = setTimeout(
        () => void bridge().settings.update({ session: sessionOf(useAppStore.getState()) }),
        400,
      );
    });
    return () => {
      clearTimeout(timer);
      off();
    };
  }, [ready]);
}

export function StudioProvider({ children }: { children: ReactNode }) {
  const { host, settings, updateSettings } = useBridgeState();
  const portRef = useRef<number | null>(null);
  portRef.current = host?.apiPort ?? null;
  const cloudRef = useRef<string | null>(null);
  cloudRef.current = host?.cloud?.url ?? null;
  const queryClient = useMemo(
    () =>
      new QueryClient({
        defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: true } },
      }),
    [],
  );
  const client = useMemo<ApiClient>(() => {
    // A plain 403: the account's role or brands may have changed; `/me` is read again (once a
    // second at most), and features/access adapts the app (or clears it for another scope).
    let lastForbidden = 0;
    return createStudioClient(() => portRef.current, {
      cloudUrl: () => cloudRef.current,
      reauth: requestReauth,
      unauthorized: () => bridge().cloud?.sessionLost(),
      forbidden: () => {
        const now = Date.now();
        if (now - lastForbidden < 1_000) return;
        lastForbidden = now;
        void queryClient.invalidateQueries({ queryKey: ME_QUERY_KEY });
      },
    });
  }, [queryClient]);
  const settingsRef = useRef<DesktopSettings>(settings ?? fallbackSettings());
  if (settings) settingsRef.current = settings;
  const live = useMemo<LiveValue>(() => {
    const jobs = new JobsController(client);
    const conversations = new ConversationCache(
      (id) =>
        new ConversationController(id, client, {
          choice: () => choiceFor(settingsRef.current, id),
          saveChoice: (choice) => void bridge().settings.update(saveChoicePatch(choice, id)),
          onConversation: (conversation) => {
            queryClient.setQueryData<Conversation[]>(queryKeys.conversations, (list) =>
              list?.map((c) => (c.id === conversation.id ? conversation : c)),
            );
          },
          onJobsQueued: (queued) => {
            for (const job of queued) jobs.remember(job);
          },
          onPlansChange: (_plans, brandId) => {
            void invalidatePosts(queryClient);
            if (brandId) {
              void queryClient.invalidateQueries({ queryKey: mentionKeys.candidates(brandId) });
            } else {
              void queryClient.invalidateQueries({ queryKey: ["mention-candidates"] });
            }
          },
        }),
    );
    // Notifications for finished jobs come from the main process (one source, also with the
    // window closed); the page only refreshes what a job changed. A chat turn that starts or
    // ends moves its conversation (activity, running state); its progress ticks do not.
    const refresh = new LiveRefresh({
      queryClient,
      conversationsKey: queryKeys.conversations,
      firstConversationPage: () => client.conversations.list({ status: "active", limit: 100 }),
    });
    jobs.onJobChange = (job, previous) => {
      if (job.type === "chat.turn" && job.status !== previous?.status)
        refresh.changed(["conversations"]);
    };
    jobs.onChange((topics) => refresh.changed(topics));
    // A reconnect may have missed nudges: refetch once (not on the very first snapshot).
    let snapshots = 0;
    jobs.onSnapshot(() => {
      if (snapshots++ > 0) refresh.resync();
    });
    jobs.onCancelError = (message) => useAppStore.getState().showToast({ message, tone: "danger" });
    return { jobs, conversations };
  }, [client, queryClient]);

  const up = isHostUp(host);
  // An Admin's job stream needs a brand and a customer has none: nothing until features/access
  // knows the account (declared before the start below, so it runs first).
  const startRole = host?.cloud?.role;
  useEffect(() => {
    if (startRole && startRole !== "owner") live.jobs.setScope({ kind: "none" });
  }, [startRole, live]);
  useEffect(() => {
    if (!up) return;
    live.jobs.start();
    // Open conversations (their views hold the same controllers) reconnect after a restart.
    live.conversations.resume();
    void queryClient.invalidateQueries();
    return () => {
      live.jobs.stop();
      live.conversations.pause();
    };
  }, [up, live, queryClient]);

  useSessionPersistence(settings !== null);

  const settingsValue = useMemo<SettingsValue | null>(
    () =>
      settings
        ? {
            settings,
            update: updateSettings,
          }
        : null,
    [settings, updateSettings],
  );

  if (!settingsValue) return null;
  return (
    <HostContext.Provider value={host}>
      <SettingsContext.Provider value={settingsValue}>
        <ApiContext.Provider value={client}>
          <QueryClientProvider client={queryClient}>
            <LiveContext.Provider value={live}>{children}</LiveContext.Provider>
          </QueryClientProvider>
        </ApiContext.Provider>
      </SettingsContext.Provider>
    </HostContext.Provider>
  );
}
