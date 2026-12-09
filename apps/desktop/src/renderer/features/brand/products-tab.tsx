// "Ürünler" on the brand profile, laid out like Medya: square tiles (the main picture, rounded,
// the name and "Kategori · 3 resim" under it) with search and "Ürün ekle". A click opens the
// product's page; right-click gives "Ürün detayını aç", "Önizle" (the pictures in the image
// viewer), "Düzenle" and "Sil". A product has one or more pictures; the first is its main
// picture (the first one uploaded, until another is made main). The product's page shows the
// pictures on the left (the chosen one large, a click opens the viewer; the others as a strip; "Ana resim yap") and the
// name, category, description, tags as hashtags, notes, the label and "2 resim · 5 gün önce
// eklendi" on the right; "Düzenle" opens the editor sheet (name, category, description, tags,
// pictures, notes, label text, packaging, net content, kind of photo; delete after a
// confirmation).
import type { Brand, BrandProduct } from "@studio/contract";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button, cn, SearchField, Spinner, TextField } from "../../components/ui/controls.tsx";
import { ConfirmDialog } from "../../components/ui/dialog.tsx";
import {
  IconClose,
  IconExpand,
  IconImagePlus,
  IconLayers,
  IconPackage,
  IconPencil,
  IconPlus,
  IconTrash,
} from "../../components/ui/icons.tsx";
import { type MenuEntry, useContextMenu } from "../../components/ui/menu.tsx";
import { Sheet } from "../../components/ui/sheet.tsx";
import { useImageZoom } from "../../components/ui/zoomable-image.tsx";
import { assetUrl, describeError } from "../../lib/api.ts";
import { thumbUrl } from "../../lib/thumbnail.ts";
import { useAppStore } from "../../state/app-store.ts";
import { useJobList } from "../../state/studio.tsx";
import { DetailPanel } from "./detail-slot.tsx";
import { useBrandProducts, useProductActions } from "./products-data.ts";
import {
  addTags,
  labelSourceText,
  makeCover,
  PACKAGING_OPTIONS,
  PHOTO_KIND_OPTIONS,
  PRODUCT_LIMITS,
  type ProductDraft,
  type ProductTone,
  productDraft,
  productInput,
  productMatches,
  productPatch,
  productPictureLine,
  productProblem,
  productTone,
} from "./products-model.ts";

const SELECT_CLASS = "h-8 w-full min-w-0 rounded-[10px] bg-field px-2 text-body text-fg";

const FIELD_AREA =
  "selectable w-full resize-y rounded-[12px] bg-field px-3 py-2 text-body text-fg shadow-[inset_0_0_0_1px_var(--border-hairline)] outline-none placeholder:text-fg-3";

/** Postlar's tiles without a picture. */
const TONE_CLASS: Record<ProductTone, string> = {
  dark: "bg-[#1d1d1f] text-white",
  light: "bg-[#f2f2f4] text-black",
  muted: "bg-control text-fg",
};

/** Like Medya: tiles at least 150 px, 12 px apart, 16 px between rows. */
const GRID = "grid grid-cols-[repeat(auto-fill,minmax(150px,1fr))] gap-x-3 gap-y-4";

const reducedMotion = () =>
  typeof window !== "undefined" &&
  typeof window.matchMedia === "function" &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** The product's pictures for the image viewer (main first). */
function productImages(product: BrandProduct) {
  const ids = product.imageAssetIds;
  return ids.map((assetId, i) => ({
    assetId,
    caption: ids.length > 1 ? `${product.name} · ${i + 1} / ${ids.length}` : product.name,
  }));
}

