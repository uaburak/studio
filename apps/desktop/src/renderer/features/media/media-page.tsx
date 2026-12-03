// The media library ("Tümü"): the brand's files with kind filters and counts, search (names and
// what Vision read in pictures: Turkish tags, text, colours — N12), tag chips, "Benzerleri",
// upload (button or drop files on the page), "AI ile görsel üret", click → lightbox, right-click
// menu (Sil: to the trash with "Geri al", refused while the file is used), drag pictures into a
// chat's composer. Only the rows near the viewport are drawn (thumbnails, A4). The library
// (without post renders and canvas documents, V-08) comes a page at a time as the grid scrolls;
// the search and the kind filter ask the server. "Müzik" is the music library Reels pick their
// beds from (music-library.tsx; dropped audio files go there while it is open).
import type { Asset } from "@studio/contract";
import { useMemo, useRef, useState } from "react";
import { Button, cn, SearchField, SegmentedControl } from "../../components/ui/controls.tsx";
import { IconClose, IconImage, IconSparkles, IconUpload } from "../../components/ui/icons.tsx";
import { useContextMenu } from "../../components/ui/menu.tsx";
import { describeError } from "../../lib/api.ts";
import { useDebounced } from "../../lib/use-debounced.ts";
import { PageHeader, PaneMessage } from "../pane-ui.tsx";
import { usePanelBrand } from "../panel-brand.ts";
import { useAssetDelete } from "./asset-delete.tsx";
import { ImageGeneratorSheet } from "./image-generator.tsx";
import {
  useLibraryAssets,
  useLoadMoreOnScroll,
  useSimilarAssets,
  useTrashedAssets,
  useUploadAssets,
} from "./media-data.ts";
import {
  filterAssets,
  MEDIA_FILTERS,
  type MediaFilter,
  tileDetail,
  topTags,
  UPLOAD_ACCEPT,
} from "./media-model.ts";
import { MediaTile, mediaMenu, TagChips, useMediaLightbox } from "./media-views.tsx";
import { useUploadTracks } from "./music-data.ts";
import { MusicLibrary } from "./music-library.tsx";
import { VirtualGrid } from "./virtual-grid.tsx";

/** Height under a tile: the figure's gap and the two caption lines. */
const TILE_CAPTION = 6 + 34;
const TILE_TRASHED_CAPTION = TILE_CAPTION + 34;

type MediaTab = MediaFilter | "music" | "trashed";

export default function MediaPage() {
  const { brandId, brand } = usePanelBrand();
  if (!brandId) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <PageHeader title="Medya" />
        <div className="px-8">
          <PaneMessage
            icon={<IconImage size={18} />}
            text="Medya için kenar çubuğunun altındaki menüden bir marka seç."
          />
        </div>
      </div>
    );
  }
  return <MediaPageBody key={brandId} brandId={brandId} brandName={brand?.name ?? ""} />;
}

