// A turn's task list (2026-12-10, Burak: "Claude Code'daki görev listesi kartı gibi olsun"): a
// turn that makes something — pictures on their own, a post / story, variants, a revision — tells
// its work in one card, one sentence and a line per step: the paid permission, the pictures, a
// post's stages (Tasarım, Görsel, Yerleştirme, Kontroller), each done, at work (one at a time),
// next, failed or dropped. Pure values from the turn model (lib/turns.ts); the card replaces the
// turn's production step rows and its decided permission line. An accepted plan's board already
// tells its production: a plan's turn has no card.
import {
  type ConsentPart,
  type ContentType,
  isTerminalJobStatus,
  type Job,
  type Message,
  type MessagePart,
} from "@studio/contract";
import { capitalizeTr } from "./format.ts";
import type { Cell, PictureCell, PostCell } from "./turns.ts";

/** done: ✓, running: the one spinner, pending: next (dashed circle), skipped: not done (✗). */
export type TaskState = "done" | "running" | "pending" | "failed" | "skipped";

export interface TaskStep {
  key: string;
  /** "İzin verildi", "Görseller üretiliyor · 1/2", "Tasarım · 2/3". */
  label: string;
  state: TaskState;
  /** Its job now: the one at work or in line (why it waits), or the failed one (Yeniden dene). */
  job: Job | null;
  /** At work, but nothing of it started yet: in line (the view says why). */
  waiting: boolean;
}

/** What the turn makes: the title's words. */
export interface TaskSubject {
  /** Its posts; a type not known here (an old chat) the view asks the post for. */
  posts: { contentId: string; type: ContentType | null; failed: boolean }[];
  pictures: number;
  picturesFailed: number;
  /** A revision of posts ("düzeltiliyor"), not new ones. */
  revision: boolean;
}

export interface TaskCard {
  key: string;
  subject: TaskSubject;
  /** "2 görsel üretiliyor", "Story hazırlandı" (with the types known here). */
  title: string;
  steps: TaskStep[];
  /** Nothing waits or runs any more (the card may close to one line). */
  finished: boolean;
  /** Finished, and nothing of it was made. */
  failed: boolean;
}

/** Tools that make what the card tells: their step rows are the card's. */
const TASK_TOOLS: ReadonlySet<string> = new Set([
  "generate_post",
  "generate_ai_image",
  "generate_reel",
  "revise_post",
]);

/** A production tool's step (or the wait for its jobs): the task card tells it. */
export function isTaskStep(tool: string | undefined): boolean {
  return tool !== undefined && (TASK_TOOLS.has(tool) || tool === "wait_jobs");
}

/**
 * A part the turn's task card tells: a production tool's row (its error stays: it says why) and
 * the decided paid permission of one. A permission waiting for its answer stays where it is.
 */
export function toldByTasks(part: MessagePart): boolean {
  if (part.type === "tool_step") return isTaskStep(part.name) && part.state !== "error";
  if (part.type === "consent") return TASK_TOOLS.has(part.tool) && part.state !== "pending";
  return false;
}

const TYPE_WORD: Record<ContentType, string> = {
  post: "post",
  carousel: "carousel",
  story: "story",
  reel: "reels",
};

/** "2 görsel üretiliyor", "Story hazırlandı", "3 post düzeltiliyor", "Görsel üretilemedi". */
export function taskTitle(subject: TaskSubject, finished: boolean): string {
  const posts = finished ? subject.posts.filter((p) => !p.failed) : subject.posts;
  const pictures = finished ? subject.pictures - subject.picturesFailed : subject.pictures;
  // Ended with nothing made: what failed, in the negative.
  const none = finished && posts.length === 0 && pictures === 0;
  const postWords = phrase(none ? subject.posts : posts);
  const pictureCount = none ? subject.pictures : pictures;
  const pictureWords =
    pictureCount === 0 ? null : pictureCount === 1 ? "görsel" : `${pictureCount} görsel`;
  const words = [postWords, pictureWords].filter(Boolean).join(" ve ");
  const onlyPictures = postWords === null;
  const verb = onlyPictures
    ? none
      ? "üretilemedi"
      : finished
        ? "üretildi"
        : "üretiliyor"
    : subject.revision && pictureWords === null
      ? none
        ? "düzeltilemedi"
        : finished
          ? "düzeltildi"
          : "düzeltiliyor"
      : none
        ? "hazırlanamadı"
        : finished
          ? "hazırlandı"
          : "hazırlanıyor";
  return capitalizeTr(`${words} ${verb}`);
}

