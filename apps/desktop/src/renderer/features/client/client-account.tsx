// The customer's Hesap: who is signed in and the brands they see, the password, signing out of
// this Mac. On a phone (the web app's tab bar) it is an iOS settings list: the person, the brands
// (one picks the brand on screen), Sonuçlar and Malzeme gönder, the password and signing out.
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useEffect, useState } from "react";
import { Button, cn, TextField } from "../../components/ui/controls.tsx";
import { ConfirmDialog } from "../../components/ui/dialog.tsx";
import { IconChart, IconCheck, IconLogOut, IconUpload } from "../../components/ui/icons.tsx";
import { InstaChevronRight, InstaLock } from "../../components/ui/insta-icons.tsx";
import { describeError } from "../../lib/api.ts";
import { isWeb } from "../../lib/platform.ts";
import { passwordProblem, signOutOfMac, WEB_SIGN_OUT } from "../access/account-actions.ts";
import { type ClientPage, useClient } from "./client-context.ts";
import { BrandAvatar } from "./client-post-page.tsx";

/** The password change and sign-out both layouts share. */
function useAccountActions() {
  const { api } = useClient();
  const me = useQuery({ queryKey: ["client", "me"], queryFn: () => api.me(), staleTime: 60_000 });
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [repeat, setRepeat] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const [leaving, setLeaving] = useState(false);

  const save = async () => {
    const problem = passwordProblem(current, next, repeat);
    if (problem) {
      setMessage({ text: problem, error: true });
      return;
    }
    setBusy(true);
    try {
      await api.changePassword({ currentPassword: current, newPassword: next });
      setMessage({ text: "Şifre değişti; diğer oturumların kapandı.", error: false });
      setCurrent("");
      setNext("");
      setRepeat("");
    } catch (e) {
      const status = (e as { status?: unknown }).status;
      setMessage({
        text: status === 401 || status === 403 ? "Mevcut şifre hatalı." : describeError(e),
        error: true,
      });
    } finally {
      setBusy(false);
    }
  };
  const signOut = async () => {
    setLeaving(false);
    const problem = await signOutOfMac();
    if (problem) setMessage({ text: problem, error: true });
  };
  const inputs = [
    {
      label: "Mevcut şifre",
      autoComplete: "current-password",
      placeholder: "Mevcut şifre",
      value: current,
      set: setCurrent,
    },
    {
      label: "Yeni şifre",
      autoComplete: "new-password",
      placeholder: "Yeni şifre (en az 8 karakter)",
      value: next,
      set: setNext,
    },
    {
      label: "Yeni şifre (tekrar)",
      autoComplete: "new-password",
      placeholder: "Yeni şifre (tekrar)",
      value: repeat,
      set: setRepeat,
    },
  ];
  const fields = inputs.map((f) => (
    <TextField
      key={f.label}
      aria-label={f.label}
      type="password"
      autoComplete={f.autoComplete}
      placeholder={f.placeholder}
      value={f.value}
      onChange={(e) => f.set(e.target.value)}
    />
  ));
  const note = message && (
    <p
      role={message.error ? "alert" : "status"}
      className={message.error ? "text-footnote text-danger" : "text-footnote text-fg-2"}
    >
      {message.text}
    </p>
  );
  const confirm = (
    <ConfirmDialog
      open={leaving}
      title="Çıkış yapılsın mı?"
      message={isWeb() ? WEB_SIGN_OUT : "Bu Mac'teki oturumun kapanır ve Studio yeniden başlar."}
      confirmLabel="Çıkış yap"
      destructive
      onClose={() => setLeaving(false)}
      onConfirm={signOut}
    />
  );
  return { me, user: me.data?.user, busy, save, inputs, fields, note, confirm, setLeaving };
}

export function ClientAccount() {
  const { brands } = useClient();
  const { me, user, busy, save, fields, note, confirm, setLeaving } = useAccountActions();

  return (
    <div className="scroll-area min-h-0 flex-1">
      <div className="mx-auto flex w-full max-w-[560px] flex-col gap-6 px-6 pt-6 pb-12">
        <header>
          <h1 className="text-title font-semibold text-fg">Hesap</h1>
        </header>
        <section className="flex flex-col gap-0.5 border-b border-hairline pb-4">
          <div className="text-body-lg text-fg">{user?.name ?? "…"}</div>
          <div className="text-body text-fg-2">{user?.username ?? user?.email ?? ""}</div>
          <div className="text-footnote text-fg-3">
            {`${me.data?.access?.roleLabel ?? "Müşteri"} · ${brands.map((b) => b.name).join(", ") || "Marka yok"}`}
          </div>
        </section>
        <section className="flex flex-col gap-2 border-b border-hairline pb-4">
          <h2 className="text-body-lg text-fg">Şifre</h2>
          {fields}
          <div>
            <Button disabled={busy} onClick={() => void save()}>
              Şifreyi değiştir
            </Button>
          </div>
          {note}
        </section>
        <section className="flex items-center gap-4">
          <div className="min-w-0 flex-1">
            <div className="text-body-lg text-fg">Çıkış yap</div>
            <div className="text-body text-fg-2">
              {isWeb() ? WEB_SIGN_OUT : "Bu Mac'teki oturumun kapanır; Studio yeniden başlar."}
            </div>
          </div>
          <Button onClick={() => setLeaving(true)}>Çıkış yap</Button>
        </section>
      </div>
      {confirm}
    </div>
  );
}

