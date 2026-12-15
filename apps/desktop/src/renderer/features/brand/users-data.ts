// Marka → Erişim: the brand's people (read only, packages/contract auth.ts BrandUser) and its
// monthly AI cap (ai.ts BrandAiSpend): the queries, the calls and the pure parts. Accounts are
// changed in Ayarlar → Kullanıcılar ve roller (settings/sections/users.tsx).
import type { BrandAiSpend, UserStatus } from "@studio/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { TagTone } from "../../components/ui/controls.tsx";
import { useApi } from "../../lib/api.ts";
import { isHostUp, useHost } from "../../state/studio.tsx";
import { type Access, can } from "../access/access.ts";

export const brandUserKeys = {
  list: (brandId: string) => ["brand-users", brandId] as const,
  spend: (brandId: string) => ["brand-ai-spend", brandId] as const,
};

export const USER_STATUS_LABEL: Record<UserStatus, string> = {
  invited: "Davet bekliyor",
  active: "Aktif",
  disabled: "Devre dışı",
};

export const USER_STATUS_TONE: Record<UserStatus, TagTone> = {
  invited: "warning",
  active: "success",
  disabled: "neutral",
};

/** Whether the account sees the brand's people (Erişim → Kullanıcılar): the owner only. */
export function canSeeUsersTab(access: Access): boolean {
  return can(access, "users.manage");
}

export function useBrandUsers(brandId: string, enabled = true) {
  const api = useApi();
  const up = isHostUp(useHost());
  return useQuery({
    queryKey: brandUserKeys.list(brandId),
    queryFn: async () => (await api.brandUsers.list(brandId)).items,
    enabled: up && enabled,
    staleTime: 15_000,
  });
}

export function useBrandSpend(brandId: string, enabled = true) {
  const api = useApi();
  const up = isHostUp(useHost());
  return useQuery({
    queryKey: brandUserKeys.spend(brandId),
    queryFn: () => api.brandUsers.aiSpend(brandId, { tzOffset: new Date().getTimezoneOffset() }),
    enabled: up && enabled,
    staleTime: 30_000,
  });
}

export function useSetBrandCap(brandId: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  return async (monthlyUsd: number | null): Promise<BrandAiSpend> => {
    const spend = await api.brandUsers.setAiCap(brandId, { monthlyUsd });
    queryClient.setQueryData(brandUserKeys.spend(brandId), spend);
    return spend;
  };
}

/** "$12,40" */
export function usd(value: number): string {
  return `$${value.toLocaleString("tr-TR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** The cap's one line ("Bu ay $4,20 / $50,00 · %8"), or the spend alone without a cap. */
export function spendLine(spend: BrandAiSpend): string {
  const used = usd(spend.month.costUsd);
  if (spend.monthlyCapUsd === null) return `Bu ay ${used} · tavan yok`;
  const percent = spend.usedPercent === null ? "" : ` · %${Math.round(spend.usedPercent)}`;
  return `Bu ay ${used} / ${usd(spend.monthlyCapUsd)}${percent}`;
}

/** A typed cap: "50", "50,5", "$50" → 50.5; "" → null (no cap); invalid → undefined. */
export function parseCap(text: string): number | null | undefined {
  const t = text.trim().replace(/^\$/, "").replace(",", ".");
  if (!t) return null;
  const n = Number(t);
  if (!Number.isFinite(n) || n < 0 || n > 100_000) return undefined;
  return Math.round(n * 100) / 100;
}
