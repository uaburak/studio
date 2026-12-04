// The web app's `/oauth-done` screen (lib/web-oauth-return.ts): where the browser lands after
// Facebook Login / LinkedIn OAuth. It reads the flow from the API (the owner who started it only;
// the address held nothing but its id and a status hint), says what happened — connected, Pages to
// pick, why it failed, which permissions were not granted — and goes back into the app: to
// Ayarlar → Hesaplar with the flow (web-accounts.ts `resume`: the Page picker, or the result).
// It never navigates to an address it was given.
import type { OAuthFlow } from "@studio/contract";
import { useEffect, useState } from "react";
import { LINKEDIN_TOKEN_DAYS } from "../../../shared/accounts-ipc.ts";
import { platformName } from "../../../shared/token-health.ts";
import { Button, cn, Spinner } from "../../components/ui/controls.tsx";
import { describeError, useApi } from "../../lib/api.ts";
import type { WebOAuthReturn } from "../../lib/web-oauth-return.ts";

/** Meta permissions in plain Turkish; `publish`: needed to publish (the rest: stats, comments). */
const SCOPES: Record<string, { label: string; publish: boolean }> = {
  pages_show_list: { label: "Sayfaları listeleme", publish: true },
  pages_read_engagement: { label: "Sayfa bilgilerini okuma", publish: true },
  pages_manage_posts: { label: "Sayfada gönderi yayınlama", publish: true },
  instagram_basic: { label: "Instagram hesabını okuma", publish: true },
  instagram_content_publish: { label: "Instagram'da yayınlama", publish: true },
  read_insights: { label: "Sayfa istatistikleri", publish: false },
  pages_read_user_content: { label: "Sayfa yorumlarını okuma", publish: false },
  pages_manage_engagement: { label: "Sayfa yorumlarını yanıtlama", publish: false },
  instagram_manage_insights: { label: "Instagram istatistikleri", publish: false },
  instagram_manage_comments: { label: "Instagram yorumlarını yönetme", publish: false },
  business_management: { label: "İşletme varlıklarına erişim", publish: false },
};

export interface MissingScope {
  scope: string;
  label: string;
  /** Without it publishing does not work (the others only stop statistics / comments). */
  publish: boolean;
}

export function missingScopes(scopes: readonly string[]): MissingScope[] {
  return scopes.map((scope) => {
    const known = SCOPES[scope];
    return { scope, label: known?.label ?? scope, publish: known?.publish ?? false };
  });
}

export interface OAuthDoneView {
  tone: "success" | "warning" | "error";
  title: string;
  lines: string[];
  missing: MissingScope[];
  /** "pick": the Pages are waiting to be picked in Hesaplar; "back": just go back. */
  action: "pick" | "back";
}

const GENERIC_FAILED = "Bağlantı tamamlanamadı; Ayarlar → Hesaplar'dan yeniden dene.";

/**
 * What the screen says. `flow`: read from the API (null while it could not be); `hint`: the
 * address's status word; `loadError`: why the flow could not be read.
 */
export function describeOAuthDone(
  flow: OAuthFlow | null,
  hint: WebOAuthReturn["status"],
  loadError: string | null = null,
): OAuthDoneView {
  if (!flow) {
    const reason = loadError ? [loadError] : [];
    if (hint === "failed") {
      return {
        tone: "error",
        title: "Bağlantı tamamlanamadı",
        lines: [...reason, GENERIC_FAILED],
        missing: [],
        action: "back",
      };
    }
    return {
      tone: "warning",
      title: "Bağlantının sonucu okunamadı",
      lines: [
        ...reason,
        "Hesaplar listesinde bağlantının durumunu görebilirsin; gerekirse yeniden bağla.",
      ],
      missing: [],
      action: "back",
    };
  }
  const missing = missingScopes(flow.missingScopes);
  const missingPublish = missing.some((m) => m.publish);
  switch (flow.status) {
    case "connected": {
      const names = flow.connectedAccounts.map((a) => `${platformName(a.platform)} · ${a.handle}`);
      return {
        tone: "success",
        title: flow.platform === "linkedin" ? "LinkedIn bağlandı" : "Hesaplar bağlandı",
        lines: [
          names.length > 0 ? `Bağlandı: ${names.join(", ")}.` : "Bağlantı tamamlandı.",
          ...(flow.platform === "linkedin"
            ? [`Erişim anahtarı ${LINKEDIN_TOKEN_DAYS} gün geçerli; bitmeden hatırlatılır.`]
            : []),
        ],
        missing,
        action: "back",
      };
    }
    case "ready": {
      if (flow.pages.length === 0) {
        return {
          tone: "error",
          title: "Sayfa bulunamadı",
          lines: [
            "Facebook girişi tamamlandı ama bu hesabın yönettiği bir Sayfa bulunamadı. Instagram hesabı bir Sayfaya bağlı olmalı ve girişte Sayfalara izin verilmeli.",
          ],
          missing,
          action: "back",
        };
      }
      const count = flow.pages.length;
      return {
        tone: missingPublish ? "warning" : "success",
        title: "Facebook girişi tamamlandı",
        lines: [
          `${count} Sayfa bulundu. Bağlanacak Sayfaları ve Instagram hesaplarını seçerek bitir.`,
          ...(missingPublish
            ? [
                "Yayın için gereken bazı izinler verilmedi; bu hesaplara yayın yapılamayabilir. Yeniden bağlarken tüm izinleri onayla.",
              ]
            : []),
        ],
        missing,
        action: "pick",
      };
    }
    case "failed":
      return {
        tone: "error",
        title: "Bağlantı tamamlanamadı",
        lines: [flow.error ?? GENERIC_FAILED],
        missing,
        action: "back",
      };
    case "expired":
      return {
        tone: "error",
        title: "Girişin süresi doldu",
        lines: ["Bağlantı zamanında tamamlanmadı; Ayarlar → Hesaplar'dan yeniden başlat."],
        missing: [],
        action: "back",
      };
    case "cancelled":
      return {
        tone: "warning",
        title: "Bağlantı iptal edildi",
        lines: ["Bu giriş yerine daha yeni bir bağlantı başlatılmış ya da vazgeçilmiş."],
        missing: [],
        action: "back",
      };
    default:
      return {
        tone: "warning",
        title: "Bağlantı sürüyor",
        lines: ["Giriş henüz sonuçlanmadı; birazdan Hesaplar listesine bak."],
        missing: [],
        action: "back",
      };
  }
}

