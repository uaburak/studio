// Ayarlar → Kullanıcılar ve roller (the owner, on the Mac in local mode only; 2026-12-14): one
// page. On top every account in a table (name, sign-in, role, brands, state), narrowed to a brand
// or a role and searched; "Yeni kullanıcı" opens an account (a username and a password, active at
// once, or an e-mail and a one-time invite code), a row's "Düzenle" its dialog (role, brands — one
// account may be a customer of several brands —, username, new password, invite, off / on,
// delete). Under it one table of plain permissions with a checkbox per fixed role (Admin,
// Müşteri); a tick is saved at once and the API enforces it. Passwords go to the API once and are
// kept nowhere in the page.
//
// Mac-first: accounts belong to the Mac (features/users/credentials.ts), so the sheet hides this
// section in cloud mode and on the web (catalog.ts).
import {
  type Brand,
  type Role,
  type RoleKind,
  SIMPLE_PERMISSIONS,
  type SimplePermission,
  setSimple,
  simpleAllowed,
  USER_ROLE_LABELS,
  type User,
  type UserCreate,
  type UserRole,
} from "@studio/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
  Button,
  Checkbox,
  SegmentedControl,
  Spinner,
  TagPill,
  TextField,
} from "../../../components/ui/controls.tsx";
import { ConfirmDialog, Dialog } from "../../../components/ui/dialog.tsx";
import { Select } from "../../../components/ui/select.tsx";
import { describeError, useApi } from "../../../lib/api.ts";
import { isHostUp, useBrands, useHost } from "../../../state/studio.tsx";
import { USER_STATUS_LABEL, USER_STATUS_TONE } from "../../brand/users-data.ts";
import {
  accountLine,
  PASSWORD_MIN,
  passwordProblem,
  usernameProblem,
} from "../../users/credentials.ts";
import { InviteDialog, type IssuedInvite } from "../../users/invite-dialog.tsx";
import { rolesKey, useCanManageUsers, useRoles } from "../../users/roles-data.ts";
import { Note, Pane, Table, Toolbar } from "../parts.tsx";

export const USERS_TITLE = "Kullanıcılar ve roller";

export const allUsersKey = ["users", "all"] as const;

/** `allowed`: the owner on the Mac (the API answers 403 to anyone else). */
export function useAllUsers(allowed = true) {
  const api = useApi();
  const up = isHostUp(useHost());
  return useQuery({
    queryKey: allUsersKey,
    queryFn: async () => (await api.users.list()).items,
    enabled: up && allowed,
    staleTime: 15_000,
  });
}

export function userSearchText(user: User): string {
  // Kept short: the sheet's search lists accounts by name and sign-in name.
  return `${user.name} ${accountLine(user)} ${USER_ROLE_LABELS[user.role]} kullanıcı hesap yetki`;
}

/** "Admin · Gituar, Kahve Dünyası" (brand names the owner can see). */
export function brandNames(user: User, brands: Brand[]): string {
  if (user.role === "owner") return "Tüm markalar";
  const names = user.brandIds
    .map((id) => brands.find((b) => b.id === id)?.name)
    .filter((n): n is string => Boolean(n));
  return names.length > 0 ? names.join(", ") : "Markası yok";
}

export interface UserFilter {
  query: string;
  /** `null`: every brand. A super admin sees every brand, so it stays in every brand's list. */
  brandId: string | null;
  /** null: every role. */
  role: UserRole | null;
}

/** The accounts the list shows for the search and the two filters. */
export function filterUsers(users: User[], brands: Brand[], filter: UserFilter): User[] {
  const query = filter.query.trim().toLocaleLowerCase("tr-TR");
  return users.filter((user) => {
    if (filter.role && user.role !== filter.role) return false;
    if (filter.brandId && user.role !== "owner" && !user.brandIds.includes(filter.brandId)) {
      return false;
    }
    if (!query) return true;
    const text = `${user.name} ${accountLine(user)} ${brandNames(user, brands)} ${USER_ROLE_LABELS[user.role]}`;
    return text.toLocaleLowerCase("tr-TR").includes(query);
  });
}

