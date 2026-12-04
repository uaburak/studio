// The cloud sign-in screen (the logic of the owner's Gituar iOS AuthView, in Studio's own look):
// the logo, "Studio" and a line under it; "Giriş Yap / Davet kodum var"; round glass fields
// ("Kullanıcı adı" takes a username or, with `@`, the e-mail of an older account); the big orange
// capsule; the error under it; "Şifremi unuttum" explains that the agency sets a new password
// (there is no e-mail service). No Apple / Google, no guest, no sign-up: every account is opened
// by the agency. The server address hides behind "Sunucu" (the default cloud otherwise). On the
// web the same column fits a phone's width (no title bar strip, safe-area padding).
//
// Shown full-window when cloud mode's session ended (`auth_required`), and over the app when
// the owner opens it from Ayarlar → Gelişmiş → Bulut in local mode (then a restart follows).
// Passwords and codes go to the main process (shared/cloud-ipc.ts), which talks to the cloud and
// keeps the session; the page never sees a token.
import { AUTH_PASSWORD_MIN } from "@studio/contract";
import { forwardRef, useEffect, useId, useRef, useState } from "react";
import {
  type CloudInviteInspectResult,
  type CloudResult,
  DEFAULT_CLOUD_URL,
} from "../../../shared/cloud-ipc.ts";
import { cn, SegmentedControl, Spinner } from "../../components/ui/controls.tsx";
import { bridge } from "../../lib/bridge.ts";
import { isWeb } from "../../lib/platform.ts";

/** packages/contract AUTH_PASSWORD_MIN. */
export const PASSWORD_MIN = AUTH_PASSWORD_MIN;

type Tab = "login" | "invite";

/** The Studio mark (build/icon.svg): the dark tile, the white S and the orange dot. */
export function StudioLogo({ size = 76 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="100 100 824 824"
      aria-hidden="true"
      className="drop-shadow-[0_8px_16px_rgb(0_0_0/0.25)]"
    >
      <rect x="100" y="100" width="824" height="824" rx="185" fill="#111111" />
      <rect
        x="100"
        y="100"
        width="824"
        height="824"
        rx="185"
        fill="none"
        stroke="#2a2a2a"
        strokeWidth="4"
      />
      <path
        d="M640 330c-28-40-82-66-148-66-96 0-162 52-162 128 0 70 50 104 150 128l44 10c62 15 86 33 86 66 0 40-42 68-104 68-66 0-114-30-130-78l-82 30c24 80 106 130 212 130 112 0 190-58 190-148 0-74-50-112-152-136l-46-11c-56-13-80-30-80-60 0-36 36-60 86-60 46 0 80 18 98 48z"
        fill="#ffffff"
      />
      <circle cx="712" cy="712" r="56" fill="#ff6a1a" />
    </svg>
  );
}

/** A round glass field (the iOS screen's capsule `glassEffect`). */
const GlassField = forwardRef<
  HTMLInputElement,
  React.InputHTMLAttributes<HTMLInputElement> & { label: string }
>(function GlassField({ label, className, ...rest }, ref) {
  return (
    <input
      ref={ref}
      aria-label={label}
      placeholder={label}
      className={cn(
        "glass selectable h-[54px] w-full rounded-full bg-transparent px-5 text-[17px] text-fg outline-none placeholder:text-fg-3",
        "focus-visible:shadow-[inset_0_0_0_1.5px_var(--accent-default)]",
        className,
      )}
      {...rest}
    />
  );
});

function PrimaryCapsule({
  children,
  disabled,
  busy,
  onClick,
}: {
  children: React.ReactNode;
  disabled: boolean;
  busy: boolean;
  onClick(): void;
}) {
  return (
    <button
      type="submit"
      disabled={disabled || busy}
      onClick={(event) => {
        event.preventDefault();
        onClick();
      }}
      className={cn(
        "no-drag flex h-[54px] w-full items-center justify-center gap-2 rounded-full bg-accent text-[17px] font-semibold text-on-accent transition-opacity",
        "hover:bg-accent-hover active:bg-accent-pressed disabled:opacity-40",
      )}
    >
      {busy && <Spinner size={15} />}
      {children}
    </button>
  );
}

