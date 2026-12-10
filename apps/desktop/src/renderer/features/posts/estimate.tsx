// Time and cost before a big job (N4): generating a plan or applying one instruction to many
// posts asks first when more than ESTIMATE_CONFIRM_THRESHOLD posts are involved. The figures come
// from the API (`GET /api/estimates/generation`): measured from the last generations on this Mac
// and the recorded AI spend, or dated defaults when there is no history yet.
import {
  ESTIMATE_CONFIRM_THRESHOLD,
  type GenerationEstimate,
  type GenerationEstimateQuery,
} from "@studio/contract";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Button, Checkbox, Spinner } from "../../components/ui/controls.tsx";
import { Dialog } from "../../components/ui/dialog.tsx";
import { describeError, useApi } from "../../lib/api.ts";
import { formatUsd } from "../../lib/spend.ts";

/** Whether `count` posts need the estimate and a confirmation first. */
export function needsEstimate(count: number): boolean {
  return count > ESTIMATE_CONFIRM_THRESHOLD;
}

/** "≈ 12 dakika", "≈ 1 saat 40 dakika", "1 dakikadan kısa". */
export function durationText(seconds: number): string {
  if (seconds < 60) return "1 dakikadan kısa";
  const minutes = Math.round(seconds / 60);
  if (minutes < 90) return `≈ ${minutes} dakika`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest > 0 ? `≈ ${hours} saat ${rest} dakika` : `≈ ${hours} saat`;
}

/** The one line: "≈ 36 dakika, ≈ $0 (Claude aboneliği: ücretsiz; Gemini görselleri: …)". */
export function estimateLine(e: GenerationEstimate): string {
  const text =
    e.perItemUsd > 0
      ? `yapay zekâ metinleri ≈ ${formatUsd(e.textUsd)}`
      : "Claude aboneliği: ücretsiz";
  const images =
    e.imageSlots === 0
      ? "Gemini görselleri: yok"
      : e.imagesIncluded
        ? `Gemini görselleri${e.imageBatch ? " (toplu üretim, yarı fiyat)" : ""}: ${e.imageSlots} × ${formatUsd(e.perImageUsd)} ≈ ${formatUsd(e.imageUsd)}`
        : `Gemini görselleri: bu üretimde yapılmaz (${e.imageSlots} görsel ayrıca üretilirse ≈ ${formatUsd(e.imageUsd)})`;
  return `${durationText(e.totalSeconds)}, ≈ ${formatUsd(e.totalUsd)} (${text}; ${images})`;
}

/** The estimate when this run also makes the AI pictures (the API's figure leaves them out). */
export function withImages(e: GenerationEstimate, included: boolean): GenerationEstimate {
  if (!included || e.imagesIncluded || e.imageSlots === 0) return e;
  return { ...e, imagesIncluded: true, totalUsd: e.totalUsd + e.imageUsd };
}

/** Reels: their own time, and what Gemini Pro (the fallback without Claude) charges for one. */
export function reelLine(e: GenerationEstimate): string | null {
  if (e.reels === 0) return null;
  return `${e.reels} Reels, her biri ${durationText(e.perReelSeconds)}; Claude kullanılmazsa storyboard ve kompozisyon Gemini Pro ile yapılır: Reels başına ≈ ${formatUsd(e.reelGeminiUsd)}.`;
}

/** Where the figures come from. */
export function basisLine(e: GenerationEstimate): string {
  return e.basis === "history"
    ? `Bu Mac'teki son ${e.sampleSize} üretimden ölçüldü; post başına ${durationText(e.perItemSeconds).replace("≈ ", "")}.`
    : `Henüz ölçüm yok; varsayılan değerler (${e.defaultsAsOf}). Post başına ${durationText(e.perItemSeconds).replace("≈ ", "")}.`;
}

export function budgetLine(e: GenerationEstimate): string | null {
  if (e.budgetRemainingUsd === null) return null;
  return e.budgetRemainingUsd < e.totalUsd
    ? `Bu ayın yapay zekâ bütçesi yetmeyebilir: kalan ${formatUsd(Math.max(0, e.budgetRemainingUsd))}.`
    : `Bu ayın kalan yapay zekâ bütçesi: ${formatUsd(e.budgetRemainingUsd)}.`;
}