function phrase(posts: TaskSubject["posts"]): string | null {
  if (posts.length === 0) return null;
  const types = new Set(posts.map((p) => p.type ?? "post"));
  const word = types.size === 1 ? TYPE_WORD[[...types][0] as ContentType] : "içerik";
  return posts.length === 1 ? word : `${posts.length} ${word}`;
}

interface Stage {
  key: string;
  label: string;
  types: ReadonlySet<string>;
  /** The stage's name by its jobs, when they say more than `label` (image.edit's modes). */
  labelOf?: (jobs: readonly Job[]) => string | null;
}

/** `image.edit`'s modes as a post's stage ("Alanı düzelt" is "Düzeltme"). */
export const IMAGE_EDIT_STAGE_LABELS: Record<string, string> = {
  area: "Düzeltme",
  erase: "Silme",
  "remove-background": "Arka plan",
  upscale: "Büyütme",
  expand: "Genişletme",
  edit: "Düzenleme",
  generate: "Görsel üretimi",
};

/** One mode's name; several modes in the turn: "Görsel araçları". */
function imageEditStage(jobs: readonly Job[]): string | null {
  const modes = new Set(
    jobs.map((j) => {
      const mode = (j.payload as { mode?: unknown } | undefined)?.mode;
      return typeof mode === "string" ? mode : "area";
    }),
  );
  if (modes.size === 0) return null;
  if (modes.size > 1) return "Görsel araçları";
  return IMAGE_EDIT_STAGE_LABELS[[...modes][0] as string] ?? null;
}

/** A post's stages, in order, by the jobs that do them (the canvas session is the design's). */
const STAGES: readonly Stage[] = [
  {
    key: "design",
    label: "Tasarım",
    types: new Set(["content.generate", "canvas.create", "canvas.session"]),
  },
  { key: "picture", label: "Görsel", types: new Set(["image.generate"]) },
  // "Katmanlara ayır": a post's picture split into layers (`image.layers`, with the post's id).
  { key: "layers", label: "Katmanlar", types: new Set(["image.layers"]) },
  // "Alanı düzelt" and the post editor's other AI image tools (`image.edit` with a `mode`, with
  // the post's id): named by the mode ("Arka plan", "Büyütme", …).
  { key: "edit", label: "Düzeltme", types: new Set(["image.edit"]), labelOf: imageEditStage },
  { key: "place", label: "Yerleştirme", types: new Set(["canvas.apply", "content.render"]) },
  { key: "checks", label: "Kontroller", types: new Set(["content.check"]) },
  { key: "details", label: "Açıklama", types: new Set(["content.details"]) },
];

type StageStatus = "none" | "pending" | "queued" | "running" | "failed" | "done";

export interface TaskInput {
  key: string;
  cells: readonly Cell[];
  /** Each live post's jobs, oldest first. */
  postJobs: ReadonlyMap<string, readonly Job[]>;
  /** The turn's replies. */
  messages: readonly Message[];
  /** An accepted plan's board is in the turn: it tells the production. */
  hasPlans: boolean;
}

