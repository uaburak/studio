// The customer's Sonuçlar in the web app (the iPhone's Client/ClientResultsViewController.swift):
// the brand's published posts over 7 / 30 / 90 days, their totals (reach, views, likes, comments,
// saves, shares) and the best posts the agency sent (`GET /api/client/performance`).
import type { ClientMetrics } from "@studio/contract";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { SegmentedControl, Spinner } from "../../components/ui/controls.tsx";
import { PlatformIcon } from "../../components/ui/icons.tsx";
import { describeError } from "../../lib/api.ts";
import { thumbUrl } from "../../lib/thumbnail.ts";
import { clientTime } from "./adapter.ts";
import { clientKeys, useClient } from "./client-context.ts";

export const RESULT_PERIODS = ["7", "30", "90"] as const;
type Period = (typeof RESULT_PERIODS)[number];

const METRICS: { key: keyof ClientMetrics; label: string }[] = [
  { key: "reach", label: "Erişim" },
  { key: "views", label: "Görüntülenme" },
  { key: "likes", label: "Beğeni" },
  { key: "comments", label: "Yorum" },
  { key: "saves", label: "Kaydetme" },
  { key: "shares", label: "Paylaşım" },
];

const NUMBER = new Intl.NumberFormat("tr-TR");

/** A total ("—" when no post reported it). */
export function metricText(value: number | null): string {
  return value === null ? "—" : NUMBER.format(value);
}

const DAY = new Intl.DateTimeFormat("tr-TR", { day: "numeric", month: "long" });

export function ClientResults() {
  const { api, brandId } = useClient();
  const [period, setPeriod] = useState<Period>("30");
  const days = Number(period);
  const performance = useQuery({
    queryKey: clientKeys.performance(brandId, days),
    queryFn: () => api.performance({ ...(brandId ? { brandId } : {}), days }),
    enabled: brandId !== null,
    staleTime: 60_000,
  });
  const data = performance.data;
  return (
    <div className="scroll-area min-h-0 flex-1" data-page="results">
      <div className="mx-auto flex w-full max-w-[760px] flex-col gap-4 px-5 pt-6 pb-12">
        <header>
          <h1 className="text-title font-semibold text-fg">Sonuçlar</h1>
          <p className="text-body text-fg-2">Yayımlanan postlarının toplamları ve en iyileri.</p>
        </header>
        <SegmentedControl<Period>
          label="Dönem"
          value={period}
          onChange={setPeriod}
          options={RESULT_PERIODS.map((p) => ({ value: p, label: `${p} gün` }))}
          className="self-start"
        />
        {performance.isLoading ? (
          <p className="flex items-center gap-2 text-body text-fg-2">
            <Spinner /> Yükleniyor…
          </p>
        ) : performance.isError ? (
          <p role="alert" className="text-body text-danger">
            {describeError(performance.error)}
          </p>
        ) : data ? (
          <>
            <p className="text-footnote text-fg-2">
              {`${DAY.format(new Date(data.from))} – ${DAY.format(new Date(data.to))} · ${data.posts} post yayımlandı`}
            </p>
            <dl aria-label="Toplamlar" className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
              {METRICS.map((m) => (
                <div
                  key={m.key}
                  className="flex flex-col gap-0.5 rounded-[12px] bg-surface-1 px-4 py-3"
                >
                  <dt className="text-footnote text-fg-2">{m.label}</dt>
                  <dd className="text-[22px] leading-[28px] font-semibold text-fg tabular-nums">
                    {metricText(data.totals[m.key])}
                  </dd>
                </div>
              ))}
            </dl>
            {data.posts === 0 && (
              <p className="text-body text-fg-2">Bu dönemde yayımlanan post yok.</p>
            )}
            <section aria-label="En iyi postlar" className="flex flex-col gap-2.5 pt-3">
              <h2 className="text-heading font-semibold text-fg">En iyi postlar</h2>
              {data.top.length === 0 ? (
                <p className="text-body text-fg-2">Gösterilecek post yok.</p>
              ) : (
                <ul className="flex flex-col gap-2.5">
                  {data.top.map((post) => (
                    <li
                      key={`${post.contentId}-${post.platform}`}
                      className="flex items-center gap-3 rounded-[12px] bg-surface-1 p-2.5"
                    >
                      {post.coverAssetId ? (
                        <img
                          src={thumbUrl(post.coverAssetId, 64)}
                          alt=""
                          className="size-16 shrink-0 rounded-[8px] bg-field object-cover"
                        />
                      ) : (
                        <span className="size-16 shrink-0 rounded-[8px] bg-field" />
                      )}
                      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="flex items-center gap-1.5 text-body font-medium text-fg">
                          <PlatformIcon platform={post.platform} size={14} />
                          <span className="truncate">{post.title || "Post"}</span>
                        </span>
                        {post.publishedAt && (
                          <span className="text-footnote text-fg-3">
                            {clientTime(post.publishedAt)}
                          </span>
                        )}
                        <span className="truncate text-footnote text-fg-2">
                          {METRICS.filter((m) => post.metrics[m.key] !== null)
                            .map((m) => `${m.label} ${metricText(post.metrics[m.key])}`)
                            .join(" · ") || "Henüz sayı yok"}
                        </span>
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </>
        ) : null}
      </div>
    </div>
  );
}
