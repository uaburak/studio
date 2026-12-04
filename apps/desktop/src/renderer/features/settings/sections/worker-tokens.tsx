// Ayarlar → Worker anahtarları (the owner only): the workers' own tokens (`swt_…`, contract
// worker-token.ts) with their name, when they were made and last used; "Anahtar üret" mints one
// for a new worker (a cloud container …) and "İptal et" revokes one (asked first; its open hub
// socket closes at once). Minting is a sensitive action: in cloud mode the API answers
// `403 reauth_required` without a recent password check, and the app's own password dialog
// (lib/api.ts, features/cloud) asks, then the same request goes again.
//
// The minted token is shown once, in a dialog, and lives only in this component's state: never in
// a query cache, the settings store or a log. "Tamam", leaving the section and closing Ayarlar
// (the component unmounts) drop it.
import type { WorkerToken } from "@studio/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button, Spinner, TextField } from "../../../components/ui/controls.tsx";
import { Dialog } from "../../../components/ui/dialog.tsx";
import { describeError, useApi } from "../../../lib/api.ts";
import { formatAgo } from "../../../lib/format.ts";
import { isHostUp, useHost } from "../../../state/studio.tsx";
import { isOwner } from "../../access/access.ts";
import { useAccess } from "../../access/use-access.tsx";
import { ITEMS } from "../catalog.ts";
import { FormFooter, Note, Pane, Row, useConfirm } from "../parts.tsx";

export const workerTokensKey = ["workers", "tokens"] as const;

/** Suggested name of a new token (the field's placeholder). */
export const WORKER_TOKEN_NAME_HINT = "Bulut worker";

/** `allowed`: false for anyone but the owner (the API answers 403). */
export function useWorkerTokens(allowed = true) {
  const api = useApi();
  const up = isHostUp(useHost());
  return useQuery({
    queryKey: workerTokensKey,
    queryFn: async () => (await api.workerTokens.list()).items,
    enabled: up && allowed,
    staleTime: 15_000,
  });
}

/** "Oluşturuldu 12 Kas · Son kullanım 4dk önce" (or "Henüz kullanılmadı"). */
export function workerTokenDetail(token: WorkerToken, now: Date = new Date()): string {
  const made = `Oluşturuldu ${formatAgo(token.createdAt, now)}`;
  if (token.revokedAt) return `${made} · İptal ${formatAgo(token.revokedAt, now)}`;
  const seen = token.lastSeenAt
    ? `Son kullanım ${formatAgo(token.lastSeenAt, now)}`
    : "Henüz kullanılmadı";
  return `${made} · ${seen}`;
}

export function workerTokenSearchText(token: WorkerToken): string {
  return `${token.name} worker anahtar token iptal`;
}

/** The token just minted: shown once, copied from here (the server keeps only its hash). */
export function IssuedTokenDialog({
  issued,
  onClose,
}: {
  issued: { name: string; token: string } | null;
  onClose(): void;
}) {
  const [copied, setCopied] = useState(false);
  if (!issued) return null;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(issued.token);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };
  return (
    <Dialog
      open
      title="Yeni worker anahtarı"
      onClose={onClose}
      width={480}
      footer={
        <Button variant="primary" onClick={onClose}>
          Tamam
        </Button>
      }
    >
      <div className="flex flex-col gap-3">
        <p className="text-body text-fg-2">
          {`“${issued.name}” için anahtar hazır. Worker'da STUDIO_WORKER_TOKEN olarak ver.`}
        </p>
        <div className="flex items-center gap-2">
          <code
            data-worker-token=""
            className="selectable min-w-0 flex-1 truncate rounded-[10px] bg-field px-3 py-2 font-mono text-footnote text-fg shadow-[inset_0_0_0_1px_var(--border-hairline)]"
          >
            {issued.token}
          </code>
          <Button onClick={() => void copy()}>{copied ? "Kopyalandı" : "Kopyala"}</Button>
        </div>
        <p role="alert" className="text-footnote text-warning">
          Bu anahtar bir daha gösterilmeyecek. Şimdi kopyala; kaybedersen iptal edip yenisini üret.
        </p>
      </div>
    </Dialog>
  );
}

