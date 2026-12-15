// Roles (2026-12-14, Ayarlar → Kullanıcılar ve roller): the two fixed roles, Admin and Müşteri, and
// their permissions; who may manage accounts.
import { useQuery } from "@tanstack/react-query";
import { useApi } from "../../lib/api.ts";
import { isHostUp, useHost } from "../../state/studio.tsx";
import { isOwner } from "../access/access.ts";
import { useAccess } from "../access/use-access.tsx";
import { canCreateAccounts } from "./credentials.ts";

export const rolesKey = ["roles", "all"] as const;

/** Kullanıcılar ve roller: the owner, on the Mac in local mode (accounts are the Mac's). */
export function useCanManageUsers(): boolean {
  const owner = isOwner(useAccess());
  return owner && canCreateAccounts(useHost());
}

export function useRoles(allowed = true) {
  const api = useApi();
  const up = isHostUp(useHost());
  return useQuery({
    queryKey: rolesKey,
    queryFn: async () => (await api.roles.list()).items,
    enabled: up && allowed,
    staleTime: 15_000,
  });
}
