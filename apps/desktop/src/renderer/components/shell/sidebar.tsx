// Left sidebar (Wecra "Sidebar"): window controls row (back / forward at its right edge), the
// owner's Genel / Marka switch (features/chat-scope.ts: Genel lists brand-less chats only, Marka
// the brand's pages and the brands' chats), navigation rows, conversations grouped by brand
// (collapsible) — the open post's layers instead
// while a post is on the canvas —, footer with avatar, name, brand menu and settings. Its width is
// the user's (dragged by the inner edge, see app-shell).
import type { Brand, Conversation } from "@studio/contract";
import { type ReactNode, useMemo } from "react";
import { type ChatScope, selectChatScope, useChatScope } from "../../features/chat-scope.ts";
import {
  useClientConversations,
  useClientSummary,
  waitingIds,
} from "../../features/client-chat/owner-client-chats.ts";
import { useUnreadComments } from "../../features/comments/comments-data.ts";
import { UnreadBadge } from "../../features/comments/unread-badge.tsx";
import { WorkspaceSlot } from "../../features/post-editor/slots.tsx";
import { useWorkspaceStore } from "../../features/post-editor/workspace-store.ts";
import { windowChrome } from "../../lib/platform.ts";
import { SIDEBAR_WIDTH, useAppStore } from "../../state/app-store.ts";
import { useOwnerIdentity } from "../../state/owner-name.ts";
import { useBrands, useConversations, useHost, useJobs } from "../../state/studio.tsx";
import { cn, IconButton, SegmentedControl, WorkingDots } from "../ui/controls.tsx";
import {
  IconArchive,
  IconCalendar,
  IconChart,
  IconChat,
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconComments,
  IconEllipsis,
  IconGrid,
  IconImage,
  IconPlus,
  IconSearch,
  IconSettings,
  IconSidebar,
  IconTag,
} from "../ui/icons.tsx";
import { MenuButton, type MenuEntry, useContextMenu } from "../ui/menu.tsx";
import { useConversationActions } from "./conversation-actions.ts";

export { SIDEBAR_WIDTH };

/**
 * Traffic lights (18 + 52) and the 24 pt gap Claude leaves before its buttons, then the sidebar
 * toggle and back / forward. In the sidebar (`placement="sidebar"`) back / forward sit at the
 * right edge of its top-bar segment (they follow its width); with the sidebar hidden the three
 * sit together in the top bar.
 */
export function WindowControls({
  inset,
  placement = "top-bar",
}: {
  inset: boolean;
  placement?: "sidebar" | "top-bar";
}) {
  const toggleSidebar = useAppStore((s) => s.toggleSidebar);
  const goBack = useAppStore((s) => s.goBack);
  const goForward = useAppStore((s) => s.goForward);
  const canBack = useAppStore((s) => s.back.length > 0);
  const canForward = useAppStore((s) => s.forward.length > 0);
  const sidebar = placement === "sidebar";
  return (
    <div
      className={cn("flex h-11 shrink-0 items-center", sidebar && "pr-2")}
      style={{ paddingLeft: inset ? windowChrome().leftInset : 12 }}
      data-window-controls={placement}
    >
      <IconButton
        icon={<IconSidebar size={16} strokeWidth={1.5} />}
        label="Kenar çubuğu"
        shortcut="⌘\"
        onClick={toggleSidebar}
      />
      {sidebar && <span className="min-w-0 flex-1" />}
      <span className="flex shrink-0 items-center" data-history-nav="">
        <IconButton
          icon={<IconChevronLeft size={16} strokeWidth={1.5} />}
          label="Geri"
          shortcut="⌘["
          disabled={!canBack}
          onClick={goBack}
        />
        <IconButton
          icon={<IconChevronRight size={16} strokeWidth={1.5} />}
          label="İleri"
          shortcut="⌘]"
          disabled={!canForward}
          onClick={goForward}
        />
      </span>
    </div>
  );
}

