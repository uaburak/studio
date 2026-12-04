// Hesap of the owner in the web app (the iPhone's Ayarlar while the Mac is off: the account, and
// nothing of the Mac's): who is signed in, the password, signing out of this browser.
import { useState } from "react";
import { Button, TextField } from "../../components/ui/controls.tsx";
import { ConfirmDialog } from "../../components/ui/dialog.tsx";
import { useApi } from "../../lib/api.ts";
import {
  changePassword,
  passwordProblem,
  signOutOfMac,
  WEB_SIGN_OUT,
} from "../access/account-actions.ts";
import { useAccess } from "../access/use-access.tsx";
import { MAC_OFF } from "./mac-off-model.ts";

export function OwnerAccount() {
  const api = useApi();
  const access = useAccess();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [repeat, setRepeat] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const [leaving, setLeaving] = useState(false);
  // The e-mail may be empty (accounts that sign in with a user name).
  const email = access.email?.trim() ?? "";

  const save = async () => {
    const problem = passwordProblem(current, next, repeat);
    if (problem) {
      setMessage({ text: problem, error: true });
      return;
    }
    setBusy(true);
    const result = await changePassword(api, current, next);
    setBusy(false);
    setMessage({ text: result.message, error: !result.ok });
    if (result.ok) {
      setCurrent("");
      setNext("");
      setRepeat("");
    }
  };

  return (
    <div className="scroll-area min-h-0 flex-1" data-page="account">
      <div className="mx-auto flex w-full max-w-[560px] flex-col gap-6 px-6 pt-6 pb-12">
        <header>
          <h1 className="text-title font-semibold text-fg">Hesap</h1>
        </header>
        <section className="flex flex-col gap-0.5 border-b border-hairline pb-4">
          <div className="text-body-lg text-fg">{access.name || "…"}</div>
          {email && <div className="text-body text-fg-2">{email}</div>}
          <div className="text-footnote text-fg-3">{access.roleLabel}</div>
        </section>
        <section className="flex flex-col gap-2 border-b border-hairline pb-4">
          <h2 className="text-body-lg text-fg">Şifre</h2>
          <TextField
            aria-label="Mevcut şifre"
            type="password"
            autoComplete="current-password"
            placeholder="Mevcut şifre"
            value={current}
            onChange={(e) => setCurrent(e.target.value)}
          />
          <TextField
            aria-label="Yeni şifre"
            type="password"
            autoComplete="new-password"
            placeholder="Yeni şifre (en az 10 karakter)"
            value={next}
            onChange={(e) => setNext(e.target.value)}
          />
          <TextField
            aria-label="Yeni şifre (tekrar)"
            type="password"
            autoComplete="new-password"
            placeholder="Yeni şifre (tekrar)"
            value={repeat}
            onChange={(e) => setRepeat(e.target.value)}
          />
          <div>
            <Button disabled={busy} onClick={() => void save()}>
              Şifreyi değiştir
            </Button>
          </div>
          {message && (
            <p
              role={message.error ? "alert" : "status"}
              className={message.error ? "text-footnote text-danger" : "text-footnote text-fg-2"}
            >
              {message.text}
            </p>
          )}
        </section>
        <section className="flex items-center gap-4 border-b border-hairline pb-4">
          <div className="min-w-0 flex-1">
            <div className="text-body-lg text-fg">Çıkış yap</div>
            <div className="text-body text-fg-2">{WEB_SIGN_OUT}</div>
          </div>
          <Button onClick={() => setLeaving(true)}>Çıkış yap</Button>
        </section>
        <p className="text-footnote text-fg-3">{MAC_OFF.accountFooter}</p>
      </div>
      <ConfirmDialog
        open={leaving}
        title="Çıkış yapılsın mı?"
        message={WEB_SIGN_OUT}
        confirmLabel="Çıkış yap"
        destructive
        onClose={() => setLeaving(false)}
        onConfirm={async () => {
          setLeaving(false);
          const problem = await signOutOfMac();
          if (problem) setMessage({ text: problem, error: true });
        }}
      />
    </div>
  );
}
