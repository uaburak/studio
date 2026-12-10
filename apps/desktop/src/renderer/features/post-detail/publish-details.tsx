// "Yayın ayrıntıları" (N13): first comment, alternative texts (filled from the slides, editable),
// location, collaborators, people tags (a click on the picture sets the spot), the Reels cover and
// "Akışta da göster". Only the fields the post's platforms take are shown. Saving does not revoke
// the approval; a publishing or published post shows them read only.

import {
  type Content,
  type KnownLocation,
  PUBLISH_DETAIL_LIMITS,
  type PublishDetails,
  readReelVersionInfo,
  type Slide,
} from "@studio/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  cn,
  IconButton,
  SegmentedControl,
  Switch,
  TagPill,
  TextField,
} from "../../components/ui/controls.tsx";
import {
  IconChevronDown,
  IconChevronRight,
  IconClose,
  IconMinus,
  IconPlus,
} from "../../components/ui/icons.tsx";
import { Select } from "../../components/ui/select.tsx";
import { assetUrl, describeError, useApi } from "../../lib/api.ts";
import { thumbUrl } from "../../lib/thumbnail.ts";
import { useAppStore } from "../../state/app-store.ts";
import { storeContent } from "../posts/data.ts";
import { isLocked } from "./editor.ts";
import {
  anyField,
  autoAltTexts,
  commentUsage,
  detailFields,
  detailsPayload,
  detailsSummary,
  editAltText,
  issueLines,
  normalizeUsername,
  parseUsernames,
  publishKinds,
  sameDetails,
  secondsLabel,
  tagPosition,
  tagsHavePositions,
} from "./publish-details-model.ts";

const FIELD =
  "selectable w-full resize-none rounded-[10px] bg-field px-3 py-2 text-body text-fg outline-none shadow-[inset_0_0_0_1px_var(--border-hairline)] placeholder:text-fg-3 disabled:opacity-60";

const LOCATION_NOTE =
  "Instagram'da konum bir Facebook sayfasıdır. Bütün yerleri aramak Meta'nın ek iznini istiyor; bu yüzden yer, Facebook sayfasının kimliğiyle (sayfanın Hakkında bölümündeki rakamlar) eklenir.";

export const publishDetailKeys = {
  locations: (brandId: string) => ["publish-details", "locations", brandId] as const,
  images: (brandId: string) => ["publish-details", "images", brandId] as const,
};

function Label({ children, hint }: { children: React.ReactNode; hint?: React.ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-2">
      <span className="text-footnote font-medium text-fg-2">{children}</span>
      {hint && <span className="text-footnote text-fg-3">{hint}</span>}
    </div>
  );
}

/** The publish details' unsaved state, for the edit panel's one save bar. */
export type DetailsBinding = {
  dirty: boolean;
  saving: boolean;
  /** A problem that keeps it from being saved (shown in the section). */
  blocking: boolean;
  save(): Promise<boolean>;
  revert(): void;
};

/** The edit panel's Açıklama tab: no card, each field a panel section that opens on demand. */
const FlatContext = createContext(false);

/**
 * One field of the details. In a card: a label over it. In the panel (flat): a section as the
 * Design panel's (title, + to open), open from the start only when it holds something.
 */
function Field({
  title,
  hint,
  filled,
  children,
}: {
  title: string;
  hint?: React.ReactNode;
  filled: boolean;
  children: React.ReactNode;
}) {
  const flat = useContext(FlatContext);
  const [open, setOpen] = useState(filled);
  useEffect(() => {
    if (filled) setOpen(true);
  }, [filled]);
  if (!flat)
    return (
      <div className="flex flex-col gap-1.5">
        <Label hint={hint}>{title}</Label>
        {children}
      </div>
    );
  return (
    <section aria-label={title} className="border-b border-hairline">
      <div className="flex h-10 items-center gap-2 pr-2 pl-4">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
          className={cn(
            "min-w-0 flex-1 truncate text-left text-footnote font-semibold",
            open ? "text-fg" : "text-fg-2 hover:text-fg",
          )}
        >
          {title}
        </button>
        {open && hint && <span className="shrink-0 text-footnote text-fg-3">{hint}</span>}
        <IconButton
          icon={open ? <IconMinus size={14} /> : <IconPlus size={14} />}
          label={open ? `${title} bölümünü kapat` : `${title} bölümünü aç`}
          size={24}
          tooltip={false}
          onClick={() => setOpen((o) => !o)}
        />
      </div>
      {open && <div className="flex flex-col gap-1.5 px-4 pb-3">{children}</div>}
    </section>
  );
}

