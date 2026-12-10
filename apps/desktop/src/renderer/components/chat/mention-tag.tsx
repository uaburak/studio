// A mentioned thing as a tag (2026-12-10, Burak: "bahsedilen her şey böyle olacak; @ yerine türün
// ikonu"): a grey pill with its kind's mark and its name, the same in a message and (drawn by the
// composer's own layer) in the message box. Hovering shows its picture over it.
import type { MentionCandidate } from "@studio/contract";
import { useQueryClient } from "@tanstack/react-query";
import { type CSSProperties, useState } from "react";
import { assetUrl } from "../../lib/api.ts";
import { cn } from "../ui/controls.tsx";
import { IconImage, IconPackage, IconVideo } from "../ui/icons.tsx";
import { InstaCarousel, InstaGrid, InstaReels, InstaStories } from "../ui/insta-icons.tsx";
import { MentionPreview } from "./mention-preview.tsx";

export type TagKind = "file" | "product" | "content";

const isVideo = (alias: string) => /^video(-\d+)?$/.test(alias);

/**
 * A tag's colour is its kind's (2026-12-10, Burak, from the Figma "Etiket" set): the tint and the
 * mark take it, the name stays white.
 */
export function tagColor(
  kind: TagKind,
  alias: string,
  contentType?: MentionCandidate["contentType"],
): string {
  if (kind === "product") return "#3DD68C";
  if (kind === "content") {
    if (contentType === "reel") return "#FF7A70";
    if (contentType === "story") return "#F472B6";
    if (contentType === "carousel") return "#2DD4BF";
    return "#F5B83D";
  }
  return isVideo(alias) ? "#A78BFA" : "#5AA9FF";
}

/** The mark of what a name names: a picture, a video, a product, a post, a story, a reel. */
export function MentionIcon({
  kind,
  alias,
  contentType,
  size = 13,
  className,
}: {
  kind: TagKind;
  alias: string;
  contentType?: MentionCandidate["contentType"];
  size?: number;
  className?: string;
}) {
  const cls = cn("shrink-0", className);
  if (kind === "product") return <IconPackage size={size} strokeWidth={1.75} className={cls} />;
  if (kind === "content") {
    if (contentType === "reel") return <InstaReels size={size} className={cls} />;
    if (contentType === "story") return <InstaStories size={size} className={cls} />;
    if (contentType === "carousel") return <InstaCarousel size={size} className={cls} />;
    return <InstaGrid size={size} className={cls} />;
  }
  if (isVideo(alias)) return <IconVideo size={size} strokeWidth={1.75} className={cls} />;
  return <IconImage size={size} strokeWidth={1.75} className={cls} />;
}

/** What the brand's `@` list knows of a product or post (its kind of post, its cover), if loaded. */
export function useEntityCandidate(id: string | null): MentionCandidate | null {
  const client = useQueryClient();
  if (!id) return null;
  for (const [, items] of client.getQueriesData<MentionCandidate[]>({
    queryKey: ["mention-candidates"],
  })) {
    const hit = items?.find((item) => item.id === id);
    if (hit) return hit;
  }
  return null;
}

export function MentionTag({
  kind,
  alias,
  contentType,
  assetId,
  lead = false,
  inline = false,
  title,
  label,
  onClick,
}: {
  kind: TagKind;
  alias: string;
  contentType?: MentionCandidate["contentType"];
  /** Its picture: shown small over the tag on hover. */
  assetId?: string | null | undefined;
  /** First thing in a message bubble: it sits close to the bubble's edge, like a chip in it. */
  lead?: boolean;
  /** In running text (a reply): as tall as the line, so the lines keep their rhythm. */
  inline?: boolean;
  title?: string;
  label?: string;
  onClick?: (() => void) | undefined;
}) {
  const [rect, setRect] = useState<DOMRect | null>(null);
  return (
    <>
      <button
        type="button"
        title={title}
        aria-label={label ?? `@${alias}`}
        data-mention={alias}
        onClick={onClick}
        style={{ "--tag": tagColor(kind, alias, contentType) } as CSSProperties}
        onMouseEnter={(event) => setRect(event.currentTarget.getBoundingClientRect())}
        onMouseLeave={() => setRect(null)}
        className={cn(
          // Taller than the line, without making the line taller: the negative margins take it back.
          "inline-flex items-center gap-1.5 rounded-full bg-[color-mix(in_srgb,var(--tag)_14%,transparent)] align-middle font-medium text-fg transition-colors duration-150 hover:bg-[color-mix(in_srgb,var(--tag)_26%,transparent)]",
          inline ? "mx-0.5 h-[24px] px-2.5" : "-my-1 mr-1 h-[30px] px-3.5",
          !inline && (lead ? "-ml-2" : "ml-0.5"),
        )}
      >
        <MentionIcon
          kind={kind}
          alias={alias}
          contentType={contentType}
          className="text-[var(--tag)]"
        />
        {alias}
      </button>
      {rect && assetId && <MentionPreview rect={rect} src={assetUrl(assetId)} />}
    </>
  );
}
