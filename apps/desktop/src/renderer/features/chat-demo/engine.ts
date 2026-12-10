// The demo's local "server": it plays the script's agent steps as conversation stream frames (the
// same frames the real API sends, applied with the contract's reducer) and answers the calls the
// chat makes (send, answers, consent, plan, approvals, cancel) without any network. The user's
// steps are normally played on screen (autopilot.ts); `playUserStep` does the same headless.
import {
  type AgentRun,
  type ApprovalActionResult,
  type ApprovalRequest,
  applyConversationStreamMessage,
  type ConsentDecisionCreate,
  type ConsentDecisionResult,
  type Content,
  type ContentVersion,
  type Conversation,
  type ConversationAlias,
  type ConversationState,
  type ConversationStreamMessage,
  type GenerationEstimate,
  isTerminalJobStatus,
  type Job,
  type JobWatchStatus,
  type MentionCandidate,
  type Message,
  type MessageEntityMention,
  type MessagePart,
  type Plan,
  type PlanGenerateResult,
  type QuestionAnswerCreate,
  type QuestionAnswerResult,
  type QuestionPart,
  resolveAliasMentions,
  type UserMessageCreate,
  type UserMessageResult,
  type WorkerPresence,
} from "@studio/contract";
import type { JobsSnapshot } from "../../state/jobs.ts";
import type { DemoConnection, DemoPost, DemoScript, DemoStep } from "./script.ts";

export interface DemoListener {
  onMessage(message: ConversationStreamMessage): void;
  onStatus?(status: JobWatchStatus): void;
}

const clone = <T>(value: T): T => structuredClone(value);

/** The question card a message is waiting on: its unanswered questions, in order. */
function openCard(
  messages: readonly Message[],
): { message: Message; questions: QuestionPart[] } | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as Message;
    const questions = message.parts.filter(
      (p): p is QuestionPart => p.type === "question" && p.answer === null,
    );
    if (questions.length > 0) return { message, questions };
  }
  return null;
}

interface Draft {
  optionIds: string[];
  text: string;
  skipped: boolean;
}

export class DemoEngine {
  private state: ConversationState;
  private listener: DemoListener | null = null;
  private connectionValue: DemoConnection = "connecting";
  private counter = 0;
  private reply: string | null = null;
  private keys = new Map<string, number>();
  private approvals = new Map<string, ApprovalRequest>();
  /** Messages written while a reply ran (headless only: on screen the controller queues them). */
  private queue: UserMessageCreate[] = [];
  private lastUser: UserMessageCreate | null = null;
  /** The headless question card being filled: its page and drafts. */
  private card: { messageId: string; page: number; drafts: Record<string, Draft> } | null = null;
  /** Every call the chat made to this local server (tests read it). */
  readonly calls: string[] = [];
  /** Calls the chat made that this local server has no answer for (tests read it). */
  readonly misses: string[] = [];
  /** The conversation's background jobs, oldest first (the chat's live job list). */
  private jobs = new Map<string, Job>();
  private jobsSnapshot: JobsSnapshot = { jobs: [], presence: null, status: "open", logs: {} };
  private jobListeners = new Set<() => void>();
  /** Posts that have a design now. */
  private ready = new Set<string>();
  /** Picture cards the chat has shown (the rest are still to come). */
  private announced = new Set<string>();
  private refreshers = new Set<() => void>();

  constructor(
    readonly script: DemoScript,
    private readonly now: () => number = Date.now,
  ) {
    const at = this.stamp();
    const conversation: Conversation = {
      id: script.conversation.id,
      brandId: script.conversation.brandId,
      title: script.conversation.title,
      status: "active",
      activeRunId: null,
      lastSeq: 0,
      agentSession: null,
      lastActivityAt: at,
      createdAt: at,
      updatedAt: at,
    };
    this.state = {
      seq: 0,
      conversation,
      messages: [],
      hasMoreMessages: false,
      activeRun: null,
      plans: [],
      aliases: [],
      presence: this.presence(true),
      stale: false,
    };
    for (const approval of script.approvals) this.approvals.set(approval.id, clone(approval));
    for (const post of script.posts) if (post.ready) this.ready.add(post.id);
    this.publishJobs();
  }

  // --- the live job list ------------------------------------------------------------------------