function SlideThumb({
  slide,
  index,
  width = 56,
  selected,
  onClick,
}: {
  slide: Slide;
  index: number;
  width?: number;
  selected?: boolean;
  onClick?: () => void;
}) {
  const ratio = slide.width && slide.height ? slide.height / slide.width : 1.25;
  const body = slide.renderedAssetId ? (
    <img
      src={thumbUrl(slide.renderedAssetId, width)}
      alt=""
      draggable={false}
      className="size-full object-cover"
    />
  ) : (
    <span className="flex size-full items-center justify-center text-footnote text-fg-3">
      {index + 1}
    </span>
  );
  const className = cn(
    "shrink-0 overflow-hidden rounded-[6px] bg-control shadow-[inset_0_0_0_1px_var(--border-hairline)]",
    selected && "outline outline-2 outline-accent",
  );
  return onClick ? (
    <button
      type="button"
      aria-label={`${index + 1}. kare`}
      aria-pressed={selected}
      className={className}
      style={{ width, height: Math.round(width * ratio) }}
      onClick={onClick}
    >
      {body}
    </button>
  ) : (
    <span className={className} style={{ width, height: Math.round(width * ratio) }}>
      {body}
    </span>
  );
}

export function PublishDetailsSection({
  content,
  slides,
  onSaved,
  collapsible = false,
  defaultOpen = true,
  flat = false,
  bind,
}: {
  content: Content;
  /** The current version's slides (alternative texts, people tags, the Reels duration). */
  slides: readonly Slide[];
  onSaved?: (content: Content) => void;
  /** Starts folded with a one-line summary (the schedule sheet). */
  collapsible?: boolean;
  defaultOpen?: boolean;
  /** The edit panel's Açıklama tab: no card and no title, each field its own panel section. */
  flat?: boolean;
  /**
   * Flat only: the panel saves the details with its own one bar (Vazgeç / Kaydet, with the caption):
   * given, the section draws no save row of its own and reports its state here instead.
   */
  bind?: (state: DetailsBinding | null) => void;
}) {
  const api = useApi();
  const queryClient = useQueryClient();
  const showToast = useAppStore((s) => s.showToast);
  const slideCount = Math.max(slides.length, 1);
  const kinds = useMemo(() => publishKinds(content, slideCount), [content, slideCount]);
  const fields = useMemo(() => detailFields(kinds), [kinds]);
  const locked = isLocked(content);
  const stored = content.publishDetails ?? null;
  const storedKey = JSON.stringify(stored ?? {});
  const fill = (d: PublishDetails) =>
    fields.altText && !locked && slides.length ? autoAltTexts(d, slides) : d;
  const [draft, setDraft] = useState<PublishDetails>(() => fill(stored ?? {}));
  const [open, setOpen] = useState(!collapsible || defaultOpen);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // In the edit panel, alternative texts filled from the slides alone are not an edit: its save bar
  // waits for a change (they are saved with it). The card says "Kaydedilmedi" for them.
  const baseline = useMemo(
    () => (flat ? fill(stored ?? {}) : stored),
    [flat, storedKey, slides, fields.altText, locked],
  );
  const dirty = !sameDetails(draft, baseline);

  // The stored details changed elsewhere (chat, the other view): start from them again.
  const lastStored = useRef(storedKey);
  useEffect(() => {
    if (lastStored.current === storedKey) return;
    lastStored.current = storedKey;
    setDraft(fill(stored ?? {}));
  }, [storedKey]);
  // Slides arrive (or change): fill the alternative texts nobody wrote.
  const slidesKey = slides.map((s) => s.html.length).join(",");
  useEffect(() => {
    if (!fields.altText || locked || slides.length === 0) return;
    setDraft((d) => autoAltTexts(d, slides));
  }, [slidesKey, fields.altText, locked]);

  if (!anyField(fields)) return null;

  const update = (patch: Partial<PublishDetails>) => setDraft((d) => ({ ...d, ...patch }));
  const save = async (): Promise<boolean> => {
    setSaving(true);
    setError(null);
    try {
      const fresh = await api.contents.setPublishDetails(content.id, detailsPayload(draft));
      storeContent(queryClient, fresh);
      lastStored.current = JSON.stringify(fresh.publishDetails ?? {});
      setDraft(fresh.publishDetails ?? {});
      onSaved?.(fresh);
      showToast({ message: "Yayın ayrıntıları kaydedildi." });
      return true;
    } catch (e) {
      setError(describeError(e));
      return false;
    } finally {
      setSaving(false);
    }
  };
  const issues = issueLines(
    draft,
    kinds,
    slideCount,
    content.type === "reel" && slides[0] ? readReelVersionInfo(slides[0].html).durationMs : null,
  );
  const blocking = issues.some((i) => i.tone === "danger");

  const header = (
    <div className="flex items-center gap-2">
      {collapsible ? (
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
        >
          {open ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
          <span className="text-body font-medium text-fg">Yayın ayrıntıları</span>
          {!open && (
            <span className="min-w-0 truncate text-footnote text-fg-3">
              {detailsSummary(stored, fields)}
            </span>
          )}
        </button>
      ) : (
        <h3 className="min-w-0 flex-1 text-body font-medium text-fg">Yayın ayrıntıları</h3>
      )}
      {dirty && !locked && <TagPill tone="warning">Kaydedilmedi</TagPill>}
    </div>
  );

  const fieldList = (
    <>
      {fields.firstComment && (
        <FirstComment
          value={draft.firstComment ?? ""}
          kinds={kinds}
          disabled={locked}
          onChange={(firstComment) => update({ firstComment })}
        />
      )}
      {fields.altText && slides.length > 0 && (
        <AltTexts draft={draft} slides={slides} disabled={locked} onChange={setDraft} />
      )}
      {fields.location && (
        <LocationField
          brandId={content.brandId}
          value={draft.location ?? null}
          disabled={locked}
          onChange={(location) => update({ location })}
        />
      )}
      {fields.collaborators && (
        <Collaborators
          value={draft.collaborators ?? []}
          disabled={locked}
          onChange={(collaborators) => update({ collaborators })}
        />
      )}
      {fields.userTags && (
        <PeopleTags
          tags={draft.userTags ?? []}
          slides={slides}
          positions={tagsHavePositions(kinds)}
          disabled={locked}
          onChange={(userTags) => update({ userTags })}
        />
      )}
      {fields.reelCover && (
        <ReelCoverField
          brandId={content.brandId}
          value={draft.reelCover ?? null}
          durationMs={slides[0] ? readReelVersionInfo(slides[0].html).durationMs : null}
          disabled={locked}
          onChange={(reelCover) => update({ reelCover })}
        />
      )}
    </>
  );
  const lockedNote = locked && (
    <p className={cn("text-footnote text-fg-2", flat && "border-b border-hairline px-4 py-3")}>
      Post yayınlandı ya da yayınlanıyor; yayın ayrıntıları artık değiştirilemez.
    </p>
  );
  const shareToFeed = fields.shareToFeed && (
    <div
      className={cn(
        "flex items-center gap-2",
        flat && "h-10 justify-between border-b border-hairline px-4",
      )}
      title="Reels profil ızgarasında da görünür."
    >
      {flat && <span className="text-footnote font-semibold text-fg">Akışta da göster</span>}
      <Switch
        label="Akışta da göster"
        checked={draft.shareToFeed !== false}
        disabled={locked}
        onChange={(on) => update({ shareToFeed: on })}
      />
      {!flat && (
        <>
          <span className="text-body text-fg">Akışta da göster</span>
          <span className="text-footnote text-fg-3">Reels profil ızgarasında da görünür.</span>
        </>
      )}
    </div>
  );
  const notes = (
    <>
      {issues.length > 0 && (
        <ul className={cn("flex flex-col gap-0.5", flat && "px-4 pt-3")}>
          {issues.map((i) => (
            <li
              key={i.text}
              className={cn("text-footnote", i.tone === "danger" ? "text-danger" : "text-fg-2")}
            >
              {i.tone === "danger" ? "✕" : "!"} {i.text}
            </li>
          ))}
        </ul>
      )}
      {error && (
        <p role="alert" className={cn("selectable text-footnote text-danger", flat && "px-4 pt-3")}>
          {error}
        </p>
      )}
    </>
  );
  const revert = () => {
    setDraft(stored ?? {});
    setError(null);
  };

  // The panel's one save bar: the latest save / revert, and whether there is anything to save.
  const actions = useRef({ save, revert });
  actions.current = { save, revert };
  const pending = dirty && !locked;
  useEffect(() => {
    if (!bind) return;
    bind({
      dirty: pending,
      saving,
      blocking,
      save: () => actions.current.save(),
      revert: () => actions.current.revert(),
    });
  }, [bind, pending, saving, blocking]);
  useEffect(() => (bind ? () => bind(null) : undefined), [bind]);

  const saveRow = (
    <div className="flex items-center justify-end gap-2 px-4 py-3">
      <span className="mr-auto text-footnote text-fg-3">Ayrıntılar kaydedilmedi</span>
      <Button size="sm" variant="ghost" disabled={saving} onClick={revert}>
        Geri al
      </Button>
      <Button size="sm" variant="primary" disabled={saving || blocking} onClick={() => void save()}>
        {saving ? "Kaydediliyor…" : "Kaydet"}
      </Button>
    </div>
  );

  if (flat)
    return (
      <FlatContext.Provider value={true}>
        <section
          aria-label="Yayın ayrıntıları"
          className="flex flex-col [&_textarea]:rounded-[14px] [&_textarea]:shadow-none"
        >
          {lockedNote}
          {fieldList}
          {shareToFeed}
          {notes}
          {dirty && !locked && !bind && saveRow}
        </section>
      </FlatContext.Provider>
    );

  return (
    <section
      aria-label="Yayın ayrıntıları"
      className="flex flex-col gap-3 rounded-[12px] p-3.5 shadow-[inset_0_0_0_1px_var(--border-hairline)]"
    >
      {header}
      {open && (
        <>
          {lockedNote}
          {fieldList}
          {shareToFeed}
          {notes}
          {!locked && (
            <div className="flex items-center justify-end gap-2">
              <span className="mr-auto text-footnote text-fg-3">Onayı değiştirmez.</span>
              <Button size="sm" variant="secondary" disabled={!dirty || saving} onClick={revert}>
                Geri al
              </Button>
              <Button
                size="sm"
                variant="primary"
                disabled={!dirty || saving || blocking}
                onClick={() => void save()}
              >
                {saving ? "Kaydediliyor…" : "Kaydet"}
              </Button>
            </div>
          )}
        </>
      )}
    </section>
  );
}

// --- fields -----------------------------------------------------------------------------------

function FirstComment({
  value,
  kinds,
  disabled,
  onChange,
}: {
  value: string;
  kinds: ReturnType<typeof publishKinds>;
  disabled: boolean;
  onChange(value: string): void;
}) {
  const usage = commentUsage(value, kinds);
  return (
    <Field
      title="İlk yorum"
      filled={value.length > 0}
      hint={<span className={usage.over ? "text-danger" : undefined}>{usage.label}</span>}
    >
      <textarea
        aria-label="İlk yorum"
        className={FIELD}
        rows={2}
        placeholder="Yayından hemen sonra postun altına yazılır (ör. etiketler)"
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
      />
    </Field>
  );
}

function AltTexts({
  draft,
  slides,
  disabled,
  onChange,
}: {
  draft: PublishDetails;
  slides: readonly Slide[];
  disabled: boolean;
  onChange(d: PublishDetails): void;
}) {
  const flat = useContext(FlatContext);
  return (
    <Field
      title="Alternatif metin"
      // Texts filled from the slides are there without anyone asking: only a written one opens it.
      filled={slides.some((_, i) => !!draft.altTexts?.[i] && draft.altTextSources?.[i] !== "auto")}
      hint={
        !disabled && (
          <button
            type="button"
            className="text-accent-text hover:underline"
            onClick={() => onChange(autoAltTexts(draft, slides, { force: true }))}
          >
            {flat ? "Yeniden doldur" : "Karelerden yeniden doldur"}
          </button>
        )
      }
    >
      {slides.map((slide, i) => {
        const text = draft.altTexts?.[i] ?? "";
        const auto = draft.altTextSources?.[i] === "auto";
        return (
          <div key={i} className="flex items-start gap-2">
            <SlideThumb slide={slide} index={i} width={40} />
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <textarea
                aria-label={`${i + 1}. karenin alternatif metni`}
                className={FIELD}
                rows={2}
                maxLength={PUBLISH_DETAIL_LIMITS.altText}
                placeholder="Görselde ne var? Kısaca anlat."
                value={text}
                disabled={disabled}
                onChange={(e) => onChange(editAltText(draft, i, e.target.value))}
              />
              {auto && text && !flat && (
                <span className="text-footnote text-fg-3">
                  Karedeki yazıdan dolduruldu; düzenleyebilirsin.
                </span>
              )}
            </div>
          </div>
        );
      })}
    </Field>
  );
}

function LocationField({
  brandId,
  value,
  disabled,
  onChange,
}: {
  brandId: string;
  value: PublishDetails["location"] | null;
  disabled: boolean;
  onChange(location: PublishDetails["location"] | null): void;
}) {
  const api = useApi();
  const queryClient = useQueryClient();
  const known = useQuery({
    queryKey: publishDetailKeys.locations(brandId),
    queryFn: async (): Promise<KnownLocation[]> => (await api.publishLocations.list(brandId)).items,
    staleTime: 60_000,
  });
  const [adding, setAdding] = useState(false);
  const [id, setId] = useState("");
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const list = known.data ?? [];
  const options =
    value && !list.some((l) => l.id === value.id)
      ? [{ ...value, source: "used" as const, lastUsedAt: null }, ...list]
      : list;
  const add = async () => {
    const cleanId = id.replace(/\D/g, "");
    if (!cleanId || !name.trim()) {
      setError("Sayfa kimliği (rakam) ve ad gerekli.");
      return;
    }
    try {
      const res = await api.publishLocations.add(brandId, { id: cleanId, name: name.trim() });
      queryClient.setQueryData(publishDetailKeys.locations(brandId), res.items);
      onChange({ id: cleanId, name: name.trim() });
      setAdding(false);
      setId("");
      setName("");
      setError(null);
    } catch (e) {
      setError(describeError(e));
    }
  };
  return (
    <Field title="Konum" filled={!!value}>
      <div className="flex items-center gap-2">
        <Select
          label="Konum"
          className="flex-1"
          value={value?.id ?? ""}
          disabled={disabled}
          onChange={(id) => {
            const picked = options.find((l) => l.id === id);
            onChange(picked ? { id: picked.id, name: picked.name } : null);
          }}
          options={[
            { value: "", label: "Konum yok" },
            ...options.map((l) => ({
              value: l.id,
              label: `${l.name}${l.source === "page" ? " (markanın sayfası)" : ""}`,
            })),
          ]}
        />
        {!disabled && !adding && (
          <Button size="sm" variant="secondary" onClick={() => setAdding(true)}>
            Elle ekle
          </Button>
        )}
      </div>
      {adding && (
        <div className="flex flex-col gap-1.5 rounded-[10px] bg-control/40 p-2">
          <p className="text-footnote text-fg-2">{LOCATION_NOTE}</p>
          <div className="flex items-center gap-2">
            <TextField
              aria-label="Facebook sayfa kimliği"
              placeholder="Sayfa kimliği"
              inputMode="numeric"
              className="w-[140px]"
              value={id}
              onChange={(e) => setId(e.target.value)}
            />
            <TextField
              aria-label="Konum adı"
              placeholder="Ad (ör. Konya Ovası)"
              className="min-w-0 flex-1"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          {error && <span className="text-footnote text-danger">{error}</span>}
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={() => setAdding(false)}>
              Vazgeç
            </Button>
            <Button size="sm" variant="primary" onClick={() => void add()}>
              Ekle
            </Button>
          </div>
        </div>
      )}
    </Field>
  );
}

function Collaborators({
  value,
  disabled,
  onChange,
}: {
  value: string[];
  disabled: boolean;
  onChange(list: string[]): void;
}) {
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const max = PUBLISH_DETAIL_LIMITS.collaborators;
  const add = () => {
    const { usernames, invalid } = parseUsernames(text);
    const next = [...new Set([...value, ...usernames])];
    if (invalid.length) setError(`Geçersiz kullanıcı adı: ${invalid.join(", ")}`);
    else if (next.length > max) setError(`En fazla ${max} ortak hesap eklenebilir.`);
    else setError(null);
    onChange(next.slice(0, max));
    if (!invalid.length) setText("");
  };
  return (
    <Field title="Ortak paylaşım" filled={value.length > 0} hint={`${value.length}/${max}`}>
      {value.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {value.map((u) => (
            <span
              key={u}
              className="inline-flex items-center gap-1 rounded-full bg-control px-2 py-0.5 text-footnote text-fg"
            >
              @{u}
              {!disabled && (
                <IconButton
                  icon={<IconClose size={10} />}
                  label={`@${u} kaldır`}
                  size={24}
                  tooltip={false}
                  onClick={() => onChange(value.filter((x) => x !== u))}
                />
              )}
            </span>
          ))}
        </div>
      )}
      {!disabled && value.length < max && (
        <div className="flex items-center gap-2">
          <TextField
            aria-label="Ortak hesap"
            placeholder="@kullaniciadi"
            className="min-w-0 flex-1"
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                add();
              }
            }}
          />
          <Button size="sm" variant="secondary" disabled={!text.trim()} onClick={add}>
            Ekle
          </Button>
        </div>
      )}
      {error && <span className="text-footnote text-danger">{error}</span>}
      <span className="text-footnote text-fg-3">
        Davet edilen hesap kabul ederse post onun profilinde de görünür.
      </span>
    </Field>
  );
}

