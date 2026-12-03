/**
 * Publisher Durable Object (cloud mode, `STUDIO_DIRECT_PUBLISH=1`): the API's own scheduled
 * publishing, one instance ("main").
 *
 * Its only job is time: one alarm, always at the next thing to do (a schedule's time, the next
 * step of a publish that waits for Meta, a retry, a cloud check), never a periodic poll, so an
 * idle day costs no request. The work is `runPublishRound` (driver.ts) against D1, which stays the
 * source of truth; nothing about a publish lives in this object's storage. Rounds never overlap
 * here (one shared run), and every transition in D1 is a compare-and-set, so even a second run
 * elsewhere could not publish a schedule twice.
 *
 * `kick()` is what the routes call after a change: it only brings the alarm forward (never later:
 * a running round sets the exact next time when it ends), so the caller's request never waits for
 * a publish.
 */

import { DurableObject } from "cloudflare:workers";
import { createPublisher, systemClock } from "@studio/publishers";
import { createDb } from "../db/client.ts";
import { newId } from "../lib/ids.ts";
import { nextWakeAt, type PublisherDeps, runPublishRound } from "./driver.ts";

/** If a round dies in the middle, the alarm fires again this soon. */
const WATCHDOG_MS = 60_000;
/** After a round that failed outright (D1 unreachable …), try again this soon. */
const FAILED_ROUND_RETRY_MS = 60_000;

export class Publisher extends DurableObject<Env> {
  /** Replaced in tests (fake Graph / LinkedIn, fake clock). Not reachable over RPC. */
  deps: PublisherDeps | undefined;
  private running: Promise<void> | null = null;
  /** `kick` came while a round ran. */
  private changed = false;

  private getDeps(): PublisherDeps {
    if (this.deps) return this.deps;
    const graph = this.env.META_GRAPH_BASE_URL?.trim().replace(/\/+$/, "");
    const linkedin = this.env.LINKEDIN_API_BASE_URL?.trim().replace(/\/+$/, "");
    this.deps = {
      clock: systemClock,
      fetch: globalThis.fetch.bind(globalThis),
      publisher: createPublisher({
        ...(this.env.META_APP_SECRET ? { appSecret: this.env.META_APP_SECRET } : {}),
        ...(graph ? { hosts: { graph, graphVideo: graph, rupload: graph } } : {}),
        ...(linkedin ? { linkedinBaseUrl: linkedin } : {}),
        // Graph client events are already redacted (method, path ids, status).
        logger: (e) => {
          if (e.level !== "debug") console.log(JSON.stringify({ src: "graph", ...e }));
        },
      }),
    };
    return this.deps;
  }

  override async alarm(): Promise<void> {
    await this.run();
  }

  /**
   * A schedule changed: make sure the alarm fires no later than the next thing to do. Cheap (a few
   * D1 reads); publishing itself happens in the alarm.
   */
  async kick(): Promise<void> {
    // A round is running: it plans once more before it sets its alarm (nothing is missed).
    if (this.running) {
      this.changed = true;
      return;
    }
    const deps = this.getDeps();
    const now = deps.clock.now();
    const next = await nextWakeAt(this.env, createDb(this.env.DB), now);
    if (next === null) return;
    const current = await this.ctx.storage.getAlarm();
    if (current === null || next < current) await this.ctx.storage.setAlarm(next);
  }

  /** One round now (tests; the alarm otherwise). Shares a round already running. */
  runNow(): Promise<void> {
    return this.run();
  }

  /** The alarm currently set (tests and diagnostics). */
  async alarmAt(): Promise<number | null> {
    return this.ctx.storage.getAlarm();
  }

  private run(): Promise<void> {
    this.running ??= this.round().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async round(): Promise<void> {
    const deps = this.getDeps();
    await this.ctx.storage.setAlarm(deps.clock.now() + WATCHDOG_MS);
    try {
      this.changed = false;
      let { nextAt } = await runPublishRound(this.env, deps, newId());
      // A change came in while this round ran (`kick`): plan again, so the alarm set below
      // cannot be later than what it needs.
      while (this.changed) {
        this.changed = false;
        const again = await nextWakeAt(this.env, createDb(this.env.DB), deps.clock.now());
        if (again !== null) nextAt = nextAt === null ? again : Math.min(nextAt, again);
      }
      if (nextAt === null) await this.ctx.storage.deleteAlarm();
      else await this.ctx.storage.setAlarm(nextAt);
    } catch (error) {
      console.error("publisher: round failed", error);
      await this.ctx.storage.setAlarm(deps.clock.now() + FAILED_ROUND_RETRY_MS);
    }
  }
}
