// The conversation as turns (pure values, tested without views; 2026-12-10, Burak: "yama üstüne
// yama değil, her şey tek yapıdan çıksın"). A turn is the owner's message, the agent's replies in
// their order, what the turn produced — its posts, pictures, plan and other jobs, each once, in
// one place at the end of the turn — and, on the last turn, what the agent does now. Where one
// turn ends is decided here only.
//
// What a turn produced comes from its messages (`content_ref`, `approval_request`,
// `plan_proposal`): it stays when the app opens the chat again. The live job list only says what
// is being made right now; a job finds its turn by what it names (its post, its picture's card,
// the picture "Yeniden üret" replaced), else by when it was queued (inside the run of the turn
// that asked for it: a message written while a reply runs waits until the reply ends).
import {
  type ApprovalRequest,
  type ContentType,
  type ConversationAlias,
  isTerminalJobStatus,
  type Job,
  type Message,
  type MessageEntityMention,
  type MessageMention,
  type Plan,
  type PlanItem,
  resolveAliasMentions,
} from "@studio/contract";
import { designedItems, generationNotStarted, handMadeOnly } from "../features/posts/plan-model.ts";
import {
  jobApprovalId,
  jobContentId,
  jobConversationId,
  pictureRole,
  pictureTarget,
} from "./job-follow.ts";
import {
  type AssistantBlock,
  type ChatImage,
  chatImage,
  liveMessageId,
  plainText,
  type QueuedState,
  replyBlocks,
  type TranscriptInput,
  type WorkingItem,
  workingItem,
} from "./transcript.ts";
import { isTaskStep, type TaskCard, taskCard, toldByTasks } from "./turn-tasks.ts";

export interface TurnsInput extends TranscriptInput {
  /** The conversation (the jobs it asked for name it). */
  conversationId?: string | null;
  /** The live job list: what waits or runs now (finished work is in the messages). */
  jobs?: readonly Job[];
  /** The picture cards loaded so far, by id (what they are for, their decision). */
  approvals?: ReadonlyMap<string, ApprovalRequest>;
}

/** A product's state: in line, being made, failed, or done (nothing of it waits or runs). */
export type ProductState = "queued" | "making" | "failed" | "done";

/**
 * Which stage of a post is at work (2026-12-10, Burak's Figma "Sohbette üretim akışı"): its
 * design (purple), its picture (orange, under the finished design), its placing and checks
 * (a teal scan over the post).
 */
export type PostStage = "design" | "picture" | "checks";

const STAGE_TYPES: Record<PostStage, ReadonlySet<string>> = {
  design: new Set(["content.generate", "canvas.create", "canvas.session"]),
  picture: new Set(["image.generate", "image.batch_submit"]),
  checks: new Set(["canvas.apply", "content.render", "content.check", "content.details"]),
};

/** The first stage with a job waiting or running, in their order; null: none. */
export function postStage(jobs: readonly Job[]): PostStage | null {
  const active = jobs.filter((j) => !isTerminalJobStatus(j.status));
  for (const stage of ["design", "picture", "checks"] as const)
    if (active.some((j) => STAGE_TYPES[stage].has(j.type))) return stage;
  return null;
}

/** A post the turn made or changed (`content_ref`, or its design job while it runs). */
export interface PostCell {
  kind: "post";
  key: string;
  contentId: string;
  /** The message that named it (go to message). */
  messageId: string | null;
  /**
   * Its jobs show here: the last place the chat names the post. An earlier place shows the post
   * as it is now, never a second frame of the same job.
   */
  live: boolean;
  state: ProductState;
  /** The job a failure retries, or the one at work (its stall shows). */
  job: Job | null;
  /** Its stage at work while it is being made (null: in line, failed or done). */
  stage: PostStage | null;
  /** What it is before the post loads (its design job): the frame's shape. */
  type: ContentType | null;
  /** The version the message named (an earlier place shows that one; the live place the latest). */
  version: number | null;
}

/** A picture asked on its own (an `approval_request` with no post, or its job while it runs). */
export interface PictureCell {
  kind: "picture";
  /** Its place in the grid: a frame turns into its picture without moving. */
  key: string;
  state: ProductState;
  assetId: string | null;
  /** Its name in the chat (@gorsel-3), once it has one. */
  alias: ConversationAlias | null;
  /**
   * The name it will get while it is still being made ("gorsel-6"): names are given in the order
   * pictures arrive and the grid fills from the left, so a frame's place tells its name.
   */
  expectedAlias: string | null;
  approvalId: string | null;
  /** The owner's decision on it (its card loaded), else null. */
  decision: ApprovalRequest["status"] | null;
  job: Job | null;
  /** The frame's shape ("9 / 16"). */
  ratio: string;
  messageId: string | null;
}

export type Cell = PostCell | PictureCell;

