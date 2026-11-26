import type { MiddlewareHandler } from "hono";
import type { AppEnv } from "../lib/router.ts";
import { authenticateWorkerRequest } from "../lib/worker-tokens.ts";

/**
 * Guards the worker-facing turn API (`/api/worker/*`) with the same check as the worker WebSocket
 * (`/api/hub`): a worker's own token (`swt_…`) or, in local mode only, the shared `WORKER_TOKEN`
 * (constant-time, hub/auth.ts). Answers like that route: 503 when local mode has no secret
 * configured, 401 with `WWW-Authenticate: Bearer` otherwise (plain text: the contract has no
 * `unauthorized` error code yet).
 */
export const requireWorkerToken: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (c.get("principal")?.kind === "worker") {
    await next();
    return;
  }
  const auth = await authenticateWorkerRequest(c.env, c.req.header("Authorization"));
  if (auth.result === "not_configured") {
    console.error("api: WORKER_TOKEN is not set; refusing worker requests");
    return c.text("worker authentication is not configured", 503);
  }
  if (auth.result === "denied") {
    return c.text("invalid or missing worker token", 401, { "WWW-Authenticate": "Bearer" });
  }
  await next();
};
