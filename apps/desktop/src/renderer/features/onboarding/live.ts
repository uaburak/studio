// Whether each step of the guide holds right now (an AI connected, the tools in place, a brand,
// an account, a phone), from the same sources the app shows them with: the worker's presence,
// the API's lists and this Mac's Google sign-in. `undefined` while a source has not answered:
// nothing is claimed done (or missing) before it is known.
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import type { DirectoryView } from "../../../shared/directory-ipc.ts";
import { useApi } from "../../lib/api.ts";
import { bridge } from "../../lib/bridge.ts";
import { isHostUp, useAccounts, useBrands, useHost, useJobs } from "../../state/studio.tsx";
import { useDevices } from "../settings/sections/devices.tsx";
import { useTools } from "../tools/tools.tsx";
import { aiReady, type LiveConditions, toolsReady } from "./model.ts";

/** The Mac's Claude Code state (the same query as Ayarlar → Yapay zekâ). */
export function useClaudeControl() {
  const api = useApi();
  const up = isHostUp(useHost());
  return useQuery({
    queryKey: ["workers", "claude"],
    queryFn: () => api.workers.claude(),
    enabled: up,
    staleTime: 10_000,
  });
}

/** This computer's Google sign-in (null: not answered yet, or no directory here). */
function useDirectoryView(enabled: boolean): DirectoryView | null {
  const [view, setView] = useState<DirectoryView | null>(null);
  useEffect(() => {
    const directory = bridge().directory;
    if (!enabled || !directory) return;
    let alive = true;
    directory
      .view()
      .then((v) => {
        if (alive) setView(v);
      })
      .catch(() => undefined);
    const off = directory.onChange(setView);
    return () => {
      alive = false;
      off();
    };
  }, [enabled]);
  return view;
}

/** AI, tools, brand and accounts (the reminder's steps). */
export function useLiveConditions(): LiveConditions {
  const { presence } = useJobs();
  const claude = useClaudeControl();
  const brands = useBrands();
  const accounts = useAccounts();
  const tools = useTools();

  const claudeStatus = presence?.claude?.status ?? claude.data?.account?.status ?? null;
  const connected = aiReady({
    claude: claudeStatus,
    gemini: presence?.gemini?.status ?? null,
    providers: presence?.providers ?? null,
  });
  // Without the worker's presence only a signed-in Claude is known for sure.
  const ai = connected ? true : presence ? false : undefined;
  const brand = brands.isSuccess
    ? (brands.data ?? []).some((b) => b.status === "active")
    : undefined;
  const social = accounts.isSuccess
    ? (accounts.data ?? []).some((a) => a.status === "connected")
    : undefined;
  return { ai, tools: toolsReady(tools.tools), brand, social };
}

/** A phone paired with this Mac, or this computer signed in with Google (it pairs by itself). */
export function usePhoneCondition(enabled: boolean): boolean | undefined {
  const devices = useDevices(enabled);
  const directory = useDirectoryView(enabled);
  if (!enabled) return undefined;
  const paired = (devices.data ?? []).some((d) => d.revokedAt === null);
  const google = directory?.available === true && directory.state === "signed_in";
  if (paired || google) return true;
  return devices.isSuccess ? false : undefined;
}
