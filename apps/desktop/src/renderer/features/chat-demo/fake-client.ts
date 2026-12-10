// The demo's ApiClient: the calls the chat and its cards make are answered by the local engine;
// anything else fails at once with "Test senaryosu · gerçek veri yok" (never the network).
import type {
  ApiClient,
  ConsentDecisionCreate,
  ConversationWatch,
  ConversationWatchHandlers,
  QuestionAnswerCreate,
  QuestionAnswersCreate,
  UserMessageCreate,
} from "@studio/contract";
import type { DemoEngine } from "./engine.ts";

export class DemoOfflineError extends Error {
  readonly status = 503;
  readonly code = "unavailable";
  constructor(readonly path: string) {
    super("Test senaryosu · gerçek veri yok");
  }
}

type Handler = (...args: never[]) => unknown;

function handlers(engine: DemoEngine): Record<string, Handler> {
  return {
    "conversations.watch": (_id: string, h: ConversationWatchHandlers): ConversationWatch => {
      const detach = engine.attach({
        onMessage: h.onMessage,
        ...(h.onStatus ? { onStatus: h.onStatus } : {}),
      });
      return {
        close: detach,
        get lastSeq() {
          return engine.current.seq;
        },
      } as ConversationWatch;
    },
    "conversations.get": () => engine.current.conversation,
    "conversations.messages.list": () => ({ items: [], nextCursor: null }),
    "conversations.messages.send": (_id: string, body: UserMessageCreate) => engine.send(body),
    "conversations.messages.answers": (
      _id: string,
      messageId: string,
      body: QuestionAnswersCreate,
    ) => engine.answerAll(messageId, body),
    "conversations.messages.answer": (_id: string, messageId: string, body: QuestionAnswerCreate) =>
      engine.answerAll(messageId, { answers: [body], skipped: [] }),
    "conversations.messages.consent": (
      _id: string,
      messageId: string,
      body: ConsentDecisionCreate,
    ) => engine.consent(messageId, body),
    "conversations.aliases.list": () => ({ items: engine.current.aliases }),
    "agentRuns.cancel": (runId: string) => engine.cancelRun(runId),
    "plans.get": (id: string) => {
      const plan = engine.current.plans.find((p) => p.id === id);
      if (!plan) throw new DemoOfflineError(`plans.get ${id}`);
      return plan;
    },
    "plans.accept": (id: string) => engine.acceptPlan(id),
    "plans.generate": (id: string) => engine.generatePlan(id),
    "plans.reject": (id: string) => engine.rejectPlan(id),
    "approvals.get": (id: string) => engine.approval(id),
    "approvals.list": (query?: {
      conversationId?: string;
      contentId?: string;
      status?: string;
    }) => ({
      items: engine
        .approvalList()
        .filter((a) => !query?.conversationId || a.conversationId === query.conversationId)
        .filter((a) => !query?.contentId || a.contentId === query.contentId)
        .filter((a) => !query?.status || query.status === "all" || a.status === query.status),
      nextCursor: null,
    }),
    "approvals.approve": (id: string, body?: { assetId?: string }) =>
      engine.decideApproval(id, { kind: "approve", assetId: body?.assetId ?? null }),
    "approvals.reject": (id: string) => engine.decideApproval(id, { kind: "reject" }),
    "approvals.regenerate": (id: string) => engine.decideApproval(id, { kind: "regenerate" }),
    "plans.list": () => ({ items: engine.current.plans, nextCursor: null }),
    "jobs.list": (query?: { contentId?: string; status?: string }) => ({
      items: engine
        .jobList()
        .filter((j) => !query?.contentId || j.contentId === query.contentId)
        .filter((j) => !query?.status || j.status === query.status)
        .reverse(),
      nextCursor: null,
    }),
    "jobs.get": (id: string) => engine.job(id),
    "jobs.retry": (id: string) => engine.retryJob(id),
    "jobs.cancel": (id: string) => engine.cancelJob(id),
    "estimates.generation": (query?: { count?: number }) => engine.estimate(query?.count ?? 1),
    "contents.list": () => ({ items: [], nextCursor: null }),
    "schedules.list": () => ({ items: [], nextCursor: null }),
    "contents.get": (id: string) => engine.content(id),
    "contents.versions.get": (id: string, version: number) => engine.version(id, version),
    "brands.mentionCandidates": (brandId: string) => ({
      items: brandId === engine.script.conversation.brandId ? engine.mentionCandidates() : [],
    }),
    "conversations.update": () => engine.current.conversation,
  };
}

/** Methods that answer synchronously (the stream); every other call returns a promise. */
const SYNC = new Set(["conversations.watch"]);

/**
 * A client shaped like `ApiClient` whose every method resolves locally. Unknown methods reject
 * with `DemoOfflineError`; `fetch` and WebSocket are never touched.
 */
export function createDemoClient(engine: DemoEngine): ApiClient {
  const table = handlers(engine);
  const make = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get(_target, key) {
        // Never a thenable, never a symbol-keyed member (React, react-query probe these).
        if (typeof key === "symbol" || key === "then" || key === "toJSON") return undefined;
        return make([...path, key]);
      },
      apply(_target, _this, args: unknown[]) {
        const name = path.join(".");
        const handler = table[name];
        if (SYNC.has(name)) return (handler as (...a: unknown[]) => unknown)(...args);
        if (!handler) {
          engine.misses.push(name);
          return Promise.reject(new DemoOfflineError(name));
        }
        try {
          return Promise.resolve((handler as (...a: unknown[]) => unknown)(...args));
        } catch (error) {
          return Promise.reject(error);
        }
      },
    });
  return make([]) as ApiClient;
}