/** One post of an accepted plan, from the start (in line) to ready. */
export interface PlanTile {
  item: PlanItem;
  state: ProductState;
  /** Why it failed. */
  detail: string | null;
  job: Job | null;
  /** Its stage at work while it is being made (null: in line, failed or done). */
  stage: PostStage | null;
  /** Its product pictures' cards (opened from its tile). */
  approvalIds: string[];
  /**
   * Its pictures wait in the Gemini Batch API ("Toplu üretimde bekliyor", Faz 5): the
   * `image.batch_submit` job that sent them ("Şimdi üret" queues them the usual way). Absent: no.
   */
  batch?: BatchWait | null;
  /** Why its picture is made the usual way after all (`batchNote` of its picture job). */
  batchNote?: string | null;
}

/** A post's pictures waiting in the Batch API. */
export interface BatchWait {
  /** The `image.batch_submit` job. */
  job: Job;
  /** The pictures it sent (slot and the `image.generate` payload). */
  items: { slotId: string; payload: Record<string, unknown> }[];
}

/**
 * The post's pictures waiting in the Batch API: its last `image.batch_submit` sent them
 * (`output.waiting`) and no picture job of the post came after it. Null otherwise.
 */
export function batchWaitOf(jobs: readonly Job[]): BatchWait | null {
  const submits = jobs.filter((j) => j.type === "image.batch_submit").sort(oldestFirst);
  const last = submits.at(-1);
  if (last?.status !== "succeeded") return null;
  const output = (last.output ?? {}) as { waiting?: unknown; slotIds?: unknown };
  if (output.waiting !== true) return null;
  const since = ms(last.createdAt);
  if (jobs.some((j) => j.type === "image.generate" && ms(j.createdAt) >= since)) return null;
  const payload = (last.payload ?? {}) as { items?: unknown };
  const waiting = Array.isArray(output.slotIds) ? new Set(output.slotIds as unknown[]) : null;
  const items = (Array.isArray(payload.items) ? payload.items : []).flatMap((raw) => {
    const item = (raw ?? {}) as { slotId?: unknown; payload?: unknown };
    if (typeof item.slotId !== "string" || !item.payload || typeof item.payload !== "object")
      return [];
    if (waiting && !waiting.has(item.slotId)) return [];
    return [{ slotId: item.slotId, payload: item.payload as Record<string, unknown> }];
  });
  return items.length > 0 ? { job: last, items } : null;
}

export interface PlanProduct {
  key: string;
  plan: Plan;
  tiles: PlanTile[];
}

export interface TurnProducts {
  /** Accepted plans: one production board each. */
  plans: PlanProduct[];
  /** Posts and pictures, side by side in one grid. */
  cells: Cell[];
  /** The picture cards of the turn's posts (and of no post or picture: a product photo). */
  approvals: CardEntry[];
  /** Jobs of no post, picture or plan (a label read, a tool installed), oldest first. */
  jobs: Job[];
}

/** A picture card in the chat: its request and the message that carries it. */
export interface CardEntry {
  approvalId: string;
  messageId: string;
}

export interface UserEntry {
  id: string;
  /** When it was sent. */
  at: string;
  text: string;
  mentions: MessageMention[];
  /** `@product` / `@post` references the server resolved. */
  entityMentions: MessageEntityMention[];
  images: ChatImage[];
  /** A customer conversation: the customer (`client`) or the agency's reply (`agency`). */
  authorKind: "client" | "agency" | null;
}

export type Reply =
  | {
      kind: "assistant";
      key: string;
      message: Message;
      blocks: AssistantBlock[];
      copyText: string;
      isStreaming: boolean;
    }
  | { kind: "event"; key: string; id: string; text: string };

export interface Turn {
  key: string;
  /** The owner's message that opened it (null: what came before the first one). */
  user: UserEntry | null;
  /** The agent's replies and the conversation's notices, in message order. */
  replies: Reply[];
  products: TurnProducts;
  /** What it makes, told as one task list (null: it makes nothing, or a plan's board tells it). */
  tasks: TaskCard | null;
  /** What the agent does now (the last turn, while a reply runs). */
  working: WorkingItem | null;
  /** Every message the turn shows (go to message finds it here). */
  messageIds: string[];
  /**
   * Its messages nothing of the turn is drawn for (a reply whose plan became the board, a card
   * replaced by "Yeniden üret"): go to message lands on the products.
   */
  quietMessageIds: string[];
}

export type ChatItem =
  | { kind: "loading"; key: string; trouble: boolean }
  | { kind: "empty"; key: string }
  | { kind: "turn"; key: string; turn: Turn }
  | {
      kind: "queued";
      key: string;
      id: string;
      text: string;
      images: ChatImage[];
      state: QueuedState;
      canEdit: boolean;
      sendNow: boolean;
    };

/** Jobs that make or change a post: while one waits or runs, the post is being made. */
const MAKING_TYPES: ReadonlySet<string> = new Set([
  "content.generate",
  "content.render",
  "content.check",
  "content.details",
  "canvas.apply",
  "canvas.create",
  "canvas.session",
  "image.generate",
  "image.batch_submit",
]);
/** Jobs whose failure leaves the post without its design or picture. */
const FAILING_TYPES: ReadonlySet<string> = new Set([
  "content.generate",
  "content.render",
  "canvas.apply",
  "canvas.create",
  "image.generate",
]);

