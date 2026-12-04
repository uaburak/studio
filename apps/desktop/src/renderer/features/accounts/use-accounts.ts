// The connect flows' state from the main process (`window.studio.accounts`), the owner's app
// credentials, the web app's own flow on the cloud API (web-accounts.ts), and a browser stand-in
// (gallery, headless checks: connecting needs the app).
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type {
  AccountsBridge,
  AccountsState,
  PublishingApps,
  SystemBridge,
} from "../../../shared/accounts-ipc.ts";
import { createStudioClient } from "../../lib/api.ts";
import { bridge } from "../../lib/bridge.ts";
import { isWeb } from "../../lib/platform.ts";
import { queryKeys } from "../../state/studio.tsx";
import { requestReauth } from "../cloud/store.ts";
import { createWebAccounts, type WebAccountsBridge } from "./web-accounts.ts";

const ONLY_IN_APP = "Hesap bağlama yalnızca Studio uygulamasında çalışır.";

export function createBrowserAccounts(): AccountsBridge {
  let state: AccountsState = { phase: { kind: "idle" }, busyAccountIds: [], revision: 0 };
  const listeners = new Set<(s: AccountsState) => void>();
  const set = (next: AccountsState) => {
    state = next;
    for (const l of listeners) l(state);
  };
  const apps: PublishingApps = {
    meta: { appId: "", hasSecret: false },
    linkedIn: { clientId: "", hasSecret: false },
  };
  const fail = async () => set({ ...state, phase: { kind: "failed", message: ONLY_IN_APP } });
  return {
    state: async () => state,
    onChange: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    apps: async () => apps,
    saveMetaApp: async () => ({ ok: false, message: ONLY_IN_APP }),
    saveLinkedInApp: async () => ({ ok: false, message: ONLY_IN_APP }),
    forgetMetaSecret: async () => apps,
    connectMeta: fail,
    connectLinkedIn: fail,
    confirmMeta: async () => undefined,
    cancel: async () => set({ ...state, phase: { kind: "idle" } }),
    dismiss: async () => set({ ...state, phase: { kind: "idle" } }),
    check: fail,
    disconnect: fail,
  };
}

let browserAccounts: AccountsBridge | undefined;
let webAccountsBridge: WebAccountsBridge | undefined;

/**
 * The web app's accounts (null elsewhere): the cloud API's connect flow on the page's own origin,
 * with the password dialog for a step-up and the session check on a 401, like the page's client.
 */
export function webAccounts(): WebAccountsBridge | null {
  if (!isWeb()) return null;
  webAccountsBridge ??= createWebAccounts({
    api: createStudioClient(() => null, {
      cloudUrl: () => window.location.origin,
      reauth: requestReauth,
      unauthorized: () => bridge().cloud?.sessionLost(),
    }),
  });
  return webAccountsBridge;
}

/** Tests: a fresh web accounts bridge for the next page. */
export function resetWebAccountsForTests(): void {
  webAccountsBridge = undefined;
}

export function accountsBridge(): AccountsBridge {
  const own = bridge().accounts;
  if (own) return own;
  const web = webAccounts();
  if (web) return web;
  browserAccounts ??= createBrowserAccounts();
  return browserAccounts;
}

export function systemBridge(): SystemBridge | null {
  return bridge().system ?? null;
}

const IDLE: AccountsState = { phase: { kind: "idle" }, busyAccountIds: [], revision: 0 };

/** Live flow state; refetches the accounts list whenever the main process changed one. */
export function useAccountsFlow(): AccountsState {
  const [state, setState] = useState<AccountsState>(IDLE);
  const queryClient = useQueryClient();
  const revision = useRef<number | null>(null);
  useEffect(() => {
    const b = accountsBridge();
    let alive = true;
    const apply = (next: AccountsState) => {
      if (!alive) return;
      if (revision.current !== null && next.revision !== revision.current) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.accounts });
        void queryClient.invalidateQueries({ queryKey: appsKey });
        void queryClient.invalidateQueries({ queryKey: ["tunnel-token"] });
      }
      revision.current = next.revision;
      setState(next);
    };
    void b.state().then(apply);
    const off = b.onChange((next) => {
      apply(next);
      void queryClient.invalidateQueries({ queryKey: appsKey });
      void queryClient.invalidateQueries({ queryKey: ["tunnel-token"] });
    });
    return () => {
      alive = false;
      off();
    };
  }, [queryClient]);
  return state;
}

export const appsKey = ["publishing-apps"] as const;

export function usePublishingApps() {
  const queryClient = useQueryClient();
  useEffect(() => {
    const off = bridge().accounts?.onChange(() => {
      void queryClient.invalidateQueries({ queryKey: appsKey });
      void queryClient.invalidateQueries({ queryKey: ["tunnel-token"] });
    });
    return () => off?.();
  }, [queryClient]);
  return useQuery({
    queryKey: appsKey,
    queryFn: () => accountsBridge().apps(),
    staleTime: 60_000,
  });
}
