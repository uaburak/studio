// "Onaylananları plana göre zamanla": the plan's APPROVED posts on its dates in one step. The
// sheet picks the accounts (the brand's connected ones on the plan's platforms), shows the
// server's preflight (`plans.schedule` with `dryRun`: each post's day and best time, posts of one
// day spaced, what the platform checks refuse, how many unapproved posts are left out), and only
// then schedules. The approval gate stays on the server: an unapproved post is never scheduled.
import { PLAN_SCHEDULE_SKIP_TEXT, type Plan } from "@studio/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button, Checkbox, cn, Spinner } from "../../components/ui/controls.tsx";
import { Dialog } from "../../components/ui/dialog.tsx";
import { describeError, useApi } from "../../lib/api.ts";
import { useAppStore } from "../../state/app-store.ts";
import { useAccounts } from "../../state/studio.tsx";
import { accountLabel } from "../post-detail/schedule.ts";
import { invalidatePosts } from "./data.ts";
import { shortDayTime } from "./dates.ts";
import { planScheduleAccounts } from "./plan-model.ts";

export function PlanScheduleDialog({
  open,
  plan,
  onClose,
  onDone,
}: {
  open: boolean;
  plan: Plan;
  onClose(): void;
  onDone(): void;
}) {
  const api = useApi();
  const queryClient = useQueryClient();
  const toast = useAppStore((s) => s.showToast);
  const accounts = useAccounts();
  const offered = planScheduleAccounts(plan, accounts.data ?? []);
  // null: every offered account (until the user unticks one).
  const [picked, setPicked] = useState<string[] | null>(null);
  const chosen = (picked ?? offered.map((a) => a.id)).filter((id) =>
    offered.some((a) => a.id === id),
  );
  const [busy, setBusy] = useState(false);
  const preview = useQuery({
    queryKey: ["posts", "plan-schedule", plan.id, plan.revision, [...chosen].sort().join(",")],
    queryFn: () => api.plans.schedule(plan.id, { dryRun: true, socialAccountIds: chosen }),
    enabled: open && chosen.length > 0,
    staleTime: 0,
    gcTime: 0,
  });
  const data = preview.data;
  const going = data?.counts.posts ?? 0;

  const toggle = (id: string, on: boolean) => {
    const next = new Set(chosen);
    if (on) next.add(id);
    else next.delete(id);
    setPicked([...next]);
  };

  const submit = async () => {
    if (busy || going === 0) return;
    setBusy(true);
    try {
      const done = await api.plans.schedule(plan.id, { socialAccountIds: chosen });
      await invalidatePosts(queryClient);
      toast({
        message: done.summary,
        ...(done.counts.problems > 0 || done.counts.posts === 0 ? { tone: "danger" as const } : {}),
      });
      if (done.counts.posts > 0) onDone();
    } catch (e) {
      toast({ message: describeError(e), tone: "danger" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      title="Onaylananları plana göre zamanla"
      onClose={onClose}
      width={600}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            Vazgeç
          </Button>
          <Button
            variant="primary"
            data-autofocus=""
            disabled={busy || preview.isFetching || going === 0}
            onClick={() => void submit()}
          >
            {busy ? "Zamanlanıyor…" : `${going} postu zamanla`}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 text-body">
        <p className="text-footnote text-fg-2">
          Planın onaylanmış postları kendi günlerine, markanın o gün için en iyi saatine konur; aynı
          güne düşenler 2 saat arayla. Onaylanmamış postlar zamanlanmaz.
        </p>
        {accounts.isLoading ? (
          <p className="flex items-center gap-2 text-fg-2">
            <Spinner size={12} /> Hesaplar okunuyor…
          </p>
        ) : offered.length === 0 ? (
          <p role="status" className="text-footnote text-danger">
            Bu markanın planın platformlarında bağlı hesabı yok; önce bir hesap bağla.
          </p>
        ) : (
          <fieldset className="flex flex-wrap gap-x-4 gap-y-1.5">
            <legend className="mb-1 text-footnote text-fg-3">Hesaplar</legend>
            {offered.map((a) => (
              <Checkbox
                key={a.id}
                checked={chosen.includes(a.id)}
                onChange={(on) => toggle(a.id, on)}
                disabled={busy}
              >
                {accountLabel(a)}
              </Checkbox>
            ))}
          </fieldset>
        )}
        {chosen.length > 0 && preview.isLoading && (
          <p className="flex items-center gap-2 text-fg-2">
            <Spinner size={12} /> Ön kontrol yapılıyor…
          </p>
        )}
        {preview.error && (
          <p role="alert" className="text-footnote text-danger">
            {describeError(preview.error)}
          </p>
        )}
        {data && (
          <>
            <p role="status" className="font-medium text-fg">
              {data.summary}
            </p>
            {data.counts.notApproved > 0 && (
              <p className="text-footnote text-accent-text">
                {data.counts.notApproved} onaylanmamış post atlanacak; zamanlanması için önce
                onaylanmalı.
              </p>
            )}
            <ul aria-label="Ön kontrol" className="flex flex-col">
              {data.entries.map((e) => {
                const problem = e.skipped === null && e.note ? e.note : null;
                return (
                  <li
                    key={e.itemId}
                    className={cn(
                      "flex min-h-8 items-center gap-2 border-b border-hairline py-1 last:border-b-0",
                      e.skipped && "text-fg-3",
                    )}
                  >
                    <span className="min-w-0 flex-1 truncate">{e.title}</span>
                    <span
                      className={cn(
                        "shrink-0 text-footnote",
                        problem ? "text-danger" : e.skipped ? "text-fg-3" : "text-fg-2",
                      )}
                      title={problem ?? undefined}
                    >
                      {e.skipped
                        ? PLAN_SCHEDULE_SKIP_TEXT[e.skipped]
                        : e.scheduledAt
                          ? `${shortDayTime(new Date(e.scheduledAt))}${problem ? " · sorun var" : ""}`
                          : ""}
                    </span>
                  </li>
                );
              })}
            </ul>
            <p className="text-footnote text-fg-3">Saatler: {data.basisNote}</p>
          </>
        )}
      </div>
    </Dialog>
  );
}
