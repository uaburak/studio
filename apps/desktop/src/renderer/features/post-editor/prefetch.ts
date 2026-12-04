// The post editor readied before "Düzenle" (the Mac app; the web build has no canvas):
//
//   - `warmEditor()`: once per app run, when the app is idle on the posts screen, the editor's code
//     (the lazily loaded workspace with Wecra's editor) is loaded and Wecra's engine compiled
//     (wecra/warm.ts) — the first open pays for neither;
//   - `usePostPrefetch(card)`: the post being looked at (selected on the board, shown in the
//     preview) — its brand's kit is read (one small request, skipped while fresh) and, in cloud
//     mode, its Wecra document and the pictures it refers to are fetched into this Mac's media
//     cache by the main process (main/cloud/media-prefetch.ts): a few files at a time, at low
//     priority, once per version; another post looked at cancels it (main runs one at a time),
//     leaving the posts screen without opening the post too.
import type { ContentVersion } from "@studio/contract";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { useApi } from "../../lib/api.ts";
import { bridge } from "../../lib/bridge.ts";
import { platformKind } from "../../lib/platform.ts";
import { usePostsStore } from "../posts/store.ts";
import { brandProfileQuery } from "./kit-query.ts";
import { wecraVendored } from "./wecra/vendored.ts";

let warming: Promise<void> | null = null;

const idle = (run: () => void, timeout: number) => {
  if (typeof requestIdleCallback === "function") requestIdleCallback(run, { timeout });
  else setTimeout(run, timeout);
};

/** The editor's code and Wecra's engine, loaded once while the app is idle (Mac app only). */
export function warmEditor(): void {
  if (warming || platformKind() !== "electron" || !wecraVendored) return;
  warming = new Promise<void>((resolve) => {
    idle(() => {
      const started = performance.now();
      void import("./workspace.tsx")
        .then((m) => (m as { warmEngine?: () => Promise<void> }).warmEngine?.())
        .then(() => {
          // For a profiler or the benchmark (scripts/acilis-olcumu): when and how long.
          performance.measure("studio:warm", { start: started, end: performance.now() });
        })
        .catch(() => {
          // The first open loads them as before.
        })
        .finally(resolve);
    }, 4000);
  });
}

/** The pictures an HTML version's slides show (`/media/<asset>.<ext>`), each once. */
export function slideMediaAssets(slides: readonly { html: string }[]): string[] {
  const ids = new Set<string>();
  for (const slide of slides)
    for (const m of slide.html.matchAll(/\/media\/([A-Za-z0-9_-]{1,128})\.[A-Za-z0-9]{2,5}\b/g))
      if (m[1]) ids.add(m[1]);
  return [...ids];
}

/** Versions fetched ahead in this app run (looked at again: nothing goes out). */
const prefetched = new Set<string>();

/** The brand's kit for the editor, read now unless it is fresh. */
export function prefetchBrandKit(
  queryClient: QueryClient,
  api: Parameters<typeof brandProfileQuery>[0],
  brandId: string,
): void {
  void queryClient.prefetchQuery(brandProfileQuery(api, brandId)).catch(() => {});
}

/** Versions being fetched ahead now (asked again meanwhile: nothing more goes out). */
const inFlight = new Set<string>();

/**
 * A version's Wecra document and pictures (an HTML version's pictures) fetched into the media
 * cache — cloud mode, once per version; also when "Düzenle" is pressed, so the document's download
 * starts while the editor's code loads (the editor's own request then waits for it).
 */
export function prefetchPostMedia(
  version: Pick<ContentVersion, "id" | "slides" | "editorDocument"> | null | undefined,
): void {
  const media = platformKind() === "electron" ? bridge().media : undefined;
  if (!media || !version || prefetched.has(version.id) || inFlight.has(version.id)) return;
  const documentAssetId = version.editorDocument?.assetId ?? null;
  const assetIds = documentAssetId ? [] : slideMediaAssets(version.slides);
  if (!documentAssetId && assetIds.length === 0) return;
  inFlight.add(version.id);
  void media
    .prefetch({ key: version.id, ...(documentAssetId ? { documentAssetId } : { assetIds }) })
    .then((result) => {
      if (result && !result.cancelled && result.failed === 0) prefetched.add(version.id);
    })
    .catch(() => {})
    .finally(() => inFlight.delete(version.id));
}

/** Readies the post looked at for "Düzenle" (see the top); null: none. */
export function usePostPrefetch(
  card: { content: { brandId: string }; version: ContentVersion | null } | null,
): void {
  const api = useApi();
  const queryClient = useQueryClient();
  const version = card?.version ?? null;
  const brandId = card?.content.brandId ?? null;
  const versionId = version?.id ?? null;
  const latest = useRef(version);
  latest.current = version;
  useEffect(() => {
    if (!versionId || !brandId || platformKind() !== "electron") return;
    // A moment on the post (moving through the board with the keys asks for nothing).
    const timer = setTimeout(() => {
      prefetchBrandKit(queryClient, api, brandId);
      prefetchPostMedia(latest.current);
    }, 250);
    return () => {
      clearTimeout(timer);
      // Another post (or none) looked at: this one's downloads stop — unless it was opened,
      // then the editor needs them. (Another post's prefetch is left: the key is this one's.)
      if (!usePostsStore.getState().opened)
        void bridge()
          .media?.cancelPrefetch(versionId)
          .catch(() => {});
    };
  }, [versionId, brandId, api, queryClient]);
}