export function SidebarRow({
  icon,
  label,
  selected,
  onClick,
  trailing,
  shortcut,
  onContextMenu,
  className,
  tourId,
}: {
  icon?: ReactNode;
  label: string;
  selected?: boolean;
  onClick?: () => void;
  trailing?: ReactNode;
  shortcut?: string;
  onContextMenu?: (event: React.MouseEvent) => void;
  className?: string;
  /** The app tour's target name (features/onboarding/tour-model.ts). */
  tourId?: string;
}) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: the row holds its own "…" button; buttons cannot nest
    <div
      role="button"
      tabIndex={0}
      aria-current={selected ? "page" : undefined}
      data-selected={selected || undefined}
      data-tour={tourId}
      onClick={onClick}
      onContextMenu={onContextMenu}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onClick?.();
        }
      }}
      title={shortcut ? `${label} (${shortcut})` : undefined}
      className={cn(
        "group no-drag relative mx-2 flex h-8 items-center gap-2.5 rounded-full px-2.5 text-body text-fg",
        "transition-colors duration-150 hover:bg-control data-[selected]:bg-selected",
        className,
      )}
    >
      {icon && (
        <span className="flex size-4 shrink-0 items-center justify-center text-icon">{icon}</span>
      )}
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {trailing}
    </div>
  );
}

/** The count of customer conversations waiting for the agency ("Müşteriler 2"). */
export function WaitingBadge({ count }: { count: number }) {
  if (count <= 0) return null;
  return (
    <span
      role="status"
      aria-label={`${count} müşteri mesajı cevap bekliyor`}
      className="flex h-[16px] min-w-[16px] shrink-0 items-center justify-center rounded-full bg-accent px-1 text-[10px] font-semibold text-on-accent tabular-nums"
    >
      {count > 99 ? "99+" : count}
    </span>
  );
}

export function GroupHeader({
  label,
  expanded,
  onToggle,
  badge,
}: {
  label: string;
  expanded: boolean;
  onToggle(): void;
  badge?: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-expanded={expanded}
      onClick={onToggle}
      className="no-drag mx-2 mt-2.5 flex h-7 items-center gap-1 rounded-full px-2.5 text-footnote text-fg-3 transition-colors hover:text-fg-2"
    >
      <span className="truncate">{label}</span>
      {badge}
      {expanded ? (
        <IconChevronDown size={12} strokeWidth={1.75} />
      ) : (
        <IconChevronRight size={12} strokeWidth={1.75} />
      )}
    </button>
  );
}

export function ConversationRow({
  conversation,
  selected,
  running,
  onOpen,
  menu,
  waiting = false,
}: {
  conversation: Conversation;
  selected: boolean;
  running: boolean;
  onOpen(): void;
  menu: MenuEntry[];
  /** A customer conversation whose last customer message waits for the agency. */
  waiting?: boolean;
}) {
  const context = useContextMenu();
  return (
    <>
      <SidebarRow
        label={conversation.title || "Adsız sohbet"}
        selected={selected}
        onClick={onOpen}
        onContextMenu={(event) => context.open(event, menu)}
        trailing={
          <span className="flex shrink-0 items-center">
            {waiting && (
              <span
                data-waiting=""
                title="Müşteri cevap bekliyor"
                role="img"
                aria-label="Müşteri cevap bekliyor"
                className="mr-1 size-2 rounded-full bg-accent group-hover:hidden"
              />
            )}
            {running && (
              <span className="group-hover:hidden group-data-[selected]:hidden" title="Çalışıyor">
                <WorkingDots size={14} />
              </span>
            )}
            <MenuButton entries={menu} placement="bottom-start" label="Sohbet">
              {({ ref, onClick, onKeyDown, open, ...aria }) => (
                <button
                  ref={ref}
                  type="button"
                  aria-label="Sohbet seçenekleri"
                  {...aria}
                  onKeyDown={onKeyDown}
                  onClick={(event) => {
                    event.stopPropagation();
                    onClick();
                  }}
                  className={cn(
                    "-mr-1 size-5 items-center justify-center rounded-full text-fg-2 hover:bg-control-hover hover:text-fg",
                    open ? "flex" : "hidden group-hover:flex group-data-[selected]:flex",
                  )}
                >
                  <IconEllipsis size={14} />
                </button>
              )}
            </MenuButton>
          </span>
        }
      />
      {context.element}
    </>
  );
}

interface Group {
  id: string;
  label: string;
  conversations: Conversation[];
}