  /** The chat's job feed (state/jobs.ts `JobsController`, as far as the chat reads it). */
  readonly jobsFeed = {
    subscribe: (listener: () => void): (() => void) => {
      this.jobListeners.add(listener);
      return () => this.jobListeners.delete(listener);
    },
    getSnapshot: (): JobsSnapshot => this.jobsSnapshot,
    remember: (job: Job): void => {
      this.jobs.set(job.id, job);
      this.publishJobs();
    },
  };

  /** Called when what a query read changed here (a post's design, a job's end, a card). */
  onRefresh(listener: () => void): () => void {
    this.refreshers.add(listener);
    return () => this.refreshers.delete(listener);
  }

  private refresh(): void {
    for (const l of this.refreshers) l();
  }

  private publishJobs(): void {
    this.jobsSnapshot = {
      jobs: [...this.jobs.values()],
      presence: this.state?.presence ?? null,
      status: "open",
      logs: {},
    };
    for (const l of this.jobListeners) l();
  }

  jobList(): Job[] {
    return [...this.jobs.values()];
  }

  job(id: string): Job {
    const found = this.jobs.get(id);
    if (!found) throw Object.assign(new Error("Test senaryosu: iş yok."), { status: 404 });
    return found;
  }

  /** A job of the script: new, or its next state. */
  private setJob(step: Extract<DemoStep, { do: "job" }>): void {
    const at = this.stamp();
    const before = this.jobs.get(step.id);
    const post = step.contentId ? this.script.posts.find((p) => p.id === step.contentId) : null;
    const payload: Record<string, unknown> = before?.payload ?? {
      conversationId: this.conversationId,
      ...(step.type === "content.generate" && post ? { type: post.type } : {}),
      ...(step.picture
        ? {
            aspectRatio: step.aspect ?? "4:5",
            approval: {
              kind: step.picture === "upgrade" ? "product_photo_upgrade" : "product_image",
              conversationId: this.conversationId,
              ...(step.picture === "post" && step.contentId ? { contentId: step.contentId } : {}),
            },
          }
        : {}),
    };
    const done = isTerminalJobStatus(step.status);
    const next: Job = {
      id: step.id,
      type: step.type,
      brandId: this.script.conversation.brandId,
      createdAt: before?.createdAt ?? at,
      ...(before?.startedAt ? { startedAt: before.startedAt } : {}),
      payload,
      // A post's own jobs name it; a post's picture names it in its payload.
      ...(step.contentId && step.picture !== "post" ? { contentId: step.contentId } : {}),
      status: step.status,
      updatedAt: at,
      ...(step.status !== "queued" && !before?.startedAt ? { startedAt: at } : {}),
      ...(done ? { finishedAt: at } : {}),
      ...(step.progress !== undefined ? { progress: step.progress } : {}),
      ...(step.message ? { progressMessage: step.message } : {}),
      ...(step.error ? { error: step.error } : {}),
      ...(step.approvalId ? { output: { approvalId: step.approvalId } } : {}),
    };
    this.jobs.set(step.id, next);
    if (step.approvalId) {
      const approval = this.approvals.get(step.approvalId);
      if (approval) this.approvals.set(approval.id, { ...approval, sourceJobId: step.id });
    }
    this.publishJobs();
    if (done) this.refresh();
  }

  /** "Yeniden dene": the failed job queued again (the same payload, a new id). */
  retryJob(id: string): Job {
    this.calls.push("job.retry");
    const failed = this.job(id);
    const at = this.stamp();
    const { finishedAt: _f, startedAt: _s, error: _e, progress: _p, ...rest } = failed;
    const next: Job = {
      ...rest,
      id: `${id}-retry`,
      status: "queued",
      createdAt: at,
      updatedAt: at,
    };
    this.jobs.set(next.id, next);
    this.publishJobs();
    return next;
  }

  cancelJob(id: string): Job {
    this.calls.push("job.cancel");
    const job = this.job(id);
    const at = this.stamp();
    const next: Job = { ...job, status: "cancelled", updatedAt: at, finishedAt: at };
    this.jobs.set(id, next);
    this.publishJobs();
    return next;
  }

