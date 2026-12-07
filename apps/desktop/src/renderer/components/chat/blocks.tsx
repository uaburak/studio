// Live parts of an assistant reply: step lines, the working line, the plan (progress) card,
// plan proposals, consent and question cards, errors and notices.
import type {
  ConsentPart,
  ErrorPart,
  Message,
  Plan,
  ProgressPart,
  ToolStepDetail,
  ToolStepPart,
  WorkerPresence,
} from "@studio/contract";
import { isTerminalJobStatus } from "@studio/contract";
import { useContext, useState } from "react";
import { SimilarMark } from "../../features/calendar/special-day-views.tsx";
import { CONTENT_TYPE_LABEL } from "../../features/posts/board.ts";
import { useContent, useVersion } from "../../features/posts/data.ts";
import { EstimateDialog, needsEstimate } from "../../features/posts/estimate.tsx";
import {
  acceptGeneratesByDefault,
  designedItems,
  imageSlotsOf,
  productImageSlotsOf,
  reelsOf,
} from "../../features/posts/plan-model.ts";
import { openPlanPage, openPostDetail } from "../../features/posts/store.ts";
import { ApiContext } from "../../lib/api.ts";
import { formatDuration, shortDate } from "../../lib/format.ts";
import { followState, followSummary } from "../../lib/job-follow.ts";
import { thumbUrl } from "../../lib/thumbnail.ts";
import {
  type ConsentFollow,
  type StepGroup,
  stepLabel,
  type WorkingItem,
  workingLabel,
} from "../../lib/transcript.ts";
import { jobTitle } from "../../lib/usage.ts";
import type { ConversationController } from "../../state/conversation.ts";
import { useJobsSnapshot } from "../../state/studio.tsx";

/** What the cards need from a conversation (the gallery passes a stub). */
export type CardActions = Pick<
  ConversationController,
  "acceptAndGenerate" | "acceptPlan" | "generatePlan" | "rejectPlan" | "decideConsent" | "answerAll"
>;

export { QuestionCard } from "./question-card.tsx";

import { Button, cn, Spinner, WorkingDots } from "../ui/controls.tsx";
import {
  IconCheck,
  IconChevronRight,
  IconCircleX,
  IconClose,
  PlatformIcon,
} from "../ui/icons.tsx";
import { useNow } from "./blocks-clock.ts";
import { FoldMark, type FoldState } from "./fold.tsx";
import { StepThumbnails } from "./images.tsx";
import { FollowLine, PostJobDetails, usePostJob } from "./job-follow.tsx";
import { PlanBoard } from "./plan-board.tsx";

export { useNow } from "./blocks-clock.ts";

/** A step's state mark: live spinner, check, or red cross. */
function StepIcon({ state }: { state: ToolStepPart["state"] }) {
  return (
    <span className="flex size-3.5 shrink-0 items-center justify-center">
      {state === "running" ? (
        <Spinner size={12} />
      ) : state === "error" ? (
        <IconCircleX size={13} className="text-danger" />
      ) : (
        <IconCheck size={13} strokeWidth={2} className="text-fg-3" />
      )}
    </span>
  );
}

/**
 * Consecutive steps of a reply (Claude Code's tool rows): one step is one compact row — mark,
 * verb phrase, short target ("Marka profili okundu · Gituar"), chevron — collapsed by default;
 * several are one summary row ("2 görsel üretti, 1 post oluşturdu ›") that opens into their rows.
 * A row opens into its details: the full result or error, the tool, the elapsed time while it
 * runs, and the jobs of the posts it queued (engine, where it runs, timeline, retry).
 */