const ms = (iso: string | null | undefined) => (iso ? Date.parse(iso) : Number.NaN);
const oldestFirst = (a: Job, b: Job) =>
  ms(a.createdAt) - ms(b.createdAt) || a.id.localeCompare(b.id);

/** "9:16" → "9 / 16"; a width and height near a usual shape → that shape. */
export function frameRatio(
  asked: string | null | undefined,
  size?: { width: number | null; height: number | null } | null,
): string {
  const m = /^(\d+):(\d+)$/.exec(asked ?? "");
  if (m) return `${m[1]} / ${m[2]}`;
  if (size?.width && size.height) {
    const ratio = size.width / size.height;
    // A generated 9:16 picture is 1536×2752 (0.558): the same frame as while it was made.
    for (const [w, h] of [
      [9, 16],
      [4, 5],
      [1, 1],
      [3, 4],
      [2, 3],
      [16, 9],
      [5, 4],
      [4, 3],
      [3, 2],
    ] as const) {
      if (Math.abs(ratio / (w / h) - 1) < 0.03) return `${w} / ${h}`;
    }
    return `${size.width} / ${size.height}`;
  }
  return "4 / 5";
}

/** A post's frame in the chat: a story or a reel 9:16, the rest 4:5. */
export function typeRatio(type: string | null | undefined): string {
  return type === "story" || type === "reel" ? "9 / 16" : "4 / 5";
}

/** The number of a picture's first name (@gorsel-3 → 3): the order the pictures arrived in. */
export function aliasNumber(alias: Pick<ConversationAlias, "alias" | "previousAliases">): number {
  const first = alias.previousAliases[0] ?? alias.alias;
  const m = /-(\d+)$/.exec(first);
  return m ? Number(m[1]) : Number.POSITIVE_INFINITY;
}

function userEntry(message: Message, aliases: ConversationAlias[]): UserEntry {
  const text = plainText(message);
  return {
    id: message.id,
    at: message.createdAt,
    text,
    mentions: message.mentions ?? resolveAliasMentions(text, aliases),
    entityMentions: message.entityMentions ?? [],
    images: message.parts.flatMap((p) => (p.type === "attachment" ? [chatImage(p, aliases)] : [])),
    authorKind: message.authorKind ?? null,
  };
}

/** A picture's own message (the server's words and its card): the card says it all. */
function isPictureMessage(message: Message): boolean {
  return (
    message.parts.some((p) => p.type === "approval_request") &&
    message.parts.every((p) => p.type === "text" || p.type === "approval_request")
  );
}

interface PostRef {
  contentId: string;
  messageId: string | null;
  version: number | null;
}

interface CardRef extends CardEntry {
  /** Position in the transcript (the order cards arrived in). */
  order: number;
}

interface Draft {
  key: string;
  /** When it started (ms): its owner's message, else its first message. */
  at: number;
  user: UserEntry | null;
  replies: Reply[];
  messageIds: string[];
  posts: PostRef[];
  cards: CardRef[];
  /** Accepted plans shown as production boards here. */
  plans: Plan[];
  // Filled while the jobs and cards find their places:
  /** Posts whose last place in the chat is this turn (their jobs show here). */
  livePosts: Set<string>;
  pictureCards: CardRef[];
  pictureJobs: Job[];
  /** Cards shown with a post (its id) or in the turn's card list (null). */
  postCards: (CardRef & { contentId: string | null })[];
  jobs: Job[];
  postJobs: Map<string, Job[]>;
  jobPosts: PostRef[];
}

function draft(key: string, at: number, user: UserEntry | null): Draft {
  return {
    key,
    at,
    user,
    replies: [],
    messageIds: [],
    posts: [],
    cards: [],
    plans: [],
    livePosts: new Set(),
    pictureCards: [],
    pictureJobs: [],
    postCards: [],
    jobs: [],
    postJobs: new Map(),
    jobPosts: [],
  };
}

/**
 * The conversation as turns, then the messages waiting to be sent. Loading and empty states are
 * items of their own.
 */