  /** A finished picture's own message: its card, and its name when it was asked on its own. */
  private pictureMessage(approvalId: string, text: string): void {
    const approval = this.approvals.get(approvalId);
    if (!approval) return;
    const message = this.newMessage(
      "assistant",
      "complete",
      [
        { type: "text", text },
        { type: "approval_request", approvalId },
      ],
      null,
    );
    this.approvals.set(approvalId, { ...approval, messageId: message.id });
    this.announced.add(approvalId);
    if (!approval.contentId && approval.kind !== "product_photo_upgrade") {
      const added = approval.assetIds.map((assetId) => {
        const image = this.script.images.find((i) => i.id === assetId);
        const alias = this.newAlias(
          assetId,
          this.freeName("gorsel"),
          image?.width ?? null,
          image?.height ?? null,
          image?.filename ?? null,
          message.id,
        );
        this.namedHere.push(alias);
        return alias;
      });
      this.namedHere = [];
      this.event({
        type: "conversation.updated",
        conversation: { ...this.state.conversation, updatedAt: this.stamp() },
        aliases: added,
      });
    }
    this.event({ type: "message.created", message });
    this.refresh();
  }

  private namedHere: ConversationAlias[] = [];

  /** "gorsel-1", "gorsel-2"… in the order pictures arrive. */
  private freeName(base: string): string {
    const used = new Set([...this.state.aliases, ...this.namedHere].map((a) => a.alias));
    let n = 1;
    while (used.has(`${base}-${n}`)) n += 1;
    return `${base}-${n}`;
  }

  get conversationId(): string {
    return this.state.conversation.id;
  }

  get current(): ConversationState {
    return this.state;
  }

  get connection(): DemoConnection {
    return this.connectionValue;
  }

  // --- the stream -------------------------------------------------------------------------------

  /** The chat's stream: a snapshot now, then every frame. */
  attach(listener: DemoListener): () => void {
    this.listener = listener;
    listener.onStatus?.(this.connectionValue === "live" ? "open" : "connecting");
    listener.onMessage(this.snapshot());
    return () => {
      if (this.listener === listener) this.listener = null;
    };
  }

  snapshot(): ConversationStreamMessage {
    const s = this.state;
    return {
      type: "conversation.snapshot",
      seq: s.seq,
      conversation: s.conversation,
      messages: s.messages,
      hasMoreMessages: false,
      activeRun: s.activeRun,
      plans: s.plans,
      aliases: s.aliases,
      presence: s.presence ?? this.presence(true),
    };
  }

  private stamp(): string {
    return new Date(this.now()).toISOString();
  }

  private nextId(kind: string): string {
    this.counter += 1;
    return `demo-${kind}-${this.counter}`;
  }

  private push(frame: ConversationStreamMessage): void {
    const next = applyConversationStreamMessage(this.state, frame);
    if (next) this.state = next;
    this.listener?.onMessage(frame);
  }

  /** A sequenced event (its seq is the next one). */
  private event(frame: DistributiveOmit<SequencedFrame, "seq">): void {
    this.push({ ...frame, seq: this.state.seq + 1 } as ConversationStreamMessage);
  }

  private presence(online: boolean): WorkerPresence {
    const at = this.stamp();
    return {
      online,
      lastSeenAt: at,
      workers: online
        ? [
            {
              workerId: "demo-mac",
              capabilities: [
                "chat.turn",
                "content.generate",
                "content.render",
                "content.check",
                "canvas.apply",
                "image.generate",
              ],
              concurrency: 1,
              connectedAt: at,
              lastSeenAt: at,
              draining: false,
            },
          ]
        : [],
      currentJobs: [],
      queueLength: 0,
    };
  }

  private message(id: string): Message | undefined {
    return this.state.messages.find((m) => m.id === id);
  }

  // --- agent steps ------------------------------------------------------------------------------

