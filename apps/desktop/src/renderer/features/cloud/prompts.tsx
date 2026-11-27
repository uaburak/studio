// Cloud mode's prompts (features/cloud/store.ts), mounted once in the app shell:
// - "Parolanı tekrar gir": a sensitive action (account connect, publishing settings, worker keys)
//   answered `403 reauth_required`; the password goes to `POST /api/auth/reauth` (through the
//   app's own `/api/`, the main process adds the session), then the action is retried once.
// - a new sign-in (the session expired or was revoked, 401) is the full sign-in screen
//   (auth-screen.tsx, shown by components/shell/app-root.tsx).
// The main process's own requests use the same password dialog (cloud/reauth.ts).
import { useEffect, useRef, useState } from "react";
import { Button, TextField } from "../../components/ui/controls.tsx";
import { Dialog } from "../../components/ui/dialog.tsx";
import { describeError, useApi } from "../../lib/api.ts";
import { bridge } from "../../lib/bridge.ts";
import { useHost } from "../../state/studio.tsx";
import { finishReauth, requestReauth, useCloudPrompts } from "./store.ts";

export function ReauthDialog() {
  const open = useCloudPrompts((s) => s.reauthOpen);
  const api = useApi();
  const password = useRef<HTMLInputElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (open) setError(null);
  }, [open]);

  const submit = async () => {
    const value = password.current?.value ?? "";
    if (!value) {
      setError("Parolanı yaz.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.auth.reauth({ password: value });
      if (password.current) password.current.value = "";
      finishReauth(true);
    } catch (e) {
      const status = (e as { status?: unknown }).status;
      setError(status === 401 ? "Parola hatalı." : describeError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      title="Parolanı tekrar gir"
      onClose={() => finishReauth(false)}
      width={420}
      footer={
        <>
          <Button variant="secondary" disabled={busy} onClick={() => finishReauth(false)}>
            Vazgeç
          </Button>
          <Button variant="primary" disabled={busy} onClick={() => void submit()}>
            Onayla
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <p className="text-body text-fg-2">
          Bu işlem hassas: bulut hesabının parolasıyla onaylaman gerekiyor. Onay 10 dakika geçerli.
        </p>
        <TextField
          ref={password}
          aria-label="Parola"
          type="password"
          autoComplete="current-password"
          placeholder="Parola"
          data-autofocus=""
          onKeyDown={(e) => {
            if (e.key === "Enter") void submit();
          }}
        />
        {error && (
          <p role="alert" className="text-footnote text-danger">
            {error}
          </p>
        )}
      </div>
    </Dialog>
  );
}

/**
 * The password prompt, and the main process's password requests (an account connect flow that got
 * `reauth_required` waits for this dialog's answer).
 */
export function CloudPrompts() {
  const cloudMode = useHost()?.cloud !== undefined;
  useEffect(() => {
    const cloud = bridge().cloud;
    if (!cloud) return;
    return cloud.onReauthRequest((id) => {
      void requestReauth().then((ok) => cloud.reauthDone(id, ok));
    });
  }, []);
  if (!cloudMode) return null;
  return <ReauthDialog />;
}
