/**
 * Records paid AI calls for the spend view (roadmap 11, U8): each Gemini / OpenAI API call's
 * tokens and each ElevenLabs voice-over's characters, with the cost from the dated pricing tables
 * (`@studio/contract` ai-pricing.ts), go to `POST /api/worker/ai/usage`, batched and retried in the
 * background. A call is never slowed down or failed by the recording; at most `maxQueue` records
 * wait while the API is unreachable (older ones are dropped with a warning).
 *
 * The recorder also carries the budget (S7, `AiPolicy`): `assertBudget()` before a paid call, and
 * every recorded cost counts towards this month's spend at once.
 */
import {
  type AiUsageRecordInput,
  ANTHROPIC_PRICING_CHECKED_AT,
  type AnthropicUsageSample,
  anthropicCostUsd,
  ELEVENLABS_MUSIC_PRICING_CHECKED_AT,
  ELEVENLABS_PRICING_CHECKED_AT,
  elevenLabsCostUsd,
  elevenLabsMusicCostUsd,
  OPENAI_PRICING_CHECKED_AT,
  type OpenAiUsageSample,
  openAiCostUsd,
} from "@studio/contract";
import type { StudioApi } from "../api.ts";
import { type GeminiUsageSample, geminiCostUsd, PRICING_CHECKED_AT } from "../gemini/pricing.ts";
import type { Logger } from "../log.ts";
import type { AiPolicy, SpendContext } from "./policy.ts";

export interface AiUsageContext {
  /** chat | generate | brand | image | transcribe | reel | other */
  kind: string;
  jobId?: string | undefined;
  runId?: string | undefined;
}

export interface AiUsageRecorderOptions {
  api: Pick<StudioApi, "client">;
  logger: Logger;
  /** Wait this long to batch records (default 1.5 s). */
  flushDelayMs?: number;
  maxQueue?: number;
  now?: () => Date;
  /** Budget and limit preferences (S7); without it no budget is enforced. */
  policy?: AiPolicy;
  /** Lazy loader called once before a paid call if `!policy.isLoaded()`. */
  loadSettings?: () => Promise<void>;
}

const BATCH = 100;

