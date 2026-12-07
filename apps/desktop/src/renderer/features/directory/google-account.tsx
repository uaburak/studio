// "Google ile giriş yap" of this computer (main/directory/service.ts): the account Studio opens
// with in local mode (the sign-in screen, sign-in-screen.tsx) and the one the iPhone signs in
// with to find this computer and pair without a code. Ayarlar → Hesap and the setup guide's
// "iPhone ve uzaktan erişim" step show it; cloud mode and the web app do not (`available: false`).
// Every view reads the one store (features/directory/store.ts).
import { useCallback, useState } from "react";
import type { DirectoryBridge, DirectoryView } from "../../../shared/directory-ipc.ts";
import { Button, cn, Spinner } from "../../components/ui/controls.tsx";
import { bridge } from "../../lib/bridge.ts";
import { setDirectoryView, useDirectoryState } from "./store.ts";

export const GOOGLE_SIGN_IN_NOTE =
  "Aynı Google hesabıyla giriş yapan iPhone bu bilgisayarı kendiliğinden bulur ve kodsuz eşleşir. Verilerin bu bilgisayarda kalır; Google yalnızca kim olduğunu doğrular.";

function directoryBridge(): DirectoryBridge | null {
  return bridge().directory ?? null;
}

export interface DirectoryControls {
  view: DirectoryView | null;
  busy: boolean;
  message: string | null;
  signIn(): Promise<void>;
  cancel(): void;
  signOut(): Promise<void>;
}

export function useDirectory(): DirectoryControls {
  const { view } = useDirectoryState();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const signIn = useCallback(async () => {
    const d = directoryBridge();
    if (!d) return;
    setMessage(null);
    try {
      const result = await d.signIn();
      if (result.ok) setDirectoryView(d, result.view);
      else setMessage(result.message);
    } catch {
      setMessage("Google girişi başlatılamadı. Yeniden dene.");
    }
  }, []);

  const signOut = useCallback(async () => {
    const d = directoryBridge();
    if (!d) return;
    setBusy(true);
    setMessage(null);
    try {
      const result = await d.signOut();
      if (result.ok) setDirectoryView(d, result.view);
      else setMessage(result.message);
    } catch {
      setMessage("Çıkış yapılamadı. Yeniden dene.");
    } finally {
      setBusy(false);
    }
  }, []);

  const cancel = useCallback(() => void directoryBridge()?.cancel(), []);

  return { view, busy, message, signIn, cancel, signOut };
}

/** The account's picture, or its initial on a soft circle. */
export function AccountAvatar({ view, size = 36 }: { view: DirectoryView; size?: number }) {
  const account = view.account;
  const initial = (account?.name || account?.email || "?").trim().charAt(0).toLocaleUpperCase("tr");
  return account?.picture ? (
    <img
      src={account.picture}
      alt=""
      width={size}
      height={size}
      className="shrink-0 rounded-full object-cover"
      style={{ width: size, height: size }}
    />
  ) : (
    <span
      aria-hidden
      className="flex shrink-0 items-center justify-center rounded-full bg-control text-body-lg text-fg-2"
      style={{ width: size, height: size }}
    >
      {initial}
    </span>
  );
}

/** Google's "G" (its brand colours), as on every "Sign in with Google" button. */
export function GoogleGlyph({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" aria-hidden className="shrink-0">
      <path
        fill="#EA4335"
        d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
      />
      <path
        fill="#4285F4"
        d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
      />
      <path
        fill="#FBBC05"
        d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
      />
      <path
        fill="#34A853"
        d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
      />
    </svg>
  );
}

export function GoogleSignInButton({
  controls,
  label = "Google ile giriş yap",
  size = "md",
}: {
  controls: DirectoryControls;
  label?: string;
  size?: "md" | "lg";
}) {
  const signingIn = controls.view?.state === "signing_in";
  return signingIn ? (
    <div className="flex items-center gap-2">
      <span className="flex items-center gap-2 text-body text-fg-2">
        <Spinner />
        Tarayıcıda Google girişini tamamla…
      </span>
      <Button variant="ghost" onClick={controls.cancel}>
        Vazgeç
      </Button>
    </div>
  ) : (
    <Button size={size} onClick={() => void controls.signIn()}>
      <span className="flex items-center gap-2">
        <GoogleGlyph />
        {label}
      </span>
    </Button>
  );
}

/** The guide's line under the signed-in account: the iPhone finds this computer by itself. */
export function signedInNote(email: string): string {
  return `${email} ile giriş yapıldı. iPhone'da aynı hesapla giriş yapınca bu bilgisayar kendiliğinden bulunur.`;
}

/**
 * The compact block of the setup guide's phone step: who Studio is signed in with (the sign-in
 * screen came first), and that the iPhone finds this computer with the same account. A session
 * that ended offers to sign in again; the button stays only for a computer with no account (an
 * older state). Hidden when the directory is not available (cloud mode, web, an older main
 * process).
 */
export function GoogleAccountCard({ className }: { className?: string }) {
  const controls = useDirectory();
  const view = controls.view;
  if (!view?.available) return null;
  const account = view.account;
  return (
    <div
      className={cn("flex flex-col gap-2 rounded-[12px] border border-border px-4 py-3", className)}
    >
      {account ? (
        <>
          <div className="flex items-center gap-3">
            <AccountAvatar view={view} size={32} />
            <div className="min-w-0 flex-1">
              {account.name && <div className="truncate text-body-lg text-fg">{account.name}</div>}
              <p className="text-footnote text-fg-2">{signedInNote(account.email)}</p>
            </div>
          </div>
          {(view.state === "expired" || view.state === "signing_in") && (
            <div>
              <GoogleSignInButton controls={controls} label="Google ile yeniden giriş yap" />
            </div>
          )}
        </>
      ) : (
        <>
          <p className="text-footnote text-fg-2">{GOOGLE_SIGN_IN_NOTE}</p>
          <div>
            <GoogleSignInButton controls={controls} />
          </div>
        </>
      )}
      <DirectoryNote controls={controls} />
    </div>
  );
}

/** The last problem (red) or what just happened (grey). */
export function DirectoryNote({ controls }: { controls: DirectoryControls }) {
  const text = controls.message ?? controls.view?.detail ?? null;
  if (!text) return null;
  const problem = controls.message !== null || controls.view?.state !== "signed_in";
  return <p className={cn("text-footnote", problem ? "text-danger" : "text-fg-2")}>{text}</p>;
}
