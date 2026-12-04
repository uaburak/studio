// The customer's Profil and "Onay bekleyenler": the owner's Profil grid with the very same tiles
// (state labels, carousel / Reels marks) and image viewer, fed by the adapter (adapter.ts) from
// `/api/client/contents`. Nothing to edit, delete or schedule: a tile opens the viewer, whose
// "Ayrıntı" (and a second click) opens the post's sheet with "Onayla", "Revize iste" and a note.
import type { ClientContent, ClientContentSummary, ClientFeedback } from "@studio/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useRef, useState } from "react";
import { Button, Spinner } from "../../components/ui/controls.tsx";
import { Dialog } from "../../components/ui/dialog.tsx";
import { assetUrl, describeError } from "../../lib/api.ts";
import { thumbUrl } from "../../lib/thumbnail.ts";
import { useAppStore } from "../../state/app-store.ts";
import { PLATFORM_NAME } from "../brand/brand-model.ts";
import type { PostCard } from "../posts/board.ts";
import { PostCardView, type PostCardViewActions, StateLabel } from "../posts/post-card.tsx";
import { postLightbox } from "../posts/post-lightbox.ts";
import { ProfileAvatar } from "../posts/posts-page.tsx";
import {
  awaitingApproval,
  CLIENT_STATE,
  changesRequested,
  clientActions,
  clientCard,
  clientTime,
  feedbackKindText,
} from "./adapter.ts";
import { clientKeys, useClient } from "./client-context.ts";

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