/** Brands with conversations (most recent activity first), then "Genel" for brand-less ones. */
export function groupConversations(
  conversations: Conversation[],
  brands: Brand[],
  currentBrandId: string | null,
): Group[] {
  const byBrand = new Map<string, Conversation[]>();
  const general: Conversation[] = [];
  for (const c of conversations) {
    if (!c.brandId) {
      general.push(c);
      continue;
    }
    byBrand.set(c.brandId, [...(byBrand.get(c.brandId) ?? []), c]);
  }
  const latest = (list: Conversation[]) =>
    Math.max(...list.map((c) => Date.parse(c.lastActivityAt)));
  const groups: Group[] = [];
  for (const brand of brands) {
    const list = byBrand.get(brand.id);
    if (list?.length || brand.id === currentBrandId) {
      groups.push({ id: brand.id, label: brand.name, conversations: list ?? [] });
    }
  }
  // Conversations of brands not in the list (archived brands) still show, under their id.
  for (const [brandId, list] of byBrand) {
    if (!groups.some((g) => g.id === brandId))
      groups.push({ id: brandId, label: "Arşivlenmiş marka", conversations: list });
  }
  groups.sort((a, b) => (latest(b.conversations) || 0) - (latest(a.conversations) || 0));
  groups.push({ id: "general", label: "Genel", conversations: general });
  return groups;
}

/**
 * The sidebar's groups for the switch: Genel → only the brand-less conversations; Marka → the
 * brands' groups (brand-less ones live in Genel); no switch (not the owner) → every group.
 */
export function scopedGroups(groups: Group[], scope: ChatScope | null): Group[] {
  if (scope === "general") {
    const general = groups.find((g) => g.id === "general");
    return [{ id: "general", label: "Sohbetler", conversations: general?.conversations ?? [] }];
  }
  if (scope === "brand") return groups.filter((g) => g.id !== "general");
  return groups;
}

/** Genel / Marka (like Claude's Chat / Code): which chats and pages the sidebar shows. */
export function ChatScopeSwitch({
  scope,
  hasBrands,
  onChange,
}: {
  scope: ChatScope;
  hasBrands: boolean;
  onChange(scope: ChatScope): void;
}) {
  return (
    <div className="flex shrink-0 px-2 pb-1.5" data-chat-scope={scope}>
      <SegmentedControl<ChatScope>
        label="Sohbet alanı"
        fill
        className="flex w-full"
        value={scope}
        onChange={onChange}
        options={[
          {
            value: "general",
            label: "Genel",
            icon: <IconChat size={14} strokeWidth={1.5} />,
            hint: "Markasız sohbetler: bütün markalara erişir, yeni marka kurdurur",
          },
          {
            value: "brand",
            label: "Marka",
            icon: <IconTag size={14} strokeWidth={1.5} />,
            hint: hasBrands
              ? "Seçili markanın sayfaları ve markaların sohbetleri"
              : "Henüz marka yok: Genel'de markanı kurdur",
            disabled: !hasBrands && scope !== "brand",
          },
        ]}
      />
    </div>
  );
}

