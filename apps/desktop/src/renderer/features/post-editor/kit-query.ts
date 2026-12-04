// The brand's approved profile (its render kit's tokens) as one query, shared by the editor
// (data.ts `useRenderKitState`) and what readies a post ahead of "Düzenle" (prefetch.ts): a kit
// read on the board is the editor's at once. Kept light: the board's code imports it.
import type { ApiClient, BrandProfile } from "@studio/contract";

export function brandProfileQuery(api: Pick<ApiClient, "brandProfiles">, brandId: string) {
  return {
    queryKey: ["brand", "profile-current", brandId] as const,
    queryFn: async (): Promise<BrandProfile | null> => {
      try {
        return await api.brandProfiles.current(brandId);
      } catch (error) {
        if ((error as { status?: number }).status === 404) return null;
        throw error;
      }
    },
    staleTime: 60_000,
    retry: 1,
  };
}