export function buildTurns(input: TurnsInput): ChatItem[] {
  if (!input.hasState)
    return [{ kind: "loading", key: "loading", trouble: input.connectionTrouble ?? false }];
  const messages = input.messages ?? [];
  const aliases = input.aliases ?? [];
  const queue = input.queue ?? [];
  const live = liveMessageId(input);
  const drafts = splitTurns(messages, input, live);

  const working = workingItem(input, live);
  if (working && drafts.length === 0) drafts.push(draft("t-start", Number.NaN, null));

  placeProducts(drafts, input);

  const items: ChatItem[] = drafts.map((d, index) => {
    const turn = finishTurn(d, input, aliases, live);
    if (index === drafts.length - 1 && working) {
      // Waiting for the production the turn shows: its frames say it (one indicator per job).
      const waiting = working.phase.kind === "step" && working.phase.tool === "wait_jobs";
      // A production step's rows are the task card's: the line's "›" has no rows to open.
      const told =
        turn.tasks !== null && working.phase.kind === "step" && isTaskStep(working.phase.tool);
      turn.working =
        waiting && inProgress(turn.products)
          ? null
          : told
            ? { ...working, groupKey: null }
            : working;
    }
    return { kind: "turn", key: turn.key, turn };
  });
  if (messages.length === 0 && queue.length === 0 && !input.activeRun) {
    items.push({ kind: "empty", key: "empty" });
  }
  for (const queued of queue) {
    items.push({
      kind: "queued",
      key: `q-${queued.message.clientMessageId}`,
      id: queued.message.clientMessageId,
      text: queued.message.text,
      images: queued.message.attachments.map((a) => ({
        assetId: a.assetId,
        caption: a.alias ? `@${a.alias}` : null,
      })),
      state: queued.state,
      canEdit: queued.message.attachments.length === 0 && queued.state.kind !== "sending",
      sendNow: queued.sendNow,
    });
  }
  return items;
}

/** Each owner's message opens a turn; everything after it, until the next one, is the turn's. */
function splitTurns(messages: readonly Message[], input: TurnsInput, live: string | null) {
  const aliases = input.aliases ?? [];
  const drafts: Draft[] = [];
  let order = 0;
  for (const message of messages) {
    if (message.role === "user") {
      const turn = draft(`t-${message.id}`, ms(message.createdAt), userEntry(message, aliases));
      turn.messageIds.push(message.id);
      drafts.push(turn);
      continue;
    }
    let turn = drafts[drafts.length - 1];
    if (!turn) {
      turn = draft("t-start", ms(message.createdAt), null);
      drafts.push(turn);
    }
    turn.messageIds.push(message.id);
    if (message.role === "system") {
      const text = plainText(message).trim();
      if (text) turn.replies.push({ kind: "event", key: `m-${message.id}`, id: message.id, text });
      continue;
    }
    for (const part of message.parts) {
      if (part.type === "content_ref") {
        const ref = { contentId: part.contentId, messageId: message.id, version: part.version };
        const at = turn.posts.findIndex((p) => p.contentId === part.contentId);
        // A post named twice in a turn: once, as the later message named it.
        if (at >= 0) turn.posts[at] = ref;
        else turn.posts.push(ref);
      } else if (part.type === "approval_request") {
        turn.cards.push({ approvalId: part.approvalId, messageId: message.id, order: order++ });
      }
    }
    if (isPictureMessage(message)) continue;
    const blocks = replyBlocks(message, input, message.id === live);
    if (blocks.length === 0) continue;
    turn.replies.push({
      kind: "assistant",
      key: `m-${message.id}`,
      message,
      blocks,
      copyText: plainText(message).trim(),
      isStreaming: message.status === "streaming",
    });
  }
  takePlans(drafts);
  return drafts;
}

/**
 * A plan shows once, at its last card. Accepted and in production it is the turn's board (its
 * posts are its tiles); before that, or when its production did not start, it is the reply's card.
 */
function takePlans(drafts: Draft[]) {
  const last = new Map<string, string>();
  for (const turn of drafts)
    for (const reply of turn.replies)
      if (reply.kind === "assistant")
        for (const block of reply.blocks)
          if (block.kind === "plan") last.set(block.planId, reply.key);
  for (const turn of drafts) {
    for (const reply of turn.replies) {
      if (reply.kind !== "assistant") continue;
      reply.blocks = reply.blocks.filter((block) => {
        if (block.kind !== "plan") return true;
        if (last.get(block.planId) !== reply.key) return false;
        if (!onBoard(block)) return true;
        if (block.plan && !turn.plans.some((p) => p.id === block.planId))
          turn.plans.push(block.plan);
        return false;
      });
    }
    turn.replies = turn.replies.filter(
      (r) => r.kind !== "assistant" || r.blocks.length > 0 || r.isStreaming,
    );
  }
}

/** An accepted plan whose production started: the board follows it. */
function onBoard(block: Extract<AssistantBlock, { kind: "plan" }>): boolean {
  const plan = block.plan;
  return (
    plan !== null &&
    plan.status === "accepted" &&
    !block.generateError &&
    !block.busy &&
    !handMadeOnly(plan) &&
    !generationNotStarted(plan)
  );
}

/** The turn a job was queued in (by its time), else -1 (before the loaded messages). */
function turnAt(drafts: readonly Draft[], at: number): number {
  let found = -1;
  drafts.forEach((d, i) => {
    if (Number.isNaN(d.at) || d.at <= at) found = i;
  });
  return found;
}

/**
 * Every job and picture card goes to one turn: a post's to the post's last place, a picture's to
 * where its job was asked for, the rest of the conversation's jobs to the turn they were queued in.
 */
