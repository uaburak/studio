// The chat's picture cards (`approval_request` parts, docs/URETIM-RESIM.md §12), as Claude Code
// shows tool rows (2026-12-07, Burak): the pictures of a turn's posts are one fold ("8 ürün
// görseli üretildi · 3 tanesine bakman gerekiyor ›", thumbnails at the far right) that opens
// into one row per picture (a picture made on its own is a cell of the turn's grid, its details
// under its "⋯": ApprovalPanel); a row opens in place into the picture, one sentence about it, the
// problems of the shown picture line by line, and two folds of its own: the check's aspects and
// the tries. One verdict per picture (hazır / bakman gerekiyor / onay bekliyor), never a green
// "Onaylandı" next to a red "Kontrolde sorun var". A picture that still asks comes open, with
// Onayla / Reddet / Yeniden üret ("Yeniden üret" asks first: it is paid). `approval.updated`
// keeps it live.
import type { ApprovalAttempt, ApprovalRequest } from "@studio/contract";
import { useState } from "react";
import {
  FoldBody,
  FoldList,
  FoldListItem,
  FoldRow,
  type FoldState,
} from "../../components/chat/fold.tsx";
import { Button, cn, Spinner, TextField } from "../../components/ui/controls.tsx";
import {
  IconArrowUpRight,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconClose,
  IconExpand,
  IconRetry,
  IconWarning,
} from "../../components/ui/icons.tsx";
import { useImageZoom } from "../../components/ui/zoomable-image.tsx";
import { assetUrl } from "../../lib/api.ts";
import type { LightboxImage } from "../../lib/lightbox.ts";
import type { ChatImage } from "../../lib/transcript.ts";
import { useJobList } from "../../state/studio.tsx";
import { useContent } from "../posts/data.ts";
import { openPostDetail } from "../posts/store.ts";
import {
  goToApproval,
  useApprovalActions,
  useApprovals,
  useConversationApprovals,
} from "./approvals-data.ts";
import { APPROVAL_KIND_LABEL, chosenAsset, outcomeText, successorOf } from "./approvals-model.ts";
import {
  itemProblem,
  itemWarning,
  OUTCOME_TEXT,
  type Problem,
  readProblem as readProblemLine,
  reportSentence,
  shownProblems,
  VERDICT_TEXT,
  type Verdict,
  verdictOf,
} from "./report-view.ts";

/**
 * The picture cards of a turn's posts (and of no post: a product photo): one row, or one fold
 * over their rows ("8 ürün görseli üretildi · 3 tanesine bakman gerekiyor"). Closed unless a
 * picture waits for the owner's decision. The pictures being made show on their posts.
 */
export function ApprovalGroup({ approvalIds }: { approvalIds: readonly string[] }) {
  const queries = useApprovals(approvalIds);
  const loaded = queries.flatMap((q) => (q.data ? [q.data] : []));
  const asks = loaded.filter((a) => a.status === "pending").length;
  const [open, setOpen] = useState<boolean | null>(null);
  // Once something here asked, the fold stays open after the last answer (its outcome shows)
  // until it is closed by hand; an old, decided batch starts closed.
  const [asked, setAsked] = useState(false);
  if (asks > 0 && !asked) setAsked(true);
  const shown = open ?? (asks > 0 || asked);
  if (approvalIds.length === 1) {
    const one = queries[0];
    return (
      <div className="my-1.5" data-testid="approval-group">
        {one?.data ? (
          <ApprovalRow approval={one.data} />
        ) : (
          <LoadingRow failed={Boolean(one?.isError)} />
        )}
      </div>
    );
  }
  const look = loaded.filter((a) => verdictOf(a) === "look").length;
  const state: FoldState =
    loaded.length < approvalIds.length ? "running" : asks > 0 ? "warning" : "done";
  const thumbnails: ChatImage[] = loaded.flatMap((a) => {
    const assetId = shownAsset(a);
    return assetId ? [{ assetId, caption: APPROVAL_KIND_LABEL[a.kind] }] : [];
  });
  const flag =
    asks > 0
      ? `${asks} tanesi onay bekliyor`
      : look > 0
        ? `${look} tanesine bakman gerekiyor`
        : null;
  return (
    <div className="my-1.5" data-testid="approval-group">
      <FoldRow
        state={state}
        title={`${approvalIds.length} ${groupNoun(loaded)} üretildi`}
        flag={flag}
        thumbnails={shown ? [] : thumbnails}
        open={shown}
        onToggle={() => setOpen(!shown)}
        label="Görselleri göster"
      >
        <FoldList label="Görseller">
          {approvalIds.map((id, index) => {
            const q = queries[index];
            return (
              <FoldListItem key={id}>
                {q?.data ? (
                  <ApprovalRow approval={q.data} />
                ) : (
                  <LoadingRow failed={Boolean(q?.isError)} />
                )}
              </FoldListItem>
            );
          })}
        </FoldList>
      </FoldRow>
    </div>
  );
}

