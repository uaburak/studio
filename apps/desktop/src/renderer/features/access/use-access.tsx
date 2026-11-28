// The signed-in account's access as the views use it (features/access/access.ts), and the one
// watcher that keeps the app's caches to that account: a session that ended, another account, a
// changed role or brand set wipes what was cached and starts the app over in the new scope.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createContext, type ReactNode, useContext, useEffect, useMemo, useRef } from "react";
import { useApi } from "../../lib/api.ts";
import { useAppStore } from "../../state/app-store.ts";
import type { JobsScope } from "../../state/jobs.ts";
import { useConversationCache, useHost, useJobsController } from "../../state/studio.tsx";
import { usePostsStore } from "../posts/store.ts";
import {
  type Access,
  accessOf,
  brandAllowed,
  LOCAL_ACCESS,
  ME_QUERY_KEY,
  scopeKey,
} from "./access.ts";

/**
 * The account's access for the views under it: `LiveAccessProvider` (main.tsx, from `/me`), or a
 * fixed one (tests, demos). Without a provider: the role the main process started with.
 */
const AccessContext = createContext<Access | null>(null);

export function AccessProvider({ value, children }: { value: Access; children: ReactNode }) {
  return <AccessContext.Provider value={value}>{children}</AccessContext.Provider>;
}

/** `GET /api/auth/me` in cloud mode (local mode: the Mac itself, nothing to ask). */
export function useMe() {
  const host = useHost();
  const api = useApi();
  const cloud = host?.cloud;
  return useQuery({
    queryKey: ME_QUERY_KEY,
    queryFn: () => api.auth.me(),
    enabled: cloud !== undefined && cloud.state === "connected",
    staleTime: 60_000,
    // A role or brand the owner changes while the app stays open: noticed within a minute
    // (`AccessWatcher` then starts over on the new scope). The server refuses the old scope
    // from the first request anyway; this keeps the screens from showing it.
    refetchInterval: 60_000,
  });
}

/** Reads `/me` and gives every view under it the account's access (mounted once, main.tsx). */
export function LiveAccessProvider({ children }: { children: ReactNode }) {
  const cloud = useHost()?.cloud;
  const me = useMe();
  const value = useMemo(
    () => (cloud ? accessOf(me.data, cloud.role) : LOCAL_ACCESS),
    [cloud, me.data],
  );
  return <AccessContext.Provider value={value}>{children}</AccessContext.Provider>;
}

/** Who is signed in and what the screens may offer them. */
export function useAccess(): Access {
  const provided = useContext(AccessContext);
  const cloud = useHost()?.cloud;
  if (provided) return provided;
  return cloud ? accessOf(null, cloud.role) : LOCAL_ACCESS;
}

/** The job stream's scope for an account: every job, its current brand's, or none. */
export function jobsScopeFor(access: Access, currentBrandId: string | null): JobsScope {
  if (access.role === "owner") return { kind: "all" };
  if (access.role === "client" || !access.ready) return { kind: "none" };
  const brandId = brandAllowed(access, currentBrandId) ? currentBrandId : access.brandIds[0];
  return brandId ? { kind: "brand", brandId } : { kind: "none" };
}

/** The window starts over: no route, no history, no opened post of the previous scope. */
export function resetWindowForScope(access: Access): void {
  const store = useAppStore.getState();
  store.closeLightbox();
  store.setSettingsOpen(false);
  store.navigate({ kind: "new" }, { replace: true });
  useAppStore.setState({ back: [], forward: [] });
  if (!access.allBrands && !brandAllowed(access, store.currentBrandId)) {
    store.setCurrentBrand(access.brandIds[0] ?? null);
  }
  usePostsStore.getState().close();
  usePostsStore.getState().clearPicked();
}

/**
 * Keeps the caches to the signed-in account (mounted once, app-root.tsx):
 * - the session ended (sign-in needed): everything cached is dropped;
 * - another account, role or brand set (`/me` changed): cached answers are reset and the window
 *   starts over;
 * - an Admin's current brand stays one of theirs; the job stream follows their brand.
 */
export function AccessWatcher() {
  const access = useAccess();
  const host = useHost();
  const queryClient = useQueryClient();
  const conversations = useConversationCache();
  const jobs = useJobsController();
  const currentBrandId = useAppStore((s) => s.currentBrandId);
  const last = useRef<string | null>(null);
  const key = scopeKey(access);
  const signedOut = host?.cloud?.state === "auth_required";

  useEffect(() => {
    if (signedOut) {
      if (last.current !== "signed-out") {
        last.current = "signed-out";
        conversations?.clear();
        jobs?.setScope({ kind: "none" });
        queryClient.removeQueries();
      }
      return;
    }
    if (key === null) return;
    const previous = last.current;
    last.current = key;
    if (previous === null || previous === key) return;
    conversations?.clear();
    resetWindowForScope(access);
    // Another scope: what was cached may be someone else's. `/me` stays (it is this account).
    queryClient.removeQueries({ predicate: (q) => q.queryKey[0] !== ME_QUERY_KEY[0] });
    void queryClient.invalidateQueries();
  }, [key, signedOut, access, conversations, jobs, queryClient]);

  // An Admin works only in their brands: the picked brand stays one of them.
  useEffect(() => {
    if (!access.ready || access.allBrands || access.role === "client") return;
    if (!brandAllowed(access, currentBrandId)) {
      useAppStore.getState().setCurrentBrand(access.brandIds[0] ?? null);
    }
  }, [access, currentBrandId]);

  useEffect(() => {
    if (signedOut) return;
    if (!access.cloud) return;
    jobs?.setScope(jobsScopeFor(access, currentBrandId));
  }, [access, currentBrandId, jobs, signedOut]);

  return null;
}
