// A plan the agent proposed (`plan_proposal`): its card until its production starts.
import type { Plan } from "@studio/contract";
import { useState } from "react";
import { SimilarMark } from "../../features/calendar/special-day-views.tsx";
import { CONTENT_TYPE_LABEL } from "../../features/posts/board.ts";
import { EstimateDialog, needsEstimate } from "../../features/posts/estimate.tsx";
import {
  acceptGeneratesByDefault,
  designedItems,
  generationNotStarted,
  handMadeOnly,
  imageSlotsOf,
  productImageSlotsOf,
  reelsOf,
} from "../../features/posts/plan-model.ts";
import { openPlanPage } from "../../features/posts/store.ts";
import { shortDate } from "../../lib/format.ts";
import { Button, cn } from "../ui/controls.tsx";
import { PlatformIcon } from "../ui/icons.tsx";
import type { CardActions } from "./cards.tsx";

const PLAN_STATUS: Record<Plan["status"], string> = {
  draft: "Taslak",
  proposed: "Onay bekliyor",
  accepted: "Onaylandı",
  rejected: "Reddedildi",
  superseded: "Yenisi var",
};

/**
 * A plan in the chat until its production starts: its posts (date, platforms, title, type) and
 * what to do with it (Onayla ve üret / Yalnızca onayla / Düzenle / Reddet), or why its accepted
 * production did not start. Once it runs, the turn's production board (plan-board.tsx) is the
 * plan's one view.
 */