function PeopleTags({
  tags,
  slides,
  positions,
  disabled,
  onChange,
}: {
  tags: NonNullable<PublishDetails["userTags"]>;
  slides: readonly Slide[];
  positions: boolean;
  disabled: boolean;
  onChange(tags: NonNullable<PublishDetails["userTags"]>): void;
}) {
  const [slide, setSlide] = useState(0);
  const [spot, setSpot] = useState<{ x: number; y: number } | null>(null);
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const current = slides[slide] ?? null;
  const add = () => {
    const username = normalizeUsername(name);
    if (!username) {
      setError("Geçerli bir Instagram kullanıcı adı yazın.");
      return;
    }
    if (positions && !spot) {
      setError("Önce görselde kişinin yerine tıklayın.");
      return;
    }
    const at = positions ? slide : 0;
    const onSlide = tags.filter((t) => t.slide === at);
    if (onSlide.length >= PUBLISH_DETAIL_LIMITS.userTagsPerSlide) {
      setError(
        `Bir görselde en fazla ${PUBLISH_DETAIL_LIMITS.userTagsPerSlide} kişi etiketlenebilir.`,
      );
      return;
    }
    const tag = { slide: at, username, x: spot?.x ?? 0.5, y: spot?.y ?? 0.5 };
    onChange([...tags.filter((t) => !(t.slide === at && t.username === username)), tag]);
    setName("");
    setSpot(null);
    setError(null);
  };
  const shown = positions ? tags.filter((t) => t.slide === slide) : tags;
  return (
    <Field
      title="Kişi etiketleri"
      filled={tags.length > 0}
      hint={positions ? "Görselde kişinin yerine tıklayın" : "Reels'te yalnızca kullanıcı adı"}
    >
      {positions && slides.length > 1 && (
        <div className="flex gap-1.5 overflow-x-auto pb-1">
          {slides.map((s, i) => (
            <SlideThumb
              key={i}
              slide={s}
              index={i}
              width={36}
              selected={i === slide}
              onClick={() => {
                setSlide(i);
                setSpot(null);
              }}
            />
          ))}
        </div>
      )}
      {positions && current && (
        <div className="relative self-start">
          <button
            type="button"
            aria-label={`${slide + 1}. karede etiket yeri seç`}
            disabled={disabled}
            className="block overflow-hidden rounded-[8px] bg-control"
            style={{
              width: 200,
              height: Math.round(200 * ((current.height || 1350) / (current.width || 1080))),
            }}
            onClick={(e) => {
              const rect = e.currentTarget.getBoundingClientRect();
              setSpot(tagPosition(rect, e.clientX, e.clientY));
            }}
          >
            {current.renderedAssetId && (
              <img
                src={assetUrl(current.renderedAssetId)}
                alt=""
                draggable={false}
                className="size-full object-cover"
              />
            )}
          </button>
          {[
            ...shown.map((t) => ({ key: t.username, x: t.x, y: t.y, label: `@${t.username}` })),
            ...(spot ? [{ key: "_new", x: spot.x, y: spot.y, label: "Yeni" }] : []),
          ].map((m) => (
            <span
              key={m.key}
              className={cn(
                "pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 rounded-full px-1.5 text-[10px] leading-4 text-white",
                m.key === "_new" ? "bg-accent" : "bg-black/70",
              )}
              style={{ left: `${m.x * 100}%`, top: `${m.y * 100}%` }}
            >
              {m.label}
            </span>
          ))}
        </div>
      )}
      {!disabled && (
        <div className="flex items-center gap-2">
          <TextField
            aria-label="Etiketlenecek kişi"
            placeholder="@kullaniciadi"
            className="min-w-0 flex-1"
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                add();
              }
            }}
          />
          <Button size="sm" variant="secondary" disabled={!name.trim()} onClick={add}>
            Etiketle
          </Button>
        </div>
      )}
      {error && <span className="text-footnote text-danger">{error}</span>}
      {tags.length > 0 && (
        <ul className="flex flex-col gap-0.5">
          {tags.map((t) => (
            <li key={`${t.slide}:${t.username}`} className="flex items-center gap-2 text-body">
              <span className="min-w-0 flex-1 truncate text-fg">
                @{t.username}
                <span className="text-fg-3">{positions ? ` · ${t.slide + 1}. kare` : ""}</span>
              </span>
              {!disabled && (
                <IconButton
                  icon={<IconClose size={11} />}
                  label={`@${t.username} etiketini kaldır`}
                  size={24}
                  tooltip={false}
                  onClick={() =>
                    onChange(
                      tags.filter((x) => !(x.slide === t.slide && x.username === t.username)),
                    )
                  }
                />
              )}
            </li>
          ))}
        </ul>
      )}
    </Field>
  );
}