function placeProducts(drafts: Draft[], input: TurnsInput) {
  const conversationId = input.conversationId ?? null;
  const approvals = input.approvals ?? new Map<string, ApprovalRequest>();
  const aliases = input.aliases ?? [];
  const jobs = [...(input.jobs ?? [])].filter((j) => j.type !== "chat.turn").sort(oldestFirst);
  const jobsById = new Map(jobs.map((j) => [j.id, j]));
  const ours = (job: Job) => conversationId !== null && jobConversationId(job) === conversationId;
  // A retry takes the place of the job it retries (which no longer shows on its own).
  const retryOf = new Map<string, Job>();
  for (const job of jobs) {
    const original = retriedJob(job, jobs);
    if (original) retryOf.set(job.id, original);
  }
  const retried = new Set([...retryOf.values()].map((j) => j.id));
  const firstOf = (job: Job): Job => {
    let first = job;
    for (let next = retryOf.get(first.id); next; next = retryOf.get(first.id)) first = next;
    return first;
  };
  const queuedIn = (job: Job) => turnAt(drafts, ms(firstOf(job).createdAt));

  // Each post's places (a plan's board counts at the plan's turn); its jobs follow the last one.
  const postTurn = new Map<string, number>();
  const postPlaces = new Map<string, number[]>();
  const planPosts = new Set<string>();
  const place = (contentId: string, at: number) => {
    postTurn.set(contentId, at);
    const places = postPlaces.get(contentId) ?? [];
    if (!places.includes(at)) postPlaces.set(contentId, [...places, at]);
  };
  drafts.forEach((d, i) => {
    for (const plan of d.plans)
      for (const item of plan.items)
        if (item.contentId) {
          planPosts.add(item.contentId);
          place(item.contentId, i);
        }
    for (const post of d.posts) place(post.contentId, i);
  });
  /** A card of a post: at the post's place it was made for (the last one before the card). */
  const cardPlace = (contentId: string, home: number) => {
    const places = postPlaces.get(contentId) ?? [];
    return places.filter((at) => at <= home).at(-1) ?? places[0] ?? home;
  };

  const cards = drafts.flatMap((d, i) => d.cards.map((card) => ({ card, home: i })));
  const cardIds = new Set(cards.map((c) => c.card.approvalId));
  const byApproval = new Map<string, Job>();
  for (const job of jobs) {
    const id = jobApprovalId(job);
    if (id) byApproval.set(id, job);
  }
  /** "Yeniden üret": the new picture job → the card it replaced. */
  const replaced = new Map<string, string>();
  for (const approval of approvals.values())
    if (approval.regenerateJobId) replaced.set(approval.regenerateJobId, approval.id);
  const replacedOf = (job: Job | undefined, approval?: ApprovalRequest) => {
    const jobId = job?.id ?? approval?.sourceJobId ?? null;
    return (job && pictureTarget(job)?.supersedesId) || (jobId ? replaced.get(jobId) : undefined);
  };

  // The pictures' cards first: a regenerated picture goes where the one it replaced is.
  const pictureTurn = new Map<string, number>();
  const cardKinds = new Map<string, CardKind>();
  for (const { card, home } of cards) {
    const approval = approvals.get(card.approvalId);
    const job =
      byApproval.get(card.approvalId) ??
      (approval?.sourceJobId ? jobsById.get(approval.sourceJobId) : undefined);
    const kind = cardKind(card, approval, job, aliases);
    cardKinds.set(card.approvalId, kind);
    if (kind.kind !== "picture") continue;
    const old = replacedOf(job, approval);
    let at = home;
    if (old && pictureTurn.has(old)) at = pictureTurn.get(old) as number;
    else if (job) at = Math.max(Math.min(queuedIn(job), home), 0);
    pictureTurn.set(card.approvalId, at);
  }

  for (const job of jobs) {
    const contentId = jobContentId(job);
    if (contentId) {
      let at = postTurn.get(contentId);
      const asked = queuedIn(job);
      // A post the chat never named (a design the agent queued), or one revised in a later turn
      // ("başlığı büyüt"): the product of the turn that asked for it, from the moment it queued.
      const unnamed = at === undefined && MAKING_TYPES.has(job.type);
      const revised =
        at !== undefined &&
        asked > at &&
        job.type === "content.generate" &&
        !planPosts.has(contentId) &&
        !retryOf.has(job.id);
      if (ours(job) && (unnamed || revised) && asked >= 0) {
        at = asked;
        place(contentId, at);
        drafts[at]?.jobPosts.push({ contentId, messageId: null, version: null });
      }
      if (at !== undefined && at >= 0) {
        const map = (drafts[at] as Draft).postJobs;
        map.set(contentId, [...(map.get(contentId) ?? []), job]);
      } else if (ours(job)) {
        drafts[queuedIn(job)]?.jobs.push(job);
      }
      continue;
    }
    if (!ours(job)) continue;
    if (pictureRole(job) === "picture") {
      // Its card is in the chat: the card is the picture.
      const approvalId = jobApprovalId(job);
      if (approvalId && cardIds.has(approvalId)) continue;
      const old = replacedOf(job);
      const at = old && pictureTurn.has(old) ? (pictureTurn.get(old) as number) : queuedIn(job);
      drafts[at]?.pictureJobs.push(job);
      continue;
    }
    drafts[queuedIn(job)]?.jobs.push(job);
  }
  for (const d of drafts) {
    d.pictureJobs = d.pictureJobs.filter((j) => !retried.has(j.id));
    d.jobs = d.jobs.filter((j) => !retried.has(j.id));
  }

  for (const [contentId, at] of postTurn) drafts[at]?.livePosts.add(contentId);

  const moved = new Set<string>();
  for (const { card, home } of cards) {
    const kind = cardKinds.get(card.approvalId) as CardKind;
    let at = home;
    if (kind.kind === "picture") at = pictureTurn.get(card.approvalId) ?? home;
    else if (kind.kind === "post") at = cardPlace(kind.contentId, home);
    const host = drafts[at] ?? (drafts[home] as Draft);
    if (kind.kind === "picture") host.pictureCards.push(card);
    else host.postCards.push({ ...card, contentId: kind.kind === "post" ? kind.contentId : null });
    if (host !== drafts[home]) {
      if (!host.messageIds.includes(card.messageId)) host.messageIds.push(card.messageId);
      moved.add(card.messageId);
    }
  }
  // A picture's own message whose cards all went to another turn is no anchor of its first turn.
  for (const d of drafts) {
    d.messageIds = d.messageIds.filter(
      (id) =>
        !moved.has(id) ||
        d.replies.some((r) => (r.kind === "assistant" ? r.message.id : r.id) === id) ||
        d.posts.some((p) => p.messageId === id) ||
        d.pictureCards.some((c) => c.messageId === id) ||
        d.postCards.some((c) => c.messageId === id),
    );
  }
}

