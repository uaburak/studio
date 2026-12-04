// Ayarlar → Hesaplar in the web app (apps/web): the `AccountsBridge` the Mac app gets from its main
// process, built here on the cloud API's connect flow (contract social-account.ts, "Cloud connect
// flow"; apps/api routes/oauth-flows.ts). No secret and no token ever reaches this page:
//
// - The Meta / LinkedIn apps are the cloud's own (`GET /api/social-accounts/oauth/config`: the IDs,
//   and only whether the cloud holds their secrets). The web app cannot keep a secret, so it does
//   not take one: the apps are set on the cloud (or used from the Mac app with its own Keychain).
// - "Bağla": `POST …/oauth/start` with `returnTo: "web"` (step-up: the page's password dialog), then
//   this tab goes to the login page (`authorizeUrl`, https only). Meta / LinkedIn send the browser to
//   the API's callback, which finishes the exchange and answers a 303 to this origin's fixed
//   `/oauth-done?flow=…&status=…` (lib/web-oauth-return.ts). The result screen there
//   (oauth-done.tsx) reads the flow and comes back here with it (`resume`): LinkedIn is connected,
//   Meta shows the Page picker, a failure says why.
// - Other tabs of this app hear about a connect / check / disconnect over a BroadcastChannel (same
//   origin only, nothing but "changed") and read their accounts again.
import type { ApiClient, OAuthFlow, OAuthPlatform, SocialAccount } from "@studio/contract";
import type {
  AccountsBridge,
  AccountsPhase,
  AccountsState,
  MetaPageSelectionValue,
  PublishingApps,
} from "../../../shared/accounts-ipc.ts";
import { LINKEDIN_TOKEN_DAYS } from "../../../shared/accounts-ipc.ts";
import { platformName, tokenHealthLabel } from "../../../shared/token-health.ts";
import { describeError } from "../../lib/api.ts";

/** What the web app says where the Mac app takes the apps' IDs and secrets. */
export const WEB_APPS_NOTE =
  "Web'de Meta ve LinkedIn uygulamaları bulutun ayarıdır (META_APP_ID / META_APP_SECRET, LINKEDIN_CLIENT_ID / LINKEDIN_CLIENT_SECRET); gizli anahtar bu sayfaya girilmez. Mac uygulamasından kendi anahtarınla da bağlayabilirsin.";

const NO_PAGES =
  "Bu Facebook hesabının yönettiği bir Sayfa bulunamadı. Instagram hesabı bir Sayfaya bağlı olmalı ve girişte Sayfalara izin verilmeli.";

/** The channel other tabs of this origin listen on (the message says only "changed"). */
export const ACCOUNTS_CHANNEL = "studio.web.accounts.v1";

const EMPTY_APPS: PublishingApps = {
  meta: { appId: "", hasSecret: false },
  linkedIn: { clientId: "", hasSecret: false },
};

/** The cloud's app settings as the accounts views know them (a secret only as "there or not"). */
export function appsFromConfig(
  config: Awaited<ReturnType<ApiClient["socialAccounts"]["oauth"]["config"]>>,
): PublishingApps {
  return {
    meta: { appId: config.meta.appId ?? "", hasSecret: config.meta.secretConfigured },
    linkedIn: {
      clientId: config.linkedin.clientId ?? "",
      hasSecret: config.linkedin.secretConfigured,
    },
  };
}

/** Why a connect cannot start on the web (the cloud lacks the app or its secret); null: it can. */
export function connectBlocker(platform: OAuthPlatform, apps: PublishingApps): string | null {
  if (platform === "meta") {
    if (!apps.meta.appId) return "Bulutta Meta uygulaması ayarlı değil (META_APP_ID).";
    if (!apps.meta.hasSecret) {
      return "Bulutta Facebook girişi için Meta uygulamasının App Secret değeri gerekir (META_APP_SECRET).";
    }
    return null;
  }
  if (!apps.linkedIn.clientId)
    return "Bulutta LinkedIn uygulaması ayarlı değil (LINKEDIN_CLIENT_ID).";
  if (!apps.linkedIn.hasSecret) {
    return "Bulutta LinkedIn uygulamasının Client Secret değeri gerekir (LINKEDIN_CLIENT_SECRET).";
  }
  return null;
}

/** Only a real https login page is opened (the API builds it; never `javascript:` or the like). */
export function safeAuthorizeUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

/** "Bağlandı: Instagram · @x, Facebook · Y." */
export function connectedMessage(accounts: Pick<SocialAccount, "platform" | "handle">[]): string {
  return `Bağlandı: ${accounts.map((a) => `${platformName(a.platform)} · ${a.handle}`).join(", ")}.`;
}

