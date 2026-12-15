// The customer's app in the web app on a phone (lib/web-layout.ts "mobile"), laid out like
// Instagram (2026-12-15): a solid bar at the top (a pushed page's "‹" with its title, as
// Instagram's "‹ Gönderi"), the page scrolling the document under it, and the tab bar at the
// bottom: Profil, Takvim, Onay bekleyenler (with its count), Sohbet and, last, the brand's round
// logo for Hesap (Sonuçlar and Malzeme gönder open from there). The pages are the customer app's
// own (client-*.tsx), the same calls (`/api/client/*`).
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Button, cn } from "../../components/ui/controls.tsx";
import { IconComments } from "../../components/ui/icons.tsx";
import {
  InstaChevronLeft,
  InstaChevronRight,
  InstaPlus,
  TabApprove,
  TabCalendar,
  TabHome,
  TabMessages,
} from "../../components/ui/insta-icons.tsx";
import { describeError } from "../../lib/api.ts";
import { awaitingApproval } from "./adapter.ts";
import { ClientAccountMobile } from "./client-account.tsx";
import { Transcript } from "./client-chat.tsx";
import { type ClientPage, clientKeys, useClient } from "./client-context.ts";
import { BrandAvatar } from "./client-post-page.tsx";
import { useClientContents } from "./client-profile.tsx";

/** The top bar's height under the status bar, and the tab bar's above the home indicator. */
const BAR = 44;
const TABS = 50;

function useConversations() {
  const { api, brandId } = useClient();
  return useQuery({
    queryKey: clientKeys.conversations(brandId),
    queryFn: async () =>
      (await api.conversations.list({ ...(brandId ? { brandId } : {}), limit: 50 })).items,
    enabled: brandId !== null,
    staleTime: 30_000,
  });
}

