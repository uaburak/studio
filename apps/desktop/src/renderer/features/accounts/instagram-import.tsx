// Ayarlar → Hesaplar: an Instagram account's history import ("Geçmiş paylaşımları çek", Faz I1).
// The row's menu starts it (the API also starts it right after the account is connected); the
// status cell shows its progress while it runs and its summary afterwards
// ("312 paylaşım çekildi, 4 atlandı").
import {
  type ApiClient,
  INSTAGRAM_IMPORT_JOB_TYPE,
  type InstagramImportStatus,
  type Job,
} from "@studio/contract";
import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { cn } from "../../components/ui/controls.tsx";
import { useApi } from "../../lib/api.ts";
import { useAppStore } from "../../state/app-store.ts";
import { isHostUp, useHost, useJobsSnapshot } from "../../state/studio.tsx";

export const instagramImportKey = (accountId: string) => ["instagram-import", accountId] as const;

/** The account's import job in the live feed (newest), if any. */
export function liveImportJob(jobs: readonly Job[], accountId: string): Job | null {
  let found: Job | null = null;
  for (const j of jobs) {
    if (j.type !== INSTAGRAM_IMPORT_JOB_TYPE) continue;
    if ((j.payload as { socialAccountId?: unknown }).socialAccountId !== accountId) continue;
    if (!found || j.id > found.id) found = j;
  }
  return found;
}

/** The line under the account's status: progress while running, the summary when done. */
export function importLine(
  status: InstagramImportStatus | undefined,
  live: Job | null,
): { text: string; tone: "muted" | "accent" | "danger" } | null {
  if (live && (live.status === "queued" || live.status === "running")) {
    const pct = live.progress ? ` · %${Math.round(live.progress * 100)}` : "";
    return {
      text: `Geçmiş: ${live.progressMessage ?? (live.status === "queued" ? "sırada" : "çekiliyor")}${pct}`,
      tone: "accent",
    };
  }
  if (!status?.jobStatus || !status.message) return null;
  if (status.jobStatus === "failed")
    return { text: `Geçmiş çekilemedi: ${status.message}`, tone: "danger" };
  if (status.jobStatus === "queued" || status.jobStatus === "running")
    return { text: `Geçmiş: ${status.message}`, tone: "accent" };
  if (status.jobStatus === "cancelled") return { text: "Geçmiş çekme durduruldu.", tone: "muted" };
  return { text: `Geçmiş: ${status.message}`, tone: "muted" };
}

export function useInstagramImport(accountId: string, enabled: boolean) {
  const api = useApi();
  const up = isHostUp(useHost());
  const { jobs } = useJobsSnapshot();
  const live = enabled ? liveImportJob(jobs, accountId) : null;
  const active = live?.status === "queued" || live?.status === "running";
  const query = useQuery({
    queryKey: instagramImportKey(accountId),
    queryFn: () => api.socialAccounts.instagramImportStatus(accountId),
    enabled: enabled && up,
    staleTime: 30_000,
    refetchInterval: (q) =>
      active || q.state.data?.jobStatus === "queued" || q.state.data?.jobStatus === "running"
        ? 4_000
        : false,
  });
  // The summary arrives with the job's end: read the status again then.
  const queryClient = useQueryClient();
  const lastStatus = useRef(live?.status);
  useEffect(() => {
    if (lastStatus.current === live?.status) return;
    lastStatus.current = live?.status;
    void queryClient.invalidateQueries({ queryKey: instagramImportKey(accountId) });
  }, [live?.status, accountId, queryClient]);
  return { status: query.data, live, active: active || query.data?.jobStatus === "running" };
}

/** "Geçmiş paylaşımları çek": queue the import (or find the running one) and say so. */
export async function startInstagramImport(
  api: ApiClient,
  queryClient: QueryClient,
  accountId: string,
): Promise<void> {
  const toast = useAppStore.getState().showToast;
  try {
    const res = await api.socialAccounts.importInstagramHistory(accountId);
    toast({
      message: res.created
        ? "Geçmiş paylaşımlar çekiliyor; ilerleme hesabın satırında görünür."
        : "Bu hesabın geçmiş paylaşımları zaten çekiliyor.",
    });
  } catch (error) {
    toast({
      message: `Geçmiş paylaşımlar çekilemedi: ${(error as Error).message}`,
      tone: "danger",
    });
  } finally {
    void queryClient.invalidateQueries({ queryKey: instagramImportKey(accountId) });
  }
}

export function InstagramImportLine({ accountId }: { accountId: string }) {
  const { status, live } = useInstagramImport(accountId, true);
  const line = importLine(status, live);
  if (!line) return null;
  return (
    <span
      title={line.text}
      className={cn(
        "truncate text-footnote",
        line.tone === "danger"
          ? "text-danger"
          : line.tone === "accent"
            ? "text-accent-text"
            : "text-fg-3",
      )}
    >
      {line.text}
    </span>
  );
}