// --- the phone's settings list (Instagram's: flat rows, no cards) --------------------------------

function SectionTitle({ children }: { children: ReactNode }) {
  return <h2 className="px-4 pt-6 pb-2 text-footnote font-semibold text-fg-3">{children}</h2>;
}

function Row({
  icon,
  label,
  trailing,
  danger = false,
  onClick,
}: {
  icon?: ReactNode;
  label: string;
  trailing?: ReactNode;
  danger?: boolean;
  onClick(): void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "flex h-14 w-full items-center gap-4 px-4 text-left text-body active:bg-control",
        danger ? "text-danger" : "text-fg",
      )}
    >
      {icon && <span className="flex w-6 shrink-0 justify-center">{icon}</span>}
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {trailing}
    </button>
  );
}

/** Şifre: its own page, Instagram's plain stacked fields. */
function PasswordPage({
  inputs,
  note,
  busy,
  save,
}: {
  inputs: ReturnType<typeof useAccountActions>["inputs"];
  note: ReactNode;
  busy: boolean;
  save(): Promise<void>;
}) {
  return (
    <div className="scroll-area min-h-0 flex-1">
      <div className="mx-auto flex w-full max-w-[470px] flex-col gap-3 px-4 pt-2 pb-8">
        <p className="pb-1 text-footnote text-fg-3">
          Şifren en az 8 karakter olmalı. Değiştirince diğer oturumların kapanır.
        </p>
        {inputs.map((f) => (
          <input
            key={f.label}
            aria-label={f.label}
            type="password"
            autoComplete={f.autoComplete}
            placeholder={f.placeholder}
            value={f.value}
            onChange={(e) => f.set(e.target.value)}
            className="selectable h-[52px] w-full rounded-[12px] border border-hairline bg-transparent px-4 text-body text-fg outline-none placeholder:text-fg-3 focus:border-fg-3"
          />
        ))}
        {note}
        <Button
          variant="primary"
          className="mt-2 h-12 w-full"
          disabled={busy}
          onClick={() => void save()}
        >
          Şifreyi değiştir
        </Button>
      </div>
    </div>
  );
}

/** Hesap on a phone, laid out like Instagram's settings: flat rows under small section titles. */
export function ClientAccountMobile({ go }: { go(page: ClientPage): void }) {
  const { brands, brandId, setBrand, setNav } = useClient();
  const { me, user, busy, save, inputs, note, confirm, setLeaving } = useAccountActions();
  const [password, setPassword] = useState(false);
  const chevron = <InstaChevronRight size={20} className="shrink-0 text-fg-3" />;

  // Şifre is pushed: the top bar shows "‹ Şifre".
  useEffect(() => {
    if (!password) return;
    setNav({ title: "Şifre", back: () => setPassword(false) });
    return () => setNav(null);
  }, [password, setNav]);

  if (password) return <PasswordPage inputs={inputs} note={note} busy={busy} save={save} />;

  return (
    <div className="scroll-area min-h-0 flex-1">
      <div className="mx-auto w-full max-w-[470px] pb-6">
        <div className="flex items-center gap-4 px-4 py-3">
          <span className="flex size-14 shrink-0 items-center justify-center rounded-full bg-accent text-[22px] font-semibold text-on-accent">
            {(user?.name || "M").charAt(0).toLocaleUpperCase("tr-TR")}
          </span>
          <div className="min-w-0 flex-1">
            <div className="truncate text-body font-semibold text-fg">{user?.name ?? "…"}</div>
            <div className="truncate text-footnote text-fg-3">
              {[user?.username ?? user?.email, me.data?.access?.roleLabel ?? "Müşteri"]
                .filter(Boolean)
                .join(" · ")}
            </div>
          </div>
        </div>

        {brands.length > 0 && (
          <>
            <SectionTitle>{brands.length > 1 ? "Markaların" : "Markan"}</SectionTitle>
            {brands.map((b) => (
              <Row
                key={b.id}
                icon={<BrandAvatar name={b.name} logoAssetId={b.logoAssetId ?? null} size={28} />}
                label={b.name}
                trailing={
                  b.id === brandId && brands.length > 1 ? (
                    <IconCheck size={20} className="shrink-0 text-accent" />
                  ) : null
                }
                onClick={() => {
                  if (b.id !== brandId) setBrand(b.id);
                }}
              />
            ))}
          </>
        )}

        <SectionTitle>Ajansınla</SectionTitle>
        <Row
          icon={<IconChart size={22} strokeWidth={1.7} />}
          label="Sonuçlar"
          trailing={chevron}
          onClick={() => go("results")}
        />
        <Row
          icon={<IconUpload size={22} strokeWidth={1.7} />}
          label="Malzeme gönder"
          trailing={chevron}
          onClick={() => go("uploads")}
        />

        <SectionTitle>Hesap</SectionTitle>
        <Row
          icon={<InstaLock size={24} />}
          label="Şifre"
          trailing={chevron}
          onClick={() => setPassword(true)}
        />
        <Row
          icon={<IconLogOut size={22} strokeWidth={1.7} />}
          label="Çıkış yap"
          danger
          onClick={() => setLeaving(true)}
        />
        {note && <div className="px-4 pt-2">{note}</div>}
      </div>
      {confirm}
    </div>
  );
}
