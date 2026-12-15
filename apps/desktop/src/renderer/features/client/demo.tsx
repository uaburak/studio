// `?demo=client` (dev only, main.tsx): the customer app on sample posts, no server or sign-in, to
// look at the Profil and the Gönderi page. Pictures: /demo-client/<n>.jpg when present (put sample
// JPEGs in apps/web/public/demo-client/, never committed), otherwise grey tiles.
import type { ClientContent, ClientContentSummary } from "@studio/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Lightbox } from "../../components/chat/lightbox.tsx";
import { ToastHost } from "../../components/ui/popover.tsx";
import { registerLocalAssetUrls } from "../../lib/api.ts";
import { accessOf } from "../access/access.ts";
import { AccessProvider } from "../access/use-access.tsx";
import { ClientShell } from "./client-app.tsx";
import type { ClientPortalApi } from "./portal-api.ts";

const HASH = "a".repeat(64);
const DAY = 86_400_000;
const at = (daysAgo: number) => new Date(Date.now() - daysAgo * DAY).toISOString();

const CAPTION = `Bitkinizin büyüme evresinde ihtiyaç duyduğu mikro element dengesini güvenle koruyun. 🌱

✔ Çoklu mikro element içeriği ile bitkideki mikro besin noksanlıklarını etkili şekilde giderir.
✔ Yapraktan hızlı emilim sağlayarak vejetatif gelişimi ve metabolik faaliyetleri destekler.

Uzman bitki besleme stratejileriyle tarlanızın ve bahçenizin potansiyelini en üst düzeye taşıyın. 🚜

#PartnerAgro #Stoller #BalanceDF30 #MikroElement #BitkiBesleme`;

type Post = Omit<ClientContentSummary, "brandId" | "contentHash" | "decidedAt" | "sharedAt"> & {
  days: number;
};

const BASE: Post[] = [
  {
    id: "p1",
    type: "carousel",
    title: "Venta Hierro",
    caption: CAPTION,
    state: "awaiting_approval",
    mode: "approval",
    version: 2,
    slideCount: 3,
    coverAssetId: "d1",
    scheduledAt: null,
    publishedAt: null,
    days: 0,
  },
  {
    id: "p2",
    type: "post",
    title: "Ispanak sezonu",
    caption: CAPTION,
    state: "awaiting_approval",
    mode: "approval",
    version: 1,
    slideCount: 1,
    coverAssetId: "d2",
    scheduledAt: null,
    publishedAt: null,
    days: 1,
  },
  {
    id: "p3",
    type: "post",
    title: "Venta Boro",
    caption: CAPTION,
    state: "scheduled",
    mode: "info",
    version: 1,
    slideCount: 1,
    coverAssetId: "d3",
    scheduledAt: at(-2),
    publishedAt: null,
    days: 2,
  },
  {
    id: "p4",
    type: "post",
    title: "Uyumlu beslenme",
    caption: CAPTION,
    state: "approved",
    mode: "approval",
    version: 3,
    slideCount: 1,
    coverAssetId: "d4",
    scheduledAt: null,
    publishedAt: null,
    days: 4,
  },
  {
    id: "p5",
    type: "post",
    title: "Tipografi",
    caption: "Kısa bir açıklama #PartnerAgro",
    state: "published",
    mode: "info",
    version: 1,
    slideCount: 1,
    coverAssetId: "d5",
    scheduledAt: null,
    publishedAt: at(6),
    days: 6,
  },
  {
    id: "p6",
    type: "post",
    title: "Senaryolar",
    caption: CAPTION,
    state: "published",
    mode: "info",
    version: 1,
    slideCount: 1,
    coverAssetId: "d6",
    scheduledAt: null,
    publishedAt: at(9),
    days: 9,
  },
  {
    id: "p7",
    type: "reel",
    title: "Hasat reels",
    caption: CAPTION,
    state: "published",
    mode: "info",
    version: 1,
    slideCount: 1,
    coverAssetId: "d3",
    scheduledAt: null,
    publishedAt: at(12),
    days: 12,
  },
];

/** More posts for scrolling: the samples again, older, published. */
const POSTS: Post[] = [
  ...BASE,
  ...Array.from({ length: 24 }, (_, i): Post => {
    const cover = `d${(i % 6) + 1}`;
    return {
      id: `x${i}`,
      type: i % 7 === 3 ? "reel" : i % 5 === 1 ? "carousel" : "post",
      title: `Arşiv postu ${i + 1}`,
      caption: CAPTION,
      state: "published",
      mode: "info",
      version: 1,
      slideCount: i % 5 === 1 ? 3 : 1,
      coverAssetId: cover,
      scheduledAt: null,
      publishedAt: at(14 + i * 3),
      days: 14 + i * 3,
    };
  }),
];

function summary(p: Post, brandId: string): ClientContentSummary {
  const { days, ...rest } = p;
  return { ...rest, brandId, contentHash: HASH, sharedAt: at(days), decidedAt: null };
}

