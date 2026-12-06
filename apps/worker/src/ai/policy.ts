/**
 * The owner's AI preferences as the worker enforces them (S7, Ayarlar → Yapay zekâ):
 * - what a Claude call does at the usage limit (`ask` / `gemini` / `wait`) and the owner's answer
 *   for the current window (`limitChoice`);
 * - the monthly budget of the paid calls (Gemini, OpenAI, ElevenLabs): with "bütçe dolunca dur"
 *   every paid call checks it first and is refused once the month's spend reached it
 *   (`assertBudget`). The spend is the API's figure when last read plus what this worker recorded
 *   since, so the stop does not wait for the next read.
 * - how Claude Code signs in (`claudeAuth`: the subscription, or the owner's Anthropic API key);
 * Read from `GET /api/worker/ai/settings` at start, every few minutes and on `ai.credentials`
 * (`AgentRuntime.refreshAiSettings`).
 */
import {
  type ClaudeAuthMode,
  type ClaudeLimitChoice,
  type ClaudeLimitMode,
  DEFAULT_CLAUDE_AUTH_MODE,
  DEFAULT_CLAUDE_LIMIT_MODE,
  type WorkerAiSettings,
} from "@studio/contract";
import type { LimitChoice } from "../claude/gate.ts";
import type { Logger } from "../log.ts";
import { silentLogger } from "../log.ts";

/** A paid call refused because the month's budget is used up ("bütçe dolunca dur"). */
export class BudgetExceededError extends Error {
  override name = "BudgetExceededError";
  constructor(
    readonly spentUsd: number,
    readonly budgetUsd: number,
  ) {
    super(
      `Aylık yapay zekâ bütçesi doldu (${formatUsd(spentUsd)} / ${formatUsd(budgetUsd)}); ücretli çağrı yapılmadı. Ayarlar → Yapay zekâ → Kullanım'dan bütçeyi artırabilir ya da "Bütçe dolunca dur"u kapatabilirsiniz.`,
    );
  }
}

/**
 * A paid call refused because its brand's monthly cap is reached (contract ai.ts BRAND CAP; the
 * owner sets it per brand). A `BudgetExceededError`, so callers treat it like the overall budget.
 */
export class BrandBudgetExceededError extends BudgetExceededError {
  override name = "BrandBudgetExceededError";
  constructor(
    readonly brandId: string,
    spentUsd: number,
    budgetUsd: number,
  ) {
    super(spentUsd, budgetUsd);
    this.message = `Bu markanın aylık yapay zekâ harcama tavanı doldu (${formatUsd(spentUsd)} / ${formatUsd(budgetUsd)}); ücretli çağrı yapılmadı. Tavanı süper admin (sahip) yükseltebilir ya da ay başında yeniden açılır.`;
  }
}

/** Which job or agent run a paid call belongs to (its brand's cap applies). */
export interface SpendContext {
  jobId?: string | null | undefined;
  runId?: string | null | undefined;
}

export function isBudgetExceeded(error: unknown): error is BudgetExceededError {
  return error instanceof BudgetExceededError;
}

function formatUsd(value: number): string {
  return `${value.toFixed(2).replace(".", ",")} $`;
}

export interface AiPolicyOptions {
  logger?: Logger;
  now?: () => Date;
}

export class AiPolicy {
  private mode: ClaudeLimitMode = DEFAULT_CLAUDE_LIMIT_MODE;
  /** How Claude Code signs in; the subscription until the API says otherwise. */
  private auth: ClaudeAuthMode = DEFAULT_CLAUDE_AUTH_MODE;
  private decision: { choice: ClaudeLimitChoice; until: number } | null = null;
  private monthlyUsd: number | null = null;
  private stopAtBudget = false;
  /** N12: describe new pictures with the AI (off by default). */
  private captions = false;
  /** The API's figure at the last read, and the month it belongs to. */
  private baseSpentUsd = 0;
  private monthStart = 0;
  /** Recorded on this worker since the last read. */
  private localSpentUsd = 0;
  /** Estimated spend reserved by in-flight paid calls so parallel jobs cannot overshoot budget. */
  private reservedUsd = 0;
  /** BRAND CAP: brand → cap and the API's spend figure at the last read. */
  private brandCaps = new Map<string, { monthlyUsd: number; baseSpentUsd: number }>();
  /** Recorded here per brand since the last read, and reserved by in-flight calls. */
  private brandLocal = new Map<string, number>();
  private brandReserved = new Map<string, number>();
  /** Brand of running jobs / agent runs (`trackJob`, `trackRun`). */
  private jobBrands = new Map<string, string>();
  private runBrands = new Map<string, string>();
  private readonly listeners = new Set<() => void>();
  private readonly logger: Logger;
  private readonly now: () => Date;
  /** True once settings were read from the API (until then: defaults). */
  loaded = false;

