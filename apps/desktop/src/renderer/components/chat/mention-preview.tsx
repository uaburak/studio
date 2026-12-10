// The small picture over a hovered `@name` (2026-12-10, Burak: "hover edince resim üstünde çıksın,
// hem inputta hem sohbette"): above the name's box, centred on it, never clickable.
import { FloatingPortal } from "@floating-ui/react";

export function MentionPreview({ rect, src }: { rect: DOMRect; src: string }) {
  return (
    <FloatingPortal>
      <div
        data-testid="mention-preview"
        className="glass pointer-events-none fixed z-[98] animate-fade-in overflow-hidden rounded-[10px] p-1"
        style={{
          left: Math.max(8, rect.left + rect.width / 2 - 60),
          top: rect.top - 8,
          transform: "translateY(-100%)",
        }}
      >
        <img
          src={src}
          alt=""
          draggable={false}
          className="block max-h-[180px] w-[112px] rounded-[7px] object-cover"
        />
      </div>
    </FloatingPortal>
  );
}
