// Server data of the media library: a brand's assets, uploads and AI image requests.
import type { Asset, AssetKind, AssetList, Job } from "@studio/contract";
import {
  type InfiniteData,
  keepPreviousData,
  type QueryClient,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { describeError, useApi } from "../../lib/api.ts";
import { fetchAllPages } from "../../lib/paging.ts";
import { useAppStore } from "../../state/app-store.ts";
import { isHostUp, useHost } from "../../state/studio.tsx";
import { useRefreshOnJobs } from "../job-refresh.ts";
import {
  filterMatches,
  type ImageRequestForm,
  imageRequestPayload,
  type MediaFilter,
} from "./media-model.ts";

export const mediaKeys = {
  all: ["media"] as const,
  assets: (brandId: string | null) => ["media", "assets", brandId] as const,
  /** Paged library lists (Medya, the AI reference picker): by brand, then kind filter and search. */
  library: (brandId: string | null) => ["media", "library", brandId] as const,
  libraryPage: (brandId: string | null, filter: MediaFilter, query: string) =>
    ["media", "library", brandId, filter, query] as const,
  trashed: (brandId: string | null) => ["media", "trashed", brandId] as const,
  similar: (assetId: string | null) => ["media", "similar", assetId] as const,
};

/**
 * The brand's library (`library=true`, V-08): every file the owner picks from, without the
 * renders and canvas documents Studio writes for each post. Pickers (image slots, brand kit,
 * the side panel) read it whole.
 */
export function useBrandAssets(brandId: string | null) {
  const api = useApi();
  const up = isHostUp(useHost());
  // A finished image generation (or render) adds assets.
  useRefreshOnJobs(["image.generate", "content.render"], brandId, [mediaKeys.assets(brandId)]);
  // Tagging (N12) adds what Vision read; a backfill job has no brand, so any of them counts.
  useRefreshOnJobs(["media.analyze"], null, [mediaKeys.assets(brandId)]);
  return useQuery({
    queryKey: mediaKeys.assets(brandId),
    queryFn: (): Promise<Asset[]> =>
      fetchAllPages((cursor) =>
        api.assets.list({
          brandId: brandId as string,
          library: true,
          limit: 100,
          ...(cursor ? { cursor } : {}),
        }),
      ),
    enabled: up && brandId !== null,
    staleTime: 15_000,
  });
}

/** The server's kind for a filter ("Görseller" holds pictures and logos: filtered here). */
const FILTER_KIND: Record<MediaFilter, AssetKind | undefined> = {
  all: undefined,
  images: undefined,
  videos: "video",
  documents: "document",
};

/**
 * The library a page at a time, newest first, searched on the server (`q`: names, tags, text,
 * colours: N12) and filtered by kind; the next page loads as the list scrolls (`loadMore`).
 */
export function useLibraryAssets(
  brandId: string | null,
  { filter = "all", query = "", enabled = true }: LibraryOptions = {},
) {
  const api = useApi();
  const up = isHostUp(useHost());
  const q = query.trim();
  useRefreshOnJobs(["image.generate", "content.render"], brandId, [mediaKeys.library(brandId)]);
  useRefreshOnJobs(["media.analyze"], null, [mediaKeys.library(brandId)]);
  const result = useInfiniteQuery({
    queryKey: mediaKeys.libraryPage(brandId, filter, q),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }): Promise<AssetList> => {
      const kind = FILTER_KIND[filter];
      return api.assets.list({
        brandId: brandId as string,
        library: true,
        limit: 60,
        ...(kind ? { kind } : {}),
        ...(q ? { q } : {}),
        ...(pageParam ? { cursor: pageParam } : {}),
      });
    },
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: up && brandId !== null && enabled,
    staleTime: 15_000,
    placeholderData: keepPreviousData,
  });
  const { data, hasNextPage, isFetchingNextPage, fetchNextPage } = result;
  const assets = useMemo(
    () =>
      (data?.pages ?? [])
        .flatMap((p) => p.items)
        .filter((a) => !a.deletedAt && filterMatches(filter, a.kind)),
    [data, filter],
  );
  const loadMore = useCallback(() => {
    if (hasNextPage && !isFetchingNextPage) void fetchNextPage();
  }, [hasNextPage, isFetchingNextPage, fetchNextPage]);
  return { ...result, assets, loadMore, hasMore: hasNextPage };
}

export interface LibraryOptions {
  filter?: MediaFilter;
  /** Server search (debounce it while typing). */
  query?: string;
  enabled?: boolean;
}

