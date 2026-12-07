// The chat's picture cards (`approval_request` parts, docs/URETIM-RESIM.md §12), as Claude Code
// shows tool rows (2026-12-07, Burak): the pictures of a run of messages are one fold ("8 ürün
// görseli üretildi · 3 tanesine bakman gerekiyor ›", thumbnails at the far right) that opens
// into one row per picture; a row opens in place into the picture, one sentence about it, the
// problems of the shown picture line by line, and two folds of its own: the check's aspects and
// the tries. One verdict per picture (hazır / bakman gerekiyor / onay bekliyor), never a green
// "Onaylandı" next to a red "Kontrolde sorun var". A picture that still asks comes open, with
// Onayla / Reddet / Yeniden üret ("Yeniden üret" asks first: it is paid). `approval.updated`
// keeps it live.
import { type ApprovalAttempt, type ApprovalRequest, isTerminalJobStatus } from "@studio/contract";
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
  IconCheck,
  IconChevronRight,
  IconClose,
  IconExpand,
  IconRetry,
  IconWarning,
} from "../../components/ui/icons.tsx";
import { useImageZoom } from "../../components/ui/zoomable-image.tsx";
import { assetUrl } from "../../lib/api.ts";
import { approvalFollowJob } from "../../lib/job-follow.ts";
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

