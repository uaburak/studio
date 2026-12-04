// Ayarlar → Kullanıcılar (the owner, on the Mac in local mode only): every account with its
// sign-in name, role, state and brands. "Hesap oluştur" opens one with a username and a password
// (active at once, no invite: whoever knows them signs in, e.g. `Burak1` / `1234567s`). "Düzenle"
// gives or changes the username, sets a new password (the account's sessions end) and turns the
// account off or on. The password goes to the API once and is kept nowhere in the page.
//
// Mac-first: accounts belong to the Mac (features/users/credentials.ts), so the sheet hides this
// section in cloud mode and on the web (catalog.ts).
import {
  type Brand,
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
import { Dialog } from "../../../components/ui/dialog.tsx";
import { describeError, useApi } from "../../../lib/api.ts";
import { isHostUp, useBrands, useHost } from "../../../state/studio.tsx";
import { isOwner } from "../../access/access.ts";
import { useAccess } from "../../access/use-access.tsx";
import { USER_STATUS_LABEL, USER_STATUS_TONE } from "../../brand/users-data.ts";
import {
  accountLine,
  canCreateAccounts,
  PASSWORD_MIN,
  passwordProblem,
  usernameProblem,
} from "../../users/credentials.ts";
import { ITEMS } from "../catalog.ts";
import { Note, Pane, Row } from "../parts.tsx";

export const allUsersKey = ["users", "all"] as const;

const ROLE_ORDER: UserRole[] = ["member", "client", "owner"];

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
  return `${user.name} ${accountLine(user)} ${USER_ROLE_LABELS[user.role]} kullanıcı hesap`;
}

/** "Admin · Gituar, Kahve Dünyası" (brand names the owner can see). */
export function brandNames(user: User, brands: Brand[]): string {
  if (user.role === "owner") return "Tüm markalar";
  const names = user.brandIds
    .map((id) => brands.find((b) => b.id === id)?.name)
    .filter((n): n is string => Boolean(n));
  return names.length > 0 ? names.join(", ") : "Markası yok";
}

/** The new-account form's own checks: the field's message, or null when it can be sent. */
export function createProblem(input: {
  name: string;
  username: string;
  password: string;
  role: UserRole;
  brandIds: string[];
}): string | null {
  if (!input.name.trim()) return "Ad yaz.";
  const username = usernameProblem(input.username);
  if (username) return username;
  const password = passwordProblem(input.password);
  if (password) return password;
  if (input.role === "client" && input.brandIds.length === 0) {
    return "Müşteri hesabı en az bir markaya bağlı olmalı.";
  }
  return null;
}

export function UsersSection() {
  // The owner on the Mac only (the sheet hides it from everyone else; this is the second lock).
  const owner = isOwner(useAccess());
  const local = canCreateAccounts(useHost());
  if (!owner || !local) return null;
  return <OwnerUsers />;
}

function OwnerUsers() {
  const users = useAllUsers();
  const brands = useBrands();
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<User | null>(null);
  const list = users.data ?? [];
  const brandList = brands.data ?? [];
  const current = editing ? (list.find((u) => u.id === editing.id) ?? editing) : null;

  return (
    <Pane title="Kullanıcılar">
      <Row item={ITEMS.newUser}>
        <Button variant="primary" onClick={() => setCreating(true)}>
          Hesap oluştur
        </Button>
      </Row>
      {users.isLoading && <Note>Hesaplar okunuyor…</Note>}
      {users.isError && <Note tone="danger">{describeError(users.error)}</Note>}
      {users.isSuccess && list.length === 0 && <Note>Henüz hesap yok.</Note>}
      {list.map((user) => (
        <Row
          key={user.id}
          id={`user:${user.id}`}
          title={user.name}
          tag={USER_ROLE_LABELS[user.role]}
          detail={[accountLine(user), brandNames(user, brandList)].filter(Boolean).join("\n")}
          dimmed={user.status === "disabled"}
        >
          <TagPill tone={USER_STATUS_TONE[user.status]}>{USER_STATUS_LABEL[user.status]}</TagPill>
          <Button aria-label={`${user.name}: düzenle`} onClick={() => setEditing(user)}>
            Düzenle
          </Button>
        </Row>
      ))}
      <CreateAccountDialog open={creating} brands={brandList} onClose={() => setCreating(false)} />
      <EditAccountDialog user={current} onClose={() => setEditing(null)} />
    </Pane>
  );
}

