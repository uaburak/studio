// The customer's Profil and "Onay bekleyenler", after Instagram's profile (2026-12-14): the
// brand's picture, name (a menu of the customer's brands when there are several, like
// Instagram's account switcher) and counts, the Gönderiler / Reels / Hikâyeler tabs and the
// three-column grid with the owner's tiles (state labels, carousel / Reels marks). A tile opens
// the post's "Gönderi" page in place (client-post-page.tsx): no image viewer, no dialog; the
// browser's back (and a phone's back gesture) returns to the grid where it was.
import type { ClientContentSummary } from "@studio/contract";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";
import { cn, Spinner } from "../../components/ui/controls.tsx";
import { IconChevronDown } from "../../components/ui/icons.tsx";
import { InstaGrid, InstaReels, InstaStories } from "../../components/ui/insta-icons.tsx";
import { MenuButton, type MenuEntry } from "../../components/ui/menu.tsx";
import { describeError } from "../../lib/api.ts";
import type { PostCard, ProfileTab } from "../posts/board.ts";
import { PROFILE_TABS, tabMatches } from "../posts/board.ts";
import { PostCardView, type PostCardViewActions } from "../posts/post-card.tsx";
import { awaitingApproval, changesRequested, clientCard } from "./adapter.ts";
import { clientKeys, useClient } from "./client-context.ts";
import { BrandAvatar, ClientPostPage } from "./client-post-page.tsx";

const GRID = "grid grid-cols-3 gap-[1.5px]";

export function useClientContents() {
  const { api, brandId } = useClient();
  return useQuery({
    queryKey: clientKeys.contents(brandId),
    queryFn: async (): Promise<ClientContentSummary[]> => {
      const items: ClientContentSummary[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 10; page++) {
        const list = await api.contents({
          ...(brandId ? { brandId } : {}),
          limit: 100,
          ...(cursor ? { cursor } : {}),
        });
        items.push(...list.items);
        if (!list.nextCursor) break;
        cursor = list.nextCursor;
      }
      return items;
    },
    enabled: brandId !== null,
    staleTime: 30_000,
  });
}

/**
 * The post open on a page (Profil, Onay bekleyenler, Takvim): opening pushes a history entry so
 * the browser's back closes it; switching brand or page closes it.
 */
