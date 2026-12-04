// Marka → Kullanıcılar and the brand's monthly AI cap (packages/contract auth.ts BrandUser,
// ai.ts BrandAiSpend): the queries, the calls, and the pure parts (labels, who may do what,
// the invite's code and link). Invite tokens live only in the answer that carried them: never
// cached, never logged.
import type {
  BrandAiSpend,
  BrandUser,
  BrandUserCreate,
  BrandUserCreated,
  BrandUserRole,
  UserStatus,
} from "@studio/contract";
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

export const BRAND_ROLE_LABEL: Record<BrandUserRole, string> = {
  member: "Admin",
  client: "Müşteri",
};

/** Whether the account sees the brand's Kullanıcılar tab at all. */
export function canSeeUsersTab(access: Access): boolean {
  return can(access, "users.manage") || can(access, "brand.clients.manage");
}

/** Roles the account may add (an Admin: customers only). */
export function addableRoles(access: Access): BrandUserRole[] {
  return can(access, "users.manage") || can(access, "brand.admins.manage")
    ? ["member", "client"]
    : ["client"];
}

/** Whether the account may re-invite / remove this user (an Admin: other customers only). */
export function canManageUser(access: Access, user: BrandUser): boolean {
  if (access.userId && user.id === access.userId) return false;
  if (user.role === "client") return canSeeUsersTab(access);
  if (user.role === "member")
    return can(access, "users.manage") || can(access, "brand.admins.manage");
  return false;
}

/** Changing roles is the owner's alone. */
export function canChangeRole(access: Access, user: BrandUser): boolean {
  return can(access, "users.manage") && user.role !== "owner" && user.id !== access.userId;
}

/** The link the customer app opens (`ClientInvite.token` reads the code out of it). */
export function inviteLink(token: string): string {
  return `studio://invite?token=${token}`;
}

/** "28 Kas 14:30" in Istanbul time. */
export function inviteExpiry(iso: string): string {
  return new Date(iso).toLocaleString("tr-TR", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Europe/Istanbul",
  });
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

export function useBrandUserActions(brandId: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  const refresh = () => queryClient.invalidateQueries({ queryKey: brandUserKeys.list(brandId) });
  return {
    /** With a username and password: active at once (`invite: null`); with an e-mail: invited. */
    async add(input: BrandUserCreate): Promise<BrandUserCreated> {
      const result = await api.brandUsers.create(brandId, input);
      void refresh();
      return result;
    },
    /** A new password set for the account: its sessions end. */
    async setPassword(userId: string, password: string) {
      await api.brandUsers.setPassword(brandId, userId, { password });
      await refresh();
    },
    async reinvite(userId: string) {
      const result = await api.brandUsers.invite(brandId, userId);
      void refresh();
      return result;
    },
    async setRole(userId: string, role: BrandUserRole) {
      await api.brandUsers.update(brandId, userId, { role });
      await refresh();
    },
    async remove(userId: string) {
      await api.brandUsers.remove(brandId, userId);
      await refresh();
    },
  };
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
