// The customer's app on the Mac (a `client` account, roles of 2026-11-27): a plain window with
// Profil (the owner's Profil tiles and viewer, nothing to edit), Onay bekleyenler, Takvim, a
// restricted Sohbet and Hesap. Every call goes to `/api/client/*` (portal-api.ts) and every
// picture to the customer's own media routes (lib/api.ts setAssetSource); the owner's views are
// fed through the adapter (adapter.ts), never copied.
// The web app adds the iPhone's Sonuçlar and Malzeme gönder, and on a phone (lib/web-layout.ts)
// takes the iPhone's layout (client-mobile.tsx). The Mac app's window is unchanged.
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Lightbox } from "../../components/chat/lightbox.tsx";
import { cn } from "../../components/ui/controls.tsx";
import {
  IconCalendar,
  IconChart,
  IconChevronDown,
  IconComments,
  IconGrid,
  IconSettings,
  IconTag,
  IconUpload,
} from "../../components/ui/icons.tsx";
import { MenuButton, type MenuEntry } from "../../components/ui/menu.tsx";
import { ToastHost } from "../../components/ui/popover.tsx";
import { cloudAwareFetch, describeError, setAssetSource } from "../../lib/api.ts";
import { bridge } from "../../lib/bridge.ts";
import { isWeb, windowChrome } from "../../lib/platform.ts";
import { useWebLayout } from "../../lib/web-layout.ts";
import { useAppStore } from "../../state/app-store.ts";
import { useAccess } from "../access/use-access.tsx";
import { CloudPrompts } from "../cloud/prompts.tsx";
import { requestReauth } from "../cloud/store.ts";
import { awaitingApproval } from "./adapter.ts";
import { ClientAccount } from "./client-account.tsx";
import { ClientCalendar } from "./client-calendar.tsx";
import { ClientChat } from "./client-chat.tsx";
import {
  ClientContext,
  type ClientNav,
  type ClientPage,
  clientKeys,
  useClient,
} from "./client-context.ts";
import { ClientMobile } from "./client-mobile.tsx";
import { ClientProfile, useClientContents } from "./client-profile.tsx";
import { ClientResults } from "./client-results.tsx";
import { ClientUploads } from "./client-uploads.tsx";
import { type ClientPortalApi, createClientPortalApi } from "./portal-api.ts";

/** The customer's portal API with the app's cloud handling (step-up dialog, lost session). */
export function createClientApi(): ClientPortalApi {
  return createClientPortalApi(
    cloudAwareFetch({
      active: () => true,
      reauth: requestReauth,
      unauthorized: () => bridge().cloud?.sessionLost(),
    }),
  );
}

const PAGES: { id: ClientPage; label: string; icon: React.ReactNode }[] = [
  { id: "profile", label: "Profil", icon: <IconGrid size={16} strokeWidth={1.5} /> },
  { id: "approvals", label: "Onay bekleyenler", icon: <IconTag size={16} strokeWidth={1.5} /> },
  { id: "calendar", label: "Takvim", icon: <IconCalendar size={16} strokeWidth={1.5} /> },
  { id: "chat", label: "Sohbet", icon: <IconComments size={16} strokeWidth={1.5} /> },
  { id: "account", label: "Hesap", icon: <IconSettings size={16} strokeWidth={1.5} /> },
];

/** The web app's pages: the Mac's, with Sonuçlar and Malzeme gönder after Takvim. */
const WEB_PAGES: typeof PAGES = [
  ...PAGES.slice(0, 3),
  { id: "results", label: "Sonuçlar", icon: <IconChart size={16} strokeWidth={1.5} /> },
  { id: "uploads", label: "Malzeme gönder", icon: <IconUpload size={16} strokeWidth={1.5} /> },
  ...PAGES.slice(3),
];

/** The sidebar's pages on this platform. */
export function clientPages(web: boolean): readonly { id: ClientPage; label: string }[] {
  return web ? WEB_PAGES : PAGES;
}

