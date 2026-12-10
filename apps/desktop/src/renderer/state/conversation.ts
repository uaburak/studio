// One open conversation (port of StudioMac/Chat/ConversationModel.swift): live state from the
// conversation stream (contract reducer), the queue of messages written while a reply runs
// (Claude Code's queue: sent one by one when the run ends, "Şimdi gönder" first), and the
// actions on cards (consent, questions, plans). Framework-free; React reads it through
// `useConversation` (useSyncExternalStore).
import {
  type AgentRun,
  type ApiClient,
  applyConversationStreamMessage,
  type ConsentPart,
  type Conversation,
  type ConversationState,
  type ConversationStreamMessage,
  type ConversationWatch,
  isActiveRunStatus,
  type Job,
  type JobWatchStatus,
  type Message,
  type Plan,
  type QuestionAnswerCreate,
} from "@studio/contract";
import { describeError, explainError } from "../lib/api.ts";
import type { AgentChoice } from "../lib/models.ts";
import { type OutgoingMessage, type QueuedMessage, runningStepKeys } from "../lib/transcript.ts";

export interface ConversationSnapshot {
  state: ConversationState | null;
  live: JobWatchStatus;
  queue: QueuedMessage[];
  busyPlans: ReadonlySet<string>;
  busyQuestions: ReadonlySet<string>;
  busyConsents: ReadonlySet<string>;
  /** Plans whose generation could not be started (accepted, but nothing queued): the reason. */
  planErrors: Readonly<Record<string, string>>;
  expandedSteps: ReadonlySet<string>;
  stepStarts: Readonly<Record<string, number>>;
  isSending: boolean;
  error: string | null;
  /** The original text behind `error` ("Ayrıntı"). */
  errorDetail: string | null;
  /** A reply runs, or a send just started one the stream has not shown yet. */
  isReplyActive: boolean;
  /** Older messages (before the snapshot's newest ones) are being loaded. */
  loadingOlder: boolean;
  /** Why the last load of older messages failed (null: it did not). */
  olderError: string | null;
}

export interface ConversationDeps {
  choice(): AgentChoice;
  saveChoice(choice: AgentChoice): void;
  onConversation?(conversation: Conversation): void;
  onPlansChange?(plans: Plan[], brandId: string | null): void;
  /** Jobs an action of this conversation just queued (a plan's generation): shown at once. */
  onJobsQueued?(jobs: Job[]): void;
  now?(): number;
  newId?(): string;
}

type Listener = () => void;

/** Messages per "load older" page (the API's largest page). */
export const OLDER_MESSAGES_PAGE = 100;
/** "Go to this message" stops after this many pages (a message that is not there). */
const MAX_OLDER_PAGES = 200;

/**
 * A new snapshot (a reconnect) holds only the newest messages: the older ones loaded before stay
 * in front of it when the two overlap (the snapshot's oldest message is among them).
 */
export function keepOlderMessages(
  previous: ConversationState | null,
  next: ConversationState,
): ConversationState {
  if (!previous || !next.hasMoreMessages) return next;
  const first = next.messages[0];
  if (!first) return next;
  const at = previous.messages.findIndex((m) => m.id === first.id);
  if (at <= 0) return next;
  return {
    ...next,
    messages: [...previous.messages.slice(0, at), ...next.messages],
    hasMoreMessages: previous.hasMoreMessages,
  };
}

