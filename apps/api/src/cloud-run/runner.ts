import { DurableObject } from "cloudflare:workers";
import type { Job } from "@studio/contract";
import { CLOUD_RUNNER_NAME, type CloudJobResult } from "../hub.ts";
import { hubStub } from "../routes/jobs.ts";
import { inProcessClient, inProcessFetch } from "./api-client.ts";
import { runCloudChatTurn } from "./chat.ts";
import { OwnerFacingError, RetryableError } from "./gemini.ts";
import { runCloudPost } from "./post.ts";
import { BrowserQuota, BrowserRunRenderer, browserBinding, type SlideRenderer } from "./render.ts";
import { type CloudJobDeps, type CloudJobOutput, JobStopped } from "./types.ts";

/*
 * The API's own runner (cloud mode, 2026-12-04): does the jobs no connected worker can take and
 * that need nothing but HTTP (cloud-run/eligibility.ts), so posts get made while the Mac is off
 * without the paid container.
 *
 * - ONE instance (`idFromName("cloud")`), ONE job at a time: Browser Run never runs two browsers,
 *   Gemini sees one caller.
 * - Woken by the Hub (`poke`, when `markWaiting` finds work for it): the alarm fires at once and
 *   asks the Hub for jobs (`cloudTake`) until there are none. Nothing runs on an idle day: no
 *   cron, no polling, no open socket (Durable Object duration only while a job runs).
 * - Leases like any worker: a heartbeat every 20 s (`cloudTouch`) renews it and brings the owner's
 *   cancel; a runner that dies loses the job when the lease runs out and the Hub requeues it.
 * - An alarm stops taking new jobs after 10 minutes and sets the next alarm (the 15-minute alarm
 *   limit); the Gemini calls themselves are network waits (no CPU time).
 */

const HEARTBEAT_MS = 20_000;
const ROUND_MS = 10 * 60_000;

/** Test seam: replaces Gemini (and anything else outbound). */
export interface CloudRunnerOverrides {
  fetch?: typeof fetch;
  renderer?: SlideRenderer | null;
  sleep?: (ms: number) => Promise<void>;
}

export class CloudRunner extends DurableObject<Env> {
  /** Set by tests (`runInDurableObject`) only. */
  overrides: CloudRunnerOverrides = {};

  /** The Hub found work for the runner: run it now (one alarm at a time). */
  async poke(): Promise<void> {
    const at = await this.ctx.storage.getAlarm();
    if (at === null || at > Date.now() + 1_000) await this.ctx.storage.setAlarm(Date.now());
  }

  override async alarm(): Promise<void> {
    const started = Date.now();
    const hub = hubStub(this.env);
    while (Date.now() - started < ROUND_MS) {
      const next = (await hub.cloudTake()) as { job: Job; attempt: number } | null;
      if (!next) return;
      await this.runOne(next.job, next.attempt);
    }
    await this.ctx.storage.setAlarm(Date.now() + 1_000);
  }

  private renderer(): SlideRenderer | null {
    if (this.overrides.renderer !== undefined) return this.overrides.renderer;
    const browser = browserBinding(this.env);
    return browser ? new BrowserRunRenderer(browser, new BrowserQuota(this.ctx.storage)) : null;
  }

  /** Run one job and report its result to the Hub. Never throws. */
  async runOne(job: Job, attempt: number): Promise<CloudJobResult> {
    const hub = hubStub(this.env);
    const controller = new AbortController();
    let stopped: JobStopped | null = null;
    const check = (result: { held: boolean; cancel: boolean }) => {
      if (!result.held || result.cancel) {
        stopped ??= new JobStopped(result.cancel);
        controller.abort(stopped);
      }
    };
    const timer = setInterval(() => {
      hub
        .cloudTouch(job.id)
        .then(check)
        .catch((error: unknown) => console.warn("cloud-run: heartbeat failed", error));
    }, HEARTBEAT_MS);
    const apiFetch = inProcessFetch(this.env, (p) => this.ctx.waitUntil(p));
    const deps: CloudJobDeps = {
      job,
      attempt,
      client: inProcessClient(apiFetch),
      apiFetch,
      fetch: this.overrides.fetch ?? globalThis.fetch.bind(globalThis),
      renderer: this.renderer(),
      signal: controller.signal,
      ...(this.overrides.sleep ? { sleep: this.overrides.sleep } : {}),
      touch: async (progress) => {
        if (stopped) throw stopped;
        check(await hub.cloudTouch(job.id, progress));
        if (stopped) throw stopped;
      },
      notice: async (conversationId, text) => {
        try {
          await hub.chat({ kind: "postNotice", conversationId, text });
        } catch (error) {
          console.warn("cloud-run: notice failed", error);
        }
      },
    };
    let result: CloudJobResult;
    try {
      const output = await runJob(deps);
      result = { jobId: job.id, status: "succeeded", output };
    } catch (raw) {
      const error = stopped ?? raw;
      if (error instanceof JobStopped) {
        // Lost (not ours any more): nothing to report. Cancelled: confirm it.
        result = { jobId: job.id, status: "cancelled", error: "cancelled by the owner" };
        if (!error.cancelled) {
          clearInterval(timer);
          return { jobId: job.id, status: "failed", error: error.message };
        }
      } else {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`cloud-run: job ${job.id} (${job.type}) failed: ${message}`);
        result = {
          jobId: job.id,
          status: "failed",
          error: message.slice(0, 2_000),
          retryable: !(error instanceof OwnerFacingError) && isRetryable(error),
        };
      }
    } finally {
      clearInterval(timer);
    }
    await hub
      .cloudFinish(result)
      .catch((error: unknown) => console.error("cloud-run: could not report a result", error));
    return result;
  }
}

function isRetryable(error: unknown): boolean {
  if (error instanceof RetryableError) return true;
  const status = (error as { status?: unknown }).status;
  return typeof status === "number" && (status >= 500 || status === 429);
}

/** The handler of a job type (the types `cloudApiVerdict` lets through). */
export async function runJob(deps: CloudJobDeps): Promise<CloudJobOutput> {
  switch (deps.job.type) {
    case "chat.turn":
      return runCloudChatTurn(deps);
    case "content.generate":
      return runCloudPost(deps);
    default:
      throw new OwnerFacingError(`Bulut bu iş türünü yapmıyor: ${deps.job.type}`);
  }
}

export { CLOUD_RUNNER_NAME };
