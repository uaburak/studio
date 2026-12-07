// Whether each step of the guide holds right now (an AI connected, the tools in place, a brand,
// an account, a phone), from the same sources the app shows them with: the worker's presence
// and the API's lists. `undefined` while a source has not answered: nothing is claimed done (or
// missing) before it is known.
import { useQuery } from "@tanstack/react-query";
import { useApi } from "../../lib/api.ts";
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

/**
 * A phone paired with this computer (by code or through the Google account). Being signed in
 * with Google is not enough: in local mode everyone is (the sign-in screen), phone or not.
 */
export function usePhoneCondition(enabled: boolean): boolean | undefined {
  const devices = useDevices(enabled);
  if (!enabled) return undefined;
  if ((devices.data ?? []).some((d) => d.revokedAt === null)) return true;
  return devices.isSuccess ? false : undefined;
}