/** A username, or an e-mail with `@` (the API tells them apart). */
const hasIdentifier = (value: string) => value.trim().length > 0;

export interface AuthScreenProps {
  /**
   * `relogin`: cloud mode's session ended (the server is the running cloud; no "Vazgeç");
   * `setup`: local mode, opened from Ayarlar (a restart into cloud mode follows).
   */
  mode: "relogin" | "setup";
  /** The running cloud's address (relogin) or the saved one (setup). */
  url?: string;
  /** The sign-in name to start with (the last signed-in account's username or e-mail). */
  email?: string;
  /** An invite code to start with ("Davet kodum var"; the web app's `/davet#sui_…` link). */
  inviteCode?: string | null;
  onClose?: () => void;
}

export function AuthScreen({
  mode,
  url,
  email: startEmail = "",
  inviteCode,
  onClose,
}: AuthScreenProps) {
  const cloud = bridge().cloud;
  // The web app (lib/platform.ts): the page is the client, there is no Mac to sign out of.
  const web = isWeb();
  const [tab, setTab] = useState<Tab>(inviteCode ? "invite" : "login");
  const [identifier, setIdentifier] = useState(startEmail);
  const [password, setPassword] = useState("");
  const [server, setServer] = useState(url || DEFAULT_CLOUD_URL);
  const [serverOpen, setServerOpen] = useState(false);
  const [forgotOpen, setForgotOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Signed in from local mode: the restart question. */
  const [done, setDone] = useState<string | null>(null);
  // Invite.
  const [code, setCode] = useState(inviteCode ?? "");
  const [invite, setInvite] = useState<Extract<CloudInviteInspectResult, { ok: true }> | null>(
    null,
  );
  const [newPassword, setNewPassword] = useState("");
  const [repeat, setRepeat] = useState("");
  const headingId = useId();
  const identifierRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setError(null);
  }, [tab]);
  useEffect(() => {
    if (tab === "login") identifierRef.current?.focus();
  }, [tab]);

  const target = mode === "relogin" ? (url ?? server) : server.trim() || DEFAULT_CLOUD_URL;

  const finish = async (result: CloudResult) => {
    if (!result.ok) {
      setError(result.message);
      return;
    }
    setPassword("");
    setNewPassword("");
    setRepeat("");
    if (mode === "relogin") {
      if (result.relaunch && cloud) {
        const restarted = await cloud.relaunch();
        if (!restarted.ok) setError(restarted.message);
      }
      // Otherwise the link checks again and the app comes back by itself.
      return;
    }
    setDone(result.message);
  };

  const login = async () => {
    if (!cloud) return;
    if (!hasIdentifier(identifier) || !password) {
      setError("Kullanıcı adını ve şifreni yaz.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await finish(await cloud.login({ url: target, identifier: identifier.trim(), password }));
    } finally {
      setBusy(false);
    }
  };

  const inspect = async () => {
    if (!cloud?.inspectInvite) return;
    if (!code.trim()) {
      setError("Ajansından gelen davet kodunu ya da bağlantıyı yapıştır.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await cloud.inspectInvite({ url: target, code: code.trim() });
      if (result.ok) setInvite(result);
      else setError(result.message);
    } finally {
      setBusy(false);
    }
  };

  const accept = async () => {
    if (!cloud?.acceptInvite) return;
    if (newPassword.length < PASSWORD_MIN) {
      setError(`Şifre en az ${PASSWORD_MIN} karakter olmalı.`);
      return;
    }
    if (newPassword !== repeat) {
      setError("İki şifre aynı değil.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await finish(
        await cloud.acceptInvite({ url: target, code: code.trim(), password: newPassword }),
      );
    } finally {
      setBusy(false);
    }
  };

  const restart = async () => {
    if (!cloud) return;
    setBusy(true);
    try {
      const result = await cloud.relaunch();
      if (!result.ok) setError(result.message);
    } finally {
      setBusy(false);
    }
  };

  const signOut = async () => {
    if (!cloud) return;
    setBusy(true);
    try {
      await cloud.logout();
      const result = await cloud.relaunch();
      if (!result.ok) setError(result.message);
    } finally {
      setBusy(false);
    }
  };

  const subtitle = done
    ? "Giriş yapıldı"
    : tab === "invite"
      ? invite
        ? "Şifreni belirle"
        : "Ajansının davetini kabul et"
      : mode === "relogin" && !(web && !startEmail)
        ? "Oturumun sona erdi; yeniden giriş yap"
        : "Hesabına giriş yap";

  return (
    <section
      role="dialog"
      aria-modal="true"
      aria-labelledby={headingId}
      className="fixed inset-0 z-[96] flex flex-col bg-page"
    >
      {/* The window's title bar stays draggable above the form (the Mac app only). */}
      {!web && <div className="drag h-11 shrink-0" />}
      {mode === "setup" && onClose && (
        <button
          type="button"
          onClick={onClose}
          className="no-drag absolute top-3 right-4 rounded-full px-3 py-1 text-body text-fg-2 hover:bg-control hover:text-fg"
        >
          Vazgeç
        </button>
      )}
      <div className="scroll-area min-h-0 flex-1">
        <form
          className={cn(
            "mx-auto flex w-full max-w-[400px] flex-col px-6 pt-10 pb-10",
            // A phone's browser: a little less air, clear of the notch and the home bar.
            web &&
              "min-h-full justify-center px-5 pt-[max(2rem,env(safe-area-inset-top))] pb-[max(2rem,env(safe-area-inset-bottom))] sm:justify-start sm:pt-16",
          )}
          onSubmit={(event) => event.preventDefault()}
        >
          <div className={cn("flex flex-col items-center gap-3 pb-10", web && "pb-8")}>
            <StudioLogo />
            <h1 id={headingId} className="text-[34px] leading-tight font-bold text-fg">
              Studio
            </h1>
            <p className="text-[16px] text-fg-2">{subtitle}</p>
          </div>

          {done ? (
            <div className="flex flex-col gap-3">
              <p className="text-center text-body text-fg-2">
                {done} Bulut kipinde verilerin buluttan gelir; bu Mac'teki sunucu, yerel ağ erişimi
                ve iPhone eşleştirme çalışmaz.
              </p>
              <PrimaryCapsule disabled={false} busy={busy} onClick={() => void restart()}>
                Studio'yu yeniden başlat
              </PrimaryCapsule>
              <button
                type="button"
                onClick={onClose}
                className="no-drag h-[50px] text-[16px] font-semibold text-fg"
              >
                Sonra
              </button>
            </div>
          ) : (
            <div className="flex flex-col gap-3">
              <div className="pb-1">
                <SegmentedControl<Tab>
                  label="Giriş türü"
                  value={tab}
                  onChange={setTab}
                  className="w-full [&>*]:flex-1"
                  options={[
                    { value: "login", label: "Giriş Yap" },
                    { value: "invite", label: "Davet kodum var" },
                  ]}
                />
              </div>

              {tab === "login" ? (
                <>
                  <GlassField
                    ref={identifierRef}
                    label="Kullanıcı adı"
                    type="text"
                    autoComplete="username"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    enterKeyHint="next"
                    value={identifier}
                    onChange={(e) => setIdentifier(e.target.value)}
                  />
                  <GlassField
                    label="Şifre"
                    type="password"
                    autoComplete="current-password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void login();
                    }}
                  />
                  <PrimaryCapsule
                    disabled={!cloud || !hasIdentifier(identifier) || !password}
                    busy={busy}
                    onClick={() => void login()}
                  >
                    Giriş Yap
                  </PrimaryCapsule>
                </>
              ) : invite ? (
                <>
                  <div className="glass rounded-[22px] px-5 py-4 text-body">
                    <div className="text-fg-2">Davet</div>
                    <div className="text-body-lg font-semibold text-fg" data-invite-name="">
                      {invite.name || "Adsız hesap"}
                    </div>
                    {invite.email && <div className="text-fg-2">{invite.email}</div>}
                    <button
                      type="button"
                      onClick={() => {
                        setInvite(null);
                        setError(null);
                      }}
                      className="no-drag mt-2 text-footnote font-medium text-accent-text hover:underline"
                    >
                      Bu ben değilim
                    </button>
                  </div>
                  <GlassField
                    label={`Yeni şifre (en az ${PASSWORD_MIN} karakter)`}
                    type="password"
                    autoComplete="new-password"
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                  />
                  <GlassField
                    label="Yeni şifre (tekrar)"
                    type="password"
                    autoComplete="new-password"
                    value={repeat}
                    onChange={(e) => setRepeat(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void accept();
                    }}
                  />
                  <PrimaryCapsule
                    disabled={newPassword.length < PASSWORD_MIN || !repeat}
                    busy={busy}
                    onClick={() => void accept()}
                  >
                    Hesabı etkinleştir
                  </PrimaryCapsule>
                </>
              ) : (
                <>
                  <GlassField
                    label="Davet kodu ya da bağlantısı"
                    autoComplete="off"
                    spellCheck={false}
                    value={code}
                    onChange={(e) => setCode(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void inspect();
                    }}
                  />
                  <PrimaryCapsule
                    disabled={!cloud?.inspectInvite || !code.trim()}
                    busy={busy}
                    onClick={() => void inspect()}
                  >
                    Devam
                  </PrimaryCapsule>
                </>
              )}

              {error && (
                <p role="alert" className="text-center text-[13px] text-danger">
                  {error}
                </p>
              )}

              {tab === "login" && (
                <div className="flex flex-col items-center pt-4">
                  <button
                    type="button"
                    aria-expanded={forgotOpen}
                    onClick={() => setForgotOpen((v) => !v)}
                    className="no-drag text-[15px] font-medium text-accent-text hover:underline"
                  >
                    Şifremi unuttum
                  </button>
                  {forgotOpen && (
                    <p className="mt-2 text-center text-footnote text-fg-2">
                      Studio e-posta göndermez. Ajansından yeni bir şifre iste; ya da yeni bir davet
                      kodu al ve “Davet kodum var” ile şifreni kendin belirle. Eski hesaplar
                      kullanıcı adı yerine e-postayla da girebilir.
                    </p>
                  )}
                </div>
              )}

              <div className="flex flex-col items-center gap-2 pt-6">
                {mode === "setup" && (
                  <button
                    type="button"
                    aria-expanded={serverOpen}
                    onClick={() => setServerOpen((v) => !v)}
                    className="no-drag text-footnote text-fg-3 hover:text-fg-2"
                  >
                    Sunucu
                  </button>
                )}
                {mode === "setup" && serverOpen && (
                  <GlassField
                    label="Sunucu adresi"
                    className="h-11 text-body"
                    spellCheck={false}
                    value={server}
                    onChange={(e) => setServer(e.target.value)}
                  />
                )}
                {mode === "relogin" && !web && (
                  <>
                    <span className="text-footnote text-fg-3">{url}</span>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void signOut()}
                      className="no-drag text-footnote text-fg-3 hover:text-fg-2"
                    >
                      Bu Mac'ten çıkış yap
                    </button>
                  </>
                )}
              </div>
            </div>
          )}
        </form>
      </div>
    </section>
  );
}
