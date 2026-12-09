// Marka → Kullanıcılar: the brand's Admin and customer accounts (name, username / e-mail, role,
// state), "Kullanıcı ekle" (an Admin adds customers only): by default with a username and a
// password (active at once), or with an e-mail and a one-time invite code (copy + QR, with its
// expiry); a new invite, a new password, the role (the owner only) and removing someone from the
// brand (asked first). A step-up (`reauth_required`) is the app's own password dialog
// (lib/api.ts), then the call goes again. Also the brand's monthly AI cap (`BrandCapSection`,
// shown in Genel).
//
// Mac-first: accounts belong to the Mac, so adding one and setting a password are offered only
// on the Mac in local mode (features/users/credentials.ts), never on the web or in cloud mode.

import type {
  Brand,
  BrandUser,
  BrandUserCreate,
  BrandUserCreated,
  BrandUserRole,
  BrandUserWithInvite,
} from "@studio/contract";
import { useState } from "react";
import { Button, SegmentedControl, TagPill, TextField } from "../../components/ui/controls.tsx";
import { ConfirmDialog, Dialog } from "../../components/ui/dialog.tsx";
import { QrCode } from "../../components/ui/qr-code.tsx";
import { describeError } from "../../lib/api.ts";
import { useAppStore } from "../../state/app-store.ts";
import { useHost } from "../../state/studio.tsx";
import { can } from "../access/access.ts";
import { useAccess } from "../access/use-access.tsx";
import {
  accountLine,
  canCreateAccounts,
  PASSWORD_MIN,
  passwordProblem,
  usernameProblem,
} from "../users/credentials.ts";
import { DetailPanel, DetailRow } from "./detail-slot.tsx";
import {
  addableRoles,
  BRAND_ROLE_LABEL,
  canChangeRole,
  canManageUser,
  inviteExpiry,
  inviteLink,
  parseCap,
  spendLine,
  USER_STATUS_LABEL,
  USER_STATUS_TONE,
  useBrandSpend,
  useBrandUserActions,
  useBrandUsers,
  useSetBrandCap,
} from "./users-data.ts";

/** The invite just made: shown once (the server keeps only its hash). */
export function InviteDialog({
  issued,
  onClose,
}: {
  issued: BrandUserWithInvite | null;
  onClose(): void;
}) {
  const [copied, setCopied] = useState(false);
  if (!issued) return null;
  const { user, invite } = issued;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(invite.token);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };
  return (
    <Dialog
      open
      title="Davet kodu"
      onClose={onClose}
      width={460}
      footer={
        <Button variant="primary" onClick={onClose}>
          Tamam
        </Button>
      }
    >
      <div className="flex flex-col gap-3">
        <p className="text-body text-fg-2">
          {`${user.name} (${BRAND_ROLE_LABEL[user.role as BrandUserRole] ?? user.roleLabel}) bu kodla Studio'da “Davet kodum var” diyerek şifresini belirler. Kod tek kullanımlıktır ve yalnızca şimdi görünür.`}
        </p>
        <div className="flex items-center gap-2">
          <code
            data-invite-code=""
            className="selectable min-w-0 flex-1 truncate rounded-[10px] bg-field px-3 py-2 font-mono text-footnote text-fg shadow-[inset_0_0_0_1px_var(--border-hairline)]"
          >
            {invite.token}
          </code>
          <Button onClick={() => void copy()}>{copied ? "Kopyalandı" : "Kopyala"}</Button>
        </div>
        <div className="flex items-center gap-4">
          <div className="rounded-[12px] bg-white p-2">
            <QrCode text={inviteLink(invite.token)} size={148} label="Davet karekodu" />
          </div>
          <p className="text-footnote text-fg-2">
            {`iPhone'da karekodu okutarak da açılır. Son geçerlilik: ${inviteExpiry(invite.expiresAt)}.`}
          </p>
        </div>
      </div>
    </Dialog>
  );
}

type AddMethod = "username" | "email";

/** The add form's own checks: the message to show, or null when it can be sent. */
export function addProblem(
  method: AddMethod,
  input: { name: string; username: string; password: string; email: string },
): string | null {
  if (!input.name.trim()) return "Ad yaz.";
  if (method === "email") {
    return /\S+@\S+\.\S+/.test(input.email.trim()) ? null : "Geçerli bir e-posta yaz.";
  }
  return usernameProblem(input.username) ?? passwordProblem(input.password);
}