const TONE_CLASS: Record<OAuthDoneView["tone"], string> = {
  success: "text-success",
  warning: "text-accent-text",
  error: "text-danger",
};

export function OAuthDoneScreen({
  value,
  onDone,
}: {
  value: WebOAuthReturn;
  /** Back into the app with the flow (null when it could not be read) and the shown reason. */
  onDone(flow: OAuthFlow | null, view: OAuthDoneView): void;
}) {
  const api = useApi();
  // Read once per flow, outside the query cache: signing in on this screen resets that cache
  // (features/access), and the answer must not flicker away.
  const [read, setRead] = useState<{ flow: OAuthFlow | null; error: string | null } | null>(null);
  useEffect(() => {
    let alive = true;
    setRead(null);
    const load = async (attempt: number): Promise<void> => {
      try {
        const flow = await api.socialAccounts.oauth.get(value.flowId);
        if (alive) setRead({ flow, error: null });
      } catch (error) {
        // Once more after a dropped request; a 4xx (another owner's, swept flow) is the answer.
        const status = (error as { status?: unknown } | null)?.status;
        const clientError = typeof status === "number" && status >= 400 && status < 500;
        if (attempt === 0 && !clientError) return load(1);
        if (alive) setRead({ flow: null, error: describeError(error) });
      }
    };
    void load(0);
    return () => {
      alive = false;
    };
  }, [api, value.flowId]);
  const view = read ? describeOAuthDone(read.flow, value.status, read.error) : null;
  return (
    <main
      aria-labelledby="oauth-done-title"
      className="flex h-full w-full flex-col bg-page"
      data-oauth-done=""
    >
      <div className="drag h-11 shrink-0" />
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-6">
        <div className="flex w-full max-w-[440px] flex-col items-center gap-4 text-center">
          {!view ? (
            <>
              <Spinner size={18} />
              <h1 id="oauth-done-title" className="text-heading font-semibold text-fg">
                Bağlantının sonucu okunuyor…
              </h1>
            </>
          ) : (
            <>
              <h1
                id="oauth-done-title"
                className={cn("text-[22px] leading-tight font-bold", TONE_CLASS[view.tone])}
              >
                {view.title}
              </h1>
              <div
                role={view.tone === "error" ? "alert" : "status"}
                className="flex flex-col gap-2"
              >
                {view.lines.map((line) => (
                  <p key={line} className="selectable text-body text-fg-2">
                    {line}
                  </p>
                ))}
              </div>
              {view.missing.length > 0 && (
                <section
                  aria-label="Verilmeyen izinler"
                  className="w-full rounded-[12px] border border-border px-4 py-3 text-left"
                >
                  <h2 className="pb-1.5 text-body font-semibold text-fg">Verilmeyen izinler</h2>
                  <ul className="flex flex-col gap-1">
                    {view.missing.map((m) => (
                      <li key={m.scope} className="text-footnote text-fg-2">
                        <span className="text-fg">{m.label}</span>{" "}
                        <span className={m.publish ? "text-accent-text" : "text-fg-3"}>
                          {m.publish ? "(yayın için gerekli)" : "(istatistik ve yorumlar için)"}
                        </span>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              <Button size="lg" variant="primary" onClick={() => onDone(read?.flow ?? null, view)}>
                {view.action === "pick" ? "Hesapları seç" : "Hesaplara dön"}
              </Button>
            </>
          )}
        </div>
      </div>
    </main>
  );
}
