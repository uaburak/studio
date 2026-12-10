// The edit panel's Açıklama tab: the caption per platform (one text, each platform's limit and its feed
// preview cut), hashtags as chips with the platform's limit, then the publish details (N13: first
// comment, alt texts, location, collaborators, people tags) and, once published, the post's
// statistics (N15).
import type { Platform } from "@studio/contract";
import { useEffect, useMemo, useState } from "react";
import { Button, cn } from "../../../components/ui/controls.tsx";
import {
  CAPTION_LIMIT,
  characterCount,
  HASHTAG_LIMIT,
  splitCaption,
} from "../../post-detail/caption.ts";
import { type EditorSnapshot, isLocked, type PostEditor } from "../../post-detail/editor.ts";
import { PostPerformancePanel } from "../../post-detail/post-performance.tsx";
import { type DetailsBinding, PublishDetailsSection } from "../../post-detail/publish-details.tsx";
import { useContentSchedules } from "../../posts/data.ts";
import { PostLinks } from "../../posts/post-links.tsx";
import { DetailsGenerator } from "./details-generator.tsx";

const PLATFORM_LABEL: Record<Platform, string> = {
  instagram: "Instagram",
  facebook: "Facebook",
  linkedin: "LinkedIn",
};

/** What the feed shows before "…devamı" (Instagram ~125 characters, LinkedIn ~210, Facebook ~480). */
export const FEED_PREVIEW: Record<Platform, number> = {
  instagram: 125,
  facebook: 480,
  linkedin: 210,
};

export function CaptionPanel({
  snapshot,
  editor,
  onBeforeGenerate,
  getVersion,
}: {
  snapshot: EditorSnapshot;
  editor: PostEditor;
  onBeforeGenerate?: () => Promise<boolean>;
  getVersion?: () => number | null;
}) {
  const { content } = snapshot;
  const platforms: Platform[] = content.targetPlatforms.length
    ? content.targetPlatforms
    : ["instagram"];
  const [platform, setPlatform] = useState<Platform>(platforms[0] ?? "instagram");
  // One text, as it is published: the caption with its hashtags in it.
  const [text, setText] = useState(content.caption ?? "");
  const [dirty, setDirty] = useState(false);
  const locked = isLocked(content);
  const schedules = useContentSchedules(content.id);
  // One save bar at the panel's foot for everything on it: the caption and the publish details.
  const [details, setDetails] = useState<DetailsBinding | null>(null);

  useEffect(() => {
    if (!dirty) setText(content.caption ?? "");
  }, [content.caption, dirty]);

  const caption = text.trim();
  const count = characterCount(caption);
  const limit = CAPTION_LIMIT[platform];
  const tagLimit = HASHTAG_LIMIT[platform] ?? null;
  const tagCount = useMemo(() => splitCaption(caption).hashtags.length, [caption]);
  // Shown only when a limit is passed: the panel carries no counters otherwise.
  const problem =
    count > limit
      ? `Açıklama ${count.toLocaleString("tr-TR")} karakter; ${PLATFORM_LABEL[platform]} en fazla ${limit.toLocaleString("tr-TR")} alır.`
      : tagLimit !== null && tagCount > tagLimit
        ? `${tagCount} hashtag var; ${PLATFORM_LABEL[platform]} en fazla ${tagLimit} alır.`
        : null;

  const captionPending = dirty && !locked;
  const detailsPending = !!details?.dirty;
  const busy = snapshot.savingCaption || !!details?.saving;
  const saveAll = async () => {
    if (captionPending) {
      const ok = await editor.saveCaption(caption);
      if (!ok) return;
      setDirty(false);
    }
    if (detailsPending) await details?.save();
  };

  return (
    <div className="flex min-h-full flex-col">
      <PostLinks
        content={content}
        className="flex flex-col gap-1.5 border-b border-hairline px-4 py-3 text-footnote text-fg-2"
      />
      <DetailsGenerator
        content={content}
        captionDirty={dirty}
        {...(onBeforeGenerate ? { onBeforeGenerate } : {})}
        {...(getVersion ? { getVersion } : {})}
      />
      {/* One platform: nothing to choose between. */}
      {platforms.length > 1 && (
        <div className="px-4 pt-3">
          <div role="tablist" aria-label="Platform" className="flex rounded-full bg-field p-0.5">
            {platforms.map((p) => (
              <button
                key={p}
                type="button"
                role="tab"
                aria-selected={platform === p}
                onClick={() => setPlatform(p)}
                className={cn(
                  "h-7 flex-1 rounded-full text-body",
                  platform === p ? "bg-popover text-fg shadow-sm" : "text-fg-2 hover:text-fg",
                )}
              >
                {PLATFORM_LABEL[p]}
              </button>
            ))}
          </div>
        </div>
      )}
      {/* The caption as the brand notes are written: bare text on the panel, hashtags in it. */}
      <section aria-label="Açıklama" className="border-b border-hairline px-4 pt-3 pb-3">
        <textarea
          aria-label="Açıklama"
          placeholder="Açıklamayı ve hashtag'leri yaz…"
          value={text}
          disabled={locked}
          rows={6}
          onChange={(e) => {
            setText(e.target.value);
            setDirty(true);
          }}
          className="selectable block w-full resize-none bg-transparent text-body text-fg outline-none [field-sizing:content] placeholder:text-fg-3 disabled:opacity-60"
        />
        {problem && (
          <p role="alert" className="pt-2 text-footnote text-danger">
            {problem}
          </p>
        )}
      </section>
      <PublishDetailsSection
        flat
        bind={setDetails}
        content={content}
        slides={snapshot.current?.slides ?? []}
        onSaved={(fresh) => editor.replaceContent(fresh)}
      />
      <div className="px-4 py-3 empty:hidden">
        <PostPerformancePanel contentId={content.id} schedules={schedules.data ?? []} />
      </div>
      {(captionPending || detailsPending) && (
        <div className="sticky bottom-0 mt-auto flex justify-end gap-2 border-t border-hairline bg-page px-4 py-2.5">
          <Button
            variant="ghost"
            disabled={busy}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              if (captionPending) {
                setText(content.caption ?? "");
                setDirty(false);
              }
              if (detailsPending) details?.revert();
            }}
          >
            Vazgeç
          </Button>
          <Button
            variant="primary"
            disabled={
              busy ||
              (captionPending && problem !== null) ||
              (detailsPending && !!details?.blocking)
            }
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => void saveAll()}
          >
            {busy ? "Kaydediliyor…" : "Kaydet"}
          </Button>
        </div>
      )}
    </div>
  );
}
