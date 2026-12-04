// The owner's web app ("Mac'e bağlı değil", the Mac-first plan of 2026-12-04): what the iPhone
// shows while the Mac is not connected, and nothing else. The cloud's copy of posts, brands and
// media is incomplete and misleading under the Mac-first plan, so the full app is not offered:
// - a desktop browser: the Mac app's look, a sidebar with two pages (Takvim, Sohbet), the "Mac'e
//   bağlı değil" note under them and the account at the bottom;
// - a phone: the iPhone's MacGate (StudioIOS MacOff/MacGateViewController.swift) as the home,
//   the drawer with "Yayın takvimi", "Bulut sohbeti" and "Durum", the avatar for Hesap.
// Only the web app (`isWeb()`) shows it; the Mac app keeps its own shell (components/shell).
import { useState } from "react";
import { Lightbox } from "../../components/chat/lightbox.tsx";
import {
  DrawerAvatar,
  DrawerHeader,
  DrawerLayout,
  DrawerNote,
  DrawerRow,
  MobileShell,
} from "../../components/shell/mobile-shell.tsx";
import {
  IconCalendar,
  IconChevronRight,
  IconCloud,
  IconComments,
} from "../../components/ui/icons.tsx";
import { ToastHost } from "../../components/ui/popover.tsx";
import { useWebLayout, type WebLayout } from "../../lib/web-layout.ts";
import { useAccess } from "../access/use-access.tsx";
import { CloudPrompts } from "../cloud/prompts.tsx";
import { CloudSchedulePage } from "./cloud-schedule.tsx";
import { MacOffChat } from "./mac-off-chat.tsx";
import { MAC_OFF } from "./mac-off-model.ts";
import { OwnerAccount } from "./owner-account.tsx";

export type OwnerWebPage = "home" | "calendar" | "chat" | "account";

/** The page a layout opens on: the gate on a phone, the calendar on a desktop. */
export function initialOwnerPage(layout: WebLayout): OwnerWebPage {
  return layout === "mobile" ? "home" : "calendar";
}

function PageBody({
  page,
  layout,
  onOpen,
}: {
  page: OwnerWebPage;
  layout: WebLayout;
  onOpen(page: OwnerWebPage): void;
}) {
  switch (page) {
    case "calendar":
      return <CloudSchedulePage layout={layout} />;
    case "chat":
      return <MacOffChat />;
    case "account":
      return <OwnerAccount />;
    case "home":
      return <MacGate onOpen={onOpen} />;
  }
}

// --- desktop ------------------------------------------------------------------------------------

const DESKTOP_PAGES: { id: OwnerWebPage; label: string; icon: React.ReactNode }[] = [
  { id: "calendar", label: "Takvim", icon: <IconCalendar size={16} strokeWidth={1.5} /> },
  { id: "chat", label: "Sohbet", icon: <IconComments size={16} strokeWidth={1.5} /> },
];

function DesktopRow({
  label,
  icon,
  selected,
  onClick,
}: {
  label: string;
  icon: React.ReactNode;
  selected: boolean;
  onClick(): void;
}) {
  return (
    <button
      type="button"
      aria-current={selected ? "page" : undefined}
      data-selected={selected || undefined}
      onClick={onClick}
      className="no-drag mx-2 flex h-8 items-center gap-2.5 rounded-full px-2.5 text-left text-body text-fg transition-colors duration-150 hover:bg-control data-[selected]:bg-selected"
    >
      <span className="flex size-4 shrink-0 items-center justify-center text-icon">{icon}</span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
    </button>
  );
}

function OwnerDesktop({
  page,
  setPage,
}: {
  page: OwnerWebPage;
  setPage(page: OwnerWebPage): void;
}) {
  const access = useAccess();
  return (
    <div className="flex h-full w-full overflow-hidden" data-surface="mac-off">
      <aside
        aria-label="Kenar çubuğu"
        className="sidebar-surface flex h-full w-[232px] shrink-0 flex-col border-r border-hairline"
      >
        <div className="h-11 shrink-0" />
        <nav aria-label="Bölümler" className="flex flex-col pt-0.5">
          {DESKTOP_PAGES.map((p) => (
            <DesktopRow
              key={p.id}
              label={p.label}
              icon={p.icon}
              selected={page === p.id}
              onClick={() => setPage(p.id)}
            />
          ))}
        </nav>
        <div className="flex-1" />
        <section
          aria-label="Durum"
          className="mx-3 mb-3 flex flex-col gap-1 rounded-[12px] bg-control px-3 py-2.5"
        >
          <span className="flex items-center gap-1.5 text-footnote font-semibold text-fg">
            <IconCloud size={14} strokeWidth={1.6} className="text-fg-2" />
            {MAC_OFF.title}
          </span>
          <span className="text-footnote text-fg-2">{MAC_OFF.message}</span>
        </section>
        <footer className="flex h-[52px] shrink-0 items-center border-t border-hairline px-2">
          <button
            type="button"
            aria-label="Hesap"
            aria-current={page === "account" ? "page" : undefined}
            data-selected={page === "account" || undefined}
            onClick={() => setPage("account")}
            className="no-drag flex h-9 min-w-0 flex-1 items-center gap-2 rounded-full px-2 text-left hover:bg-control data-[selected]:bg-selected"
          >
            <span className="flex size-[22px] shrink-0 items-center justify-center rounded-full bg-accent text-[11px] font-semibold text-on-accent">
              {(access.name || "S").charAt(0).toLocaleUpperCase("tr-TR")}
            </span>
            <span className="min-w-0 flex-1 truncate text-body font-medium text-fg">
              {access.name || "Hesap"}
            </span>
            <span className="text-footnote text-fg-3">{access.roleLabel}</span>
          </button>
        </footer>
      </aside>
      <main className="relative flex min-w-0 flex-1 flex-col bg-page">
        <div className="h-11 shrink-0" />
        <PageBody page={page} layout="desktop" onOpen={setPage} />
      </main>
    </div>
  );
}