export type CreateMethod = "username" | "email";

/** The new-account form's own checks: the field's message, or null when it can be sent. */
export function createProblem(input: {
  method?: CreateMethod;
  name: string;
  username: string;
  password: string;
  email?: string;
  role: UserRole;
  brandIds: string[];
}): string | null {
  if (!input.name.trim()) return "Ad yaz.";
  if (input.method === "email") {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test((input.email ?? "").trim())) return "E-posta yaz.";
  } else {
    const username = usernameProblem(input.username);
    if (username) return username;
    const password = passwordProblem(input.password);
    if (password) return password;
  }
  return brandsProblem(input.role, input.brandIds);
}

/** A customer belongs to at least one brand (its whole surface is brand-scoped). */
export function brandsProblem(role: UserRole, brandIds: string[]): string | null {
  if (role === "client" && brandIds.length === 0) {
    return "Müşteri hesabı en az bir markaya bağlı olmalı.";
  }
  return null;
}

const ROLE_OPTIONS: { value: UserRole; label: string }[] = [
  { value: "member", label: USER_ROLE_LABELS.member },
  { value: "client", label: USER_ROLE_LABELS.client },
  { value: "owner", label: USER_ROLE_LABELS.owner },
];

/** Ayarlar → Kullanıcılar ve roller: the accounts, then the roles' permissions. */
export function UsersSection() {
  // The owner on the Mac only (the sheet hides it from everyone else; this is the second lock).
  const allowed = useCanManageUsers();
  if (!allowed) return null;
  return <OwnerUsers />;
}

function OwnerUsers() {
  const users = useAllUsers();
  const brands = useBrands();
  const [query, setQuery] = useState("");
  const [brandId, setBrandId] = useState<string>("all");
  const [role, setRole] = useState<UserRole | "all">("all");
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<User | null>(null);
  const [issued, setIssued] = useState<IssuedInvite | null>(null);
  const list = users.data ?? [];
  const brandList = brands.data ?? [];
  const current = editing ? (list.find((u) => u.id === editing.id) ?? editing) : null;
  const shownBrand = brandId !== "all" && brandList.some((b) => b.id === brandId) ? brandId : null;
  const shown = filterUsers(list, brandList, {
    query: "",
    brandId: shownBrand,
    role: role === "all" ? null : role,
  });

  return (
    <Pane title={USERS_TITLE}>
      <Toolbar
        search={query}
        onSearch={setQuery}
        placeholder="Hesap ara"
        trailing={
          <Button variant="primary" onClick={() => setCreating(true)}>
            Yeni kullanıcı
          </Button>
        }
      >
        <Select<string>
          label="Marka"
          value={shownBrand ?? "all"}
          onChange={setBrandId}
          options={[
            { value: "all", label: "Tüm markalar" },
            ...brandList.map((b) => ({ value: b.id, label: b.name })),
          ]}
        />
        <Select<UserRole | "all">
          label="Rol"
          value={role}
          onChange={setRole}
          options={[{ value: "all", label: "Tüm roller" }, ...ROLE_OPTIONS]}
        />
      </Toolbar>
      {users.isError ? (
        <Note tone="danger">{describeError(users.error)}</Note>
      ) : users.isPending ? (
        <Note>Hesaplar okunuyor…</Note>
      ) : (
        <Table
          label="Kullanıcılar"
          localQuery={query}
          empty={list.length === 0 ? "Henüz hesap yok." : "Bu süzgece uyan hesap yok."}
          columns={[
            { title: "Ad" },
            { title: "Rol", width: 110 },
            { title: "Markalar", width: 170 },
            { title: "Durum", width: 96 },
            { title: "", width: 92 },
          ]}
          rows={shown.map((user) => ({
            id: `user:${user.id}`,
            searchText: `${user.name} ${accountLine(user)} ${brandNames(user, brandList)} ${USER_ROLE_LABELS[user.role]}`,
            dimmed: user.status === "disabled",
            cells: [
              <span key="name" className="flex min-w-0 flex-col">
                <span className="truncate text-body text-fg">{user.name}</span>
                <span className="truncate text-footnote text-fg-3">{accountLine(user)}</span>
              </span>,
              <span key="role" className="truncate text-fg-2">
                {USER_ROLE_LABELS[user.role]}
              </span>,
              <span key="brands" className="block truncate text-fg-2">
                {brandNames(user, brandList)}
              </span>,
              <TagPill key="status" tone={USER_STATUS_TONE[user.status]}>
                {USER_STATUS_LABEL[user.status]}
              </TagPill>,
              <Button
                key="edit"
                aria-label={`${user.name}: düzenle`}
                onClick={() => setEditing(user)}
              >
                Düzenle
              </Button>,
            ],
          }))}
        />
      )}
      <PermissionsTable />
      <CreateAccountDialog
        open={creating}
        brands={brandList}
        initialBrandId={shownBrand}
        initialRole={role === "all" ? null : role}
        onInvite={setIssued}
        onClose={() => setCreating(false)}
      />
      <EditAccountDialog
        user={current}
        brands={brandList}
        onInvite={setIssued}
        onClose={() => setEditing(null)}
      />
      <InviteDialog issued={issued} onClose={() => setIssued(null)} />
    </Pane>
  );
}

