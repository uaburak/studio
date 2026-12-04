import type { ApiClient, Job } from "@studio/contract";
import type { SlideRenderer } from "./render.ts";

/** The owner cancelled the job, or the runner no longer holds it (its lease ran out). */
export class JobStopped extends Error {
  override name = "JobStopped";
  constructor(readonly cancelled: boolean) {
    super(cancelled ? "cancelled by the owner" : "the job is no longer held by the cloud runner");
  }
}

/** What a cloud job handler gets (src/cloud-run/runner.ts builds it). */
export interface CloudJobDeps {
  job: Job;
  attempt: number;
  /** This API, called in-process as a worker (cloud-run/api-client.ts). */
  client: ApiClient;
  /** The same in-process API as raw requests (asset bytes: `/api/assets/{id}/content`). */
  apiFetch: typeof fetch;
  /** Outbound requests (Gemini). */
  fetch: typeof fetch;
  /**
   * Renew the lease, report progress; throws `JobStopped` when the owner cancelled the job or
   * the runner lost it. Call it between steps (at least every 30 s).
   */
  touch(progress?: { value: number; message?: string | null }): Promise<void>;
  /** Post a standalone notice into a conversation (never throws). */
  notice(conversationId: string, text: string): Promise<void>;
  /** Cloudflare Browser Rendering within its free monthly hours; null: renders wait for the Mac. */
  renderer: SlideRenderer | null;
  signal: AbortSignal;
  /** Between Gemini retries (tests: none). */
  sleep?: (ms: number) => Promise<void>;
}

export type CloudJobOutput = Record<string, unknown>;