function CreateAccountDialog({
  open,
  brands,
  onClose,
}: {
  open: boolean;
  brands: Brand[];
  onClose(): void;
}) {
  const api = useApi();
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [role, setRole] = useState<UserRole>("member");
  const [brandIds, setBrandIds] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reset = () => {
    setName("");
    setUsername("");
    setPassword("");
    setRole("member");
    setBrandIds([]);
    setError(null);
  };
  const close = () => {
    reset();
    onClose();
  };
  const submit = async () => {
    const problem = createProblem({ name, username, password, role, brandIds });
    if (problem) {
      setError(problem);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const input: UserCreate = {
        name: name.trim(),
        username: username.trim(),
        password,
        role,
        brandIds: role === "owner" ? [] : brandIds,
      };
      await api.users.create(input);
      void queryClient.invalidateQueries({ queryKey: allUsersKey });
      close();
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
            Oluştur
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <TextField
          aria-label="Ad"
          placeholder="Ad"
          data-autofocus=""
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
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
        <SegmentedControl<UserRole>
          label="Rol"
          value={role}
          onChange={setRole}
          options={ROLE_ORDER.map((r) => ({ value: r, label: USER_ROLE_LABELS[r] }))}
        />
        {role === "owner" ? (
          <p className="text-footnote text-fg-3">
            Süper admin her markayı görür ve her şeyi yapar.
          </p>
        ) : brands.length === 0 ? (
          <p className="text-footnote text-fg-3">Önce bir marka oluştur.</p>
        ) : (
          <fieldset className="flex flex-col gap-1.5" aria-label="Markalar">
            <legend className="pb-1 text-footnote text-fg-2">Markalar</legend>
            {brands.map((brand) => (
              <Checkbox
                key={brand.id}
                checked={brandIds.includes(brand.id)}
                onChange={(checked) =>
                  setBrandIds((ids) =>
                    checked ? [...ids, brand.id] : ids.filter((id) => id !== brand.id),
                  )
                }
              >
                {brand.name}
              </Checkbox>
            ))}
          </fieldset>
        )}
        <p className="text-footnote text-fg-3">
          Hesap hemen açılır; davet ya da e-posta gerekmez. Kullanıcı adı ve parolayı bilen herkes
          giriş yapabilir.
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

function EditAccountDialog({ user, onClose }: { user: User | null; onClose(): void }) {
  const api = useApi();
  const queryClient = useQueryClient();
  const [username, setUsername] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState<"username" | "password" | "disable" | null>(null);
  const [message, setMessage] = useState<{ text: string; tone: "ok" | "danger" } | null>(null);
  if (!user) return null;
  const shownUsername = username ?? user.username ?? "";
  const refresh = () => queryClient.invalidateQueries({ queryKey: allUsersKey });
  const close = () => {
    setUsername(null);
    setPassword("");
    setMessage(null);
    onClose();
  };
  const run = async (
    what: "username" | "password" | "disable",
    action: () => Promise<unknown>,
    done: string,
  ) => {
    setBusy(what);
    setMessage(null);
    try {
      await action();
      await refresh();
      setMessage({ text: done, tone: "ok" });
    } catch (e) {
      setMessage({ text: describeError(e), tone: "danger" });
    } finally {
      setBusy(null);
    }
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

  return (
    <Dialog
      open
      title={user.name}
      onClose={close}
      width={480}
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
  );
}
