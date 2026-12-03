// Ayarlar → Hesap (an Admin; the owner's cloud account stays in Gelişmiş → Bulut): who is signed
// in, with which role and brands; the password; signing out of this Mac.
import { useState } from "react";
import { Button, TextField } from "../../../components/ui/controls.tsx";
import { useApi } from "../../../lib/api.ts";
import { isWeb } from "../../../lib/platform.ts";
import {
  changePassword,
  passwordProblem,
  signOutOfMac,
  WEB_SIGN_OUT,
} from "../../access/account-actions.ts";
import { useAccess } from "../../access/use-access.tsx";
import { ITEMS } from "../catalog.ts";
import { FormFooter, Pane, Row, useConfirm } from "../parts.tsx";

export function AccountSection() {
  const access = useAccess();
  const api = useApi();
  const confirm = useConfirm();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [repeat, setRepeat] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const brands = access.allBrands
    ? "Tüm markalar"
    : access.brands.map((b) => b.name).join(", ") || "Atanmış marka yok";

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
    <Pane title="Hesap">
      <Row
        item={ITEMS.accountWho}
        title={access.name || access.email || "Hesap"}
        tag={access.roleLabel}
        detail={[access.email, `Markalar: ${brands}`].filter(Boolean).join("\n")}
      />
      <Row
        item={ITEMS.accountPassword}
        footer={
          <FormFooter
            fields={
              <>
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
              </>
            }
            buttons={
              <Button disabled={busy} onClick={() => void save()}>
                Şifreyi değiştir
              </Button>
            }
            message={message?.text ?? null}
            messageTone={message?.error ? "danger" : "default"}
          />
        }
      />
      <Row item={ITEMS.accountSignOut}>
        <Button
          onClick={() =>
            confirm({
              title: "Çıkış yapılsın mı?",
              message: isWeb()
                ? WEB_SIGN_OUT
                : "Bu Mac'teki oturum kapanır ve Studio yerel kipte yeniden başlar.",
              confirm: "Çıkış yap",
              danger: true,
              onConfirm: async () => {
                const problem = await signOutOfMac();
                if (problem) setMessage({ text: problem, error: true });
              },
            })
          }
        >
          Çıkış yap
        </Button>
      </Row>
    </Pane>
  );
}