function groupNoun(approvals: readonly ApprovalRequest[]): string {
  return approvals.length > 0 && approvals.every((a) => a.kind === "product_image")
    ? "ürün görseli"
    : "görsel";
}

function LoadingRow({ failed }: { failed: boolean }) {
  return (
    <FoldRow
      state={failed ? "error" : "running"}
      title={failed ? "Görsel kaydı yüklenemedi" : "Görsel kaydı yükleniyor…"}
      open={false}
      onToggle={() => {}}
    />
  );
}

function shownAsset(approval: ApprovalRequest): string | null {
  return approval.approvedAssetId ?? approval.assetIds[0] ?? null;
}

/**
 * A product's picture details, opened from its "⋯" (a picture of the turn's grid, a plan's post):
 * one picture on its own, several as rows.
 */
export function ApprovalPanel({
  approvalIds,
  pictures,
  frame = true,
}: {
  approvalIds: readonly string[];
  /** Show the pictures (a post's slot pictures; a picture's own cell shows it already). */
  pictures: boolean;
  /** Its own border and padding (in the chat's flow); false inside a popover. */
  frame?: boolean;
}) {
  const queries = useApprovals(approvalIds);
  const one = approvalIds.length === 1 ? queries[0] : null;
  return (
    <div
      data-testid="product-detail"
      className={frame ? "rounded-[12px] border border-hairline px-3.5 py-3" : undefined}
    >
      {one ? (
        one.data ? (
          <ApprovalDetails approval={one.data} pictures={pictures} bare />
        ) : (
          <LoadingRow failed={Boolean(one.isError)} />
        )
      ) : (
        <ul className="flex flex-col divide-y divide-hairline">
          {approvalIds.map((id, index) => {
            const q = queries[index];
            return (
              <li key={id} className="py-1 first:pt-0 last:pb-0">
                {q?.data ? (
                  <ApprovalRow approval={q.data} />
                ) : (
                  <LoadingRow failed={Boolean(q?.isError)} />
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

const VERDICT_STATE: Record<Verdict, FoldState> = {
  ready: "done",
  look: "warning",
  asks: "warning",
  rejected: "error",
  replaced: "none",
};

/**
 * One picture: a quiet row (its post, its verdict, the tries) that opens into its card. A picture
 * that waits for the owner comes open.
 */
export function ApprovalRow({ approval }: { approval: ApprovalRequest }) {
  const verdict = verdictOf(approval);
  // Open when it asks; once decided it stays as the owner left it (no jump under the cursor).
  const [open, setOpen] = useState(verdict === "asks");
  const content = useContent(approval.contentId);
  const tries = approval.checkReport?.attempts?.length ?? 1;
  const assetId = shownAsset(approval);
  const title = content.data?.title ?? APPROVAL_KIND_LABEL[approval.kind];
  const flagged = verdict === "look" || verdict === "asks";
  const meta = [flagged ? null : VERDICT_TEXT[verdict], tries > 1 ? `${tries} denemede` : null]
    .filter(Boolean)
    .join(" · ");
  if (open) {
    return (
      <div data-testid="approval-row" data-verdict={verdict} className="my-1">
        <ApprovalDetails approval={approval} title={title} onClose={() => setOpen(false)} />
      </div>
    );
  }
  return (
    <div data-testid="approval-row" data-verdict={verdict}>
      <FoldRow
        state={VERDICT_STATE[verdict]}
        title={title}
        meta={meta || null}
        flag={flagged ? VERDICT_TEXT[verdict] : null}
        thumbnails={assetId ? [{ assetId, caption: title }] : []}
        open={false}
        onToggle={() => setOpen(true)}
        label={`Ayrıntıları göster: ${title}`}
        strong
      >
        {/* Opens into the card above (the row is replaced by it). */}
        <span hidden />
      </FoldRow>
    </div>
  );
}

const PILL_TONE: Record<Verdict, string> = {
  asks: "bg-warning/15 text-warning",
  look: "bg-warning/15 text-warning",
  ready: "bg-success/15 text-success",
  rejected: "bg-danger/15 text-danger",
  replaced: "bg-control text-fg-2",
};

/** "Onay bekliyor", "Hazır": the picture's verdict as a small coloured label. */
function VerdictPill({ verdict }: { verdict: Verdict }) {
  const text = VERDICT_TEXT[verdict];
  return (
    <span
      className={cn(
        "inline-flex h-5 shrink-0 items-center rounded-full px-2 text-caption font-semibold",
        PILL_TONE[verdict],
      )}
    >
      {text.charAt(0).toLocaleUpperCase("tr") + text.slice(1)}
    </span>
  );
}

type Opened = "checks" | "tries" | null;

/**
 * A picture's card (2026-12-10, Burak: "bu kısmı hiç sevmiyorum, daha güzel ve kullanışlı olsun"):
 * the picture large on the left; on the right its name and verdict, what is wrong in one soft
 * box (or one sentence when nothing is), the check / the tries / the post as one row of small
 * links that open under it, and the decision at the bottom. "Yeniden üret" offers the problems
 * as ready instructions. In a popover (`bare`) it has no frame and no picture of its own.
 */
export function ApprovalDetails({
  approval,
  pictures = true,
  bare = false,
  title,
  onClose,
}: {
  approval: ApprovalRequest;
  /** Show the candidates (off under a picture's own cell: it shows the picture already). */
  pictures?: boolean;
  /** On its own (a product's detail, a popover): no frame. */
  bare?: boolean;
  /** The card's name (its post); none: no header. */
  title?: string;
  /** Folds the card back into its row. */
  onClose?: () => void;
}) {
  const [picked, setPicked] = useState<string | null>(null);
  const [opened, setOpened] = useState<Opened>(null);
  const verdict = verdictOf(approval);
  const pending = approval.status === "pending";
  const chosen = pending ? chosenAsset(approval, picked) : approval.approvedAssetId;
  const report = approval.checkReport;
  const problems = report ? shownProblems(report) : [];
  const warnings = report ? report.items.flatMap((i) => itemWarning(i) ?? []) : [];
  const tries = report?.attempts?.length ?? 1;
  const toggle = (which: Exclude<Opened, null>) => setOpened(opened === which ? null : which);
  const showPictures = pictures || approval.assetIds.length > 1;
  return (
    <div
      data-testid="approval-details"
      data-approval={approval.id}
      className={cn(
        "flex min-w-0 flex-col gap-3",
        !bare && "rounded-[14px] border border-hairline bg-surface-1/60 p-3",
      )}
    >
      <div className="flex min-w-0 flex-wrap items-stretch gap-3.5">
        {showPictures && (
          <Candidates
            approval={approval}
            chosen={chosen}
            onPick={pending && approval.assetIds.length > 1 ? setPicked : null}
          />
        )}
        <div className="flex min-w-[220px] flex-1 flex-col gap-2.5">
          {title !== undefined && (
            <div className="flex min-w-0 items-center gap-2">
              <span className="min-w-0 truncate text-body font-semibold text-fg">{title}</span>
              <VerdictPill verdict={verdict} />
              {tries > 1 && (
                <span className="shrink-0 text-footnote text-fg-3">{tries} denemede</span>
              )}
              {onClose && (
                <button
                  type="button"
                  aria-label={`Ayrıntıları gizle: ${title}`}
                  onClick={onClose}
                  className="ml-auto flex size-6 shrink-0 items-center justify-center rounded-full text-fg-3 hover:bg-control hover:text-fg"
                >
                  <IconChevronDown size={14} strokeWidth={1.75} className="rotate-180" />
                </button>
              )}
            </div>
          )}
          {problems.length > 0 ? (
            <ul
              aria-label="Görseldeki sorunlar"
              className="flex flex-col gap-1.5 rounded-[10px] bg-warning/10 px-3 py-2.5"
            >
              {problems.map((problem, index) => (
                <ProblemLine key={`${index}-${problem.kind}`} problem={problem} />
              ))}
            </ul>
          ) : (
            <p className="selectable flex items-start gap-2 text-footnote text-fg-2">
              {report?.passed && (
                <IconCheck size={13} strokeWidth={2.25} className="mt-0.5 shrink-0 text-success" />
              )}
              {reportSentence(report)}
            </p>
          )}
          {warnings.length > 0 && (
            <ul aria-label="Uyarılar" className="flex flex-col gap-1 text-footnote">
              {warnings.map((warning) => (
                <li key={warning} className="selectable text-fg-3">
                  {warning}
                </li>
              ))}
            </ul>
          )}
          {!pending && (approval.status !== "approved" || approval.contentId === null) && (
            <Outcome approval={approval} />
          )}
          <div className="flex flex-wrap items-center gap-1.5">
            <CheckToggle approval={approval} open={opened === "checks"} onToggle={toggle} />
            {tries > 1 && (
              <LinkChip
                label={`${tries} deneme`}
                open={opened === "tries"}
                onClick={() => toggle("tries")}
              />
            )}
            <PostLink contentId={approval.contentId} />
          </div>
          {opened === "checks" && <CheckItems approval={approval} />}
          {opened === "tries" && <Attempts approval={approval} />}
          {pending && (
            <div className="mt-auto pt-1">
              <ApprovalActions
                approval={approval}
                assetId={chosen}
                layout="card"
                suggestions={problems.map((p) => p.text)}
              />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/** A small rounded link of the card ("Kontrol maddeleri · 8 temiz · 1 sorun ›"). */
function LinkChip({
  label,
  flag,
  open,
  onClick,
  external = false,
}: {
  label: string;
  flag?: string | null;
  open?: boolean;
  onClick(): void;
  external?: boolean;
}) {
  return (
    <button
      type="button"
      aria-expanded={external ? undefined : open}
      onClick={onClick}
      className={cn(
        "flex h-7 items-center gap-1 rounded-full px-2.5 text-footnote transition-colors",
        open
          ? "bg-control-hover text-fg"
          : "bg-control text-fg-2 hover:bg-control-hover hover:text-fg",
      )}
    >
      <span>{label}</span>
      {flag && <span className="text-warning">· {flag}</span>}
      {external ? (
        <IconArrowUpRight size={12} strokeWidth={1.75} className="shrink-0" />
      ) : (
        <IconChevronDown
          size={12}
          strokeWidth={1.75}
          className={cn("shrink-0 transition-transform duration-200", open && "rotate-180")}
        />
      )}
    </button>
  );
}

function ProblemLine({ problem }: { problem: Problem }) {
  return (
    <li className="flex items-start gap-2 text-footnote">
      <IconWarning size={13} className="mt-[2px] shrink-0 text-warning" />
      <span className="selectable min-w-0 flex-1">
        <span className="font-semibold text-fg">{problem.kind}</span>
        <span className="text-fg-2"> · {problem.text}</span>
        {problem.pairs.length > 0 && (
          <span className="mt-1 flex flex-col gap-1">
            {problem.pairs.map((pair) => (
              <span
                key={pair.expected}
                className="grid grid-cols-[72px_1fr] gap-x-2 rounded-[6px] bg-control/60 px-2 py-1"
              >
                <span className="text-fg-3">Beklenen</span>
                <span className="text-fg">{pair.expected}</span>
                <span className="text-fg-3">Görselde</span>
                <span className="text-danger/90">{pair.seen}</span>
              </span>
            ))}
          </span>
        )}
      </span>
    </li>
  );
}

/** "Kontrol maddeleri · 8 temiz · 1 sorun": opens every aspect the check looked at. */
function CheckToggle({
  approval,
  open,
  onToggle,
}: {
  approval: ApprovalRequest;
  open: boolean;
  onToggle(which: "checks"): void;
}) {
  const report = approval.checkReport;
  if (!report || report.items.length === 0) return null;
  const failed = report.items.filter((i) => !i.ok).length;
  return (
    <LinkChip
      label={`Kontrol maddeleri · ${report.items.length - failed} temiz`}
      flag={failed > 0 ? `${failed} sorun` : null}
      open={open}
      onClick={() => onToggle("checks")}
    />
  );
}

function CheckItems({ approval }: { approval: ApprovalRequest }) {
  const report = approval.checkReport;
  if (!report) return null;
  return (
    <ul
      aria-label="Kontrol raporu"
      className="flex animate-fade-in flex-col gap-1 rounded-[10px] bg-control/50 px-3 py-2.5"
    >
      {report.items.map((item, index) => {
        const problem = item.ok ? null : itemProblem(item);
        const warning = item.ok ? itemWarning(item) : null;
        return (
          <li key={`${index}-${item.aspect}`} className="flex items-start gap-2 text-footnote">
            {item.ok ? (
              <IconCheck size={12} strokeWidth={2.25} className="mt-0.5 shrink-0 text-success" />
            ) : (
              <IconClose size={12} strokeWidth={2.25} className="mt-0.5 shrink-0 text-danger" />
            )}
            <span className="selectable min-w-0 flex-1">
              <span className={item.ok ? "text-fg-2" : "font-medium text-fg"}>
                {problem ? problem.kind : item.aspect}
              </span>
              {problem && <span className="text-fg-2"> · {problem.text}</span>}
              {warning && <span className="text-fg-3"> · {warning}</span>}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

/** One row per try (seçildi / yeniden üretildi / kullanılmadı). */
function Attempts({ approval }: { approval: ApprovalRequest }) {
  const attempts = approval.checkReport?.attempts ?? [];
  if (attempts.length < 2) return null;
  return (
    <div className="flex animate-fade-in flex-col rounded-[10px] bg-control/50 px-2 py-1.5">
      {attempts.map((attempt) => (
        <AttemptRow key={attempt.attempt} attempt={attempt} />
      ))}
    </div>
  );
}

function AttemptRow({ attempt }: { attempt: ApprovalAttempt }) {
  const [open, setOpen] = useState(false);
  const problems = attempt.problems.map(readProblemLine);
  return (
    <FoldRow
      state={attempt.passed ? "done" : attempt.outcome === "chosen" ? "warning" : "error"}
      title={`Deneme ${attempt.attempt}`}
      meta={[
        OUTCOME_TEXT[attempt.outcome],
        attempt.passed ? "kontrolden geçti" : `${problems.length} sorun`,
      ].join(" · ")}
      open={open}
      onToggle={() => setOpen(!open)}
      strong
    >
      {problems.length > 0 ? (
        <FoldBody>
          <ul className="flex flex-col gap-1.5">
            {problems.map((problem, index) => (
              <ProblemLine key={`${index}-${problem.kind}`} problem={problem} />
            ))}
          </ul>
        </FoldBody>
      ) : null}
    </FoldRow>
  );
}

/** "Postu aç ↗": the post the picture is for. */
function PostLink({ contentId }: { contentId: string | null }) {
  const content = useContent(contentId);
  if (!contentId || !content.data) return null;
  return <LinkChip label="Postu aç" external onClick={() => openPostDetail(contentId)} />;
}

function Candidates({
  approval,
  chosen,
  onPick,
}: {
  approval: ApprovalRequest;
  chosen: string | null;
  /** Picking is possible (several candidates, still pending). */
  onPick: ((assetId: string) => void) | null;
}) {
  const multiple = approval.assetIds.length > 1;
  const images: LightboxImage[] = approval.assetIds.map((assetId, index) => ({
    assetId,
    caption: multiple ? `Seçenek ${index + 1}` : APPROVAL_KIND_LABEL[approval.kind],
    // "Alanı düzelt" in the viewer: the picture's new version replaces this card's (pending) or
    // goes where the approved one is.
    fix: { kind: "approval", approvalId: approval.id, assetId },
  }));
  const zoom = useImageZoom(images);
  return (
    <div
      className={cn(
        "grid shrink-0 gap-2",
        multiple ? "w-[min(100%,288px)] grid-cols-2" : "w-[148px] grid-cols-1",
      )}
    >
      {images.map((image, index) => {
        const isChosen = multiple && chosen === image.assetId;
        const decidedOther = approval.status === "approved" && multiple && chosen !== image.assetId;
        return (
          <div
            key={image.assetId}
            className={cn(
              "group relative w-full overflow-hidden rounded-[10px] bg-control",
              decidedOther && "opacity-45",
            )}
            style={{ aspectRatio: "4 / 5" }}
          >
            <button
              type="button"
              aria-label={`Görseli büyüt: ${image.caption}`}
              onClick={(event) => zoom.open(index, event.currentTarget)}
              className="absolute inset-0"
            >
              <img
                ref={zoom.ref(index)}
                src={assetUrl(image.assetId)}
                alt=""
                draggable={false}
                loading="lazy"
                className="size-full object-cover"
              />
              <span className="pointer-events-none absolute inset-0 bg-black/0 transition-colors duration-200 group-hover:bg-black/15" />
              <span className="pointer-events-none absolute top-2 right-2 flex size-6 items-center justify-center rounded-full bg-black/45 text-white opacity-0 transition-opacity duration-200 group-hover:opacity-100">
                <IconExpand size={12} strokeWidth={2} />
              </span>
            </button>
            {isChosen && (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 rounded-[10px] shadow-[inset_0_0_0_3px_var(--accent-default)]"
              />
            )}
            {multiple && (
              // biome-ignore lint/a11y/useSemanticElements: a badge on the picture that picks it, read as a radio
              <button
                type="button"
                role="radio"
                aria-checked={isChosen}
                aria-label={`${image.caption} seç`}
                disabled={!onPick}
                onClick={() => onPick?.(image.assetId)}
                className={cn(
                  "absolute top-2 left-2 flex h-6 items-center gap-1 rounded-full px-2 text-caption font-semibold",
                  isChosen ? "bg-accent text-on-accent" : "bg-black/55 text-white",
                  onPick ? "hover:bg-accent-hover hover:text-on-accent" : "cursor-default",
                )}
              >
                {isChosen && <IconCheck size={11} strokeWidth={2.5} />}
                {index + 1}
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** What happened to a rejected or replaced picture; a replaced one links to its successor. */
function Outcome({ approval }: { approval: ApprovalRequest }) {
  const superseded = approval.status === "superseded";
  const others = useConversationApprovals(approval.conversationId, superseded);
  const jobs = useJobList();
  const successor = successorOf(approval, others.data ?? []);
  const job = approval.regenerateJobId
    ? jobs.find((j) => j.id === approval.regenerateJobId)
    : undefined;
  // While the new one is being made its frame shows it (one indicator per job).
  const failed =
    superseded && !successor && (job?.status === "failed" || job?.status === "cancelled");
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-footnote text-fg-3">
      <span className="selectable">{outcomeText(approval)}</span>
      {failed && <span className="text-danger">Yeniden üretim başarısız oldu.</span>}
      {successor && (
        <button
          type="button"
          onClick={() => goToApproval(successor)}
          className="flex items-center gap-1 font-medium text-accent-text hover:underline"
        >
          Yeni görsele git
          <IconChevronRight size={11} strokeWidth={2} />
        </button>
      )}
    </div>
  );
}

/**
 * Onayla / Reddet / Yeniden üret. `card`: full-size buttons, the regenerate choices open under
 * them; `row`: small buttons for the details panel's list.
 */
export function ApprovalActions({
  approval,
  assetId,
  layout,
  chooseInChat = false,
  suggestions = [],
}: {
  approval: ApprovalRequest;
  /** The candidate "Onayla" uses. */
  assetId: string | null;
  layout: "card" | "row";
  /** Several candidates outside the card: "Seç ve onayla" opens the card to pick one. */
  chooseInChat?: boolean;
  /** The picture's problems: offered as instructions for a new round. */
  suggestions?: readonly string[];
}) {
  const actions = useApprovalActions(approval);
  const [regenerating, setRegenerating] = useState(false);
  const size = layout === "row" ? "sm" : "md";
  const multiple = approval.assetIds.length > 1;
  const regenerateReason = approval.canRegenerate
    ? null
    : "Bu görselin üretim isteği bilinmiyor; yeniden üretilemez.";
  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <Button
          variant="primary"
          size={size}
          disabled={actions.busy !== null}
          onClick={() => (chooseInChat ? goToApproval(approval) : void actions.approve(assetId))}
        >
          {actions.busy === "approve" ? (
            <Spinner size={11} />
          ) : (
            <IconCheck size={13} strokeWidth={2.25} />
          )}
          {chooseInChat
            ? "Seç ve onayla"
            : multiple && layout === "card" && assetId
              ? `${approval.assetIds.indexOf(assetId) + 1}. seçeneği onayla`
              : "Onayla"}
        </Button>
        <Button
          variant="secondary"
          size={size}
          disabled={actions.busy !== null}
          onClick={() => void actions.reject()}
        >
          {actions.busy === "reject" && <Spinner size={11} />}
          Reddet
        </Button>
        <span title={regenerateReason ?? undefined} className="inline-flex">
          <Button
            variant={layout === "card" ? "ghost" : "secondary"}
            size={size}
            aria-expanded={regenerating}
            disabled={actions.busy !== null || regenerateReason !== null}
            onClick={() => setRegenerating((open) => !open)}
          >
            <IconRetry size={12} strokeWidth={1.75} />
            Yeniden üret
          </Button>
        </span>
      </div>
      {regenerating && (
        <RegenerateForm
          busy={actions.busy === "regenerate"}
          compact={layout === "row"}
          suggestions={suggestions}
          onCancel={() => setRegenerating(false)}
          onSubmit={async (input) => {
            if (await actions.regenerate(input)) setRegenerating(false);
          }}
        />
      )}
    </div>
  );
}

/** The owner's consent to a new (paid) round, with an optional instruction. */
export function RegenerateForm({
  busy,
  compact = false,
  suggestions = [],
  onSubmit,
  onCancel,
}: {
  busy: boolean;
  compact?: boolean;
  /** Ready instructions (the picture's problems): one click fills the field. */
  suggestions?: readonly string[];
  onSubmit(input: { preserveLabelComposite: boolean; instructions?: string }): void;
  onCancel(): void;
}) {
  const [instructions, setInstructions] = useState("");
  const submit = () =>
    onSubmit({
      preserveLabelComposite: false,
      ...(instructions.trim() ? { instructions: instructions.trim() } : {}),
    });
  return (
    <form
      aria-label="Yeniden üret"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
      className="flex flex-col gap-2.5 rounded-[10px] bg-control/60 p-3"
    >
      <TextField
        aria-label="Ek talimat"
        placeholder="Ek talimat (isteğe bağlı): daha sıcak ışık, ahşap masa…"
        value={instructions}
        maxLength={2000}
        onChange={(event) => setInstructions(event.target.value)}
        className="w-full"
      />
      {suggestions.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-footnote text-fg-3">Düzelt:</span>
          {suggestions.map((text) => (
            <button
              key={text}
              type="button"
              onClick={() => setInstructions(fixInstruction(text))}
              className="max-w-full truncate rounded-full bg-control px-2.5 py-1 text-footnote text-fg-2 hover:bg-control-hover hover:text-fg"
            >
              {text}
            </button>
          ))}
        </div>
      )}
      <div className="flex items-center gap-1.5">
        <Button type="submit" variant="primary" size={compact ? "sm" : "md"} disabled={busy}>
          {busy && <Spinner size={11} />}
          Yeniden üret
        </Button>
        <Button variant="ghost" size={compact ? "sm" : "md"} disabled={busy} onClick={onCancel}>
          Vazgeç
        </Button>
        <span className="ml-auto text-footnote text-fg-3">Yeni üretim ücretlidir.</span>
      </div>
    </form>
  );
}

/** A problem as an instruction for the next round ("Düzelt: Ürün üstteki metin bandına giriyor"). */
function fixInstruction(problem: string): string {
  return `Şunu düzelt: ${problem.replace(/\.$/, "")}.`;
}
