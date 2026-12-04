// The one way a picture opens in the image viewer (chat/lightbox.tsx). `useImageZoom(images)`
// keeps a group's thumbnails (a chat grid, the media library) and opens the viewer on one of
// them, the picture zooming out of its thumbnail and back; `<ZoomableImage>` is a clickable
// thumbnail — alone, or one of a group (‹ n / m › pages through the group).
import type { CSSProperties, ReactNode } from "react";
import { useRef } from "react";
import { imageUrl } from "../../lib/api.ts";
import { decodeOnHover } from "../../lib/image-decode.ts";
import type { LightboxImage } from "../../lib/lightbox.ts";
import type { ChatImage } from "../../lib/transcript.ts";
import { useAppStore } from "../../state/app-store.ts";

export interface ImageZoom {
  /** Ref for image `index`'s thumbnail: its `<img>`, or a tile holding it. */
  ref(index: number): (el: Element | null) => void;
  /**
   * Opens the viewer on image `index` of the group. `clicked`: the element that was clicked — the
   * picture zooms out of it and back into it (never another container's copy of the same
   * picture); gone or scrolled away, the viewer fades.
   */
  open(index: number, clicked?: Element | null): void;
}

/** The thumbnail of image `index`: the clicked element for the opened image (while it is on the
 *  page), else this group's own registered thumbnail. Never a lookup outside the group. */
export function scopedSource(
  sources: ReadonlyMap<number, Element>,
  clicked: { index: number; el: Element } | null,
  index: number,
): Element | null {
  if (clicked && clicked.index === index && clicked.el.isConnected) return clicked.el;
  return sources.get(index) ?? null;
}

export function useImageZoom(images: readonly LightboxImage[]): ImageZoom {
  const sources = useRef(new Map<number, Element>()).current;
  return {
    ref: (index) => (el) => {
      if (el) sources.set(index, el);
      else sources.delete(index);
    },
    open: (index, clickedEl) => {
      const clicked = clickedEl ? { index, el: clickedEl } : null;
      useAppStore.getState().openLightbox({
        images: [...images],
        index,
        sourceOf: (i) => scopedSource(sources, clicked, i),
      });
    },
  };
}

/** A thumbnail button that opens its picture in the viewer. `children` lie over the picture
 *  (hover dim, badges); `imgClassName` sizes the picture (default: covers the button). */
export function ZoomableImage({
  image,
  zoom,
  index = 0,
  label,
  alt = image.caption ?? "",
  className,
  imgClassName = "size-full object-cover",
  style,
  loading,
  children,
}: {
  image: ChatImage;
  /** The group it belongs to; without one it opens alone. */
  zoom?: ImageZoom;
  index?: number;
  label?: string;
  alt?: string;
  className?: string;
  imgClassName?: string;
  style?: CSSProperties;
  loading?: "lazy" | "eager";
  children?: ReactNode;
}) {
  const alone = useImageZoom([image]);
  const group = zoom ?? alone;
  const at = zoom ? index : 0;
  return (
    <button
      type="button"
      title={image.caption ?? undefined}
      aria-label={label ?? (image.caption ? `Görseli aç: ${image.caption}` : "Görseli aç")}
      // Resting on it decodes the picture the viewer shows: a click zooms the full one at once.
      {...decodeOnHover(imageUrl(image))}
      onClick={(event) => {
        event.stopPropagation();
        group.open(at, event.currentTarget);
      }}
      className={className}
      style={style}
    >
      <img
        ref={group.ref(at)}
        src={imageUrl(image)}
        alt={alt}
        draggable={false}
        loading={loading}
        className={imgClassName}
      />
      {children}
    </button>
  );
}
