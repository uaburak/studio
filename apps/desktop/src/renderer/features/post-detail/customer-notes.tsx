// "Müşteri notları" (müşteri paneli Faz 4): comments and revision requests customers wrote on the
// web panel, pulled by the worker. The owner answers here and marks them "Görüldü" / "Çözüldü";
// the worker sends both to the panel (≈30 s). Kept apart from Instagram / Facebook comments.
// A revision request is never applied by itself: the owner revises the post as usual.
import type {
  CustomerFeedbackNote,
  CustomerFeedbackStatus,
  CustomerFeedbackThread,
} from "@studio/contract";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button, cn, Spinner, TagPill } from "../../components/ui/controls.tsx";
import { describeError, useApi } from "../../lib/api.ts";
import { isHostUp, useHost } from "../../state/studio.tsx";

export const customerFeedbackKeys = {
  all: ["customer-feedback"] as const,
  list: (contentId: string) => ["customer-feedback", "list", contentId] as const,
  summary: (brandId: string | null) => ["customer-feedback", "summary", brandId] as const,
};

/** The worker pulls every 30 s; re-read about as often while the post is open. */
const REFRESH_MS = 30_000;

export function useCustomerNotes(contentId: string) {
  const api = useApi();
  const up = isHostUp(useHost());
  return useQuery({
    queryKey: customerFeedbackKeys.list(contentId),
    queryFn: () => api.customerFeedback.list(contentId),
    enabled: up,
    refetchInterval: REFRESH_MS,
    staleTime: 5_000,
  });
}

/** Open notes per post (badges in post lists). */
export function useCustomerNoteSummary(brandId: string | null) {
  const api = useApi();
  const up = isHostUp(useHost());
  return useQuery({
    queryKey: customerFeedbackKeys.summary(brandId),
    queryFn: () => api.customerFeedback.summary(brandId ? { brandId } : {}),
    enabled: up,
    refetchInterval: REFRESH_MS,
    staleTime: 10_000,
  });
}

const STATUS_LABEL: Record<CustomerFeedbackStatus, string> = {
  open: "Yeni",
  seen: "Görüldü",
  resolved: "Çözüldü",
};

const time = (iso: string) =>
  new Date(iso).toLocaleString("tr-TR", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });

function NoteLine({ note }: { note: CustomerFeedbackNote }) {
  const team = note.authorKind !== "customer";
  return (
    <div className="flex flex-col gap-0.5">
      <span className="text-footnote text-fg-3">
        {team
          ? note.authorKind === "studio"
            ? "Siz"
            : `${note.authorName} · panel`
          : note.authorName}
        {" · "}
        {time(note.createdAt)}
        {note.pending && " · gönderiliyor…"}
      </span>
      {note.deleted ? (
        <span className="text-body text-fg-3 italic">Müşteri bu yorumu sildi.</span>
      ) : (
        <p className="selectable whitespace-pre-wrap break-words text-body text-fg">{note.body}</p>
      )}
    </div>
  );
}

function Thread({ thread, contentId }: { thread: CustomerFeedbackThread; contentId: string }) {
  const api = useApi();
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const refresh = (fresh: CustomerFeedbackThread) => {
    queryClient.setQueryData(
      customerFeedbackKeys.list(contentId),
      (old: { items: CustomerFeedbackThread[] } | undefined) =>
        old ? { items: old.items.map((t) => (t.id === fresh.id ? fresh : t)) } : old,
    );
    void queryClient.invalidateQueries({ queryKey: customerFeedbackKeys.all });
  };
  const reply = useMutation({
    mutationFn: () => api.customerFeedback.reply(thread.id, { body: draft }),
    onSuccess: (fresh) => {
      setDraft("");
      setError(null);
      refresh(fresh);
    },
    onError: (err) => setError(describeError(err)),
  });
  const status = useMutation({
    mutationFn: (next: CustomerFeedbackStatus) =>
      api.customerFeedback.setStatus(thread.id, { status: next }),
    onSuccess: refresh,
    onError: (err) => setError(describeError(err)),
  });
  return (
    <li className="flex flex-col gap-2 rounded-[12px] bg-control/60 p-3">
      <div className="flex items-center gap-2">
        {thread.kind === "revision" && <TagPill tone="warning">Revize isteği</TagPill>}
        <TagPill
          tone={
            thread.status === "open"
              ? "accent"
              : thread.status === "resolved"
                ? "success"
                : "neutral"
          }
        >
          {STATUS_LABEL[thread.status]}
        </TagPill>
        <span className="flex-1" />
        {(["seen", "resolved"] as const)
          .filter((s) => s !== thread.status)
          .map((s) => (
            <Button
              key={s}
              size="sm"
              variant="ghost"
              disabled={status.isPending}
              onClick={() => status.mutate(s)}
            >
              {s === "seen" ? "Görüldü" : "Çözüldü"}
            </Button>
          ))}
      </div>
      <NoteLine note={thread} />
      {thread.replies.length > 0 && (
        <ul className="ml-3 flex flex-col gap-2 border-l border-[var(--border-hairline)] pl-3">
          {thread.replies.map((r) => (
            <li key={r.id}>
              <NoteLine note={r} />
            </li>
          ))}
        </ul>
      )}
      {!thread.deleted && (
        <form
          className="flex items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (draft.trim()) reply.mutate();
          }}
        >
          <textarea
            aria-label="Müşteriye yanıt"
            placeholder="Yanıt yazın (müşteri panelde görür)"
            rows={2}
            maxLength={2000}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            className={cn(
              "selectable min-w-0 flex-1 resize-y rounded-[10px] bg-field px-3 py-2 text-body text-fg shadow-[inset_0_0_0_1px_var(--border-hairline)] outline-none",
            )}
          />
          <Button
            type="submit"
            size="sm"
            variant="primary"
            disabled={!draft.trim() || reply.isPending}
            icon={reply.isPending ? <Spinner size={11} /> : undefined}
          >
            Yanıtla
          </Button>
        </form>
      )}
      {error && (
        <span role="alert" className="text-footnote text-danger">
          {error}
        </span>
      )}
    </li>
  );
}

export function CustomerNotesPanel({ contentId }: { contentId: string }) {
  const notes = useCustomerNotes(contentId);
  const items = notes.data?.items ?? [];
  if (!notes.isLoading && items.length === 0) return null;
  const open = items.filter((t) => t.status === "open").length;
  return (
    <section aria-label="Müşteri notları" className="flex flex-col gap-1.5">
      <div className="flex items-center gap-2">
        <h3 className="text-footnote font-medium text-fg-2">Müşteri notları</h3>
        {open > 0 && <TagPill tone="accent">{open} yeni</TagPill>}
      </div>
      {notes.isLoading && (
        <span className="flex items-center gap-1.5 text-footnote text-fg-3">
          <Spinner size={11} /> Notlar yükleniyor…
        </span>
      )}
      {notes.error && (
        <span className="text-footnote text-danger">{describeError(notes.error)}</span>
      )}
      <ul className="flex flex-col gap-2">
        {items.map((t) => (
          <Thread key={t.id} thread={t} contentId={contentId} />
        ))}
      </ul>
    </section>
  );
}