  /** Play one of the script's agent steps (user steps: `playUserStep`). */
  playAgentStep(step: DemoStep): void {
    switch (step.do) {
      case "connection":
        this.connectionValue = step.state;
        this.listener?.onStatus?.(
          step.state === "live" ? "open" : step.state === "waiting" ? "closed" : "connecting",
        );
        return;
      case "presence":
        this.push({ type: "presence", presence: this.presence(step.online) });
        this.publishJobs();
        return;
      case "run":
        this.setRun(step.status);
        return;
      case "reply":
        if (step.status === "streaming") this.startReply();
        else this.endReply(step.status);
        return;
      case "part":
        this.addPart(step.key, step.part);
        return;
      case "set":
        this.setPart(step.key, step.part);
        return;
      case "stream":
        // Played whole here; the player sends it in chunks with `streamText`.
        this.streamText(step.key, step.text);
        return;
      case "plan":
        this.showPlan(step.id);
        return;
      case "planGeneration":
        this.setGeneration(step.id, step.status);
        return;
      case "batch":
        for (const one of step.steps) this.playAgentStep(one);
        return;
      case "job":
        this.setJob(step);
        return;
      case "post":
        if (step.ready) this.ready.add(step.id);
        else this.ready.delete(step.id);
        this.refresh();
        return;
      case "picture":
        this.pictureMessage(step.approvalId, step.text);
        return;
      case "system":
        this.event({
          type: "message.created",
          message: this.newMessage("system", "complete", [{ type: "text", text: step.text }], null),
        });
        return;
      default:
        return;
    }
  }

  private newMessage(
    role: Message["role"],
    status: Message["status"],
    parts: MessagePart[],
    runId: string | null,
  ): Message {
    const at = this.stamp();
    return {
      id: this.nextId("message"),
      conversationId: this.conversationId,
      role,
      status,
      runId,
      parts,
      mentions: [],
      entityMentions: [],
      createdAt: at,
      updatedAt: at,
    };
  }

  private newRun(status: AgentRun["status"]): AgentRun {
    const at = this.stamp();
    const trigger = [...this.state.messages].reverse().find((m) => m.role === "user");
    return {
      id: this.nextId("run"),
      conversationId: this.conversationId,
      triggerMessageId: trigger?.id ?? "demo-none",
      jobId: null,
      status,
      attempt: status === "running" ? 1 : 0,
      model: null,
      effort: null,
      usage: null,
      error: null,
      createdAt: at,
      updatedAt: at,
      startedAt: status === "running" ? at : null,
      finishedAt: null,
    };
  }

  private setRun(status: AgentRun["status"]): void {
    const active = this.state.activeRun;
    if (status === "queued" || status === "running") {
      if (active?.status === status) return;
      const run = active
        ? {
            ...active,
            status,
            attempt: 1,
            startedAt: status === "running" ? this.stamp() : null,
            updatedAt: this.stamp(),
          }
        : this.newRun(status);
      this.event({ type: "run.updated", run });
      return;
    }
    if (!active) return;
    this.event({
      type: "run.updated",
      run: { ...active, status, updatedAt: this.stamp(), finishedAt: this.stamp() },
    });
    this.flushQueue();
  }

  private startReply(): void {
    const message = this.newMessage("assistant", "streaming", [], this.state.activeRun?.id ?? null);
    this.reply = message.id;
    this.keys = new Map();
    this.event({ type: "message.created", message });
  }

  private endReply(status: "complete" | "failed" | "cancelled"): void {
    const message = this.reply ? this.message(this.reply) : undefined;
    if (message?.status !== "streaming") return;
    this.event({
      type: "message.updated",
      message: { ...message, status, updatedAt: this.stamp() },
    });
  }

  private replyMessage(): Message {
    const existing = this.reply ? this.message(this.reply) : undefined;
    if (existing) return existing;
    this.startReply();
    return this.message(this.reply as string) as Message;
  }

  private addPart(key: string, part: MessagePart): void {
    const message = this.replyMessage();
    const index = message.parts.length;
    this.keys.set(key, index);
    if (part.type === "approval_request") {
      this.announced.add(part.approvalId);
      const approval = this.approvals.get(part.approvalId);
      if (approval) this.approvals.set(approval.id, { ...approval, messageId: message.id });
    }
    this.event({ type: "part.added", messageId: message.id, index, part: clone(part) });
  }

  private setPart(key: string, part: MessagePart): void {
    const index = this.keys.get(key);
    if (index === undefined || !this.reply) {
      this.addPart(key, part);
      return;
    }
    this.event({ type: "part.updated", messageId: this.reply, index, part: clone(part) });
  }

  /** Grow the reply's text part `key` (a new part the first time). */
  streamText(key: string, text: string): void {
    if (!text) return;
    const message = this.replyMessage();
    let index = this.keys.get(key);
    if (index === undefined) {
      index = message.parts.length;
      this.keys.set(key, index);
    }
    this.event({ type: "text.delta", messageId: message.id, index, text });
  }

