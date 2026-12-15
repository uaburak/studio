// The invite just made (Kullanıcılar ve roller): its one-time code, copy and QR, with its
// expiry. Shown once: the server keeps only the code's hash, the page never caches or logs it.
import { USER_ROLE_LABELS, type UserRole } from "@studio/contract";
import { useState } from "react";
import { Button } from "../../components/ui/controls.tsx";
import { Dialog } from "../../components/ui/dialog.tsx";
import { QrCode } from "../../components/ui/qr-code.tsx";

export interface IssuedInvite {
  user: { name: string; role: UserRole };
  invite: { token: string; expiresAt: string };
}

/** The link the customer app opens (`ClientInvite.token` reads the code out of it). */
export function inviteLink(token: string): string {
  return `studio://invite?token=${token}`;
}

/** "28 Kas 14:30" in Istanbul time. */
export function inviteExpiry(iso: string): string {
  return new Date(iso).toLocaleString("tr-TR", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Europe/Istanbul",
  });
}

export function InviteDialog({
  issued,
  onClose,
}: {
  issued: IssuedInvite | null;
  onClose(): void;
}) {
  const [copied, setCopied] = useState(false);
  if (!issued) return null;
  const { user, invite } = issued;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(invite.token);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };
  const close = () => {
    setCopied(false);
    onClose();
  };
  return (
    <Dialog
      open
      title="Davet kodu"
      onClose={close}
      width={460}
      footer={
        <Button variant="primary" onClick={close}>
          Tamam
        </Button>
      }
    >
      <div className="flex flex-col gap-3">
        <p className="text-body text-fg-2">
          {`${user.name} (${USER_ROLE_LABELS[user.role]}) bu kodla Studio'da “Davet kodum var” diyerek şifresini belirler. Kod tek kullanımlıktır ve yalnızca şimdi görünür.`}
        </p>
        <div className="flex items-center gap-2">
          <code
            data-invite-code=""
            className="selectable min-w-0 flex-1 truncate rounded-[10px] bg-field px-3 py-2 font-mono text-footnote text-fg shadow-[inset_0_0_0_1px_var(--border-hairline)]"
          >
            {invite.token}
          </code>
          <Button onClick={() => void copy()}>{copied ? "Kopyalandı" : "Kopyala"}</Button>
        </div>
        <div className="flex items-center gap-4">
          <div className="rounded-[12px] bg-white p-2">
            <QrCode text={inviteLink(invite.token)} size={148} label="Davet karekodu" />
          </div>
          <p className="text-footnote text-fg-2">
            {`iPhone'da karekodu okutarak da açılır. Son geçerlilik: ${inviteExpiry(invite.expiresAt)}.`}
          </p>
        </div>
      </div>
    </Dialog>
  );
}