export class AiUsageRecorder {
  private queue: AiUsageRecordInput[] = [];
  private inFlight: AiUsageRecordInput[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private flushing: Promise<void> | undefined;
  private syncChain: Promise<void> = Promise.resolve();
  private loadOncePromise: Promise<void> | undefined;
  private failures = 0;

  constructor(private readonly options: AiUsageRecorderOptions) {}

  /** Queue one Gemini call (cost from the pricing table; null when the model is not priced). */
  gemini(sample: GeminiUsageSample, context: AiUsageContext): void {
    const at = this.at();
    const cachedTokens = Math.min(sample.cachedTokens, sample.promptTokens);
    this.record({
      provider: "gemini",
      model: sample.model.replace(/^models\//, "").slice(0, 128) || "gemini",
      kind: context.kind,
      jobId: context.jobId ?? null,
      runId: context.runId ?? null,
      inputTokens: sample.promptTokens,
      outputTokens: sample.candidatesTokens,
      thoughtsTokens: sample.thoughtsTokens,
      cachedTokens,
      // A Batch API answer: half the table's price (`GEMINI_BATCH_PRICE_FACTOR`), marked.
      costUsd: geminiCostUsd(sample, at),
      pricingVersion: sample.batch ? `${PRICING_CHECKED_AT}+batch` : PRICING_CHECKED_AT,
      occurredAt: at.toISOString(),
    });
  }

  /** Queue one OpenAI Responses API request (U8). */
  openai(sample: OpenAiUsageSample, context: AiUsageContext): void {
    const at = this.at();
    this.record({
      provider: "openai",
      model: sample.model.slice(0, 128) || "openai",
      kind: context.kind,
      jobId: context.jobId ?? null,
      runId: context.runId ?? null,
      inputTokens: sample.inputTokens,
      outputTokens: sample.outputTokens,
      thoughtsTokens: sample.reasoningTokens ?? 0,
      cachedTokens: Math.min(sample.cachedTokens, sample.inputTokens),
      costUsd: openAiCostUsd(sample, at),
      pricingVersion: OPENAI_PRICING_CHECKED_AT,
      occurredAt: at.toISOString(),
    });
  }

  /**
   * Queue one Claude call made on the owner's Anthropic API key (`claudeAuth: api_key`), one
   * record per model. `inputTokens` is the whole prompt (cache reads and writes included),
   * `cachedTokens` the cache reads; the cost comes from the Anthropic table.
   */
  anthropic(sample: AnthropicUsageSample, context: AiUsageContext): void {
    const at = this.at();
    const input = Math.max(0, sample.inputTokens);
    const read = Math.max(0, sample.cacheReadTokens);
    const write = Math.max(0, sample.cacheWriteTokens);
    this.record({
      provider: "anthropic",
      model: sample.model.slice(0, 128) || "claude",
      kind: context.kind,
      jobId: context.jobId ?? null,
      runId: context.runId ?? null,
      inputTokens: input + read + write,
      outputTokens: Math.max(0, sample.outputTokens),
      cachedTokens: read,
      costUsd: anthropicCostUsd(sample, at),
      pricingVersion: ANTHROPIC_PRICING_CHECKED_AT,
      occurredAt: at.toISOString(),
    });
  }

  /** Queue one ElevenLabs voice-over (characters as `inputTokens`) (U8). */
  elevenLabs(input: { model: string; characters: number }, context: AiUsageContext): void {
    const at = this.at();
    this.record({
      provider: "elevenlabs",
      model: input.model.slice(0, 128) || "elevenlabs",
      kind: context.kind,
      jobId: context.jobId ?? null,
      runId: context.runId ?? null,
      inputTokens: Math.max(0, Math.round(input.characters)),
      outputTokens: 0,
      costUsd: elevenLabsCostUsd(input.model, input.characters, at),
      pricingVersion: ELEVENLABS_PRICING_CHECKED_AT,
      occurredAt: at.toISOString(),
    });
  }

  /** Queue one ElevenLabs Music track (generated seconds as `inputTokens`). */
  elevenLabsMusic(input: { model: string; seconds: number }, context: AiUsageContext): void {
    const at = this.at();
    const seconds = Math.max(0, Math.ceil(input.seconds));
    this.record({
      provider: "elevenlabs",
      model: input.model.slice(0, 128) || "music",
      kind: context.kind,
      jobId: context.jobId ?? null,
      runId: context.runId ?? null,
      inputTokens: seconds,
      outputTokens: 0,
      costUsd: elevenLabsMusicCostUsd(input.model, seconds, at),
      pricingVersion: ELEVENLABS_MUSIC_PRICING_CHECKED_AT,
      occurredAt: at.toISOString(),
    });
  }

  /**
   * Throws `BudgetExceededError` when "bütçe dolunca dur" stops paid calls (S7), or when the
   * call's brand (`context`: its job / run) reached its monthly cap.
   */
  assertBudget(context?: SpendContext): void {
    this.options.policy?.assertBudget(context);
  }

  /** An agent run of a brand's conversation: its paid calls count against the brand's cap. */
  trackRun(runId: string, brandId: string | null | undefined): void {
    this.options.policy?.trackRun(runId, brandId);
  }

  untrackRun(runId: string): void {
    this.options.policy?.untrackRun(runId);
  }

  /** Ensure AI settings/budget have been loaded at least once before a paid call. */
  async ensurePolicyLoaded(): Promise<void> {
    const { policy, loadSettings } = this.options;
    if (!policy || policy.isLoaded() || !loadSettings) return;
    this.loadOncePromise ??= (async () => {
      try {
        await loadSettings();
      } finally {
        this.loadOncePromise = undefined;
      }
    })();
    await this.loadOncePromise;
  }

  /** Ensure policy is loaded, check + reserve `estimatedUsd`, and return an idempotent `release()`. */
  async reserveBudget(estimatedUsd = 0, context?: SpendContext): Promise<() => void> {
    await this.ensurePolicyLoaded();
    return this.options.policy
      ? this.options.policy.reserveBudget(estimatedUsd, context)
      : () => {};
  }

  /** Serialize settings reads with `flush()` so `spentUsd + pendingCostUsd()` never double-counts. */
  syncSettings<T>(fn: () => Promise<T>): Promise<T> {
    return this.withSyncLock(fn);
  }

  private withSyncLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.syncChain;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.syncChain = prev.then(() => gate);
    return prev.then(async () => {
      try {
        return await fn();
      } finally {
        release();
      }
    });
  }

  /** Cost of the records not confirmed by the API yet (counted when the budget is read again). */
  pendingCostUsd(): number {
    let sum = 0;
    for (const r of this.inFlight) sum += r.costUsd ?? 0;
    for (const r of this.queue) sum += r.costUsd ?? 0;
    return sum;
  }

  record(entry: AiUsageRecordInput): void {
    this.options.policy?.addSpend(entry.costUsd, { jobId: entry.jobId, runId: entry.runId });
    this.queue.push(entry);
    const max = this.options.maxQueue ?? 1_000;
    if (this.inFlight.length + this.queue.length > max && this.queue.length > 0) {
      const dropped = Math.min(this.queue.length, this.inFlight.length + this.queue.length - max);
      this.queue.splice(0, dropped);
      this.options.logger.warn(`ai usage: API unreachable, dropped ${dropped} old record(s)`);
    }
    this.schedule(this.options.flushDelayMs ?? 1_500);
  }

  pending(): number {
    return this.inFlight.length + this.queue.length;
  }

  /** Send everything queued now (one request per 100 records), serialized with `syncSettings`. */
  flush(): Promise<void> {
    this.flushing ??= this.withSyncLock(async () => {
      try {
        while (this.queue.length > 0) {
          this.inFlight = this.queue.splice(0, BATCH);
          await this.options.api.client.workerAi.reportUsage({ records: this.inFlight });
          this.inFlight = [];
          this.failures = 0;
        }
      } catch (error) {
        if (this.inFlight.length > 0) {
          this.queue.unshift(...this.inFlight);
          this.inFlight = [];
          const max = this.options.maxQueue ?? 1_000;
          if (this.queue.length > max) {
            this.queue.splice(0, this.queue.length - max);
          }
        }
        this.failures++;
        if (this.failures === 1 || this.failures % 10 === 0) {
          this.options.logger.warn(
            `ai usage: could not report ${this.queue.length} record(s): ${(error as Error).message}`,
          );
        }
        // Retry later, backing off up to a minute.
        this.schedule(Math.min(60_000, 2_000 * 2 ** Math.min(this.failures, 5)));
      }
    }).finally(() => {
      this.flushing = undefined;
    });
    return this.flushing;
  }

  async stop(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.pending() > 0) await this.flush().catch(() => undefined);
  }