function detail(p: Post, brandId: string): ClientContent {
  const covers = p.slideCount > 1 ? ["d1", "d2", "d4"] : [p.coverAssetId];
  return {
    ...summary(p, brandId),
    message: p.state === "awaiting_approval" ? "Bakıp onaylar mısın? Cuma paylaşalım." : null,
    slides: covers.slice(0, p.slideCount).map((id, index) => ({
      index,
      width: 1080,
      height: 1350,
      imageAssetId: id ?? null,
      videoAssetId: null,
    })),
    schedules:
      p.state === "published"
        ? [
            {
              platform: "instagram",
              scheduledAt: p.publishedAt ?? at(1),
              status: "published",
              publishedAt: p.publishedAt,
              permalink: "https://instagram.com",
            },
          ]
        : [],
  };
}

/** Takvim: the last month's published posts and the next weeks' scheduled ones, some days with two
// (Instagram and Facebook), at the agency's usual hours. */
function calendarItems(brandId: string) {
  const hours = [10, 13, 18, 20];
  const items = [];
  for (let d = -28; d <= 45; d++) {
    // Not every day: about two posts a week, more around today.
    if (d % 3 !== 0 && !(d >= -2 && d <= 4)) continue;
    const post = POSTS[(d + 60) % POSTS.length] as Post;
    const date = new Date();
    date.setDate(date.getDate() + d);
    date.setHours(hours[(d + 40) % hours.length] ?? 10, d % 2 === 0 ? 0 : 30, 0, 0);
    const scheduledAt = date.toISOString();
    const status = date.getTime() < Date.now() ? ("published" as const) : ("scheduled" as const);
    const base = {
      contentId: post.id,
      brandId,
      type: post.type,
      title: post.title,
      scheduledAt,
      status,
      coverAssetId: post.coverAssetId,
    };
    items.push({ ...base, platform: "instagram" as const });
    if (d % 6 === 0) items.push({ ...base, platform: "facebook" as const });
  }
  return items;
}

function demoApi(): ClientPortalApi {
  const wait = <T,>(value: T) => new Promise<T>((r) => setTimeout(() => r(value), 120));
  const find = (id: string) => POSTS.find((p) => p.id === id) ?? (POSTS[0] as Post);
  let brand = "b1";
  const api = {
    me: async () => null,
    brands: async () =>
      wait({
        items: [
          { id: "b1", name: "Partner Agro", logoAssetId: null },
          { id: "b2", name: "MTM Agro", logoAssetId: null },
        ],
      }),
    contents: async (q: { brandId?: string }) => {
      brand = q.brandId ?? "b1";
      const list = brand === "b1" ? POSTS : POSTS.slice(2, 6);
      return wait({ items: list.map((p) => summary(p, brand)), nextCursor: null });
    },
    content: async (id: string) => wait(detail(find(id), brand)),
    feedback: async (id: string) =>
      wait({
        items:
          id === "p1"
            ? [
                {
                  id: "f1",
                  contentId: id,
                  kind: "comment",
                  body: "Logo biraz daha büyük olabilir mi?",
                  slideIndex: 0,
                  author: { kind: "client", name: "Murat" },
                  createdAt: at(0.2),
                },
                {
                  id: "f2",
                  contentId: id,
                  kind: "comment",
                  body: "Büyüttük, yeni sürüm geldi 👍",
                  slideIndex: null,
                  author: { kind: "agency", name: "Burak" },
                  createdAt: at(0.1),
                },
              ]
            : [],
      }),
    approve: async (id: string) => wait({ ...detail(find(id), brand), state: "approved" }),
    requestChanges: async (id: string) =>
      wait({ ...detail(find(id), brand), state: "changes_requested" }),
    comment: async () => wait({ items: [] }),
    calendar: async () => wait({ from: at(30), to: at(-60), items: calendarItems(brand) }),
    conversations: {
      list: async () => wait({ items: [], nextCursor: null }),
      create: async () => {
        throw new Error("Önizlemede sohbet yok.");
      },
      get: async () => {
        throw new Error("Önizlemede sohbet yok.");
      },
      messages: async () => wait({ items: [], nextCursor: null }),
      send: async () => {
        throw new Error("Önizlemede sohbet yok.");
      },
      streamPath: (id: string) => `/api/client/conversations/${id}/stream`,
    },
    changePassword: async () => undefined,
  };
  return api as unknown as ClientPortalApi;
}

export function ClientDemo() {
  const [client] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  );
  const api = useMemo(() => demoApi(), []);
  useState(() =>
    registerLocalAssetUrls(
      Object.fromEntries([1, 2, 3, 4, 5, 6].map((n) => [`d${n}`, `/demo-client/${n}.jpg`])),
    ),
  );
  const access = useMemo(() => ({ ...accessOf(null, "client"), name: "Murat" }), []);
  return (
    <QueryClientProvider client={client}>
      <AccessProvider value={access}>
        <div className="h-full w-full">
          <ClientShell api={api} />
        </div>
        <Lightbox />
        <ToastHost />
      </AccessProvider>
    </QueryClientProvider>
  );
}
