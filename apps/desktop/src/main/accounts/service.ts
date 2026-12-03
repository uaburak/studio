// Connecting social accounts with the owner's own Meta / LinkedIn apps (the AppKit app's
// AccountsModel), in the main process:
//
// - Meta: Facebook Login in the system browser → loopback redirect on :8793 → the API exchanges
//   the code (long-lived with the App Secret) and lists the Pages → the owner picks Pages and
//   Instagram accounts → the API vaults the Page tokens. The user token stays in this process.
// - LinkedIn: OAuth in the browser → the API exchanges the code, reads the member and vaults the
//   60-day token.
// - Check (token health, live when the platform can be asked) and disconnect.
//
// Cloud mode (`cloudFlow`): the browser comes back to the cloud API, not to :8793 (contract
// social-account.ts, "Cloud connect flow"). The API keeps the state, exchanges the code and holds
// the Meta user token; this process starts the flow with the App / Client Secret from the Keychain,
// opens the login page, follows the flow until the redirect came, and sends the Page pick. No
// token reaches this process either.
import type { OAuthFlow, OAuthPlatform } from "@studio/contract";
import type {
  AccountsPhase,
  AccountsState,
  MetaPageSelectionValue,
  PublishingApps,
  SaveResult,
} from "../../shared/accounts-ipc.ts";
import { LINKEDIN_TOKEN_DAYS } from "../../shared/accounts-ipc.ts";
import { platformName, tokenHealthLabel } from "../../shared/token-health.ts";
import type { AccountsApi } from "./api.ts";
import { type AppIds, validateClientId, validateMetaAppId } from "./apps-store.ts";
import { LoopbackError } from "./loopback.ts";
import {
  LINKEDIN_CALLBACK_PATH,
  LINKEDIN_REDIRECT_URI,
  linkedInAuthorizeUrl,
  META_CALLBACK_PATH,
  META_REDIRECT_URI,
  metaAuthorizeUrl,
  newState,
  parseLinkedInCallback,
  parseMetaCallback,
} from "./oauth.ts";
import type { SecretStore } from "./secrets.ts";

export interface AccountsServiceDeps {
  api: AccountsApi;
  secrets: SecretStore;
  ids: { get(): Promise<AppIds>; set(patch: Partial<AppIds>): Promise<AppIds> };
  openExternal(url: string): void | Promise<void>;
  /** Listens on the loopback port, calls `onReady` once listening, resolves with the redirect. */
  waitForCallback(
    path: string,
    options: { signal: AbortSignal; onReady: () => void },
  ): Promise<URL>;
  newState?: () => string;
  /** Cloud mode: the login redirect returns to the cloud API (no loopback listener). */
  cloudFlow?: boolean;
  /** Cloud mode: how often the flow is looked at while the browser is open (default 2 s). */
  followEveryMs?: number;
  /** Cloud mode: how long a login may stay unfinished in the browser (default 5 min). */
  followForMs?: number;
}

interface Exchange {
  brandId: string;
  userAccessToken: string;
  expiresAt: string | null;
  longLived: boolean;
}

/** Cloud mode: the flow whose Pages are being picked (the user token stays in the cloud). */
interface CloudPick {
  flowId: string;
  brandId: string;
  longLived: boolean;
}

/** The flow left `pending` / `exchanging`: the redirect came (or the flow ended). */
const FOLLOWING = new Set<OAuthFlow["status"]>(["pending", "exchanging"]);

function abortError(): Error {
  const error = new Error("cancelled");
  error.name = "AbortError";
  return error;
}