/** Sohbet: the conversations with the agency, newest first; one opens its transcript. */
function ChatList({
  onOpen,
  creating,
  onCreate,
}: {
  onOpen(id: string): void;
  creating: boolean;
  onCreate(): void;
}) {
  const conversations = useConversations();
  const list = conversations.data ?? [];
  if (list.length === 0) {
    return (
      <div className="scroll-area flex min-w-0 flex-1 flex-col items-center justify-center gap-3 px-8 text-center">
        <p className="text-body text-fg-2">
          {conversations.isLoading
            ? "Yükleniyor…"
            : "Ajansınla buradan yazışırsın: postların, takvimin ya da isteklerin hakkında sor."}
        </p>
        {!conversations.isLoading && (
          <Button variant="primary" className="h-11" disabled={creating} onClick={onCreate}>
            Sohbet başlat
          </Button>
        )}
      </div>
    );
  }
  return (
    <div className="scroll-area min-h-0 flex-1">
      <ul aria-label="Sohbetler" className="flex flex-col py-1">
        {list.map((c) => (
          <li key={c.id}>
            <button
              type="button"
              onClick={() => onOpen(c.id)}
              className="flex min-h-14 w-full items-center gap-3 px-4 text-left active:bg-control"
            >
              <span className="flex size-11 shrink-0 items-center justify-center rounded-full bg-control text-fg">
                <IconComments size={20} strokeWidth={1.6} />
              </span>
              <span className="min-w-0 flex-1 truncate text-body font-medium text-fg">
                {c.title || "Yeni sohbet"}
              </span>
              <InstaChevronRight size={18} className="shrink-0 text-fg-3" />
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function ClientMobile({ body }: { body: React.ReactNode }) {
  const { api, page, setPage, brands, brandId, nav } = useClient();
  const queryClient = useQueryClient();
  const [chatId, setChatId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Sohbet covers the tab bar like Instagram's messages: "‹" returns to the tab it was opened from.
  const [from, setFrom] = useState<ClientPage>("profile");
  const contents = useClientContents();
  const conversations = useConversations();
  const waiting = awaitingApproval(contents.data ?? []).length;
  const brand = brands.find((b) => b.id === brandId);

  // The document scrolls (styles/app.css `data-doc-scroll`): Safari then runs the page under its
  // toolbar; the bars are fixed over it.
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.docScroll = "";
    return () => {
      delete root.dataset.docScroll;
    };
  }, []);

  // Another brand: its own conversations.
  useEffect(() => {
    if (brandId) setChatId(null);
  }, [brandId]);

  const go = (next: ClientPage) => {
    if (next === "chat") {
      setChatId(null);
      if (page !== "chat") setFrom(page);
    }
    setPage(next);
    window.scrollTo(0, 0);
  };
  const create = async () => {
    if (!brandId) return;
    setCreating(true);
    setError(null);
    try {
      const conversation = await api.conversations.create({ brandId });
      await queryClient.invalidateQueries({ queryKey: clientKeys.conversations(brandId) });
      setChatId(conversation.id);
      setPage("chat");
    } catch (e) {
      setError(describeError(e));
    } finally {
      setCreating(false);
    }
  };

  // The top bar: a pushed page's "‹" and title, else the page's own name.
  const chatTitle = (conversations.data ?? []).find((c) => c.id === chatId)?.title || "Sohbet";
  const back: (() => void) | null = nav
    ? nav.back
    : page === "chat"
      ? chatId
        ? () => setChatId(null)
        : () => go(from)
      : page === "results" || page === "uploads"
        ? () => go("account")
        : null;
  const title = nav
    ? nav.title
    : {
        profile: brand?.name ?? "",
        approvals: "Onay bekleyenler",
        calendar: "Takvim",
        chat: chatId ? chatTitle : "Sohbetler",
        account: "Ayarlar",
        results: "Sonuçlar",
        uploads: "Malzeme gönder",
      }[page];
  const trailing =
    !nav && page === "chat" && !chatId ? (
      <button
        type="button"
        aria-label="Yeni sohbet"
        disabled={creating || !brandId}
        onClick={() => void create()}
        className="flex size-11 items-center justify-center text-fg disabled:opacity-40"
      >
        <InstaPlus size={24} />
      </button>
    ) : null;

  // Ana sayfa (the profile) has no top bar: its own header names the brand.
  const bar = Boolean(nav) || page !== "profile";
  const tabbed = page !== "chat";
  const tabsH = tabbed
    ? `calc(${TABS}px + env(safe-area-inset-bottom))`
    : "env(safe-area-inset-bottom)";
  const tab: ClientPage = page === "results" || page === "uploads" ? "account" : page;
  const tabs: { id: ClientPage; label: string; icon(active: boolean): React.ReactNode }[] = [
    { id: "profile", label: "Profil", icon: (a) => <TabHome active={a} /> },
    { id: "approvals", label: "Onay bekleyenler", icon: (a) => <TabApprove active={a} /> },
    { id: "chat", label: "Sohbet", icon: (a) => <TabMessages active={a} /> },
    { id: "calendar", label: "Takvim", icon: (a) => <TabCalendar active={a} /> },
    {
      id: "account",
      label: "Ayarlar",
      icon: (a) => (
        <span className={cn("flex rounded-full p-[2px]", a && "ring-2 ring-fg")}>
          <BrandAvatar
            name={brand?.name ?? "Marka"}
            logoAssetId={brand?.logoAssetId ?? null}
            size={28}
          />
        </span>
      ),
    },
  ];

  const content =
    page === "chat" && !nav ? (
      chatId ? (
        <Transcript key={chatId} id={chatId} />
      ) : (
        <ChatList onOpen={setChatId} creating={creating} onCreate={() => void create()} />
      )
    ) : page === "account" ? (
      <ClientAccountMobile go={go} />
    ) : (
      body
    );

  return (
    <div
      data-surface="client-mobile"
      className="client-insta relative min-h-full w-full bg-page"
      style={{
        ["--mobile-bar-h" as string]: bar
          ? `calc(${BAR}px + env(safe-area-inset-top))`
          : "calc(env(safe-area-inset-top) + 8px)",
        ["--mobile-bottom" as string]: tabsH,
        ["--mobile-tabs-h" as string]: tabsH,
      }}
    >
      {/* The top bar, solid like Instagram's: Safari paints the status bar in its colour. */}
      {bar && (
        <header
          className="fixed inset-x-0 top-0 z-[5] grid grid-cols-[56px_1fr_56px] items-center border-b border-hairline bg-page"
          style={{
            paddingTop: "env(safe-area-inset-top)",
            height: "var(--mobile-bar-h)",
            paddingLeft: "env(safe-area-inset-left)",
            paddingRight: "env(safe-area-inset-right)",
          }}
        >
          <div className="flex justify-start pl-1">
            {back && (
              <button
                type="button"
                aria-label="Geri"
                onClick={back}
                className="flex size-11 items-center justify-center text-fg"
              >
                <InstaChevronLeft size={26} />
              </button>
            )}
          </div>
          <h1 className="truncate text-center text-[17px] font-semibold text-fg">{title}</h1>
          <div className="flex justify-end pr-1">{trailing}</div>
        </header>
      )}
      {error && (
        <p
          role="alert"
          className="fixed inset-x-4 z-[5] rounded-[12px] bg-field px-3 py-2 text-footnote text-danger"
          style={{ top: "calc(var(--mobile-bar-h) + 8px)" }}
        >
          {error}
        </p>
      )}
      <main className="mobile-page-floating flex min-h-full flex-col">{content}</main>
      {tabbed && (
        <nav
          aria-label="Bölümler"
          className="fixed inset-x-0 bottom-0 z-[5] border-t border-hairline bg-page"
          style={{
            paddingBottom: "env(safe-area-inset-bottom)",
            paddingLeft: "env(safe-area-inset-left)",
            paddingRight: "env(safe-area-inset-right)",
          }}
        >
          <ul className="flex" style={{ height: TABS }}>
            {tabs.map((t) => {
              const active = tab === t.id;
              return (
                <li key={t.id} className="flex flex-1">
                  <button
                    type="button"
                    aria-label={t.label}
                    aria-current={active ? "page" : undefined}
                    onClick={() => {
                      // Its own tab over a pushed post: back to the page under it.
                      if (nav && active) {
                        nav.back();
                        return;
                      }
                      // Another tab: drop the post's history entry (the page change closes it).
                      if ((window.history.state as { clientPost?: unknown } | null)?.clientPost) {
                        window.history.replaceState(null, "");
                      }
                      go(t.id);
                    }}
                    className="relative flex flex-1 items-center justify-center text-fg"
                  >
                    {t.icon(active)}
                    {t.id === "approvals" && waiting > 0 && (
                      <span
                        role="status"
                        aria-label={`${waiting} post onay bekliyor`}
                        className="absolute top-1.5 left-[calc(50%+6px)] flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-accent px-1 text-[11px] font-semibold text-on-accent tabular-nums"
                      >
                        {waiting}
                      </span>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
        </nav>
      )}
    </div>
  );
}