/** The turn's task card, or null: it makes nothing (a question, an answer) or it has a board. */
export function taskCard(input: TaskInput): TaskCard | null {
  if (input.hasPlans) return null;
  const posts = input.cells.filter((c): c is PostCell => c.kind === "post");
  const pictures = input.cells.filter((c): c is PictureCell => c.kind === "picture");
  const parts = input.messages.flatMap((m) => m.parts);
  const tools = new Set(parts.flatMap((p) => (p.type === "tool_step" ? [p.name] : [])));
  const jobsOf = (post: PostCell) => (post.live ? (input.postJobs.get(post.contentId) ?? []) : []);
  // A post only shown again (named, looked at) is not this turn's work.
  const made = posts.filter(
    (p) => p.job !== null || jobsOf(p).length > 0 || [...TASK_TOOLS].some((t) => tools.has(t)),
  );
  if (made.length === 0 && pictures.length === 0) return null;

  const consent =
    parts.filter((p): p is ConsentPart => p.type === "consent" && TASK_TOOLS.has(p.tool)).at(-1) ??
    null;
  const busy = (c: Cell) => c.state === "queued" || c.state === "making";
  const finished = ![...made, ...pictures].some(busy) && consent?.state !== "pending";
  const revision =
    tools.has("revise_post") && !tools.has("generate_post") && !tools.has("generate_reel");

  const steps: TaskStep[] = [];
  if (consent) steps.push(consentStep(consent));
  // One step for all of them: pictures are made side by side, not one after the other
  // (2026-12-10, Burak: "hepsi aynı anda üretiliyorsa 3 görsel üretiliyor yazalım").
  if (pictures.length > 0) steps.push(pictureStep(pictures));
  // The post's AI picture was allowed: its picture and its placing are on the way.
  const pictureExpected = consent?.tool === "generate_post" && consent.state === "allowed";
  steps.push(...postSteps(made, jobsOf, pictureExpected, revision, finished));

  // One step at work at a time: the first one not done; what follows is next.
  if (!finished) {
    const at = steps.findIndex((s) => s.state === "running" || s.state === "pending");
    steps.forEach((step, i) => {
      if (i === at && step.state === "pending") {
        step.state = "running";
        step.job ??= activeJob([...made, ...pictures], jobsOf);
        step.waiting = step.job?.status === "queued";
        // A later stage waits even when one of its jobs already ran: the design's checks run
        // before its picture arrives, and "Kontroller" done under a picture still being made
        // reads wrong (2026-12-10, Burak: "görsel bitmeden kontroller nasıl bitiyor").
      } else if (at >= 0 && i > at && step.state !== "skipped") step.state = "pending";
    });
  }
  const shown = finished ? steps.filter((s) => s.state !== "pending") : steps;

  const subject: TaskSubject = {
    posts: made.map((p) => ({
      contentId: p.contentId,
      type: p.type,
      failed: p.state === "failed",
    })),
    pictures: pictures.length,
    picturesFailed: pictures.filter((p) => p.state === "failed").length,
    revision,
  };
  return {
    key: `tasks-${input.key}`,
    subject,
    title: taskTitle(subject, finished),
    steps: shown,
    finished,
    failed:
      finished &&
      subject.posts.every((p) => p.failed) &&
      subject.picturesFailed === subject.pictures,
  };
}

function consentStep(consent: ConsentPart): TaskStep {
  const step = { key: "consent", job: null, waiting: false };
  switch (consent.state) {
    case "pending":
      return { ...step, label: "İzin bekleniyor", state: "running" };
    case "allowed":
      return { ...step, label: "İzin verildi", state: "done" };
    case "denied":
      return { ...step, label: "İzin verilmedi", state: "skipped" };
    default:
      return { ...step, label: "İzin süresi doldu", state: "skipped" };
  }
}