  private at(): Date {
    return (this.options.now ?? (() => new Date()))();
  }

  private schedule(delayMs: number): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, delayMs);
    this.timer.unref?.();
  }
}

/**
 * A Gemini usage callback for one job (no-op without a recorder). It carries the budget check
 * (`assertBudget`), which the Gemini callers run before each paid request.
 */
export type GeminiUsageSink = ((sample: GeminiUsageSample) => void) & {
  assertBudget?: () => void;
  reserveBudget?: (estimatedUsd?: number) => Promise<() => void>;
};

export function geminiUsageSink(
  recorder: AiUsageRecorder | undefined,
  context: AiUsageContext,
): GeminiUsageSink | undefined {
  if (!recorder) return undefined;
  const sink: GeminiUsageSink = (sample) => recorder.gemini(sample, context);
  sink.assertBudget = () => recorder.assertBudget(context);
  sink.reserveBudget = (estimatedUsd) => recorder.reserveBudget(estimatedUsd, context);
  return sink;
}

/** Run a sink's budget check, if it has one (before a paid request). */
export function assertSinkBudget(sink: unknown): void {
  const check = (sink as GeminiUsageSink | undefined)?.assertBudget;
  if (typeof check === "function") check();
}

/** Ensure policy is loaded and reserve budget on a sink (falls back to sync `assertSinkBudget`). */
export async function reserveSinkBudget(sink: unknown, estimatedUsd = 0): Promise<() => void> {
  const reserve = (sink as GeminiUsageSink | undefined)?.reserveBudget;
  if (typeof reserve === "function") return reserve(estimatedUsd);
  assertSinkBudget(sink);
  return () => {};
}