/**
 * "Yeniden dene": the failed job `job` queued again (the server copies its payload), else
 * undefined. `jobs` is oldest first.
 */
function retriedJob(job: Job, jobs: readonly Job[]): Job | undefined {
  const payload = JSON.stringify(job.payload);
  return jobs.findLast(
    (j) =>
      j.id !== job.id &&
      oldestFirst(j, job) < 0 &&
      j.type === job.type &&
      (j.status === "failed" || j.status === "cancelled") &&
      jobContentId(j) === jobContentId(job) &&
      JSON.stringify(j.payload) === payload,
  );
}

type CardKind = { kind: "picture" } | { kind: "post"; contentId: string } | { kind: "other" };

/**
 * What a picture card is for: a picture made on its own (it got a name in the chat, or its record
 * or job says it has no post), a post's picture, or something else (a product photo's upgrade, a
 * card not loaded yet: the turn's card list).
 */
function cardKind(
  card: CardRef,
  approval: ApprovalRequest | undefined,
  job: Job | undefined,
  aliases: readonly ConversationAlias[],
): CardKind {
  if (approval) {
    if (approval.contentId) return { kind: "post", contentId: approval.contentId };
    return approval.kind === "product_photo_upgrade" ? { kind: "other" } : { kind: "picture" };
  }
  if (aliases.some((a) => a.messageId === card.messageId)) return { kind: "picture" };
  if (job) {
    const role = pictureRole(job);
    const contentId = jobContentId(job);
    if (role === "post" && contentId) return { kind: "post", contentId };
    if (role === "picture") return { kind: "picture" };
  }
  return { kind: "other" };
}

/** The replies without what the turn's task card tells (a reply left with nothing goes). */
function withoutTold(replies: readonly Reply[], input: TurnsInput, live: string | null): Reply[] {
  return replies.flatMap((reply): Reply[] => {
    if (reply.kind !== "assistant") return [reply];
    // A plan card an earlier step took away (shown at its last place) stays away.
    const plans = new Set(reply.blocks.flatMap((b) => (b.kind === "plan" ? [b.key] : [])));
    const blocks = replyBlocks(reply.message, input, reply.message.id === live, toldByTasks).filter(
      (b) => b.kind !== "plan" || plans.has(b.key),
    );
    return blocks.length > 0 || reply.isStreaming ? [{ ...reply, blocks }] : [];
  });
}