function pictureStep(pictures: readonly PictureCell[]): TaskStep {
  const total = pictures.length;
  const done = pictures.filter((p) => p.state === "done").length;
  const failed = pictures.filter((p) => p.state === "failed");
  const making = pictures.filter((p) => p.state === "making");
  const queued = pictures.filter((p) => p.state === "queued");
  const count = total > 1 ? ` · ${done}/${total}` : "";
  if (making.length > 0 || queued.length > 0) {
    const waiting = making.length === 0;
    const job =
      making.find((p) => p.job?.status === "running")?.job ??
      making[0]?.job ??
      queued[0]?.job ??
      null;
    const what = total > 1 ? `${total} görsel` : "Görsel";
    const label = `${what} ${waiting ? "sırada" : "üretiliyor"}`;
    return { key: "pictures", label: `${label}${count}`, state: "running", job, waiting };
  }
  if (failed.length > 0)
    return {
      key: "pictures",
      label: total > 1 ? `${failed.length} görsel üretilemedi` : "Görsel üretilemedi",
      state: "failed",
      job: failed[0]?.job ?? null,
      waiting: false,
    };
  return {
    key: "pictures",
    label: total > 1 ? `${total} görsel üretildi` : "Görsel üretildi",
    state: "done",
    job: null,
    waiting: false,
  };
}

/** Each stage once for all the turn's posts, with how many of them passed it ("Tasarım · 2/3"). */
function postSteps(
  posts: readonly PostCell[],
  jobsOf: (post: PostCell) => readonly Job[],
  pictureExpected: boolean,
  revision: boolean,
  finished: boolean,
): TaskStep[] {
  if (posts.length === 0) return [];
  const steps: TaskStep[] = [];
  for (const stage of STAGES) {
    const statuses = posts.map((post) => stageStatus(post, jobsOf(post), stage, pictureExpected));
    const present = statuses.filter((s) => s.status !== "none");
    if (present.length === 0) continue;
    const total = present.length;
    const done = present.filter((s) => s.status === "done").length;
    const own = posts.flatMap((post) => jobsOf(post).filter((j) => stage.types.has(j.type)));
    const name =
      stage.key === "design" && revision ? "Düzeltme" : (stage.labelOf?.(own) ?? stage.label);
    const label = `${name}${total > 1 ? ` · ${done}/${total}` : ""}`;
    const running = present.find((s) => s.status === "running");
    const queued = present.find((s) => s.status === "queued");
    const failed = present.find((s) => s.status === "failed");
    const step = { key: stage.key, label };
    if (running || queued)
      steps.push({
        ...step,
        state: "running",
        job: (running ?? queued)?.job ?? null,
        waiting: !running,
      });
    else if (done === total) steps.push({ ...step, state: "done", job: null, waiting: false });
    else if (present.some((s) => s.status === "pending") && !finished)
      steps.push({ ...step, state: "pending", job: null, waiting: false });
    else if (failed) steps.push({ ...step, state: "failed", job: failed.job, waiting: false });
  }
  return steps;
}

function stageStatus(
  post: PostCell,
  jobs: readonly Job[],
  stage: Stage,
  pictureExpected: boolean,
): { status: StageStatus; job: Job | null } {
  const own = jobs.filter((j) => stage.types.has(j.type));
  const active = own.filter((j) => !isTerminalJobStatus(j.status));
  if (active.length > 0) {
    const running = active.find((j) => j.status === "running");
    return running
      ? { status: "running", job: running }
      : { status: "queued", job: active[0] as Job };
  }
  const last = own.at(-1);
  if (last) {
    return last.status === "succeeded"
      ? { status: "done", job: null }
      : { status: "failed", job: last };
  }
  // No job of this stage at hand.
  if (stage.key === "design") return { status: "done", job: null };
  const expected = pictureExpected && (stage.key === "picture" || stage.key === "place");
  if (!expected) return { status: "none", job: null };
  const busy = post.state === "queued" || post.state === "making";
  // An old chat (no jobs at hand): it was done with the post.
  if (!busy && jobs.length === 0)
    return { status: post.state === "done" ? "done" : "none", job: null };
  return { status: busy ? "pending" : "none", job: null };
}

/** The job the turn waits for now (a running one first). */
function activeJob(cells: readonly Cell[], jobsOf: (post: PostCell) => readonly Job[]): Job | null {
  const jobs = cells.flatMap((c) => (c.kind === "post" ? jobsOf(c) : c.job ? [c.job] : []));
  const active = jobs.filter((j) => !isTerminalJobStatus(j.status));
  return active.find((j) => j.status === "running") ?? active[0] ?? null;
}