  private scriptPlan(id: string): Plan | undefined {
    return this.state.plans.find((p) => p.id === id) ?? this.script.plans.find((p) => p.id === id);
  }

  private showPlan(id: string): void {
    const plan = this.script.plans.find((p) => p.id === id);
    if (!plan) return;
    this.event({
      type: "plan.updated",
      plan: { ...clone(plan), runId: this.state.activeRun?.id ?? null, updatedAt: this.stamp() },
    });
  }

  private setGeneration(id: string, status: "queued" | "running" | "succeeded"): Plan | null {
    const plan = this.state.plans.find((p) => p.id === id);
    if (!plan) return null;
    const next: Plan = {
      ...plan,
      updatedAt: this.stamp(),
      items: plan.items.map((item) =>
        item.status === "accepted" && item.generate !== false
          ? { ...item, generation: { jobId: `demo-job-${item.id}`, status, error: null } }
          : item,
      ),
    };
    this.event({ type: "plan.updated", plan: next });
    return next;
  }

  // --- the API the chat calls ---------------------------------------------------------------------

  send(body: UserMessageCreate): UserMessageResult {
    this.calls.push("send");
    this.lastUser = clone(body);
    const text = body.text?.trim() ?? "";
    const attachments: { assetId: string; alias?: string }[] =
      body.attachments ?? body.attachmentAssetIds?.map((assetId) => ({ assetId })) ?? [];
    const parts: MessagePart[] = text ? [{ type: "text", text }] : [];
    const added: ConversationAlias[] = [];
    const messageId = this.nextId("message");
    for (const attachment of attachments) {
      const image = this.script.images.find((i) => i.id === attachment.assetId);
      const known = this.state.aliases.find((a) => a.assetId === attachment.assetId);
      const alias =
        known ??
        this.newAlias(
          attachment.assetId,
          attachment.alias ?? this.freeAlias(added),
          image?.width ?? null,
          image?.height ?? null,
          image?.filename ?? null,
          messageId,
        );
      if (!known) added.push(alias);
      parts.push({
        type: "attachment",
        assetId: attachment.assetId,
        kind: "image",
        mimeType: image?.real ? "image/png" : "image/svg+xml",
        width: image?.width ?? null,
        height: image?.height ?? null,
        filename: image?.filename ?? null,
        alias: alias.alias,
        aliasId: alias.id,
      });
    }
    if (added.length > 0) {
      this.event({
        type: "conversation.updated",
        conversation: { ...this.state.conversation, updatedAt: this.stamp() },
        aliases: added,
      });
    }
    const at = this.stamp();
    const message: Message = {
      id: messageId,
      conversationId: this.conversationId,
      role: "user",
      status: "complete",
      runId: null,
      parts,
      mentions: resolveAliasMentions(text, this.state.aliases),
      entityMentions: this.entityMentions(text),
      createdAt: at,
      updatedAt: at,
    };
    this.event({ type: "message.created", message });
    const run = this.newRun("queued");
    this.event({ type: "run.updated", run });
    return { message, run, replayed: false };
  }

  private freeAlias(added: ConversationAlias[]): string {
    const used = new Set([...this.state.aliases, ...added].map((a) => a.alias));
    if (!used.has("image")) return "image";
    let n = 1;
    while (used.has(`image-${n}`)) n += 1;
    return `image-${n}`;
  }

  private newAlias(
    assetId: string,
    alias: string,
    width: number | null,
    height: number | null,
    filename: string | null,
    messageId: string,
  ): ConversationAlias {
    const at = this.stamp();
    return {
      id: this.nextId("alias"),
      conversationId: this.conversationId,
      alias,
      previousAliases: [],
      assetId,
      kind: "image",
      mimeType: this.script.images.find((i) => i.id === assetId)?.real
        ? "image/png"
        : "image/svg+xml",
      width,
      height,
      filename,
      contentPath: `/api/assets/${assetId}/content`,
      messageId,
      createdAt: at,
      updatedAt: at,
    };
  }