  constructor(options: AiPolicyOptions = {}) {
    this.logger = options.logger ?? silentLogger;
    this.now = options.now ?? (() => new Date());
    this.monthStart = localMonthStart(this.now());
  }

  /** Whether `apply()` has loaded settings from the API at least once. */
  isLoaded(): boolean {
    return this.loaded;
  }

  /**
   * Settings from `GET /api/worker/ai/settings`; `pendingUsd` is the spend recorded here but not
   * sent yet (it is not in the API's figure).
   */
  apply(settings: WorkerAiSettings, pendingUsd = 0): void {
    const before = JSON.stringify(this.snapshot());
    this.mode = settings.claudeLimit;
    this.auth = settings.claudeAuth ?? DEFAULT_CLAUDE_AUTH_MODE;
    this.decision = settings.limitDecision
      ? {
          choice: settings.limitDecision.choice,
          until: new Date(settings.limitDecision.until).getTime(),
        }
      : null;
    this.monthlyUsd = settings.budget.monthlyUsd;
    this.stopAtBudget = settings.budget.stopAtBudget;
    this.captions = settings.mediaCaptions ?? false;
    this.baseSpentUsd = settings.budget.spentUsd;
    this.monthStart = new Date(settings.budget.monthStart).getTime();
    this.localSpentUsd = pendingUsd;
    this.brandCaps = new Map(
      (settings.brandBudgets ?? []).map((b) => [
        b.brandId,
        { monthlyUsd: b.monthlyUsd, baseSpentUsd: b.spentUsd },
      ]),
    );
    // The API's figure now includes what was reported; spend not reported yet is in `pendingUsd`
    // as a total only, so the brand's local figure restarts (the next report adds it again).
    this.brandLocal.clear();
    this.loaded = true;
    if (JSON.stringify(this.snapshot()) !== before) {
      this.logger.info(
        `ai settings: claude ${this.auth}, limit ${this.mode}${this.decision ? ` (answer: ${this.decision.choice})` : ""}, budget ${this.monthlyUsd ?? "none"}${this.stopAtBudget ? " (stop)" : ""}`,
      );
      for (const fn of this.listeners) fn();
    }
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  /** How Claude Code signs in: `subscription` (default) or `api_key` (the owner's Anthropic key). */
  claudeAuth(): ClaudeAuthMode {
    return this.auth;
  }

  /** The owner's limit mode. */
  claudeLimitMode(): ClaudeLimitMode {
    return this.mode;
  }

  /** The owner's answer for the current limit window, when one holds. */
  limitDecision(): ClaudeLimitChoice | null {
    if (!this.decision) return null;
    if (this.decision.until <= this.now().getTime()) return null;
    return this.decision.choice;
  }

  /** What a call does at the limit now: the answer, else the mode. */
  limitChoice(): LimitChoice {
    return this.limitDecision() ?? this.mode;
  }

  /** Spend of this month as far as the worker knows. */
  spentUsd(): number {
    this.rollMonth();
    return this.baseSpentUsd + this.localSpentUsd;
  }

  /** A paid call this worker recorded (cost from the pricing tables). */
  addSpend(usd: number | null | undefined, context?: SpendContext): void {
    if (!usd || !Number.isFinite(usd) || usd <= 0) return;
    this.rollMonth();
    this.localSpentUsd += usd;
    const brand = this.brandOf(context);
    if (brand) this.brandLocal.set(brand, (this.brandLocal.get(brand) ?? 0) + usd);
  }

  /** A job started / ended: its paid calls count against its brand's cap. */
  trackJob(jobId: string, brandId: string | null | undefined): void {
    if (brandId) this.jobBrands.set(jobId, brandId);
  }

  untrackJob(jobId: string): void {
    this.jobBrands.delete(jobId);
  }

  /** An agent run of a brand's conversation (usage reported with `runId`). */
  trackRun(runId: string, brandId: string | null | undefined): void {
    if (brandId) this.runBrands.set(runId, brandId);
  }

  untrackRun(runId: string): void {
    this.runBrands.delete(runId);
  }

  private brandOf(context: SpendContext | undefined): string | undefined {
    if (!context) return undefined;
    return (
      (context.jobId ? this.jobBrands.get(context.jobId) : undefined) ??
      (context.runId ? this.runBrands.get(context.runId) : undefined)
    );
  }

  /** The brand's spend this month as far as the worker knows (0 without a cap). */
  brandSpentUsd(brandId: string): number {
    this.rollMonth();
    const cap = this.brandCaps.get(brandId);
    return (cap?.baseSpentUsd ?? 0) + (this.brandLocal.get(brandId) ?? 0);
  }

  /** Throws `BrandBudgetExceededError` when the call's brand is at its cap (+ `amount`). */
  private assertBrandCap(brand: string | undefined, amount: number): void {
    if (!brand) return;
    const cap = this.brandCaps.get(brand);
    if (!cap) return;
    const spent = this.brandSpentUsd(brand) + (this.brandReserved.get(brand) ?? 0);
    if (spent >= cap.monthlyUsd || (amount > 0 && spent + amount > cap.monthlyUsd)) {
      throw new BrandBudgetExceededError(brand, spent + amount, cap.monthlyUsd);
    }
  }

  budget(): { monthlyUsd: number | null; stopAtBudget: boolean; spentUsd: number } {
    return {
      monthlyUsd: this.monthlyUsd,
      stopAtBudget: this.stopAtBudget,
      spentUsd: this.spentUsd(),
    };
  }

  /** Throws `BudgetExceededError` before a paid call when the budget (or its brand's cap) stops it. */
  assertBudget(context?: SpendContext): void {
    this.assertBrandCap(this.brandOf(context), 0);
    if (!this.stopAtBudget || this.monthlyUsd === null) return;
    const spent = this.spentUsd() + this.reservedUsd;
    if (spent >= this.monthlyUsd) throw new BudgetExceededError(spent, this.monthlyUsd);
  }

  /**
   * Reserve `estimatedUsd` for an in-flight paid call so parallel variants cannot overshoot
   * remaining budget. Returns an idempotent `release()` function to call in `finally`.
   */
  reserveBudget(estimatedUsd = 0, context?: SpendContext): () => void {
    const amount = Number.isFinite(estimatedUsd) && estimatedUsd > 0 ? estimatedUsd : 0;
    if (this.stopAtBudget && this.monthlyUsd !== null) {
      const spent = this.spentUsd() + this.reservedUsd;
      if (spent >= this.monthlyUsd || (amount > 0 && spent + amount > this.monthlyUsd)) {
        throw new BudgetExceededError(spent + amount, this.monthlyUsd);
      }
    }
    // BRAND CAP: a hard stop (no "stop at budget" switch), on top of the overall budget.
    const brand = this.brandOf(context);
    this.assertBrandCap(brand, amount);
    this.reservedUsd += amount;
    if (brand) this.brandReserved.set(brand, (this.brandReserved.get(brand) ?? 0) + amount);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.reservedUsd = Math.max(0, this.reservedUsd - amount);
      if (brand) {
        this.brandReserved.set(brand, Math.max(0, (this.brandReserved.get(brand) ?? 0) - amount));
      }
    };
  }

