// The web app's connect flow (apps/web): the `/oauth-done` address (lib/web-oauth-return.ts), the
// accounts bridge on the cloud API (features/accounts/web-accounts.ts) and what the result screen
// says (features/accounts/oauth-done.tsx). The screen in the whole app: web-app.test.tsx.
import type { ApiClient, OAuthFlow, SocialAccount } from "@studio/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  describeOAuthDone,
  missingScopes,
} from "../../src/renderer/features/accounts/oauth-done.tsx";
import {
  connectBlocker,
  createWebAccounts,
  phaseForFlow,
  safeAuthorizeUrl,
} from "../../src/renderer/features/accounts/web-accounts.ts";
import {
  clearOAuthReturn,
  currentOAuthReturn,
  parseOAuthReturn,
  resetOAuthReturnForTests,
} from "../../src/renderer/lib/web-oauth-return.ts";
import type { AccountsState } from "../../src/shared/accounts-ipc.ts";

const FLOW_ID = "0193a5b2-7c1d-7e2f-8a3b-4c5d6e7f8a9b";
const T = "2026-12-04T10:00:00.000Z";

function flow(patch: Partial<OAuthFlow> = {}): OAuthFlow {
  return {
    id: FLOW_ID,
    platform: "meta",
    brandId: "b1",
    status: "ready",
    expiresAt: T,
    pages: [],
    missingScopes: [],
    longLived: true,
    connectedAccounts: [],
    error: null,
    ...patch,
  };
}

const PAGE = {
  pageId: "p1",
  pageName: "Gituar",
  canPublish: true,
  tasks: ["CREATE_CONTENT"],
  instagram: { igUserId: "ig1", username: "gituar" },
} as unknown as OAuthFlow["pages"][number];

function account(patch: Partial<SocialAccount>): SocialAccount {
  return {
    id: "a1",
    platform: "instagram",
    handle: "@gituar",
    externalId: "ig1",
    ...patch,
  } as SocialAccount;
}

afterEach(() => {
  resetOAuthReturnForTests();
  window.history.replaceState(null, "", "/");
});

describe("/oauth-done: the address", () => {
  it("reads only the flow's id and a known status word", () => {
    expect(parseOAuthReturn("/oauth-done", `?flow=${FLOW_ID}&status=ready`)).toEqual({
      flowId: FLOW_ID,
      status: "ready",
    });
    expect(parseOAuthReturn("/oauth-done/", `?flow=${FLOW_ID}&status=connected`)?.status).toBe(
      "connected",
    );
    // An unknown status is only a missing hint; the flow is still read from the API.
    expect(parseOAuthReturn("/oauth-done", `?flow=${FLOW_ID}&status=paused`)?.status).toBeNull();
  });

  it("ignores other paths and anything that is not a flow id (no URL is ever taken from it)", () => {
    expect(parseOAuthReturn("/", `?flow=${FLOW_ID}`)).toBeNull();
    expect(parseOAuthReturn("/oauth-done/x", `?flow=${FLOW_ID}`)).toBeNull();
    expect(parseOAuthReturn("/oauth-done", "?status=connected")).toBeNull();
    expect(parseOAuthReturn("/oauth-done", "?flow=https://evil.example/x")).toBeNull();
    expect(parseOAuthReturn("/oauth-done", "?flow=..%2F..%2Fapi")).toBeNull();
    expect(parseOAuthReturn("/oauth-done", `?flow=${"a".repeat(65)}`)).toBeNull();
  });

  it("is taken out of the address bar at once and kept until the screen is left", () => {
    window.history.replaceState(null, "", `/oauth-done?flow=${FLOW_ID}&status=failed&next=//evil`);
    expect(currentOAuthReturn()).toEqual({ flowId: FLOW_ID, status: "failed" });
    expect(window.location.pathname).toBe("/");
    expect(window.location.search).toBe("");
    // Read again (React may run an initializer twice): the same value.
    expect(currentOAuthReturn()?.flowId).toBe(FLOW_ID);
    clearOAuthReturn();
    expect(currentOAuthReturn()).toBeNull();
  });

  it("a malformed /oauth-done is cleaned up too and gives nothing", () => {
    window.history.replaceState(null, "", "/oauth-done?code=abc&state=xyz");
    expect(currentOAuthReturn()).toBeNull();
    expect(window.location.search).toBe("");
  });
});

