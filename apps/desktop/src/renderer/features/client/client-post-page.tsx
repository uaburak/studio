// The customer's post, Instagram's "Gönderi" page (2026-12-14): opened from the Profil grid,
// "Onay bekleyenler" and Takvim in place of the page (no image viewer, no dialog). From the top:
// "‹ Gönderi", the brand's avatar and name with the post's state, the slides (a carousel swipes,
// dots under it; a reel plays), the caption in full under the brand's name (hashtags in
// blue), the date, the agency's note, the conversation as comments and "Yorum ekle…" at the
// bottom: a note to the agency, or the change request after "Revize iste". Onayla / Revize iste
// (when the post waits for the customer) span the bottom in equal halves (2026-12-15).
import type { ClientContent, ClientFeedback } from "@studio/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Spinner } from "../../components/ui/controls.tsx";
import { InstaChevronLeft } from "../../components/ui/insta-icons.tsx";
import { assetUrl, describeError } from "../../lib/api.ts";
import { thumbUrl } from "../../lib/thumbnail.ts";
import { useWebLayout } from "../../lib/web-layout.ts";
import { useAppStore } from "../../state/app-store.ts";
import { useAccess } from "../access/use-access.tsx";
import { PLATFORM_NAME } from "../brand/brand-model.ts";
import { StateLabel } from "../posts/post-card.tsx";
import {
  CLIENT_STATE,
  clientActions,
  clientTime,
  feedbackKindText,
  stateLabel,
} from "./adapter.ts";
import { clientKeys, useClient } from "./client-context.ts";

// --- small pieces shared with the profile ---------------------------------------------------------

/** The brand's round picture (its kit's logo), or its initial. */
export function BrandAvatar({
  name,
  logoAssetId,
  size,
  ring = false,
}: {
  name: string;
  logoAssetId: string | null;
  size: number;
  /** Instagram's story ring: here, posts wait for the customer's approval. */
  ring?: boolean;
}) {
  const initial = name.trim().charAt(0).toLocaleUpperCase("tr-TR") || "?";
  return (
    <span
      data-waiting={ring || undefined}
      className="flex shrink-0 items-center justify-center rounded-full"
      style={{
        width: size,
        height: size,
        padding: ring ? Math.max(2, size * 0.035) : 0,
        boxShadow: ring
          ? `inset 0 0 0 ${Math.max(1.5, size * 0.022)}px var(--accent-default)`
          : "inset 0 0 0 1px var(--border-hairline)",
      }}
    >
      {logoAssetId ? (
        <img
          src={assetUrl(logoAssetId)}
          alt={`${name} profil resmi`}
          className="size-full rounded-full bg-white object-contain"
          style={{ padding: size * 0.08 }}
        />
      ) : (
        <span
          aria-hidden="true"
          className="flex size-full items-center justify-center rounded-full bg-control font-semibold text-fg"
          style={{ fontSize: size * 0.4 }}
        >
          {initial}
        </span>
      )}
    </span>
  );
}

