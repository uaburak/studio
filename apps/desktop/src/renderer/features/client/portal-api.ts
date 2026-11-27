// The customer surface's calls (packages/contract client-portal.ts, client-chat.ts): only
// `/api/client/*` and the account's own `/api/auth/*`. The contract's client has no methods for
// them yet, so this small one validates every answer with the contract's schemas the same way
// (an answer that does not match fails loudly). Requests go to the page's own origin; in cloud
// mode the main process adds the session (lib/api.ts, main/protocol.ts).
import {
  ApiError,
  AuthMe,
  type ClientApprove,
  ClientBrandList,
  ClientCalendar,
  type ClientCalendarQuery,
  ClientContent,
  ClientContentList,
  type ClientContentListQuery,
  ClientConversation,
  type ClientConversationCreate,
  ClientConversationList,
  type ClientFeedbackCreate,
  ClientFeedbackList,
  type ClientMessageCreate,
  ClientMessageList,
  ClientMessageResult,
  type PasswordChange,
} from "@studio/contract";

type Query = Record<string, string | number | boolean | undefined | null>;

interface Schema<T> {
  safeParse(data: unknown): { success: true; data: T } | { success: false };
}

export interface ClientPortalApi {
  me(): Promise<AuthMe>;
  brands(): Promise<ClientBrandList>;
  contents(query?: ClientContentListQuery): Promise<ClientContentList>;
  content(id: string): Promise<ClientContent>;
  feedback(id: string): Promise<ClientFeedbackList>;
  /** The post, approved. */
  approve(id: string, input: ClientApprove): Promise<ClientContent>;
  /** The post, with the change request recorded. */
  requestChanges(id: string, input: ClientFeedbackCreate): Promise<ClientContent>;
  /** The thread with the new note. */
  comment(id: string, input: ClientFeedbackCreate): Promise<ClientFeedbackList>;
  calendar(query?: ClientCalendarQuery): Promise<ClientCalendar>;
  conversations: {
    list(query?: { brandId?: string; limit?: number }): Promise<ClientConversationList>;
    create(input: ClientConversationCreate): Promise<ClientConversation>;
    get(id: string): Promise<ClientConversation>;
    messages(id: string, query?: { limit?: number; cursor?: string }): Promise<ClientMessageList>;
    send(id: string, input: ClientMessageCreate): Promise<ClientMessageResult>;
    /** `GET /api/client/conversations/{id}/stream?after=` (a WebSocket path, same origin). */
    streamPath(id: string, after?: number): string;
  };
  changePassword(input: PasswordChange): Promise<void>;
}

const enc = encodeURIComponent;

export function createClientPortalApi(
  doFetch: typeof fetch = (input, init) => globalThis.fetch(input, init),
): ClientPortalApi {
  function url(path: string, query?: Query): string {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined && value !== null) params.set(key, String(value));
    }
    const qs = params.toString();
    return `${path}${qs ? `?${qs}` : ""}`;
  }

  async function send(
    path: string,
    opts: { method?: string; query?: Query; json?: unknown } = {},
  ): Promise<Response> {
    const headers = new Headers({ accept: "application/json" });
    let body: string | undefined;
    if (opts.json !== undefined) {
      headers.set("content-type", "application/json");
      body = JSON.stringify(opts.json);
    }
    const res = await doFetch(url(path, opts.query), {
      method: opts.method ?? "GET",
      headers,
      ...(body !== undefined ? { body } : {}),
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => null)) as {
        error?: { code?: string; message?: string };
      } | null;
      const error = data?.error;
      throw new ApiError(
        error?.message ? `${path}: ${error.message}` : `${path} returned HTTP ${res.status}`,
        res.status,
        error?.code as ApiError["code"],
      );
    }
    return res;
  }

  async function call<T>(
    schema: Schema<T>,
    path: string,
    opts?: { method?: string; query?: Query; json?: unknown },
  ): Promise<T> {
    const res = await send(path, opts);
    const parsed = schema.safeParse(await res.json());
    if (!parsed.success) {
      throw new ApiError(`${path} response does not match the contract`, res.status);
    }
    return parsed.data;
  }

  const q = (query: object | undefined) => query as Query | undefined;

  return {
    me: () => call(AuthMe, "/api/auth/me"),
    brands: () => call(ClientBrandList, "/api/client/brands"),
    contents: (query) => call(ClientContentList, "/api/client/contents", { query: q(query) }),
    content: (id) => call(ClientContent, `/api/client/contents/${enc(id)}`),
    feedback: (id) => call(ClientFeedbackList, `/api/client/contents/${enc(id)}/feedback`),
    approve: (id, input) =>
      call(ClientContent, `/api/client/contents/${enc(id)}/approve`, {
        method: "POST",
        json: input,
      }),
    requestChanges: (id, input) =>
      call(ClientContent, `/api/client/contents/${enc(id)}/request-changes`, {
        method: "POST",
        json: input,
      }),
    comment: (id, input) =>
      call(ClientFeedbackList, `/api/client/contents/${enc(id)}/comments`, {
        method: "POST",
        json: input,
      }),
    calendar: (query) => call(ClientCalendar, "/api/client/calendar", { query: q(query) }),
    conversations: {
      list: (query) =>
        call(ClientConversationList, "/api/client/conversations", { query: q(query) }),
      create: (input) =>
        call(ClientConversation, "/api/client/conversations", { method: "POST", json: input }),
      get: (id) => call(ClientConversation, `/api/client/conversations/${enc(id)}`),
      messages: (id, query) =>
        call(ClientMessageList, `/api/client/conversations/${enc(id)}/messages`, {
          query: q(query),
        }),
      send: (id, input) =>
        call(ClientMessageResult, `/api/client/conversations/${enc(id)}/messages`, {
          method: "POST",
          json: input,
        }),
      streamPath: (id, after) =>
        url(`/api/client/conversations/${enc(id)}/stream`, after ? { after } : undefined),
    },
    changePassword: async (input) => {
      await send("/api/auth/password", { method: "POST", json: input });
    },
  };
}