/** A cloud API with only the connect routes the bridge uses. */
function fakeApi(config = { metaSecret: true, linkedInSecret: true }) {
  const oauth = {
    config: vi.fn(async () => ({
      meta: { appId: "1688", secretConfigured: config.metaSecret },
      linkedin: { clientId: "li-1", secretConfigured: config.linkedInSecret },
    })),
    start: vi.fn(async (input: { platform: string }) => ({
      flow: flow({ status: "pending", platform: input.platform as OAuthFlow["platform"] }),
      authorizeUrl: "https://www.facebook.com/v23.0/dialog/oauth?client_id=1688&state=s",
      redirectUri: "https://app.burakkoc.net/api/oauth/meta/callback",
    })),
    get: vi.fn(async () => flow()),
    confirm: vi.fn(async () =>
      flow({
        status: "connected",
        connectedAccounts: [
          account({ platform: "facebook", handle: "Gituar" }),
          account({ platform: "instagram", handle: "@gituar" }),
        ],
      }),
    ),
    cancel: vi.fn(async () => flow({ status: "cancelled" })),
  };
  const socialAccounts = {
    oauth,
    list: vi.fn(async () => ({ items: [account({ externalId: "ig1" })], nextCursor: null })),
    checkToken: vi.fn(async () => account({})),
    disconnect: vi.fn(async () => account({ handle: "@gituar" })),
  };
  return { api: { socialAccounts } as unknown as ApiClient, oauth, socialAccounts };
}

function setup(config?: { metaSecret: boolean; linkedInSecret: boolean }) {
  const fake = fakeApi(config);
  const navigate = vi.fn();
  const posted: unknown[] = [];
  let onMessage: ((event: MessageEvent) => void) | null = null;
  const channel = {
    postMessage: (message: unknown) => posted.push(message),
    addEventListener: (_type: string, listener: (event: MessageEvent) => void) => {
      onMessage = listener;
    },
  } as unknown as BroadcastChannel;
  const bridge = createWebAccounts({ api: fake.api, navigate, channel });
  const states: AccountsState[] = [];
  bridge.onChange((s) => states.push(s));
  return {
    ...fake,
    bridge,
    navigate,
    posted,
    states,
    message: (data: unknown) => onMessage?.({ data } as MessageEvent),
  };
}

describe("web accounts: connecting on the cloud API", () => {
  it("starts the flow with returnTo web and the cloud's app ID, then this tab goes to the login", async () => {
    const t = setup();
    await t.bridge.connectMeta("b1");
    expect(t.oauth.start).toHaveBeenCalledWith({
      platform: "meta",
      brandId: "b1",
      clientId: "1688",
      returnTo: "web",
    });
    // No secret is ever sent from the page.
    expect(JSON.stringify(t.oauth.start.mock.calls)).not.toMatch(/secret/i);
    expect(t.navigate).toHaveBeenCalledWith(
      "https://www.facebook.com/v23.0/dialog/oauth?client_id=1688&state=s",
    );
    expect((await t.bridge.state()).phase).toEqual({
      kind: "waiting",
      platform: "meta",
      brandId: "b1",
    });
  });

  it("refuses a login address that is not https (and drops the flow)", async () => {
    const t = setup();
    t.oauth.start.mockResolvedValueOnce({
      flow: flow({ status: "pending" }),
      authorizeUrl: "javascript:alert(1)",
      redirectUri: "https://app.burakkoc.net/api/oauth/meta/callback",
    });
    await t.bridge.connectMeta("b1");
    expect(t.navigate).not.toHaveBeenCalled();
    expect(t.oauth.cancel).toHaveBeenCalledWith(FLOW_ID);
    expect((await t.bridge.state()).phase.kind).toBe("failed");
    expect(safeAuthorizeUrl("http://www.linkedin.com/oauth")).toBeNull();
    expect(safeAuthorizeUrl("https://www.linkedin.com/oauth/v2/authorization")).toMatch(/^https:/);
  });

  it("says what the cloud lacks instead of starting a flow that cannot finish", async () => {
    const t = setup({ metaSecret: false, linkedInSecret: true });
    await t.bridge.connectMeta("b1");
    expect(t.oauth.start).not.toHaveBeenCalled();
    const phase = (await t.bridge.state()).phase;
    expect(phase.kind === "failed" && phase.message).toMatch(/META_APP_SECRET/);
    expect(
      connectBlocker("linkedin", {
        meta: { appId: "", hasSecret: false },
        linkedIn: { clientId: "", hasSecret: false },
      }),
    ).toMatch(/LINKEDIN_CLIENT_ID/);
  });

  it("the apps are the cloud's: shown, never saved from the page", async () => {
    const t = setup();
    expect(await t.bridge.apps()).toEqual({
      meta: { appId: "1688", hasSecret: true },
      linkedIn: { clientId: "li-1", hasSecret: true },
    });
    const saved = await t.bridge.saveMetaApp({ appId: "1", secret: "s" });
    expect(saved.ok).toBe(false);
  });

  it("back with a ready Meta flow: the picker, then the pick connects and other tabs hear of it", async () => {
    const t = setup();
    await t.bridge.resume(flow({ pages: [PAGE], missingScopes: ["instagram_manage_comments"] }));
    const phase = (await t.bridge.state()).phase;
    expect(phase.kind).toBe("picking");
    if (phase.kind !== "picking") return;
    expect(phase.initial).toEqual([{ pageId: "p1", facebook: true, instagram: true }]);
    expect(phase.missingScopes).toEqual(["instagram_manage_comments"]);
    await t.bridge.confirmMeta(phase.initial);
    expect(t.oauth.confirm).toHaveBeenCalledWith(FLOW_ID, {
      selections: [{ pageId: "p1", facebook: true, instagram: true }],
    });
    const done = (await t.bridge.state()).phase;
    expect(done).toEqual({
      kind: "finished",
      message: "Bağlandı: Facebook · Gituar, Instagram · @gituar.",
    });
    expect(t.posted).toEqual([{ kind: "changed" }]);
  });

  it("cancelling the picker drops the flow on the API", async () => {
    const t = setup();
    await t.bridge.resume(flow({ pages: [PAGE] }));
    await t.bridge.cancel();
    expect(t.oauth.cancel).toHaveBeenCalledWith(FLOW_ID);
    expect((await t.bridge.state()).phase.kind).toBe("idle");
  });

  it("back with a connected LinkedIn flow or a failure: the result, the accounts read again", async () => {
    const t = setup();
    const before = (await t.bridge.state()).revision;
    await t.bridge.resume(
      flow({
        platform: "linkedin",
        status: "connected",
        connectedAccounts: [account({ platform: "linkedin", handle: "Burak" })],
      }),
    );
    const state = await t.bridge.state();
    expect(state.revision).toBe(before + 1);
    expect(state.phase.kind === "finished" && state.phase.message).toMatch(
      /LinkedIn bağlandı: Burak/,
    );
    await t.bridge.resume(flow({ status: "failed", error: "Giriş tamamlanmadı: user denied" }));
    expect((await t.bridge.state()).phase).toEqual({
      kind: "failed",
      message: "Giriş tamamlanmadı: user denied",
    });
  });

  it("another tab's change makes this one read its accounts again", async () => {
    const t = setup();
    const before = (await t.bridge.state()).revision;
    t.message({ kind: "changed" });
    t.message({ kind: "other" });
    expect((await t.bridge.state()).revision).toBe(before + 1);
  });

  it("check and disconnect go to the API (Meta's check without a secret is not live)", async () => {
    const t = setup();
    await t.bridge.check({ id: "a1", platform: "instagram" });
    expect(t.socialAccounts.checkToken).toHaveBeenCalledWith("a1", { live: false });
    await t.bridge.disconnect("a1");
    expect(t.socialAccounts.disconnect).toHaveBeenCalledWith("a1");
    expect((await t.bridge.state()).phase.kind).toBe("finished");
  });
});

