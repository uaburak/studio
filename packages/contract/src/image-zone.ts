import { z } from "zod";

/**
 * A horizontal band or box of the picture, as shares of the frame (0 = top/left edge,
 * 1 = bottom/right edge). `left`/`right` default to the whole width.
 */
export const ImageZoneBox = z
  .object({
    top: z.number().min(0).max(1),
    bottom: z.number().min(0).max(1),
    left: z.number().min(0).max(1).default(0),
    right: z.number().min(0).max(1).default(1),
  })
  .refine((box) => box.bottom > box.top && box.right > box.left, {
    message: "an image zone needs a positive size",
  })
  .meta({ id: "ImageZoneBox" });
export type ImageZoneBox = z.infer<typeof ImageZoneBox>;

/** What sits over the picture in a band the product must stay out of. */
export const ImageOverlayKind = z.enum(["text", "logo"]).meta({ id: "ImageOverlayKind" });
export type ImageOverlayKind = z.infer<typeof ImageOverlayKind>;

/**
 * Where the product goes in a generated post picture (docs/URETIM-RESIM.md, "bölge şablonu").
 *
 * The post's layout is known before the picture is made: the text block and the logos are
 * separate layers over it. `product` is the box the product (or group of products) has to fill;
 * `overlays` are the bands those layers cover. The scene itself continues through the overlay
 * bands (sky, greenhouse, plants, ground: the same photograph, never a blank or white area and
 * never a second picture); only the product and other busy, high-contrast subjects stay out of
 * them. A post without text has no top overlay, so its `product` box starts higher.
 *
 * The picture is generated to fit: it is never scaled, shifted or cropped afterwards to move
 * the product into place.
 */
export const ImageZone = z
  .object({
    product: ImageZoneBox,
    overlays: z
      .array(z.object({ kind: ImageOverlayKind, box: ImageZoneBox }))
      .max(6)
      .default([]),
  })
  .meta({ id: "ImageZone" });
export type ImageZone = z.infer<typeof ImageZone>;
export type ImageZoneInput = z.input<typeof ImageZone>;