export function newClientMessageId(): string {
  return (
    globalThis.crypto?.randomUUID?.() ?? `m-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
}

/** How a plan is generated: `images` also makes the paid AI pictures of its "AI görsel" slots. */
export interface PlanGenerateOptions {
  images?: boolean;
  /**
   * With `images`: "Ucuz ama yavaş (saatler sürebilir)": the pictures go through the Gemini
   * Batch API at half price (posts published within 48 hours still go the fast way).
   */
  batch?: boolean;
}

export class ConversationController {
  private stateValue: ConversationState | null = null;
  private live: JobWatchStatus = "connecting";
  private queue: QueuedMessage[] = [];
  private busyPlans = new Set<string>();
  private busyQuestions = new Set<string>();
  private busyConsents = new Set<string>();
  private planErrors: Record<string, string> = {};
  private expandedSteps = new Set<string>();
  private stepStarts: Record<string, number> = {};
  private isSending = false;
  private isFlushing = false;
  private error: string | null = null;
  private errorDetail: string | null = null;
  /** The run a send just started, until the stream shows it (busy until then: no 409). */
  private awaitingRunId: string | null = null;
  private loadingOlder: Promise<boolean> | null = null;
  private olderError: string | null = null;
  private nextOlderCursor: string | null = null;
  private lastStaleSeq: number | null = null;
  private watch: ConversationWatch | undefined;
  private listeners = new Set<Listener>();
  private snapshotValue: ConversationSnapshot;

  constructor(
    readonly id: string,
    private readonly client: ApiClient,
    private readonly deps: ConversationDeps,
  ) {
    this.snapshotValue = this.makeSnapshot();
  }

  // --- subscription --------------------------------------------------------------------------

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): ConversationSnapshot => this.snapshotValue;

  private makeSnapshot(): ConversationSnapshot {
    return {
      state: this.stateValue,
      live: this.live,
      queue: this.queue,
      busyPlans: new Set(this.busyPlans),
      busyQuestions: new Set(this.busyQuestions),
      busyConsents: new Set(this.busyConsents),
      planErrors: this.planErrors,
      expandedSteps: new Set(this.expandedSteps),
      stepStarts: { ...this.stepStarts },
      isSending: this.isSending,
      error: this.error,
      errorDetail: this.errorDetail,
      isReplyActive: this.isReplyActive,
      loadingOlder: this.loadingOlder !== null,
      olderError: this.olderError,
    };
  }

  private emit(): void {
    this.snapshotValue = this.makeSnapshot();
    for (const listener of this.listeners) listener();
  }

  // --- stream ----------------------------------------------------------------------------------

  start(): void {
    if (this.watch) return;
    this.open(this.stateValue?.seq);
  }

  private open(after: number | undefined): void {
    this.watch = this.client.conversations.watch(
      this.id,
      {
        onMessage: (message) => this.apply(message),
        onStatus: (status) => {
          this.live = status;
          this.emit();
        },
      },
      after !== undefined ? { after } : {},
    );
  }

  stop(): void {
    this.watch?.close();
    this.watch = undefined;
  }

  get state(): ConversationState | null {
    return this.stateValue;
  }

  /** Apply one stream frame (also used by tests). */
  apply(message: ConversationStreamMessage): void {
    const previous = this.stateValue;
    let next = applyConversationStreamMessage(previous, message);
    if (next === previous) return;
    if (next && message.type === "conversation.snapshot") {
      next = keepOlderMessages(previous, next);
      this.nextOlderCursor = null;
    }
    if (next?.stale) {
      // A seq gap: reconnect from the last applied event; if stale repeats on the same seq,
      // self-heal with a full snapshot (`after: undefined`) instead of a 0ms infinite loop.
      const repeat = this.lastStaleSeq !== null && this.lastStaleSeq === next.seq;
      this.lastStaleSeq = repeat ? null : next.seq;
      this.stateValue = { ...next, stale: false };
      this.watch?.close();
      this.watch = undefined;
      this.open(repeat ? undefined : next.seq);
      return;
    }
    this.lastStaleSeq = null;
    this.stateValue = next;
    if (!next) {
      this.emit();
      return;
    }
    if (previous?.conversation !== next.conversation) this.deps.onConversation?.(next.conversation);
    if (previous && previous.plans !== next.plans) {
      this.deps.onPlansChange?.(next.plans, next.conversation.brandId);
    }
    this.noteStepStarts(next);
    if (this.awaitingRunId) {
      const awaiting = this.awaitingRunId;
      const finished = next.messages.some(
        (m) => m.runId === awaiting && m.role !== "user" && m.status !== "streaming",
      );
      if (next.activeRun || finished) this.awaitingRunId = null;
    }
    this.emit();
    // The reply ended: the next queued message goes out.
    if (
      !next.activeRun &&
      !this.awaitingRunId &&
      this.queue.some((q) => q.state.kind === "waiting")
    ) {
      void this.flushQueue();
    }
  }

  private noteStepStarts(state: ConversationState): void {
    const now = this.deps.now?.() ?? Date.now();
    const run = state.activeRun;
    if (run?.status === "running" && this.stepStarts[`run-${run.id}`] === undefined) {
      this.stepStarts[`run-${run.id}`] = now;
    }
    for (const key of runningStepKeys({
      hasState: true,
      messages: state.messages,
      activeRun: run,
    })) {
      if (this.stepStarts[key] === undefined) this.stepStarts[key] = now;
    }
  }

  get isReplyActive(): boolean {
    return this.stateValue?.activeRun != null || this.awaitingRunId !== null;
  }

  // --- older messages --------------------------------------------------------------------------

  /**
   * Load the page of messages before the oldest one in hand (`GET .../messages`, newest first,
   * `cursor` = that message's id). Resolves true when the transcript grew (or may grow on a
   * next call), false when there is nothing older or the load failed (`olderError`).
   */
  loadOlder(): Promise<boolean> {
    if (this.loadingOlder) return this.loadingOlder;
    const state = this.stateValue;
    if (!state?.hasMoreMessages) return Promise.resolve(false);
    const oldest = state.messages[0]?.id;
    const cursor = this.nextOlderCursor ?? oldest;
    const load = async (): Promise<boolean> => {
      try {
        const page = await this.client.conversations.messages.list(this.id, {
          limit: OLDER_MESSAGES_PAGE,
          ...(cursor ? { cursor } : {}),
        });
        const current = this.stateValue;
        if (!current) return false;
        // A snapshot replaced the transcript meanwhile: page again from its oldest message.
        if (current.messages[0]?.id !== oldest) return current.hasMoreMessages;
        const known = new Set(current.messages.map((m) => m.id));
        const older = page.items.filter((m) => !known.has(m.id)).reverse();
        const hasMoreMessages = page.nextCursor !== null && page.items.length > 0;
        this.nextOlderCursor = hasMoreMessages && older.length === 0 ? page.nextCursor : null;
        this.stateValue = {
          ...current,
          messages: [...older, ...current.messages],
          hasMoreMessages,
        };
        this.olderError = null;
        return older.length > 0 || (hasMoreMessages && page.nextCursor !== cursor);
      } catch (error) {
        this.olderError = describeError(error);
        return false;
      } finally {
        this.loadingOlder = null;
        this.emit();
      }
    };
    this.loadingOlder = load();
    this.emit();
    return this.loadingOlder;
  }

  private waitForInitialState(timeoutMs = 15_000): Promise<ConversationState | null> {
    if (this.stateValue !== null) return Promise.resolve(this.stateValue);
    if (this.live === "closed") return Promise.resolve(null);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        off();
        resolve(this.stateValue);
      }, timeoutMs);
      const off = this.subscribe(() => {
        if (this.stateValue !== null || this.live === "closed") {
          clearTimeout(timer);
          off();
          resolve(this.stateValue);
        }
      });
    });
  }

  /**
   * Make sure `messageId` is in the transcript: load older pages until it is (true), or until
   * there is nothing older / a load fails (false).
   */
  async ensureMessage(messageId: string): Promise<boolean> {
    if (this.stateValue === null) {
      await this.waitForInitialState();
    }
    for (let i = 0; i < MAX_OLDER_PAGES; i++) {
      const state = this.stateValue;
      if (!state) return false;
      if (state.messages.some((m) => m.id === messageId)) return true;
      if (!state.hasMoreMessages) return false;
      const grew = await this.loadOlder();
      if (!grew) return false;
    }
    return this.stateValue?.messages.some((m) => m.id === messageId) ?? false;
  }

  // --- sending ---------------------------------------------------------------------------------

  private requestBody(message: OutgoingMessage) {
    const choice = this.deps.choice();
    return {
      ...(message.text.trim() ? { text: message.text.trim() } : {}),
      ...(message.attachments.length > 0
        ? {
            attachments: message.attachments.map((a) => ({
              assetId: a.assetId,
              ...(a.alias ? { alias: a.alias } : {}),
            })),
          }
        : {}),
      clientMessageId: message.clientMessageId,
      model: choice.model,
      effort: choice.effort,
    };
  }

  /** A send started `run`: busy until the stream shows it. */
  private noteStarted(run: AgentRun): void {
    if (isActiveRunStatus(run.status) && this.stateValue?.activeRun?.id !== run.id) {
      this.awaitingRunId = run.id;
    }
  }

  /** Send now, or queue it while a reply runs. Returns false when the send failed. */
  async send(message: OutgoingMessage): Promise<boolean> {
    if (this.isSending) return false;
    if (!message.text.trim() && message.attachments.length === 0) return false;
    if (this.isReplyActive || this.queue.length > 0) {
      this.queue = [...this.queue, { message, state: { kind: "waiting" }, sendNow: false }];
      this.deps.saveChoice(this.deps.choice());
      this.setError(null);
      this.emit();
      if (!this.isReplyActive) await this.flushQueue();
      return true;
    }
    this.isSending = true;
    this.emit();
    try {
      const result = await this.client.conversations.messages.send(
        this.id,
        this.requestBody(message),
      );
      this.noteStarted(result.run);
      this.deps.saveChoice(this.deps.choice());
      this.setError(null);
      return true;
    } catch (error) {
      this.setError(error);
      return false;
    } finally {
      this.isSending = false;
      this.emit();
    }
  }

  /** Sends the next waiting message when no reply runs (sendNow first, then in order). */
  async flushQueue(): Promise<void> {
    if (this.isReplyActive || this.isFlushing || this.isSending) return;
    const index =
      this.queue.findIndex((q) => q.sendNow && q.state.kind === "waiting") >= 0
        ? this.queue.findIndex((q) => q.sendNow && q.state.kind === "waiting")
        : this.queue.findIndex((q) => q.state.kind === "waiting");
    const queued = this.queue[index];
    if (!queued) return;
    this.isFlushing = true;
    const id = queued.message.clientMessageId;
    this.updateQueued(id, { state: { kind: "sending" } });
    try {
      const result = await this.client.conversations.messages.send(
        this.id,
        this.requestBody(queued.message),
      );
      this.queue = this.queue.filter((q) => q.message.clientMessageId !== id);
      this.noteStarted(result.run);
      this.setError(null);
    } catch (error) {
      this.updateQueued(id, { state: { kind: "failed", error: describeError(error) } });
    } finally {
      this.isFlushing = false;
      this.emit();
    }
  }

  private updateQueued(id: string, patch: Partial<QueuedMessage>): void {
    this.queue = this.queue.map((q) => (q.message.clientMessageId === id ? { ...q, ...patch } : q));
    this.emit();
  }

  retryQueued(id: string): void {
    this.updateQueued(id, { state: { kind: "waiting" } });
    void this.flushQueue();
  }

  removeQueued(id: string): void {
    this.queue = this.queue.filter(
      (q) => q.message.clientMessageId !== id || q.state.kind === "sending",
    );
    this.emit();
  }

  /** Back into the composer (text only); returns the text to put there. */
  takeQueuedForEdit(id: string): string | null {
    const queued = this.queue.find((q) => q.message.clientMessageId === id);
    if (!queued || queued.state.kind === "sending" || queued.message.attachments.length > 0)
      return null;
    this.queue = this.queue.filter((q) => q.message.clientMessageId !== id);
    this.emit();
    return queued.message.text;
  }

  /** "Şimdi gönder": stop the running reply; this message goes out first when it ends. */
  async sendQueuedNow(id: string): Promise<void> {
    if (!this.queue.some((q) => q.message.clientMessageId === id)) return;
    this.queue = this.queue.map((q) => {
      const isTarget = q.message.clientMessageId === id;
      return {
        ...q,
        sendNow: isTarget,
        state: isTarget && q.state.kind === "failed" ? { kind: "waiting" } : q.state,
      };
    });
    this.emit();
    if (this.stateValue?.activeRun) {
      await this.cancelRun();
    } else {
      // Nothing runs on screen: do not wait for a run the stream never showed.
      this.awaitingRunId = null;
      await this.flushQueue();
    }
  }

  /** The last message the user wrote (text and attachments), as it would be sent again. */
  lastUserMessage(): OutgoingMessage | null {
    const messages = this.stateValue?.messages ?? [];
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m?.role !== "user") continue;
      const text = m.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n");
      // The assets already have their alias in this conversation: no alias is asked for again.
      const attachments = m.parts.flatMap((p) =>
        p.type === "attachment" ? [{ assetId: p.assetId }] : [],
      );
      if (!text.trim() && attachments.length === 0) return null;
      return { clientMessageId: this.newId(), text, attachments };
    }
    return null;
  }

  /** Chat error's "Yeniden dene": the last user message goes out again (a new run). */
  async retryLast(): Promise<boolean> {
    const message = this.lastUserMessage();
    if (!message) return false;
    return this.send(message);
  }

  private newId(): string {
    return this.deps.newId?.() ?? newClientMessageId();
  }

  async cancelRun(): Promise<void> {
    const run = this.stateValue?.activeRun;
    if (!run) return;
    try {
      await this.client.agentRuns.cancel(run.id);
    } catch (error) {
      this.setError(error);
      this.emit();
    }
  }

  // --- cards -----------------------------------------------------------------------------------

  async decideConsent(message: Message, consent: ConsentPart, allow: boolean): Promise<void> {
    const key = message.id + consent.consentId;
    this.busyConsents.add(key);
    this.emit();
    try {
      const result = await this.client.conversations.messages.consent(this.id, message.id, {
        consentId: consent.consentId,
        allow,
      });
      // The decision shows at once: the card's `part.updated` may come late (or be lost with a
      // dropped stream until the next snapshot), and the card would keep asking meanwhile.
      const decided = result?.message?.parts.find(
        (p): p is ConsentPart => p.type === "consent" && p.consentId === consent.consentId,
      );
      if (decided) this.patchConsent(message.id, decided);
      this.setError(null);
    } catch (error) {
      this.setError(error);
    } finally {
      this.busyConsents.delete(key);
      this.emit();
    }
  }

  /** Put a decided consent card into the transcript (only over a still pending one). */
  private patchConsent(messageId: string, decided: ConsentPart): void {
    const state = this.stateValue;
    if (!state) return;
    let changed = false;
    const messages = state.messages.map((m) => {
      if (m.id !== messageId) return m;
      const parts = m.parts.map((p) => {
        if (p.type !== "consent" || p.consentId !== decided.consentId || p.state !== "pending")
          return p;
        changed = true;
        return decided;
      });
      return changed ? { ...m, parts } : m;
    });
    if (!changed) return;
    this.stateValue = { ...state, messages };
  }

  /** Put a plan an action returned into the transcript (not over a newer revision). */
  private patchPlan(plan: Plan): void {
    const state = this.stateValue;
    if (!state) return;
    const current = state.plans.find((p) => p.id === plan.id);
    if (!current || current.revision > plan.revision) return;
    if (current.revision === plan.revision && current.updatedAt >= plan.updatedAt) return;
    this.stateValue = {
      ...state,
      plans: state.plans.map((p) => (p.id === plan.id ? plan : p)),
    };
  }

  /**
   * Every answer and skip of a question card at once (`/answers`: all or nothing, one resume).
   * Returns the problem to show on the card, or null when it went through.
   */
  async answerAll(
    message: Message,
    batch: { answers: QuestionAnswerCreate[]; skipped: string[] },
  ): Promise<string | null> {
    const keys = [...batch.answers.map((a) => a.questionId), ...batch.skipped].map(
      (id) => message.id + id,
    );
    if (keys.length === 0) return "Cevaplanacak soru yok.";
    for (const key of keys) this.busyQuestions.add(key);
    this.emit();
    try {
      await this.client.conversations.messages.answers(this.id, message.id, batch);
      return null;
    } catch (error) {
      return explainError(error).message;
    } finally {
      for (const key of keys) this.busyQuestions.delete(key);
      this.emit();
    }
  }

  /**
   * "Onayla ve üret". `images`: "Onayla ve görselleriyle üret" — the owner allowed the paid AI
   * pictures of the items' "AI görsel" slots (product posts: the product's scene) on the estimate
   * dialog; each picture comes back to this chat as an approval card.
   */
  async acceptAndGenerate(plan: Plan, options: PlanGenerateOptions = {}): Promise<void> {
    await this.withPlan(
      plan.id,
      async () => {
        if (plan.status !== "accepted") {
          const accepted = await this.client.plans.accept(plan.id, { revision: plan.revision });
          if (accepted) this.patchPlan(accepted);
        }
        await this.generate(
          plan.id,
          options.images ? plan.conversationId : undefined,
          options.images === true && options.batch === true,
        );
      },
      plan.brandId,
    );
  }

  /** "Yalnızca onayla (üretme)": the plan's draft posts are made, nothing is generated. */
  async acceptPlan(plan: Plan): Promise<void> {
    await this.withPlan(
      plan.id,
      async () => {
        if (plan.status !== "accepted") {
          const accepted = await this.client.plans.accept(plan.id, { revision: plan.revision });
          if (accepted) this.patchPlan(accepted);
        }
      },
      plan.brandId,
    );
  }

  /**
   * "Yeniden dene" after a failed start of the generation, or "Üret" on a plan accepted without
   * it: only the generate step (the API leaves hand-made items and posts with a version alone).
   */
  async generatePlan(plan: Plan, options: PlanGenerateOptions = {}): Promise<void> {
    await this.withPlan(
      plan.id,
      () =>
        this.generate(
          plan.id,
          options.images ? plan.conversationId : undefined,
          options.images === true && options.batch === true,
        ),
      plan.brandId,
    );
  }

  /**
   * Queues the plan's generation; a failure stays on the plan's card (not the general line).
   * `images` (the chat the picture cards go to, null: the plan's own): the owner allowed the AI
   * pictures of the "AI görsel" slots too; undefined: the slots stay empty.
   */
  private async generate(planId: string, images?: string | null, batch = false): Promise<void> {
    const choice = this.deps.choice();
    try {
      const result = await this.client.plans.generate(planId, {
        model: choice.model,
        effort: choice.effort,
        ...(images !== undefined
          ? {
              slotImage: {
                consented: true,
                ...(images ? { conversationId: images } : {}),
                ...(batch ? { batch: true } : {}),
              },
            }
          : {}),
      });
      // The card follows the generation at once (its items' jobs, the active jobs area), not
      // only once the stream's `plan.updated` / `job.updated` arrive.
      if (result?.plan) this.patchPlan(result.plan);
      if (result?.jobs?.length) this.deps.onJobsQueued?.(result.jobs);
      if (planId in this.planErrors) {
        const { [planId]: _, ...rest } = this.planErrors;
        this.planErrors = rest;
      }
    } catch (error) {
      this.planErrors = { ...this.planErrors, [planId]: describeError(error) };
    }
  }

  async rejectPlan(plan: Plan): Promise<void> {
    await this.withPlan(
      plan.id,
      () => this.client.plans.reject(plan.id, {}).then(() => undefined),
      plan.brandId,
    );
  }

  private async withPlan(
    planId: string,
    run: () => Promise<void>,
    brandId: string | null = null,
  ): Promise<void> {
    if (this.busyPlans.has(planId)) return;
    this.busyPlans.add(planId);
    this.emit();
    try {
      await run();
      this.setError(null);
      this.deps.onPlansChange?.(
        this.stateValue?.plans ?? [],
        brandId ?? this.stateValue?.conversation.brandId ?? null,
      );
    } catch (error) {
      this.setError(error);
    } finally {
      this.busyPlans.delete(planId);
      this.emit();
    }
  }

  toggleSteps(key: string): void {
    if (this.expandedSteps.has(key)) this.expandedSteps.delete(key);
    else this.expandedSteps.add(key);
    this.emit();
  }

  clearError(): void {
    this.setError(null);
    this.emit();
  }

  /** The general error line (null clears it); a failure keeps its original text as detail. */
  private setError(error: unknown): void {
    if (error === null) {
      this.error = null;
      this.errorDetail = null;
      return;
    }
    const { message, detail } = explainError(error);
    this.error = message;
    this.errorDetail = detail;
  }
}

// --- cache --------------------------------------------------------------------------------------

/** Open conversations keep their stream; the least recently used ones beyond `limit` stop. */
export class ConversationCache {
  private controllers = new Map<string, ConversationController>();

  constructor(
    private readonly make: (id: string) => ConversationController,
    private readonly limit = 6,
  ) {}

  get(id: string): ConversationController {
    let controller = this.controllers.get(id);
    if (controller) {
      this.controllers.delete(id);
    } else {
      controller = this.make(id);
    }
    this.controllers.set(id, controller);
    controller.start();
    while (this.controllers.size > this.limit) {
      const oldest = this.controllers.keys().next().value as string;
      const stale = this.controllers.get(oldest);
      if (stale?.isReplyActive) {
        // Keep a working conversation alive; drop the next one instead.
        this.controllers.delete(oldest);
        this.controllers.set(oldest, stale);
        if ([...this.controllers.values()].every((c) => c.isReplyActive)) break;
        continue;
      }
      stale?.stop();
      this.controllers.delete(oldest);
    }
    return controller;
  }

  peek(id: string): ConversationController | undefined {
    return this.controllers.get(id);
  }

  /**
   * The host went away: every stream stops (no reconnect loop against a dead port), but the
   * controllers stay — open views keep them and `resume` reconnects them from their last seq.
   */
  pause(): void {
    for (const controller of this.controllers.values()) controller.stop();
  }

  /** The host is back: every kept conversation reconnects (resuming after its last event). */
  resume(): void {
    for (const controller of this.controllers.values()) controller.start();
  }

  clear(): void {
    for (const controller of this.controllers.values()) controller.stop();
    this.controllers.clear();
  }
}
