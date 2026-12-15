// The customer dialogs of the agency side (mounted once, by the post layer): "Müşteriye gönder"
// (Onay için / Bilgi için, the title the customer sees, a note; one post or the bulk bar's picked
// posts), "Sözlü onay kaydet" (the customer approved by phone), "Müşteriden geri çek" (asks
// first), the post's customer notes (with a reply), and a bulk send's result (how many went,
// which were left out and why). The post list refreshes from the `client-shares` nudge too.
import type { BrandUser, ClientFeedback } from "@studio/contract";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import {
  Button,
  SegmentedControl,
  Spinner,
  TagPill,
  TextField,
} from "../../components/ui/controls.tsx";
import { ConfirmDialog, Dialog } from "../../components/ui/dialog.tsx";
import { describeError, useApi } from "../../lib/api.ts";
import { useAppStore } from "../../state/app-store.ts";
import { mapLimit } from "../posts/bulk.ts";
import { invalidatePosts, useContent } from "../posts/data.ts";
import {
  clientShareLabel,
  type SkippedSend,
  sentMessage,
  staleLabel,
  suggestsResend,
  verbalApprovalAllowed,
} from "./model.ts";
import { useClientShareStore } from "./store.ts";

export const CLIENT_FEEDBACK_KEY = ["client-feedback"] as const;
const brandUsersKey = (brandId: string) => ["brand-users", brandId] as const;

const TEXTAREA =
  "selectable w-full resize-none rounded-[10px] bg-field px-3 py-2 text-body text-fg shadow-[inset_0_0_0_1px_var(--border-hairline)] outline-none placeholder:text-fg-3";

const toast = (message: string, tone?: "danger") =>
  useAppStore.getState().showToast({ message, ...(tone ? { tone } : {}) });

function useRefresh() {
  const queryClient = useQueryClient();
  return async (contentId?: string) => {
    await Promise.all([
      invalidatePosts(queryClient, contentId),
      queryClient.invalidateQueries({ queryKey: CLIENT_FEEDBACK_KEY }),
    ]);
  };
}

export function ClientShareDialogs() {
  return (
    <>
      <SendDialog />
      <VerbalDialog />
      <WithdrawDialog />
      <NotesDialog />
      <ResultDialog />
    </>
  );
}

// --- Müşteriye gönder ------------------------------------------------------------------------------

/** Brands of `brandIds` without a customer account (one request per brand, when the dialog opens). */
function useBrandsWithoutClients(brandIds: string[], enabled: boolean): string[] {
  const api = useApi();
  const results = useQueries({
    queries: brandIds.map((brandId) => ({
      queryKey: brandUsersKey(brandId),
      queryFn: async (): Promise<BrandUser[]> => (await api.brandUsers.list(brandId)).items,
      enabled,
      staleTime: 60_000,
      retry: false,
    })),
  });
  return brandIds.filter((_, i) => {
    const users = results[i]?.data;
    return (
      users !== undefined && !users.some((u) => u.role === "client" && u.status !== "disabled")
    );
  });
}