/**
 * Where the accounts view stands for a flow read after the redirect. `existing`: the brand's
 * accounts (which Pages to tick at first); `picking` keeps the flow's id for `confirmMeta`.
 */
export function phaseForFlow(
  flow: OAuthFlow,
  existing: Pick<SocialAccount, "externalId">[] = [],
): AccountsPhase {
  switch (flow.status) {
    case "connected": {
      const first = flow.connectedAccounts[0];
      if (flow.platform === "linkedin" && first) {
        return {
          kind: "finished",
          message: `LinkedIn bağlandı: ${first.handle}. Anahtar ${LINKEDIN_TOKEN_DAYS} gün geçerli; bitmeden hatırlatılır.`,
        };
      }
      return { kind: "finished", message: connectedMessage(flow.connectedAccounts) };
    }
    case "ready": {
      if (flow.platform !== "meta") return { kind: "idle" };
      if (flow.pages.length === 0) return { kind: "failed", message: NO_PAGES };
      const connected = new Set(existing.map((a) => a.externalId).filter(Boolean));
      const single = flow.pages.length === 1;
      return {
        kind: "picking",
        brandId: flow.brandId,
        pages: flow.pages.map((page) => ({
          pageId: page.pageId,
          pageName: page.pageName,
          canPublish: page.canPublish,
          instagram: page.instagram
            ? { igUserId: page.instagram.igUserId, username: page.instagram.username }
            : null,
        })),
        missingScopes: flow.missingScopes,
        longLived: flow.longLived,
        initial: flow.pages
          .filter((page) => page.canPublish)
          .map((page) => ({
            pageId: page.pageId,
            facebook: connected.has(page.pageId) || single,
            instagram:
              page.instagram !== null && (connected.has(page.instagram.igUserId) || single),
          })),
      };
    }
    case "failed":
      return { kind: "failed", message: flow.error ?? "Giriş tamamlanamadı; yeniden deneyin." };
    case "expired":
      return { kind: "failed", message: "Giriş süresi doldu; yeniden deneyin." };
    default:
      // cancelled; pending / exchanging cannot come back here (the redirect ended them).
      return { kind: "idle" };
  }
}

export interface WebAccountsDeps {
  /** The page's API client (step-up through the password dialog, CSRF on writes). */
  api: ApiClient;
  /** Sends this tab to the login page (default `location.assign`). */
  navigate?: (url: string) => void;
  /** Other tabs of this origin (default a BroadcastChannel when the browser has one). */
  channel?: Pick<BroadcastChannel, "postMessage" | "addEventListener"> | null;
}

export interface WebAccountsBridge extends AccountsBridge {
  /** Back from `/oauth-done` with the flow read there: the picker, the result or the failure. */
  resume(flow: OAuthFlow): Promise<void>;
  /** Back from `/oauth-done` without a flow (it could not be read): the reason as a failure. */
  report(message: string): void;
}

function defaultChannel(): WebAccountsDeps["channel"] {
  try {
    return typeof BroadcastChannel === "function" ? new BroadcastChannel(ACCOUNTS_CHANNEL) : null;
  } catch {
    return null;
  }
}

