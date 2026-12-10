// "Alanı düzelt" in the chat's image viewer (2026-12-10, Burak: "maskeyle düzenleme sohbette de
// olsun, resim büyüyünce seçerek düzelttireyim"): over the enlarged picture the owner paints the
// area with a brush (an eraser takes it back), writes in a few words what should change, and NB3
// redraws only that area (`image.edit`, `composite`: outside the mask the picture stays its own).
// Always on the raw AI picture, never the post's rendered slide (fix-target.ts). The mask is made
// at the picture's own pixel size (mask.ts). The paid run starts without a dialog; its estimate
// stands beside the button. While it runs: its progress, "İptal"; a failure in Turkish (the
// budget's 409 in the API's words). The result becomes the picture's new version (a new card in
// the chat; a post's picture fills its slot in a new version of the post).

import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button, cn, Spinner } from "../../components/ui/controls.tsx";
import {
  IconBrush,
  IconClose,
  IconEraser,
  IconTrash,
  IconUndo,
} from "../../components/ui/icons.tsx";
import { assetUrl, useApi } from "../../lib/api.ts";
import type { AreaFixTarget } from "../../lib/lightbox.ts";
import { useAppStore } from "../../state/app-store.ts";
import { useJobsController } from "../../state/studio.tsx";
import { approvalKeys } from "../approvals/approvals-data.ts";
import { type AreaFixOutcome, AreaFixRun, areaFixPrice } from "./fix-run.ts";
import { doneMessage, type FixChoice, placementNote, useFixChoices } from "./fix-target.ts";
import {
  type Box,
  BRUSH_DEFAULT,
  BRUSH_MAX,
  BRUSH_MIN,
  brushRadius,
  drawStrokes,
  extendStroke,
  type MaskStroke,
  maskIsEmpty,
  maskPng,
  rasterizeMask,
  type Size,
  toPicturePoint,
} from "./mask.ts";

const MASK_COLOR = "rgb(255, 59, 107)";
const STAGE_PAD = 24;

/** The viewer's "Alanı düzelt" button: shown only when the picture has an AI picture behind it. */
export function AreaFixButton({
  target,
  onOpen,
}: {
  target: AreaFixTarget | undefined;
  onOpen(): void;
}) {
  const { choices } = useFixChoices(target);
  if (!target || choices.length === 0) return null;
  return (
    <button
      type="button"
      onClick={onOpen}
      className="no-drag mr-1 flex h-7 items-center gap-1.5 rounded-full bg-white/12 px-3 text-footnote font-medium whitespace-nowrap text-white transition-colors hover:bg-white/20"
    >
      <IconBrush size={13} strokeWidth={1.75} />
      Alanı düzelt
    </button>
  );
}

type Tool = "brush" | "eraser";

type Phase =
  | { kind: "idle"; error: string | null }
  | { kind: "running"; status: string; cancelling: boolean };

/** The fix mode over the viewer: fills it; `onClose` goes back to the viewer. */
export function AreaFix({ target, onClose }: { target: AreaFixTarget; onClose(): void }) {
  const { choices, loading } = useFixChoices(target);
  const [picked, setPicked] = useState(0);
  const choice = choices[Math.min(picked, Math.max(0, choices.length - 1))] ?? null;
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: stops the viewer's click-outside close
    <div
      data-testid="area-fix"
      className="absolute inset-0 z-20 flex flex-col bg-black/95 text-white"
      onMouseDown={(event) => event.stopPropagation()}
      onWheel={(event) => event.stopPropagation()}
    >
      {choice ? (
        <FixEditor
          key={`${choice.approval.id}:${choice.assetId}`}
          choice={choice}
          choices={choices}
          picked={picked}
          onPick={setPicked}
          onClose={onClose}
        />
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 text-footnote text-white/70">
          {loading ? (
            <Spinner size={16} />
          ) : (
            <span>Bu görselde düzeltilecek yapay zekâ görseli bulunamadı.</span>
          )}
          <Button variant="secondary" onClick={onClose}>
            Geri dön
          </Button>
        </div>
      )}
    </div>
  );
}

