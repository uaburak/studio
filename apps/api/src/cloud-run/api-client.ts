import { type ApiClient, createApiClient } from "@studio/contract";
import { app } from "../app.ts";
import { CLOUD_RUNNER_PROPS } from "../middleware/access.ts";

/** Base URL of in-process calls (never resolved: the request goes straight to `app.fetch`). */
export const INTERNAL_BASE = "https://studio.internal";

/**
 * This API called in-process as a worker: the same routes, validation and side effects the Mac's
 * worker gets over HTTP (`/api/worker/runs/…`, `/api/contents/…`, `/api/jobs`), authenticated by
 * the execution context's `props` (middleware/access.ts `viaCloudRunner`), never by a token.
 */
export function inProcessFetch(env: Env, waitUntil: (p: Promise<unknown>) => void): typeof fetch {
  const ctx = {
    waitUntil,
    passThroughOnException() {},
    props: CLOUD_RUNNER_PROPS,
  } as unknown as ExecutionContext;
  return (async (input: RequestInfo | URL, init?: RequestInit) =>
    app.fetch(new Request(input, init), env, ctx)) as typeof fetch;
}

export function inProcessClient(apiFetch: typeof fetch): ApiClient {
  return createApiClient({ baseUrl: INTERNAL_BASE, fetch: apiFetch });
}
