import { DurableObject } from "cloudflare:workers";
import { CloudWorkerHostCore, hostSettings } from "./host.ts";

/**
 * Studio cloud worker host (Aşama 4): a Worker with one Durable Object that owns the cloud worker
 * container (the Linux image of apps/worker, `apps/worker/Dockerfile.cloud`).
 *
 * Nothing here runs on a schedule and nothing is public (`workers_dev: false`, no route): the only
 * caller is the Studio API's Hub, through the `CLOUD_WORKER` service binding, when a queued job
 * needs the cloud worker (apps/api/src/hub/cloud-wake.ts). An idle day therefore costs no request.
 *
 * - `POST /wake` → start the container (or keep it alive); JSON `WakeOutcome`.
 * - `GET /status` → `HostStatus` (for `wrangler tail` / a manual check through the binding).
 */
export class CloudWorkerHost extends DurableObject<Env> {
  private readonly core: CloudWorkerHostCore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const container = ctx.container;
    if (!container) throw new Error("CloudWorkerHost needs a container (wrangler.jsonc)");
    const settings = hostSettings(env);
    this.core = new CloudWorkerHostCore(container, ctx.storage, settings);
    // The inactivity timeout is lost when this object restarts (a deploy, or coming back into
    // memory for a wake / an alarm): set it again for a container that is still running, before
    // any event is handled (Cloudflare's documented pattern; without a timeout the runtime stops
    // the container shortly after this object goes idle). Never reject: a rejection inside
    // blockConcurrencyWhile would reset the object.
    if (container.running) {
      void ctx.blockConcurrencyWhile(() => this.core.restore().catch(() => undefined));
    }
  }

  async wake(reason: string) {
    const outcome = await this.core.wake(reason);
    console.log(`cloud worker wake (${reason}): ${JSON.stringify(outcome)}`);
    return outcome;
  }

  async status() {
    return this.core.status();
  }

  override async alarm(): Promise<void> {
    const outcome = await this.core.alarm();
    if (outcome) console.log(`cloud worker re-check: ${JSON.stringify(outcome)}`);
  }
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    const host = env.HOST.getByName("main");
    if (request.method === "POST" && url.pathname === "/wake") {
      let reason = "unknown";
      try {
        const body = (await request.json()) as { reason?: unknown };
        if (typeof body.reason === "string") reason = body.reason;
      } catch {
        // no body: fine
      }
      const outcome = await host.wake(reason);
      return json(outcome, outcome.action === "misconfigured" ? 500 : 202);
    }
    if (request.method === "GET" && url.pathname === "/status") {
      return json(await host.status());
    }
    return json({ error: "not found" }, 404);
  },
} satisfies ExportedHandler<Env>;