function FixEditor({
  choice,
  choices,
  picked,
  onPick,
  onClose,
}: {
  choice: FixChoice;
  choices: FixChoice[];
  picked: number;
  onPick(index: number): void;
  onClose(): void;
}) {
  const api = useApi();
  const queryClient = useQueryClient();
  const jobs = useJobsController();
  const [natural, setNatural] = useState<Size | null>(null);
  const [stage, setStage] = useState<Size>({ width: 0, height: 0 });
  const stageRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [strokes, setStrokes] = useState<MaskStroke[]>([]);
  const drawing = useRef<number | null>(null);
  const [tool, setTool] = useState<Tool>("brush");
  const [brush, setBrush] = useState(BRUSH_DEFAULT);
  const [cursor, setCursor] = useState<{ x: number; y: number } | null>(null);
  const [prompt, setPrompt] = useState("");
  const [phase, setPhase] = useState<Phase>({ kind: "idle", error: null });
  const run = useRef<AreaFixRun | null>(null);
  const running = phase.kind === "running";
  // A run outlives the viewer (it is paid): its end is reported even when the viewer closed.
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );

  useLayoutEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = () => setStage({ width: el.clientWidth, height: el.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  /** Where the picture is drawn in the stage (fitted, centred). */
  const box: Box | null = useMemo(() => {
    if (!natural || stage.width <= 0 || stage.height <= 0) return null;
    const scale = Math.min(
      (stage.width - STAGE_PAD * 2) / natural.width,
      (stage.height - STAGE_PAD * 2) / natural.height,
    );
    const width = Math.max(1, natural.width * scale);
    const height = Math.max(1, natural.height * scale);
    return {
      left: (stage.width - width) / 2,
      top: (stage.height - height) / 2,
      width,
      height,
    };
  }, [natural, stage]);

  // The overlay: the strokes at the screen's resolution (the mask itself is made at the
  // picture's own size when sent).
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !box || !natural) return;
    const dpr = window.devicePixelRatio || 1;
    const size = { width: Math.round(box.width * dpr), height: Math.round(box.height * dpr) };
    if (canvas.width !== size.width) canvas.width = size.width;
    if (canvas.height !== size.height) canvas.height = size.height;
    const ctx = canvas.getContext("2d");
    if (ctx) drawStrokes(ctx, strokes, natural, size, MASK_COLOR);
  }, [strokes, box, natural]);

  const close = useCallback(() => {
    if (!running) onClose();
  }, [running, onClose]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const typing = event.target instanceof HTMLInputElement;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close();
        return;
      }
      if (typing || running) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "z") {
        event.preventDefault();
        setStrokes((list) => list.slice(0, -1));
      } else if (event.key === "[" || event.key === "]") {
        setBrush((b) => Math.min(BRUSH_MAX, Math.max(BRUSH_MIN, b + (event.key === "]" ? 8 : -8))));
      } else if (event.key === "b") setTool("brush");
      else if (event.key === "e") setTool("eraser");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [close, running]);

  const pointAt = (event: React.PointerEvent) => {
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect || !box || !natural) return null;
    return toPicturePoint(
      event.clientX,
      event.clientY,
      { ...box, left: rect.left + box.left, top: rect.top + box.top },
      natural,
    );
  };

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || running || !box || !natural) return;
    const point = pointAt(event);
    if (!point) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    drawing.current = event.pointerId;
    const stroke: MaskStroke = {
      erase: tool === "eraser",
      radius: brushRadius(brush, box, natural),
      points: [point],
    };
    setStrokes((list) => [...list, stroke]);
  };

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const rect = stageRef.current?.getBoundingClientRect();
    if (rect) setCursor({ x: event.clientX - rect.left, y: event.clientY - rect.top });
    if (drawing.current !== event.pointerId) return;
    const point = pointAt(event);
    if (!point) return;
    setStrokes((list) => {
      const last = list[list.length - 1];
      if (!last) return list;
      const next = extendStroke(last, point);
      return next === last ? list : [...list.slice(0, -1), next];
    });
  };

  const endStroke = (event: React.PointerEvent<HTMLDivElement>) => {
    if (drawing.current === event.pointerId) drawing.current = null;
  };

  const marked = strokes.some((s) => !s.erase);
  const canRun = !running && marked && prompt.trim().length > 0 && natural !== null;

  const submit = async () => {
    if (!canRun || !natural) return;
    const mask = rasterizeMask(strokes, natural.width, natural.height);
    if (maskIsEmpty(mask)) {
      setPhase({ kind: "idle", error: "Görselde düzeltilecek alanı fırçayla boyayın." });
      return;
    }
    setPhase({ kind: "running", status: "Düzeltiliyor…", cancelling: false });
    let outcome: AreaFixOutcome;
    try {
      const blob = await maskPng(mask, natural.width, natural.height);
      const current = new AreaFixRun(
        api,
        {
          brandId: choice.approval.brandId,
          approvalId: choice.approval.id,
          baseAssetId: choice.assetId,
          contentId: choice.approval.contentId,
          mask: blob,
          prompt,
        },
        {
          onStatus: (status) => setPhase((p) => (p.kind === "running" ? { ...p, status } : p)),
          onJob: (job) => jobs?.remember(job),
        },
      );
      run.current = current;
      outcome = await current.start();
    } catch (error) {
      outcome = {
        kind: "failed",
        message: error instanceof Error ? error.message : "Alan düzeltilemedi.",
      };
    }
    run.current = null;
    if (outcome.kind === "done") {
      void queryClient.invalidateQueries({ queryKey: approvalKeys.all });
      useAppStore.getState().showToast({ message: doneMessage(choice.plan) });
      if (mounted.current) useAppStore.getState().closeLightbox();
      return;
    }
    if (!mounted.current) {
      if (outcome.kind === "failed") {
        useAppStore.getState().showToast({ message: outcome.message, tone: "danger" });
      }
      return;
    }
    setPhase({
      kind: "idle",
      error: outcome.kind === "failed" ? outcome.message : null,
    });
  };

  const cancel = () => {
    if (!run.current) return;
    run.current.cancel();
    setPhase((p) => (p.kind === "running" ? { ...p, cancelling: true } : p));
  };

  const price = natural ? areaFixPrice(natural.width, natural.height) : null;

  return (
    <>
      <div className="flex h-12 shrink-0 items-center gap-3 px-4">
        <span className="text-body font-semibold">Alanı düzelt</span>
        <span className="min-w-0 truncate text-footnote text-white/60">
          {placementNote(choice.plan)}
        </span>
        {choices.length > 1 && (
          <div role="radiogroup" aria-label="Düzeltilecek görsel" className="flex gap-1.5">
            {choices.map((c, index) => (
              // biome-ignore lint/a11y/useSemanticElements: a picture thumbnail read as a radio
              <button
                key={`${c.approval.id}:${c.assetId}`}
                type="button"
                role="radio"
                aria-checked={index === picked}
                aria-label={`${index + 1}. görsel`}
                disabled={running}
                onClick={() => onPick(index)}
                className={cn(
                  "size-8 overflow-hidden rounded-[6px] bg-white/10",
                  index === picked ? "ring-2 ring-white" : "opacity-60 hover:opacity-100",
                )}
              >
                <img src={assetUrl(c.assetId)} alt="" className="size-full object-cover" />
              </button>
            ))}
          </div>
        )}
        <button
          type="button"
          aria-label="Düzeltmeden çık"
          title="Düzeltmeden çık (Esc)"
          disabled={running}
          onClick={close}
          className="ml-auto flex size-7 items-center justify-center rounded-full text-white hover:bg-white/10 disabled:opacity-40"
        >
          <IconClose size={16} strokeWidth={1.75} />
        </button>
      </div>

      {/* biome-ignore lint/a11y/noStaticElementInteractions: the painting surface (the keys: b, e, [ ], ⌘Z) */}
      <div
        ref={stageRef}
        data-testid="area-fix-stage"
        className={cn(
          "relative min-h-0 flex-1 touch-none select-none",
          running ? "cursor-progress" : "cursor-none",
        )}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endStroke}
        onPointerCancel={endStroke}
        onPointerLeave={() => setCursor(null)}
      >
        <img
          src={assetUrl(choice.assetId)}
          alt=""
          draggable={false}
          onLoad={(event) => {
            const img = event.currentTarget;
            if (img.naturalWidth > 0 && img.naturalHeight > 0) {
              setNatural({ width: img.naturalWidth, height: img.naturalHeight });
            }
          }}
          className="pointer-events-none absolute"
          style={
            box
              ? { left: box.left, top: box.top, width: box.width, height: box.height }
              : { visibility: "hidden" }
          }
        />
        {box && (
          <canvas
            ref={canvasRef}
            className="pointer-events-none absolute opacity-50"
            style={{ left: box.left, top: box.top, width: box.width, height: box.height }}
          />
        )}
        {!natural && (
          <div className="absolute inset-0 flex items-center justify-center">
            <Spinner size={16} />
          </div>
        )}
        {cursor && !running && box && (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute rounded-full border border-white shadow-[0_0_0_1px_rgba(0,0,0,.5)]"
            style={{
              left: cursor.x - brush / 2,
              top: cursor.y - brush / 2,
              width: brush,
              height: brush,
            }}
          />
        )}
      </div>

      <div className="flex shrink-0 flex-col gap-2.5 px-6 pt-2 pb-5">
        <div className="flex flex-wrap items-center gap-2 text-footnote text-white/80">
          <ToolButton
            label="Fırça"
            shortcut="B"
            active={tool === "brush"}
            disabled={running}
            onClick={() => setTool("brush")}
            icon={<IconBrush size={13} strokeWidth={1.75} />}
          />
          <ToolButton
            label="Silgi"
            shortcut="E"
            active={tool === "eraser"}
            disabled={running}
            onClick={() => setTool("eraser")}
            icon={<IconEraser size={13} strokeWidth={1.75} />}
          />
          <label className="ml-2 flex items-center gap-2">
            <span>Boyut</span>
            <input
              type="range"
              aria-label="Fırça boyutu"
              min={BRUSH_MIN}
              max={BRUSH_MAX}
              step={2}
              value={brush}
              disabled={running}
              onChange={(event) => setBrush(Number(event.target.value))}
              className="w-32 accent-white"
            />
          </label>
          <ToolButton
            label="Geri al"
            shortcut="⌘Z"
            disabled={running || strokes.length === 0}
            onClick={() => setStrokes((list) => list.slice(0, -1))}
            icon={<IconUndo size={13} strokeWidth={1.75} />}
          />
          <ToolButton
            label="Temizle"
            disabled={running || strokes.length === 0}
            onClick={() => setStrokes([])}
            icon={<IconTrash size={13} strokeWidth={1.75} />}
          />
          {!marked && !running && (
            <span className="ml-auto text-white/55">
              Düzeltilecek alanı görselin üzerinde fırçayla boya.
            </span>
          )}
        </div>
        {phase.kind === "idle" && phase.error && (
          <p role="alert" className="selectable text-footnote text-danger">
            {phase.error}
          </p>
        )}
        {running ? (
          <div className="flex h-9 items-center gap-2.5 text-footnote" aria-live="polite">
            <Spinner size={14} />
            <span className="min-w-0 truncate">
              {phase.cancelling ? "İptal ediliyor…" : phase.status}
            </span>
            <Button
              variant="secondary"
              className="ml-auto"
              disabled={phase.cancelling}
              onClick={cancel}
            >
              İptal
            </Button>
          </div>
        ) : (
          <form
            aria-label="Alanı düzelt"
            className="flex items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            <input
              aria-label="Seçili alanda ne değişsin?"
              placeholder="Seçili alanda ne değişsin? Örn. etiketteki yazıyı düzelt, lekeyi kaldır"
              value={prompt}
              maxLength={4000}
              onChange={(event) => setPrompt(event.target.value)}
              className="selectable h-9 min-w-0 flex-1 rounded-full bg-white/10 px-4 text-body text-white outline-none placeholder:text-white/45 focus:bg-white/15"
            />
            {price && (
              <span
                className="shrink-0 text-footnote text-white/60 tabular-nums"
                title="Tahmini tutar"
              >
                {price}
              </span>
            )}
            <Button type="submit" variant="primary" size="lg" disabled={!canRun}>
              Düzelt
            </Button>
          </form>
        )}
      </div>
    </>
  );
}

function ToolButton({
  label,
  shortcut,
  icon,
  active = false,
  disabled = false,
  onClick,
}: {
  label: string;
  shortcut?: string;
  icon: React.ReactNode;
  active?: boolean;
  disabled?: boolean;
  onClick(): void;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      title={shortcut ? `${label} (${shortcut})` : label}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "flex h-7 items-center gap-1.5 rounded-full px-3 font-medium transition-colors disabled:opacity-40",
        active ? "bg-white text-black" : "bg-white/12 text-white hover:bg-white/20",
      )}
    >
      {icon}
      {label}
    </button>
  );
}
