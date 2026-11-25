// Server data of Marka → Seri (Faz S): the brand's series profile (families, rhythm, the next
// post's place), the owner's corrections and "Yeniden hesapla". A finished
// `brand.series_profile` job refreshes it.
import type { BrandSeriesProfile, SeriesSettingsPut } from "@studio/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useApi } from "../../lib/api.ts";
import { isHostUp, useHost } from "../../state/studio.tsx";
import { useRefreshOnJobs } from "../job-refresh.ts";

export const seriesKeys = {
  profile: (brandId: string | null) => ["brand", "series", brandId] as const,
};

export function useSeriesProfile(brandId: string | null) {
  const api = useApi();
  const up = isHostUp(useHost());
  useRefreshOnJobs(["brand.series_profile"], brandId, [seriesKeys.profile(brandId)]);
  return useQuery({
    queryKey: seriesKeys.profile(brandId),
    queryFn: (): Promise<BrandSeriesProfile> => api.brandSeries.get(brandId as string),
    enabled: up && brandId !== null,
    staleTime: 30_000,
  });
}

export function useSeriesActions(brandId: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  return {
    putSettings: async (input: SeriesSettingsPut) => {
      const saved = await api.brandSeries.putSettings(brandId, input);
      queryClient.setQueryData(seriesKeys.profile(brandId), saved);
      return saved;
    },
    refresh: () => api.brandSeries.refresh(brandId),
  };
}