function ClientSidebar() {
  const { page, setPage, brands, brandId, setBrand } = useClient();
  const access = useAccess();
  const fullScreen = useAppStore((s) => s.window.fullScreen);
  const contents = useClientContents();
  const waiting = awaitingApproval(contents.data ?? []).length;
  const brand = brands.find((b) => b.id === brandId);
  const entries: MenuEntry[] = [
    { type: "label", label: "Marka" },
    ...brands.map((b) => ({
      id: b.id,
      label: b.name,
      checked: b.id === brandId,
      onSelect: () => setBrand(b.id),
    })),
  ];
  return (
    <aside
      aria-label="Kenar çubuğu"
      className="sidebar-surface flex h-full w-[232px] shrink-0 flex-col border-r border-hairline"
    >
      <div
        className="drag h-11 shrink-0"
        style={{ paddingLeft: fullScreen ? 12 : windowChrome().leftInset }}
      />
      <nav aria-label="Bölümler" className="flex flex-col pt-0.5">
        {(isWeb() ? WEB_PAGES : PAGES).map((p) => (
          // biome-ignore lint/a11y/useSemanticElements: same row look as the owner's sidebar
          <div
            key={p.id}
            role="button"
            tabIndex={0}
            aria-current={page === p.id ? "page" : undefined}
            data-selected={page === p.id || undefined}
            onClick={() => setPage(p.id)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                setPage(p.id);
              }
            }}
            className="no-drag mx-2 flex h-8 items-center gap-2.5 rounded-full px-2.5 text-body text-fg transition-colors duration-150 hover:bg-control data-[selected]:bg-selected"
          >
            <span className="flex size-4 shrink-0 items-center justify-center text-icon">
              {p.icon}
            </span>
            <span className="min-w-0 flex-1 truncate">{p.label}</span>
            {p.id === "approvals" && waiting > 0 && (
              <span
                role="status"
                aria-label={`${waiting} post onay bekliyor`}
                className="flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-accent px-1.5 text-caption font-medium text-on-accent tabular-nums"
              >
                {waiting}
              </span>
            )}
          </div>
        ))}
      </nav>
      <div className="flex-1" />
      <footer className="flex h-[52px] shrink-0 items-center gap-2 border-t border-hairline pr-2.5 pl-4">
        <div className="flex size-[22px] shrink-0 items-center justify-center rounded-full bg-accent text-[11px] font-semibold text-on-accent">
          {(access.name || "M").charAt(0).toLocaleUpperCase("tr-TR")}
        </div>
        {brands.length > 1 ? (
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
                <span className="truncate text-body font-medium text-fg">
                  {brand?.name ?? "Marka"}
                </span>
                <IconChevronDown
                  size={12}
                  className={cn("shrink-0 text-fg-3", open && "text-fg-2")}
                />
              </button>
            )}
          </MenuButton>
        ) : (
          <span className="min-w-0 flex-1 truncate text-body font-medium text-fg">
            {brand?.name ?? access.name ?? "Studio"}
          </span>
        )}
        <span className="text-footnote text-fg-3">{access.roleLabel}</span>
      </footer>
    </aside>
  );
}

function ClientBody() {
  const { page, brandId, brands } = useClient();
  if (brands.length === 0 || !brandId) {
    return (
      <div className="flex min-w-0 flex-1 flex-col items-center justify-center px-8 text-center text-body text-fg-2">
        Hesabına henüz bir marka bağlanmadı. Ajansınla görüş.
      </div>
    );
  }
  switch (page) {
    case "profile":
      return <ClientProfile />;
    case "approvals":
      return <ClientProfile only="approvals" />;
    case "calendar":
      return <ClientCalendar />;
    case "chat":
      return <ClientChat />;
    case "account":
      return <ClientAccount />;
    case "results":
      return <ClientResults />;
    case "uploads":
      return <ClientUploads />;
  }
}

export function ClientShell({ api }: { api: ClientPortalApi }) {
  // Pictures come from the customer's own media routes while this app is on screen.
  useState(() => setAssetSource("client"));
  useEffect(() => () => setAssetSource("owner"), []);
  const [page, setPage] = useState<ClientPage>("profile");
  const [picked, setPicked] = useState<string | null>(null);
  const [nav, setNav] = useState<ClientNav | null>(null);
  const brands = useQuery({
    queryKey: clientKeys.brands,
    queryFn: async () => (await api.brands()).items,
    staleTime: 60_000,
  });
  const list = brands.data ?? [];
  const brandId = list.some((b) => b.id === picked) ? picked : (list[0]?.id ?? null);
  const value = useMemo(
    () => ({ api, brands: list, brandId, setBrand: setPicked, page, setPage, nav, setNav }),
    [api, list, brandId, page, nav],
  );
  const mobile = useWebLayout() === "mobile";
  const body = brands.isError ? (
    <p role="alert" className="px-8 text-body text-danger">
      {describeError(brands.error)}
    </p>
  ) : brands.isLoading ? null : (
    <ClientBody />
  );
  if (mobile) {
    return (
      <ClientContext.Provider value={value}>
        <ClientMobile body={body} />
      </ClientContext.Provider>
    );
  }
  return (
    <ClientContext.Provider value={value}>
      <div className="flex h-full w-full overflow-hidden">
        <ClientSidebar />
        <main className="relative flex min-w-0 flex-1 flex-col bg-page">
          <div className="drag h-11 shrink-0" />
          {body}
        </main>
      </div>
    </ClientContext.Provider>
  );
}

export default function ClientApp() {
  const api = useMemo(() => createClientApi(), []);
  return (
    <>
      <ClientShell api={api} />
      <CloudPrompts />
      <Lightbox />
      <ToastHost />
    </>
  );
}