type CoverMode = "none" | "frame" | "image";

function ReelCoverField({
  brandId,
  value,
  durationMs,
  disabled,
  onChange,
}: {
  brandId: string;
  value: PublishDetails["reelCover"] | null;
  durationMs: number | null;
  disabled: boolean;
  onChange(cover: PublishDetails["reelCover"] | null): void;
}) {
  const api = useApi();
  const [pickImage, setPickImage] = useState(value?.kind === "image");
  const mode: CoverMode = value ? value.kind : pickImage ? "image" : "none";
  const images = useQuery({
    queryKey: publishDetailKeys.images(brandId),
    queryFn: async () => (await api.assets.list({ brandId, kind: "image", limit: 40 })).items,
    enabled: mode === "image" && !disabled,
    staleTime: 30_000,
  });
  const max = durationMs ?? 90_000;
  return (
    <Field title="Reels kapağı" filled={!!value}>
      <SegmentedControl<CoverMode>
        className="self-start"
        label="Reels kapağı"
        value={mode}
        onChange={(m) => {
          if (disabled) return;
          setPickImage(m === "image");
          if (m === "frame")
            onChange({ kind: "frame", offsetMs: value?.kind === "frame" ? value.offsetMs : 500 });
          else if (m === "none" || value?.kind === "frame") onChange(null);
        }}
        options={[
          { value: "none", label: "Varsayılan" },
          { value: "frame", label: "Videodan kare" },
          { value: "image", label: "Görsel" },
        ]}
      />
      {value?.kind === "frame" && (
        <div className="flex items-center gap-2">
          <input
            type="range"
            aria-label="Kapak karesi"
            min={0}
            max={max}
            step={100}
            disabled={disabled}
            value={Math.min(value.offsetMs, max)}
            onChange={(e) => onChange({ kind: "frame", offsetMs: Number(e.target.value) })}
            className="min-w-0 flex-1"
          />
          <span className="w-14 text-right text-footnote text-fg-2 tabular-nums">
            {secondsLabel(value.offsetMs)}
          </span>
        </div>
      )}
      {mode === "image" && (
        <>
          <div className="grid grid-cols-6 gap-1.5">
            {(images.data ?? []).map((a) => (
              <button
                key={a.id}
                type="button"
                aria-label={a.originalFilename ?? "Görsel"}
                aria-pressed={value?.kind === "image" && value.assetId === a.id}
                disabled={disabled}
                className={cn(
                  "aspect-[9/16] overflow-hidden rounded-[6px] bg-control",
                  value?.kind === "image" &&
                    value.assetId === a.id &&
                    "outline outline-2 outline-accent",
                )}
                onClick={() => onChange({ kind: "image", assetId: a.id })}
              >
                <img src={thumbUrl(a.id, 60)} alt="" className="size-full object-cover" />
              </button>
            ))}
          </div>
          {images.data?.length === 0 && (
            <span className="text-footnote text-fg-3">Markanın medyasında görsel yok.</span>
          )}
          <span className="text-footnote text-fg-3">
            Kapak görseli bulut yayıncıyla gönderilir; Mac'ten yayında videonun karesi kullanılır.
          </span>
        </>
      )}
    </Field>
  );
}
