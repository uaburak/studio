// "Bilgileri üret" in the Açıklama section's header (the caption under it): a `content.details` job reads the design (its
// renders and text layers) and writes the caption, hashtags, title, alt texts and first comment
// by the brand's rules — never the design. Its progress and result show here; the post's fields
// refresh when it ends (posts/data.ts follows the job).
import type { Content } from "@studio/contract";
import { useMemo, useState } from "react";
import { Button, Spinner } from "../../../components/ui/controls.tsx";
import { IconSparkles } from "../../../components/ui/icons.tsx";
import { describeError, useApi } from "../../../lib/api.ts";
import { useJobsSnapshot } from "../../../state/studio.tsx";
import { detailsBlocker, detailsState, latestDetailsJob } from "../details.ts";

export function DetailsGenerator({
  content,
  captionDirty,
  onBeforeGenerate,
  getVersion,
}: {
  content: Content;
  captionDirty: boolean;
  /** Flushes unsaved canvas edits before starting `content.details`; `false` aborts. */
  onBeforeGenerate?: () => Promise<boolean>;
  /** Reads the latest (flushed) version number after `onBeforeGenerate` completes. */
  getVersion?: () => number | null;
}) {
  const api = useApi();
  const { jobs } = useJobsSnapshot();
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const job = useMemo(() => latestDetailsJob(jobs, content.id), [jobs, content.id]);
  const state = detailsState(job);
  const hasVersion = content.currentVersion !== null || (getVersion?.() ?? null) !== null;
  const blocker = detailsBlocker({
    status: content.status,
    hasVersion,
    running: starting || state.kind === "running",
    captionDirty,
  });

  const start = async () => {
    setError(null);
    setStarting(true);
    try {
      if (onBeforeGenerate) {
        const ok = await onBeforeGenerate();
        if (!ok) return;
      }
      const versionNumber = getVersion ? getVersion() : (content.currentVersion?.version ?? null);
      await api.jobs.create({
        type: "content.details",
        brandId: content.brandId,
        contentId: content.id,
        payload: versionNumber !== null ? { version: versionNumber } : {},
      });
    } catch (e) {
      setError(describeError(e));
    } finally {
      setStarting(false);
    }
  };

  // The Açıklama section's header, as the sections under it (İlk yorum, Alternatif metin): the title
  // on the left, "Bilgileri üret" on the right, a hairline under it; the job's state below the row.
  return (
    <div className="border-b border-hairline">
      <div className="flex h-10 items-center gap-2 pr-2 pl-4">
        <h3 className="min-w-0 flex-1 truncate text-footnote font-semibold text-fg">Açıklama</h3>
        {state.kind === "running" && (
          <span
            role="status"
            className="flex shrink-0 items-center gap-1.5 text-footnote text-fg-2"
          >
            <Spinner size={12} />
            {state.message}
            {state.progress !== null && ` %${Math.round(state.progress * 100)}`}
          </span>
        )}
        <Button
          variant="secondary"
          size="sm"
          disabled={blocker !== null}
          title={blocker ?? "Tasarıma göre açıklama, hashtag, başlık ve post bilgilerini yazar"}
          onClick={() => void start()}
        >
          <IconSparkles size={13} />
          Bilgileri üret
        </Button>
      </div>
      {state.kind === "done" && (
        <p role="status" className="px-4 pb-2.5 text-footnote text-fg-2">
          {state.message}
          {state.notes.length > 0 && ` ${state.notes.join(" ")}`}
        </p>
      )}
      {(error || state.kind === "failed") && (
        <p role="alert" className="px-4 pb-2.5 text-footnote text-danger">
          {error ?? (state.kind === "failed" ? state.message : "")}
        </p>
      )}
    </div>
  );
}
