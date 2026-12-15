import { z } from "zod";
import { EntityId, Timestamp } from "./common.ts";

/*
 * ROLES AND PERMISSIONS (2026-12-14, "Roller ve yetkiler"). The account's `role` stays its kind:
 * `owner` (Süper admin: everything, no role row), `member` (the agency side) or `client` (the
 * customer side). Each side has one fixed role (Admin, Müşteri) whose permissions say,
 * area by area, what the account may view, create, edit, publish (approve, for customers) and
 * delete. The API checks every request of a member or client session against them
 * (`permissionOfRequest`); the brands an account sees are still its `brandIds`.
 *
 * Areas list only the actions that mean something there; the matrix shows "—" for the others.
 */

export const RoleKind = z.enum(["member", "client"]).meta({ id: "RoleKind" });
export type RoleKind = z.infer<typeof RoleKind>;

export const PermissionAction = z
  .enum(["view", "create", "edit", "publish", "delete"])
  .meta({ id: "PermissionAction" });
export type PermissionAction = z.infer<typeof PermissionAction>;

export const PERMISSION_ACTIONS: readonly PermissionAction[] = [
  "view",
  "create",
  "edit",
  "publish",
  "delete",
];

/** Column titles per side (customers approve instead of publishing). */
export const PERMISSION_ACTION_LABELS: Record<RoleKind, Record<PermissionAction, string>> = {
  member: {
    view: "Görüntüle",
    create: "Oluştur",
    edit: "Düzenle",
    publish: "Yayınla",
    delete: "Sil",
  },
  client: {
    view: "Görüntüle",
    create: "Oluştur",
    edit: "Değişiklik iste",
    publish: "Onayla",
    delete: "Sil",
  },
};

export interface PermissionArea {
  id: string;
  label: string;
  detail?: string;
  /** The actions this area has (others are "—"). */
  actions: readonly PermissionAction[];
}

const ALL: readonly PermissionAction[] = PERMISSION_ACTIONS;

export const AGENCY_AREAS: readonly PermissionArea[] = [
  {
    id: "posts",
    label: "Postlar",
    detail: "Onaylamak, zamanlamak ve yayınlamak “Yayınla” iznidir",
    actions: ALL,
  },
  { id: "plans", label: "Planlar", detail: "Aylık içerik planları", actions: ALL },
  {
    id: "chat",
    label: "Sohbet ajanı",
    detail: "Sohbetler ve üretim işleri",
    actions: ["view", "create", "edit", "delete"],
  },
  {
    id: "media",
    label: "Medya",
    detail: "Görseller, videolar, müzik",
    actions: ["view", "create", "edit", "delete"],
  },
  {
    id: "brand",
    label: "Marka",
    detail: "Marka kiti, ürünler, beceriler, şablonlar, ayarlar",
    actions: ["view", "create", "edit", "delete"],
  },
  {
    id: "comments",
    label: "Yorumlar",
    detail: "Sosyal medya yorumlarına cevap",
    actions: ["view", "create", "edit", "delete"],
  },
  {
    id: "accounts",
    label: "Sosyal hesaplar",
    detail: "Bağlı Instagram, Facebook, LinkedIn hesapları",
    actions: ["view", "create", "edit", "delete"],
  },
  {
    id: "performance",
    label: "Performans",
    detail: "Etkileşim ve en iyi saatler",
    actions: ["view"],
  },
];

export const CLIENT_AREAS: readonly PermissionArea[] = [
  {
    id: "posts",
    label: "Postlar ve takvim",
    detail: "Paylaşılan postlar; onay ve değişiklik isteği",
    actions: ["view", "edit", "publish"],
  },
  { id: "comments", label: "Notlar", detail: "Postlara not bırakma", actions: ["view", "create"] },
  { id: "chat", label: "Sohbet", detail: "Ajansla yazışma", actions: ["view", "create"] },
  {
    id: "uploads",
    label: "Yüklemeler",
    detail: "Ajansa dosya gönderme",
    actions: ["view", "create"],
  },
  { id: "performance", label: "Performans", actions: ["view"] },
];

export function areasOf(kind: RoleKind): readonly PermissionArea[] {
  return kind === "member" ? AGENCY_AREAS : CLIENT_AREAS;
}

/** Area id → the actions allowed there. Missing area: nothing. */
export const RolePermissions = z
  .record(z.string().max(40), z.array(PermissionAction).max(5))
  .meta({ id: "RolePermissions" });
export type RolePermissions = z.infer<typeof RolePermissions>;

/** Every action of every area of a side (the built-in roles' default). */
export function fullPermissions(kind: RoleKind): RolePermissions {
  return Object.fromEntries(areasOf(kind).map((a) => [a.id, [...a.actions]]));
}