export function ProductsTab({ brand }: { brand: Brand }) {
  const products = useBrandProducts(brand.id);
  const actions = useProductActions(brand.id);
  const showToast = useAppStore((s) => s.showToast);
  const menu = useContextMenu();
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<"new" | null>(null);
  const [deleting, setDeleting] = useState<BrandProduct | null>(null);
  const [removing, setRemoving] = useState(false);
  /** The product whose page is shown: part of the route, so the top bar's ‹ › go back. */
  const opened = useAppStore((s) =>
    s.route.kind === "brand" && s.route.id === brand.id ? (s.route.product ?? null) : null,
  );
  const root = useRef<HTMLDivElement | null>(null);
  /** The page's scroll position under the grid, put back when the product closes. */
  const gridScroll = useRef<number | null>(null);
  const list = products.data ?? [];
  const shown = list.filter((p) => productMatches(p, query));
  const openProduct = opened ? list.find((p) => p.id === opened) : undefined;
  const missing = opened !== null && products.data !== undefined && !openProduct;

  const scroller = () => root.current?.closest<HTMLElement>(".scroll-area") ?? null;

  const openDetail = (product: BrandProduct) => {
    gridScroll.current = scroller()?.scrollTop ?? null;
    useAppStore
      .getState()
      .navigate({ kind: "brand", id: brand.id, tab: "products", product: product.id });
  };
  /** Back to the grid: the previous step when that is the grid, else a new one. */
  const close = () => {
    const store = useAppStore.getState();
    const previous = store.back.at(-1);
    if (
      previous &&
      previous.post === null &&
      previous.route.kind === "brand" &&
      previous.route.id === brand.id &&
      previous.route.tab === "products" &&
      !previous.route.product
    ) {
      store.goBack();
    } else {
      store.navigate({ kind: "brand", id: brand.id, tab: "products" }, { replace: true });
    }
  };
  const [returned, setReturned] = useState(false);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !openProduct) setReturned(true);
    wasOpen.current = openProduct !== undefined;
  }, [openProduct]);

  // Back on the grid: where it was scrolled to.
  const showingGrid = !openProduct;
  useLayoutEffect(() => {
    if (!showingGrid || gridScroll.current === null) return;
    const el = scroller();
    if (el) el.scrollTop = gridScroll.current;
    gridScroll.current = null;
  }, [showingGrid]);

  const remove = async () => {
    if (!deleting) return;
    setRemoving(true);
    try {
      await actions.remove(deleting.id);
      showToast({ message: `“${deleting.name}” silindi.` });
      if (opened === deleting.id) close();
      setDeleting(null);
    } catch (error) {
      showToast({ message: describeError(error), tone: "danger" });
    } finally {
      setRemoving(false);
    }
  };

  const tileMenu = (product: BrandProduct, preview: (() => void) | null): MenuEntry[] => [
    {
      id: "detail",
      label: "Ürün detayını aç",
      icon: <IconPackage size={14} strokeWidth={1.5} />,
      onSelect: () => openDetail(product),
    },
    {
      id: "preview",
      label: "Önizle",
      icon: <IconExpand size={14} strokeWidth={1.5} />,
      disabled: !preview,
      onSelect: () => preview?.(),
    },
    {
      id: "edit",
      label: "Düzenle",
      icon: <IconPencil size={14} strokeWidth={1.5} />,
      onSelect: () => openDetail(product),
    },
    { type: "separator" },
    {
      id: "delete",
      label: "Sil",
      danger: true,
      icon: <IconTrash size={14} strokeWidth={1.5} />,
      onSelect: () => setDeleting(product),
    },
  ];

  return (
    <div ref={root} className="pt-1">
      {openProduct ? (
        <ProductDetail
          key={openProduct.id}
          product={openProduct}
          scroller={scroller}
          busy={editing !== null || deleting !== null}
          onBack={close}
          onDelete={() => setDeleting(openProduct)}
        />
      ) : missing ? (
        <p className="text-body text-fg-3">Ürün bulunamadı; silinmiş olabilir.</p>
      ) : (
        <div className={cn("flex flex-col gap-5", returned && "animate-fade-in")}>
          <div className="flex flex-wrap items-end gap-3">
            <div className="min-w-0 flex-1">
              <h2 className="text-heading font-semibold text-fg">
                Ürünler{list.length > 0 && <span className="text-fg-3"> · {list.length}</span>}
              </h2>
              <p className="text-body text-fg-2">
                Postlarda doğru ad ve görselle gösterilsin diye markanın ürünleri.
              </p>
            </div>
            {list.length > 0 && (
              <SearchField
                aria-label="Ürünlerde ara"
                placeholder="Ürünlerde ara"
                className="w-[240px]"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            )}
            <Button
              variant="primary"
              icon={<IconPlus size={14} strokeWidth={2} />}
              onClick={() => setEditing("new")}
            >
              Ürün ekle
            </Button>
          </div>

          {products.isPending && !products.error ? (
            <p className="text-body text-fg-3">Yükleniyor…</p>
          ) : products.error ? (
            <p className="text-body text-danger" role="alert">
              Ürünler yüklenemedi: {describeError(products.error)}
            </p>
          ) : list.length === 0 ? (
            <div className="flex flex-col items-start gap-2 rounded-[12px] bg-field p-5 text-body text-fg-2">
              <span className="text-icon">
                <IconPackage size={20} strokeWidth={1.5} />
              </span>
              <p>Henüz ürün yok.</p>
              <p className="text-footnote text-fg-3">
                Ürün adı, resimleri, kısa açıklaması ve etiketleriyle eklenince postlarda
                kullanılabilir.
              </p>
            </div>
          ) : shown.length === 0 ? (
            <p className="text-body text-fg-3">“{query.trim()}” için ürün yok.</p>
          ) : (
            <ul aria-label="Ürünler" className={GRID}>
              {shown.map((product) => (
                <li key={product.id} className="min-w-0">
                  <ProductTile
                    product={product}
                    onDetail={() => openDetail(product)}
                    onContextMenu={(event, preview) => menu.open(event, tileMenu(product, preview))}
                  />
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {menu.element}
      {editing !== null && (
        <ProductSheet
          brandId={brand.id}
          product={null}
          onClose={() => setEditing(null)}
          onDelete={() => {}}
        />
      )}
      <ConfirmDialog
        open={deleting !== null}
        title={deleting ? `“${deleting.name}” silinsin mi?` : ""}
        message="Ürün listeden kalkar. Resimleri markanın medyasında kalır."
        confirmLabel="Sil"
        destructive
        busy={removing}
        onClose={() => setDeleting(null)}
        onConfirm={() => void remove()}
      />
    </div>
  );
}

/** The name in small capitals on the product's tone (a product without a picture). */
function ToneName({ product, large = false }: { product: BrandProduct; large?: boolean }) {
  return (
    <span
      lang="tr"
      className={cn(
        "flex size-full items-end text-left",
        TONE_CLASS[productTone(product.id)],
        large ? "p-6" : "p-2",
      )}
    >
      <span
        className={cn(
          "line-clamp-3 font-bold tracking-[0.04em] uppercase",
          large ? "text-title" : "text-[11px] leading-[14px]",
        )}
      >
        {product.name}
      </span>
    </span>
  );
}

/** A Medya-like tile: the main picture (a click opens the product's page), a "▣ 3" badge with
 *  more than one, the name under it. */
function ProductTile({
  product,
  onDetail,
  onContextMenu,
}: {
  product: BrandProduct;
  onDetail(): void;
  /** `preview`: opens the viewer (null without a picture). */
  onContextMenu(event: React.MouseEvent, preview: (() => void) | null): void;
}) {
  const ids = product.imageAssetIds;
  const images = useMemo(() => productImages(product), [product]);
  const zoom = useImageZoom(images);
  const cover = ids[0];
  const tile = useRef<HTMLButtonElement | null>(null);
  const preview = cover ? () => zoom.open(0, tile.current) : null;
  const detail = [product.category, ids.length > 0 ? `${ids.length} resim` : "Resim yok"]
    .filter(Boolean)
    .join(" · ");
  return (
    <article aria-label={product.name} className="flex min-w-0 flex-col gap-1.5">
      <button
        ref={(el) => {
          tile.current = el;
          zoom.ref(0)(el);
        }}
        type="button"
        aria-label={[product.name, product.category].filter(Boolean).join(", ")}
        title={product.name}
        onClick={onDetail}
        onContextMenu={(event) => onContextMenu(event, preview)}
        className="group relative block aspect-square w-full overflow-hidden rounded-[10px] bg-control focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
      >
        {cover ? (
          <img
            src={thumbUrl(cover, 360)}
            alt=""
            loading="lazy"
            draggable={false}
            className="size-full object-cover"
          />
        ) : (
          <ToneName product={product} />
        )}
        <span className="pointer-events-none absolute inset-0 bg-black/0 transition-colors duration-200 group-hover:bg-black/20" />
        {ids.length > 1 && (
          <span className="pointer-events-none absolute top-1.5 right-1.5 flex items-center gap-1 rounded-full bg-black/55 py-px pr-1.5 pl-1 text-caption font-medium leading-4 text-white tabular-nums">
            <IconLayers size={10} strokeWidth={2} aria-hidden />
            {ids.length}
          </span>
        )}
      </button>
      <div className="h-[34px] min-w-0 px-0.5">
        <div className="truncate text-footnote text-fg">{product.name}</div>
        <div className="truncate text-caption text-fg-3">{detail}</div>
      </div>
    </article>
  );
}

// --- the product's page ----------------------------------------------------------------------

function ProductDetail({
  product,
  scroller,
  busy,
  onBack,
  onDelete,
}: {
  product: BrandProduct;
  scroller(): HTMLElement | null;
  /** The editor or a confirmation is open: Esc is theirs. */
  busy: boolean;
  onBack(): void;
  onDelete(): void;
}) {
  /** The product's texts, in the right panel (open with the page; "Bilgiler" opens them again). */
  const [info, setInfo] = useState(true);
  const page = useRef<HTMLElement | null>(null);

  // Opens at the top with a short fade.
  useLayoutEffect(() => {
    const el = page.current;
    const scroll = scroller();
    if (scroll) scroll.scrollTop = 0;
    if (!el || typeof el.animate !== "function" || reducedMotion()) return;
    el.animate(
      [
        { transform: "translateY(6px)", opacity: 0 },
        { transform: "none", opacity: 1 },
      ],
      { duration: 240, easing: "cubic-bezier(0.32, 0.72, 0, 1)", fill: "backwards" },
    );
  }, []);

  const backRef = useRef(onBack);
  backRef.current = onBack;
  useEffect(() => {
    if (busy) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest("input, textarea, [contenteditable=true], [role=dialog], [role=menu]"))
        return;
      event.preventDefault();
      backRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy]);

  return (
    <article ref={page} aria-label={product.name} className="flex w-full max-w-[640px] flex-col">
      <ProductGallery
        product={product}
        action={
          !info && (
            <Button
              icon={<IconPencil size={14} strokeWidth={1.75} />}
              onClick={() => setInfo(true)}
            >
              Bilgiler
            </Button>
          )
        }
      />
      {info && (
        <ProductSheet
          panel
          brandId={product.brandId}
          product={product}
          onClose={() => setInfo(false)}
          onDelete={onDelete}
        />
      )}
    </article>
  );
}

/**
 * The product's pictures: the chosen one large (a click opens the viewer), all of them as a
 * strip under it with "Ana resim" on the first; "Ana resim yap" moves the chosen one first
 * (what posts and the label reading use).
 */
function ProductGallery({ product, action }: { product: BrandProduct; action?: React.ReactNode }) {
  const fileInput = useRef<HTMLInputElement | null>(null);
  const [adding, setAdding] = useState(false);
  const actions = useProductActions(product.brandId);
  const showToast = useAppStore((s) => s.showToast);
  const menu = useContextMenu();
  const ids = product.imageAssetIds;
  const images = useMemo(() => productImages(product), [product]);
  const zoom = useImageZoom(images);
  const [selected, setSelected] = useState(0);
  const [saving, setSaving] = useState(false);
  const index = Math.min(selected, Math.max(0, ids.length - 1));
  const current = ids[index];

  const makeMain = async (assetId: string) => {
    setSaving(true);
    try {
      await actions.update(product.id, { imageAssetIds: makeCover(ids, assetId) });
      setSelected(0);
      showToast({ message: "Ana resim değişti." });
    } catch (error) {
      showToast({ message: describeError(error), tone: "danger" });
    } finally {
      setSaving(false);
    }
  };

  const add = async (files: File[]) => {
    const room = PRODUCT_LIMITS.images - ids.length;
    const accepted = files.filter((f) => f.type.startsWith("image/")).slice(0, Math.max(0, room));
    if (accepted.length === 0) return;
    setAdding(true);
    try {
      const next = [...ids];
      for (const file of accepted) {
        const asset = await actions.uploadPhoto(file);
        if (!next.includes(asset.id)) next.push(asset.id);
      }
      await actions.update(product.id, { imageAssetIds: next });
    } catch (error) {
      showToast({ message: describeError(error), tone: "danger" });
    } finally {
      setAdding(false);
    }
  };
  const removeImage = async (assetId: string) => {
    setSaving(true);
    try {
      await actions.update(product.id, { imageAssetIds: ids.filter((id) => id !== assetId) });
      setSelected(0);
    } catch (error) {
      showToast({ message: describeError(error), tone: "danger" });
    } finally {
      setSaving(false);
    }
  };
  const tools = (
    <div className="flex shrink-0 items-center gap-2">
      {action}
      {ids.length < PRODUCT_LIMITS.images && (
        <Button
          disabled={adding}
          icon={adding ? <Spinner size={12} /> : <IconImagePlus size={14} strokeWidth={1.5} />}
          onClick={() => fileInput.current?.click()}
        >
          Resim ekle
        </Button>
      )}
      <input
        ref={fileInput}
        type="file"
        multiple
        hidden
        accept="image/png,image/jpeg,image/webp"
        onChange={(event) => {
          void add([...(event.target.files ?? [])]);
          event.target.value = "";
        }}
      />
    </div>
  );

  if (!current) {
    return (
      <section aria-label="Resimler" className="flex min-w-0 flex-col gap-3">
        <div className="aspect-square w-full overflow-hidden rounded-[12px]">
          <ToneName product={product} large />
        </div>
        <div className="flex justify-end">{tools}</div>
      </section>
    );
  }

  const thumbMenu = (assetId: string, at: number): MenuEntry[] => [
    {
      id: "preview",
      label: "Önizle",
      icon: <IconExpand size={14} strokeWidth={1.5} />,
      onSelect: () => zoom.open(at),
    },
    {
      id: "main",
      label: "Ana resim yap",
      disabled: at === 0 || saving,
      onSelect: () => void makeMain(assetId),
    },
    { type: "separator" },
    {
      id: "remove",
      label: "Resmi kaldır",
      danger: true,
      disabled: saving,
      onSelect: () => void removeImage(assetId),
    },
  ];

  return (
    <section aria-label="Resimler" className="flex min-w-0 flex-col gap-3">
      <button
        type="button"
        aria-label={ids.length > 1 ? `Fotoğrafı aç (${index + 1} / ${ids.length})` : "Fotoğrafı aç"}
        onClick={(event) => zoom.open(index, event.currentTarget)}
        onContextMenu={(event) => menu.open(event, thumbMenu(current, index))}
        className="group relative aspect-square w-full cursor-zoom-in overflow-hidden rounded-[12px] bg-control"
      >
        <img
          src={thumbUrl(current, 720)}
          alt=""
          draggable={false}
          className="size-full object-cover"
        />
        {index === 0 && ids.length > 1 && (
          <span className="pointer-events-none absolute top-2 left-2 rounded-full bg-black/55 px-2 text-caption font-medium leading-5 text-white">
            Ana resim
          </span>
        )}
      </button>

      <div className="flex items-center gap-3">
        <ul aria-label="Ürünün resimleri" className="flex min-w-0 flex-1 flex-wrap gap-2">
          {ids.length > 1 &&
            ids.map((id, at) => (
              <li key={id}>
                <button
                  ref={zoom.ref(at)}
                  type="button"
                  aria-label={at === 0 ? `${at + 1}. resim (ana resim)` : `${at + 1}. resim`}
                  aria-pressed={at === index}
                  onClick={() => setSelected(at)}
                  onDoubleClick={(event) => zoom.open(at, event.currentTarget)}
                  onContextMenu={(event) => menu.open(event, thumbMenu(id, at))}
                  className={cn(
                    "relative block size-16 overflow-hidden rounded-[8px] bg-control transition-shadow",
                    at === index
                      ? "shadow-[0_0_0_2px_var(--page),0_0_0_4px_var(--accent)]"
                      : "opacity-80 hover:opacity-100",
                  )}
                >
                  <img
                    src={thumbUrl(id, 160)}
                    alt=""
                    loading="lazy"
                    draggable={false}
                    className="size-full object-cover"
                  />
                  {at === 0 && (
                    <span className="pointer-events-none absolute inset-x-0 bottom-0 bg-black/55 text-center text-[10px] font-medium leading-4 text-white">
                      Ana
                    </span>
                  )}
                </button>
              </li>
            ))}
        </ul>
        {index > 0 && (
          <Button
            disabled={saving}
            icon={saving ? <Spinner size={12} /> : undefined}
            onClick={() => void makeMain(current)}
          >
            Ana resim yap
          </Button>
        )}
        <Button variant="ghost" disabled={saving} onClick={() => void removeImage(current)}>
          Kaldır
        </Button>
        {tools}
      </div>
      {menu.element}
    </section>
  );
}

/**
 * The label as the product picture line keeps it (docs/URETIM-RESIM.md "Ürün postu hattı"): the
 * text verbatim, where it came from, packaging · net content · kind of photo, and "Etiketi
 * yeniden oku" (a `product.label_read` job; the page refreshes when it finishes).
 */
function ProductLabel({ product }: { product: BrandProduct }) {
  const actions = useProductActions(product.brandId);
  const showToast = useAppStore((s) => s.showToast);
  const jobs = useJobList();
  const [jobId, setJobId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const job = jobId ? jobs.find((j) => j.id === jobId) : undefined;
  const reading = jobId !== null && (!job || job.status === "queued" || job.status === "running");
  const refresh = actions.refresh;
  useEffect(() => {
    if (!job || (job.status !== "succeeded" && job.status !== "failed")) return;
    if (job.status === "failed") setError(job.error ?? "Etiket okunamadı.");
    setJobId(null);
    void refresh();
  }, [job, refresh]);
  const picture = productPictureLine(product);
  const lines = (product.labelText ?? "").split("\n").filter(Boolean);
  return (
    <section
      aria-label="Etiket"
      className="flex flex-col gap-1.5 rounded-[12px] bg-control px-3 py-2.5"
    >
      <div className="flex items-center gap-2">
        <span className="text-footnote font-medium text-fg">Etiket</span>
        <span className="text-caption text-fg-3">{labelSourceText(product)}</span>
        <Button
          className="ml-auto"
          disabled={reading || product.imageAssetIds.length === 0}
          icon={reading ? <Spinner size={12} /> : undefined}
          onClick={() => {
            setError(null);
            actions
              .readLabel(product.id)
              .then((created) => {
                setJobId(created.id);
                showToast({ message: "Etiket kapak fotoğrafından okunuyor…" });
              })
              .catch((e: unknown) => setError(describeError(e)));
          }}
        >
          Etiketi yeniden oku
        </Button>
      </div>
      {lines.length > 0 ? (
        <p className="selectable font-mono text-footnote whitespace-pre-line text-fg">
          {lines.join("\n")}
        </p>
      ) : (
        <p className="text-footnote text-fg-2">
          Etiket yazısı henüz okunmadı; ilk ürün görseli üretiminde ya da bu düğmeyle okunur.
        </p>
      )}
      {picture && <p className="text-caption text-fg-2">{picture}</p>}
      {error && (
        <p role="alert" className="text-caption text-danger">
          {error}
        </p>
      )}
    </section>
  );
}

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-baseline gap-2">
        <span className="text-footnote text-fg-2">{label}</span>
        {hint && <span className="ml-auto text-caption text-fg-3 tabular-nums">{hint}</span>}
      </div>
      {children}
    </div>
  );
}

export function ProductSheet({
  brandId,
  product,
  panel = false,
  onClose,
  onDelete,
}: {
  brandId: string;
  /** null: a new product. */
  product: BrandProduct | null;
  /** The product's texts in the right panel (its pictures are on its page). */
  panel?: boolean;
  onClose(): void;
  onDelete(product: BrandProduct): void;
}) {
  const actions = useProductActions(brandId);
  const showToast = useAppStore((s) => s.showToast);
  const [draft, setDraft] = useState<ProductDraft>(() => productDraft(product));
  const [tagText, setTagText] = useState("");
  const [uploads, setUploads] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement | null>(null);
  const change = (update: Partial<ProductDraft>) => setDraft((d) => ({ ...d, ...update }));
  const problem = productProblem(draft);

  const upload = async (files: File[]) => {
    const room = PRODUCT_LIMITS.images - draft.imageAssetIds.length;
    const accepted = files.filter((f) => f.type.startsWith("image/")).slice(0, Math.max(0, room));
    if (accepted.length < files.length) {
      setError(`En fazla ${PRODUCT_LIMITS.images} fotoğraf eklenebilir (yalnızca görseller).`);
    }
    setUploads((n) => n + accepted.length);
    for (const file of accepted) {
      try {
        const asset = await actions.uploadPhoto(file);
        setDraft((d) =>
          d.imageAssetIds.includes(asset.id)
            ? d
            : { ...d, imageAssetIds: [...d.imageAssetIds, asset.id] },
        );
      } catch (e) {
        setError(`${file.name}: ${describeError(e)}`);
      } finally {
        setUploads((n) => n - 1);
      }
    }
  };

  const save = async () => {
    const final = tagText.trim() ? { ...draft, tags: addTags(draft.tags, tagText) } : draft;
    const reason = productProblem(final);
    if (reason) {
      setError(reason);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      if (product) {
        const patch = productPatch(product, final);
        if (patch) await actions.update(product.id, patch);
        showToast({ message: `“${final.name.trim()}” kaydedildi.` });
      } else {
        await actions.create(productInput(final));
        showToast({ message: `“${final.name.trim()}” eklendi.` });
      }
      if (!panel) onClose();
    } catch (e) {
      setError(describeError(e));
    } finally {
      setSaving(false);
    }
  };

  const commitTags = () => {
    if (!tagText.trim()) return;
    change({ tags: addTags(draft.tags, tagText) });
    setTagText("");
  };

  const unchanged = product !== null && !tagText.trim() && productPatch(product, draft) === null;
  const footer = (
    <>
      {product && (
        <Button variant="ghost" className="text-danger" onClick={() => onDelete(product)}>
          Sil
        </Button>
      )}
      <span className="min-w-0 flex-1 truncate text-footnote text-danger" role="alert">
        {error ?? (draft.name.trim() ? (problem ?? "") : "")}
      </span>
      <Button onClick={onClose}>Vazgeç</Button>
      <Button
        variant="primary"
        disabled={saving || uploads > 0 || problem !== null || (panel && unchanged)}
        icon={saving ? <Spinner size={12} /> : undefined}
        onClick={() => void save()}
      >
        {product ? "Kaydet" : "Ekle"}
      </Button>
    </>
  );
  const title = product ? product.name : "Yeni ürün";
  const body = (
    <form
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <div className="grid grid-cols-[2fr_1fr] gap-3">
        <Field label="Ürün adı">
          <TextField
            aria-label="Ürün adı"
            placeholder="Örn. Yaprak gübresi 1 L"
            maxLength={PRODUCT_LIMITS.name}
            value={draft.name}
            onChange={(e) => change({ name: e.target.value })}
          />
        </Field>
        <Field label="Kategori">
          <TextField
            aria-label="Kategori"
            placeholder="Örn. Gübre"
            maxLength={PRODUCT_LIMITS.category}
            value={draft.category}
            onChange={(e) => change({ category: e.target.value })}
          />
        </Field>
      </div>

      <Field
        label="Kısa açıklama"
        hint={`${draft.description.length}/${PRODUCT_LIMITS.description}`}
      >
        <textarea
          aria-label="Kısa açıklama"
          rows={3}
          maxLength={PRODUCT_LIMITS.description}
          placeholder="Ne olduğu, kime ve ne için."
          value={draft.description}
          onChange={(e) => change({ description: e.target.value })}
          className={FIELD_AREA}
        />
      </Field>

      <Field label="Etiketler" hint={`${draft.tags.length}/${PRODUCT_LIMITS.tags}`}>
        <div className="flex flex-wrap items-center gap-1.5">
          {draft.tags.map((tag) => (
            <span
              key={tag}
              className="inline-flex h-6 items-center gap-1 rounded-full bg-control pr-1 pl-2.5 text-footnote text-fg"
            >
              {tag}
              <button
                type="button"
                aria-label={`${tag} etiketini kaldır`}
                onClick={() => change({ tags: draft.tags.filter((t) => t !== tag) })}
                className="flex size-4 items-center justify-center rounded-full text-fg-2 hover:bg-control-hover hover:text-fg"
              >
                <IconClose size={10} strokeWidth={2} />
              </button>
            </span>
          ))}
          <TextField
            aria-label="Etiket ekle"
            className="min-w-[160px] flex-1"
            placeholder={draft.tags.length ? "Etiket ekle" : "organik, yaprak, sıvı"}
            value={tagText}
            disabled={draft.tags.length >= PRODUCT_LIMITS.tags}
            onChange={(e) => {
              const value = e.target.value;
              if (value.includes(",")) {
                change({ tags: addTags(draft.tags, value) });
                setTagText("");
              } else setTagText(value);
            }}
            onBlur={commitTags}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                commitTags();
              } else if (e.key === "Backspace" && !tagText && draft.tags.length > 0) {
                change({ tags: draft.tags.slice(0, -1) });
              }
            }}
          />
        </div>
      </Field>

      {!panel && (
        <Field
          label="Resimler"
          hint={`${draft.imageAssetIds.length}/${PRODUCT_LIMITS.images} · ilki ana resim`}
        >
          <div className="grid grid-cols-4 gap-2">
            {draft.imageAssetIds.map((id, index) => (
              <div
                key={id}
                className="group relative aspect-square overflow-hidden rounded-[10px] bg-control"
              >
                <img
                  src={assetUrl(id)}
                  alt=""
                  draggable={false}
                  className="size-full object-cover"
                />
                {index === 0 ? (
                  <span className="absolute bottom-1.5 left-1.5 rounded-full bg-black/55 px-1.5 text-caption text-white">
                    Ana resim
                  </span>
                ) : (
                  <button
                    type="button"
                    onClick={() => change({ imageAssetIds: makeCover(draft.imageAssetIds, id) })}
                    className="absolute bottom-1.5 left-1.5 rounded-full bg-black/55 px-1.5 text-caption text-white opacity-0 group-hover:opacity-100 hover:bg-black/70 focus-visible:opacity-100"
                  >
                    Ana resim yap
                  </button>
                )}
                <button
                  type="button"
                  aria-label="Fotoğrafı kaldır"
                  title="Fotoğrafı kaldır"
                  onClick={() =>
                    change({ imageAssetIds: draft.imageAssetIds.filter((x) => x !== id) })
                  }
                  className="absolute top-1.5 right-1.5 flex size-6 items-center justify-center rounded-full bg-black/55 text-white hover:bg-black/70"
                >
                  <IconClose size={12} strokeWidth={2} />
                </button>
              </div>
            ))}
            {Array.from({ length: uploads }, (_, i) => (
              <div
                key={`uploading-${i}`}
                className="flex aspect-square items-center justify-center rounded-[10px] bg-control text-fg-2"
              >
                <Spinner size={16} />
              </div>
            ))}
            {draft.imageAssetIds.length + uploads < PRODUCT_LIMITS.images && (
              <button
                type="button"
                onClick={() => fileInput.current?.click()}
                onDragOver={(e) => {
                  if (e.dataTransfer.types.includes("Files")) e.preventDefault();
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  void upload([...e.dataTransfer.files]);
                }}
                className="flex aspect-square flex-col items-center justify-center gap-1 rounded-[10px] text-footnote text-fg-2 shadow-[inset_0_0_0_1px_var(--border-default)] hover:bg-control hover:text-fg"
              >
                <IconImagePlus size={18} strokeWidth={1.5} />
                Resim ekle
              </button>
            )}
          </div>
          <input
            ref={fileInput}
            type="file"
            multiple
            hidden
            accept="image/png,image/jpeg,image/webp"
            onChange={(event) => {
              void upload([...(event.target.files ?? [])]);
              event.target.value = "";
            }}
          />
        </Field>
      )}

      <Field label="Notlar" hint="Vurgulanacaklar, kaçınılacaklar">
        <textarea
          aria-label="Notlar"
          rows={4}
          maxLength={PRODUCT_LIMITS.notes}
          value={draft.notes}
          onChange={(e) => change({ notes: e.target.value })}
          className={FIELD_AREA}
        />
      </Field>

      <Field
        label="Etiket metni"
        hint={product ? labelSourceText(product) : "Boşsa fotoğraftan okunur"}
      >
        <textarea
          aria-label="Etiket metni"
          rows={3}
          maxLength={PRODUCT_LIMITS.labelText}
          placeholder={"Satır satır, etikette yazdığı gibi\nNITRO-PLUS 9+B"}
          value={draft.labelText}
          onChange={(e) => change({ labelText: e.target.value })}
          className={cn(FIELD_AREA, "font-mono")}
        />
      </Field>

      <div className="grid grid-cols-3 gap-3">
        <Field label="Ambalaj">
          <select
            aria-label="Ambalaj"
            className={SELECT_CLASS}
            value={draft.packaging}
            onChange={(e) => change({ packaging: e.target.value as ProductDraft["packaging"] })}
          >
            {PACKAGING_OPTIONS.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Net miktar">
          <TextField
            aria-label="Net miktar"
            placeholder="Örn. 20 L"
            maxLength={PRODUCT_LIMITS.netQuantity}
            value={draft.netQuantity}
            onChange={(e) => change({ netQuantity: e.target.value })}
          />
        </Field>
        <Field label="Fotoğraf türü">
          <select
            aria-label="Fotoğraf türü"
            className={SELECT_CLASS}
            value={draft.photoKind}
            onChange={(e) => change({ photoKind: e.target.value as ProductDraft["photoKind"] })}
          >
            {PHOTO_KIND_OPTIONS.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </Field>
      </div>
      <button type="submit" hidden />
    </form>
  );
  return panel ? (
    <DetailPanel title={title} onClose={onClose} footer={footer}>
      {body}
      {product && (
        <div className="pt-4">
          <ProductLabel product={product} />
        </div>
      )}
    </DetailPanel>
  ) : (
    <Sheet open title={title} onClose={onClose} width={600} footer={footer}>
      {body}
    </Sheet>
  );
}
