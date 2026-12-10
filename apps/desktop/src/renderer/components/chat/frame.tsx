// The one frame a product of the chat is drawn in (2026-12-10, Burak: "bitmeden bitmiş gibi
// davranma"): its place is known from the start, in its own shape (a story 9:16, a post 4:5, a
// picture as it was asked), and the result appears in the same frame, the same size: nothing
// jumps. While it is being made the soft drifting gradient fills it and nothing else (no title, no
// stage, no spinner); in line it drifts grey; failed, red. A post's stages each have their colour
// (2026-12-10, Burak's Figma "Sohbette üretim akışı"): its design purple; once the design is in,
// the design itself over its picture's place, where the picture's orange gradient drifts (or the
// picture waiting for its approval shows); its checks a teal scan over it.
import {
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
  useEffect,
  useRef,
  useState,
} from "react";
import { cn } from "../ui/controls.tsx";
import { IconEllipsis } from "../ui/icons.tsx";
import { MenuButton, type MenuEntry } from "../ui/menu.tsx";
import { MeshGradient } from "../ui/mesh-gradient.tsx";

export type FrameTone = "making" | "design" | "waiting" | "stuck";

/** How long a finished picture takes to come out of its gradient (styles/app.css). */
const REVEAL_MS = 2200;

export function ProductFrame({
  ratio,
  tone,
  src,
  seed = 0,
  label,
  onClick,
  frameRef,
  className,
  style,
  children,
  data,
  design,
  slot,
  scan = false,
}: {
  /** "9 / 16". */
  ratio: string;
  /** Being made, in line or failed: the gradient alone. Null: the picture (or a quiet box). */
  tone: FrameTone | null;
  /** The picture (its original file). */
  src?: string | null;
  /** Its place in a grid: the gradient's phase, so neighbours do not move in step. */
  seed?: number;
  label: string;
  onClick?: ((el: HTMLElement) => void) | undefined;
  frameRef?: Ref<HTMLElement>;
  className?: string;
  style?: CSSProperties;
  /** Over the picture (a badge). */
  children?: ReactNode;
  /** `data-*` attributes of the frame. */
  data?: Record<`data-${string}`, string | undefined>;
  /**
   * The design without its picture (lib/design-overlay.ts): drawn over the picture's place —
   * the picture's gradient, or `slot`. Wins over `src` while given.
   */
  design?: string | null;
  /** The picture in the design's slot (one waiting for its approval). */
  slot?: string | null;
  /** The checks at work: the teal scan over it. */
  scan?: boolean;
}) {
  const layered = Boolean(design) && tone !== "stuck" && tone !== "waiting";
  const busy = tone === "making" || tone === "design" || tone === "waiting" || (layered && !slot);
  // Made while watched: the gradient stays under the picture until it is loaded, then the picture
  // comes out of it (2026-12-10, Burak: "pat diye gelmesin, gradient'ten resme geçiş olsun").
  const wasBusy = useRef<FrameTone | null>(null);
  if (busy) wasBusy.current = tone ?? "making";
  // The design was already in: the finished post only fades in over it (no blur).
  const lastDesign = useRef<{ design: string; slot: string | null } | null>(null);
  if (layered && design) lastDesign.current = { design, slot: slot ?? null };
  const reveal =
    !layered && !tone && Boolean(src) && (wasBusy.current !== null || lastDesign.current !== null);
  const under = reveal ? lastDesign.current : null;
  const [loaded, setLoaded] = useState(false);
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    if (!reveal || !loaded) return;
    const timer = setTimeout(() => setSettled(true), REVEAL_MS + 100);
    return () => clearTimeout(timer);
  }, [reveal, loaded]);
  const inner = (
    <>
      {layered ? (
        <>
          {slot ? (
            <img src={slot} alt="" draggable={false} className="frame-slot-picture" />
          ) : (
            <MeshGradient seed={seed} tone="making" className="generating-frame" />
          )}
          <img src={design ?? undefined} alt="" draggable={false} className="frame-design" />
        </>
      ) : tone ? (
        <MeshGradient seed={seed} tone={tone} className="generating-frame" />
      ) : (
        src && (
          <>
            {reveal && !settled && under && (
              <>
                {under.slot ? (
                  <img src={under.slot} alt="" draggable={false} className="frame-design" />
                ) : (
                  <MeshGradient seed={seed} tone="making" className="generating-frame" />
                )}
                <img src={under.design} alt="" draggable={false} className="frame-design" />
              </>
            )}
            {reveal && !settled && !under && (
              <MeshGradient
                seed={seed}
                tone={wasBusy.current ?? "making"}
                className="generating-frame"
              />
            )}
            <img
              src={src}
              alt=""
              draggable={false}
              loading={reveal ? "eager" : "lazy"}
              decoding="async"
              // Already in the cache: no load event comes.
              ref={
                reveal
                  ? (el) => void (el?.complete && el.naturalWidth > 0 && setLoaded(true))
                  : undefined
              }
              onLoad={reveal ? () => setLoaded(true) : undefined}
              data-reveal={reveal ? (loaded ? "in" : "wait") : undefined}
              data-reveal-soft={under ? "" : undefined}
              className={cn("size-full object-cover", reveal && "frame-reveal")}
            />
          </>
        )
      )}
      {!tone && src && onClick && (
        <span className="pointer-events-none absolute inset-0 bg-black/0 transition-colors duration-200 group-hover/frame:bg-black/15" />
      )}
      {scan && tone !== "stuck" && <span data-testid="frame-scan" className="frame-scan" />}
      {children}
    </>
  );
  const common = {
    "aria-label": label,
    "aria-busy": busy || undefined,
    "data-generating": busy ? "true" : undefined,
    "data-tone": tone ?? undefined,
    "data-layered": layered ? "true" : undefined,
    ...data,
    className: cn(
      "group/frame relative block w-full overflow-hidden rounded-[14px] bg-control",
      !tone && !layered && "shadow-[inset_0_0_0_1px_var(--border-hairline)]",
      className,
    ),
    style: { aspectRatio: ratio, ...style },
  };
  if (!onClick) {
    return (
      <div {...common} ref={frameRef as Ref<HTMLDivElement>} role="img">
        {inner}
      </div>
    );
  }
  return (
    <button
      type="button"
      {...common}
      ref={frameRef as Ref<HTMLButtonElement>}
      onClick={(event) => onClick(event.currentTarget)}
    >
      {inner}
    </button>
  );
}