/** Only known areas and the actions they have, in a stable order. */
export function cleanPermissions(kind: RoleKind, input: RolePermissions): RolePermissions {
  const out: RolePermissions = {};
  for (const area of areasOf(kind)) {
    const given = new Set(input[area.id] ?? []);
    const kept = area.actions.filter((a) => given.has(a));
    if (kept.length > 0) out[area.id] = kept;
  }
  return out;
}

export function allows(
  permissions: RolePermissions,
  area: string,
  action: PermissionAction,
): boolean {
  return permissions[area]?.includes(action) ?? false;
}

/** The two fixed roles (ids fixed in migration 0190): their permissions change, nothing else. */
export const SYSTEM_ROLE_IDS: Record<RoleKind, string> = {
  member: "role-admin",
  client: "role-client",
};

/*
 * The permissions table of Ayarlar → Kullanıcılar ve roller: one row per plain permission, a
 * checkbox per role (Admin, Müşteri). Each row stands for the area actions it covers on that side;
 * a side without the row shows "—". Ticking a row allows all of them, clearing it removes them.
 */
export interface SimplePermission {
  id: string;
  label: string;
  detail?: string;
  member?: Readonly<Record<string, readonly PermissionAction[]>>;
  client?: Readonly<Record<string, readonly PermissionAction[]>>;
}

export const SIMPLE_PERMISSIONS: readonly SimplePermission[] = [
  {
    id: "posts.view",
    label: "Postları ve takvimi görme",
    member: { posts: ["view"], plans: ["view"] },
    client: { posts: ["view"] },
  },
  {
    id: "posts.write",
    label: "Post ve plan oluşturma, düzenleme, silme",
    member: {
      posts: ["create", "edit", "delete"],
      plans: ["create", "edit", "delete"],
    },
  },
  {
    id: "posts.publish",
    label: "Onaylama, zamanlama, yayınlama",
    detail: "Müşteri için: paylaşılan postu onaylama",
    member: { posts: ["publish"], plans: ["publish"] },
    client: { posts: ["publish"] },
  },
  {
    id: "posts.changes",
    label: "Değişiklik isteme",
    client: { posts: ["edit"] },
  },
  {
    id: "chat",
    label: "Sohbet",
    detail: "Admin: sohbet ajanı ve üretim işleri · Müşteri: ajansla yazışma",
    member: { chat: ["view", "create", "edit", "delete"] },
    client: { chat: ["view", "create"] },
  },
  {
    id: "media",
    label: "Medya ve dosya yükleme",
    member: { media: ["view", "create", "edit", "delete"] },
    client: { uploads: ["view", "create"] },
  },
  {
    id: "comments",
    label: "Yorumlar ve notlar",
    member: { comments: ["view", "create", "edit", "delete"] },
    client: { comments: ["view", "create"] },
  },
  {
    id: "brand",
    label: "Marka ayarları",
    detail: "Marka kiti, ürünler, beceriler, şablonlar",
    member: { brand: ["view", "create", "edit", "delete"] },
  },
  {
    id: "accounts",
    label: "Sosyal hesaplar",
    member: { accounts: ["view", "create", "edit", "delete"] },
  },
  {
    id: "performance",
    label: "Performansı görme",
    member: { performance: ["view"] },
    client: { performance: ["view"] },
  },
];

/** Whether the row applies to the side, and if so whether every action it covers is allowed. */
export function simpleAllowed(
  permissions: RolePermissions,
  kind: RoleKind,
  row: SimplePermission,
): boolean | null {
  const covered = row[kind];
  if (!covered) return null;
  return Object.entries(covered).every(([area, actions]) =>
    actions.every((a) => allows(permissions, area, a)),
  );
}

/** The permissions with the row's actions all added (on) or all removed (off). */
export function setSimple(
  permissions: RolePermissions,
  kind: RoleKind,
  row: SimplePermission,
  on: boolean,
): RolePermissions {
  const covered = row[kind];
  if (!covered) return permissions;
  const next: RolePermissions = { ...permissions };
  for (const [area, actions] of Object.entries(covered)) {
    const have = new Set(next[area] ?? []);
    for (const a of actions) {
      if (on) have.add(a);
      else have.delete(a);
    }
    next[area] = [...have];
  }
  return cleanPermissions(kind, next);
}