export function PlanProposalCard({
  plan,
  busy,
  controller,
  onEdit,
  generateError = null,
}: {
  plan: Plan | null;
  busy: boolean;
  controller: CardActions;
  onEdit(): void;
  /** The generation could not be started (accept succeeded): the reason. */
  generateError?: string | null;
}) {
  const [expanded, setExpanded] = useState(false);
  // More than a few posts: the time and cost first (N4), then the generation.
  // "plain": the designs only; "images": the designs and the products' AI scene pictures (paid).
  const [estimating, setEstimating] = useState<false | "plain" | "images">(false);
  if (!plan) {
    return (
      <div className="my-3.5 rounded-[12px] border border-hairline px-4 py-3 text-body text-fg-2">
        Plan yükleniyor…
      </div>
    );
  }
  const items = plan.items.filter((i) => i.status !== "skipped");
  const shown = expanded ? items : items.slice(0, 6);
  const open = plan.status === "draft" || plan.status === "proposed";
  // Only the posts Studio designs (and not already succeeded) are generated; a plan of hand-made
  // posts defaults to accepting only (see acceptGeneratesByDefault).
  const designed = designedItems(items);
  const toGenerate = designed.filter((i) => i.generation?.status !== "succeeded");
  const generatesByDefault = acceptGeneratesByDefault(items);
  // Product posts: their picture is the product's AI scene, made with the design (the paid part
  // is always confirmed on the estimate dialog first).
  const productImages = productImageSlotsOf(toGenerate);
  const acceptAndGenerate = () =>
    needsEstimate(toGenerate.length)
      ? setEstimating("plain")
      : void controller.acceptAndGenerate(plan);
  const acceptOnly = () => void controller.acceptPlan(plan);
  // In production: the turn's board lists the same posts (no second list).
  const board =
    plan.status === "accepted" &&
    !generateError &&
    !busy &&
    !handMadeOnly(plan) &&
    !generationNotStarted(plan);
  return (
    <div className="my-3.5 rounded-[12px] border border-hairline">
      <div className="flex items-start gap-3 px-4 pt-3 pb-2">
        <div className="min-w-0 flex-1">
          <div className="text-heading font-semibold text-fg">{plan.title || "İçerik planı"}</div>
          <div className="text-footnote text-fg-2">
            {shortDate(plan.periodStart)} – {shortDate(plan.periodEnd)} · {items.length} post
          </div>
        </div>
        <span
          className={cn(
            "shrink-0 text-footnote",
            plan.status === "proposed" ? "text-fg-2" : "text-fg-3",
          )}
        >
          {PLAN_STATUS[plan.status]}
        </span>
      </div>
      <ul className={cn("border-t border-hairline", board && "hidden")}>
        {shown.map((item) => (
          <li
            key={item.id}
            className="flex h-[34px] items-center gap-3 border-b border-hairline px-4 text-body last:border-b-0"
          >
            <span className="w-14 shrink-0 text-fg-2">
              {item.date ? shortDate(item.date) : "—"}
            </span>
            <span className="flex shrink-0 items-center gap-1 text-icon">
              {item.platforms.map((p) => (
                <PlatformIcon key={p} platform={p} size={14} />
              ))}
            </span>
            <span className="min-w-0 flex-1 truncate text-fg">{item.title}</span>
            <SimilarMark item={item} />
            <span className="shrink-0 text-footnote text-fg-3">
              {CONTENT_TYPE_LABEL[item.contentType]}
            </span>
          </li>
        ))}
      </ul>
      {items.length > 6 && !board && (
        <button
          type="button"
          onClick={() => setExpanded((e) => !e)}
          className="w-full px-4 py-2 text-left text-footnote text-fg-2 hover:text-fg"
        >
          {expanded ? "Daha az göster" : `Tümünü göster (${items.length})`}
        </button>
      )}
      {(open || plan.status === "accepted") && (
        <div className="flex items-center gap-2 border-t border-hairline px-3 py-2.5">
          {open ? (
            <>
              {generatesByDefault ? (
                <>
                  {productImages > 0 && (
                    <Button
                      variant="primary"
                      disabled={busy}
                      onClick={() => setEstimating("images")}
                    >
                      {busy ? "Gönderiliyor…" : "Onayla ve görselleriyle üret"}
                    </Button>
                  )}
                  {/* A product post is made only with its AI scene picture: no designs-only path. */}
                  {productImages === 0 && (
                    <Button variant="primary" disabled={busy} onClick={acceptAndGenerate}>
                      {busy ? "Gönderiliyor…" : "Onayla ve üret"}
                    </Button>
                  )}
                  <Button variant="secondary" disabled={busy} onClick={acceptOnly}>
                    Yalnızca onayla (üretme)
                  </Button>
                </>
              ) : (
                // Every post is made by hand: there is nothing to generate.
                <Button variant="primary" disabled={busy} onClick={acceptOnly}>
                  {busy ? "Gönderiliyor…" : "Yalnızca onayla (üretme)"}
                </Button>
              )}
              <Button
                variant="ghost"
                disabled={busy}
                onClick={() => {
                  // The plan opens on the posts screen's Planlar view, item by item (N2).
                  onEdit();
                  openPlanPage(plan.id, plan.brandId);
                }}
              >
                Düzenle
              </Button>
              <div className="flex-1" />
              <Button
                variant="ghost"
                disabled={busy}
                className="text-fg-2"
                onClick={() => void controller.rejectPlan(plan)}
              >
                Reddet
              </Button>
            </>
          ) : generateError ? (
            <>
              <span className="min-w-0 flex-1 px-1 text-footnote text-danger" role="alert">
                Plan onaylandı ama üretim başlatılamadı: {generateError}
              </span>
              <Button
                variant="secondary"
                disabled={busy}
                onClick={() => void controller.generatePlan(plan)}
              >
                {busy ? "Gönderiliyor…" : "Yeniden dene"}
              </Button>
            </>
          ) : !busy && handMadeOnly(plan) ? (
            <span className="px-1 text-footnote text-fg-2">
              Plan onaylandı; taslak postlar açıldı, içerikleri elle yüklenecek.
            </span>
          ) : !busy && generationNotStarted(plan) ? (
            <>
              <span className="min-w-0 flex-1 px-1 text-footnote text-fg-2">
                Plan onaylandı; taslak postlar açıldı, üretim başlamadı.
              </span>
              <Button
                variant="secondary"
                disabled={busy}
                onClick={() =>
                  productImages > 0
                    ? setEstimating("images")
                    : needsEstimate(toGenerate.length)
                      ? setEstimating("plain")
                      : void controller.generatePlan(plan)
                }
              >
                Üret
              </Button>
            </>
          ) : busy ? (
            <span className="px-1 text-footnote text-fg-2">Üretime gönderiliyor…</span>
          ) : (
            <span className="px-1 text-footnote text-fg-2">Plan onaylandı; postlar üretimde.</span>
          )}
        </div>
      )}
      {/* Mounted only when asked: the card also renders without the API (tests, previews). */}
      {estimating && (
        <EstimateDialog
          query={{
            count: toGenerate.length,
            brandId: plan.brandId,
            imageSlots: imageSlotsOf(toGenerate),
            reels: reelsOf(toGenerate),
          }}
          title="Üretim başlasın mı?"
          what={
            estimating === "images"
              ? `${toGenerate.length} post üretilecek; ${productImages} ürün postunun sahne görseli de yapay zekâyla üretilir (ücretli). Bu onay bütün görseller için geçerlidir, tek tek sorulmaz; ilerlemeyi plan kartındaki üretim panosundan izlersin.`
              : `${toGenerate.length} post üretilecek.`
          }
          confirmLabel={
            estimating === "images"
              ? open
                ? "Onayla ve görselleriyle üret"
                : "Görselleriyle üret"
              : open
                ? "Onayla ve üret"
                : "Üret"
          }
          imagesIncluded={estimating === "images"}
          batchChoice={estimating === "images"}
          onClose={() => setEstimating(false)}
          onConfirm={async ({ batch }) => {
            const images = estimating === "images";
            setEstimating(false);
            const options = batch ? { images, batch } : { images };
            if (open) {
              await (images
                ? controller.acceptAndGenerate(plan, options)
                : controller.acceptAndGenerate(plan));
            } else {
              await (images
                ? controller.generatePlan(plan, options)
                : controller.generatePlan(plan));
            }
          }}
        />
      )}
    </div>
  );
}