/**
 * Roller: one row per plain permission, a column per role. Süper admin may do everything (always
 * ticked); Admin's and Müşteri's ticks are saved at once. "—": the permission does not exist for
 * that role.
 */
export function PermissionsTable() {
  const api = useApi();
  const queryClient = useQueryClient();
  const roles = useRoles();
  const [error, setError] = useState<string | null>(null);
  const byKind = (kind: RoleKind) => roles.data?.find((r) => r.kind === kind && r.system);
  const toggle = async (kind: RoleKind, row: SimplePermission, on: boolean) => {
    const role = byKind(kind);
    if (!role) return;
    const permissions = setSimple(role.permissions, kind, row, on);
    setError(null);
    // Shown at once; the answer replaces it (or the old set comes back with the error).
    queryClient.setQueryData<Role[]>(rolesKey, (old) =>
      old?.map((r) => (r.id === role.id ? { ...r, permissions } : r)),
    );
    try {
      const saved = await api.roles.update(role.id, { permissions });
      queryClient.setQueryData<Role[]>(rolesKey, (old) =>
        old?.map((r) => (r.id === saved.id ? saved : r)),
      );
    } catch (e) {
      setError(describeError(e));
      void queryClient.invalidateQueries({ queryKey: rolesKey });
    }
  };
  const cell = (kind: RoleKind, row: SimplePermission) => {
    const role = byKind(kind);
    const on = role ? simpleAllowed(role.permissions, kind, row) : null;
    if (on === null) {
      return (
        <span className="text-fg-3" title="Bu rolde yok">
          —
        </span>
      );
    }
    return (
      <Checkbox
        checked={on}
        label={`${USER_ROLE_LABELS[kind]}: ${row.label}`}
        onChange={(next) => void toggle(kind, row, next)}
      />
    );
  };
  return (
    <div className="flex flex-col gap-2 pt-8">
      <h4 className="text-body font-semibold text-fg">Roller ve yetkiler</h4>
      <p className="text-footnote text-fg-3">
        Kutucuk işaretlenince kaydedilir; o roldeki herkes bir sonraki adımda buna göre çalışır.
        Süper admin her şeyi yapar.
      </p>
      {roles.isError ? (
        <Note tone="danger">{describeError(roles.error)}</Note>
      ) : roles.isPending ? (
        <Note>Roller okunuyor…</Note>
      ) : (
        <table aria-label="Yetkiler" className="w-full table-fixed border-collapse text-body">
          <colgroup>
            <col />
            <col style={{ width: 96 }} />
            <col style={{ width: 96 }} />
            <col style={{ width: 96 }} />
          </colgroup>
          <thead>
            <tr className="h-8 border-b border-hairline text-footnote text-fg-3">
              <th className="px-3 text-left font-normal">Yetki</th>
              <th className="px-3 text-center font-normal">{USER_ROLE_LABELS.owner}</th>
              <th className="px-3 text-center font-normal">{USER_ROLE_LABELS.member}</th>
              <th className="px-3 text-center font-normal">{USER_ROLE_LABELS.client}</th>
            </tr>
          </thead>
          <tbody>
            {SIMPLE_PERMISSIONS.map((row) => (
              <tr
                key={row.id}
                data-permission={row.id}
                className="h-11 border-b border-hairline transition-colors duration-150 hover:bg-control"
              >
                <td className="px-3 py-1.5">
                  <span className="flex min-w-0 flex-col">
                    <span className="text-body text-fg">{row.label}</span>
                    {row.detail && <span className="text-footnote text-fg-3">{row.detail}</span>}
                  </span>
                </td>
                <td className="px-3 text-center">
                  <Checkbox
                    checked
                    disabled
                    label={`Süper admin: ${row.label}`}
                    onChange={() => {}}
                  />
                </td>
                <td className="px-3 text-center">{cell("member", row)}</td>
                <td className="px-3 text-center">{cell("client", row)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {error && (
        <p role="alert" className="text-footnote text-danger">
          {error}
        </p>
      )}
    </div>
  );
}

/** The brands' checkboxes: a super admin has every brand, so none are shown for it. */
export function BrandPicker({
  role,
  brands,
  value,
  onChange,
}: {
  role: UserRole;
  brands: Brand[];
  value: string[];
  onChange(ids: string[]): void;
}) {
  if (role === "owner") {
    return (
      <p className="text-footnote text-fg-3">Süper admin her markayı görür ve her şeyi yapar.</p>
    );
  }
  if (brands.length === 0)
    return <p className="text-footnote text-fg-3">Önce bir marka oluştur.</p>;
  return (
    <fieldset className="flex flex-col gap-1.5" aria-label="Markalar">
      <legend className="pb-1 text-footnote text-fg-2">
        {role === "client" ? "Müşterisi olduğu markalar" : "Yönettiği markalar"}
      </legend>
      {brands.map((brand) => (
        <Checkbox
          key={brand.id}
          checked={value.includes(brand.id)}
          onChange={(checked) =>
            onChange(checked ? [...value, brand.id] : value.filter((id) => id !== brand.id))
          }
        >
          {brand.name}
        </Checkbox>
      ))}
    </fieldset>
  );
}

export function CreateAccountDialog({
  open,
  brands,
  initialBrandId,
  initialRole,
  onInvite,
  onClose,
}: {
  open: boolean;
  brands: Brand[];
  initialBrandId: string | null;
  /** The role the list is narrowed to, picked at first. */
  initialRole?: UserRole | null;
  onInvite(issued: IssuedInvite): void;
  onClose(): void;
}) {
  const api = useApi();
  const queryClient = useQueryClient();
  const [method, setMethod] = useState<CreateMethod>("username");
  const [name, setName] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<UserRole>(initialRole ?? "member");
  const [brandIds, setBrandIds] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The brand the list is narrowed to is ticked at first.
  const pickedBrands = brandIds ?? (initialBrandId ? [initialBrandId] : []);

  const reset = () => {
    setMethod("username");
    setName("");
    setUsername("");
    setPassword("");
    setEmail("");
    setRole(initialRole ?? "member");
    setBrandIds(null);
    setError(null);
  };
  const close = () => {
    reset();
    onClose();
  };
  const submit = async () => {
    const problem = createProblem({
      method,
      name,
      username,
      password,
      email,
      role,
      brandIds: pickedBrands,
    });
    if (problem) {
      setError(problem);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const credentials =
        method === "email"
          ? { email: email.trim() }
          : { username: username.trim(), password: password };
      const input: UserCreate = {
        name: name.trim(),
        ...credentials,
        role,
        brandIds: role === "owner" ? [] : pickedBrands,
      };
      const result = await api.users.create(input);
      void queryClient.invalidateQueries({ queryKey: allUsersKey });
      close();
      if (result.invite) onInvite({ user: result.user, invite: result.invite });
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      title="Hesap oluştur"
      onClose={close}
      width={480}
      footer={
        <>
          <Button variant="secondary" disabled={busy} onClick={close}>
            Vazgeç
          </Button>
          <Button
            variant="primary"
            disabled={busy}
            icon={busy ? <Spinner size={12} /> : undefined}
            onClick={() => void submit()}
          >
            {method === "email" ? "Davet oluştur" : "Oluştur"}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <SegmentedControl<CreateMethod>
          label="Giriş yöntemi"
          value={method}
          onChange={setMethod}
          options={[
            { value: "username", label: "Kullanıcı adı ve parola" },
            { value: "email", label: "E-posta daveti" },
          ]}
        />
        <TextField
          aria-label="Ad"
          placeholder="Ad"
          data-autofocus=""
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        {method === "email" ? (
          <TextField
            aria-label="E-posta"
            placeholder="E-posta"
            type="email"
            autoComplete="off"
            spellCheck={false}
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        ) : (
          <>
            <TextField
              aria-label="Kullanıcı adı"
              placeholder="Kullanıcı adı (ör. Burak1)"
              autoComplete="off"
              spellCheck={false}
              value={username}
              onChange={(e) => setUsername(e.target.value)}
            />
            <TextField
              aria-label="Parola"
              placeholder={`Parola (en az ${PASSWORD_MIN} karakter)`}
              type="password"
              autoComplete="new-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </>
        )}
        <RoleField value={role} onChange={setRole} />
        <BrandPicker role={role} brands={brands} value={pickedBrands} onChange={setBrandIds} />
        <p className="text-footnote text-fg-3">
          {method === "email"
            ? "Hesap davet kodu kabul edilince açılır; kod tek kullanımlıktır ve yalnızca bir kez gösterilir."
            : "Hesap hemen açılır; davet ya da e-posta gerekmez. Kullanıcı adı ve parolayı bilen herkes giriş yapabilir."}
        </p>
        {error && (
          <p role="alert" className="text-footnote text-danger">
            {error}
          </p>
        )}
      </div>
    </Dialog>
  );
}

type Busy = "access" | "username" | "password" | "invite" | "disable" | "delete";

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id) => b.includes(id));
}

const ROLE_HINT: Record<UserRole, string> = {
  owner: "Her markayı, tüm ayarları ve kullanıcıları yönetir.",
  member: "Seçili markalarda Admin yetkileriyle çalışır; hesap açamaz.",
  client: "Müşteri panelini görür; birden çok markası varsa aralarında geçer.",
};

/** "Rol" with its menu (Admin, Müşteri, Süper admin) and a one-line description. */
function RoleField({ value, onChange }: { value: UserRole; onChange(role: UserRole): void }) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-3">
        <span className="text-body text-fg-2">Rol</span>
        <div className="flex-1" />
        <Select<UserRole> label="Rol" value={value} onChange={onChange} options={ROLE_OPTIONS} />
      </div>
      <p className="text-footnote text-fg-3">{ROLE_HINT[value]}</p>
    </div>
  );
}

export function EditAccountDialog({
  user,
  brands,
  onInvite,
  onClose,
}: {
  user: User | null;
  brands: Brand[];
  onInvite(issued: IssuedInvite): void;
  onClose(): void;
}) {
  const api = useApi();
  const queryClient = useQueryClient();
  const [role, setRole] = useState<UserRole | null>(null);
  const [brandIds, setBrandIds] = useState<string[] | null>(null);
  const [username, setUsername] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState<Busy | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [message, setMessage] = useState<{ text: string; tone: "ok" | "danger" } | null>(null);
  if (!user) return null;
  const shownRole = role ?? user.role;
  const shownBrands = brandIds ?? user.brandIds;
  const shownUsername = username ?? user.username ?? "";
  const accessChanged =
    shownRole !== user.role || (shownRole !== "owner" && !sameSet(shownBrands, user.brandIds));
  const refresh = () => queryClient.invalidateQueries({ queryKey: allUsersKey });
  const close = () => {
    setRole(null);
    setBrandIds(null);
    setUsername(null);
    setPassword("");
    setDeleting(false);
    setMessage(null);
    onClose();
  };
  const run = async (what: Busy, action: () => Promise<unknown>, done: string | null) => {
    setBusy(what);
    setMessage(null);
    try {
      await action();
      await refresh();
      if (done) setMessage({ text: done, tone: "ok" });
      return true;
    } catch (e) {
      setMessage({ text: describeError(e), tone: "danger" });
      return false;
    } finally {
      setBusy(null);
    }
  };
  const saveAccess = () => {
    const problem = brandsProblem(shownRole, shownBrands);
    if (problem) {
      setMessage({ text: problem, tone: "danger" });
      return;
    }
    void run(
      "access",
      async () => {
        await api.users.update(user.id, {
          ...(shownRole !== user.role ? { role: shownRole } : {}),
          ...(shownRole !== "owner" ? { brandIds: shownBrands } : {}),
        });
        setRole(null);
        setBrandIds(null);
      },
      "Yetkiler kaydedildi; hesabın açık bağlantıları yenilenir.",
    );
  };
  const saveUsername = () => {
    const problem = usernameProblem(shownUsername);
    if (problem) {
      setMessage({ text: problem, tone: "danger" });
      return;
    }
    void run(
      "username",
      () => api.users.update(user.id, { username: shownUsername.trim() }),
      "Kullanıcı adı kaydedildi.",
    );
  };
  const savePassword = () => {
    const problem = passwordProblem(password);
    if (problem) {
      setMessage({ text: problem, tone: "danger" });
      return;
    }
    void run(
      "password",
      async () => {
        await api.users.setPassword(user.id, { password });
        setPassword("");
      },
      "Yeni parola kaydedildi; hesabın açık oturumları kapandı.",
    );
  };
  const disabled = user.status === "disabled";
  const toggle = () =>
    void run(
      "disable",
      () => api.users.update(user.id, { disabled: !disabled }),
      disabled ? "Hesap yeniden etkin." : "Hesap devre dışı.",
    );
  const reinvite = () =>
    void run(
      "invite",
      async () => {
        const result = await api.users.invite(user.id);
        onInvite({ user: result.user, invite: result.invite });
      },
      "Yeni davet kodu verildi; önceki kodlar artık çalışmaz.",
    );
  const remove = async () => {
    const ok = await run("delete", () => api.users.delete(user.id), null);
    if (ok) close();
    else setDeleting(false);
  };

  return (
    <>
      <Dialog
        open
        title={user.name}
        onClose={close}
        width={500}
        footer={
          <Button variant="primary" onClick={close}>
            Tamam
          </Button>
        }
      >
        <div className="flex flex-col gap-4">
          <p className="text-body text-fg-2">
            {`${USER_ROLE_LABELS[user.role]} · ${USER_STATUS_LABEL[user.status]}${user.email ? ` · ${user.email}` : ""}`}
          </p>
          <section aria-label="Yetkiler" className="flex flex-col gap-2">
            <span className="text-footnote font-semibold text-fg-2">Yetkiler</span>
            <RoleField value={shownRole} onChange={setRole} />
            <BrandPicker
              role={shownRole}
              brands={brands}
              value={shownBrands}
              onChange={setBrandIds}
            />
            <div className="flex justify-end">
              <Button
                disabled={busy !== null || !accessChanged}
                icon={busy === "access" ? <Spinner size={12} /> : undefined}
                onClick={saveAccess}
              >
                Yetkileri kaydet
              </Button>
            </div>
          </section>
          <div className="flex flex-col gap-1.5">
            <span className="text-footnote text-fg-2">Kullanıcı adı</span>
            <div className="flex items-center gap-2">
              <TextField
                aria-label="Kullanıcı adı"
                className="min-w-0 flex-1"
                placeholder="Kullanıcı adı ver"
                autoComplete="off"
                spellCheck={false}
                value={shownUsername}
                onChange={(e) => setUsername(e.target.value)}
              />
              <Button
                disabled={busy !== null || shownUsername.trim() === (user.username ?? "")}
                icon={busy === "username" ? <Spinner size={12} /> : undefined}
                onClick={saveUsername}
              >
                Kaydet
              </Button>
            </div>
          </div>
          <div className="flex flex-col gap-1.5">
            <span className="text-footnote text-fg-2">Yeni parola</span>
            <div className="flex items-center gap-2">
              <TextField
                aria-label="Yeni parola"
                className="min-w-0 flex-1"
                type="password"
                autoComplete="new-password"
                placeholder={`En az ${PASSWORD_MIN} karakter`}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
              <Button
                disabled={busy !== null || password.length === 0}
                icon={busy === "password" ? <Spinner size={12} /> : undefined}
                onClick={savePassword}
              >
                Parolayı değiştir
              </Button>
            </div>
          </div>
          {user.email && !disabled && (
            <div className="flex items-center gap-2">
              <span className="min-w-0 flex-1 text-footnote text-fg-2">
                Davet kodu şifre sıfırlama da sayılır: kodu kullanan yeni parolasını belirler.
              </span>
              <Button
                disabled={busy !== null}
                icon={busy === "invite" ? <Spinner size={12} /> : undefined}
                onClick={reinvite}
              >
                Yeni davet kodu
              </Button>
            </div>
          )}
          <div className="flex items-center gap-2">
            <span className="min-w-0 flex-1 text-footnote text-fg-2">
              {disabled
                ? "Hesap devre dışı: giriş yapamaz."
                : "Devre dışı bırakılan hesap giriş yapamaz; açık oturumları kapanır."}
            </span>
            <Button
              variant={disabled ? "secondary" : "ghost"}
              disabled={busy !== null}
              icon={busy === "disable" ? <Spinner size={12} /> : undefined}
              onClick={toggle}
            >
              {disabled ? "Etkinleştir" : "Devre dışı bırak"}
            </Button>
          </div>
          <div className="flex items-center gap-2">
            <span className="min-w-0 flex-1 text-footnote text-fg-2">
              Hesap, oturumları ve marka bağlantıları kalıcı olarak silinir; ürettiği içerik markada
              kalır.
            </span>
            <Button variant="danger" disabled={busy !== null} onClick={() => setDeleting(true)}>
              Hesabı sil
            </Button>
          </div>
          {message && (
            <p
              role={message.tone === "danger" ? "alert" : "status"}
              className={
                message.tone === "danger" ? "text-footnote text-danger" : "text-footnote text-fg-2"
              }
            >
              {message.text}
            </p>
          )}
        </div>
      </Dialog>
      <ConfirmDialog
        open={deleting}
        title="Hesap silinsin mi?"
        message={`${user.name} hesabı kalıcı olarak silinir ve geri alınamaz.`}
        confirmLabel="Hesabı sil"
        destructive
        busy={busy === "delete"}
        onClose={() => setDeleting(false)}
        onConfirm={() => void remove()}
      />
    </>
  );
}
