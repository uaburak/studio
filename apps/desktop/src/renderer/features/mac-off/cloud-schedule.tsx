// "Yayın takvimi" of the owner in the web app (mac-off-model.ts): the cloud's pending publishes,
// read live (StudioIOS MacOff/CloudScheduleViewController.swift). A row's date can be moved and
// its publish cancelled; the cloud publishes the rest on time also while the Mac is off. The Mac
// app's look on a desktop (a page column, the actions on the row), the iPhone's on a phone (a
// grouped list, a tap opens the actions sheet).
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { MobileLargeTitle } from "../../components/shell/mobile-shell.tsx";
import { Button, cn, IconButton, Spinner } from "../../components/ui/controls.tsx";
import { ConfirmDialog, Dialog } from "../../components/ui/dialog.tsx";
import { IconCalendar, IconCloud, IconEllipsis, IconRefresh } from "../../components/ui/icons.tsx";
import { describeError, useApi } from "../../lib/api.ts";
import type { WebLayout } from "../../lib/web-layout.ts";
import { useAppStore } from "../../state/app-store.ts";
import {
  type CloudScheduleRow,
  defaultNewDate,
  isValidNewDate,
  loadCloudSchedules,
  MAC_OFF,
  relativeDayTime,
  scheduleRowDetail,
  toLocalInput,
} from "./mac-off-model.ts";

export const cloudScheduleKey = ["mac-off", "schedules"] as const;