describe("/oauth-done: what the screen says", () => {
  it("a Meta login with Pages: pick them; missing publishing permissions are named", () => {
    const view = describeOAuthDone(
      flow({ pages: [PAGE], missingScopes: ["instagram_content_publish", "read_insights"] }),
      "ready",
    );
    expect(view.action).toBe("pick");
    expect(view.tone).toBe("warning");
    expect(view.missing).toEqual([
      { scope: "instagram_content_publish", label: "Instagram'da yayınlama", publish: true },
      { scope: "read_insights", label: "Sayfa istatistikleri", publish: false },
    ]);
  });

  it("no Pages, a failure, an expired login, an unreadable flow", () => {
    expect(describeOAuthDone(flow({ pages: [] }), "ready").title).toBe("Sayfa bulunamadı");
    const failed = describeOAuthDone(flow({ status: "failed", error: "Kod geçersiz." }), "failed");
    expect(failed).toMatchObject({ tone: "error", lines: ["Kod geçersiz."], action: "back" });
    expect(describeOAuthDone(flow({ status: "expired" }), null).title).toBe("Girişin süresi doldu");
    expect(describeOAuthDone(null, "failed", "Aranan kayıt bulunamadı.").lines[0]).toBe(
      "Aranan kayıt bulunamadı.",
    );
    expect(describeOAuthDone(null, "connected").tone).toBe("warning");
  });

  it("LinkedIn connected", () => {
    const view = describeOAuthDone(
      flow({
        platform: "linkedin",
        status: "connected",
        connectedAccounts: [account({ platform: "linkedin", handle: "Burak" })],
      }),
      "connected",
    );
    expect(view).toMatchObject({ tone: "success", title: "LinkedIn bağlandı", action: "back" });
    expect(view.lines[0]).toBe("Bağlandı: LinkedIn · Burak.");
  });

  it("unknown permission names are shown as they are", () => {
    expect(missingScopes(["new_scope"])).toEqual([
      { scope: "new_scope", label: "new_scope", publish: false },
    ]);
    expect(phaseForFlow(flow({ status: "cancelled" }))).toEqual({ kind: "idle" });
  });
});