export function WorkerTokensSection() {
  // The owner only (the sheet hides the section from everyone else, this is the second lock).
  const owner = isOwner(useAccess());
  if (!owner) return null;
  return <OwnerWorkerTokens />;
}

function OwnerWorkerTokens() {
  const api = useApi();
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const tokens = useWorkerTokens();
  const [name, setName] = useState("");
  const [creating, setCreating] = useState(false);
  const [revoking, setRevoking] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The secret itself: component state only, dropped on "Tamam" and on unmount.
  const [issued, setIssued] = useState<{ name: string; token: string } | null>(null);
  const items = tokens.data ?? [];
  const active = items.filter((t) => t.revokedAt === null);
  const revoked = items.filter((t) => t.revokedAt !== null);

  const create = async () => {
    const trimmed = name.trim();
    if (!trimmed) {
      setError("Anahtara bir ad ver (ör. “Bulut worker”).");
      return;
    }
    setCreating(true);
    setError(null);
    try {
      const result = await api.workerTokens.create({ name: trimmed });
      setIssued({ name: result.worker.name, token: result.token });
      setName("");
      void queryClient.invalidateQueries({ queryKey: workerTokensKey });
    } catch (e) {
      setError(describeError(e));
    } finally {
      setCreating(false);
    }
  };

  const revoke = async (token: WorkerToken) => {
    setRevoking(token.id);
    setError(null);
    try {
      await api.workerTokens.revoke(token.id);
      await queryClient.invalidateQueries({ queryKey: workerTokensKey });
    } catch (e) {
      setError(describeError(e));
    } finally {
      setRevoking(null);
    }
  };

  return (
    <Pane title="Worker anahtarları">
      <Row
        item={ITEMS.newWorkerToken}
        footer={
          <FormFooter
            fields={
              <TextField
                aria-label="Anahtarın adı"
                placeholder={`Ad (ör. ${WORKER_TOKEN_NAME_HINT})`}
                maxLength={80}
                value={name}
                onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !creating) void create();
                }}
              />
            }
            buttons={
              <Button
                variant="primary"
                disabled={creating}
                icon={creating ? <Spinner size={12} /> : undefined}
                onClick={() => void create()}
              >
                Anahtar üret
              </Button>
            }
            message={error}
            messageTone="danger"
          />
        }
      />
      {tokens.isLoading && <Note>Anahtarlar okunuyor…</Note>}
      {tokens.isError && <Note tone="danger">{describeError(tokens.error)}</Note>}
      {tokens.isSuccess && active.length === 0 && <Note>Etkin worker anahtarı yok.</Note>}
      {active.map((token) => (
        <Row
          key={token.id}
          id={`worker-token:${token.id}`}
          title={token.name}
          tag={token.connected ? "Bağlı" : undefined}
          detail={workerTokenDetail(token)}
        >
          <Button
            disabled={revoking === token.id}
            icon={revoking === token.id ? <Spinner size={12} /> : undefined}
            aria-label={`${token.name}: iptal et`}
            onClick={() =>
              confirm({
                title: `“${token.name}” anahtarı iptal edilsin mi?`,
                message:
                  "Bu anahtarı kullanan worker hemen bağlantısını kaybeder ve bir daha bağlanamaz; yeniden çalışması için yeni bir anahtar gerekir.",
                confirm: "İptal et",
                danger: true,
                onConfirm: () => void revoke(token),
              })
            }
          >
            İptal et
          </Button>
        </Row>
      ))}
      {revoked.map((token) => (
        <Row
          key={token.id}
          id={`worker-token:${token.id}`}
          title={token.name}
          tag="İptal edildi"
          detail={workerTokenDetail(token)}
          dimmed
        />
      ))}
      <IssuedTokenDialog issued={issued} onClose={() => setIssued(null)} />
    </Pane>
  );
}