/** The pictures of consecutive picture messages: one row, or one fold over their rows. */
export function ApprovalGroup({ approvalIds }: { approvalIds: readonly string[] }) {
  const queries = useApprovals(approvalIds);
  const jobs = useJobList();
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
  const placing = loaded.some((a) => isPlacing(jobs, a));
  const state: FoldState =
    loaded.length < approvalIds.length || placing ? "running" : asks > 0 ? "warning" : "done";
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

function isPlacing(jobs: ReturnType<typeof useJobList>, approval: ApprovalRequest): boolean {
  const job = approvalFollowJob(jobs, approval);
  return Boolean(job && !isTerminalJobStatus(job.status));
}

const VERDICT_STATE: Record<Verdict, FoldState> = {
  ready: "done",
  look: "warning",
  asks: "warning",
  rejected: "error",
  replaced: "none",
};

/** One picture: its post, its verdict, the tries; opens into the picture and its report. */
export function ApprovalRow({ approval }: { approval: ApprovalRequest }) {
  const verdict = verdictOf(approval);
  // Open when it asks; once decided it stays as the owner left it (no jump under the cursor).
  const [open, setOpen] = useState(verdict === "asks");
  const content = useContent(approval.contentId);
  const jobs = useJobList();
  const placing = isPlacing(jobs, approval);
  const tries = approval.checkReport?.attempts?.length ?? 1;
  const assetId = shownAsset(approval);
  const flagged = verdict === "look" || verdict === "asks";
  const meta = [
    placing ? "posta yerleştiriliyor" : flagged ? null : VERDICT_TEXT[verdict],
    tries > 1 ? `${tries} denemede` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const isOpen = open;
  return (
    <div data-testid="approval-row" data-verdict={verdict}>
      <FoldRow
        state={placing ? "running" : VERDICT_STATE[verdict]}
        title={content.data?.title ?? APPROVAL_KIND_LABEL[approval.kind]}
        meta={meta || null}
        flag={flagged ? VERDICT_TEXT[verdict] : null}
        thumbnails={
          assetId && !isOpen ? [{ assetId, caption: content.data?.title ?? "Görsel" }] : []
        }
        open={isOpen}
        onToggle={() => setOpen(!isOpen)}
        label={`Ayrıntıları göster: ${content.data?.title ?? APPROVAL_KIND_LABEL[approval.kind]}`}
        strong
      >
        <ApprovalDetails approval={approval} />
      </FoldRow>
    </div>
  );
}

/** What a picture row opens into: the picture, one sentence, its problems, the two folds. */
export function ApprovalDetails({ approval }: { approval: ApprovalRequest }) {
  const [picked, setPicked] = useState<string | null>(null);
  const pending = approval.status === "pending";
  const chosen = pending ? chosenAsset(approval, picked) : approval.approvedAssetId;
  const report = approval.checkReport;
  const problems = report ? shownProblems(report) : [];
  const warnings = report ? report.items.flatMap((i) => itemWarning(i) ?? []) : [];
  return (
    // Under the row's words, no extra line: the list's frame already holds it (Burak: "toparla").
    <FoldBody className="ml-[22px] border-l-0 pl-0">
      <div data-testid="approval-details" className="flex min-w-0 flex-wrap items-start gap-3.5">
        <Candidates
          approval={approval}
          chosen={chosen}
          onPick={pending && approval.assetIds.length > 1 ? setPicked : null}
        />
        {/* One size, one column (2026-12-07, Burak: "bu alan çok karışık, toparla"): the
            problems, or one sentence when there are none; then the check, the tries and the post
            as quiet small links. */}
        <div className="flex min-w-[200px] flex-1 flex-col gap-1.5 text-footnote">
          {problems.length > 0 ? (
            <ul aria-label="Görseldeki sorunlar" className="flex flex-col gap-1.5">
              {problems.map((problem, index) => (
                <ProblemLine key={`${index}-${problem.kind}`} problem={problem} />
              ))}
            </ul>
          ) : (
            <p className="selectable text-fg-2">{reportSentence(report)}</p>
          )}
          {warnings.length > 0 && (
            <ul aria-label="Uyarılar" className="flex flex-col gap-1">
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
          <div className="mt-0.5 flex flex-col">
            <CheckItems approval={approval} />
            <Attempts approval={approval} />
            <PostLink contentId={approval.contentId} />
          </div>
        </div>
      </div>
      {pending && <ApprovalActions approval={approval} assetId={chosen} layout="card" />}
    </FoldBody>
  );
}

function ProblemLine({ problem }: { problem: Problem }) {
  return (
    <li className="flex items-start gap-2 text-footnote">
      <IconWarning size={12} className="mt-[3px] shrink-0 text-warning" />
      <span className="selectable min-w-0 flex-1">
        <span className="font-medium text-fg">{problem.kind}</span>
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

/** "Kontrol maddeleri · 8 temiz · 1 sorun ›": every aspect the check looked at. */
function CheckItems({ approval }: { approval: ApprovalRequest }) {
  const [open, setOpen] = useState(false);
  const report = approval.checkReport;
  if (!report || report.items.length === 0) return null;
  const failed = report.items.filter((i) => !i.ok);
  const clean = report.items.length - failed.length;
  return (
    <FoldRow
      state="none"
      small
      title="Kontrol maddeleri"
      meta={`${clean} temiz`}
      flag={failed.length > 0 ? `${failed.length} sorun` : null}
      open={open}
      onToggle={() => setOpen(!open)}
    >
      <FoldBody>
        <ul aria-label="Kontrol raporu" className="flex flex-col gap-1">
          {report.items.map((item, index) => {
            const problem = item.ok ? null : itemProblem(item);
            const warning = item.ok ? itemWarning(item) : null;
            return (
              <li key={`${index}-${item.aspect}`} className="flex items-start gap-2 text-footnote">
                {item.ok ? (
                  <IconCheck
                    size={12}
                    strokeWidth={2.25}
                    className="mt-0.5 shrink-0 text-success"
                  />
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
      </FoldBody>
    </FoldRow>
  );
}

/** "Denemeler · 3 ›": one row per try (seçildi / yeniden üretildi / kullanılmadı). */
function Attempts({ approval }: { approval: ApprovalRequest }) {
  const [open, setOpen] = useState(false);
  const attempts = approval.checkReport?.attempts ?? [];
  if (attempts.length < 2) return null;
  return (
    <FoldRow
      state="none"
      small
      title="Denemeler"
      meta={`${attempts.length} deneme`}
      open={open}
      onToggle={() => setOpen(!open)}
    >
      <FoldBody className="gap-0">
        {attempts.map((attempt) => (
          <AttemptRow key={attempt.attempt} attempt={attempt} />
        ))}
      </FoldBody>
    </FoldRow>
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

/** "Postu aç ›": the post the picture is for. */
export function PostLink({ contentId }: { contentId: string | null }) {
  const content = useContent(contentId);
  if (!contentId || !content.data) return null;
  return (
    <button
      type="button"
      onClick={() => openPostDetail(contentId)}
      className="group flex min-h-6 w-fit items-center gap-1.5 text-footnote text-fg-2 hover:text-fg"
    >
      <span className="group-hover:underline">Postu aç</span>
      <IconChevronRight size={11} strokeWidth={1.75} className="shrink-0" />
    </button>
  );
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
  const images: ChatImage[] = approval.assetIds.map((assetId, index) => ({
    assetId,
    caption: multiple ? `Seçenek ${index + 1}` : APPROVAL_KIND_LABEL[approval.kind],
  }));
  const zoom = useImageZoom(images);
  return (
    <div
      className={cn(
        "grid shrink-0 gap-2",
        multiple ? "w-[min(100%,232px)] grid-cols-2" : "w-[120px] grid-cols-1",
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
  const making =
    superseded && !successor && (job?.status === "queued" || job?.status === "running");
  const failed =
    superseded && !successor && (job?.status === "failed" || job?.status === "cancelled");
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-footnote text-fg-3">
      <span className="selectable">{outcomeText(approval)}</span>
      {making && (
        <span className="flex items-center gap-1.5 text-fg-3">
          <Spinner size={11} /> Yeni görsel üretiliyor…
        </span>
      )}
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
}: {
  approval: ApprovalRequest;
  /** The candidate "Onayla" uses. */
  assetId: string | null;
  layout: "card" | "row";
  /** Several candidates outside the card: "Seç ve onayla" opens the card to pick one. */
  chooseInChat?: boolean;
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
            variant="secondary"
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
  onSubmit,
  onCancel,
}: {
  busy: boolean;
  compact?: boolean;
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
