// Ayarlar → Gelişmiş → Bulut (shared/cloud-ipc.ts): the cloud API's address and the owner's
// sign-in. Local mode: sign in, then restart into cloud mode. Cloud mode: where the link stands,
// and sign out (this Mac's worker keys are revoked), then restart into local mode. No token ever
// reaches this page.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type { CloudView } from "../../../../shared/cloud-ipc.ts";
import { Button, Spinner, TextField } from "../../../components/ui/controls.tsx";
import { bridge } from "../../../lib/bridge.ts";
import { isWeb } from "../../../lib/platform.ts";
import { useHost } from "../../../state/studio.tsx";
import { openCloudLogin } from "../../cloud/store.ts";
import { ITEMS } from "../catalog.ts";
import { FormFooter, Row, Subheader, useConfirm } from "../parts.tsx";

const cloudKey = ["cloud-view"] as const;

const STATE_TEXT = {
  connecting: "Bağlanıyor…",
  connected: "Bağlı",
  unreachable: "Bulut sunucusuna ulaşılamıyor",
  auth_required: "Oturum gerekli: yeniden giriş yap",
} as const;

/** The row's description for a view (pure; tested). `web`: the web app (lib/platform.ts). */
export function cloudDetail(view: CloudView | null | undefined, web = false): string {
  if (!view) return ITEMS.cloud.detail;
  if (view.mode === "cloud") {
    const state = view.state ? STATE_TEXT[view.state] : "";
    return [
      `Bulut kipi · ${state}`,
      `${view.url}${view.email ? ` · ${view.email}` : ""}`,
      view.state !== "connected" && view.detail ? view.detail : null,
      web
        ? "Çıkış yapınca bu tarayıcıdaki oturum kapanır."
        : "Çıkış yapınca bu Mac'in worker anahtarları iptal edilir ve Studio yerel kipte yeniden başlar.",
    ]
      .filter(Boolean)
      .join("\n");
  }
  if (view.signedIn) {
    return `Giriş yapıldı (${view.email || "sahip"} · ${view.url}). Studio yeniden başlayınca bulut kipinde açılır.`;
  }
  return `${ITEMS.cloud.detail}\nŞu an yerel kip: sunucu bu Mac'te çalışıyor.`;
}

export function CloudRows() {
  const cloud = bridge().cloud;
  const host = useHost();
  const confirm = useConfirm();
  const queryClient = useQueryClient();
  const view = useQuery({
    queryKey: [...cloudKey, host?.cloud?.state ?? null],
    queryFn: () => cloud?.view() ?? Promise.resolve(null),
    enabled: cloud !== undefined,
  });
  const data = view.data;
  const [url, setUrl] = useState("");
  const [email, setEmail] = useState("");
  const password = useRef<HTMLInputElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  useEffect(() => {
    if (data?.url) setUrl((u) => u || data.url);
    if (data?.email) setEmail((e) => e || data.email);
  }, [data?.url, data?.email]);
  if (!cloud) return null;

  const refresh = () => queryClient.invalidateQueries({ queryKey: cloudKey });

  // Packaged: the app quits and comes back. Dev (`pnpm dev`): it cannot, and says so here.
  const restart = async () => {
    const result = await cloud.relaunch();
    if (result && !result.ok) setMessage({ text: result.message, error: true });
  };

  const relaunch = (title: string, text: string) =>
    confirm({
      title,
      message: text,
      confirm: "Yeniden başlat",
      onConfirm: () => void restart(),
    });

  const login = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const result = await cloud.login({
        url: url.trim(),
        identifier: email.trim(),
        password: password.current?.value ?? "",
      });
      setMessage({ text: result.message, error: !result.ok });
      if (!result.ok) return;
      if (password.current) password.current.value = "";
      await refresh();
      relaunch(
        "Studio bulut kipinde yeniden başlasın mı?",
        "Giriş yapıldı. Bulut kipinde bu Mac'teki sunucu, yerel ağ erişimi, iPhone eşleştirme ve tünel çalışmaz; veriler buluttan gelir, yalnızca worker bu Mac'te çalışır. Şimdi değilse Studio bir sonraki açılışta bulut kipinde açılır.",
      );
    } finally {
      setBusy(false);
    }
  };

  const logout = () =>
    confirm({
      title: "Buluttan çıkış yapılsın mı?",
      message: isWeb()
        ? "Bu tarayıcıdaki oturum kapanır; sayfa giriş ekranına döner."
        : "Bu Mac'in worker anahtarları iptal edilir ve oturum kapanır. Studio ardından yerel kipte yeniden başlar (bu Mac'teki eski veriler kullanılır).",
      confirm: "Çıkış yap",
      danger: true,
      onConfirm: async () => {
        setBusy(true);
        try {
          const result = await cloud.logout();
          setMessage({ text: result.message, error: !result.ok });
          await refresh();
          if (data?.mode === "cloud") await restart();
        } finally {
          setBusy(false);
        }
      },
    });

  const cloudMode = data?.mode === "cloud";
  const pending = !cloudMode && data?.signedIn === true;
  return (
    <>
      <Subheader title="Bulut" ids={[ITEMS.cloud.id]} />
      <Row
        item={ITEMS.cloud}
        detail={cloudDetail(data, isWeb())}
        detailTone={
          cloudMode && data?.state !== "connected" && data?.state !== "connecting"
            ? "accent"
            : "default"
        }
        footer={
          cloudMode || pending ? (
            <FormFooter
              fields={null}
              buttons={
                <>
                  {pending && (
                    <Button variant="primary" disabled={busy} onClick={() => void restart()}>
                      Yeniden başlat
                    </Button>
                  )}
                  <Button disabled={busy} onClick={logout}>
                    Çıkış yap
                  </Button>
                </>
              }
              message={message?.text ?? null}
              messageTone={message?.error ? "danger" : "default"}
            />
          ) : (
            <FormFooter
              fields={
                <>
                  <TextField
                    aria-label="Bulut adresi"
                    placeholder="Bulut adresi (ör. https://studio.ornek.com)"
                    value={url}
                    onChange={(e) => setUrl(e.target.value)}
                  />
                  <TextField
                    aria-label="Kullanıcı adı"
                    type="text"
                    autoComplete="username"
                    autoCapitalize="none"
                    spellCheck={false}
                    placeholder="Kullanıcı adı (ya da e-posta)"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                  />
                  <TextField
                    ref={password}
                    aria-label="Parola"
                    type="password"
                    autoComplete="current-password"
                    placeholder="Parola"
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void login();
                    }}
                  />
                </>
              }
              buttons={
                <>
                  <Button
                    disabled={busy || !url.trim() || !email.trim()}
                    icon={busy ? <Spinner size={12} /> : undefined}
                    onClick={() => void login()}
                  >
                    Giriş yap
                  </Button>
                  {/* The full sign-in screen: also "Davet kodum var" (an invited account). */}
                  <Button variant="ghost" disabled={busy} onClick={openCloudLogin}>
                    Davet kodum var
                  </Button>
                </>
              }
              message={message?.text ?? null}
              messageTone={message?.error ? "danger" : "default"}
            />
          )
        }
      />
    </>
  );
}