export function Sidebar({ width = SIDEBAR_WIDTH }: { width?: number }) {
  const route = useAppStore((s) => s.route);
  const navigate = useAppStore((s) => s.navigate);
  const collapsed = useAppStore((s) => s.collapsedGroups);
  const toggleGroup = useAppStore((s) => s.toggleGroup);
  const currentBrandId = useAppStore((s) => s.currentBrandId);
  const setSearchOpen = useAppStore((s) => s.setSearchOpen);
  const fullScreen = useAppStore((s) => s.window.fullScreen);
  const brands = useBrands();
  const conversations = useConversations();
  const actions = useConversationActions();
  const unreadComments = useUnreadComments(currentBrandId);
  // Customer conversations (features/client-chat): their own group, with the waiting count.
  const clientConversations = useClientConversations();
  const clientSummary = useClientSummary();
  const waiting = useMemo(() => waitingIds(clientSummary.data), [clientSummary.data]);
  const customers = clientConversations.data ?? [];
  const scope = useChatScope();
  const general = scope === "general";
  const hasBrands = (brands.data ?? []).some((b) => b.status === "active");
  const groups = useMemo(
    () =>
      scopedGroups(
        groupConversations(
          conversations.data ?? [],
          (brands.data ?? []).filter((b) => b.status === "active"),
          currentBrandId,
        ),
        scope,
      ),
    [conversations.data, brands.data, currentBrandId, scope],
  );

  return (
    <aside
      aria-label="Kenar çubuğu"
      className="sidebar-surface flex h-full shrink-0 flex-col border-r border-hairline"
      style={{ width }}
    >
      <div className="drag">
        <WindowControls inset={!fullScreen} placement="sidebar" />
      </div>
      {scope !== null && (
        <ChatScopeSwitch
          scope={scope}
          hasBrands={hasBrands}
          onChange={(next) => selectChatScope(next, conversations.data)}
        />
      )}
      <nav
        className="flex shrink-0 flex-col gap-0 pt-0.5 pb-1"
        aria-label={general ? "Genel" : "Marka"}
      >
        <SidebarRow
          icon={<IconPlus size={16} strokeWidth={1.5} />}
          label="Yeni sohbet"
          shortcut="⌘N"
          selected={route.kind === "new"}
          onClick={() => navigate({ kind: "new" })}
        />
        <SidebarRow
          icon={<IconSearch size={16} strokeWidth={1.5} />}
          label="Ara"
          shortcut="⌘K"
          onClick={() => setSearchOpen(true)}
        />
        {!general && (
          <>
            <SidebarRow
              icon={<IconGrid size={16} strokeWidth={1.5} />}
              label="Profil"
              tourId="posts"
              selected={route.kind === "posts"}
              onClick={() => navigate({ kind: "posts" })}
            />
            <SidebarRow
              icon={<IconCalendar size={16} strokeWidth={1.5} />}
              label="Takvim"
              tourId="calendar"
              selected={route.kind === "calendar"}
              onClick={() => navigate({ kind: "calendar" })}
            />
            <SidebarRow
              icon={<IconImage size={16} strokeWidth={1.5} />}
              label="Medya"
              tourId="media"
              selected={route.kind === "media"}
              onClick={() => navigate({ kind: "media" })}
            />
            <SidebarRow
              icon={<IconChart size={16} strokeWidth={1.5} />}
              label="Performans"
              selected={route.kind === "performance"}
              onClick={() => navigate({ kind: "performance" })}
            />
            <SidebarRow
              icon={<IconComments size={16} strokeWidth={1.5} />}
              label="Yorumlar"
              selected={route.kind === "comments"}
              onClick={() => navigate({ kind: "comments" })}
              trailing={<UnreadBadge count={unreadComments} />}
            />
          </>
        )}
        <SidebarRow
          icon={<IconTag size={16} strokeWidth={1.5} />}
          label="Markalar"
          tourId="brands"
          selected={route.kind === "brands" || route.kind === "brand"}
          onClick={() => navigate({ kind: "brands" })}
        />
      </nav>
      <SidebarBody>
        <div className="scroll-area min-h-0 flex-1 pb-3" data-tour="chats">
          {conversations.isLoading && (
            <p className="px-5 pt-3 text-footnote text-fg-3">Sohbetler yükleniyor…</p>
          )}
          {groups.map((group) => {
            if (group.conversations.length === 0 && group.id === "general") {
              return general && !conversations.isLoading ? (
                <p key={group.id} className="px-5 pt-3 text-footnote text-fg-3">
                  Henüz genel sohbet yok
                </p>
              ) : null;
            }
            const expanded = !collapsed.includes(group.id);
            return (
              <section key={group.id} aria-label={group.label} className="flex flex-col">
                <GroupHeader
                  label={group.label}
                  expanded={expanded}
                  onToggle={() => toggleGroup(group.id)}
                />
                {expanded &&
                  group.conversations.map((c) => (
                    <ConversationRow
                      key={c.id}
                      conversation={c}
                      selected={route.kind === "conversation" && route.id === c.id}
                      running={c.activeRunId !== null}
                      onOpen={() => navigate({ kind: "conversation", id: c.id })}
                      menu={actions.menu(c)}
                    />
                  ))}
              </section>
            );
          })}
          {!general && customers.length > 0 && (
            <section aria-label="Müşteriler" className="flex flex-col" data-client-group="">
              <GroupHeader
                label="Müşteriler"
                expanded={!collapsed.includes("clients")}
                onToggle={() => toggleGroup("clients")}
                badge={<WaitingBadge count={clientSummary.data?.waitingCount ?? 0} />}
              />
              {!collapsed.includes("clients") &&
                customers.map((c) => (
                  <ConversationRow
                    key={c.id}
                    conversation={c}
                    selected={route.kind === "conversation" && route.id === c.id}
                    running={c.activeRunId !== null}
                    waiting={waiting.has(c.id) || c.clientWaitingSince != null}
                    onOpen={() => navigate({ kind: "conversation", id: c.id })}
                    menu={actions.menu(c)}
                  />
                ))}
            </section>
          )}
          <SidebarRow
            icon={<IconArchive size={14} strokeWidth={1.5} />}
            label="Arşivlenen sohbetler"
            selected={route.kind === "archive"}
            onClick={() => navigate({ kind: "archive" })}
            className="mt-2.5 text-fg-2"
          />
        </div>
      </SidebarBody>
      <SidebarFooter brands={brands.data ?? []} />
    </aside>
  );
}

