// The app tour (Yardım → Uygulama turu, or "Turu başlat" at the end of the guide): the screen
// dims, one part at a time is lit and a small card says what it is. İleri / Geri / Turu bitir,
// ← → and Esc. A part that is not on screen (no right panel on this Mac, a hidden sidebar
// that cannot open) is skipped; when nothing is left the tour ends by itself. The panel and
// the sidebar go back to how they were.
import { type CSSProperties, useCallback, useEffect, useId, useRef, useState } from "react";
import { create } from "zustand";
import { Button } from "../../components/ui/controls.tsx";
import { useModal } from "../../components/ui/modal.ts";
import { type PanelPane, useAppStore } from "../../state/app-store.ts";
import { openOnboarding, useOnboardingSheet } from "./store.ts";
import {
  type Box,
  placeCard,
  spotlightBox,
  TOUR_STEPS,
  type TourPrepare,
  type TourStep,
} from "./tour-model.ts";

interface TourState {
  active: boolean;
  /** Bumped on every start (the layer starts over). */
  runId: number;
}

export const useTour = create<TourState>(() => ({ active: false, runId: 0 }));

/** How the window looked before the tour opened the panel or the sidebar. */
let before: { panel: boolean; pane: PanelPane; sidebar: boolean } | null = null;

export function isTourActive(): boolean {
  return useTour.getState().active;
}

/** Starts the tour — unless the output folder is still missing: then the guide asks for it. */
export function startTour(): void {
  const guide = useOnboardingSheet.getState();
  if (guide.folderGate) {
    if (!guide.open) openOnboarding("folder", guide.folderGate);
    return;
  }
  if (guide.open) guide.setOpen(false);
  const app = useAppStore.getState();
  if (app.settingsOpen) app.setSettingsOpen(false);
  if (app.searchOpen) app.setSearchOpen(false);
  if (!useTour.getState().active) {
    before = { panel: app.panelPresented, pane: app.panelPane, sidebar: app.sidebarPresented };
  }
  useTour.setState((s) => ({ active: true, runId: s.runId + 1 }));
}

export function endTour(): void {
  if (!useTour.getState().active) return;
  useTour.setState({ active: false });
  const was = before;
  before = null;
  if (!was) return;
  const app = useAppStore.getState();
  if (!was.panel && app.panelPresented) app.closePanel();
  else if (was.panel && app.panelPane !== was.pane) app.showPanel(was.pane);
  if (!was.sidebar && app.sidebarPresented) app.toggleSidebar();
}

function prepare(kinds: TourPrepare[]): void {
  const app = useAppStore.getState();
  for (const kind of kinds) {
    if (kind === "new-chat" && app.route.kind !== "new") app.navigate({ kind: "new" });
    if (kind === "sidebar" && !app.sidebarPresented) app.toggleSidebar();
    if (kind === "details-panel") app.showPanel("details");
  }
}

/** The step's part, when it is on screen with a size. */
export function tourTarget(step: TourStep): HTMLElement | null {
  const el = document.querySelector<HTMLElement>(`[data-tour="${step.target}"]`);
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0 ? el : null;
}

function boxOf(el: HTMLElement): Box {
  const r = el.getBoundingClientRect();
  return { top: r.top, left: r.left, width: r.width, height: r.height };
}

function sameBox(a: Box | null, b: Box | null): boolean {
  return (
    a !== null &&
    b !== null &&
    a.top === b.top &&
    a.left === b.left &&
    a.width === b.width &&
    a.height === b.height
  );
}

/**
 * How long a step looks for its part (a panel that is opening, a page that is loading) before it
 * is skipped. Tests shorten it.
 */
export const tourTiming = { waitMs: 500 };