  /** `@slug` of the script's products and posts, in text order. */
  private entityMentions(text: string): MessageEntityMention[] {
    const found: MessageEntityMention[] = [];
    const named: { kind: "product" | "content"; id: string; slug: string }[] = [
      ...this.script.products.map((p) => ({ kind: "product" as const, id: p.id, slug: p.slug })),
      ...this.script.posts.map((p) => ({ kind: "content" as const, id: p.id, slug: p.slug })),
    ];
    for (const entity of named) {
      const token = `@${entity.slug}`;
      let from = text.indexOf(token);
      while (from >= 0) {
        const after = text[from + token.length] ?? "";
        if (!/[a-z0-9-]/i.test(after) || after === "")
          found.push({
            kind: entity.kind,
            id: entity.id,
            name: entity.slug,
            start: from,
            end: from + token.length,
          });
        from = text.indexOf(token, from + token.length);
      }
    }
    return found.sort((a, b) => a.start - b.start);
  }

  /** What `@` offers: the script's products, and its posts that have a design. */
  mentionCandidates(): MentionCandidate[] {
    return [
      ...this.script.products.map((p) => ({
        kind: "product" as const,
        id: p.id,
        slug: p.slug,
        label: p.label,
        imageAssetId: p.imageAssetId,
        detail: p.detail,
        pendingApprovals: 0,
      })),
      ...this.script.posts
        .filter((p) => this.ready.has(p.id))
        .map((p) => ({
          kind: "content" as const,
          id: p.id,
          slug: p.slug,
          label: p.title,
          imageAssetId: p.slides[0] ?? null,
          detail: p.status,
          pendingApprovals: 0,
          contentType: p.type,
        })),
    ];
  }

  estimate(count: number): GenerationEstimate {
    return {
      count,
      perItemSeconds: 90,
      totalSeconds: 90 * count,
      basis: "history",
      sampleSize: 12,
      defaultsAsOf: "2026-12-01",
      perItemUsd: 0.04,
      textUsd: 0,
      imageSlots: 2,
      reels: 0,
      perReelSeconds: 0,
    } as GenerationEstimate;
  }

  answerAll(
    messageId: string,
    batch: { answers?: QuestionAnswerCreate[]; skipped?: string[] },
  ): QuestionAnswerResult {
    this.calls.push("answers");
    const message = this.message(messageId);
    if (!message) throw new Error("Test senaryosu: mesaj yok.");
    const at = this.stamp();
    const answers = new Map<string, NonNullable<QuestionPart["answer"]>>();
    for (const a of batch.answers ?? []) {
      answers.set(a.questionId, {
        optionIds: a.optionIds ?? [],
        text: a.text?.trim() ? a.text.trim() : null,
        answeredAt: at,
      });
    }
    for (const id of batch.skipped ?? []) {
      answers.set(id, { optionIds: [], text: null, answeredAt: at, skipped: true });
    }
    message.parts.forEach((part, index) => {
      if (part.type !== "question" || part.answer !== null) return;
      const answer = answers.get(part.questionId);
      if (!answer) return;
      this.event({ type: "part.updated", messageId, index, part: { ...part, answer } });
    });
    this.card = null;
    return { message: this.message(messageId) as Message, run: null };
  }

  consent(messageId: string, decision: ConsentDecisionCreate): ConsentDecisionResult {
    this.calls.push("consent");
    const message = this.message(messageId);
    if (!message) throw new Error("Test senaryosu: mesaj yok.");
    message.parts.forEach((part, index) => {
      if (part.type !== "consent" || part.consentId !== decision.consentId) return;
      if (part.state !== "pending") return;
      this.event({
        type: "part.updated",
        messageId,
        index,
        part: { ...part, state: decision.allow ? "allowed" : "denied", decidedAt: this.stamp() },
      });
    });
    return { message: this.message(messageId) as Message };
  }

  acceptPlan(id: string): Plan {
    this.calls.push("plan.accept");
    const plan = this.scriptPlan(id);
    if (!plan) throw new Error("Test senaryosu: plan yok.");
    const next: Plan = {
      ...plan,
      status: "accepted",
      decidedAt: this.stamp(),
      updatedAt: this.stamp(),
      items: plan.items.map((item) => ({
        ...item,
        status: "accepted",
        contentId: item.generate === false ? null : (this.script.planPosts[item.id] ?? null),
      })),
    };
    this.event({ type: "plan.updated", plan: next });
    return next;
  }

  generatePlan(id: string): PlanGenerateResult {
    this.calls.push("plan.generate");
    const plan = this.setGeneration(id, "queued");
    if (!plan) throw new Error("Test senaryosu: plan yok.");
    // Each post's design job, in line (the board's tiles follow them).
    for (const item of plan.items) {
      if (!item.generation || !item.contentId) continue;
      this.setJob({
        do: "job",
        id: item.generation.jobId,
        type: "content.generate",
        status: "queued",
        contentId: item.contentId,
      });
    }
    return { plan, jobs: [], skipped: [] };
  }

