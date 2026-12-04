import type { ApiClient, Job } from "@studio/contract";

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
  /**
   * The same API naming a chat run (`X-Studio-Run`): Admin turns get their brand scope, customer
   * turns only their own turn API. Absent in tests that build deps by hand (then `client`).
   */
  forRun?(runId: string): ApiClient;
  /** Outbound requests (Gemini). */
  fetch: typeof fetch;
  /**
   * Renew the lease, report progress; throws `JobStopped` when the owner cancelled the job or
   * the runner lost it. Call it between steps (at least every 30 s).
   */
  touch(progress?: { value: number; message?: string | null }): Promise<void>;
  /** Post a standalone notice into a conversation (never throws). */
  notice(conversationId: string, text: string): Promise<void>;
  signal: AbortSignal;
  /** Between Gemini retries (tests: none). */
  sleep?: (ms: number) => Promise<void>;
}

export type CloudJobOutput = Record<string, unknown>;