// --- phone --------------------------------------------------------------------------------------

/** The iPhone's MacGate on the cloud: the calm note and the two cloud surfaces. */
function MacGate({ onOpen }: { onOpen(page: OwnerWebPage): void }) {
  const rows: { id: OwnerWebPage; title: string; detail: string; icon: React.ReactNode }[] = [
    {
      id: "calendar",
      title: MAC_OFF.scheduleTitle,
      detail: MAC_OFF.scheduleDetail,
      icon: <IconCalendar size={22} strokeWidth={1.5} />,
    },
    {
      id: "chat",
      title: MAC_OFF.chatTitle,
      detail: MAC_OFF.chatDetail,
      icon: <IconComments size={22} strokeWidth={1.5} />,
    },
  ];
  return (
    <div className="scroll-area min-h-0 flex-1" data-page="mac-gate">
      <div className="mx-auto flex min-h-full w-full max-w-[520px] flex-col justify-center gap-7 px-6 py-8">
        <div className="flex flex-col items-center gap-2.5 text-center">
          <IconCloud size={44} strokeWidth={1.1} className="mb-1.5 text-fg-2" />
          <h1 className="text-[22px] leading-[28px] font-semibold text-fg">{MAC_OFF.title}</h1>
          <p className="text-[17px] leading-[24px] text-fg-2">{MAC_OFF.message}</p>
        </div>
        <section aria-label={MAC_OFF.cloudHeader} className="flex flex-col gap-2">
          <h2 className="text-footnote font-semibold text-fg-2">{MAC_OFF.cloudHeader}</h2>
          {rows.map((row) => (
            <button
              key={row.id}
              type="button"
              onClick={() => onOpen(row.id)}
              className="flex min-h-11 items-center gap-3 rounded-[16px] bg-control px-4 py-3.5 text-left active:bg-control-hover"
            >
              <span className="shrink-0 text-fg">{row.icon}</span>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="text-[17px] font-semibold text-fg">{row.title}</span>
                <span className="text-footnote text-fg-2">{row.detail}</span>
              </span>
              <IconChevronRight size={16} className="shrink-0 text-fg-3" />
            </button>
          ))}
        </section>
      </div>
    </div>
  );
}

const MOBILE_TITLES: Record<OwnerWebPage, string> = {
  home: "",
  calendar: "",
  chat: MAC_OFF.chatTitle,
  account: "",
};

function OwnerMobile({ page, setPage }: { page: OwnerWebPage; setPage(page: OwnerWebPage): void }) {
  const access = useAccess();
  const [open, setOpen] = useState(false);
  const go = (next: OwnerWebPage) => {
    setPage(next);
    setOpen(false);
  };
  return (
    <div className="h-full w-full" data-surface="mac-off">
      <MobileShell
        title={MOBILE_TITLES[page]}
        drawerOpen={open}
        onDrawerOpenChange={setOpen}
        drawer={
          <DrawerLayout footer={<DrawerAvatar name={access.name} onClick={() => go("account")} />}>
            <DrawerRow
              icon={<IconCalendar size={20} strokeWidth={1.5} />}
              label={MAC_OFF.scheduleTitle}
              selected={page === "calendar"}
              onClick={() => go("calendar")}
            />
            <DrawerRow
              icon={<IconComments size={20} strokeWidth={1.5} />}
              label={MAC_OFF.chatTitle}
              selected={page === "chat"}
              onClick={() => go("chat")}
            />
            <DrawerHeader>Durum</DrawerHeader>
            <DrawerNote>{MAC_OFF.title}</DrawerNote>
          </DrawerLayout>
        }
      >
        <PageBody page={page} layout="mobile" onOpen={go} />
      </MobileShell>
    </div>
  );
}

// --- the surface --------------------------------------------------------------------------------

export function OwnerWebSurface() {
  const layout = useWebLayout();
  const [page, setPage] = useState<OwnerWebPage>(() => initialOwnerPage(layout));
  // The gate is the phone's home only; a desktop shows the calendar in its place.
  const shown = layout === "desktop" && page === "home" ? "calendar" : page;
  return layout === "mobile" ? (
    <OwnerMobile page={page} setPage={setPage} />
  ) : (
    <OwnerDesktop page={shown} setPage={setPage} />
  );
}

export default function OwnerWebApp() {
  return (
    <>
      <OwnerWebSurface />
      <CloudPrompts />
      <Lightbox />
      <ToastHost />
    </>
  );
}