  rejectPlan(id: string): Plan {
    this.calls.push("plan.reject");
    const plan = this.scriptPlan(id);
    if (!plan) throw new Error("Test senaryosu: plan yok.");
    const next: Plan = { ...plan, status: "rejected", decidedAt: this.stamp() };
    this.event({ type: "plan.updated", plan: next });
    return next;
  }

  cancelRun(runId: string): AgentRun {
    this.calls.push("cancel");
    const active = this.state.activeRun;
    if (!active || active.id !== runId) throw new Error("Test senaryosu: çalışan yanıt yok.");
    this.endReply("cancelled");
    this.setRun("cancelled");
    return { ...active, status: "cancelled" };
  }

  approval(id: string): ApprovalRequest {
    const found = this.approvals.get(id);
    if (!found) throw Object.assign(new Error("Test senaryosu: onay kaydı yok."), { status: 404 });
    return found;
  }

  /** The picture cards the chat has shown so far. */
  approvalList(): ApprovalRequest[] {
    return [...this.approvals.values()].filter((a) => this.announced.has(a.id));
  }

  decideApproval(
    id: string,
    decision:
      | { kind: "approve"; assetId?: string | null }
      | { kind: "reject" }
      | { kind: "regenerate" },
  ): ApprovalActionResult {
    this.calls.push(`approval.${decision.kind}`);
    const approval = this.approval(id);
    const at = this.stamp();
    const next: ApprovalRequest =
      decision.kind === "approve"
        ? {
            ...approval,
            status: "approved",
            approvedAssetId: decision.assetId ?? approval.assetIds[0] ?? null,
            decidedAt: at,
            updatedAt: at,
          }
        : {
            ...approval,
            status: decision.kind === "reject" ? "rejected" : "superseded",
            decidedAt: at,
            updatedAt: at,
          };
    this.approvals.set(id, next);
    this.refresh();
    return { approval: next, content: null, product: null, job: null };
  }

  private post(id: string): DemoPost {
    const post = this.script.posts.find((p) => p.id === id);
    if (!post) throw Object.assign(new Error("Test senaryosu: post yok."), { status: 404 });
    return post;
  }

  content(id: string): Content {
    const post = this.post(id);
    const at = this.script.createdAt;
    return {
      id: post.id,
      brandId: this.script.conversation.brandId,
      type: post.type,
      title: post.title,
      brief: "",
      status: post.status,
      targetPlatforms: ["instagram"],
      caption: "",
      // No design until the demo made it: its frame shows instead of a cover.
      currentVersion: this.ready.has(post.id)
        ? { id: `${post.id}-v1`, version: 1, contentHash: "0".repeat(64) }
        : null,
      approval: null,
      createdAt: at,
      updatedAt: at,
      pendingApprovals: this.approvalList().filter(
        (a) => a.contentId === post.id && a.status === "pending",
      ).length,
    };
  }

  version(id: string, version: number): ContentVersion {
    const post = this.post(id);
    const at = this.script.createdAt;
    return {
      id: `${post.id}-v${version}`,
      contentId: post.id,
      version,
      origin: "generated",
      contentHash: "0".repeat(64),
      slideCount: post.slides.length,
      note: null,
      jobId: null,
      createdAt: at,
      updatedAt: at,
      slides: post.slides.map((assetId) => ({
        html: "",
        width: post.width,
        height: post.height,
        renderedAssetId: assetId,
        layers: null,
      })),
    };
  }

  // --- the simulated user, headless ---------------------------------------------------------------

