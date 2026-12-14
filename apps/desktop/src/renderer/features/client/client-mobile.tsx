// The customer's app in the web app on a phone (lib/web-layout.ts "mobile"), after the iPhone's
// customer surface (StudioIOS Client/*, App/DrawerViewController.swift): the drawer with the brand,
// Profil, Onay bekleyenler, Takvim, Sonuçlar, Malzeme gönder and "Sohbetler" (the conversations
// with the agency), the avatar (Hesap) and "Yeni sohbet" at the bottom; the page under a slim
// navigation bar. The pages are the customer app's own (client-*.tsx), the same calls
// (`/api/client/*`).
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
  DrawerAvatar,
  DrawerHeader,
  DrawerLayout,
  DrawerNewChat,
  DrawerNote,
  DrawerRow,
  MobileShell,
} from "../../components/shell/mobile-shell.tsx";
import { Button } from "../../components/ui/controls.tsx";
import {
  IconCalendar,
  IconChart,
  IconCheck,
  IconChevronDown,
  IconComments,
  IconGrid,
  IconTag,
  IconUpload,
} from "../../components/ui/icons.tsx";
import { InstaChevronLeft } from "../../components/ui/insta-icons.tsx";
import { describeError } from "../../lib/api.ts";
import { useAccess } from "../access/use-access.tsx";
import { awaitingApproval } from "./adapter.ts";
import { Transcript } from "./client-chat.tsx";
import { type ClientPage, clientKeys, useClient } from "./client-context.ts";
import { useClientContents } from "./client-profile.tsx";

/** The drawer's pages, in the iPhone's order. */
export const MOBILE_CLIENT_PAGES: { id: ClientPage; label: string; icon: React.ReactNode }[] = [
  { id: "profile", label: "Profil", icon: <IconGrid size={20} strokeWidth={1.5} /> },
  { id: "approvals", label: "Onay bekleyenler", icon: <IconTag size={20} strokeWidth={1.5} /> },
  { id: "calendar", label: "Takvim", icon: <IconCalendar size={20} strokeWidth={1.5} /> },
  { id: "results", label: "Sonuçlar", icon: <IconChart size={20} strokeWidth={1.5} /> },
  { id: "uploads", label: "Malzeme gönder", icon: <IconUpload size={20} strokeWidth={1.5} /> },
];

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

function ChatPage({
  id,
  creating,
  onCreate,
}: {
  id: string | null;
  creating: boolean;
  onCreate(): void;
}) {
  if (id) return <Transcript key={id} id={id} />;
  return (
    <div className="flex min-w-0 flex-1 flex-col items-center justify-center gap-3 px-8 text-center">
      <p className="text-body text-fg-2">
        Ajansınla buradan yazışırsın: postların, takvimin ya da isteklerin hakkında sor.
      </p>
      <Button variant="primary" className="h-11" disabled={creating} onClick={onCreate}>
        Sohbet başlat
      </Button>
    </div>
  );
}

export function ClientMobile({ body }: { body: React.ReactNode }) {
  const { api, page, setPage, brands, brandId, setBrand, nav } = useClient();
  const access = useAccess();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [brandsOpen, setBrandsOpen] = useState(false);
  const [chatId, setChatId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const contents = useClientContents();
  const conversations = useConversations();
  const waiting = awaitingApproval(contents.data ?? []).length;
  const list = conversations.data ?? [];
  const brand = brands.find((b) => b.id === brandId);
  const currentChat = chatId ?? list[0]?.id ?? null;

  const go = (next: ClientPage) => {
    setPage(next);
    setOpen(false);
  };
  const create = async () => {
    if (!brandId) return;
    setCreating(true);
    setError(null);
    try {
      const conversation = await api.conversations.create({ brandId });
      await queryClient.invalidateQueries({ queryKey: clientKeys.conversations(brandId) });
      setChatId(conversation.id);
      go("chat");
    } catch (e) {
      setError(describeError(e));
    } finally {
      setCreating(false);
    }
  };

  const title =
    page === "chat"
      ? (list.find((c) => c.id === currentChat)?.title ?? "") || "Sohbet"
      : page === "account"
        ? ""
        : (brand?.name ?? "");

  const drawer = (
    <DrawerLayout
      footer={
        <>
          <DrawerAvatar name={access.name} onClick={() => go("account")} />
          <DrawerNewChat disabled={creating || !brandId} onClick={() => void create()} />
        </>
      }
    >
      {brands.length > 1 && (
        <>
          <DrawerRow
            label={brand?.name ?? "Marka"}
            detail="Marka"
            badge={<IconChevronDown size={16} className="shrink-0 text-fg-3" />}
            onClick={() => setBrandsOpen((v) => !v)}
          />
          {brandsOpen &&
            brands.map((b) => (
              <DrawerRow
                key={b.id}
                label={b.name}
                selected={b.id === brandId}
                badge={b.id === brandId ? <IconCheck size={16} className="text-fg-2" /> : null}
                onClick={() => {
                  setBrand(b.id);
                  setChatId(null);
                  setBrandsOpen(false);
                }}
              />
            ))}
        </>
      )}
      {MOBILE_CLIENT_PAGES.map((p) => (
        <DrawerRow
          key={p.id}
          icon={p.icon}
          label={p.label}
          selected={page === p.id}
          onClick={() => go(p.id)}
          badge={
            p.id === "approvals" && waiting > 0 ? (
              <span
                role="status"
                aria-label={`${waiting} post onay bekliyor`}
                className="flex h-[22px] min-w-[22px] items-center justify-center rounded-full bg-accent px-1.5 text-footnote font-medium text-on-accent tabular-nums"
              >
                {waiting}
              </span>
            ) : undefined
          }
        />
      ))}
      <DrawerHeader>Sohbetler</DrawerHeader>
      {error && <DrawerNote>{error}</DrawerNote>}
      {list.length === 0 ? (
        <DrawerNote>{conversations.isLoading ? "Yükleniyor…" : "Henüz sohbet yok"}</DrawerNote>
      ) : (
        list.map((c) => (
          <DrawerRow
            key={c.id}
            icon={<IconComments size={20} strokeWidth={1.5} />}
            label={c.title || "Yeni sohbet"}
            selected={page === "chat" && c.id === currentChat}
            onClick={() => {
              setChatId(c.id);
              go("chat");
            }}
          />
        ))
      )}
    </DrawerLayout>
  );

  return (
    <div className="h-full w-full" data-surface="client-mobile">
      <MobileShell
        title={nav ? nav.title : title}
        leading={
          nav ? (
            <button
              type="button"
              aria-label="Geri"
              onClick={nav.back}
              className="glass flex size-11 shrink-0 items-center justify-center rounded-full text-fg"
            >
              <InstaChevronLeft size={20} />
            </button>
          ) : undefined
        }
        floatingBar
        drawerOpen={open && !nav}
        onDrawerOpenChange={setOpen}
        drawer={drawer}
      >
        {page === "chat" ? (
          <ChatPage id={currentChat} creating={creating} onCreate={() => void create()} />
        ) : (
          body
        )}
      </MobileShell>
    </div>
  );
}