/**
 * Asks for the next page while the end of the list is within `margin` px of the scroller's
 * bottom: on scroll, and after every load (a short page, or one mostly filtered away, asks again;
 * so does a list not drawn because nothing loaded so far matched).
 */
export function useLoadMoreOnScroll(
  scrollRef: RefObject<HTMLElement | null>,
  loadMore: () => void,
  /** Changes whenever more items arrived (e.g. their count). */
  loaded: unknown,
  margin = 600,
) {
  const latest = useRef(loadMore);
  latest.current = loadMore;
  // `loaded` is a dependency on purpose: the end is checked again after each page.
  useEffect(() => {
    const el = scrollRef.current;
    // No list drawn yet (everything loaded so far was filtered away): keep asking.
    if (!el) {
      latest.current();
      return;
    }
    const check = () => {
      if (el.scrollHeight - el.scrollTop - el.clientHeight < margin) latest.current();
    };
    check();
    el.addEventListener("scroll", check, { passive: true });
    return () => el.removeEventListener("scroll", check);
  }, [scrollRef, margin, loaded]);
}

/** Drop a file from the cached library lists (after it went to the trash). */
export function removeFromLibrary(queryClient: QueryClient, brandId: string, assetId: string) {
  queryClient.setQueryData<Asset[]>(mediaKeys.assets(brandId), (list) =>
    list?.filter((a) => a.id !== assetId),
  );
  queryClient.setQueriesData<InfiniteData<AssetList>>(
    { queryKey: mediaKeys.library(brandId) },
    (data) =>
      data && {
        ...data,
        pages: data.pages.map((p) => ({ ...p, items: p.items.filter((a) => a.id !== assetId) })),
      },
  );
}

export function useTrashedAssets(brandId: string | null, enabled = true) {
  const api = useApi();
  const up = isHostUp(useHost());
  return useQuery({
    queryKey: mediaKeys.trashed(brandId),
    queryFn: (): Promise<Asset[]> =>
      fetchAllPages((cursor) =>
        api.assets.list({
          brandId: brandId as string,
          trashed: "only",
          deleted: "only",
          limit: 100,
          ...(cursor ? { cursor } : {}),
        } as Parameters<typeof api.assets.list>[0]),
      ),
    enabled: up && brandId !== null && enabled,
    staleTime: 15_000,
  });
}

/** "Benzerleri" (N12): the brand's pictures that look like `assetId`, nearest first. */
export function useSimilarAssets(assetId: string | null) {
  const api = useApi();
  const up = isHostUp(useHost());
  return useQuery({
    queryKey: mediaKeys.similar(assetId),
    queryFn: () => api.assets.similar(assetId as string, { limit: 24 }),
    enabled: up && assetId !== null,
    staleTime: 30_000,
  });
}

/** Upload files into the brand's library; `uploading` counts the files still on their way. */
export function useUploadAssets(brandId: string | null) {
  const api = useApi();
  const queryClient = useQueryClient();
  const showToast = useAppStore((s) => s.showToast);
  const [uploading, setUploading] = useState(0);
  const upload = useCallback(
    async (files: File[]) => {
      if (!brandId || files.length === 0) return;
      setUploading((n) => n + files.length);
      let failed = 0;
      for (const file of files) {
        try {
          const asset = await api.assets.upload({ file, brandId, source: "upload" });
          queryClient.setQueryData<Asset[]>(mediaKeys.assets(brandId), (list) =>
            list ? [asset, ...list.filter((a) => a.id !== asset.id)] : list,
          );
        } catch (error) {
          failed += 1;
          showToast({ message: `${file.name}: ${describeError(error)}`, tone: "danger" });
        } finally {
          setUploading((n) => n - 1);
        }
      }
      if (failed < files.length) {
        void queryClient.invalidateQueries({ queryKey: mediaKeys.assets(brandId) });
        void queryClient.invalidateQueries({ queryKey: mediaKeys.library(brandId) });
      }
    },
    [api, brandId, queryClient, showToast],
  );
  return { upload, uploading };
}

/** Start an `image.generate` job; resolves to the job, or throws a Turkish reason. */
export function useGenerateImage(brandId: string | null) {
  const api = useApi();
  return useCallback(
    async (form: ImageRequestForm): Promise<Job> => {
      if (!brandId) throw new Error("Önce bir marka seç.");
      const request = imageRequestPayload(form);
      if (!request.ok) throw new Error(request.reason);
      return api.jobs.create({ type: "image.generate", brandId, payload: request.payload });
    },
    [api, brandId],
  );
}