function useCloudSchedule() {
  const api = useApi();
  const queryClient = useQueryClient();
  const showToast = useAppStore((s) => s.showToast);
  const list = useQuery({
    queryKey: cloudScheduleKey,
    queryFn: () => loadCloudSchedules(api),
    refetchInterval: 60_000,
  });
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const mark = (id: string, on: boolean) =>
    setBusy((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  /** Runs a change on every schedule of the row, then reads the list again. */
  const change = async (
    row: CloudScheduleRow,
    each: (id: string) => Promise<unknown>,
    done: string,
  ) => {
    mark(row.id, true);
    try {
      for (const id of row.scheduleIds) await each(id);
      showToast({ message: done });
    } catch (error) {
      showToast({ message: describeError(error), tone: "danger" });
    } finally {
      mark(row.id, false);
      await queryClient.invalidateQueries({ queryKey: cloudScheduleKey });
    }
  };
  return {
    list,
    busy,
    reschedule: (row: CloudScheduleRow, date: Date) =>
      change(
        row,
        (id) => api.schedules.update(id, { scheduledAt: date.toISOString() }),
        "Yayın tarihi değişti",
      ),
    cancel: (row: CloudScheduleRow) =>
      change(row, (id) => api.schedules.cancel(id), "Yayın iptal edildi"),
  };
}

/** The new publish time (at least a minute ahead). */
function RescheduleDialog({
  row,
  onClose,
  onSave,
}: {
  row: CloudScheduleRow | null;
  onClose(): void;
  onSave(row: CloudScheduleRow, date: Date): void;
}) {
  const [value, setValue] = useState(() => (row ? toLocalInput(defaultNewDate(row)) : ""));
  const [shownFor, setShownFor] = useState(row?.id ?? null);
  if ((row?.id ?? null) !== shownFor) {
    setShownFor(row?.id ?? null);
    setValue(row ? toLocalInput(defaultNewDate(row)) : "");
  }
  const date = value ? new Date(value) : null;
  const valid = date !== null && !Number.isNaN(date.getTime()) && isValidNewDate(date);
  return (
    <Dialog
      open={row !== null}
      title="Yeni yayın tarihi"
      onClose={onClose}
      width={400}
      footer={
        <>
          <Button onClick={onClose}>Vazgeç</Button>
          <Button
            variant="primary"
            disabled={!valid}
            onClick={() => {
              if (row && date && valid) onSave(row, date);
            }}
          >
            Kaydet
          </Button>
        </>
      }
    >
      {row && (
        <div className="flex flex-col gap-3">
          <p className="text-body text-fg-2">{`“${row.title}” · ${scheduleRowDetail(row)}`}</p>
          <label className="flex flex-col gap-1 text-footnote text-fg-2">
            Yayın zamanı
            <input
              type="datetime-local"
              aria-label="Yayın zamanı"
              value={value}
              min={toLocalInput(new Date(Date.now() + 120_000))}
              onChange={(e) => setValue(e.target.value)}
              className="no-drag h-11 rounded-[10px] bg-field px-3 text-body text-fg shadow-[inset_0_0_0_1px_var(--border-hairline)] outline-none"
            />
          </label>
          {!valid && value !== "" && (
            <p role="alert" className="text-footnote text-danger">
              Yeni tarih ileride olmalı.
            </p>
          )}
        </div>
      )}
    </Dialog>
  );
}

/** The phone's actions sheet for a row (the iPhone's action sheet). */
function ActionSheet({
  row,
  onClose,
  onMove,
  onCancel,
}: {
  row: CloudScheduleRow;
  onClose(): void;
  onMove(): void;
  onCancel(): void;
}) {
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: the backdrop's tap closes (Vazgeç too)
    <div
      className="fixed inset-0 z-[96] flex flex-col justify-end bg-black/30 animate-fade-in"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={row.title}
        className="flex flex-col gap-2 px-2 animate-pop-in"
        style={{ paddingBottom: "max(8px, env(safe-area-inset-bottom))" }}
      >
        <div className="overflow-hidden rounded-[14px] bg-popover">
          <div className="border-b border-hairline px-4 py-3 text-center">
            <div className="text-footnote font-semibold text-fg-2">{row.title}</div>
            <div className="text-footnote text-fg-3">{scheduleRowDetail(row)}</div>
          </div>
          <button
            type="button"
            onClick={onMove}
            className="flex h-14 w-full items-center justify-center border-b border-hairline text-[18px] text-accent-text"
          >
            Tarihi değiştir
          </button>
          <button
            type="button"
            onClick={onCancel}
            className="flex h-14 w-full items-center justify-center text-[18px] text-danger"
          >
            Yayını iptal et
          </button>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="flex h-14 w-full items-center justify-center rounded-[14px] bg-popover text-[18px] font-semibold text-accent-text"
        >
          Vazgeç
        </button>
      </div>
    </div>
  );
}

export function CloudSchedulePage({ layout }: { layout: WebLayout }) {
  const { list, busy, reschedule, cancel } = useCloudSchedule();
  const [moving, setMoving] = useState<CloudScheduleRow | null>(null);
  const [cancelling, setCancelling] = useState<CloudScheduleRow | null>(null);
  const [actions, setActions] = useState<CloudScheduleRow | null>(null);
  const rows = list.data ?? [];
  const mobile = layout === "mobile";

  const body = list.isLoading ? (
    <p className="flex items-center gap-2 px-1 text-body text-fg-2">
      <Spinner /> Yükleniyor…
    </p>
  ) : list.isError ? (
    <div className="flex flex-col items-center gap-3 py-12 text-center">
      <IconCloud size={28} strokeWidth={1.4} className="text-fg-3" />
      <div className="text-body-lg font-semibold text-fg">Buluttan okunamadı</div>
      <p role="alert" className="max-w-[420px] text-body text-fg-2">
        {describeError(list.error)}
      </p>
      <Button onClick={() => void list.refetch()}>Tekrar dene</Button>
    </div>
  ) : rows.length === 0 ? (
    <div className="flex flex-col items-center gap-2 py-12 text-center">
      <IconCalendar size={28} strokeWidth={1.4} className="text-fg-3" />
      <div className="text-body-lg font-semibold text-fg">Zamanlanmış yayın yok</div>
      <p className="text-body text-fg-2">Bulutta bekleyen bir yayın görünmüyor.</p>
    </div>
  ) : (
    <>
      <ul
        aria-label={MAC_OFF.scheduleTitle}
        className={cn(
          "flex flex-col",
          mobile
            ? "overflow-hidden rounded-[14px] bg-surface-1"
            : "rounded-[12px] border border-hairline",
        )}
      >
        {rows.map((row) => {
          const working = busy.has(row.id);
          return (
            <li
              key={row.id}
              className="flex items-center gap-3 border-b border-hairline px-4 last:border-b-0"
            >
              {mobile ? (
                <button
                  type="button"
                  disabled={working}
                  onClick={() => setActions(row)}
                  className="flex min-h-[60px] min-w-0 flex-1 flex-col justify-center py-2 text-left"
                >
                  <span className="line-clamp-2 text-[17px] text-fg">{row.title}</span>
                  <span className="text-footnote text-fg-2">{scheduleRowDetail(row)}</span>
                </button>
              ) : (
                <div className="flex min-w-0 flex-1 flex-col py-3">
                  <span className="truncate text-body font-medium text-fg">{row.title}</span>
                  <span className="truncate text-footnote text-fg-2">{scheduleRowDetail(row)}</span>
                </div>
              )}
              {working ? (
                <Spinner />
              ) : mobile ? (
                <button
                  type="button"
                  aria-label={`${row.title}: işlemler`}
                  onClick={() => setActions(row)}
                  className="flex size-11 shrink-0 items-center justify-center rounded-full text-icon active:bg-control"
                >
                  <IconEllipsis size={18} />
                </button>
              ) : (
                <span className="flex shrink-0 items-center gap-1.5">
                  <Button size="sm" onClick={() => setMoving(row)}>
                    Tarihi değiştir
                  </Button>
                  <Button size="sm" variant="danger" onClick={() => setCancelling(row)}>
                    İptal et
                  </Button>
                </span>
              )}
            </li>
          );
        })}
      </ul>
      <p className="px-1 pt-2 text-footnote text-fg-3">{MAC_OFF.scheduleFooter}</p>
    </>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-page="cloud-schedule">
      <div className="scroll-area min-h-0 flex-1">
        {mobile ? (
          <>
            <MobileLargeTitle title={MAC_OFF.scheduleTitle} />
            <div className="px-4 pb-8">{body}</div>
          </>
        ) : (
          <div className="mx-auto w-full max-w-[760px] px-6 pt-6 pb-12">
            <header className="flex items-start gap-3 pb-5">
              <div className="min-w-0 flex-1">
                <h1 className="text-title font-semibold text-fg">{MAC_OFF.scheduleTitle}</h1>
                <p className="text-body text-fg-2">
                  Bulutun bekleyen yayınları. Tarihi değiştir ya da yayını iptal et.
                </p>
              </div>
              <IconButton
                icon={<IconRefresh size={16} />}
                label="Yenile"
                disabled={list.isFetching}
                onClick={() => void list.refetch()}
              />
            </header>
            {body}
          </div>
        )}
      </div>
      {actions && (
        <ActionSheet
          row={actions}
          onClose={() => setActions(null)}
          onMove={() => {
            setMoving(actions);
            setActions(null);
          }}
          onCancel={() => {
            setCancelling(actions);
            setActions(null);
          }}
        />
      )}
      <RescheduleDialog
        row={moving}
        onClose={() => setMoving(null)}
        onSave={(row, date) => {
          setMoving(null);
          void reschedule(row, date);
        }}
      />
      <ConfirmDialog
        open={cancelling !== null}
        title="Yayın iptal edilsin mi?"
        message={
          cancelling
            ? `“${cancelling.title}” ${relativeDayTime(cancelling.scheduledAt)} yayınlanmayacak.`
            : ""
        }
        confirmLabel="Yayını iptal et"
        destructive
        onClose={() => setCancelling(null)}
        onConfirm={() => {
          const row = cancelling;
          setCancelling(null);
          if (row) void cancel(row);
        }}
      />
    </div>
  );
}
