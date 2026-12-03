// Server data of the music library (Medya → Müzik, the Reels editor's "Müzik"): the brand's and
// the general tracks, uploads, tags, deletes and "Müzik üret" (a `music.generate` job). A track's
// BPM and length arrive with its `music.analyze` job; the list refreshes when one ends.
import type { Job, MusicTrack, MusicTrackList, MusicTrackUpdate } from "@studio/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import { describeError, useApi } from "../../lib/api.ts";
import { useAppStore } from "../../state/app-store.ts";
import { isHostUp, useHost } from "../../state/studio.tsx";
import { useRefreshOnJobs } from "../job-refresh.ts";
import { audioUploadFile, type MusicGenerateForm, musicGenerateRequest } from "./music-model.ts";

export const musicKeys = {
  all: ["music"] as const,
  tracks: (brandId: string | null) => ["music", "tracks", brandId] as const,
};

/** `<audio src>` of a track (same origin, like `assetUrl`). */
export function musicTrackUrl(trackId: string): string {
  return `/api/music/tracks/${encodeURIComponent(trackId)}/content`;
}

/** The brand's tracks and the general ones (newest first). */
export function useMusicTracks(brandId: string | null, enabled = true) {
  const api = useApi();
  const up = isHostUp(useHost());
  // Measuring a new track (brandless for general ones) and generating add to the list.
  useRefreshOnJobs(["music.analyze", "music.generate"], null, [musicKeys.tracks(brandId)]);
  return useQuery({
    queryKey: musicKeys.tracks(brandId),
    queryFn: (): Promise<MusicTrackList> => api.music.list(brandId ? { brandId } : undefined),
    enabled: up && brandId !== null && enabled,
    staleTime: 15_000,
  });
}

function patchList(
  list: MusicTrackList | undefined,
  fn: (items: MusicTrack[]) => MusicTrack[],
): MusicTrackList | undefined {
  return list ? { ...list, items: fn(list.items) } : list;
}

/** Upload audio files as tracks (`global`: the general library, the owner only). */
export function useUploadTracks(brandId: string | null) {
  const api = useApi();
  const queryClient = useQueryClient();
  const showToast = useAppStore((s) => s.showToast);
  const [uploading, setUploading] = useState(0);
  const upload = useCallback(
    async (files: File[], global = false) => {
      if (!brandId || files.length === 0) return;
      setUploading((n) => n + files.length);
      for (const original of files) {
        try {
          const file = audioUploadFile(original);
          if (!file) throw new Error("Yalnızca MP3, M4A, AAC ya da WAV yüklenebilir.");
          const track = await api.music.upload({
            file,
            brandId,
            scope: global ? "global" : "brand",
          });
          queryClient.setQueryData<MusicTrackList>(musicKeys.tracks(brandId), (list) =>
            patchList(list, (items) => [track, ...items.filter((t) => t.id !== track.id)]),
          );
        } catch (error) {
          showToast({ message: `${original.name}: ${describeError(error)}`, tone: "danger" });
        } finally {
          setUploading((n) => n - 1);
        }
      }
      void queryClient.invalidateQueries({ queryKey: musicKeys.all });
    },
    [api, brandId, queryClient, showToast],
  );
  return { upload, uploading };
}

/** Save a track's tags; resolves to the saved track (throws a Turkish reason). */
export function useUpdateTrack(brandId: string | null) {
  const api = useApi();
  const queryClient = useQueryClient();
  return useCallback(
    async (id: string, patch: MusicTrackUpdate): Promise<MusicTrack> => {
      const track = await api.music.update(id, patch);
      queryClient.setQueryData<MusicTrackList>(musicKeys.tracks(brandId), (list) =>
        patchList(list, (items) => items.map((t) => (t.id === id ? track : t))),
      );
      void queryClient.invalidateQueries({ queryKey: musicKeys.all });
      return track;
    },
    [api, brandId, queryClient],
  );
}

/** Remove a track from the library (its file goes to the media trash). */
export function useDeleteTrack(brandId: string | null) {
  const api = useApi();
  const queryClient = useQueryClient();
  return useCallback(
    async (id: string): Promise<void> => {
      await api.music.delete(id);
      queryClient.setQueryData<MusicTrackList>(musicKeys.tracks(brandId), (list) =>
        patchList(list, (items) => items.filter((t) => t.id !== id)),
      );
      void queryClient.invalidateQueries({ queryKey: musicKeys.all });
    },
    [api, brandId, queryClient],
  );
}

/** Start a `music.generate` job; resolves to the job, or throws a Turkish reason. */
export function useGenerateMusic(brandId: string | null) {
  const api = useApi();
  return useCallback(
    async (form: MusicGenerateForm): Promise<Job> => {
      if (!brandId) throw new Error("Önce bir marka seç.");
      const request = musicGenerateRequest(brandId, form);
      if (!request.ok) throw new Error(request.reason);
      return api.music.generate(request.request);
    },
    [api, brandId],
  );
}