/** A product alone is drawn like Gemini draws a picture, a bit smaller: a tall one 260 wide. */
export function singleWidth(ratio: string): string {
  const m = /^(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/.exec(ratio);
  const tall = m ? Number(m[2]) / Number(m[1]) >= 1.5 : false;
  return tall ? "w-[260px]" : "w-[340px]";
}

/**
 * The name of a product over the top of its frame, with its "⋯" menu: one style for every
 * picture of the chat — a picture, a post, a story, a plan's post (2026-12-10, Burak: "hover ile
 * çıksın yazıları ve 3 nokta, hepsi tek stilde olacak, resim olan her yer"). It shows on hover,
 * on keyboard focus and while its menu is open (a click leaves no caption behind). The frame
 * and this caption sit in one `group/picture`.
 */
export function FrameCaption({
  name,
  note,
  menu,
  menuLabel,
  pinned = false,
}: {
  name: ReactNode;
  /** Grey words after the name (" · reddedildi"). */
  note?: string | null;
  /** The "⋯" entries; none: no menu. */
  menu?: MenuEntry[] | (() => MenuEntry[]) | null;
  /** The "⋯" button's name ("Görsel menüsü: @gorsel-1"). */
  menuLabel?: string;
  /** Stays visible (its details are open). */
  pinned?: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div
      data-testid="picture-name"
      className={cn(
        "pointer-events-none absolute inset-x-0 top-0 flex items-start gap-1 rounded-t-[14px] bg-gradient-to-b from-black/60 to-transparent px-2.5 pt-2 pb-6 opacity-0 transition-opacity duration-150 group-hover/picture:opacity-100 group-has-[:focus-visible]/picture:opacity-100",
        (open || pinned) && "opacity-100",
      )}
    >
      <span className="min-w-0 flex-1 truncate text-footnote font-medium text-white">
        {name}
        {note && <span className="text-white/70"> · {note}</span>}
      </span>
      {menu && (
        <MenuButton entries={menu} placement="bottom-start" label={menuLabel}>
          {({ open: shown, ...props }) => (
            <CaptionMenuTrigger open={shown} label={menuLabel ?? ""} onOpen={setOpen} {...props} />
          )}
        </MenuButton>
      )}
    </div>
  );
}

function CaptionMenuTrigger({
  open,
  label,
  onOpen,
  ref,
  ...props
}: {
  open: boolean;
  label: string;
  onOpen(open: boolean): void;
  ref: (el: HTMLElement | null) => void;
  onClick: () => void;
  onKeyDown: (event: KeyboardEvent) => void;
  "aria-haspopup": "menu";
  "aria-expanded": boolean;
}) {
  useEffect(() => onOpen(open), [open, onOpen]);
  return (
    <button
      ref={ref}
      type="button"
      aria-label={label}
      {...props}
      className={cn(
        "pointer-events-auto flex h-5 w-6 shrink-0 items-center justify-center rounded-full text-white hover:bg-white/20",
        open && "bg-white/20",
      )}
    >
      <IconEllipsis size={14} strokeWidth={1.75} />
    </button>
  );
}