export function StepLine({ group, onToggle }: { group: StepGroup; onToggle(): void }) {
  const first = group.steps[0];
  if (group.steps.length === 1 && first) {
    return (
      <div className="my-1.5">
        <StepRow
          step={first}
          group={group}
          expanded={group.isExpanded}
          onToggle={onToggle}
          thumbnails
        />
      </div>
    );
  }
  const running = group.steps.some((s) => s.state === "running");
  return (
    <div className="my-1.5">
      <div className="flex w-full items-center">
        <button
          type="button"
          aria-expanded={group.isExpanded}
          onClick={onToggle}
          className="group/step flex min-w-0 flex-1 items-center gap-2 self-stretch rounded-[6px] py-0.5 text-left text-body text-fg-2 hover:text-fg"
        >
          <StepIcon state={running ? "running" : group.hasErrors ? "error" : "done"} />
          <span className={cn("truncate", group.hasErrors && "text-danger")}>{group.summary}</span>
          <IconChevronRight
            size={13}
            strokeWidth={1.75}
            className={cn(
              "shrink-0 text-fg-3 transition-transform duration-200 ease-snap",
              group.isExpanded && "rotate-90",
            )}
          />
        </button>
        <StepThumbnails images={group.thumbnails} />
      </div>
      {group.isExpanded && (
        // One framed list, a row per step (each opens on its own to what it really did).
        <ul
          data-testid="step-list"
          className="mt-1.5 flex animate-fade-in flex-col divide-y divide-hairline rounded-[10px] border border-hairline"
        >
          {group.steps.map((step) => (
            <li key={step.id} className="min-w-0 px-3 py-1.5">
              <StepItem step={step} group={group} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** A step inside an opened group: its own row, opened on its own. */
function StepItem({ step, group }: { step: ToolStepPart; group: StepGroup }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <StepRow
      step={step}
      group={group}
      expanded={expanded}
      onToggle={() => setExpanded((e) => !e)}
    />
  );
}

/** "Post üretimi kuyruğa alındı · Kapo Kullanım Rehberi · 1 iş": label without the trailing
 *  ellipsis, then the short target. */
function StepRow({
  step,
  group,
  expanded,
  onToggle,
  thumbnails = false,
}: {
  step: ToolStepPart;
  group: StepGroup;
  expanded: boolean;
  onToggle(): void;
  thumbnails?: boolean;
}) {
  const since = group.starts?.[step.id] ?? null;
  const now = useNow(1_000, step.state === "running" && since !== null);
  const error = step.state === "error";
  const refs = group.refs?.[step.id] ?? [];
  // A row opens only into something it does not already say (Burak: "17 ürün" must open to the
  // products): what the step found, the posts it made, or the whole error.
  const opens = (step.details?.length ?? 0) > 0 || refs.length > 0 || error;
  const Row = opens ? "button" : "div";
  return (
    <div data-step={step.id} data-state={step.state}>
      <div className="flex w-full items-center">
        <Row
          {...(opens
            ? { type: "button" as const, "aria-expanded": expanded, onClick: onToggle }
            : {})}
          className="group/step flex min-w-0 flex-1 items-center gap-2 self-stretch rounded-[6px] py-0.5 text-left text-body hover:text-fg"
        >
          <StepIcon state={step.state} />
          <span
            className={cn("shrink-0", error ? "text-danger" : "text-fg-2 group-hover/step:text-fg")}
          >
            {stepLabel(step.label)}
          </span>
          {step.summary && !error && (
            <span className="min-w-0 truncate text-fg-3">· {step.summary}</span>
          )}
          {error && step.summary && (
            <span className="min-w-0 truncate text-danger/80">· {step.summary}</span>
          )}
          {step.state === "running" && since !== null && (
            <span className="shrink-0 text-fg-3 tabular-nums">{formatDuration(now - since)}</span>
          )}
          {opens && (
            <IconChevronRight
              size={13}
              strokeWidth={1.75}
              className={cn(
                "shrink-0 text-fg-3 transition-transform duration-200 ease-snap",
                expanded && "rotate-90",
              )}
            />
          )}
        </Row>
        {thumbnails && <StepThumbnails images={group.thumbnails} />}
      </div>
      {opens && expanded && <StepDetails step={step} refs={refs} />}
    </div>
  );
}

/** What a step did: what it found (one row each), the posts it made, or the whole error. */
function StepDetails({ step, refs }: { step: ToolStepPart; refs: readonly string[] }) {
  const details = step.details ?? [];
  return (
    <div
      data-testid="step-details"
      className="mt-0.5 mb-1.5 ml-[6px] flex animate-fade-in flex-col gap-1.5 border-l border-hairline pl-3.5"
    >
      {step.state === "error" && step.summary && (
        <p className="selectable text-footnote whitespace-pre-wrap text-danger">
          Hata: {step.summary}
        </p>
      )}
      {details.length > 0 && (
        <ul aria-label="Adımın sonucu" className="flex flex-col">
          {details.map((detail, index) => (
            <StepDetailRow key={`${index}-${detail.title}`} detail={detail} />
          ))}
        </ul>
      )}
      {refs.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {refs.map((contentId) => (
            <StepPost key={contentId} contentId={contentId} />
          ))}
        </div>
      )}
      {refs.map((contentId) => (
        <PostJobDetails key={contentId} contentId={contentId} />
      ))}
    </div>
  );
}

/** One thing a step found: its name, a grey second line, its picture at the far right. */
function StepDetailRow({ detail }: { detail: ToolStepDetail }) {
  const words = (
    <>
      <span className="min-w-0 truncate text-fg-2 group-hover/detail:text-fg">{detail.title}</span>
      {detail.sub && <span className="min-w-0 shrink truncate text-fg-3">· {detail.sub}</span>}
    </>
  );
  return (
    <li className="flex min-h-7 min-w-0 items-center text-footnote">
      {detail.contentId ? (
        <button
          type="button"
          onClick={() => detail.contentId && openPostDetail(detail.contentId)}
          className="group/detail flex min-w-0 items-center gap-1.5 text-left hover:underline"
        >
          {words}
        </button>
      ) : (
        <span className="flex min-w-0 items-center gap-1.5">{words}</span>
      )}
      <StepThumbnails
        images={detail.assetId ? [{ assetId: detail.assetId, caption: detail.title }] : []}
      />
    </li>
  );
}

/** A post a step made or touched, as it is now: its picture and title (a click opens it). */
function StepPost({ contentId }: { contentId: string }) {
  const api = useContext(ApiContext);
  return api ? <LiveStepPost contentId={contentId} /> : null;
}

function LiveStepPost({ contentId }: { contentId: string }) {
  const content = useContent(contentId);
  const version = useVersion(contentId, content.data?.currentVersion?.version);
  const picture = version.data?.slides[0]?.renderedAssetId ?? null;
  if (!content.data) return null;
  return (
    <button
      type="button"
      onClick={() => openPostDetail(contentId)}
      aria-label={`Adımın postu: ${content.data.title}`}
      className="group flex w-[96px] min-w-0 flex-col gap-1 text-left"
    >
      <span
        className="block w-full overflow-hidden rounded-[8px] bg-control shadow-[inset_0_0_0_1px_var(--border-hairline)]"
        style={{ aspectRatio: "3 / 4" }}
      >
        {picture && (
          <img
            src={thumbUrl(picture, 96)}
            alt=""
            draggable={false}
            loading="lazy"
            className="size-full object-cover"
          />
        )}
      </span>
      <span className="truncate text-caption text-fg-2 group-hover:text-fg group-hover:underline">
        {content.data.title}
      </span>
    </button>
  );
}

/** The line at the bottom while the agent works: orange dots, label, elapsed time, "›". */
export function WorkingLine({
  working,
  onOpenGroup,
  onCancel,
}: {
  working: WorkingItem;
  onOpenGroup?: (() => void) | undefined;
  onCancel?: (() => void) | undefined;
}) {
  const now = useNow(1_000, working.since !== null);
  const step = working.phase.kind === "step";
  const queued = working.phase.kind === "queued";
  return (
    <div className="my-3.5 flex items-center gap-2 text-body-lg" aria-live="polite">
      <WorkingDots animated={!queued} />
      <span className={cn("truncate", step ? "text-fg" : "text-fg-2")}>
        {workingLabel(working.phase)}
      </span>
      {working.since !== null && (
        <span className="shrink-0 text-fg-2 tabular-nums">
          {formatDuration(now - working.since)}
        </span>
      )}
      {working.groupKey && onOpenGroup && (
        <button
          type="button"
          aria-label="Adımları göster"
          onClick={onOpenGroup}
          className="text-fg-2 hover:text-fg"
        >
          <IconChevronRight size={14} strokeWidth={1.75} />
        </button>
      )}
      {working.cancellable && onCancel && (
        <button
          type="button"
          onClick={onCancel}
          className="ml-1 text-body text-fg-2 underline-offset-2 hover:text-fg hover:underline"
        >
          Vazgeç
        </button>
      )}
    </div>
  );
}

const PROGRESS_MARK: Record<ProgressPart["state"], FoldState> = {
  done: "done",
  running: "running",
  failed: "error",
  pending: "waiting",
  skipped: "none",
};

/** Wecra "Plan" card: the agent's progress steps, with the chat's fold marks. */
export function ProgressCard({ steps }: { steps: ProgressPart[] }) {
  return (
    <div className="my-3.5 rounded-[12px] border border-hairline px-4 pt-2.5 pb-2">
      <div className="mb-1 text-caption text-fg-3">Plan</div>
      <ul className="flex flex-col">
        {steps.map((step) => (
          <li key={step.stepId} className="flex min-h-7 items-center gap-2 text-body">
            <FoldMark state={PROGRESS_MARK[step.state] ?? "waiting"} />
            <span
              className={cn(
                step.state === "done"
                  ? "text-fg-2"
                  : step.state === "skipped"
                    ? "text-fg-3 line-through"
                    : "text-fg",
                step.state === "failed" && "text-danger",
              )}
            >
              {step.label}
              {step.current !== null && step.total !== null && ` · ${step.current}/${step.total}`}
            </span>
            {step.detail && (
              <span className="min-w-0 truncate text-footnote text-fg-3">· {step.detail}</span>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

const PLAN_STATUS: Record<
  Plan["status"],
  { label: string; tone: "neutral" | "accent" | "success" | "danger" }
> = {
  draft: { label: "Taslak", tone: "neutral" },
  proposed: { label: "Onay bekliyor", tone: "accent" },
  accepted: { label: "Onaylandı", tone: "success" },
  rejected: { label: "Reddedildi", tone: "danger" },
  superseded: { label: "Yenisi var", tone: "neutral" },
};

/**
 * An accepted plan whose accepted items Studio designs never got a generation request: it was
 * accepted without generation ("Yalnızca onayla"), or the generate step failed after the accept,
 * or the app closed in between. Hand-made items do not count.
 */
export function generationNotStarted(plan: Plan): boolean {
  const items = designedItems(plan.items.filter((i) => i.status === "accepted"));
  return plan.status === "accepted" && items.length > 0 && items.every((i) => !i.generation);
}

/** An accepted plan whose every post the user makes by hand: nothing to generate. */
function handMadeOnly(plan: Plan): boolean {
  const items = plan.items.filter((i) => i.status === "accepted");
  return items.length > 0 && designedItems(items).length === 0;
}

export function PlanProposalCard({
  plan,
  busy,
  controller,
  onEdit,
  generateError = null,
}: {
  plan: Plan | null;
  busy: boolean;
  controller: CardActions;
  onEdit(): void;
  /** The generation could not be started (accept succeeded): the reason. */
  generateError?: string | null;
}) {
  const [expanded, setExpanded] = useState(false);
  // More than a few posts: the time and cost first (N4), then the generation.
  // "plain": the designs only; "images": the designs and the products' AI scene pictures (paid).
  const [estimating, setEstimating] = useState<false | "plain" | "images">(false);
  if (!plan) {
    return (
      <div className="my-3.5 rounded-[12px] border border-hairline px-4 py-3 text-body text-fg-2">
        Plan yükleniyor…
      </div>
    );
  }
  const items = plan.items.filter((i) => i.status !== "skipped");
  const shown = expanded ? items : items.slice(0, 6);
  const status = PLAN_STATUS[plan.status];
  const open = plan.status === "draft" || plan.status === "proposed";
  // Only the posts Studio designs (and not already succeeded) are generated; a plan of hand-made
  // posts defaults to accepting only (see acceptGeneratesByDefault).
  const designed = designedItems(items);
  const toGenerate = designed.filter((i) => i.generation?.status !== "succeeded");
  const generatesByDefault = acceptGeneratesByDefault(items);
  // Product posts: their picture is the product's AI scene, made with the design (the paid part
  // is always confirmed on the estimate dialog first).
  const productImages = productImageSlotsOf(toGenerate);
  const acceptAndGenerate = () =>
    needsEstimate(toGenerate.length)
      ? setEstimating("plain")
      : void controller.acceptAndGenerate(plan);
  const acceptOnly = () => void controller.acceptPlan(plan);
  // The production board lists the same posts (with their state and picture): no second list.
  const board =
    plan.status === "accepted" &&
    !generateError &&
    !busy &&
    !handMadeOnly(plan) &&
    !generationNotStarted(plan);
  return (
    <div className="my-3.5 rounded-[12px] border border-hairline">
      <div className="flex items-start gap-3 px-4 pt-3 pb-2">
        <div className="min-w-0 flex-1">
          <div className="text-heading font-semibold text-fg">{plan.title || "İçerik planı"}</div>
          <div className="text-footnote text-fg-2">
            {shortDate(plan.periodStart)} – {shortDate(plan.periodEnd)} · {items.length} post
          </div>
        </div>
        <span
          className={cn(
            "shrink-0 text-footnote",
            plan.status === "proposed" ? "text-fg-2" : "text-fg-3",
          )}
        >
          {status.label}
        </span>
      </div>
      <ul className={cn("border-t border-hairline", board && "hidden")}>
        {shown.map((item) => (
          <li
            key={item.id}
            className="flex h-[34px] items-center gap-3 border-b border-hairline px-4 text-body last:border-b-0"
          >
            <span className="w-14 shrink-0 text-fg-2">
              {item.date ? shortDate(item.date) : "—"}
            </span>
            <span className="flex shrink-0 items-center gap-1 text-icon">
              {item.platforms.map((p) => (
                <PlatformIcon key={p} platform={p} size={14} />
              ))}
            </span>
            <span className="min-w-0 flex-1 truncate text-fg">{item.title}</span>
            <SimilarMark item={item} />
            <span className="shrink-0 text-footnote text-fg-3">
              {CONTENT_TYPE_LABEL[item.contentType]}
            </span>
          </li>
        ))}
      </ul>
      {items.length > 6 && !board && (
        <button
          type="button"
          onClick={() => setExpanded((e) => !e)}
          className="w-full px-4 py-2 text-left text-footnote text-fg-2 hover:text-fg"
        >
          {expanded ? "Daha az göster" : `Tümünü göster (${items.length})`}
        </button>
      )}
      {(open || plan.status === "accepted") && (
        <div className="flex items-center gap-2 border-t border-hairline px-3 py-2.5">
          {open ? (
            <>
              {generatesByDefault ? (
                <>
                  {productImages > 0 && (
                    <Button
                      variant="primary"
                      disabled={busy}
                      onClick={() => setEstimating("images")}
                    >
                      {busy ? "Gönderiliyor…" : "Onayla ve görselleriyle üret"}
                    </Button>
                  )}
                  {/* A product post is made only with its AI scene picture: no designs-only path. */}
                  {productImages === 0 && (
                    <Button variant="primary" disabled={busy} onClick={acceptAndGenerate}>
                      {busy ? "Gönderiliyor…" : "Onayla ve üret"}
                    </Button>
                  )}
                  <Button variant="secondary" disabled={busy} onClick={acceptOnly}>
                    Yalnızca onayla (üretme)
                  </Button>
                </>
              ) : (
                // Every post is made by hand: there is nothing to generate.
                <Button variant="primary" disabled={busy} onClick={acceptOnly}>
                  {busy ? "Gönderiliyor…" : "Yalnızca onayla (üretme)"}
                </Button>
              )}
              <Button
                variant="ghost"
                disabled={busy}
                onClick={() => {
                  // The plan opens on the posts screen's Planlar view, item by item (N2).
                  onEdit();
                  openPlanPage(plan.id, plan.brandId);
                }}
              >
                Düzenle
              </Button>
              <div className="flex-1" />
              <Button
                variant="ghost"
                disabled={busy}
                className="text-fg-2"
                onClick={() => void controller.rejectPlan(plan)}
              >
                Reddet
              </Button>
            </>
          ) : generateError ? (
            <>
              <span className="min-w-0 flex-1 px-1 text-footnote text-danger" role="alert">
                Plan onaylandı ama üretim başlatılamadı: {generateError}
              </span>
              <Button
                variant="secondary"
                disabled={busy}
                onClick={() => void controller.generatePlan(plan)}
              >
                {busy ? "Gönderiliyor…" : "Yeniden dene"}
              </Button>
            </>
          ) : !busy && handMadeOnly(plan) ? (
            <span className="px-1 text-footnote text-fg-2">
              Plan onaylandı; taslak postlar açıldı, içerikleri elle yüklenecek.
            </span>
          ) : !busy && generationNotStarted(plan) ? (
            <>
              <span className="min-w-0 flex-1 px-1 text-footnote text-fg-2">
                Plan onaylandı; taslak postlar açıldı, üretim başlamadı.
              </span>
              <Button
                variant="secondary"
                disabled={busy}
                onClick={() =>
                  productImages > 0
                    ? setEstimating("images")
                    : needsEstimate(toGenerate.length)
                      ? setEstimating("plain")
                      : void controller.generatePlan(plan)
                }
              >
                Üret
              </Button>
            </>
          ) : busy ? (
            <span className="px-1 text-footnote text-fg-2">Üretime gönderiliyor…</span>
          ) : (
            <PlanBoard plan={plan} onRetry={() => void controller.generatePlan(plan)} />
          )}
        </div>
      )}
      {/* Mounted only when asked: the card also renders without the API (tests, previews). */}
      {estimating && (
        <EstimateDialog
          query={{
            count: toGenerate.length,
            brandId: plan.brandId,
            imageSlots: imageSlotsOf(toGenerate),
            reels: reelsOf(toGenerate),
          }}
          title="Üretim başlasın mı?"
          what={
            estimating === "images"
              ? `${toGenerate.length} post üretilecek; ${productImages} ürün postunun sahne görseli de yapay zekâyla üretilir (ücretli). Bu onay bütün görseller için geçerlidir, tek tek sorulmaz; ilerlemeyi plan kartındaki üretim panosundan izlersin.`
              : `${toGenerate.length} post üretilecek.`
          }
          confirmLabel={
            estimating === "images"
              ? open
                ? "Onayla ve görselleriyle üret"
                : "Görselleriyle üret"
              : open
                ? "Onayla ve üret"
                : "Üret"
          }
          imagesIncluded={estimating === "images"}
          onClose={() => setEstimating(false)}
          onConfirm={async () => {
            const images = estimating === "images";
            setEstimating(false);
            if (open) {
              await (images
                ? controller.acceptAndGenerate(plan, { images })
                : controller.acceptAndGenerate(plan));
            } else {
              await (images
                ? controller.generatePlan(plan, { images })
                : controller.generatePlan(plan));
            }
          }}
        />
      )}
    </div>
  );
}

/**
 * An accepted plan's generation, live: how many of its posts are going on, waiting, stuck or
 * done; stuck ones (failed generation) are generated again with the plan's own retry.
 */
export function PlanFollow({ plan, onRetry }: { plan: Plan; onRetry(): void }) {
  const { jobs, presence } = useJobsSnapshot();
  const items = designedItems(plan.items.filter((i) => i.status === "accepted"));
  const live = items.some((i) => i.generation && !isTerminalJobStatus(i.generation.status));
  const now = useNow(5_000, live);
  const states = items.flatMap((item) => {
    const generation = item.generation;
    if (!generation) return [];
    const job = jobs.find((j) => j.id === generation.jobId);
    if (job) return [followState(job, presence, now)];
    // Not in the live feed (older): the plan's own record of it.
    return [
      followState(
        {
          id: generation.jobId,
          type: "content.generate",
          status: generation.status,
          payload: {},
          createdAt: plan.updatedAt,
          // Its freshness is unknown here: never read as stalled.
          updatedAt: new Date(now).toISOString(),
          ...(generation.error ? { error: generation.error } : {}),
        },
        presence,
        now,
      ),
    ];
  });
  const stuck = states.filter((s) => s.kind === "stuck");
  const waiting = states.find((s) => s.kind === "queued");
  const summary = followSummary(states);
  return (
    <span
      data-testid="plan-follow"
      className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 px-1 text-footnote text-fg-2"
    >
      <span className="flex items-center gap-1.5">
        {states.some((s) => s.kind === "running") && <Spinner size={11} />}
        {summary ? `Postlar üretimde: ${summary}` : "Postlar üretime alındı."}
      </span>
      {waiting && waiting.kind === "queued" && (
        <span className="text-fg-3">· {waiting.detail}</span>
      )}
      {stuck.length > 0 && (
        <>
          <span className="min-w-0 truncate text-danger">
            · {stuck[0]?.kind === "stuck" ? stuck[0].detail : ""}
          </span>
          <button
            type="button"
            onClick={onRetry}
            className="font-medium text-accent-text hover:underline"
          >
            Yeniden dene
          </button>
        </>
      )}
    </span>
  );
}

/**
 * "May I do this?" — Allow once / Deny, in the question card's quiet frame (2026-12-07, Burak:
 * "o garip koyu turuncu izin kısmı"): grey words above, the buttons at the top right, only the
 * main button orange. Decided, it is one line like an answered question.
 */
export function ConsentCard({
  message,
  consent,
  busy,
  controller,
  follow,
}: {
  message: Message;
  consent: ConsentPart;
  busy: boolean;
  controller: CardActions;
  /** What the asking step does after the owner allowed it (live). */
  follow?: ConsentFollow | undefined;
}) {
  if (consent.state !== "pending") {
    const outcome = { allowed: "İzin verildi", denied: "Reddedildi", expired: "Süresi doldu" }[
      consent.state
    ];
    return (
      <div className="my-3.5 rounded-[12px] border border-hairline px-4 py-2.5">
        <div className="flex items-baseline gap-2 text-body">
          {consent.state === "allowed" ? (
            <IconCheck size={13} className="shrink-0 translate-y-[2px] text-fg-3" />
          ) : (
            <IconClose size={13} className="shrink-0 translate-y-[2px] text-fg-3" />
          )}
          <span className="min-w-0 flex-1">
            <span className="text-fg-2">{consent.title}</span>
            <span className="text-fg-3"> · </span>
            <span className={consent.state === "allowed" ? "font-medium text-fg" : "text-fg-3"}>
              {outcome}
            </span>
          </span>
        </div>
        {consent.state === "allowed" && follow && <ConsentFollowLine follow={follow} />}
      </div>
    );
  }
  return (
    <div className="my-3.5">
      <div className="mb-1.5 text-caption text-fg-3">İznin bekleniyor</div>
      <div className="flex items-start gap-3 rounded-[12px] border border-hairline px-4 py-3">
        <div className="min-w-0 flex-1">
          <div className="text-heading font-semibold text-fg">{consent.title}</div>
          {consent.detail && (
            <div className="selectable mt-0.5 text-body whitespace-pre-wrap text-fg-2">
              {consent.detail}
            </div>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() => void controller.decideConsent(message, consent, false)}
          >
            Reddet
          </Button>
          <Button
            variant="primary"
            disabled={busy}
            onClick={() => void controller.decideConsent(message, consent, true)}
          >
            Bir kez izin ver
          </Button>
        </div>
      </div>
    </div>
  );
}

/**
 * After "Bir kez izin ver": is the work going on, waiting, or stuck? The jobs of the posts the
 * asking step queued when there are any, else the step itself (running while the reply is on;
 * still "running" after the reply ended means it was cut off).
 */
export function ConsentFollowLine({ follow }: { follow: ConsentFollow }) {
  const { presence } = useJobsSnapshot();
  if (follow.refs.length > 0) {
    return (
      <div data-testid="consent-follow" className="mt-2.5 flex flex-col gap-1">
        {follow.refs.map((id) => (
          <RefFollow key={id} contentId={id} presence={presence} />
        ))}
      </div>
    );
  }
  const step = follow.step;
  let line: { kind: "running" | "stuck" | "done"; text: string } | null = null;
  if (!step) {
    line = follow.replyActive ? { kind: "running", text: "Devam ediyor" } : null;
  } else if (step.state === "running") {
    line = follow.replyActive
      ? { kind: "running", text: `Devam ediyor · ${stepLabel(step.label)}` }
      : {
          kind: "stuck",
          text: "Takıldı · yanıt yarıda kaldı; sürdürmek için “devam et” yaz",
        };
  } else if (step.state === "error") {
    line = { kind: "stuck", text: `Takıldı · ${step.summary ?? stepLabel(step.label)}` };
  } else {
    line = { kind: "done", text: [step.label, step.summary].filter(Boolean).join(" · ") };
  }
  if (!line) return null;
  return (
    <div
      data-testid="consent-follow"
      data-follow={line.kind}
      className={cn(
        "mt-2.5 flex items-center gap-1.5 text-footnote",
        line.kind === "stuck" ? "text-danger" : "text-fg-2",
      )}
    >
      {line.kind === "running" ? (
        <Spinner size={11} />
      ) : line.kind === "stuck" ? (
        <IconCircleX size={12} className="text-danger" />
      ) : (
        <IconCheck size={12} strokeWidth={2} className="text-success" />
      )}
      <span className="min-w-0 truncate">{line.text}</span>
    </div>
  );
}

/** One queued post's job, live (nothing until the job is known). */
function RefFollow({
  contentId,
  presence,
}: {
  contentId: string;
  presence: WorkerPresence | null;
}) {
  const job = usePostJob(contentId, false);
  if (!job) return null;
  return <FollowLine job={job} presence={presence} prefix={jobTitle(job)} />;
}

/** The agent's error; on the last reply "Yeniden dene" sends the last user message again. */
export function ErrorBlock({
  error,
  onRetry,
}: {
  error: ErrorPart;
  onRetry?: (() => Promise<unknown>) | undefined;
}) {
  const [retrying, setRetrying] = useState(false);
  return (
    <div className="my-3.5 flex items-start gap-2 rounded-[12px] border border-hairline px-4 py-2.5 text-body text-fg">
      <IconCircleX size={15} className="mt-[1px] shrink-0 text-danger" />
      <span className="selectable min-w-0 flex-1">{error.message}</span>
      {onRetry && (
        <Button
          size="sm"
          variant="secondary"
          disabled={retrying}
          className="-my-0.5 shrink-0"
          onClick={() => {
            setRetrying(true);
            void onRetry().finally(() => setRetrying(false));
          }}
        >
          {retrying ? "Gönderiliyor…" : "Yeniden dene"}
        </Button>
      )}
    </div>
  );
}

export function NoticeLine({ text }: { text: string }) {
  return <div className="my-3 text-body text-fg-3">{text}</div>;
}

/** Small secondary system line ("Zamanlanmış post yayınlandı · Instagram"). */
export function EventLine({ text }: { text: string }) {
  return <div className="my-3.5 text-body text-fg-2">{text}</div>;
}