function MediaPageBody({ brandId, brandName }: { brandId: string; brandName: string }) {
  const { upload, uploading } = useUploadAssets(brandId);
  const musicUploads = useUploadTracks(brandId);
  const [musicGlobal, setMusicGlobal] = useState(false);
  const [filter, setFilter] = useState<MediaTab>("all");
  const isTrashed = filter === "trashed";
  const isMusic = filter === "music";
  const trashed = useTrashedAssets(brandId, isTrashed);
  const [query, setQuery] = useState("");
  // The library is searched on the server (debounced while typing); the trash, small, here.
  const serverQuery = useDebounced(query);
  const assets = useLibraryAssets(brandId, {
    filter: isTrashed || isMusic ? "all" : filter,
    query: serverQuery,
    enabled: !isTrashed && !isMusic,
  });
  const [generator, setGenerator] = useState(false);
  const [dropping, setDropping] = useState(false);
  const fileInput = useRef<HTMLInputElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const menu = useContextMenu();
  const deletion = useAssetDelete(brandId);
  // "Benzerleri": the grid shows the pictures closest to this one (N12).
  const [similarTo, setSimilarTo] = useState<Asset | null>(null);
  const similar = useSimilarAssets(similarTo?.id ?? null);
  const all = assets.assets;
  const trashedAll = trashed.data ?? [];
  const tags = useMemo(() => topTags(all), [all]);
  const filtered = useMemo(
    () => (isTrashed ? filterAssets(trashedAll, query, "all") : all),
    [all, trashedAll, query, isTrashed],
  );
  const shown = useMemo(
    () => (!isTrashed && similarTo ? (similar.data?.items ?? []).map((i) => i.asset) : filtered),
    [isTrashed, similarTo, similar.data, filtered],
  );
  const lightbox = useMediaLightbox(shown);
  const activeError = isTrashed ? trashed.error : assets.error;
  const activeLoading = isTrashed
    ? trashed.isLoading
    : assets.isLoading || (Boolean(similarTo) && similar.isLoading);
  // The next page loads as the grid nears its end (not while showing the trash or "Benzerleri").
  useLoadMoreOnScroll(
    scrollRef,
    isTrashed || isMusic || similarTo ? () => undefined : assets.loadMore,
    `${assets.data?.pages.length ?? 0}:${all.length}:${filter}:${serverQuery}`,
  );
  const count = `${all.length}${assets.hasMore ? "+" : ""}`;
  const showSimilar = (asset: Asset) => {
    setSimilarTo(asset);
    scrollRef.current?.scrollTo({ top: 0 });
  };

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: drop files anywhere on the page to upload
    <div
      className={cn(
        "relative flex min-h-0 flex-1 flex-col",
        dropping && "shadow-[inset_0_0_0_2px_var(--accent-default)]",
      )}
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        setDropping(true);
      }}
      onDragLeave={(event) => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
        setDropping(false);
      }}
      onDrop={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        setDropping(false);
        if (isMusic) void musicUploads.upload([...event.dataTransfer.files], musicGlobal);
        else void upload([...event.dataTransfer.files]);
      }}
    >
      <PageHeader
        title="Medya"
        subtitle={
          brandName
            ? isMusic
              ? `${brandName} · müzik kütüphanesi`
              : `${brandName} · ${count} dosya${uploading ? ` · ${uploading} yükleniyor…` : ""}`
            : undefined
        }
        actions={
          isMusic ? undefined : (
            <>
              <Button
                icon={<IconUpload size={14} strokeWidth={1.75} />}
                onClick={() => fileInput.current?.click()}
              >
                Yükle
              </Button>
              <Button
                variant="primary"
                icon={<IconSparkles size={14} strokeWidth={1.75} />}
                onClick={() => setGenerator(true)}
              >
                AI ile görsel üret
              </Button>
              <input
                ref={fileInput}
                type="file"
                multiple
                hidden
                accept={UPLOAD_ACCEPT}
                onChange={(event) => {
                  void upload([...(event.target.files ?? [])]);
                  event.target.value = "";
                }}
              />
            </>
          )
        }
      >
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <SegmentedControl<MediaTab>
            label="Tür"
            value={filter}
            onChange={(next) => {
              setSimilarTo(null);
              setFilter(next);
            }}
            options={[
              ...MEDIA_FILTERS.map((f) => ({
                value: f.id as MediaTab,
                label: f.id === filter ? `${f.label} ${count}` : f.label,
              })),
              { value: "music", label: "Müzik" },
              {
                value: "trashed",
                label: trashed.data ? `Silinenler ${trashedAll.length}` : "Silinenler",
              },
            ]}
          />
          {!isMusic && (
            <SearchField
              className="w-[260px]"
              placeholder="Medyada ara (etiket, yazı, renk)"
              aria-label="Medyada ara"
              value={query}
              onChange={(event) => {
                setSimilarTo(null);
                setQuery(event.target.value);
              }}
            />
          )}
        </div>
        {!isTrashed &&
          !isMusic &&
          (similarTo ? (
            <div className="mt-3 flex items-center gap-2 text-footnote text-fg-2">
              <span className="min-w-0 truncate">
                “{similarTo.originalFilename ?? "Adsız"}” görseline benzeyenler
              </span>
              <Button
                size="sm"
                variant="secondary"
                icon={<IconClose size={12} strokeWidth={1.75} />}
                onClick={() => setSimilarTo(null)}
              >
                Temizle
              </Button>
            </div>
          ) : (
            tags.length > 0 && (
              <div className="mt-3">
                <TagChips tags={tags} query={query} onQuery={setQuery} />
              </div>
            )
          ))}
      </PageHeader>
      <div ref={scrollRef} className="scroll-area min-h-0 flex-1 px-8 pb-10">
        {isMusic ? (
          <MusicLibrary
            brandId={brandId}
            uploads={musicUploads}
            global={musicGlobal}
            onGlobal={setMusicGlobal}
          />
        ) : activeError ? (
          <p className="text-body text-danger">{describeError(activeError)}</p>
        ) : activeLoading ? (
          <p className="text-body text-fg-3">Yükleniyor…</p>
        ) : !isTrashed && similarTo && similar.error ? (
          <p className="text-body text-danger">{describeError(similar.error)}</p>
        ) : shown.length === 0 ? (
          <p className="text-body text-fg-3">
            {isTrashed
              ? trashedAll.length === 0
                ? "Silinenler boş."
                : "Bu filtreyle eşleşen silinen dosya yok."
              : similarTo
                ? (similar.data?.note ?? "Benzer görsel bulunamadı.")
                : assets.hasMore
                  ? "Yükleniyor…"
                  : filter === "all" && !serverQuery.trim()
                    ? "Henüz dosya yok. Yükle ya da dosyaları buraya bırak."
                    : "Bu filtreyle eşleşen dosya yok."}
          </p>
        ) : (
          <VirtualGrid
            items={shown}
            scrollRef={scrollRef}
            label={isTrashed ? "Silinen dosyalar" : "Dosyalar"}
            minColumn={150}
            columnGap={12}
            rowGap={16}
            aspect={1}
            extra={isTrashed ? TILE_TRASHED_CAPTION : TILE_CAPTION}
            keyOf={(asset) => asset.id}
            render={(asset) => (
              <figure className="m-0 flex min-w-0 flex-col gap-1.5">
                <MediaTile
                  asset={asset}
                  radius={10}
                  className={isTrashed ? "opacity-75" : undefined}
                  tileRef={lightbox.register(asset.id)}
                  onOpen={(tile) => lightbox.open(asset, tile)}
                  onContextMenu={(event) =>
                    menu.open(
                      event,
                      isTrashed
                        ? [
                            {
                              id: "restore",
                              label: "Geri yükle",
                              onSelect: () => void deletion.restore(asset),
                            },
                            { type: "separator" },
                            {
                              id: "purge",
                              label: "Kalıcı sil",
                              danger: true,
                              onSelect: () => deletion.askPurge(asset),
                            },
                          ]
                        : mediaMenu(
                            asset,
                            () => lightbox.open(asset),
                            () => void deletion.remove(asset),
                            () => showSimilar(asset),
                          ),
                    )
                  }
                />
                <figcaption className="h-[34px] min-w-0 px-0.5">
                  <div
                    className="truncate text-footnote text-fg"
                    title={asset.originalFilename ?? undefined}
                  >
                    {asset.originalFilename ?? "Adsız"}
                  </div>
                  <div className="truncate text-caption text-fg-3">{tileDetail(asset)}</div>
                </figcaption>
                {isTrashed && (
                  <div className="flex items-center gap-1.5 px-0.5">
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => void deletion.restore(asset)}
                    >
                      Geri yükle
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="text-danger"
                      onClick={() => deletion.askPurge(asset)}
                    >
                      Kalıcı sil
                    </Button>
                  </div>
                )}
              </figure>
            )}
          />
        )}
        {!isTrashed && !similarTo && assets.isFetchingNextPage && (
          <p className="mt-4 text-footnote text-fg-3">Yükleniyor…</p>
        )}
      </div>
      <ImageGeneratorSheet open={generator} onClose={() => setGenerator(false)} brandId={brandId} />
      {menu.element}
      {deletion.dialog}
    </div>
  );
}
