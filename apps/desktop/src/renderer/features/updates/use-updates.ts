// Studio's own updates in the window (main/updater.ts through `window.studio.updates`): the
// state, kept current by the main process's pushes. Outside Electron (web app, gallery, tests
// without the bridge) there is none.
import { useEffect, useState } from "react";
import type { UpdaterStatus, UpdatesBridge } from "../../../shared/updates.ts";
import { bridge } from "../../lib/bridge.ts";

export function updatesBridge(): UpdatesBridge | null {
  return bridge().updates ?? null;
}

/** The updater's state; null while unknown or outside Electron. */
export function useUpdates(): UpdaterStatus | null {
  const [status, setStatus] = useState<UpdaterStatus | null>(null);
  useEffect(() => {
    const updates = updatesBridge();
    if (!updates) return;
    let alive = true;
    const off = updates.onChange((next) => {
      if (alive) setStatus(next);
    });
    updates
      .get()
      .then((next) => {
        if (alive) setStatus((current) => current ?? next);
      })
      .catch(() => {});
    return () => {
      alive = false;
      off();
    };
  }, []);
  return status;
}

/** What the top bar's pill shows. */
export type UpdatePillView =
  | { kind: "none" }
  | { kind: "ready"; version: string }
  | { kind: "progress"; label: string }
  | { kind: "result"; tone: "success" | "neutral"; label: string };

/**
 * The pill: a downloaded update always ("Yeniden başlat ve güncelle"); a check the owner asked
 * for shows its progress and, for a few seconds, its answer. The daily check stays quiet.
 */
export function updatePillView(status: UpdaterStatus | null): UpdatePillView {
  if (!status?.enabled) return { kind: "none" };
  const { state } = status;
  if (state.kind === "ready") return { kind: "ready", version: state.version };
  if (!status.manual) return { kind: "none" };
  switch (state.kind) {
    case "checking":
      return { kind: "progress", label: "Güncellemeler denetleniyor…" };
    case "downloading":
      return {
        kind: "progress",
        label: `${state.version ? `Studio ${state.version}` : "Güncelleme"} indiriliyor · %${state.percent}`,
      };
    case "upToDate":
      return { kind: "result", tone: "success", label: `Studio güncel (${state.version})` };
    case "error":
      return { kind: "result", tone: "neutral", label: state.message };
    default:
      return { kind: "none" };
  }
}

/** Ayarlar → Hakkında's line under "Sürüm". */
export function updateDetail(status: UpdaterStatus | null): string | null {
  if (!status) return null;
  if (!status.enabled) return status.disabledReason;
  const { state } = status;
  switch (state.kind) {
    case "checking":
      return "Güncellemeler denetleniyor…";
    case "downloading":
      return `Yeni sürüm indiriliyor · %${state.percent}`;
    case "ready":
      return `Studio ${state.version} indirildi: yeniden başlatınca kurulur.`;
    case "upToDate":
      return "Studio güncel.";
    case "error":
      return state.message;
    default:
      return "Güncellemeler her gün kendiliğinden denetlenir.";
  }
}