async function waitForTarget(step: TourStep, alive: () => boolean): Promise<HTMLElement | null> {
  const until = Date.now() + tourTiming.waitMs;
  for (;;) {
    if (!alive()) return null;
    const el = tourTarget(step);
    if (el || Date.now() >= until) return el;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}

export function TourLayer() {
  const active = useTour((s) => s.active);
  const runId = useTour((s) => s.runId);
  // Ayarlar, the search or the guide over the screen: the tour steps aside for good.
  useEffect(() => {
    if (!active) return;
    const offApp = useAppStore.subscribe((s, prev) => {
      if ((s.settingsOpen && !prev.settingsOpen) || (s.searchOpen && !prev.searchOpen)) endTour();
    });
    const offGuide = useOnboardingSheet.subscribe((s, prev) => {
      if (s.open && !prev.open) endTour();
    });
    return () => {
      offApp();
      offGuide();
    };
  }, [active]);
  if (!active) return null;
  return <TourOverlay key={runId} />;
}

function TourOverlay() {
  const [index, setIndex] = useState<number | null>(null);
  const [first, setFirst] = useState<number | null>(null);
  const [box, setBox] = useState<Box | null>(null);
  const [cardSize, setCardSize] = useState({ width: 320, height: 180 });
  const card = useRef<HTMLDivElement | null>(null);
  const alive = useRef(true);
  const seek = useRef(0);
  /** A search for the next part is running (the follower waits for it). */
  const searching = useRef(false);
  const titleId = useId();
  const textId = useId();

  /** Shows the first step on screen from `from` going `direction` (the tour ends past the last). */
  const show = useCallback(async (from: number, direction: 1 | -1, current: number | null) => {
    const token = ++seek.current;
    const live = () => alive.current && seek.current === token;
    searching.current = true;
    try {
      for (let i = from; i >= 0 && i < TOUR_STEPS.length; i += direction) {
        const step = TOUR_STEPS[i] as TourStep;
        prepare(step.prepare);
        const el = await waitForTarget(step, live);
        if (!live()) return;
        if (el) {
          setIndex(i);
          setBox(boxOf(el));
          setFirst((f) => (f === null || i < f ? i : f));
          return;
        }
      }
      if (!live()) return;
      // Nothing left that way: forward ends the tour; back stays where it was.
      if (direction === 1 || current === null) endTour();
      else {
        const el = tourTarget(TOUR_STEPS[current] as TourStep);
        if (el) setBox(boxOf(el));
      }
    } finally {
      if (seek.current === token) searching.current = false;
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    void show(0, 1, null);
    return () => {
      alive.current = false;
    };
  }, [show]);

  // Follow the part (a window resize, a panel sliding in); gone → the next one.
  useEffect(() => {
    if (index === null) return;
    const step = TOUR_STEPS[index] as TourStep;
    const measure = () => {
      if (searching.current) return;
      const el = tourTarget(step);
      if (!el) {
        void show(index + 1, 1, index);
        return;
      }
      const next = boxOf(el);
      setBox((prev) => (sameBox(prev, next) ? prev : next));
    };
    const timer = setInterval(measure, 250);
    window.addEventListener("resize", measure);
    return () => {
      clearInterval(timer);
      window.removeEventListener("resize", measure);
    };
  }, [index, show]);

  useEffect(() => {
    const el = card.current;
    if (!el) return;
    const width = el.offsetWidth || 320;
    const height = el.offsetHeight || 180;
    setCardSize((prev) =>
      prev.width === width && prev.height === height ? prev : { width, height },
    );
  });

  useModal(card, { open: true, onClose: endTour, initialFocus: "[data-tour-primary]" });

  // Each step's card: the focus goes to its primary button (keyboard users read it from there).
  useEffect(() => {
    if (index === null) return;
    const root = card.current;
    if (!root) return;
    const primary = root.querySelector<HTMLElement>("[data-tour-primary]");
    if (primary && !root.contains(document.activeElement)) primary.focus({ preventScroll: true });
  }, [index]);

  const step = index !== null ? (TOUR_STEPS[index] as TourStep) : null;
  // Steps after this one may still be skipped; İleri then ends the tour.
  const last = index === TOUR_STEPS.length - 1;
  const next = () => {
    if (index === null) return;
    if (last) endTour();
    else void show(index + 1, 1, index);
  };
  const back = () => {
    if (index === null || first === null || index <= first) return;
    void show(index - 1, -1, index);
  };
  const nextRef = useRef(next);
  nextRef.current = next;
  const backRef = useRef(back);
  backRef.current = back;

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === "ArrowRight") {
        event.preventDefault();
        nextRef.current();
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        backRef.current();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const viewport = { width: window.innerWidth, height: window.innerHeight };
  const hole = box ? spotlightBox(box, viewport) : null;
  const place = hole && step ? placeCard(hole, cardSize, viewport, step.side) : null;
  const cardStyle: CSSProperties = place
    ? { top: place.top, left: place.left }
    : { top: "50%", left: "50%", transform: "translate(-50%, -50%)" };

  return (
    <div className="fixed inset-0 z-[98]" data-tour-layer="">
      {/* The app under the tour takes no clicks; the card is the only thing to use. */}
      <div aria-hidden="true" className="absolute inset-0" />
      {hole && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute rounded-[12px] transition-[top,left,width,height] duration-300 ease-out"
          style={{
            ...hole,
            boxShadow: "0 0 0 2px var(--color-accent), 0 0 0 9999px rgb(0 0 0 / 0.42)",
          }}
        />
      )}
      <div
        ref={card}
        role="dialog"
        aria-modal="true"
        aria-label={step ? undefined : "Uygulama turu"}
        aria-labelledby={step ? titleId : undefined}
        aria-describedby={step ? textId : undefined}
        tabIndex={-1}
        className="glass absolute w-[320px] rounded-[14px] p-4 outline-none transition-[top,left] duration-300 ease-out"
        style={cardStyle}
        hidden={!step}
      >
        {step && (
          <div key={step.id} className="flex animate-pop-in flex-col">
            <div className="text-footnote text-fg-3">
              Uygulama turu · {(index ?? 0) + 1} / {TOUR_STEPS.length}
            </div>
            <h2 id={titleId} className="mt-1 text-heading font-semibold text-fg">
              {step.title}
            </h2>
            <p id={textId} className="mt-1.5 text-body text-fg-2">
              {step.text}
            </p>
            <div className="mt-4 flex items-center gap-2">
              <Button size="sm" variant="ghost" onClick={endTour}>
                Turu bitir
              </Button>
              <span className="flex-1" />
              {first !== null && index !== null && index > first && (
                <Button size="sm" onClick={back}>
                  Geri
                </Button>
              )}
              <Button size="sm" variant="primary" data-tour-primary="" onClick={next}>
                {last ? "Bitir" : "İleri"}
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