/** Waits `ms`, or rejects as soon as `signal` aborts. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(abortError());
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function isCancel(error: unknown): boolean {
  return (
    (error instanceof LoopbackError && error.reason === "cancelled") ||
    (error instanceof Error && error.name === "AbortError")
  );
}

const BUSY_PHASES = new Set<AccountsPhase["kind"]>([
  "waiting",
  "exchanging",
  "picking",
  "connecting",
]);

export class AccountsService {
  private value: AccountsState = { phase: { kind: "idle" }, busyAccountIds: [], revision: 0 };
  private listeners = new Set<(state: AccountsState) => void>();
  private flow: AbortController | null = null;
  private exchange: Exchange | null = null;
  /** Cloud mode: the flow being followed or picked from (cancelled with the flow). */
  private cloudFlowId: string | null = null;
  private cloudPick: CloudPick | null = null;

  constructor(private readonly deps: AccountsServiceDeps) {}

  // --- state -----------------------------------------------------------------------------------

  state(): AccountsState {
    return this.value;
  }

  onChange(listener: (state: AccountsState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private set(patch: Partial<AccountsState>): void {
    this.value = { ...this.value, ...patch };
    for (const listener of this.listeners) listener(this.value);
  }

  private setPhase(phase: AccountsPhase): void {
    this.set({ phase });
  }

  private changed(): void {
    this.set({ revision: this.value.revision + 1 });
  }

  /** A check / disconnect result never replaces a running connect flow (the picker). */
  private report(phase: AccountsPhase): void {
    if (BUSY_PHASES.has(this.value.phase.kind)) return;
    this.setPhase(phase);
  }

  private busy(id: string, on: boolean): void {
    const ids = this.value.busyAccountIds.filter((x) => x !== id);
    this.set({ busyAccountIds: on ? [...ids, id] : ids });
  }

  // --- app credentials ---------------------------------------------------------------------------

  async apps(): Promise<PublishingApps> {
    const ids = await this.deps.ids.get();
    const [metaSecret, linkedInSecret] = await Promise.all([
      this.deps.secrets.has("meta-app-secret"),
      this.deps.secrets.has("linkedin-client-secret"),
    ]);
    return {
      meta: { appId: ids.metaAppId, hasSecret: metaSecret },
      linkedIn: { clientId: ids.linkedInClientId, hasSecret: linkedInSecret },
    };
  }

  async saveMetaApp(input: {
    appId: string;
    secret?: string;
  }): Promise<SaveResult<PublishingApps>> {
    try {
      const appId = validateMetaAppId(input.appId);
      const secret = input.secret?.trim();
      if (secret) await this.deps.secrets.save("meta-app-secret", secret);
      await this.deps.ids.set({ metaAppId: appId });
      this.changed();
      return { ok: true, value: await this.apps() };
    } catch (error) {
      return { ok: false, message: describeError(error) };
    }
  }

  async saveLinkedInApp(input: {
    clientId: string;
    secret?: string;
  }): Promise<SaveResult<PublishingApps>> {
    try {
      const clientId = validateClientId(input.clientId);
      const secret = input.secret?.trim();
      if (secret) await this.deps.secrets.save("linkedin-client-secret", secret);
      await this.deps.ids.set({ linkedInClientId: clientId });
      this.changed();
      return { ok: true, value: await this.apps() };
    } catch (error) {
      return { ok: false, message: describeError(error) };
    }
  }

  async forgetMetaSecret(): Promise<PublishingApps> {
    await this.deps.secrets.delete("meta-app-secret");
    this.changed();
    return this.apps();
  }

  async forgetLinkedInSecret(): Promise<PublishingApps> {
    await this.deps.secrets.delete("linkedin-client-secret");
    this.changed();
    return this.apps();
  }

  /** Notifies listeners after on-disk credentials/accounts are replaced (e.g. backup restore). */
  reload(): void {
    this.changed();
  }

  // --- flows -------------------------------------------------------------------------------------

  cancel(): void {
    this.flow?.abort();
    this.flow = null;
    this.exchange = null;
    this.forgetCloudFlow();
    this.setPhase({ kind: "idle" });
  }

  /** Cloud mode: tell the API to drop the flow (wipes what it holds); never fails. */
  private forgetCloudFlow(): void {
    const id = this.cloudFlowId;
    this.cloudFlowId = null;
    this.cloudPick = null;
    if (id) void this.deps.api.cancelOAuth?.(id).catch(() => undefined);
  }

  dismiss(): void {
    const kind = this.value.phase.kind;
    if (kind === "finished" || kind === "failed") this.setPhase({ kind: "idle" });
  }

  private beginFlow(): AbortController {
    this.flow?.abort();
    this.exchange = null;
    this.forgetCloudFlow();
    const controller = new AbortController();
    this.flow = controller;
    return controller;
  }

  /**
   * Cloud mode: start the flow on the API, open its login page and follow it until the redirect
   * came back to the API (or the flow ended). Polls only while the browser is open.
   */
  private async followCloudLogin(
    platform: OAuthPlatform,
    brandId: string,
    clientId: string,
    clientSecret: string,
    signal: AbortSignal,
  ): Promise<OAuthFlow> {
    const api = this.deps.api;
    if (!api.startOAuth || !api.oauthFlow) {
      throw new Error("Bu Studio sürümü bulutta hesap bağlamayı desteklemiyor.");
    }
    const started = await api.startOAuth({ platform, brandId, clientId, clientSecret });
    if (signal.aborted) throw abortError();
    this.cloudFlowId = started.flow.id;
    await this.deps.openExternal(started.authorizeUrl);
    let flow = started.flow;
    let misses = 0;
    // Like the loopback listener: a login not finished in the browser within 5 minutes ends
    // (and with it the requests; the API would end the flow itself after OAUTH_FLOW_TTL_MS).
    const deadline = Date.now() + (this.deps.followForMs ?? 5 * 60_000);
    while (FOLLOWING.has(flow.status)) {
      if (Date.now() > deadline) {
        this.forgetCloudFlow();
        throw new Error("Tarayıcıdaki giriş 5 dakika içinde tamamlanmadı.");
      }
      await pause(this.deps.followEveryMs ?? 2_000, signal);
      try {
        flow = await api.oauthFlow(started.flow.id);
        misses = 0;
      } catch (error) {
        // A dropped request or two (Wi-Fi) does not end the login; a lasting failure does.
        if (++misses >= 3) throw error;
      }
    }
    return flow;
  }

  /** Cloud mode: a flow that ended without the expected result, as a phase. */
  private endedPhase(flow: OAuthFlow): AccountsPhase {
    if (flow.status === "cancelled") return { kind: "idle" };
    if (flow.status === "expired") {
      return { kind: "failed", message: "Giriş süresi doldu; yeniden deneyin." };
    }
    return {
      kind: "failed",
      message: flow.error ?? "Giriş tamamlanamadı; yeniden deneyin.",
    };
  }

  /** Cloud mode's Meta connect: the redirect goes to the API, which lists the Pages. */
  private async runCloudMetaConnect(brandId: string, metaAppId: string): Promise<void> {
    const secret = await this.deps.secrets.load("meta-app-secret");
    if (!secret) {
      this.setPhase({
        kind: "failed",
        message:
          "Bulut kipinde Facebook girişi için Meta uygulamasının App Secret değeri gerekir (Uygulamalar sekmesi).",
      });
      return;
    }
    const controller = this.beginFlow();
    const { signal } = controller;
    try {
      this.setPhase({ kind: "waiting", platform: "meta", brandId });
      const flow = await this.followCloudLogin("meta", brandId, metaAppId, secret, signal);
      if (signal.aborted) return;
      if (flow.status !== "ready") {
        this.cloudFlowId = null;
        this.setPhase(this.endedPhase(flow));
        return;
      }
      if (flow.pages.length === 0) {
        this.forgetCloudFlow();
        this.setPhase({
          kind: "failed",
          message:
            "Bu Facebook hesabının yönettiği bir Sayfa bulunamadı. Instagram hesabı bir Sayfaya bağlı olmalı ve girişte Sayfalara izin verilmeli.",
        });
        return;
      }
      const existing = await this.deps.api.listAccounts(brandId).catch(() => []);
      const connected = new Set(existing.map((a) => a.externalId).filter(Boolean));
      const single = flow.pages.length === 1;
      this.cloudPick = { flowId: flow.id, brandId, longLived: flow.longLived };
      this.setPhase({
        kind: "picking",
        brandId,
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
      });
    } catch (error) {
      if (signal.aborted || isCancel(error)) {
        if (this.flow === controller) this.setPhase({ kind: "idle" });
        return;
      }
      this.forgetCloudFlow();
      this.setPhase({ kind: "failed", message: describeError(error) });
    } finally {
      if (this.flow === controller && this.value.phase.kind !== "picking") this.flow = null;
    }
  }

  /** Cloud mode's Meta pick: the API connects with the user token it holds. */
  private async confirmCloudMeta(pick: CloudPick, picked: MetaPageSelectionValue[]): Promise<void> {
    this.setPhase({ kind: "connecting", brandId: pick.brandId });
    try {
      if (!this.deps.api.confirmOAuth) throw new Error("Bulutta Sayfa seçimi gönderilemedi.");
      const flow = await this.deps.api.confirmOAuth(pick.flowId, { selections: picked });
      this.cloudPick = null;
      this.cloudFlowId = null;
      this.flow = null;
      this.changed();
      const names = flow.connectedAccounts.map((a) => `${platformName(a.platform)} · ${a.handle}`);
      this.setPhase({ kind: "finished", message: `Bağlandı: ${names.join(", ")}.` });
    } catch (error) {
      // As in the Mac's own flow, a failed pick ends the flow (the owner logs in again); the API
      // drops what it held.
      this.forgetCloudFlow();
      this.flow = null;
      this.setPhase({ kind: "failed", message: describeError(error) });
    }
  }

  /** Cloud mode's LinkedIn connect: the API connects the account at the redirect. */
  private async runCloudLinkedInConnect(
    brandId: string,
    clientId: string,
    secret: string,
  ): Promise<void> {
    const controller = this.beginFlow();
    const { signal } = controller;
    try {
      this.setPhase({ kind: "waiting", platform: "linkedin", brandId });
      const flow = await this.followCloudLogin("linkedin", brandId, clientId, secret, signal);
      if (signal.aborted) return;
      this.cloudFlowId = null;
      const account = flow.connectedAccounts[0];
      if (flow.status !== "connected" || !account) {
        this.setPhase(this.endedPhase(flow));
        return;
      }
      this.changed();
      this.setPhase({
        kind: "finished",
        message: `LinkedIn bağlandı: ${account.handle}. Anahtar ${LINKEDIN_TOKEN_DAYS} gün geçerli; bitmeden hatırlatılır.`,
      });
    } catch (error) {
      if (signal.aborted || isCancel(error)) {
        if (this.flow === controller) this.setPhase({ kind: "idle" });
        return;
      }
      this.forgetCloudFlow();
      this.setPhase({ kind: "failed", message: describeError(error) });
    } finally {
      if (this.flow === controller) this.flow = null;
    }
  }

  private browserLogin(path: string, url: string, signal: AbortSignal): Promise<URL> {
    return this.deps.waitForCallback(path, {
      signal,
      onReady: () => void this.deps.openExternal(url),
    });
  }

  /** Facebook Login → Pages to pick (phase `picking`). */
  async runMetaConnect(brandId: string): Promise<void> {
    const { metaAppId } = await this.deps.ids.get();
    if (!metaAppId) {
      this.setPhase({
        kind: "failed",
        message: "Önce Meta uygulamasının Kimliğini girin (Uygulamalar sekmesi).",
      });
      return;
    }
    if (this.deps.cloudFlow) {
      await this.runCloudMetaConnect(brandId, metaAppId);
      return;
    }
    const controller = this.beginFlow();
    const { signal } = controller;
    try {
      const secret = await this.deps.secrets.load("meta-app-secret");
      const state = (this.deps.newState ?? newState)();
      this.setPhase({ kind: "waiting", platform: "meta", brandId });
      const callback = await this.browserLogin(
        META_CALLBACK_PATH,
        metaAuthorizeUrl(metaAppId, state, secret !== null),
        signal,
      );
      const parsed = parseMetaCallback(callback, state);
      if (signal.aborted) return;
      this.setPhase({ kind: "exchanging", brandId });
      const result = await this.deps.api.exchangeMeta({
        appId: metaAppId,
        ...(secret ? { appSecret: secret } : {}),
        ...("code" in parsed
          ? { code: parsed.code, redirectUri: META_REDIRECT_URI }
          : { accessToken: parsed.accessToken }),
      });
      if (signal.aborted) return;
      if (result.pages.length === 0) {
        this.setPhase({
          kind: "failed",
          message:
            "Bu Facebook hesabının yönettiği bir Sayfa bulunamadı. Instagram hesabı bir Sayfaya bağlı olmalı ve girişte Sayfalara izin verilmeli.",
        });
        return;
      }
      const existing = await this.deps.api.listAccounts(brandId).catch(() => []);
      const connected = new Set(existing.map((a) => a.externalId).filter(Boolean));
      const single = result.pages.length === 1;
      const initial: MetaPageSelectionValue[] = result.pages
        .filter((page) => page.canPublish)
        .map((page) => ({
          pageId: page.pageId,
          facebook: connected.has(page.pageId) || single,
          instagram: page.instagram !== null && (connected.has(page.instagram.igUserId) || single),
        }));
      this.exchange = {
        brandId,
        userAccessToken: result.userAccessToken,
        expiresAt: result.expiresAt,
        longLived: result.longLived,
      };
      this.setPhase({
        kind: "picking",
        brandId,
        // Page tokens never leave this process.
        pages: result.pages.map((page) => ({
          pageId: page.pageId,
          pageName: page.pageName,
          canPublish: page.canPublish,
          instagram: page.instagram
            ? { igUserId: page.instagram.igUserId, username: page.instagram.username }
            : null,
        })),
        missingScopes: result.missingScopes,
        longLived: result.longLived,
        initial,
      });
    } catch (error) {
      if (signal.aborted || isCancel(error)) {
        if (this.flow === controller) this.setPhase({ kind: "idle" });
        return;
      }
      this.setPhase({ kind: "failed", message: describeError(error) });
    } finally {
      if (this.flow === controller && this.value.phase.kind !== "picking") this.flow = null;
    }
  }

  /** Vault the picked Pages / Instagram accounts for the brand. */
  async confirmMeta(selections: MetaPageSelectionValue[]): Promise<void> {
    const exchange = this.exchange;
    const cloudPick = this.cloudPick;
    if ((!exchange && !cloudPick) || this.value.phase.kind !== "picking") return;
    const picked = selections
      .filter((s) => s.facebook || s.instagram)
      .sort((a, b) => a.pageId.localeCompare(b.pageId));
    if (picked.length === 0) return;
    if (cloudPick) {
      await this.confirmCloudMeta(cloudPick, picked);
      return;
    }
    if (!exchange) return;
    this.setPhase({ kind: "connecting", brandId: exchange.brandId });
    try {
      const result = await this.deps.api.discoverMeta({
        brandId: exchange.brandId,
        userAccessToken: exchange.userAccessToken,
        autoConnect: true,
        selections: picked,
        userTokenExpiresAt: exchange.expiresAt,
      });
      this.exchange = null;
      this.flow = null;
      this.changed();
      if (result.connectedAccounts.length === 0) {
        this.setPhase({
          kind: "failed",
          message:
            "Seçilen hesaplar bağlanamadı: başka bir markaya bağlı ya da Sayfada yayın yetkiniz yok.",
        });
        return;
      }
      const names = result.connectedAccounts.map(
        (a) => `${platformName(a.platform)} · ${a.handle}`,
      );
      this.setPhase({
        kind: "finished",
        message:
          `Bağlandı: ${names.join(", ")}.` +
          (exchange.longLived
            ? ""
            : " App Secret girilmediği için anahtar yaklaşık bir saat geçerli; uzun ömürlü bağlantı için App Secret ekleyin."),
      });
    } catch (error) {
      this.exchange = null;
      this.flow = null;
      this.setPhase({ kind: "failed", message: describeError(error) });
    }
  }

  async runLinkedInConnect(brandId: string): Promise<void> {
    const { linkedInClientId } = await this.deps.ids.get();
    const secret = linkedInClientId ? await this.deps.secrets.load("linkedin-client-secret") : null;
    if (!linkedInClientId || !secret) {
      this.setPhase({
        kind: "failed",
        message:
          "Önce LinkedIn uygulamasının Client ID ve Client Secret değerlerini girin (Uygulamalar sekmesi).",
      });
      return;
    }
    if (this.deps.cloudFlow) {
      await this.runCloudLinkedInConnect(brandId, linkedInClientId, secret);
      return;
    }
    const controller = this.beginFlow();
    const { signal } = controller;
    try {
      const state = (this.deps.newState ?? newState)();
      this.setPhase({ kind: "waiting", platform: "linkedin", brandId });
      const callback = await this.browserLogin(
        LINKEDIN_CALLBACK_PATH,
        linkedInAuthorizeUrl(linkedInClientId, state),
        signal,
      );
      const code = parseLinkedInCallback(callback, state);
      if (signal.aborted) return;
      this.setPhase({ kind: "connecting", brandId });
      const account = await this.deps.api.linkedInOAuth({
        brandId,
        clientId: linkedInClientId,
        clientSecret: secret,
        code,
        redirectUri: LINKEDIN_REDIRECT_URI,
      });
      this.changed();
      this.setPhase({
        kind: "finished",
        message: `LinkedIn bağlandı: ${account.handle}. Anahtar ${LINKEDIN_TOKEN_DAYS} gün geçerli; bitmeden hatırlatılır.`,
      });
    } catch (error) {
      if (signal.aborted || isCancel(error)) {
        if (this.flow === controller) this.setPhase({ kind: "idle" });
        return;
      }
      this.setPhase({ kind: "failed", message: describeError(error) });
    } finally {
      if (this.flow === controller) this.flow = null;
    }
  }

  // --- check / disconnect ------------------------------------------------------------------------

  /** Token health; live when the platform can be asked (Meta needs the App Secret). */
  async check(account: { id: string; platform: string }): Promise<void> {
    this.busy(account.id, true);
    try {
      let input: { live: boolean; appId?: string; appSecret?: string } = { live: true };
      if (account.platform !== "linkedin") {
        const secret = await this.deps.secrets.load("meta-app-secret");
        const { metaAppId } = await this.deps.ids.get();
        input =
          secret && metaAppId
            ? { live: true, appId: metaAppId, appSecret: secret }
            : { live: false };
      }
      const checked = await this.deps.api.checkAccount(account.id, input);
      this.changed();
      this.report({
        kind: "finished",
        message: `${checked.handle}: ${tokenHealthLabel(checked)}.`,
      });
    } catch (error) {
      this.report({ kind: "failed", message: describeError(error) });
    } finally {
      this.busy(account.id, false);
    }
  }

  async disconnect(accountId: string): Promise<void> {
    this.busy(accountId, true);
    try {
      const account = await this.deps.api.disconnectAccount(accountId);
      this.changed();
      this.report({
        kind: "finished",
        message: `${account.handle} bağlantısı kesildi; erişim anahtarı silindi.`,
      });
    } catch (error) {
      this.report({ kind: "failed", message: describeError(error) });
    } finally {
      this.busy(accountId, false);
    }
  }
}