function finishTurn(
  d: Draft,
  input: TurnsInput,
  aliases: readonly ConversationAlias[],
  live: string | null,
): Turn {
  const jobsById = new Map((input.jobs ?? []).map((j) => [j.id, j]));
  const cardsOf = (contentId: string | null) =>
    d.postCards.filter((c) => c.contentId !== null && c.contentId === contentId);
  const plans: PlanProduct[] = d.plans.map((plan) => ({
    key: `plan-${plan.id}`,
    plan,
    tiles: planTiles(plan, d.postJobs, jobsById, (id) => cardsOf(id).map((c) => c.approvalId)),
  }));
  const onTiles = new Set(plans.flatMap((p) => p.tiles.flatMap((t) => t.approvalIds)));
  const planPosts = new Set(
    d.plans.flatMap((p) => p.items.flatMap((i) => (i.contentId ? [i.contentId] : []))),
  );

  const cells: Cell[] = [];
  for (const post of [...d.posts, ...d.jobPosts]) {
    if (planPosts.has(post.contentId)) continue;
    const live = d.livePosts.has(post.contentId);
    cells.push(postCell(post, live ? (d.postJobs.get(post.contentId) ?? []) : [], live));
  }
  cells.push(...pictureCells(d, input, aliases));
  const approvals = d.postCards
    .filter((c) => !onTiles.has(c.approvalId))
    .map(({ approvalId, messageId }) => ({ approvalId, messageId }));

  // What the turn makes, as one task card: its production rows and decided permission go into it.
  const tasks = taskCard({
    key: d.key,
    cells,
    postJobs: d.postJobs,
    messages: d.replies.flatMap((r) => (r.kind === "assistant" ? [r.message] : [])),
    hasPlans: plans.length > 0,
  });
  if (tasks) d.replies = withoutTold(d.replies, input, live);

  const drawn = new Set<string>();
  if (d.user) drawn.add(d.user.id);
  for (const reply of d.replies)
    drawn.add(reply.kind === "assistant" ? reply.message.id : reply.id);
  for (const cell of cells) if (cell.messageId) drawn.add(cell.messageId);
  for (const card of approvals) drawn.add(card.messageId);
  return {
    key: d.key,
    user: d.user,
    replies: d.replies,
    products: { plans, cells, approvals, jobs: [...d.jobs].sort(oldestFirst) },
    tasks,
    working: null,
    messageIds: d.messageIds,
    quietMessageIds: d.messageIds.filter((id) => !drawn.has(id)),
  };
}

function postCell(post: PostRef, jobs: readonly Job[], live: boolean): PostCell {
  const active = jobs.filter((j) => MAKING_TYPES.has(j.type) && !isTerminalJobStatus(j.status));
  const design = jobs.find((j) => j.type === "content.generate");
  const type = (design?.payload as { type?: ContentType } | undefined)?.type ?? null;
  const base = {
    kind: "post" as const,
    key: `post-${post.contentId}`,
    contentId: post.contentId,
    messageId: post.messageId,
    live,
    type,
    version: live ? null : post.version,
  };
  if (active.length > 0) {
    const running = active.find((j) => j.status === "running");
    // In line only before anything of this attempt (its last design, a retry, a revision)
    // started; then it is being made until its last job ends.
    const since = ms(
      (jobs.filter((j) => j.type === "content.generate").at(-1) ?? jobs[0])?.createdAt,
    );
    const started = jobs.some(
      (j) => j.status === "running" || (j.status === "succeeded" && !(ms(j.createdAt) < since)),
    );
    return {
      ...base,
      state: started ? "making" : "queued",
      job: running ?? active[0] ?? null,
      stage: started ? postStage(jobs) : null,
    };
  }
  const last = jobs.filter((j) => FAILING_TYPES.has(j.type)).at(-1);
  if (last && (last.status === "failed" || last.status === "cancelled"))
    return { ...base, state: "failed", job: last, stage: null };
  return { ...base, state: "done", job: last ?? null, stage: null };
}

/**
 * The turn's pictures: the finished ones in the order they arrived (their names: @gorsel-1, 2, 3…),
 * then the frames of the ones still being made, in the order they were asked for. A frame becomes
 * its picture in place: the cells are keyed by position.
 */
