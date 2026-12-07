// Ayarlar → Hesap on the owner's own computer (local mode): the Google account this computer is
// signed in with, so the owner's iPhone finds it and pairs without a code. Studio's roles (süper
// admin, marka admini, müşteri) stay this computer's own: the first Google sign-in makes nobody
// anything; whoever runs Studio here is already its süper admin.
import { Button } from "../../../components/ui/controls.tsx";
import {
  AccountAvatar,
  DirectoryNote,
  GOOGLE_SIGN_IN_NOTE,
  GoogleSignInButton,
  useDirectory,
} from "../../directory/google-account.tsx";
import { ITEMS } from "../catalog.ts";
import { Pane, Row, useConfirm } from "../parts.tsx";

export function GoogleAccountSection() {
  const controls = useDirectory();
  const confirm = useConfirm();
  const view = controls.view;
  const account = view?.account ?? null;
  const signedIn = view?.state === "signed_in" || view?.state === "expired";

  if (view && !view.available) {
    return (
      <Pane title="Hesap">
        <Row
          item={ITEMS.googleAccount}
          detail="Google ile giriş yalnızca verileri bu bilgisayarda tutan Studio'da kullanılır."
        />
      </Pane>
    );
  }

  return (
    <Pane title="Hesap">
      {signedIn && account && view ? (
        <>
          <Row
            item={ITEMS.googleAccount}
            title={
              <span className="flex items-center gap-3">
                <AccountAvatar view={view} />
                <span className="min-w-0">
                  <span className="block truncate">{account.name || account.email}</span>
                  <span className="block truncate text-body text-fg-2">{account.email}</span>
                </span>
              </span>
            }
            tag={view.state === "expired" ? "Oturum bitti" : "Google"}
            detail={
              view.state === "expired"
                ? undefined
                : [
                    view.computerName
                      ? `Bu bilgisayar telefonda “${view.computerName}” olarak görünür.`
                      : null,
                    view.managedTunnel
                      ? `Dışarıdan erişim: https://${view.managedTunnel}`
                      : "Dışarıdan erişim: Ayarlar → Gelişmiş'teki tünel.",
                  ]
                    .filter(Boolean)
                    .join("\n")
            }
            footer={<DirectoryNote controls={controls} />}
          >
            {view.state === "expired" && (
              <GoogleSignInButton controls={controls} label="Yeniden giriş yap" />
            )}
          </Row>
          <Row item={ITEMS.googleSignOut}>
            <Button
              disabled={controls.busy}
              onClick={() =>
                confirm({
                  title: "Google hesabından çıkılsın mı?",
                  message:
                    "Bu bilgisayar hesabın bilgisayar listesinden çıkar ve Google ile eşleşen telefonların bağlantısı kesilir. Kodla eşleşen cihazlar etkilenmez; verilerin bu bilgisayarda kalır.",
                  confirm: "Çıkış yap",
                  danger: true,
                  onConfirm: () => void controls.signOut(),
                })
              }
            >
              Çıkış yap
            </Button>
          </Row>
        </>
      ) : (
        <Row
          item={ITEMS.googleAccount}
          title="Google ile giriş yap"
          detail={GOOGLE_SIGN_IN_NOTE}
          footer={<DirectoryNote controls={controls} />}
        >
          {view && <GoogleSignInButton controls={controls} />}
        </Row>
      )}
    </Pane>
  );
}
