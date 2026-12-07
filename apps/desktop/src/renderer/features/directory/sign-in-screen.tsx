// The sign-in screen of the desktop app in local mode (this computer keeps the data): the whole
// window until a Google account is signed in on this computer (features/directory/store.ts
// `signInGate`). Nothing of the app is rendered behind it (no sidebar, chat, setup guide, tour,
// menu commands or shortcuts); after it the setup guide opens when there is something to set up,
// then the tour from the guide's last page.
//
// The Studio mark, one line of what Studio is, "Google ile giriş yap" (the system browser opens
// Google's page, main/directory/service.ts), the privacy note. While the browser is open:
// "Tarayıcıda girişi tamamla…" and "Vazgeç"; a problem, a cancel or no connection says so in
// Turkish and the button becomes "Yeniden dene". No way past it: no skip. In the same look as
// cloud mode's sign-in screen (features/cloud/auth-screen.tsx), whose "Bir Studio sunucusuna
// bağlan" stays reachable from here (Ayarlar → Gelişmiş → Bulut is not, behind this screen).
import { useEffect, useId, useRef, useState } from "react";
import { cn, Spinner } from "../../components/ui/controls.tsx";
import { installAppFlush } from "../../lib/app-flush.ts";
import { bridge } from "../../lib/bridge.ts";
import { StudioLogo } from "../cloud/auth-screen.tsx";
import { openCloudLogin } from "../cloud/store.ts";
import { GoogleGlyph, useDirectory } from "./google-account.tsx";

export const SIGN_IN_TAGLINE = "Markaların için sosyal medya içeriğini sohbetle üret.";
export const SIGN_IN_PRIVACY_NOTE =
  "Verilerin bu bilgisayarda kalır; Google yalnızca kim olduğunu doğrular.";
export const SIGN_IN_WAITING = "Tarayıcıda girişi tamamla…";
export const SIGN_IN_CANCELLED = "Giriş iptal edildi.";
export const SIGN_IN_OFFLINE = "İnternet bağlantısı yok. Bağlantını kontrol edip yeniden dene.";

/** The browser reports no network at all (a network without internet still says online). */
function offline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

export function SignInScreen() {
  const controls = useDirectory();
  const view = controls.view;
  const headingId = useId();
  const signingIn = view?.state === "signing_in";
  // The main process answered: the button works (until then it waits).
  const ready = view?.available === true;
  const [attempted, setAttempted] = useState(false);
  const [cancelled, setCancelled] = useState(false);
  const [noNetwork, setNoNetwork] = useState(false);
  const mainButton = useRef<HTMLButtonElement | null>(null);
  const cancelButton = useRef<HTMLButtonElement | null>(null);

  // Closing the window or quitting is answered at once: nothing here to write first.
  useEffect(() => installAppFlush(bridge().lifecycle ?? null), []);

  // The focus starts on the button; while the browser is open it is on "Vazgeç".
  useEffect(() => {
    (signingIn ? cancelButton : mainButton).current?.focus({ preventScroll: true });
  }, [signingIn, ready]);

  // One sign-in at a time (a double click before the browser opened).
  const starting = useRef(false);
  const start = async () => {
    if (!ready || signingIn || starting.current) return;
    setAttempted(true);
    setCancelled(false);
    if (offline()) {
      setNoNetwork(true);
      return;
    }
    setNoNetwork(false);
    starting.current = true;
    try {
      await controls.signIn();
    } finally {
      starting.current = false;
    }
  };

  const cancel = () => {
    setCancelled(true);
    controls.cancel();
  };

  // What went wrong last (the service's own Turkish line); a cancel is not a problem.
  const problem = signingIn
    ? null
    : noNetwork
      ? SIGN_IN_OFFLINE
      : cancelled
        ? null
        : attempted
          ? (controls.message ?? view?.detail ?? null)
          : null;
  const status = signingIn ? SIGN_IN_WAITING : cancelled ? SIGN_IN_CANCELLED : "";
  const retry = attempted && !signingIn;
  const cloudSetup = bridge().cloud !== undefined;

  return (
    <main aria-labelledby={headingId} className="relative flex h-full w-full flex-col bg-page">
      {/* The window's title bar stays draggable above the column. */}
      <div className="drag h-11 shrink-0" />
      <div className="scroll-area min-h-0 flex-1">
        <div className="mx-auto flex min-h-full w-full max-w-[400px] flex-col justify-center px-6 pt-4 pb-16">
          <div className="flex flex-col items-center gap-3 pb-10 text-center">
            <StudioLogo />
            <h1 id={headingId} className="text-[34px] leading-tight font-bold text-fg">
              Studio
            </h1>
            <p className="text-[16px] text-fg-2">{SIGN_IN_TAGLINE}</p>
          </div>

          {signingIn ? (
            <div className="glass flex flex-col items-center gap-2 rounded-[22px] px-5 py-5 text-center">
              {/* Read out through the status line below. */}
              <span
                aria-hidden
                className="flex items-center gap-2 text-body-lg font-medium text-fg"
              >
                <Spinner size={15} />
                {SIGN_IN_WAITING}
              </span>
              <p className="text-footnote text-fg-2">
                Google'ın giriş sayfası tarayıcında açıldı. Hesabını seçince Studio kendiliğinden
                açılır.
              </p>
              <button
                ref={cancelButton}
                type="button"
                onClick={cancel}
                className="no-drag mt-1 h-[40px] rounded-full px-5 text-[15px] font-semibold text-fg hover:bg-control active:bg-control-hover"
              >
                Vazgeç
              </button>
            </div>
          ) : (
            <button
              ref={mainButton}
              type="button"
              disabled={!ready}
              aria-busy={!ready || undefined}
              onClick={() => void start()}
              className={cn(
                "no-drag flex h-[54px] w-full items-center justify-center gap-2.5 rounded-full bg-accent text-[17px] font-semibold text-on-accent transition-opacity",
                "hover:bg-accent-hover active:bg-accent-pressed disabled:opacity-40",
              )}
            >
              {ready ? (
                <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-white">
                  <GoogleGlyph size={14} />
                </span>
              ) : (
                <Spinner size={15} />
              )}
              {retry ? "Yeniden dene" : "Google ile giriş yap"}
            </button>
          )}

          {problem && (
            <p role="alert" className="mt-3 text-center text-[13px] text-danger">
              {problem}
            </p>
          )}
          {/* Waiting and a cancel, read out (the problem above is an alert of its own). */}
          <p
            role="status"
            className={cn(
              "mt-3 text-center text-[13px] text-fg-2",
              (signingIn || !status) && "sr-only",
            )}
          >
            {status}
          </p>

          <p className="mt-3 text-center text-footnote text-fg-2">{SIGN_IN_PRIVACY_NOTE}</p>

          {cloudSetup && (
            <button
              type="button"
              disabled={signingIn}
              onClick={openCloudLogin}
              className="no-drag mt-10 self-center rounded-full px-3 py-1 text-footnote text-fg-3 hover:text-fg-2 disabled:opacity-40"
            >
              Bir Studio sunucusuna bağlan
            </button>
          )}
        </div>
      </div>
    </main>
  );
}

/** Before the main process said whether this computer is signed in: an empty window. */
export function SignInPending() {
  return (
    <div aria-busy="true" className="flex h-full w-full flex-col bg-page">
      <div className="drag h-11 shrink-0" />
      <span className="sr-only">Yükleniyor…</span>
    </div>
  );
}