export function useGenerationEstimate(query: GenerationEstimateQuery | null) {
  const api = useApi();
  return useQuery({
    queryKey: ["estimate", "generation", query],
    queryFn: () => api.estimates.generation(query as GenerationEstimateQuery),
    enabled: query !== null,
    staleTime: 60_000,
  });
}

/** The "Ucuz ama yavaş" choice's explanation under it (Faz 5). */
export const BATCH_CHOICE_NOTE =
  "Görseller Gemini'nin toplu üretiminde yarı fiyata yapılır; gelmesi saatler sürebilir (en çok 48 saat). Yayın tarihi 48 saatten yakın postlar yine hızlı yoldan üretilir. Beklerken plan panosundan “Şimdi üret” denebilir.";

/**
 * The confirmation before a big job: the estimate, then "Başlat". `query` null keeps it closed.
 * An estimate that cannot be read does not block: the user may still start. `batchChoice`: the
 * pictures may go "Ucuz ama yavaş" (the Gemini Batch API, half price); off by default.
 */
export function EstimateDialog({
  query,
  title,
  what,
  confirmLabel = "Başlat",
  imagesIncluded = false,
  batchChoice = false,
  onConfirm,
  onClose,
}: {
  query: GenerationEstimateQuery | null;
  title: string;
  /** "30 post üretilecek." */
  what: string;
  confirmLabel?: string;
  /** The AI pictures are made with this run ("görselleriyle üret"): their price is in the total. */
  imagesIncluded?: boolean;
  /** Offer "Ucuz ama yavaş (saatler sürebilir)" for the pictures. */
  batchChoice?: boolean;
  onConfirm(options: { batch: boolean }): Promise<void> | void;
  onClose(): void;
}) {
  const [batch, setBatch] = useState(false);
  const cheap = batchChoice && batch;
  const estimate = useGenerationEstimate(query && cheap ? { ...query, imageBatch: true } : query);
  const [busy, setBusy] = useState(false);
  const e = estimate.data ? withImages(estimate.data, imagesIncluded) : undefined;
  const budget = e ? budgetLine(e) : null;
  return (
    <Dialog
      open={query !== null}
      title={title}
      onClose={() => {
        if (!busy) onClose();
      }}
      width={480}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            Vazgeç
          </Button>
          <Button
            variant="primary"
            data-autofocus=""
            disabled={busy || estimate.isLoading}
            onClick={async () => {
              setBusy(true);
              try {
                await onConfirm({ batch: cheap });
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? "Başlatılıyor…" : confirmLabel}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-2 text-body">
        <p className="text-fg">{what}</p>
        {batchChoice && (
          <div className="flex flex-col gap-1" data-testid="batch-choice">
            <Checkbox checked={batch} onChange={setBatch} disabled={busy}>
              Ucuz ama yavaş (saatler sürebilir)
            </Checkbox>
            {batch && <p className="pl-6 text-footnote text-fg-2">{BATCH_CHOICE_NOTE}</p>}
          </div>
        )}
        {estimate.isLoading && (
          <p className="flex items-center gap-2 text-fg-2">
            <Spinner size={12} /> Süre ve maliyet hesaplanıyor…
          </p>
        )}
        {e && (
          <>
            <p className="selectable font-medium text-fg">{estimateLine(e)}</p>
            <p className="text-footnote text-fg-2">{basisLine(e)}</p>
            {reelLine(e) && <p className="text-footnote text-fg-2">{reelLine(e)}</p>}
            {budget && <p className="text-footnote text-fg-2">{budget}</p>}
          </>
        )}
        {estimate.error && (
          <p className="text-footnote text-fg-2">
            Tahmin okunamadı ({describeError(estimate.error)}); yine de başlatabilirsin.
          </p>
        )}
      </div>
    </Dialog>
  );
}