export const Role = z
  .object({
    id: EntityId,
    name: z.string(),
    description: z.string(),
    kind: RoleKind,
    /** Always true: the two roles are fixed. */
    system: z.boolean(),
    permissions: RolePermissions,
    /** Accounts with this role. */
    userCount: z.number().int().nonnegative(),
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .meta({ id: "Role" });
export type Role = z.infer<typeof Role>;

export const RoleList = z.object({ items: z.array(Role) }).meta({ id: "RoleList" });
export type RoleList = z.infer<typeof RoleList>;

export const RoleUpdate = z.object({ permissions: RolePermissions }).meta({ id: "RoleUpdate" });
export type RoleUpdate = z.input<typeof RoleUpdate>;

// --- which permission a request needs ------------------------------------------------------------

export interface RequiredPermission {
  area: string;
  action: PermissionAction;
}

const AGENCY_PATHS: readonly [RegExp, string][] = [
  [/^\/api\/brands\/[^/]+\/(performance|best-times|performance-summary)$/, "performance"],
  [/^\/api\/insights(\/|$)/, "performance"],
  [/^\/api\/(contents|content-versions|approvals|schedules|publish-logs|bulk)(\/|$)/, "posts"],
  [/^\/api\/(plans|planning)(\/|$)/, "plans"],
  [/^\/api\/(conversations|agent-runs|jobs|estimates)(\/|$)/, "chat"],
  [/^\/api\/(assets|music)(\/|$)/, "media"],
  [/^\/api\/comments(\/|$)/, "comments"],
  [/^\/api\/social-accounts(\/|$)/, "accounts"],
  [/^\/api\/(brands|templates|special-days)(\/|$)/, "brand"],
];

/** Collections where a POST creates something (anything else POSTed is an edit). */
const AGENCY_CREATE: readonly RegExp[] = [
  /^\/api\/contents$/,
  /^\/api\/plans$/,
  /^\/api\/plans\/generate$/,
  /^\/api\/conversations$/,
  /^\/api\/conversations\/[^/]+\/messages$/,
  /^\/api\/jobs$/,
  /^\/api\/assets$/,
  /^\/api\/music\/(tracks|generate)$/,
  /^\/api\/templates$/,
  /^\/api\/brands\/[^/]+\/(products|skills|profiles|publish-locations)$/,
  /^\/api\/social-accounts$/,
  /^\/api\/comments\/[^/]+\/reply$/,
  /^\/api\/contents\/([^/]+\/)?repurpose$/,
  /^\/api\/contents\/[^/]+\/duplicate$/,
];

/** Approving, scheduling and publishing: the "Yayınla" permission. */
const AGENCY_PUBLISH: readonly RegExp[] = [
  /^\/api\/approvals\/[^/]+\/approve$/,
  /^\/api\/contents\/[^/]+\/(approve|transition)$/,
  /^\/api\/schedules(\/|$)/,
  /^\/api\/plans\/[^/]+\/schedule$/,
  /^\/api\/contents\/[^/]+\/client-share(\/|$)/,
];

const CLIENT_PATHS: readonly [RegExp, string, Partial<Record<string, PermissionAction>>][] = [
  [/^\/api\/client\/contents\/[^/]+\/approve$/, "posts", { POST: "publish" }],
  [/^\/api\/client\/contents\/[^/]+\/request-changes$/, "posts", { POST: "edit" }],
  [
    /^\/api\/client\/contents\/[^/]+\/(comments|feedback)$/,
    "comments",
    { GET: "view", POST: "create" },
  ],
  [/^\/api\/client\/(contents|calendar|media)(\/|$)/, "posts", { GET: "view" }],
  [/^\/api\/client\/conversations(\/|$)/, "chat", { GET: "view", POST: "create" }],
  [/^\/api\/client\/uploads(\/|$)/, "uploads", { GET: "view", POST: "create" }],
  [/^\/api\/client\/performance(\/|$)/, "performance", { GET: "view" }],
];

/**
 * The permission `method path` needs from an account of `kind` (null: none beyond the side's
 * usual rules, e.g. its own account, the brand list).
 */
export function permissionOfRequest(
  kind: RoleKind,
  method: string,
  path: string,
): RequiredPermission | null {
  const m = method.toUpperCase() === "HEAD" ? "GET" : method.toUpperCase();
  if (kind === "client") {
    for (const [re, area, actions] of CLIENT_PATHS) {
      if (!re.test(path)) continue;
      const action = actions[m];
      return action ? { area, action } : null;
    }
    return null;
  }
  const hit = AGENCY_PATHS.find(([re]) => re.test(path));
  if (!hit) return null;
  const area = hit[1];
  // Statistics are only read (a sync fetches the newest numbers): "Görüntüle".
  if (area === "performance") return { area, action: "view" };
  // The brand list and a brand's own page: every agency account sees its brands.
  if (m === "GET" && (path === "/api/brands" || /^\/api\/brands\/[^/]+$/.test(path))) return null;
  if (m === "GET") return { area, action: "view" };
  if (m === "DELETE") return { area, action: "delete" };
  if (area === "posts" && AGENCY_PUBLISH.some((re) => re.test(path))) {
    return { area, action: "publish" };
  }
  if (m === "POST" && AGENCY_CREATE.some((re) => re.test(path))) return { area, action: "create" };
  return { area, action: "edit" };
}

export const ROLE_FORBIDDEN_MESSAGE = "Rolünüz bu işleme izin vermiyor.";
