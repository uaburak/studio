// The customer's Hesap: who is signed in and the brands they see, the password, signing out of
// this Mac.
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Button, TextField } from "../../components/ui/controls.tsx";
import { ConfirmDialog } from "../../components/ui/dialog.tsx";
import { describeError } from "../../lib/api.ts";
import { isWeb } from "../../lib/platform.ts";
import { passwordProblem, signOutOfMac, WEB_SIGN_OUT } from "../access/account-actions.ts";
import { useClient } from "./client-context.ts";

export function ClientAccount() {
  const { api, brands } = useClient();
  const me = useQuery({ queryKey: ["client", "me"], queryFn: () => api.me(), staleTime: 60_000 });
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [repeat, setRepeat] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const [leaving, setLeaving] = useState(false);
  const user = me.data?.user;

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
            placeholder="Yeni şifre (en az 8 karakter)"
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
      <ConfirmDialog
        open={leaving}
        title="Çıkış yapılsın mı?"
        message={isWeb() ? WEB_SIGN_OUT : "Bu Mac'teki oturumun kapanır ve Studio yeniden başlar."}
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
