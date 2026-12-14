// The web app's phone layout (lib/web-layout.ts "mobile"), after the iPhone app's root
// (StudioIOS App/StudioRootViewController.swift, DrawerViewController.swift): no tab bar; a page
// fills the screen under a slim navigation bar whose round button opens the drawer, which slides
// in from the left and pushes the page aside (rounded, not dimmed). A swipe from the left edge
// opens it, a leftward swipe or a tap on the page closes it. The drawer: the serif "Studio" title,
// the pages, a group below them, and at the bottom the avatar (Hesap) and, where there is one,
// "Yeni sohbet". Safe areas (`env(safe-area-inset-*)`, viewport-fit=cover) are kept clear and
// every control is at least 44 px. Only the web app on a phone uses it.
import { type ReactNode, useCallback, useEffect, useRef } from "react";
import { cn } from "../ui/controls.tsx";
import { IconPlus, IconSidebar } from "../ui/icons.tsx";

/** The drawer's width: most of the screen, a strip of the page stays visible (DrawerMath). */
export const DRAWER_WIDTH = "min(calc(100vw - 92px), 360px)";

const SWIPE_MIN = 60;
const EDGE = 24;

export function MobileShell({
  title,
  trailing,
  leading,
  floatingBar = false,
  drawer,
  drawerOpen,
  onDrawerOpenChange,
  children,
}: {
  /** The navigation bar's title (empty: none). */
  title?: ReactNode;
  /** The navigation bar's right-hand control. */
  trailing?: ReactNode;
  /**
   * In place of the drawer's button (a pushed page's "‹"): the drawer then stays shut, and a
   * swipe from the left edge does not open it.
   */
  leading?: ReactNode;
  /**
   * Edge to edge, as in iOS: the document scrolls, the page runs under Safari's status bar and
   * toolbar, and the bar's controls float over it (styles/app.css `data-doc-scroll`). A page's
   * `.scroll-area` is padded by `--mobile-bar-h` at its top and `--mobile-bottom` at its foot; a
   * composer below it is `data-mobile-foot`.
   */
  floatingBar?: boolean;
  drawer: ReactNode;
  drawerOpen: boolean;
  onDrawerOpenChange(open: boolean): void;
  children: ReactNode;
}) {
  const touch = useRef<{ x: number; y: number; open: boolean } | null>(null);
  const close = useCallback(() => onDrawerOpenChange(false), [onDrawerOpenChange]);

  // The floating bar's pages scroll the document itself (styles/app.css `data-doc-scroll`): only
  // then does Safari run the page under its status bar and toolbar.
  useEffect(() => {
    if (!floatingBar) return;
    const root = document.documentElement;
    root.dataset.docScroll = "";
    return () => {
      delete root.dataset.docScroll;
    };
  }, [floatingBar]);

  // Esc closes the drawer (a keyboard on a tablet).
  useEffect(() => {
    if (!drawerOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [drawerOpen, close]);

  return (
    <div
      data-mobile-shell=""
      data-drawer-open={drawerOpen || undefined}
      className="relative h-full w-full overflow-hidden bg-sidebar"
      style={{ ["--drawer-w" as string]: DRAWER_WIDTH }}
      onTouchStart={(event) => {
        const t = event.touches[0];
        if (!t) return;
        // Closed: only from the left edge (the page's own sideways scrollers keep their swipes).
        touch.current =
          drawerOpen || (t.clientX <= EDGE && !leading)
            ? { x: t.clientX, y: t.clientY, open: drawerOpen }
            : null;
      }}
      onTouchEnd={(event) => {
        const start = touch.current;
        touch.current = null;
        const t = event.changedTouches[0];
        if (!start || !t) return;
        const dx = t.clientX - start.x;
        const dy = t.clientY - start.y;
        if (Math.abs(dx) < SWIPE_MIN || Math.abs(dx) < Math.abs(dy) * 1.5) return;
        if (dx > 0 && !start.open) onDrawerOpenChange(true);
        if (dx < 0 && start.open) onDrawerOpenChange(false);
      }}
    >
      <aside
        aria-label="Kenar çubuğu"
        aria-hidden={!drawerOpen}
        inert={!drawerOpen}
        className="mobile-drawer absolute inset-y-0 left-0 flex flex-col"
        style={{ width: "var(--drawer-w)" }}
      >
        {drawer}
      </aside>
      <div
        className={cn(
          "mobile-page absolute inset-0 flex flex-col overflow-hidden bg-page",
          floatingBar && "mobile-page-floating",
          drawerOpen && "rounded-[28px] shadow-lg",
        )}
        style={{
          transform: drawerOpen ? "translateX(var(--drawer-w))" : undefined,
          ["--mobile-bar-h" as string]: "calc(52px + env(safe-area-inset-top))",
        }}
      >
        <header
          className={cn(
            "flex shrink-0 items-center gap-1 px-3",
            floatingBar && "absolute inset-x-0 top-0 z-[2]",
          )}
          style={{
            paddingTop: "env(safe-area-inset-top)",
            height: "calc(52px + env(safe-area-inset-top))",
            paddingLeft: "max(12px, env(safe-area-inset-left))",
            paddingRight: "max(12px, env(safe-area-inset-right))",
          }}
        >
          {leading ?? (
            <button
              type="button"
              aria-label="Kenar çubuğunu aç"
              aria-expanded={drawerOpen}
              onClick={() => onDrawerOpenChange(!drawerOpen)}
              className="glass flex size-11 shrink-0 items-center justify-center rounded-full text-fg"
            >
              <IconSidebar size={20} strokeWidth={1.6} />
            </button>
          )}
          <div className="min-w-0 flex-1 truncate px-2 text-center text-[17px] font-semibold text-fg">
            {title}
          </div>
          <div className="flex min-w-11 shrink-0 items-center justify-end">{trailing}</div>
        </header>
        <div
          className="flex min-h-0 flex-1 flex-col"
          style={{
            // Without the floating bar the page stops above Safari's toolbar.
            paddingBottom: floatingBar ? undefined : "var(--mobile-bottom)",
            paddingLeft: "env(safe-area-inset-left)",
            paddingRight: "env(safe-area-inset-right)",
          }}
        >
          {children}
        </div>
        {drawerOpen && (
          <button
            type="button"
            aria-label="Kenar çubuğunu kapat"
            className="absolute inset-0 z-10 cursor-default"
            onClick={close}
          />
        )}
      </div>
    </div>
  );
}

/** The drawer's inside: the "Studio" title, the scrolling rows, the bottom bar. */
export function DrawerLayout({ children, footer }: { children: ReactNode; footer: ReactNode }) {
  return (
    <div
      className="flex h-full min-h-0 flex-col"
      style={{
        paddingTop: "env(safe-area-inset-top)",
        paddingLeft: "env(safe-area-inset-left)",
      }}
    >
      <h2 className="shrink-0 px-5 pt-3 pb-2 font-serif text-[32px] leading-[40px] font-semibold text-fg">
        Studio
      </h2>
      <nav aria-label="Bölümler" className="scroll-area min-h-0 flex-1 px-2 pb-3">
        {children}
      </nav>
      <div
        className="flex shrink-0 items-center gap-3 px-4 pt-2"
        style={{ paddingBottom: "max(12px, env(safe-area-inset-bottom))" }}
      >
        {footer}
      </div>
    </div>
  );
}

export function DrawerRow({
  icon,
  label,
  detail,
  selected = false,
  badge,
  onClick,
}: {
  icon?: ReactNode;
  label: string;
  detail?: string;
  selected?: boolean;
  badge?: ReactNode;
  onClick(): void;
}) {
  return (
    <button
      type="button"
      aria-current={selected ? "page" : undefined}
      data-selected={selected || undefined}
      onClick={onClick}
      className="flex min-h-11 w-full items-center gap-3 rounded-[14px] px-3 py-2 text-left text-[17px] text-fg active:bg-control data-[selected]:bg-selected"
    >
      {icon && (
        <span className="flex size-6 shrink-0 items-center justify-center text-icon">{icon}</span>
      )}
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate">{label}</span>
        {detail && <span className="truncate text-footnote text-fg-2">{detail}</span>}
      </span>
      {badge}
    </button>
  );
}

export function DrawerHeader({ children }: { children: ReactNode }) {
  return <h3 className="px-3 pt-5 pb-1 text-[15px] font-medium text-fg-2">{children}</h3>;
}

/** A line in the drawer that is not a button (the iPhone's placeholder rows). */
export function DrawerNote({ children }: { children: ReactNode }) {
  return <p className="px-3 py-2 text-[15px] text-fg-3">{children}</p>;
}

/** The bottom bar's avatar (opens Hesap). */
export function DrawerAvatar({
  name,
  label = "Hesap",
  onClick,
}: {
  name: string;
  label?: string;
  onClick(): void;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      onClick={onClick}
      className="glass flex size-11 shrink-0 items-center justify-center rounded-full text-[17px] font-semibold text-fg"
    >
      {(name.trim() || "S").charAt(0).toLocaleUpperCase("tr-TR")}
    </button>
  );
}

/** The bottom bar's "Yeni sohbet" capsule. */
export function DrawerNewChat({ onClick, disabled }: { onClick(): void; disabled?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="ml-auto flex h-11 shrink-0 items-center gap-2 rounded-full bg-fg pr-[18px] pl-4 text-[16px] font-medium whitespace-nowrap text-page disabled:opacity-40"
    >
      <IconPlus size={16} strokeWidth={2} />
      Yeni sohbet
    </button>
  );
}

/** A page's large title under the navigation bar (the iPhone's large titles). */
export function MobileLargeTitle({ title, detail }: { title: string; detail?: string }) {
  return (
    <header className="px-5 pt-1 pb-3">
      <h1 className="text-[30px] leading-[36px] font-bold text-fg">{title}</h1>
      {detail && <p className="pt-0.5 text-body text-fg-2">{detail}</p>}
    </header>
  );
}
