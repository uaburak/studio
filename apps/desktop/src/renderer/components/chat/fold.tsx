// The chat's one fold (2026-12-07, Burak: "Claude Code'daki gibi olsun"): a row is a state mark,
// its words, a chevron and, at the far right, small thumbnails. A row opens in place: into a
// framed list of rows (each opening on its own) or into what it really holds. A row with
// nothing to show has no chevron and does not open. Folds start closed; whatever needs a look
// says so on the closed row.
import type { ReactNode } from "react";
import type { ChatImage } from "../../lib/transcript.ts";
import { cn, Spinner } from "../ui/controls.tsx";
import { IconCheck, IconChevronRight, IconCircleX, IconWarning } from "../ui/icons.tsx";
import { StepThumbnails } from "./images.tsx";

export type FoldState =
  | "done"
  | "running"
  | "waiting"
  | "warning"
  | "error"
  | "none"
  /** A finished task of the turn's list (Claude Code's filled check). */
  | "complete"
  /** A task of the turn's list still to come (a dashed circle). */
  | "pending"
  /** A task of the turn's list that will not be done (a grey cross). */
  | "skipped";

/** The row's state mark: check, spinner, empty or dashed circle, warning, red or grey cross. */
/** The chat's one check: a tick in a filled grey circle. */
export function CheckMark({ className }: { className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "flex size-[14px] shrink-0 items-center justify-center rounded-full bg-fg-3 text-page",
        className,
      )}
    >
      <IconCheck size={9} strokeWidth={3.25} />
    </span>
  );
}

export function FoldMark({ state }: { state: FoldState }) {
  return (
    <span aria-hidden="true" className="flex size-3.5 shrink-0 items-center justify-center">
      {state === "running" ? (
        <Spinner size={12} />
      ) : state === "waiting" ? (
        <span className="size-[11px] rounded-full border-[1.5px] border-fg-3" />
      ) : state === "pending" ? (
        <span className="size-[12px] rounded-full border-[1.5px] border-dashed border-fg-3" />
      ) : state === "skipped" ? (
        <IconCircleX size={13} className="text-fg-3" />
      ) : state === "warning" ? (
        <IconWarning size={13} className="text-warning" />
      ) : state === "error" ? (
        <IconCircleX size={13} className="text-danger" />
      ) : state === "complete" || state === "done" ? (
        // One check everywhere in the chat: the filled grey circle (2026-12-10, Burak: "tüm tik
        // olanlar İzin verildi'deki gibi olsun").
        <CheckMark />
      ) : null}
    </span>
  );
}

export function FoldRow({
  state,
  title,
  meta,
  flag,
  thumbnails = [],
  open,
  onToggle,
  children,
  testId,
  label,
  strong = false,
  small = false,
}: {
  state: FoldState;
  /** The row's words ("8 ürün görseli üretildi", "Maxtech"). */
  title: ReactNode;
  /** Grey words after the title ("2 denemede"). */
  meta?: ReactNode;
  /** A short warning after the meta ("kontrol gerekli"). */
  flag?: string | null | undefined;
  thumbnails?: ChatImage[];
  open: boolean;
  onToggle(): void;
  /** What the row opens into; none: the row does not open. */
  children?: ReactNode;
  testId?: string;
  /** Accessible name of the row's button. */
  label?: string;
  /** The title reads in the main text colour (an item of a list), not in grey. */
  strong?: boolean;
  /** A secondary row inside a detail (footnote size; no mark when its state is "none"). */
  small?: boolean;
}) {
  const opens = children !== undefined && children !== null && children !== false;
  const words = (
    <>
      {!(small && state === "none") && <FoldMark state={state} />}
      <span
        className={cn(
          "min-w-0 truncate",
          state === "error" && !strong ? "text-danger" : strong ? "text-fg" : "text-fg-2",
          opens && "group-hover/fold:text-fg",
        )}
      >
        {title}
      </span>
      {meta && <span className="min-w-0 shrink truncate text-fg-3">· {meta}</span>}
      {flag && <span className="shrink-0 text-warning">· {flag}</span>}
    </>
  );
  return (
    <div data-testid={testId} data-open={open || undefined}>
      <div className={cn("flex w-full min-w-0 items-center", small ? "min-h-6" : "min-h-7")}>
        {opens ? (
          <button
            type="button"
            aria-expanded={open}
            aria-label={label}
            onClick={onToggle}
            className={cn(
              "group/fold flex min-w-0 flex-1 items-center gap-2 self-stretch rounded-[6px] py-0.5 text-left",
              small ? "gap-1.5 text-footnote" : "text-body",
            )}
          >
            {words}
            <IconChevronRight
              size={small ? 11 : 13}
              strokeWidth={1.75}
              className={cn(
                "shrink-0 text-fg-3 transition-transform duration-200 ease-snap group-hover/fold:text-fg",
                open && "rotate-90",
              )}
            />
          </button>
        ) : (
          <div
            className={cn(
              "flex min-w-0 flex-1 items-center gap-2 py-0.5",
              small ? "text-footnote" : "text-body",
            )}
          >
            {words}
          </div>
        )}
        <StepThumbnails images={thumbnails} />
      </div>
      {opens && open && <div className="animate-fade-in">{children}</div>}
    </div>
  );
}

/** The framed list a summary row opens into (one row per item, hairlines between). */
export function FoldList({ children, label }: { children: ReactNode; label?: string }) {
  return (
    <ul
      aria-label={label}
      className="mt-1.5 flex flex-col divide-y divide-hairline rounded-[10px] border border-hairline"
    >
      {children}
    </ul>
  );
}

export function FoldListItem({ children }: { children: ReactNode }) {
  return <li className="min-w-0 px-3 py-1">{children}</li>;
}

/** What an inner row opens into: its content under a thin line on the left. */
export function FoldBody({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      className={cn(
        "mt-0.5 mb-2 ml-[6px] flex flex-col gap-2 border-l border-hairline pl-3.5",
        className,
      )}
    >
      {children}
    </div>
  );
}