function SendDialog() {
  const sending = useClientShareStore((s) => s.sending);
  const api = useApi();
  const refresh = useRefresh();
  const [mode, setMode] = useState<"approval" | "info">("approval");
  const [title, setTitle] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const contents = sending?.contents ?? [];
  const single = contents.length === 1 && !sending?.bulk ? contents[0] : null;
  const brandIds = [...new Set(contents.map((c) => c.brandId))];
  const missing = useBrandsWithoutClients(brandIds, sending !== null);
  // A fresh form for every request.
  useEffect(() => {
    if (!sending) return;
    setMode("approval");
    setTitle("");
    setMessage("");
    setError(null);
  }, [sending]);
  const close = () => !busy && useClientShareStore.getState().askSend(null);

  const submit = async () => {
    if (!sending || contents.length === 0) return;
    setBusy(true);
    setError(null);
    const input = {
      mode,
      ...(single && title.trim() ? { title: title.trim() } : {}),
      ...(message.trim() ? { message: message.trim() } : {}),
    };
    const results = await mapLimit(contents, 4, (c) => api.clientShares.send(c.id, input));
    const failed: SkippedSend[] = [];
    results.forEach((r, i) => {
      const c = contents[i];
      if (r.status === "rejected" && c) {
        failed.push({ id: c.id, title: c.title, reason: describeError(r.reason) });
      }
    });
    const sent = results.length - failed.length;
    await refresh(single?.id);
    setBusy(false);
    if (single) {
      if (failed[0]) {
        setError(failed[0].reason);
        return;
      }
      toast(sentMessage(mode, 1));
    } else {
      useClientShareStore
        .getState()
        .showResult({ mode, sent, skipped: [...sending.skipped, ...failed] });
    }
    if (sent > 0) sending.onDone?.();
    useClientShareStore.getState().askSend(null);
  };

  const heading = single
    ? `“${single.title}” müşteriye gönderilsin`
    : `${contents.length} post müşteriye gönderilsin`;
  return (
    <Dialog
      open={sending !== null}
      title={heading}
      onClose={close}
      width={460}
      footer={
        <>
          <Button variant="secondary" onClick={close} disabled={busy}>
            Vazgeç
          </Button>
          <Button
            variant="primary"
            data-autofocus=""
            disabled={busy || contents.length === 0}
            onClick={() => void submit()}
            {...(busy ? { icon: <Spinner size={11} /> } : {})}
          >
            {busy ? "Gönderiliyor…" : "Gönder"}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <SegmentedControl<"approval" | "info">
          label="Gönderme amacı"
          value={mode}
          onChange={setMode}
          options={[
            { value: "approval", label: "Onay için" },
            { value: "info", label: "Bilgi için" },
          ]}
        />
        <p className="text-footnote text-fg-2">
          {mode === "approval"
            ? "Müşteri postu görür, onaylar ya da revize ister. Tekrar göndermek önceki kararı sıfırlar."
            : "Müşteri postu yalnızca görür; onay beklenmez."}
        </p>
        {single && (
          <div className="flex flex-col gap-1">
            <span className="text-footnote text-fg-2">
              Müşterinin göreceği başlık (isteğe bağlı)
            </span>
            <TextField
              aria-label="Müşterinin göreceği başlık"
              value={title}
              maxLength={200}
              placeholder="Boşsa başlık gitmez; iç başlık müşteriye hiç gitmez"
              onChange={(e) => setTitle(e.target.value)}
            />
          </div>
        )}
        <label className="flex flex-col gap-1">
          <span className="text-footnote text-fg-2">Müşteriye not (isteğe bağlı)</span>
          <textarea
            aria-label="Müşteriye not"
            rows={3}
            maxLength={2000}
            value={message}
            placeholder="Örn. Cuma paylaşmayı düşünüyoruz, bakabilir misin?"
            onChange={(e) => setMessage(e.target.value)}
            className={TEXTAREA}
          />
        </label>
        {missing.length > 0 && (
          <p role="status" className="text-footnote text-accent-text">
            Bu markada müşteri yok; Ayarlar → Kullanıcılar ve roller'den ekle. Yine de
            gönderebilirsin, müşteri eklenince görür.
          </p>
        )}
        {sending && sending.skipped.length > 0 && (
          <p className="text-footnote text-fg-3">
            {sending.skipped.length} post gönderilmeyecek (sonuçta listelenir).
          </p>
        )}
        {error && (
          <p role="alert" className="selectable text-footnote text-danger">
            {error}
          </p>
        )}
      </div>
    </Dialog>
  );
}

function ResultDialog() {
  const result = useClientShareStore((s) => s.result);
  const close = () => useClientShareStore.getState().showResult(null);
  return (
    <Dialog
      open={result !== null}
      title="Müşteriye gönderim"
      onClose={close}
      width={460}
      footer={
        <Button variant="primary" data-autofocus="" onClick={close}>
          Tamam
        </Button>
      }
    >
      {result && (
        <div className="flex flex-col gap-2 text-body">
          <p className="text-fg">
            {result.sent > 0 ? sentMessage(result.mode, result.sent) : "Hiçbir post gönderilmedi."}
          </p>
          {result.skipped.length > 0 && (
            <>
              <p className="text-fg-2">Atlananlar ({result.skipped.length}):</p>
              <ul aria-label="Atlanan postlar" className="flex flex-col gap-1">
                {result.skipped.map((s) => (
                  <li key={s.id} className="rounded-[10px] bg-control px-3 py-1.5">
                    <div className="truncate font-medium text-fg">{s.title}</div>
                    <div className="text-footnote text-fg-2">{s.reason}</div>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
    </Dialog>
  );
}

// --- Sözlü onay kaydet -----------------------------------------------------------------------------

function VerbalDialog() {
  const verbal = useClientShareStore((s) => s.verbal);
  const api = useApi();
  const refresh = useRefresh();
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!verbal) return;
    setNote("");
    setError(null);
  }, [verbal]);
  const close = () => !busy && useClientShareStore.getState().askVerbal(null);
  const save = async () => {
    if (!verbal) return;
    setBusy(true);
    setError(null);
    try {
      await api.clientShares.verbalApproval(verbal.id, note.trim() ? { note: note.trim() } : {});
      await refresh(verbal.id);
      toast("Sözlü onay kaydedildi.");
      useClientShareStore.getState().askVerbal(null);
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  const unsent = verbal ? !verbal.clientShare?.visible : false;
  return (
    <Dialog
      open={verbal !== null}
      title="Müşteri sözlü onayladı"
      onClose={close}
      width={440}
      footer={
        <>
          <Button variant="secondary" onClick={close} disabled={busy}>
            Vazgeç
          </Button>
          <Button variant="primary" data-autofocus="" disabled={busy} onClick={() => void save()}>
            {busy ? "Kaydediliyor…" : "Kaydet"}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <p className="text-body text-fg-2">
          {verbal ? `“${verbal.title}” ` : ""}için müşterinin sözlü onayını kaydet. Etiket “Müşteri
          onayladı (sözlü)” olur; denetim kaydına yazılır.
          {unsent ? " Post müşteriye gönderilmez, yalnızca kayıt tutulur." : ""}
        </p>
        <div className="flex flex-col gap-1">
          <span className="text-footnote text-fg-2">Kısa not (isteğe bağlı)</span>
          <TextField
            aria-label="Sözlü onay notu"
            value={note}
            maxLength={500}
            placeholder="Örn. telefonda onayladı"
            onChange={(e) => setNote(e.target.value)}
          />
        </div>
        {error && (
          <p role="alert" className="selectable text-footnote text-danger">
            {error}
          </p>
        )}
      </div>
    </Dialog>
  );
}

// --- Müşteriden geri çek ---------------------------------------------------------------------------

function WithdrawDialog() {
  const withdrawing = useClientShareStore((s) => s.withdrawing);
  const api = useApi();
  const refresh = useRefresh();
  const [busy, setBusy] = useState(false);
  const visible = withdrawing?.clientShare?.visible !== false;
  return (
    <ConfirmDialog
      open={withdrawing !== null}
      title={
        withdrawing
          ? visible
            ? `“${withdrawing.title}” müşteriden geri çekilsin mi?`
            : `“${withdrawing.title}” sözlü onay kaydı kaldırılsın mı?`
          : ""
      }
      message={
        visible
          ? "Müşteri bu postu artık görmez; kararı silinir, notları sende kalır."
          : "Sözlü onay etiketi kalkar; not akışındaki kayıt kalır."
      }
      confirmLabel={visible ? "Geri çek" : "Kaldır"}
      destructive
      busy={busy}
      onClose={() => !busy && useClientShareStore.getState().askWithdraw(null)}
      onConfirm={async () => {
        if (!withdrawing) return;
        setBusy(true);
        try {
          await api.clientShares.withdraw(withdrawing.id);
          await refresh(withdrawing.id);
          toast(visible ? "Post müşteriden geri çekildi." : "Sözlü onay kaydı kaldırıldı.");
          useClientShareStore.getState().askWithdraw(null);
        } catch (e) {
          toast(describeError(e), "danger");
        } finally {
          setBusy(false);
        }
      }}
    />
  );
}

// --- the post's customer notes ---------------------------------------------------------------------

const TIME = new Intl.DateTimeFormat("tr-TR", {
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
});

function noteKind(item: ClientFeedback): string {
  if (item.kind === "approved") {
    return item.author.kind === "agency" ? "Sözlü onayı kaydetti" : "Onayladı";
  }
  return item.kind === "changes_requested" ? "Revize istedi" : "";
}

function NotesDialog() {
  const asked = useClientShareStore((s) => s.notes);
  // The fresh post (its share changes with replies, decisions and the nudges).
  const fresh = useContent(asked?.id ?? null).data;
  const notes = asked && fresh?.id === asked.id ? { ...asked, ...fresh } : asked;
  const api = useApi();
  const refresh = useRefresh();
  const [reply, setReply] = useState("");
  const [busy, setBusy] = useState(false);
  const feed = useQuery({
    queryKey: [...CLIENT_FEEDBACK_KEY, notes?.id ?? ""],
    queryFn: async () =>
      (await api.clientShares.feedback({ contentId: notes?.id as string, limit: 100 })).items,
    enabled: notes !== null,
  });
  useEffect(() => {
    if (notes) setReply("");
  }, [notes]);
  const close = () => useClientShareStore.getState().showNotes(null);
  const share = notes?.clientShare ?? null;
  const label = clientShareLabel(share);
  const stale = staleLabel(share);
  const items = [...(feed.data ?? [])].reverse();
  const send = async () => {
    if (!notes || !reply.trim()) return;
    setBusy(true);
    try {
      await api.clientShares.reply(notes.id, { body: reply.trim() });
      setReply("");
      await refresh(notes.id);
    } catch (e) {
      toast(describeError(e), "danger");
    } finally {
      setBusy(false);
    }
  };
  const store = useClientShareStore.getState;
  return (
    <Dialog
      open={notes !== null}
      title={notes ? `Müşteri · ${notes.title}` : "Müşteri"}
      onClose={close}
      width={500}
      footer={
        notes && (
          <>
            {share && !share.automatic && (
              <Button
                variant="ghost"
                className="mr-auto text-danger"
                onClick={() => {
                  close();
                  store().askWithdraw(notes);
                }}
              >
                {share.visible ? "Müşteriden geri çek" : "Kaydı kaldır"}
              </Button>
            )}
            {verbalApprovalAllowed(notes) && (
              <Button
                variant="secondary"
                onClick={() => {
                  close();
                  store().askVerbal(notes);
                }}
              >
                Sözlü onay kaydet
              </Button>
            )}
            <Button
              variant={suggestsResend(share) ? "primary" : "secondary"}
              disabled={!notes.currentVersion}
              onClick={() => {
                close();
                store().askSend({ contents: [notes], skipped: [] });
              }}
            >
              {share?.visible && !share.automatic ? "Müşteriye tekrar gönder" : "Müşteriye gönder"}
            </Button>
          </>
        )
      }
    >
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {label ? (
            <TagPill tone={label.tone}>{label.text}</TagPill>
          ) : (
            <span className="text-body text-fg-2">Müşteriye gönderilmedi.</span>
          )}
          {stale && <TagPill tone="warning">{stale.text}</TagPill>}
        </div>
        {suggestsResend(share) && (
          <p className="text-footnote text-fg-2">
            {share?.stale
              ? "Müşteri eski sürümü görüyor. Yeni sürümü göndermek kararı sıfırlar."
              : "Müşteri revize istedi. Yeni sürüm hazır olunca müşteriye tekrar gönder."}
          </p>
        )}
        {feed.isLoading ? (
          <p className="flex items-center gap-2 text-body text-fg-2">
            <Spinner /> Notlar yükleniyor…
          </p>
        ) : items.length === 0 ? (
          <p className="text-body text-fg-3">Henüz not yok.</p>
        ) : (
          <ul aria-label="Müşteri notları" className="flex flex-col">
            {items.map((item) => {
              const kind = noteKind(item);
              return (
                <li key={item.id} className="flex flex-col gap-0.5 border-b border-hairline py-2">
                  <span className="text-footnote text-fg-3">
                    {item.author.kind === "agency"
                      ? `${item.author.name} · Ajans`
                      : item.author.name}
                    {kind ? ` · ${kind}` : ""}
                    {item.version !== null ? ` · v${item.version}` : ""}
                    {item.slideIndex !== null ? ` · ${item.slideIndex + 1}. kare` : ""}
                    {` · ${TIME.format(new Date(item.createdAt))}`}
                  </span>
                  {item.body && <span className="selectable text-body text-fg">{item.body}</span>}
                </li>
              );
            })}
          </ul>
        )}
        {share?.visible && (
          <div className="flex flex-col gap-2">
            <textarea
              aria-label="Müşteriye yanıt"
              rows={2}
              maxLength={2000}
              value={reply}
              placeholder="Müşteriye yanıt yaz…"
              onChange={(e) => setReply(e.target.value)}
              className={TEXTAREA}
            />
            <div className="flex justify-end">
              <Button
                variant="secondary"
                disabled={busy || !reply.trim()}
                onClick={() => void send()}
              >
                {busy ? "Gönderiliyor…" : "Yanıtla"}
              </Button>
            </div>
          </div>
        )}
      </div>
    </Dialog>
  );
}
