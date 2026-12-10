// Ayarlar in Claude's layout (⌘,): a rounded panel over the dimmed window: "Ayarlar" + ✕ on
// top, a sidebar (search + sections in groups) on the left, the section's rows on the right.
// Remembers the last section; deep links (`openSettings(section)`) pick one. The search
// filters rows across every section, table rows included. Esc clears the search, then closes;
// ✕ and a click on the dimmed window close it too.
import {
  Bell,
  CalendarClock,
  FolderOpen,
  Gauge,
  Info,
  KeyRound,
  Link2,
  type LucideIcon,
  Palette,
  Settings2,
  Smartphone,
  Sparkles,
  Tag,
  UserRound,
  Users,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { cn, IconButton, SearchField } from "../../components/ui/controls.tsx";
import { IconClose } from "../../components/ui/icons.tsx";
import { useModal } from "../../components/ui/modal.ts";
import { isCloudMode } from "../../lib/cloud-mode.ts";
import { isWeb } from "../../lib/platform.ts";
import { usageMeters } from "../../lib/usage.ts";
import { useAppStore } from "../../state/app-store.ts";
import { useAccounts, useBrands, useHost, useJobs, useSettings } from "../../state/studio.tsx";
import { hiddenSections, isOwner } from "../access/access.ts";
import { useAccess } from "../access/use-access.tsx";
import { AccountsSection } from "../accounts/accounts-section.tsx";
import { accountRows, flowBusy } from "../accounts/model.ts";
import { accountsBridge, usePublishingApps } from "../accounts/use-accounts.ts";
import { canCreateAccounts } from "../users/credentials.ts";
import {
  ALL_ITEMS,
  CLOUD_HIDDEN_SECTIONS,
  escapeAction,
  initialSection,
  itemRow,
  type SearchRow,
  type SectionId,
  search,
  sectionGroups,
  WEB_HIDDEN_SECTIONS,
} from "./catalog.ts";
import {
  ConfirmContext,
  ConfirmDialog,
  type ConfirmRequest,
  type SettingsFilter,
  SettingsFilterContext,
  useHasRows,
} from "./parts.tsx";
import { AccountSection } from "./sections/account.tsx";
import { AdvancedSection } from "./sections/advanced.tsx";
import { AiSection, UsageSection } from "./sections/ai.tsx";
import { BrandsSection, brandSearchText } from "./sections/brands.tsx";
import { DevicesSection, deviceSearchText, useDevices } from "./sections/devices.tsx";
import {
  AboutSection,
  AppearanceSection,
  GeneralSection,
  NotificationsSection,
} from "./sections/general.tsx";
import { GoogleAccountSection } from "./sections/google-account.tsx";
import { PublishingSection } from "./sections/publishing.tsx";
import { UsersSection, useAllUsers, userSearchText } from "./sections/users.tsx";
import {
  useWorkerTokens,
  WorkerTokensSection,
  workerTokenSearchText,
} from "./sections/worker-tokens.tsx";
import { useSettingsSheet } from "./store.ts";

export const SECTION_ICONS: Record<SectionId, LucideIcon> = {
  ai: Sparkles,
  usage: Gauge,
  general: FolderOpen,
  appearance: Palette,
  notifications: Bell,
  brands: Tag,
  users: Users,
  accounts: Link2,
  publishing: CalendarClock,
  devices: Smartphone,
  advanced: Settings2,
  workerTokens: KeyRound,
  account: UserRound,
  google: UserRound,
  about: Info,
};

const NO_HIDDEN: ReadonlySet<SectionId> = new Set();

function SectionView({ id }: { id: SectionId }): ReactNode {
  switch (id) {
    case "ai":
      return <AiSection />;
    case "usage":
      return <UsageSection />;
    case "general":
      return <GeneralSection />;
    case "appearance":
      return <AppearanceSection />;
    case "notifications":
      return <NotificationsSection />;
    case "brands":
      return <BrandsSection />;
    case "users":
      return <UsersSection />;
    case "accounts":
      return <AccountsSection />;
    case "publishing":
      return <PublishingSection />;
    case "devices":
      return <DevicesSection />;
    case "advanced":
      return <AdvancedSection />;
    case "workerTokens":
      return <WorkerTokensSection />;
    case "account":
      return <AccountSection />;
    case "google":
      return <GoogleAccountSection />;
    case "about":
      return <AboutSection />;
  }
}

/** Table rows the sheet-wide search can find (brands, accounts, devices, usage windows). */
function useDynamicRows(): SearchRow[] {
  const brands = useBrands();
  const accounts = useAccounts();
  const apps = usePublishingApps();
  const owner = isOwner(useAccess());
  const devices = useDevices(owner);
  const workerTokens = useWorkerTokens(owner);
  const host = useHost();
  const users = useAllUsers(owner && canCreateAccounts(host));
  const { presence } = useJobs();
  return useMemo(() => {
    const rows: SearchRow[] = [];
    for (const brand of brands.data ?? []) {
      rows.push({ id: `brand:${brand.id}`, section: "brands", text: brandSearchText(brand) });
    }
    for (const row of accountRows({
      brands: brands.data ?? [],
      accounts: accounts.data ?? [],
      apps: apps.data,
    })) {
      rows.push({ id: row.id, section: "accounts", text: row.searchText });
    }
    for (const device of devices.data ?? []) {
      if (device.revokedAt === null) {
        rows.push({
          id: `device:${device.id}`,
          section: "devices",
          text: deviceSearchText(device),
        });
      }
    }
    for (const token of workerTokens.data ?? []) {
      rows.push({
        id: `worker-token:${token.id}`,
        section: "workerTokens",
        text: workerTokenSearchText(token),
      });
    }
    for (const user of users.data ?? []) {
      rows.push({ id: `user:${user.id}`, section: "users", text: userSearchText(user) });
    }
    for (const meter of usageMeters(presence?.usage)) {
      rows.push({
        id: `usage.claude.${meter.kind}`,
        section: "usage",
        text: `${meter.title} kullanım claude limit`,
      });
    }
    return rows;
  }, [
    brands.data,
    accounts.data,
    apps.data,
    devices.data,
    workerTokens.data,
    users.data,
    presence?.usage,
  ]);
}

export function SettingsSheet() {
  const open = useAppStore((s) => s.settingsOpen);
  // Accounts that must be reconnected get a macOS notice from the main process (TokenWatch).
  if (!open) return null;
  return <SettingsPanel />;
}

function SettingsPanel() {
  const setOpen = useAppStore((s) => s.setSettingsOpen);
  const { settings, update } = useSettings();
  const requestId = useSettingsSheet((s) => s.requestId);
  // Cloud mode leaves this Mac's pairing out (catalog.ts CLOUD_HIDDEN_SECTIONS); an Admin sees
  // no owner settings (features/access), the owner no "Hesap" (Gelişmiş holds the account).
  const cloudMode = isCloudMode(useHost());
  const access = useAccess();
  const hidden = useMemo(
    () =>
      new Set<SectionId>([
        ...(cloudMode ? CLOUD_HIDDEN_SECTIONS : NO_HIDDEN),
        ...(isWeb() ? WEB_HIDDEN_SECTIONS : NO_HIDDEN),
        ...hiddenSections(access),
      ]),
    [cloudMode, access],
  );
  const [chosen, setSection] = useState<SectionId>(() =>
    initialSection(useSettingsSheet.getState().requested, settings.settingsSection),
  );
  const section: SectionId = hidden.has(chosen)
    ? hidden.has("advanced")
      ? "brands"
      : "advanced"
    : chosen;
  const [query, setQuery] = useState("");
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  // Tab stays in the sheet and focus goes back on close; Esc is handled below (menus, search).
  useModal(panelRef, { open: true, onClose: null, initialFocus: "input" });
  const remembered = useRef(settings.settingsSection);
  remembered.current = settings.settingsSection;

  const select = useCallback(
    (id: SectionId) => {
      setQuery("");
      setSection(id);
      if (id !== remembered.current) update({ settingsSection: id });
      if (contentRef.current) contentRef.current.scrollTop = 0;
    },
    [update],
  );

  // Deep links: on open (the requested section becomes the remembered one) and while open.
  useEffect(() => {
    const { requested } = useSettingsSheet.getState();
    if (requested) {
      select(requested);
      useSettingsSheet.setState({ requested: null });
    }
  }, [requestId]);

  const close = useCallback(() => setOpen(false), [setOpen]);
  const closeConfirm = useCallback(() => setConfirm(null), []);

  // A connect flow waiting on the browser stops with the sheet (the loopback port is freed).
  useEffect(
    () => () => {
      const accounts = accountsBridge();
      void accounts.state().then((state) => {
        if (flowBusy(state.phase)) void accounts.cancel();
      });
    },
    [],
  );

  useEffect(() => {
    requestAnimationFrame(() => searchRef.current?.focus());
  }, []);

  const queryRef = useRef(query);
  queryRef.current = query;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.key === "Escape") {
        event.preventDefault();
        // An open menu (model, "+ Hesap ekle", "…") closes first, even when its trigger
        // kept the keyboard focus.
        const menu = document.querySelector<HTMLElement>("[data-studio-menu]");
        if (menu) {
          menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
          return;
        }
        if (escapeAction(queryRef.current) === "clear") setQuery("");
        else close();
        return;
      }
      if (event.metaKey && !event.altKey && !event.ctrlKey && event.key.toLowerCase() === "f") {
        event.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [close]);

  const dynamicRows = useDynamicRows();
  const searching = query.trim().length > 0;
  const results = useMemo(
    () =>
      searching
        ? search(query, [...ALL_ITEMS.map(itemRow), ...dynamicRows]).filter(
            (r) => !hidden.has(r.section),
          )
        : [],
    [searching, query, dynamicRows, hidden],
  );
  const filter = useMemo<SettingsFilter>(() => {
    if (!searching) return { searching: false, visible: () => true };
    const ids = new Set(results.flatMap((r) => r.ids));
    return { searching: true, visible: (id) => ids.has(id) };
  }, [searching, results]);
  const hasRows = useHasRows(contentRef, searching);

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: a click on the dimmed window closes (Esc does too)
    <div
      className="fixed inset-0 z-[96] flex items-center justify-center bg-black/40 animate-fade-in"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label="Ayarlar"
        tabIndex={-1}
        className="relative flex animate-pop-in flex-col overflow-hidden rounded-[14px] border border-border bg-surface-2 shadow-popover"
        style={{
          width: "clamp(680px, calc(100vw - 120px), 1020px)",
          height: "clamp(480px, calc(100vh - 80px), 800px)",
        }}
      >
        <header className="flex h-[52px] shrink-0 items-center border-b border-hairline pr-3 pl-5">
          <h2 className="flex-1 text-prose font-semibold text-fg">Ayarlar</h2>
          <IconButton icon={<IconClose size={16} />} label="Kapat" shortcut="Esc" onClick={close} />
        </header>
        <div className="flex min-h-0 flex-1">
          <nav
            aria-label="Ayarlar bölümleri"
            className="scroll-area flex w-[212px] shrink-0 flex-col gap-2 border-r border-hairline p-3"
          >
            <SearchField
              ref={searchRef}
              className="w-full shrink-0"
              placeholder="Ara"
              aria-label="Ayarlarda ara"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            {sectionGroups(hidden).map((group, index, all) => (
              <div
                key={group[0]?.id}
                className={cn(
                  "flex flex-col",
                  index < all.length - 1 && "border-b border-hairline pb-2",
                )}
              >
                {group.map((s) => {
                  const Icon = SECTION_ICONS[s.id];
                  const selected = !searching && s.id === section;
                  return (
                    <button
                      key={s.id}
                      type="button"
                      aria-current={selected ? "page" : undefined}
                      data-selected={selected || undefined}
                      onClick={() => select(s.id)}
                      className={cn(
                        "flex h-8 shrink-0 items-center gap-2.5 rounded-full px-2.5 text-left text-body text-fg",
                        "transition-colors duration-150 hover:bg-control data-[selected]:bg-selected",
                      )}
                    >
                      <Icon size={16} strokeWidth={1.5} className="shrink-0 text-icon" />
                      <span className="truncate">{s.title}</span>
                    </button>
                  );
                })}
              </div>
            ))}
          </nav>
          <ConfirmContext.Provider value={setConfirm}>
            <SettingsFilterContext.Provider value={filter}>
              <div
                ref={contentRef}
                data-testid="settings-content"
                className="scroll-area min-w-0 flex-1 px-6 pt-[18px] pb-8"
              >
                {searching ? (
                  <div className="flex flex-col gap-9">
                    {results.map((r) => (
                      <SectionView key={r.section} id={r.section} />
                    ))}
                    {(results.length === 0 || !hasRows) && (
                      <p className="pt-2 text-body-lg text-fg-2">Sonuç yok</p>
                    )}
                  </div>
                ) : (
                  <SectionView key={section} id={section} />
                )}
              </div>
            </SettingsFilterContext.Provider>
          </ConfirmContext.Provider>
        </div>
        <ConfirmDialog request={confirm} onClose={closeConfirm} />
      </div>
    </div>
  );
}
