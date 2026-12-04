import type { ChangeTopic, WorkerNotifyTopic } from "@studio/contract";
import type { MiddlewareHandler } from "hono";
import { createDb } from "../db/client.ts";
import { kickPublisher } from "../publisher/kick.ts";
import { isCloud } from "./mode.ts";
import { cancelCloudOrdersNow, loadPublishingSettings } from "./publishing.ts";
import type { AppEnv } from "./router.ts";

/*
 * Change announcements: instead of every client and worker polling the API every few seconds,
 * the routes that change something tell the Hub, which pushes a data-less nudge on the sockets
 * that are open anyway (job stream: `studio.changed`; worker socket: `hub.notify`). Receivers
 * refetch then, and still poll rarely as a safety net, so a lost nudge only delays an update.
 *
 * One Hub RPC per change (never per read), and never fatal: a route that changed something
 * answers even when the Hub cannot be told.
 */

export interface ChangeAnnouncement {
  /** Job-stream clients (the apps): what to refetch. */
  clients?: readonly ChangeTopic[];
  /** Workers that announced `hello.notify`: what to look at again. */
  workers?: readonly WorkerNotifyTopic[];
  /** Only clients watching this brand (or everything) are told; none: every client. */
  brandId?: string | null;
  /**
   * Cloud mode: tell the Mac's mirror stream (`studio.changed` `mirror`, lib/mirror) that its
   * change feed has news. Unset: on when `clients` names something the feed carries (schedules,
   * customer shares and notes, customer conversations); `false`: never (the mirror's own writes).
   */
  mirror?: boolean;
}

type HubEnv = { HUB: Env["HUB"]; STUDIO_MODE?: string | undefined };

/** `studio.changed` topics whose changes the mirror's change feed carries. */
const MIRRORED_TOPICS = new Set<string>(["schedules", "client-shares", "conversations"]);

export async function announceChange(env: HubEnv, change: ChangeAnnouncement): Promise<void> {
  const mirror =
    isCloud(env) &&
    (change.mirror ?? (change.clients ?? []).some((topic) => MIRRORED_TOPICS.has(topic)));
  if (!change.clients?.length && !change.workers?.length && !mirror) return;
  try {
    await env.HUB.getByName("main").notifyChange({
      ...(change.clients ? { clients: [...change.clients] } : {}),
      ...(change.workers ? { workers: [...change.workers] } : {}),
      ...(change.brandId ? { brandId: change.brandId } : {}),
      ...(mirror ? { mirror: true } : {}),
    });
  } catch (error) {
    console.warn(`api: could not announce a change (${describe(change)})`, error);
  }
}

function describe(change: ChangeAnnouncement): string {
  return [...(change.clients ?? []), ...(change.workers ?? []).map((t) => `worker:${t}`)].join(",");
}

/** A schedule was created, moved, cancelled or asked to publish now: the worker looks now. */
export function scheduleChange(brandId?: string | null): ChangeAnnouncement {
  return { clients: ["schedules"], workers: ["schedules"], ...(brandId ? { brandId } : {}) };
}

/** A post's customer share changed (sent, withdrawn, decided, a note, a verbal approval). */
export function clientShareChange(brandId?: string | null): ChangeAnnouncement {
  return { clients: ["client-shares"], ...(brandId ? { brandId } : {}) };
}

/** Paths that announce their own changes (or never ask for a sync), skipped by the nudge below. */
const SELF_ANNOUNCING = [
  /^\/api\/schedules(\/|$)/,
  /^\/api\/publishing(\/|$)/,
  /^\/api\/host(\/|$)/,
];

/**
 * Many writes ask the worker for an immediate cloud sync with `requestSyncStatement` inside their
 * batch (a post edited or trashed cancels its pending schedules, an account reconnected must push
 * its orders again with the new token, publish details changed …): the worker used to notice by
 * reading the config every 5 s. Now, after any write by someone other than a worker, the sync
 * request time is read once (one row) and, when this request set it, the worker is told at once.
 * Catches every such write, present and future, without each route remembering to announce.
 */
export const nudgeOnSyncRequest: MiddlewareHandler<AppEnv> = async (c, next) => {
  const method = c.req.method;
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return next();
  if (c.req.header("Upgrade")?.toLowerCase() === "websocket") return next();
  const started = Date.now();
  await next();
  const principal = c.get("principal");
  if (!principal || principal.kind === "worker" || principal.kind === "mirror") return;
  const selfAnnouncing = SELF_ANNOUNCING.some((re) => re.test(c.req.path));
  // Cloud mode reads the request on the schedule routes too: a cancel there must reach the cloud
  // publisher even with no worker connected (below).
  const cloud = isCloud(c.env);
  if (selfAnnouncing && !cloud) return;
  try {
    const db = createDb(c.env.DB);
    const row = await loadPublishingSettings(db);
    const at = row?.syncRequestedAt?.getTime();
    if (at === undefined || at < started) return;
    if (!selfAnnouncing) {
      await announceChange(c.env, { clients: ["schedules"], workers: ["schedules"] });
    }
    // Something was cancelled (or must be pushed again): the API itself cancels at the cloud
    // publisher what was cancelled here — the Mac may be off (lib/publishing.ts).
    if (cloud && row?.cloudUrl) {
      const cancelling = cancelCloudOrdersNow(c.env, db);
      try {
        c.executionCtx.waitUntil(cancelling);
      } catch {
        await cancelling;
      }
    }
    // The API publishes itself: its alarm follows the change (a post edited or trashed, an
    // approval revoked, an account reconnected …). The schedule routes wake it themselves.
    if (cloud && !selfAnnouncing) await kickPublisher(c.env);
  } catch (error) {
    console.warn("api: could not check for a sync request", error);
  }
};

/**
 * After a successful write (2xx, not by a worker) on the paths it is mounted on, tell the
 * job-stream clients that `clients` changed (every client: these writes carry no brand here).
 */
export function announceWrites(clients: readonly ChangeTopic[]): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    await next();
    const method = c.req.method;
    if (method === "GET" || method === "HEAD" || method === "OPTIONS") return;
    if (c.res.status < 200 || c.res.status >= 300) return;
    if (c.get("principal")?.kind === "worker") return;
    await announceChange(c.env, { clients });
  };
}
