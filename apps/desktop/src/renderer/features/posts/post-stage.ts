// How a post being made is drawn by its stage (2026-12-10, Burak's Figma "Sohbette üretim
// akışı"), for the chat's post cells and an accepted plan's tiles alike: in line grey; its
// design purple; once the design is in, the design itself over its picture's place (the
// picture's orange gradient there, or the picture waiting for its approval); its placing and
// checks a teal scan over it. components/chat/frame.tsx draws it.
import { useEffect, useState } from "react";
import type { FrameTone } from "../../components/chat/frame.tsx";
import { assetUrl } from "../../lib/api.ts";
import { designOverlay } from "../../lib/design-overlay.ts";
import type { PostStage } from "../../lib/turns.ts";
import { useContentApprovals } from "../approvals/approvals-data.ts";

export interface PostFrameInput {
  contentId: string | null;
  /** Its jobs are followed here (an earlier place of a post shows it as it is). */
  live: boolean;
  /** In line, being made, or neither. */
  state: "queued" | "making" | null;
  stage: PostStage | null;
  failed: boolean;
  /** Its cover's asset, and its first slide's HTML (a Wecra slide says its slot's fills). */
  cover: string | null;
  html: string | null;
}

export interface PostFrame {
  tone: FrameTone | null;
  /** The design without its picture, over the picture's place (null: not layered). */
  design: string | null;
  /** The picture waiting for its approval, in the design's slot. */
  slot: string | null;
  scan: boolean;
  /** Its cover is the finished post (its caption and the viewer). */
  ready: boolean;
  /** Its picture waits for the owner's approval (nothing at work). */
  awaitsApproval: boolean;
}

export function usePostFrame(input: PostFrameInput): PostFrame {
  const { live, state, failed, cover } = input;
  const stage = state === "making" ? input.stage : null;
  const design = useDesignOverlay(live && cover ? assetUrl(cover) : null, input.html);
  const approvals = useContentApprovals(input.contentId, live && design !== null);
  const waiting = (approvals.data ?? []).find(
    (a) => a.status === "pending" && a.slotId !== null && a.assetIds.length > 0,
  );
  const slot = waiting ? assetUrl(waiting.assetIds[0] as string) : null;
  const layered =
    !failed && design !== null && (stage === "picture" || stage === "checks" || slot !== null);
  const tone: FrameTone | null = failed
    ? "stuck"
    : state === "queued"
      ? "waiting"
      : layered || (stage === "checks" && cover)
        ? null
        : state === "making"
          ? stage === "design"
            ? "design"
            : "making"
          : null;
  return {
    tone,
    design: layered ? design : null,
    slot: layered ? slot : null,
    scan: !failed && stage === "checks",
    ready: !tone && !layered && stage !== "checks",
    awaitsApproval: layered && slot !== null && stage === null,
  };
}

/** The design of the post's render without its picture (lib/design-overlay.ts), or null. */
function useDesignOverlay(render: string | null, html: string | null): string | null {
  const [made, setMade] = useState<{ key: string; url: string | null } | null>(null);
  const key = render && html ? render : null;
  useEffect(() => {
    if (!key || !html) return;
    let live = true;
    void designOverlay(key, html).then((url) => {
      if (live) setMade({ key, url });
    });
    return () => {
      live = false;
    };
  }, [key, html]);
  return made && made.key === key ? made.url : null;
}