/** A grid of the customer's posts (same tiles as the owner's Profil). */
export function ClientGrid({
  items,
  onOpen,
}: {
  items: readonly ClientContentSummary[];
  onOpen(id: string): void;
}) {
  const { api } = useClient();
  const queryClient = useQueryClient();
  const openLightbox = useAppStore((s) => s.openLightbox);
  const tiles = useRef(new Map<string, HTMLLIElement>());
  const cards = useMemo(() => items.map(clientCard), [items]);
  const latest = useRef(cards);
  latest.current = cards;
  const actions = useMemo<PostCardViewActions>(
    () => ({
      open: (card: PostCard) => {
        void (async () => {
          // The tile knows only the cover: the detail brings every slide of a carousel.
          let detail: ClientContent | null = null;
          try {
            detail = await queryClient.fetchQuery({
              queryKey: clientKeys.content(card.id),
              queryFn: () => api.content(card.id),
              staleTime: 30_000,
            });
          } catch {
            detail = null;
          }
          const shown = latest.current.map((c) =>
            c.id === card.id && detail ? clientCard(detail) : c,
          );
          const box = postLightbox(shown, card.id);
          if (!box) {
            onOpen(card.id);
            return;
          }
          const media = (id: string | undefined) =>
            id ? (tiles.current.get(id)?.querySelector("[data-media]") ?? null) : null;
          openLightbox({
            images: box.images,
            index: box.index,
            sourceOf: (i) => media(box.owners[i]),
            command: {
              label: "Ayrıntı",
              run: (i) => {
                const id = box.owners[i];
                if (id) onOpen(id);
              },
            },
          });
        })();
      },
    }),
    [api, queryClient, openLightbox, onOpen],
  );
  return (
    <ul className={GRID} aria-label="Postlar">
      {cards.map((card) => (
        <PostCardView
          key={card.id}
          ref={(el: HTMLLIElement | null) => {
            if (el) tiles.current.set(card.id, el);
            else tiles.current.delete(card.id);
          }}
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

function brandName(brands: readonly { id: string; name: string }[], id: string | null) {
  return brands.find((b) => b.id === id)?.name ?? "Marka";
}

export function ClientProfile({ only }: { only?: "approvals" }) {
  const { brands, brandId } = useClient();
  const contents = useClientContents();
  const [opened, setOpened] = useState<string | null>(null);
  const all = contents.data ?? [];
  const waiting = awaitingApproval(all);
  const revising = only === "approvals" ? changesRequested(all) : [];
  const items = only === "approvals" ? waiting : all;
  const name = brandName(brands, brandId);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="scroll-area min-h-0 flex-1">
        <div className="mx-auto w-full max-w-[960px] px-6 pt-6 pb-12">
          {only === "approvals" ? (
            <header className="pb-5">
              <h1 className="text-title font-semibold text-fg">Onay bekleyenler</h1>
              <p className="text-body text-fg-2">
                {waiting.length > 0
                  ? `${waiting.length} post senin onayını bekliyor. Bir posta tıkla, bak, onayla ya da revize iste.`
                  : "Şu an onayını bekleyen post yok."}
              </p>
            </header>
          ) : (
            <header className="flex items-center gap-8 pb-6">
              <ProfileAvatar name={name} waiting={waiting.length > 0} />
              <div className="min-w-0">
                <h1 className="truncate text-title font-semibold text-fg">{name}</h1>
                <p className="text-body text-fg-2">
                  {`${all.length} post`}
                  {waiting.length > 0 ? ` · ${waiting.length} onay bekliyor` : ""}
                </p>
              </div>
            </header>
          )}
          {contents.isLoading ? (
            <p className="flex items-center gap-2 text-body text-fg-2">
              <Spinner /> Yükleniyor…
            </p>
          ) : contents.isError ? (
            <p role="alert" className="text-body text-danger">
              {describeError(contents.error)}
            </p>
          ) : items.length === 0 ? (
            only === "approvals" ? null : (
              <p className="text-body text-fg-2">Ajansın henüz sana bir post göndermedi.</p>
            )
          ) : (
            <ClientGrid items={items} onOpen={setOpened} />
          )}
          {only === "approvals" && revising.length > 0 && (
            <section aria-label="Revize istediklerin" className="pt-8">
              <h2 className="pb-1 text-heading font-semibold text-fg">Revize istediklerin</h2>
              <p className="pb-4 text-body text-fg-2">
                Ajans yeni sürümü hazırlayınca burada yeniden onayına gelir.
              </p>
              <ClientGrid items={revising} onOpen={setOpened} />
            </section>
          )}
        </div>
      </div>
      <ClientPostSheet id={opened} onClose={() => setOpened(null)} />
    </div>
  );
}

// --- the post's sheet ---------------------------------------------------------------------------

function FeedbackLine({ item }: { item: ClientFeedback }) {
  const kind = feedbackKindText(item);
  return (
    <li className="flex flex-col gap-0.5 border-b border-hairline py-2">
      <span className="text-footnote text-fg-3">
        {item.author.kind === "agency" ? `${item.author.name} · Ajans` : item.author.name}
        {kind ? ` · ${kind}` : ""}
        {item.slideIndex !== null ? ` · ${item.slideIndex + 1}. kare` : ""}
        {` · ${clientTime(item.createdAt)}`}
      </span>
      {item.body && <span className="selectable text-body text-fg">{item.body}</span>}
    </li>
  );
}

export function ClientPostSheet({ id, onClose }: { id: string | null; onClose(): void }) {
  const { api, brandId } = useClient();
  const queryClient = useQueryClient();
  const showToast = useAppStore((s) => s.showToast);
  const content = useQuery({
    queryKey: clientKeys.content(id ?? ""),
    queryFn: () => api.content(id as string),
    enabled: id !== null,
  });
  const feedback = useQuery({
    queryKey: clientKeys.feedback(id ?? ""),
    queryFn: async () => (await api.feedback(id as string)).items,
    enabled: id !== null,
  });
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!id) return null;
  const post = content.data;
  const can = post ? clientActions(post) : { approve: false, revise: false, note: false };

  const done = async (fresh: ClientContent | null, message: string) => {
    if (fresh) queryClient.setQueryData(clientKeys.content(fresh.id), fresh);
    setText("");
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: clientKeys.contents(brandId) }),
      queryClient.invalidateQueries({ queryKey: clientKeys.feedback(id) }),
    ]);
    showToast({ message });
  };
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      if ((e as { code?: unknown }).code === "hash_mismatch") {
        setError("Ajans bu postun yeni bir sürümünü gönderdi; yenisine bakıp yeniden karar ver.");
        void queryClient.invalidateQueries({ queryKey: clientKeys.content(id) });
      } else {
        setError(describeError(e));
      }
    } finally {
      setBusy(false);
    }
  };
  const approve = () =>
    run(async () => {
      if (!post) return;
      const fresh = await api.approve(post.id, {
        contentHash: post.contentHash,
        ...(text.trim() ? { comment: text.trim() } : {}),
      });
      await done(fresh, "Onaylandı; ajansın haberi oldu.");
    });
  const revise = () =>
    run(async () => {
      if (!post) return;
      if (!text.trim()) {
        setError("Neyin değişmesini istediğini yaz.");
        return;
      }
      const fresh = await api.requestChanges(post.id, { body: text.trim() });
      await done(fresh, "Revize isteğin ajansa iletildi.");
    });
  const note = () =>
    run(async () => {
      if (!post || !text.trim()) {
        setError("Notunu yaz.");
        return;
      }
      await api.comment(post.id, { body: text.trim() });
      await done(null, "Notun ajansa iletildi.");
    });

  const look = post ? CLIENT_STATE[post.state] : null;
  const slides = post ? [...post.slides].sort((a, b) => a.index - b.index) : [];
  return (
    <Dialog open title={post?.title ?? "Post"} onClose={onClose} width={820}>
      {content.isLoading || !post ? (
        <p className="flex items-center gap-2 text-body text-fg-2">
          {content.isError ? describeError(content.error) : <Spinner />}
        </p>
      ) : (
        // A phone (the web app): the slides above the decision, full width.
        <div className="flex gap-5 max-sm:flex-col">
          <div className="scroll-area flex max-h-[60vh] w-[360px] shrink-0 flex-col gap-2 max-sm:max-h-none max-sm:w-full">
            {slides.map((slide) =>
              slide.videoAssetId ? (
                // biome-ignore lint/a11y/useMediaCaption: the customer's own reel, no captions file
                <video
                  key={slide.index}
                  controls
                  src={assetUrl(slide.videoAssetId)}
                  poster={slide.imageAssetId ? thumbUrl(slide.imageAssetId, 360) : undefined}
                  className="w-full rounded-[10px] bg-black"
                />
              ) : slide.imageAssetId ? (
                <img
                  key={slide.index}
                  src={thumbUrl(slide.imageAssetId, 360)}
                  alt={`${slide.index + 1}. kare`}
                  className="w-full rounded-[10px] bg-field"
                  style={{ aspectRatio: `${slide.width} / ${slide.height}` }}
                />
              ) : (
                <div
                  key={slide.index}
                  className="flex w-full items-center justify-center rounded-[10px] bg-field text-footnote text-fg-3"
                  style={{ aspectRatio: `${slide.width} / ${slide.height}` }}
                >
                  Görsel hazırlanıyor
                </div>
              ),
            )}
          </div>
          <div className="flex min-w-0 flex-1 flex-col gap-3">
            {look && (
              <div className="flex items-center gap-2">
                <StateLabel state={look.state} text={look.label} />
                <span className="text-footnote text-fg-3">{`Sürüm ${post.version}`}</span>
              </div>
            )}
            {post.schedules.length > 0 && (
              <ul className="text-body text-fg-2">
                {post.schedules.map((s) => (
                  <li key={`${s.platform}-${s.scheduledAt}`}>
                    {`${PLATFORM_NAME[s.platform] ?? s.platform} · ${s.status === "published" ? "yayımlandı" : "zamanlandı"} · ${clientTime(s.publishedAt ?? s.scheduledAt)}`}
                    {s.permalink && (
                      <>
                        {" · "}
                        <a
                          href={s.permalink}
                          target="_blank"
                          rel="noreferrer"
                          className="text-accent-text hover:underline"
                        >
                          Gönderiyi aç
                        </a>
                      </>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {post.message && (
              <div className="rounded-[10px] bg-field px-3 py-2 text-body text-fg">
                <div className="text-footnote text-fg-3">Ajansın notu</div>
                <div className="selectable whitespace-pre-wrap">{post.message}</div>
              </div>
            )}
            {post.caption && (
              <div>
                <div className="text-footnote text-fg-3">Açıklama</div>
                <p className="selectable text-body whitespace-pre-wrap text-fg">{post.caption}</p>
              </div>
            )}
            {(feedback.data ?? []).length > 0 && (
              <div>
                <div className="text-footnote text-fg-3">Yazışma</div>
                <ul>
                  {(feedback.data ?? []).map((f) => (
                    <FeedbackLine key={f.id} item={f} />
                  ))}
                </ul>
              </div>
            )}
            <textarea
              aria-label="Not"
              placeholder={
                can.revise
                  ? "Not ya da değişiklik isteğin (revize için gerekli)…"
                  : "Ajansa bir not bırak…"
              }
              rows={3}
              value={text}
              onChange={(e) => setText(e.target.value)}
              className="selectable w-full resize-none rounded-[10px] bg-field px-3 py-2 text-body text-fg shadow-[inset_0_0_0_1px_var(--border-hairline)] outline-none placeholder:text-fg-3"
            />
            {error && (
              <p role="alert" className="text-footnote text-danger">
                {error}
              </p>
            )}
            <div className="flex flex-wrap items-center gap-2">
              {can.approve && (
                <Button variant="primary" disabled={busy} onClick={() => void approve()}>
                  Onayla
                </Button>
              )}
              {can.revise && (
                <Button disabled={busy} onClick={() => void revise()}>
                  Revize iste
                </Button>
              )}
              <Button variant="ghost" disabled={busy || !text.trim()} onClick={() => void note()}>
                Not bırak
              </Button>
            </div>
          </div>
        </div>
      )}
    </Dialog>
  );
}