  private snapshot() {
    return {
      mode: this.mode,
      auth: this.auth,
      decision: this.decision,
      monthlyUsd: this.monthlyUsd,
      stopAtBudget: this.stopAtBudget,
      captions: this.captions,
    };
  }

  /**
   * N12: may a new picture get an AI caption now? Only when the owner turned it on and, as
   * background spending, never past a set monthly budget (even without "bütçe dolunca dur").
   */
  mediaCaptionsAllowed(): boolean {
    if (!this.captions) return false;
    return this.monthlyUsd === null || this.spentUsd() < this.monthlyUsd;
  }

  /** The owner's switch itself (Ayarlar → Yapay zekâ). */
  mediaCaptions(): boolean {
    return this.captions;
  }

  /** A new month started since the last read: its spend starts at zero. */
  private rollMonth(): void {
    const start = localMonthStart(this.now());
    if (start > this.monthStart) {
      this.monthStart = start;
      this.baseSpentUsd = 0;
      this.localSpentUsd = 0;
      for (const cap of this.brandCaps.values()) cap.baseSpentUsd = 0;
      this.brandLocal.clear();
    }
  }
}

/** Start of the local month (this Mac's time zone) as UTC ms. */
export function localMonthStart(at: Date): number {
  return new Date(at.getFullYear(), at.getMonth(), 1).getTime();
}