  /**
   * Play a user step without the screen (the iPhone's tests do the same in Swift; on the Mac this
   * is the fallback when the step's control is not on screen). Returns false when there was
   * nothing to act on.
   */
  playUserStep(step: DemoStep): boolean {
    switch (step.do) {
      case "user": {
        const body: UserMessageCreate = {
          text: step.text,
          ...(step.attach?.length
            ? { attachments: step.attach.map((assetId) => ({ assetId })) }
            : {}),
        };
        if (this.state.activeRun) this.queue.push(body);
        else this.send(body);
        return true;
      }
      case "pick":
      case "other":
      case "type":
      case "next":
      case "send":
      case "skip":
        return this.fillCard(step);
      case "consent": {
        for (const message of [...this.state.messages].reverse()) {
          const part = message.parts.find((p) => p.type === "consent" && p.state === "pending");
          if (part?.type === "consent") {
            this.consent(message.id, { consentId: part.consentId, allow: step.allow });
            return true;
          }
        }
        return false;
      }
      case "acceptPlan": {
        const plan = this.state.plans.find((p) => p.status === "proposed" || p.status === "draft");
        if (!plan) return false;
        this.acceptPlan(plan.id);
        if (step.generate) this.generatePlan(plan.id);
        return true;
      }
      case "approve": {
        const pending =
          step.id && this.approvals.get(step.id)?.status === "pending"
            ? step.id
            : this.pendingApprovalId();
        if (!pending) return false;
        const approval = this.approval(pending);
        const assetId = step.pick ? (approval.assetIds[step.pick - 1] ?? null) : null;
        this.decideApproval(pending, { kind: "approve", assetId });
        return true;
      }
      case "keep": {
        if (this.approvals.get(step.approvalId)?.status !== "pending") return false;
        this.decideApproval(step.approvalId, { kind: step.keep ? "approve" : "reject" });
        return true;
      }
      case "retryJob": {
        const job = this.jobs.get(step.id);
        if (job?.status !== "failed" || this.jobs.has(`${step.id}-retry`)) return false;
        this.retryJob(step.id);
        return true;
      }
      case "retry":
        if (!this.lastUser || this.state.activeRun) return false;
        this.send(this.lastUser);
        return true;
      case "stop": {
        const run = this.state.activeRun;
        if (!run) return false;
        this.cancelRun(run.id);
        return true;
      }
      default:
        return false;
    }
  }

  /** The first approval card of the transcript still waiting for the owner. */
  pendingApprovalId(): string | null {
    for (const message of this.state.messages) {
      for (const part of message.parts) {
        if (part.type !== "approval_request") continue;
        const approval = this.approvals.get(part.approvalId);
        // A picture asked on its own is kept or deleted from its menu, not approved.
        const own = approval && !approval.contentId && approval.kind !== "product_photo_upgrade";
        if (approval?.status === "pending" && !own) return part.approvalId;
      }
    }
    return null;
  }

  private flushQueue(): void {
    const next = this.queue.shift();
    if (next) this.send(next);
  }

  private fillCard(step: DemoStep): boolean {
    const open = openCard(this.state.messages);
    if (!open) return false;
    if (this.card?.messageId !== open.message.id) {
      this.card = { messageId: open.message.id, page: 0, drafts: {} };
    }
    const card = this.card;
    const question = open.questions[Math.min(card.page, open.questions.length - 1)] as QuestionPart;
    const draft = card.drafts[question.questionId] ?? { optionIds: [], text: "", skipped: false };
    card.drafts[question.questionId] = draft;
    switch (step.do) {
      case "pick":
        draft.optionIds = question.mode === "single" ? step.options.slice(0, 1) : [...step.options];
        return true;
      case "other":
        if (question.mode === "single") draft.optionIds = [];
        draft.text = step.text;
        return true;
      case "type":
        draft.text = step.text;
        return true;
      case "skip":
        draft.skipped = true;
        break;
      default:
        break;
    }
    if (step.do !== "send" && card.page < open.questions.length - 1) {
      card.page += 1;
      return true;
    }
    const answers: QuestionAnswerCreate[] = [];
    const skipped: string[] = [];
    for (const q of open.questions) {
      const d = card.drafts[q.questionId];
      if (!d || d.skipped || (d.optionIds.length === 0 && !d.text.trim()))
        skipped.push(q.questionId);
      else
        answers.push({
          questionId: q.questionId,
          optionIds: d.optionIds,
          ...(d.text.trim() ? { text: d.text.trim() } : {}),
        });
    }
    this.answerAll(open.message.id, { answers, skipped });
    return true;
  }
}

type SequencedFrame = Extract<ConversationStreamMessage, { seq: number }> & {
  type:
    | "message.created"
    | "message.updated"
    | "part.added"
    | "part.updated"
    | "text.delta"
    | "run.updated"
    | "plan.updated"
    | "conversation.updated";
};

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