function pictureCells(
  d: Draft,
  input: TurnsInput,
  aliases: readonly ConversationAlias[],
): PictureCell[] {
  const approvals = input.approvals ?? new Map<string, ApprovalRequest>();
  const jobs = input.jobs ?? [];
  const done: (Omit<PictureCell, "key"> & { order: number; number: number })[] = [];
  for (const card of d.pictureCards) {
    const approval = approvals.get(card.approvalId);
    // Replaced by "Yeniden üret": the new one takes its place.
    if (approval?.status === "superseded") continue;
    const job =
      jobs.find((j) => jobApprovalId(j) === card.approvalId) ??
      (approval?.sourceJobId ? jobs.find((j) => j.id === approval.sourceJobId) : undefined) ??
      null;
    const asked = (job?.payload as { aspectRatio?: string } | undefined)?.aspectRatio;
    const named = aliases.filter((a) => a.messageId === card.messageId);
    if (named.length > 0) {
      for (const alias of named)
        done.push({
          kind: "picture",
          state: "done",
          assetId: alias.assetId,
          alias,
          expectedAlias: null,
          approvalId: card.approvalId,
          decision: approval?.status ?? null,
          job,
          ratio: frameRatio(asked, alias),
          messageId: card.messageId,
          order: card.order,
          number: aliasNumber(alias),
        });
      continue;
    }
    done.push({
      kind: "picture",
      state: "done",
      assetId: approval ? (approval.approvedAssetId ?? approval.assetIds[0] ?? null) : null,
      alias: null,
      expectedAlias: null,
      approvalId: card.approvalId,
      decision: approval?.status ?? null,
      job,
      ratio: frameRatio(asked),
      messageId: card.messageId,
      order: card.order,
      number: Number.POSITIVE_INFINITY,
    });
  }
  done.sort((a, b) => a.number - b.number || a.order - b.order);
  const variant = (j: Job) =>
    (j.payload as { variant?: { index?: number } } | undefined)?.variant?.index ?? 0;
  const making = [...d.pictureJobs].sort((a, b) => variant(a) - variant(b) || oldestFirst(a, b));
  const cells: PictureCell[] = done.map(({ order: _o, number: _n, ...cell }, i) => ({
    ...cell,
    key: `picture-${i}`,
  }));
  // The highest picture name the chat gave so far: the next ones follow it.
  let next = aliases.reduce((max, a) => {
    const first = a.previousAliases[0] ?? a.alias;
    return /^gorsel-\d+$/.test(first) ? Math.max(max, aliasNumber(a)) : max;
  }, 0);
  for (const job of making) {
    // Made without a card (none was asked for): the picture itself.
    const made =
      job.status === "succeeded" && !jobApprovalId(job)
        ? ((job.output as { assetId?: unknown } | null)?.assetId as string | undefined)
        : undefined;
    const state: ProductState = made
      ? "done"
      : job.status === "queued"
        ? "queued"
        : job.status === "failed" || job.status === "cancelled"
          ? "failed"
          : "making";
    // Asked with a card of its own: it gets a name when it arrives.
    const named = pictureTarget(job) !== null && (state === "queued" || state === "making");
    if (named) next += 1;
    cells.push({
      kind: "picture",
      key: `picture-${cells.length}`,
      // Finished with a card that is not here yet: still being made (it arrives in a moment).
      state,
      assetId: made ?? null,
      alias: null,
      expectedAlias: named ? `gorsel-${next}` : null,
      approvalId: null,
      decision: null,
      job,
      ratio: frameRatio((job.payload as { aspectRatio?: string } | undefined)?.aspectRatio),
      messageId: null,
    });
  }
  return cells;
}

/**
 * Each post of an accepted plan from the start: in line until its design is asked for, being made
 * until its design, its picture, the placing and the checks ended, then ready. A post whose later
 * place in the chat follows its jobs is only its plan's record here.
 */
export function planTiles(
  plan: Plan,
  postJobs: ReadonlyMap<string, readonly Job[]>,
  jobsById: ReadonlyMap<string, Job>,
  cardsOf: (contentId: string | null) => string[] = () => [],
): PlanTile[] {
  const items = designedItems(plan.items.filter((i) => i.status === "accepted"));
  return items.map((item): PlanTile => {
    const approvalIds = cardsOf(item.contentId);
    const generation = item.generation;
    if (!generation)
      return { item, state: "queued", detail: null, job: null, stage: null, approvalIds };
    const own = jobsById.get(generation.jobId) ?? null;
    const status = own?.status ?? generation.status;
    if (status === "failed" || status === "cancelled") {
      const error = typeof own?.error === "string" ? own.error : (generation.error ?? null);
      return { item, state: "failed", detail: error, job: own, stage: null, approvalIds };
    }
    if (!isTerminalJobStatus(status))
      return {
        item,
        state: status === "queued" ? "queued" : "making",
        detail: null,
        job: own,
        stage: status === "queued" ? null : "design",
        approvalIds,
      };
    const jobsOfPost = item.contentId ? (postJobs.get(item.contentId) ?? []) : [];
    const after = jobsOfPost.filter(
      (j) =>
        j.id !== generation.jobId && MAKING_TYPES.has(j.type) && !isTerminalJobStatus(j.status),
    );
    // Its picture is made the usual way after all ("Toplu üretim olmadı…").
    const batchNote =
      after
        .map((j) => (j.payload as { batchNote?: unknown } | undefined)?.batchNote)
        .find((n): n is string => typeof n === "string" && n.length > 0) ?? null;
    if (after.length > 0)
      return {
        item,
        state: "making",
        detail: null,
        job: after[0] ?? null,
        stage: postStage(after),
        approvalIds,
        ...(batchNote ? { batchNote } : {}),
      };
    // Waiting in the Batch API: in line (no job runs; hours, not stuck).
    const batch = batchWaitOf(jobsOfPost);
    if (batch)
      return { item, state: "queued", detail: null, job: null, stage: null, approvalIds, batch };
    return { item, state: "done", detail: null, job: null, stage: null, approvalIds };
  });
}

/** Something of the turn waits or is being made (a frame, a tile, a job's row shows it). */
export function inProgress(products: TurnProducts): boolean {
  const busy = (s: ProductState) => s === "queued" || s === "making";
  return (
    products.cells.some((c) => (c.kind === "post" ? c.live && busy(c.state) : busy(c.state))) ||
    products.plans.some((p) => p.tiles.some((t) => busy(t.state))) ||
    products.jobs.some((j) => !isTerminalJobStatus(j.status))
  );
}

/** The turns of a list of items. */
export function turnsOf(items: readonly ChatItem[]): Turn[] {
  return items.flatMap((i) => (i.kind === "turn" ? [i.turn] : []));
}