/** "#Etiket" and "@hesap" in Instagram's link blue; the rest as written. */
export function CaptionText({ text }: { text: string }) {
  const parts = text.split(/([#@][\p{L}\p{N}_.]*[\p{L}\p{N}_])/u);
  return (
    <>
      {parts.map((part, i) =>
        i % 2 === 1 ? (
          <span key={i} className="text-[#4f8ef7]">
            {part}
          </span>
        ) : (
          part
        ),
      )}
    </>
  );
}

const DAY = new Intl.DateTimeFormat("tr-TR", {
  timeZone: "Europe/Istanbul",
  day: "numeric",
  month: "long",
});
const DAY_YEAR = new Intl.DateTimeFormat("tr-TR", {
  timeZone: "Europe/Istanbul",
  day: "numeric",
  month: "long",
  year: "numeric",
});

/** "13 Kasım" (this year), "13 Kasım 2025" (another). */
export function postDate(iso: string, now = new Date()): string {
  const date = new Date(iso);
  return date.getFullYear() === now.getFullYear() ? DAY.format(date) : DAY_YEAR.format(date);
}

/** Instagram's short age: "şimdi", "5dk", "4s", "2g", "3h"; older than four weeks, the date. */
export function shortAge(iso: string, now = new Date()): string {
  const minutes = Math.floor((now.getTime() - new Date(iso).getTime()) / 60_000);
  if (minutes < 1) return "şimdi";
  if (minutes < 60) return `${minutes}dk`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}s`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}g`;
  const weeks = Math.floor(days / 7);
  return weeks <= 4 ? `${weeks}h` : postDate(iso, now);
}

/** A round initial for a comment's writer (no picture of people here). */
function Initial({ name }: { name: string }) {
  return (
    <span
      aria-hidden
      className="flex size-8 shrink-0 items-center justify-center rounded-full bg-control text-footnote font-semibold text-fg"
    >
      {(name || "?").charAt(0).toLocaleUpperCase("tr-TR")}
    </span>
  );
}

// --- the slides -----------------------------------------------------------------------------------

function Slides({ post }: { post: ClientContent }) {
  const slides = useMemo(() => [...post.slides].sort((a, b) => a.index - b.index), [post.slides]);
  const track = useRef<HTMLElement>(null);
  const [index, setIndex] = useState(0);
  const first = slides[0];
  const ratio = first ? `${first.width} / ${first.height}` : "4 / 5";
  const go = (next: number) => {
    const el = track.current;
    if (!el) return;
    const clamped = Math.max(0, Math.min(slides.length - 1, next));
    el.scrollTo({ left: clamped * el.clientWidth, behavior: "smooth" });
  };
  return (
    <div className="group relative w-full bg-black">
      <section
        ref={track}
        aria-label={slides.length > 1 ? `${slides.length} kare` : "Görsel"}
        onScroll={(e) => {
          const el = e.currentTarget;
          if (el.clientWidth > 0) setIndex(Math.round(el.scrollLeft / el.clientWidth));
        }}
        className="flex w-full snap-x snap-mandatory overflow-x-auto overscroll-x-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        style={{ aspectRatio: ratio }}
      >
        {slides.map((slide) => (
          <div
            key={slide.index}
            className="flex h-full w-full shrink-0 snap-center items-center justify-center"
          >
            {slide.videoAssetId ? (
              // biome-ignore lint/a11y/useMediaCaption: the customer's own reel, no captions file
              <video
                controls
                playsInline
                src={assetUrl(slide.videoAssetId)}
                poster={slide.imageAssetId ? thumbUrl(slide.imageAssetId, 470) : undefined}
                className="size-full bg-black object-contain"
              />
            ) : slide.imageAssetId ? (
              <img
                src={thumbUrl(slide.imageAssetId, 940)}
                alt={`${slide.index + 1}. kare`}
                draggable={false}
                className="size-full object-cover"
              />
            ) : (
              <span className="text-footnote text-white/60">Görsel hazırlanıyor</span>
            )}
          </div>
        ))}
      </section>
      {slides.length > 1 && (
        <>
          <span className="absolute top-3 right-3 rounded-full bg-black/60 px-2 py-0.5 text-caption font-medium text-white tabular-nums">
            {`${index + 1}/${slides.length}`}
          </span>
          {index > 0 && (
            <button
              type="button"
              aria-label="Önceki kare"
              onClick={() => go(index - 1)}
              className="absolute top-1/2 left-3 flex size-7 -translate-y-1/2 items-center justify-center rounded-full bg-white/85 text-black opacity-0 shadow transition-opacity group-hover:opacity-100 max-sm:hidden"
            >
              <InstaChevronLeft size={14} />
            </button>
          )}
          {index < slides.length - 1 && (
            <button
              type="button"
              aria-label="Sonraki kare"
              onClick={() => go(index + 1)}
              className="absolute top-1/2 right-3 flex size-7 -translate-y-1/2 items-center justify-center rounded-full bg-white/85 text-black opacity-0 shadow transition-opacity group-hover:opacity-100 max-sm:hidden"
            >
              <InstaChevronLeft size={14} className="rotate-180" />
            </button>
          )}
        </>
      )}
      {slides.length > 1 && (
        <div aria-hidden="true" className="absolute inset-x-0 -bottom-6 flex justify-center gap-1">
          {slides.map((s, i) => (
            <span
              key={s.index}
              className={
                i === index
                  ? "size-1.5 rounded-full bg-[#4f8ef7]"
                  : "size-1.5 rounded-full bg-fg-3/50"
              }
            />
          ))}
        </div>
      )}
    </div>
  );
}

// --- comments -------------------------------------------------------------------------------------

/** One comment as Instagram lays it out: the round picture, the name with the text, the age under. */
function Comment({ item }: { item: ClientFeedback }) {
  const kind = feedbackKindText(item);
  // Where Instagram has "beğenme · Yanıtla": the writer's title.
  const title = item.author.kind === "agency" ? "Ajans" : "Müşteri";
  return (
    <li className="flex gap-3 py-2">
      <Initial name={item.author.name} />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className="selectable text-body break-words text-fg">
          <span className="font-semibold">{item.author.name}</span>
          {item.body ? (
            <>
              {" "}
              <span className="whitespace-pre-wrap">{item.body}</span>
            </>
          ) : null}
        </p>
        <span className="text-caption font-semibold text-fg-3">
          {[
            shortAge(item.createdAt),
            title,
            kind,
            item.slideIndex !== null ? `${item.slideIndex + 1}. kare` : "",
          ]
            .filter(Boolean)
            .join("  ·  ")}
        </span>
      </div>
    </li>
  );
}

// --- the page -------------------------------------------------------------------------------------

type ComposeMode = "note" | "revise";

export function ClientPostPage({ id, onBack }: { id: string; onBack(): void }) {
  const { api, brandId, brands, setNav } = useClient();
  const access = useAccess();
  // A phone: the top bar shows "‹ Gönderi", as Instagram's.
  const phone = useWebLayout() === "mobile";
  // A phone scrolls the document: back on the grid, it is where it was.
  useEffect(() => {
    if (!phone) return;
    const y = window.scrollY;
    return () => {
      requestAnimationFrame(() => window.scrollTo(0, y));
    };
  }, [phone]);
  useEffect(() => {
    if (!phone) return;
    setNav({ title: "Gönderi", back: onBack });
    return () => setNav(null);
  }, [phone, onBack, setNav]);
  const queryClient = useQueryClient();
  const showToast = useAppStore((s) => s.showToast);
  const brand = brands.find((b) => b.id === brandId);
  const content = useQuery({
    queryKey: clientKeys.content(id),
    queryFn: () => api.content(id),
  });
  const feedback = useQuery({
    queryKey: clientKeys.feedback(id),
    queryFn: async () => (await api.feedback(id)).items,
  });
  const [text, setText] = useState("");
  const [mode, setMode] = useState<ComposeMode>("note");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const scroller = useRef<HTMLDivElement>(null);

  // A new post starts at its top with an empty composer. Only its own scroller moves:
  // scrollIntoView would also scroll Safari's document, pushing the bar under the status bar.
  useEffect(() => {
    if (scroller.current) scroller.current.scrollTop = 0;
    if (phone) {
      // After the grid has gone (and Safari's own scroll anchoring), the document's top.
      window.scrollTo(0, 0);
      requestAnimationFrame(() => window.scrollTo(0, 0));
    }
    setText("");
    setMode("note");
    setError(null);
  }, [id, phone]);

  const post = content.data;
  const can = post ? clientActions(post) : { approve: false, revise: false, note: false };
  const name = brand?.name ?? "Marka";

  const done = async (fresh: ClientContent | null, message: string) => {
    if (fresh) queryClient.setQueryData(clientKeys.content(fresh.id), fresh);
    setText("");
    setMode("note");
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: clientKeys.contents(brandId) }),
      queryClient.invalidateQueries({ queryKey: clientKeys.feedback(id) }),
      queryClient.invalidateQueries({ queryKey: clientKeys.calendar(brandId) }),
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
  const askRevise = () => {
    if (text.trim()) {
      void sendRevise();
      return;
    }
    setMode("revise");
    setError(null);
    input.current?.focus();
  };
  const sendRevise = () =>
    run(async () => {
      if (!post) return;
      if (!text.trim()) {
        setError("Neyin değişmesini istediğini yaz.");
        return;
      }
      const fresh = await api.requestChanges(post.id, { body: text.trim() });
      await done(fresh, "Revize isteğin ajansa iletildi.");
    });
  const sendNote = () =>
    run(async () => {
      if (!post || !text.trim()) return;
      await api.comment(post.id, { body: text.trim() });
      await done(null, "Yorumun ajansa iletildi.");
    });
  const send = () => (mode === "revise" ? sendRevise() : sendNote());

  const look = post ? CLIENT_STATE[post.state] : null;
  const decide = can.approve || can.revise;
  // Onayla / Revize iste: equal halves across the bottom. A phone keeps them in a fixed bar in the
  // page's colour just above the tab bar; elsewhere they sit above the composer.
  const actions = decide && (
    <div
      data-post-actions=""
      className={
        phone
          ? "fixed inset-x-0 bottom-[var(--mobile-tabs-h,0px)] z-[4] border-t border-hairline bg-page px-3 py-2"
          : "shrink-0 border-t border-hairline bg-page px-3 pt-2"
      }
    >
      <div className="mx-auto flex w-full max-w-[470px] gap-2">
        {can.approve && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void approve()}
            className="h-11 min-w-0 flex-1 rounded-full bg-accent text-body font-semibold text-on-accent transition-opacity disabled:opacity-50"
          >
            Onayla
          </button>
        )}
        {can.revise && (
          <button
            type="button"
            disabled={busy}
            aria-pressed={mode === "revise"}
            onClick={askRevise}
            className="h-11 min-w-0 flex-1 rounded-full bg-control text-body font-semibold text-fg transition-colors hover:bg-control-hover disabled:opacity-50 aria-pressed:shadow-[inset_0_0_0_1.5px_var(--accent-default)]"
          >
            Revize iste
          </button>
        )}
      </div>
    </div>
  );
  const caption = post?.caption.trim() ?? "";
  const date = post ? (post.publishedAt ?? post.scheduledAt ?? post.sharedAt) : null;
  const comments = feedback.data ?? [];

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-surface="client-post">
      <header
        className={
          phone ? "hidden" : "flex h-11 shrink-0 items-center border-b border-hairline px-2"
        }
      >
        <button
          type="button"
          aria-label="Geri"
          onClick={onBack}
          className="flex size-9 items-center justify-center rounded-full text-fg hover:bg-control"
        >
          <InstaChevronLeft size={22} />
        </button>
      </header>
      {/* A phone: the page scrolls under the shell's floating bar (styles/app.css .mobile-page). */}
      <div ref={scroller} className="scroll-area min-h-0 flex-1">
        {content.isLoading || !post ? (
          <p className="flex items-center justify-center gap-2 py-16 text-body text-fg-2">
            {content.isError ? describeError(content.error) : <Spinner />}
          </p>
        ) : (
          <article className="mx-auto w-full max-w-[470px] pb-6" aria-label={post.title ?? "Post"}>
            <div className="flex h-14 items-center gap-3 px-3">
              <BrandAvatar name={name} logoAssetId={brand?.logoAssetId ?? null} size={32} />
              <div className="min-w-0 flex-1">
                <p className="truncate text-body font-semibold text-fg">{name}</p>
                {post.title && <p className="truncate text-caption text-fg-3">{post.title}</p>}
              </div>
              {look && <StateLabel state={look.state} text={stateLabel(post)} />}
            </div>
            <Slides post={post} />
            {/* Room for the carousel's dots (they hang 24 px under the slides). */}
            <div className={post.slides.length > 1 ? "h-8" : "h-2"} />
            <div className="flex flex-col gap-1 px-3">
              {/* The caption in full (no "devamı"), laid out like the comments under it. */}
              <div className="flex gap-3 py-2">
                <BrandAvatar name={name} logoAssetId={brand?.logoAssetId ?? null} size={32} />
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  {caption && (
                    <p className="selectable text-body break-words whitespace-pre-wrap text-fg">
                      <span className="font-semibold">{name}</span> <CaptionText text={caption} />
                    </p>
                  )}
                  {!caption && <p className="text-body font-semibold text-fg">{name}</p>}
                  <span className="text-caption font-semibold text-fg-3">
                    {[date ? shortAge(date) : "", `Sürüm ${post.version}`]
                      .filter(Boolean)
                      .join("  ·  ")}
                  </span>
                </div>
              </div>
              {post.schedules.length > 0 && (
                <ul className="text-footnote text-fg-2">
                  {post.schedules.map((s) => (
                    <li key={`${s.platform}-${s.scheduledAt}`}>
                      {`${PLATFORM_NAME[s.platform] ?? s.platform} · ${s.status === "published" ? "yayımlandı" : "zamanlandı"} · ${postDate(s.publishedAt ?? s.scheduledAt)} ${clientTime(s.publishedAt ?? s.scheduledAt)}`}
                      {s.permalink && (
                        <>
                          {" · "}
                          <a
                            href={s.permalink}
                            target="_blank"
                            rel="noreferrer"
                            className="text-[#4f8ef7] hover:underline"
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
                <div className="mt-2 rounded-[10px] bg-field px-3 py-2 text-body text-fg">
                  <div className="text-footnote text-fg-3">Ajansın notu</div>
                  <div className="selectable whitespace-pre-wrap">{post.message}</div>
                </div>
              )}
              {comments.length > 0 && (
                <section aria-label="Yorumlar" className="mt-3 border-t border-hairline pt-2">
                  <ul>
                    {comments.map((f) => (
                      <Comment key={f.id} item={f} />
                    ))}
                  </ul>
                </section>
              )}
            </div>
          </article>
        )}
      </div>
      {post && !phone && actions}
      {post && (
        <div
          data-mobile-foot=""
          className="shrink-0 border-t border-hairline bg-page"
          // A phone: the document's end clears the fixed Onayla / Revize iste bar, no more.
          style={
            phone && decide ? { paddingBottom: "calc(var(--mobile-bottom) + 61px)" } : undefined
          }
        >
          <div className="mx-auto flex w-full max-w-[470px] flex-col gap-1.5 px-3 py-3">
            {mode === "revise" && (
              <div className="flex items-center gap-2 text-footnote text-fg-2">
                <span>Revize isteği: neyin değişmesini istediğini yaz.</span>
                <button type="button" onClick={() => setMode("note")} className="text-[#4f8ef7]">
                  Vazgeç
                </button>
              </div>
            )}
            {error && (
              <p role="alert" className="text-footnote text-danger">
                {error}
              </p>
            )}
            <div className="flex items-end gap-2.5">
              <span className="mb-1 flex size-8 shrink-0 items-center justify-center rounded-full bg-accent text-footnote font-semibold text-on-accent">
                {(access.name || "M").charAt(0).toLocaleUpperCase("tr-TR")}
              </span>
              <div className="flex min-h-10 min-w-0 flex-1 items-end rounded-[20px] border border-hairline bg-field pr-1 pl-4">
                <textarea
                  ref={input}
                  aria-label={mode === "revise" ? "Revize isteği" : "Yorum"}
                  placeholder={mode === "revise" ? "Neyin değişmesini istiyorsun?" : "Yorum ekle…"}
                  rows={1}
                  value={text}
                  onChange={(e) => {
                    setText(e.target.value);
                    const el = e.target;
                    el.style.height = "auto";
                    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      if (text.trim() && !busy) void send();
                    }
                  }}
                  className="selectable max-h-[120px] min-h-[38px] min-w-0 flex-1 resize-none bg-transparent py-2 text-body text-fg outline-none placeholder:text-fg-3"
                />
                <button
                  type="button"
                  disabled={busy || !text.trim()}
                  onClick={() => void send()}
                  className="h-[38px] shrink-0 px-3 text-body font-semibold text-[#4f8ef7] disabled:opacity-40"
                >
                  {mode === "revise" ? "Gönder" : "Paylaş"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
      {post && phone && actions}
    </div>
  );
}