export function createWebAccounts(deps: WebAccountsDeps): WebAccountsBridge {
  const { api } = deps;
  const navigate = deps.navigate ?? ((url: string) => window.location.assign(url));
  const channel = deps.channel === undefined ? defaultChannel() : deps.channel;
  let state: AccountsState = { phase: { kind: "idle" }, busyAccountIds: [], revision: 0 };
  const listeners = new Set<(s: AccountsState) => void>();
  /** The Meta flow whose Pages are being picked (the user token stays in the cloud). */
  let pick: { flowId: string; brandId: string } | null = null;

  const set = (patch: Partial<AccountsState>) => {
    state = { ...state, ...patch };
    for (const listener of listeners) listener(state);
  };
  const setPhase = (phase: AccountsPhase) => set({ phase });
  const bump = () => set({ revision: state.revision + 1 });
  const changed = () => {
    bump();
    try {
      channel?.postMessage({ kind: "changed" });
    } catch {
      // Another tab refreshes on its own next read anyway.
    }
  };
  channel?.addEventListener("message", (event: MessageEvent) => {
    if ((event.data as { kind?: unknown } | null)?.kind === "changed") bump();
  });
  const busy = (id: string, on: boolean) => {
    const ids = state.busyAccountIds.filter((x) => x !== id);
    set({ busyAccountIds: on ? [...ids, id] : ids });
  };
  /** A check / disconnect result never replaces a running connect flow (the picker). */
  const report = (phase: AccountsPhase) => {
    const kind = state.phase.kind;
    if (kind === "waiting" || kind === "picking" || kind === "connecting") return;
    setPhase(phase);
  };
  const dropPick = () => {
    const id = pick?.flowId;
    pick = null;
    if (id) void api.socialAccounts.oauth.cancel(id).catch(() => undefined);
  };

  const apps = async (): Promise<PublishingApps> => {
    try {
      return appsFromConfig(await api.socialAccounts.oauth.config());
    } catch {
      return EMPTY_APPS;
    }
  };

  const connect = async (platform: OAuthPlatform, brandId: string) => {
    dropPick();
    setPhase({ kind: "waiting", platform, brandId });
    try {
      const config = await apps();
      const blocked = connectBlocker(platform, config);
      if (blocked) {
        setPhase({ kind: "failed", message: blocked });
        return;
      }
      const clientId = platform === "meta" ? config.meta.appId : config.linkedIn.clientId;
      const started = await api.socialAccounts.oauth.start({
        platform,
        brandId,
        clientId,
        returnTo: "web",
      });
      const url = safeAuthorizeUrl(started.authorizeUrl);
      if (!url) {
        void api.socialAccounts.oauth.cancel(started.flow.id).catch(() => undefined);
        setPhase({ kind: "failed", message: "Giriş sayfasının adresi geçersiz." });
        return;
      }
      // This tab goes to the login page; it comes back on /oauth-done (lib/web-oauth-return.ts).
      navigate(url);
    } catch (error) {
      setPhase({ kind: "failed", message: describeError(error) });
    }
  };

  return {
    state: async () => state,
    onChange: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    apps,
    saveMetaApp: async () => ({ ok: false, message: WEB_APPS_NOTE }),
    saveLinkedInApp: async () => ({ ok: false, message: WEB_APPS_NOTE }),
    forgetMetaSecret: apps,
    connectMeta: (brandId) => connect("meta", brandId),
    connectLinkedIn: (brandId) => connect("linkedin", brandId),
    confirmMeta: async (selections: MetaPageSelectionValue[]) => {
      const current = pick;
      if (!current || state.phase.kind !== "picking") return;
      const picked = selections
        .filter((s) => s.facebook || s.instagram)
        .sort((a, b) => a.pageId.localeCompare(b.pageId));
      if (picked.length === 0) return;
      setPhase({ kind: "connecting", brandId: current.brandId });
      try {
        const flow = await api.socialAccounts.oauth.confirm(current.flowId, {
          selections: picked,
        });
        pick = null;
        changed();
        setPhase({ kind: "finished", message: connectedMessage(flow.connectedAccounts) });
      } catch (error) {
        // As in the Mac app: a failed pick ends the flow (the owner logs in again).
        dropPick();
        setPhase({ kind: "failed", message: describeError(error) });
      }
    },
    cancel: async () => {
      dropPick();
      setPhase({ kind: "idle" });
    },
    dismiss: async () => {
      const kind = state.phase.kind;
      if (kind === "finished" || kind === "failed") setPhase({ kind: "idle" });
    },
    check: async (account) => {
      busy(account.id, true);
      try {
        // Meta's live check needs the App Secret in the request; the web has none (the stored
        // health is read instead). LinkedIn is asked live.
        const checked = await api.socialAccounts.checkToken(account.id, {
          live: account.platform === "linkedin",
        });
        changed();
        report({ kind: "finished", message: `${checked.handle}: ${tokenHealthLabel(checked)}.` });
      } catch (error) {
        report({ kind: "failed", message: describeError(error) });
      } finally {
        busy(account.id, false);
      }
    },
    disconnect: async (accountId) => {
      busy(accountId, true);
      try {
        const account = await api.socialAccounts.disconnect(accountId);
        changed();
        report({
          kind: "finished",
          message: `${account.handle} bağlantısı kesildi; erişim anahtarı silindi.`,
        });
      } catch (error) {
        report({ kind: "failed", message: describeError(error) });
      } finally {
        busy(accountId, false);
      }
    },
    resume: async (flow) => {
      dropPick();
      let existing: SocialAccount[] = [];
      if (flow.status === "ready") {
        existing = await api.socialAccounts
          .list({ brandId: flow.brandId, limit: 100 })
          .then((list) => list.items)
          .catch(() => []);
      }
      const phase = phaseForFlow(flow, existing);
      if (phase.kind === "picking") pick = { flowId: flow.id, brandId: flow.brandId };
      if (flow.status === "connected") changed();
      setPhase(phase);
    },
    report: (message) => setPhase({ kind: "failed", message }),
  };
}
