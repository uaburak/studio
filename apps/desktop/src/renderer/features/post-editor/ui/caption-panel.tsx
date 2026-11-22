// The edit panel's Açıklama tab: the caption per platform (one text, each platform's limit and its feed
// preview cut), hashtags as chips with the platform's limit, then the publish details (N13: first
// comment, alt texts, location, collaborators, people tags) and, once published, the post's
// statistics (N15).
import type { Platform } from "@studio/contract";
import { useEffect, useMemo, useState } from "react";
import { Button, cn } from "../../../components/ui/controls.tsx";
import { IconClose } from "../../../components/ui/icons.tsx";
import {
  CAPTION_LIMIT,
  characterCount,
  HASHTAG_LIMIT,
  joinCaption,
  parseHashtags,
  splitCaption,
} from "../../post-detail/caption.ts";
import { type EditorSnapshot, isLocked, type PostEditor } from "../../post-detail/editor.ts";
import { PostPerformancePanel } from "../../post-detail/post-performance.tsx";
import { PublishDetailsSection } from "../../post-detail/publish-details.tsx";
import { useContentSchedules } from "../../posts/data.ts";
import { PostLinks } from "../../posts/post-links.tsx";
import { DetailsGenerator } from "./details-generator.tsx";
import { Body, Section } from "./fields.tsx";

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
  const initial = splitCaption(content.caption);
  const [body, setBody] = useState(initial.body);
  const [tags, setTags] = useState<string[]>(initial.hashtags);
  const [tagInput, setTagInput] = useState("");
  const [edited, setEdited] = useState(false);
  const dirty = edited || tagInput.trim().length > 0;
  const locked = isLocked(content);
  const schedules = useContentSchedules(content.id);

  useEffect(() => {
    if (dirty) return;
    const fresh = splitCaption(content.caption);
    setBody(fresh.body);
    setTags(fresh.hashtags);
  }, [content.caption, dirty]);

  const effectiveTags = useMemo(() => {
    const pending = parseHashtags(tagInput).filter((t) => !tags.includes(t));
    return pending.length > 0 ? [...tags, ...pending] : tags;
  }, [tags, tagInput]);

  const caption = joinCaption({ body: body.trim(), hashtags: effectiveTags });
  const count = characterCount(caption);
  const limit = CAPTION_LIMIT[platform];
  const tagLimit = HASHTAG_LIMIT[platform] ?? null;
  const preview = FEED_PREVIEW[platform];
  const bodyCount = characterCount(body);
  const over = count > limit || (tagLimit !== null && effectiveTags.length > tagLimit);
  // The feed cut inside the body: where "…devamı" falls.
  const cutAt = useMemo(
    () => (bodyCount > preview ? Array.from(body).slice(0, preview).join("").length : null),
    [body, bodyCount, preview],
  );

  const commitTagInput = (): string[] => {
    const trimmed = tagInput.trim();
    if (!trimmed) return tags;
    const add = parseHashtags(trimmed).filter((t) => !tags.includes(t));
    setTagInput("");
    if (add.length === 0) return tags;
    const next = [...tags, ...add];
    setTags(next);
    setEdited(true);
    return next;
  };

  const save = async () => {
    const nextTags = commitTagInput();
    const nextCaption = joinCaption({ body: body.trim(), hashtags: nextTags });
    const ok = await editor.saveCaption(nextCaption);
    if (ok) {
      setEdited(false);
      setTagInput("");
    }
  };

  return (
    <div className="flex flex-col">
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
      <Section
        title="Açıklama"
        action={
          <span className={cn("text-footnote tabular-nums", over ? "text-danger" : "text-fg-3")}>
            {count.toLocaleString("tr-TR")} / {limit.toLocaleString("tr-TR")}
          </span>
        }
      >
        <Body>
          <div className="rounded-[14px] bg-field px-3 py-2 focus-within:ring-2 focus-within:ring-accent/70">
            <textarea
              aria-label="Açıklama"
              value={body}
              disabled={locked}
              rows={9}
              onChange={(e) => {
                setBody(e.target.value);
                setEdited(true);
              }}
              className="w-full resize-none bg-transparent text-body text-fg outline-none"
            />
            {cutAt !== null && (
              <div className="mt-1 flex items-center gap-2 text-caption text-fg-3">
                <span className="h-px flex-1 bg-hairline" />
                ilk {preview} karakter akışta görünür
              </div>
            )}
          </div>
        </Body>
      </Section>
      <Section
        title="Hashtag'ler"
        action={
          <span
            className={cn(
              "text-footnote tabular-nums",
              tagLimit !== null && effectiveTags.length > tagLimit ? "text-danger" : "text-fg-3",
            )}
          >
            {effectiveTags.length}
            {tagLimit !== null ? ` / ${tagLimit}` : ""}
          </span>
        }
      >
        <Body className="flex flex-wrap gap-1.5">
          {tags.map((t) => (
            <span
              key={t}
              className="inline-flex h-6 items-center gap-1 rounded-full bg-control pr-1 pl-2 text-footnote text-fg"
            >
              {t}
              {!locked && (
                <button
                  type="button"
                  aria-label={`${t} kaldır`}
                  onClick={() => {
                    setTags(tags.filter((x) => x !== t));
                    setEdited(true);
                  }}
                  className="flex size-4 items-center justify-center rounded-full text-fg-3 hover:bg-control-hover hover:text-fg"
                >
                  <IconClose size={10} />
                </button>
              )}
            </span>
          ))}
          {!locked && (
            <input
              aria-label="Hashtag ekle"
              placeholder="+ etiket"
              value={tagInput}
              onChange={(e) => setTagInput(e.target.value)}
              onBlur={() => {
                commitTagInput();
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === "," || e.key === " ") {
                  e.preventDefault();
                  commitTagInput();
                }
              }}
              className="h-6 w-24 rounded-full bg-transparent px-2 text-footnote text-fg outline-none placeholder:text-fg-3 focus:bg-field"
            />
          )}
        </Body>
      </Section>
      <div className="flex flex-col gap-4 border-t border-hairline px-4 py-3">
        <PublishDetailsSection
          content={content}
          slides={snapshot.current?.slides ?? []}
          onSaved={(fresh) => editor.replaceContent(fresh)}
        />
        <PostPerformancePanel contentId={content.id} schedules={schedules.data ?? []} />
      </div>
      {dirty && !locked && (
        <div className="sticky bottom-0 flex justify-end gap-2 border-t border-hairline bg-page px-4 py-2.5">
          <Button
            variant="ghost"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              const fresh = splitCaption(content.caption);
              setBody(fresh.body);
              setTags(fresh.hashtags);
              setTagInput("");
              setEdited(false);
            }}
          >
            Vazgeç
          </Button>
          <Button
            variant="primary"
            disabled={over || snapshot.savingCaption}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => void save()}
          >
            {snapshot.savingCaption ? "Kaydediliyor…" : "Açıklamayı kaydet"}
          </Button>
        </div>
      )}
    </div>
  );
}