/**
 * The sidebar under its navigation: the conversations grouped by brand, or — while a post is open
 * on the canvas — the post's place (`sidebar` slot: Wecra's Layers, features/post-editor). Leaving
 * the post brings the conversations back.
 */
export function SidebarBody({ children }: { children: ReactNode }) {
  const postOpen = useWorkspaceStore((s) => s.active !== null);
  if (postOpen) return <WorkspaceSlot name="sidebar" className="flex min-h-0 flex-1 flex-col" />;
  return <>{children}</>;
}

function SidebarFooter({ brands }: { brands: Brand[] }) {
  const { presence } = useJobs();
  const currentBrandId = useAppStore((s) => s.currentBrandId);
  const setCurrentBrand = useAppStore((s) => s.setCurrentBrand);
  const host = useHost();
  const owner = useOwnerIdentity();
  const scope = useChatScope();
  const name = owner.name || "Studio";
  const brand = brands.find((b) => b.id === currentBrandId);
  const active = brands.filter((b) => b.status === "active");
  const entries: MenuEntry[] = [
    { type: "label", label: "Marka" },
    ...active.map((b, i) => ({
      id: b.id,
      label: b.name,
      checked: b.id === currentBrandId,
      shortcut: i < 9 ? String(i + 1) : undefined,
      onSelect: () => {
        setCurrentBrand(b.id);
        if (scope === "general") selectChatScope("brand");
      },
    })),
  ];
  const place = scope === "general" ? "Genel" : (brand?.name ?? "Studio");
  return (
    <footer className="flex h-[52px] shrink-0 items-center gap-2 border-t border-hairline pr-2.5 pl-4">
      {owner.picture ? (
        <img
          src={owner.picture}
          alt=""
          width={22}
          height={22}
          className="size-[22px] shrink-0 rounded-full object-cover"
        />
      ) : (
        <div className="flex size-[22px] shrink-0 items-center justify-center rounded-full bg-accent text-[11px] font-semibold text-on-accent">
          {name.charAt(0).toLocaleUpperCase("tr-TR")}
        </div>
      )}
      <MenuButton entries={entries} placement="top-start" label="Marka" width={220}>
        {({ ref, onClick, onKeyDown, open, ...aria }) => (
          <button
            ref={ref}
            type="button"
            {...aria}
            onClick={onClick}
            onKeyDown={onKeyDown}
            className="no-drag flex min-w-0 flex-1 items-center gap-1 rounded-full py-1 text-left"
          >
            <span className="truncate text-body font-medium text-fg">{name}</span>
            <span className="truncate text-footnote text-fg-2">· {place}</span>
            <IconChevronDown size={12} className={cn("shrink-0 text-fg-3", open && "text-fg-2")} />
          </button>
        )}
      </MenuButton>
      <span
        className={cn(
          "size-1.5 shrink-0 rounded-full",
          host?.status.kind === "error" ? "bg-danger" : presence?.online ? "bg-success" : "bg-fg-3",
        )}
        title={presence?.online ? "Mac hazır" : "Mac çevrimdışı"}
      />
      <IconButton
        icon={<IconSettings size={16} strokeWidth={1.5} />}
        label="Ayarlar"
        shortcut="⌘,"
        data-tour="settings"
        onClick={() => useAppStore.getState().setSettingsOpen(true)}
      />
    </footer>
  );
}