function AddUserDialog({
  open,
  roles,
  onClose,
  onAdd,
}: {
  open: boolean;
  roles: BrandUserRole[];
  onClose(): void;
  onAdd(input: BrandUserCreate): Promise<string | null>;
}) {
  const [method, setMethod] = useState<AddMethod>("username");
  const [name, setName] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<BrandUserRole>("client");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const chosen = roles.includes(role) ? role : "client";
  const filled =
    name.trim().length > 0 &&
    (method === "email" ? email.trim().length > 0 : username.trim().length > 0 && password !== "");
  const submit = async () => {
    const problem = addProblem(method, { name, username, password, email });
    if (problem) {
      setError(problem);
      return;
    }
    setBusy(true);
    setError(null);
    const input: BrandUserCreate =
      method === "email"
        ? { name: name.trim(), email: email.trim(), role: chosen }
        : { name: name.trim(), username: username.trim(), password, role: chosen };
    const failed = await onAdd(input);
    setBusy(false);
    if (failed) setError(failed);
    else {
      setName("");
      setUsername("");
      setPassword("");
      setEmail("");
    }
  };
  return (
    <Dialog
      open={open}
      title="Kullanıcı ekle"
      onClose={onClose}
      width={440}
      footer={
        <>
          <Button variant="secondary" disabled={busy} onClick={onClose}>
            Vazgeç
          </Button>
          <Button variant="primary" disabled={busy || !filled} onClick={() => void submit()}>
            {method === "email" ? "Ekle ve davet et" : "Hesabı aç"}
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
        <SegmentedControl<AddMethod>
          label="Giriş bilgisi"
          value={method}
          onChange={(next) => {
            setMethod(next);
            setError(null);
          }}
          options={[
            { value: "username", label: "Kullanıcı adı ve parola" },
            { value: "email", label: "E-posta daveti" },
          ]}
        />
        {method === "username" ? (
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
              type="password"
              autoComplete="new-password"
              placeholder={`Parola (en az ${PASSWORD_MIN} karakter)`}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </>
        ) : (
          <TextField
            aria-label="E-posta"
            type="email"
            placeholder="E-posta"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        )}
        {roles.length > 1 ? (
          <SegmentedControl<BrandUserRole>
            label="Rol"
            value={chosen}
            onChange={setRole}
            options={roles.map((r) => ({ value: r, label: BRAND_ROLE_LABEL[r] }))}
          />
        ) : (
          <p className="text-footnote text-fg-2">Rol: Müşteri</p>
        )}
        <p className="text-footnote text-fg-3">
          {chosen === "member"
            ? "Admin bu markada sohbet, içerik, onay, zamanlama ve yayın dahil her şeyi yapar; genel ayarları göremez."
            : "Müşteri kendisine gönderilen postları görür, onaylar ya da revize ister ve ajansla yazışır."}
        </p>
        <p className="text-footnote text-fg-3">
          {method === "username"
            ? "Hesap hemen açılır; kullanıcı adı ve parolayı bilen herkes giriş yapabilir."
            : "Hesaba tek kullanımlık bir davet kodu verilir; parolasını kendisi belirler."}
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

/** "Parola belirle": a new password for an account of the brand (its sessions end). */
function PasswordDialog({
  user,
  onClose,
  onSave,
}: {
  user: BrandUser | null;
  onClose(): void;
  onSave(user: BrandUser, password: string): Promise<string | null>;
}) {
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!user) return null;
  const close = () => {
    setPassword("");
    setError(null);
    onClose();
  };
  const submit = async () => {
    const problem = passwordProblem(password);
    if (problem) {
      setError(problem);
      return;
    }
    setBusy(true);
    setError(null);
    const failed = await onSave(user, password);
    setBusy(false);
    if (failed) setError(failed);
    else close();
  };
  return (
    <Dialog
      open
      title="Parola belirle"
      onClose={close}
      width={420}
      footer={
        <>
          <Button variant="secondary" disabled={busy} onClick={close}>
            Vazgeç
          </Button>
          <Button
            variant="primary"
            disabled={busy || password === ""}
            onClick={() => void submit()}
          >
            Kaydet
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <p className="text-body text-fg-2">
          {`${user.name} bundan sonra bu parolayla giriş yapar; açık oturumları kapanır.`}
        </p>
        <TextField
          aria-label="Yeni parola"
          type="password"
          autoComplete="new-password"
          data-autofocus=""
          placeholder={`En az ${PASSWORD_MIN} karakter`}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void submit();
          }}
        />
        {error && (
          <p role="alert" className="text-footnote text-danger">
            {error}
          </p>
        )}
      </div>
    </Dialog>
  );
}

function UserRow({
  user,
  brandId,
  canSetPassword,
  selected,
  onSelect,
  onInvite,
  onPassword,
  onRemove,
}: {
  user: BrandUser;
  brandId: string;
  canSetPassword: boolean;
  /** The user's details are open in the right panel. */
  selected: boolean;
  onSelect(): void;
  onInvite(user: BrandUser): void;
  onPassword(user: BrandUser): void;
  onRemove(user: BrandUser): void;
}) {
  const access = useAccess();
  const actions = useBrandUserActions(brandId);
  const showToast = useAppStore((s) => s.showToast);
  const manage = canManageUser(access, user);
  const roleEditable = canChangeRole(access, user);
  return (
    <li data-user-row={user.id}>
      <DetailRow
        label={user.name}
        detail={accountLine(user)}
        value={`${user.roleLabel} · ${USER_STATUS_LABEL[user.status]}`}
        selected={selected}
        onClick={onSelect}
      />
      {selected && (
        <DetailPanel title={user.name} onClose={onSelect}>
          <div className="flex flex-col gap-4">
            <p className="text-body text-fg-2">{accountLine(user)}</p>
            <div className="flex items-center gap-3">
              <span className="min-w-0 flex-1 text-body text-fg">Rol</span>
              {roleEditable ? (
                <select
                  aria-label={`${user.name} rolü`}
                  value={user.role}
                  onChange={(e) => {
                    const role = e.target.value as BrandUserRole;
                    actions
                      .setRole(user.id, role)
                      .catch((error: unknown) =>
                        showToast({ message: describeError(error), tone: "danger" }),
                      );
                  }}
                  className="no-drag h-7 rounded-full bg-field px-3 text-body text-fg shadow-[inset_0_0_0_1px_var(--border-hairline)] outline-none hover:bg-control"
                >
                  <option value="member">Admin</option>
                  <option value="client">Müşteri</option>
                </select>
              ) : (
                <TagPill tone={user.role === "member" ? "accent" : "neutral"}>
                  {user.roleLabel}
                </TagPill>
              )}
            </div>
            <div className="flex items-center gap-3">
              <span className="min-w-0 flex-1 text-body text-fg">Durum</span>
              <TagPill tone={USER_STATUS_TONE[user.status]}>
                {USER_STATUS_LABEL[user.status]}
              </TagPill>
            </div>
            {manage && (
              <div className="flex flex-col items-stretch gap-2 border-t border-hairline pt-4">
                {canSetPassword && <Button onClick={() => onPassword(user)}>Parola belirle</Button>}
                <Button onClick={() => onInvite(user)}>
                  {user.status === "invited" ? "Yeniden davet" : "Yeni davet"}
                </Button>
                <Button variant="ghost" className="text-danger" onClick={() => onRemove(user)}>
                  Markadan çıkar
                </Button>
              </div>
            )}
          </div>
        </DetailPanel>
      )}
    </li>
  );
}

export function UsersTab({ brand }: { brand: Brand }) {
  const access = useAccess();
  const users = useBrandUsers(brand.id);
  const actions = useBrandUserActions(brand.id);
  const showToast = useAppStore((s) => s.showToast);
  const [adding, setAdding] = useState(false);
  const [opened, setOpened] = useState<string | null>(null);
  const [issued, setIssued] = useState<BrandUserWithInvite | null>(null);
  const [removing, setRemoving] = useState<BrandUser | null>(null);
  const [passwordFor, setPasswordFor] = useState<BrandUser | null>(null);
  const [busy, setBusy] = useState(false);
  const roles = addableRoles(access);
  const list = users.data ?? [];
  // Accounts are made (and their passwords set) on the Mac only (Mac-first).
  const creating = canCreateAccounts(useHost());

  const added = (result: BrandUserCreated) => {
    if (result.invite) setIssued({ user: result.user, invite: result.invite });
    else {
      const who = result.user.username ?? result.user.name;
      showToast({ message: `Hesap açıldı: ${who}. Kullanıcı adı ve parolayla giriş yapabilir.` });
    }
  };

  const reinvite = async (user: BrandUser) => {
    try {
      setIssued(await actions.reinvite(user.id));
    } catch (error) {
      showToast({ message: describeError(error), tone: "danger" });
    }
  };

  return (
    <div className="flex max-w-[960px] flex-col">
      <div className="flex items-center gap-3 border-b border-hairline py-3">
        <div className="min-w-0 flex-1">
          <div className="text-body-lg text-fg">Kullanıcılar</div>
          <div className="text-body text-fg-2">
            {`${roles.includes("member") ? "Bu markanın Admin ve müşteri hesapları." : "Bu markanın müşteri hesapları."} ${
              creating
                ? "Yeni hesap kullanıcı adı ve parolayla hemen açılır."
                : "Yeni hesaplar Studio'nun çalıştığı Mac'ten açılır."
            }`}
          </div>
        </div>
        {creating && (
          <Button variant="primary" onClick={() => setAdding(true)}>
            Kullanıcı ekle
          </Button>
        )}
      </div>
      {users.isLoading ? (
        <p className="py-4 text-body text-fg-3">Yükleniyor…</p>
      ) : users.isError ? (
        <p role="alert" className="py-4 text-body text-danger">
          {describeError(users.error)}
        </p>
      ) : list.length === 0 ? (
        <p className="py-4 text-body text-fg-3">Bu markada henüz kullanıcı yok.</p>
      ) : (
        <ul aria-label="Marka kullanıcıları">
          {list.map((user) => (
            <UserRow
              key={user.id}
              user={user}
              brandId={brand.id}
              canSetPassword={creating}
              selected={opened === user.id}
              onSelect={() => setOpened(opened === user.id ? null : user.id)}
              onInvite={(u) => void reinvite(u)}
              onPassword={setPasswordFor}
              onRemove={setRemoving}
            />
          ))}
        </ul>
      )}
      <AddUserDialog
        open={adding}
        roles={roles}
        onClose={() => setAdding(false)}
        onAdd={async (input) => {
          try {
            const result = await actions.add(input);
            setAdding(false);
            added(result);
            return null;
          } catch (error) {
            return describeError(error);
          }
        }}
      />
      <InviteDialog issued={issued} onClose={() => setIssued(null)} />
      <PasswordDialog
        user={passwordFor}
        onClose={() => setPasswordFor(null)}
        onSave={async (user, password) => {
          try {
            await actions.setPassword(user.id, password);
            showToast({ message: `${user.name} için yeni parola kaydedildi.` });
            return null;
          } catch (error) {
            return describeError(error);
          }
        }}
      />
      <ConfirmDialog
        open={removing !== null}
        title="Markadan çıkarılsın mı?"
        message={
          removing
            ? `${removing.name} artık ${brand.name} markasını göremez. Başka markası yoksa hesabı devre dışı kalır.`
            : ""
        }
        confirmLabel="Markadan çıkar"
        destructive
        busy={busy}
        onClose={() => setRemoving(null)}
        onConfirm={async () => {
          if (!removing) return;
          setBusy(true);
          try {
            await actions.remove(removing.id);
            setRemoving(null);
          } catch (error) {
            showToast({ message: describeError(error), tone: "danger" });
          } finally {
            setBusy(false);
          }
        }}
      />
    </div>
  );
}

// --- the brand's monthly AI cap -----------------------------------------------------------------

/**
 * "Aylık yapay zekâ tavanı" (Genel): the owner sets or removes it; an Admin sees this month's
 * spend and the cap. Hidden for accounts without `brand.spend.read`.
 */
export function BrandCapSection({ brandId }: { brandId: string }) {
  const access = useAccess();
  const readable = can(access, "brand.spend.read");
  const editable = can(access, "brand.spend.cap");
  const spend = useBrandSpend(brandId, readable);
  const setCap = useSetBrandCap(brandId);
  const [text, setText] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!readable) return null;
  const data = spend.data;
  const shown = text ?? (data?.monthlyCapUsd != null ? String(data.monthlyCapUsd) : "");
  const save = async (value: number | null) => {
    setBusy(true);
    setError(null);
    try {
      await setCap(value);
      setText(null);
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  const parsed = parseCap(shown);
  return (
    <div
      data-brand-cap=""
      className="flex min-h-[60px] items-center gap-6 border-b border-hairline py-3"
    >
      <div className="min-w-0 flex-1">
        <div className="text-body-lg text-fg">Aylık yapay zekâ tavanı</div>
        <div className="text-body text-fg-2">
          {spend.isLoading
            ? "Yükleniyor…"
            : spend.isError
              ? describeError(spend.error)
              : data
                ? spendLine(data)
                : ""}
        </div>
        {data?.exhausted ? (
          <div className="text-body text-danger">
            Tavan doldu: bu markanın yeni ücretli üretimleri ay sonuna kadar yapılmaz.
          </div>
        ) : data?.warning ? (
          <div className="text-body text-warning">Tavanın %80'i aşıldı.</div>
        ) : null}
        <div className="text-footnote text-fg-3">
          {editable
            ? "USD; boş bırakılırsa tavan yok. Dolunca bu markanın yeni ücretli işleri reddedilir. Genel bütçe ayrıca geçerli."
            : "Tavanı Süper admin belirler."}
        </div>
        {error && (
          <div role="alert" className="text-footnote text-danger">
            {error}
          </div>
        )}
      </div>
      {editable && (
        <div className="flex shrink-0 items-center gap-2">
          <TextField
            aria-label="Aylık tavan (USD)"
            className="w-[120px]"
            placeholder="Tavan yok"
            inputMode="decimal"
            value={shown}
            onChange={(e) => setText(e.target.value)}
          />
          <Button
            disabled={busy || parsed === undefined || text === null}
            onClick={() => {
              if (parsed !== undefined) void save(parsed);
            }}
          >
            Kaydet
          </Button>
          {data?.monthlyCapUsd != null && (
            <Button variant="ghost" disabled={busy} onClick={() => void save(null)}>
              Kaldır
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
