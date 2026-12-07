// Who is signed in and what the app shows them (roles of 2026-11-27, packages/contract auth.ts):
// - "Süper admin" (`owner`): everything (local mode is always this: the Mac itself);
// - "Admin" (`member`): the owner's surface for the brands given to the account, no global
//   settings, no new brands, no other users, no OAuth account connecting;
// - "Müşteri" (`client`): the customer surface (/api/client/*), its own simple app.
// The server enforces all of it on its own; this only shapes the screens, so no section asks for
// something that would answer 403. Pure (tested without views).
import type { AccessCapability, AccessInfo, AuthMe, UserRole } from "@studio/contract";
import type { CloudRole } from "../../../shared/cloud-ipc.ts";
import type { SectionId } from "../settings/catalog.ts";

/** react-query key of `GET /api/auth/me` (cloud mode). */
export const ME_QUERY_KEY = ["auth", "me"] as const;

export interface Access {
  /** Cloud mode (the page talks to the cloud API with a signed-in account). */
  cloud: boolean;
  /** False while cloud mode's `GET /api/auth/me` has not answered yet. */
  ready: boolean;
  role: UserRole;
  /** "Süper admin" | "Admin" | "Müşteri". */
  roleLabel: string;
  userId: string | null;
  name: string;
  email: string;
  /** Every brand (the owner). */
  allBrands: boolean;
  /** The brands the account is limited to (empty with `allBrands`). */
  brandIds: readonly string[];
  brands: readonly { id: string; name: string }[];
  capabilities: ReadonlySet<AccessCapability>;
}

const OWNER_CAPABILITIES: readonly AccessCapability[] = [
  "owner.settings",
  "brands.create",
  "studio",
  "users.manage",
  "brand.clients.manage",
  "brand.admins.manage",
  "brand.spend.read",
  "brand.spend.cap",
];

const ROLE_LABELS: Record<UserRole, string> = {
  owner: "Süper admin",
  member: "Admin",
  client: "Müşteri",
};

/** Local mode: the Mac itself, the owner with every capability (nothing to ask). */
export const LOCAL_ACCESS: Access = {
  cloud: false,
  ready: true,
  role: "owner",
  roleLabel: ROLE_LABELS.owner,
  userId: null,
  name: "",
  email: "",
  allBrands: true,
  brandIds: [],
  brands: [],
  capabilities: new Set(OWNER_CAPABILITIES),
};

/** What a role may do before `/me` answers (or from an older server without `access`). */
function fallbackCapabilities(role: UserRole): AccessCapability[] {
  if (role === "owner") return [...OWNER_CAPABILITIES];
  if (role === "member") return ["studio", "brand.clients.manage", "brand.spend.read"];
  return ["client"];
}

/**
 * The access of cloud mode: from `/me` once it answered, else from the role the main process
 * started with (`HostSnapshot.cloud.role`), not ready yet.
 */
export function accessOf(me: AuthMe | null | undefined, startRole: CloudRole | undefined): Access {
  if (!me) {
    const role = startRole ?? "owner";
    return {
      cloud: true,
      ready: false,
      role,
      roleLabel: ROLE_LABELS[role],
      userId: null,
      name: "",
      email: "",
      allBrands: role === "owner",
      brandIds: [],
      brands: [],
      capabilities: new Set(fallbackCapabilities(role)),
    };
  }
  const info: AccessInfo | undefined = (me as Partial<AuthMe>).access;
  const role = info?.role ?? me.user.role;
  const brands = info?.brands ?? [];
  return {
    cloud: true,
    ready: true,
    role,
    roleLabel: info?.roleLabel || ROLE_LABELS[role],
    userId: me.user.id,
    name: me.user.name,
    // What the account signs in with: its username, else its e-mail.
    email: me.user.username ?? me.user.email ?? "",
    allBrands: info?.allBrands ?? role === "owner",
    brandIds: info ? brands.map((b) => b.id) : me.user.brandIds,
    brands,
    capabilities: new Set(info?.capabilities ?? fallbackCapabilities(role)),
  };
}

export function can(access: Access, capability: AccessCapability): boolean {
  return access.capabilities.has(capability);
}

export const isOwner = (access: Access) => access.role === "owner";
export const isAdmin = (access: Access) => access.role === "member";
export const isClient = (access: Access) => access.role === "client";

/**
 * "Şimdi güncelle / yenile" (comments, statistics): the owner, and an Admin for one of its own
 * brands (always sent with `brandId` / `contentId`; the server reads only that brand's accounts).
 */
export function canSyncEngagement(access: Access, brandId?: string | null): boolean {
  if (access.role === "owner") return true;
  if (access.role !== "member") return false;
  return brandId === undefined || brandAllowed(access, brandId);
}

/**
 * Who and what the cached data belongs to: another account, role or brand set means every
 * cached answer may belong to someone else (state/access-watcher clears them). Null: unknown.
 */
export function scopeKey(access: Access): string | null {
  if (!access.cloud) return "local";
  if (!access.ready) return null;
  const brands = access.allBrands ? "*" : [...access.brandIds].sort().join(",");
  return `${access.userId ?? "?"}|${access.role}|${brands}`;
}

/** Whether a brand is one the account may open (the owner: every brand). */
export function brandAllowed(access: Access, brandId: string | null | undefined): boolean {
  if (!brandId) return false;
  return access.allBrands || access.brandIds.includes(brandId);
}

/**
 * Settings sections an Admin does not see: AI keys and preferences, the global budget, cloud
 * publishing, this Mac's devices, the host / worker / maintenance (Gelişmiş) and the workers'
 * tokens. "Hesap" (sign
 * out, password) takes Gelişmiş's place for them.
 */
export const ADMIN_HIDDEN_SECTIONS: ReadonlySet<SectionId> = new Set<SectionId>([
  "ai",
  "usage",
  "publishing",
  "devices",
  "advanced",
  "workerTokens",
  // Every account of every brand: the owner's (an Admin adds customers in Marka → Kullanıcılar).
  "users",
  // The owner's computer's Google sign-in (an Admin's "Hesap" is the cloud account).
  "google",
  // The Mac's output folder (Genel) is the owner's.
  "general",
]);

/** Sections for the owner (Gelişmiş holds the cloud account) and the local Mac. */
export const OWNER_ONLY_SECTIONS: ReadonlySet<SectionId> = new Set<SectionId>(["account"]);

/** The settings sections this account does not see. */
export function hiddenSections(access: Access): ReadonlySet<SectionId> {
  if (access.role === "owner") return OWNER_ONLY_SECTIONS;
  return ADMIN_HIDDEN_SECTIONS;
}

/** The note in place of an OAuth connect button for an Admin. */
export const OWNER_CONNECT_NOTE = "Bu bağlantıyı sahibin yapması gerekiyor.";