export function useOpenedPost(): [string | null, (id: string) => void, () => void] {
  const { brandId } = useClient();
  const [opened, setOpened] = useState<string | null>(null);
  // A post's entry left in the history by an earlier visit (a reload) opens nothing.
  useEffect(() => {
    if ((window.history.state as { clientPost?: unknown } | null)?.clientPost) {
      window.history.replaceState(null, "");
    }
  }, []);
  useEffect(() => {
    const onPop = (e: PopStateEvent) => {
      const id = (e.state as { clientPost?: unknown } | null)?.clientPost;
      setOpened(typeof id === "string" ? id : null);
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  useEffect(() => setOpened(null), [brandId]);
  const open = useCallback((id: string) => {
    window.history.pushState({ clientPost: id }, "");
    setOpened(id);
  }, []);
  const close = useCallback(() => {
    const state = window.history.state as { clientPost?: unknown } | null;
    if (typeof state?.clientPost === "string") window.history.back();
    else setOpened(null);
  }, []);
  return [opened, open, close];
}

/** A grid of the customer's posts (same tiles as the owner's Profil); a tile opens its page. */
export function ClientGrid({
  items,
  onOpen,
}: {
  items: readonly ClientContentSummary[];
  onOpen(id: string): void;
}) {
  const cards = useMemo(() => items.map(clientCard), [items]);
  const actions = useMemo<PostCardViewActions>(
    () => ({ open: (card: PostCard) => onOpen(card.id) }),
    [onOpen],
  );
  return (
    <ul className={GRID} aria-label="Postlar">
      {cards.map((card) => (
        <PostCardView
          key={card.id}
          card={card}
          aspect={
            card.content.type === "reel" || card.content.type === "story" ? "9 / 16" : "3 / 4"
          }
          actions={actions}
        />
      ))}
    </ul>
  );
}

const TAB_ICON: Record<ProfileTab, (props: { size?: number }) => React.ReactNode> = {
  grid: InstaGrid,
  reels: InstaReels,
  stories: InstaStories,
};

/** The brand's name; with several brands, Instagram's account switcher (a menu of them). */
function BrandSwitcher({ className }: { className?: string }) {
  const { brands, brandId, setBrand } = useClient();
  const brand = brands.find((b) => b.id === brandId);
  const name = brand?.name ?? "Marka";
  if (brands.length < 2) {
    return <h1 className={cn("truncate font-semibold text-fg", className)}>{name}</h1>;
  }
  const entries: MenuEntry[] = [
    { type: "label", label: "Markaların" },
    ...brands.map((b) => ({
      id: b.id,
      label: b.name,
      checked: b.id === brandId,
      onSelect: () => setBrand(b.id),
    })),
  ];
  return (
    <MenuButton entries={entries} placement="bottom-start" label="Marka değiştir" width={240}>
      {({ ref, onClick, onKeyDown, open, ...aria }) => (
        <button
          ref={ref}
          type="button"
          {...aria}
          aria-label={`Marka değiştir (şu an ${name})`}
          onClick={onClick}
          onKeyDown={onKeyDown}
          className="no-drag flex min-w-0 max-w-full items-center gap-1 rounded-[8px] text-left"
        >
          <h1 className={cn("truncate font-semibold text-fg", className)}>{name}</h1>
          <IconChevronDown
            size={16}
            className={cn("shrink-0 text-fg-2 transition-transform", open && "rotate-180")}
          />
        </button>
      )}
    </MenuButton>
  );
}

function Stat({ value, label }: { value: number; label: string }) {
  return (
    <span className="flex flex-col leading-tight max-sm:items-start sm:flex-row sm:items-baseline sm:gap-1">
      <span className="text-body font-semibold text-fg tabular-nums">{value}</span>
      <span className="text-body text-fg-2">{label}</span>
    </span>
  );
}

function ProfileHeader({ all }: { all: readonly ClientContentSummary[] }) {
  const { brands, brandId } = useClient();
  const brand = brands.find((b) => b.id === brandId);
  const name = brand?.name ?? "Marka";
  const waiting = awaitingApproval(all).length;
  const live = all.filter((i) => i.state === "published").length;
  const planned = all.filter((i) => i.state === "scheduled").length;
  return (
    <header className="px-4 pt-4 pb-5 sm:px-6 sm:pt-8 sm:pb-10">
      <div className="flex items-center gap-5 sm:gap-16 sm:pl-10">
        <span className="sm:hidden">
          <BrandAvatar
            name={name}
            logoAssetId={brand?.logoAssetId ?? null}
            size={86}
            ring={waiting > 0}
          />
        </span>
        <span className="max-sm:hidden">
          <BrandAvatar
            name={name}
            logoAssetId={brand?.logoAssetId ?? null}
            size={150}
            ring={waiting > 0}
          />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-3 sm:gap-5">
          <BrandSwitcher className="text-heading sm:text-title" />
          <div className="flex gap-6 sm:gap-10">
            <Stat value={all.length} label="gönderi" />
            <Stat value={waiting} label="onay bekliyor" />
            <Stat
              value={live > 0 || planned === 0 ? live : planned}
              label={live > 0 || planned === 0 ? "yayında" : "zamanlandı"}
            />
          </div>
        </div>
      </div>
      {waiting > 0 && (
        <p className="pt-4 text-body text-fg sm:pl-10">
          {`${waiting} post onayını bekliyor. Bir posta dokun, bak, onayla ya da revize iste.`}
        </p>
      )}
    </header>
  );
}

function ProfileTabs({
  value,
  onChange,
  counts,
}: {
  value: ProfileTab;
  onChange(tab: ProfileTab): void;
  counts: Record<ProfileTab, number>;
}) {
  // Gönderiler, Reels and Hikâyeler always, like Instagram; an empty one says so.
  const tabs = PROFILE_TABS;
  return (
    <div
      role="tablist"
      aria-label="Profil sekmeleri"
      className="mb-[1.5px] flex border-t border-hairline"
    >
      {tabs.map((tab) => {
        const Icon = TAB_ICON[tab.id];
        const active = tab.id === value;
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={active}
            aria-label={`${tab.label} (${counts[tab.id]})`}
            onClick={() => onChange(tab.id)}
            className={cn(
              "relative flex h-12 flex-1 items-center justify-center gap-2 text-body font-medium transition-colors",
              active ? "text-fg" : "text-fg-3 hover:text-fg-2",
            )}
          >
            <Icon size={22} />
            <span className="max-sm:hidden">{tab.label}</span>
            {active && (
              <span
                aria-hidden="true"
                className="absolute inset-x-0 bottom-0 h-[1.5px] bg-fg sm:top-0 sm:bottom-auto"
              />
            )}
          </button>
        );
      })}
    </div>
  );
}

export function ClientProfile({ only }: { only?: "approvals" }) {
  const contents = useClientContents();
  const [opened, open, close] = useOpenedPost();
  const [tab, setTab] = useState<ProfileTab>("grid");
  const all = contents.data ?? [];
  const waiting = awaitingApproval(all);
  const revising = only === "approvals" ? changesRequested(all) : [];
  const counts = useMemo(() => {
    const c: Record<ProfileTab, number> = { grid: 0, reels: 0, stories: 0 };
    for (const item of all)
      for (const t of PROFILE_TABS) if (tabMatches(t.id, item.type)) c[t.id] += 1;
    return c;
  }, [all]);
  const items = only === "approvals" ? waiting : all.filter((i) => tabMatches(tab, i.type));
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {opened && <ClientPostPage id={opened} onBack={close} />}
      {/* The grid stays mounted under the post, so back returns to where it was. */}
      <div className={cn("scroll-area min-h-0 flex-1", opened && "hidden")}>
        <div className="mx-auto w-full max-w-[935px] pb-12">
          {only === "approvals" ? (
            <header className="px-4 pt-6 pb-5 sm:px-6">
              <BrandSwitcher className="text-title" />
              <p className="pt-1 text-body text-fg-2">
                {waiting.length > 0
                  ? `${waiting.length} post senin onayını bekliyor. Bir posta dokun, bak, onayla ya da revize iste.`
                  : "Şu an onayını bekleyen post yok."}
              </p>
            </header>
          ) : (
            <>
              <ProfileHeader all={all} />
              <ProfileTabs value={tab} onChange={setTab} counts={counts} />
            </>
          )}
          {contents.isLoading ? (
            <p className="flex items-center gap-2 px-4 py-8 text-body text-fg-2">
              <Spinner /> Yükleniyor…
            </p>
          ) : contents.isError ? (
            <p role="alert" className="px-4 py-8 text-body text-danger">
              {describeError(contents.error)}
            </p>
          ) : items.length === 0 ? (
            only === "approvals" ? null : (
              <p className="px-4 py-16 text-center text-body text-fg-2">
                {all.length === 0
                  ? "Ajansın henüz sana bir post göndermedi."
                  : "Bu sekmede henüz bir şey yok."}
              </p>
            )
          ) : (
            <ClientGrid items={items} onOpen={open} />
          )}
          {only === "approvals" && revising.length > 0 && (
            <section aria-label="Revize istediklerin" className="pt-8">
              <h2 className="px-4 pb-1 text-heading font-semibold text-fg sm:px-6">
                Revize istediklerin
              </h2>
              <p className="px-4 pb-4 text-body text-fg-2 sm:px-6">
                Ajans yeni sürümü hazırlayınca burada yeniden onayına gelir.
              </p>
              <ClientGrid items={revising} onOpen={open} />
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
