// The top bar's update pill (main/updater.ts): "Yeniden başlat ve güncelle" once an update is
// in — never forced, quitting installs it too — and, while a check the owner asked for runs, its
// progress and (briefly) its answer in the same place.
import { useEffect, useState } from "react";
import { Button, Spinner, TagPill } from "../../components/ui/controls.tsx";
import { updatePillView, updatesBridge, useUpdates } from "./use-updates.ts";

/** How long a check's answer ("Studio güncel", a calm failure) stays. */
export const RESULT_MS = 6_000;

export function UpdatePill() {
  const status = useUpdates();
  const view = updatePillView(status);
  const resultKey =
    view.kind === "result" ? `${view.tone}:${view.label}:${status?.checkedAt}` : null;
  const [hidden, setHidden] = useState<string | null>(null);
  useEffect(() => {
    if (!resultKey) return;
    const timer = setTimeout(() => setHidden(resultKey), RESULT_MS);
    return () => clearTimeout(timer);
  }, [resultKey]);

  if (view.kind === "none") return null;
  if (view.kind === "ready") {
    return (
      <Button
        variant="primary"
        size="sm"
        title={`Studio ${view.version} kuruluma hazır: Studio kapanıp yeni sürümle yeniden açılır.`}
        onClick={() => void updatesBridge()?.restart()}
      >
        Yeniden başlat ve güncelle
      </Button>
    );
  }
  if (view.kind === "progress") {
    return (
      <span
        role="status"
        className="no-drag inline-flex h-6 items-center gap-1.5 rounded-full bg-control px-2.5 text-footnote whitespace-nowrap text-fg-2"
      >
        <Spinner size={12} />
        {view.label}
      </span>
    );
  }
  if (hidden === resultKey) return null;
  return (
    <span role="status" className="no-drag">
      <TagPill tone={view.tone}>{view.label}</TagPill>
    </span>
  );
}
