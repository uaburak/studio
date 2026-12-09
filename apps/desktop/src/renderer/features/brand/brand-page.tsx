// A brand's page (opened from Markalar), in six sections that each answer one question:
// Genel (who the brand is: profile picture, name, language, engine, budget, archive), Kimlik (how
// it looks: logo files, colours, fonts, and the spacing / radius values under "Gelişmiş"), Ses ve
// kurallar (how it speaks: notes, voice, design rules, skills, checks), İçerik (what it learns
// from and reuses: sample posts, series, templates, special days), Ürünler, and Erişim (connected
// accounts and users). The brand kit is saved as you go; the profile (colours, voice, rules) is a
// versioned draft that is approved, edited from Kimlik and Ses ve kurallar with one shared editor.
// The section is part of the route, so back / forward step through sections too.
import type {
  Brand,
  BrandKitLogoBackground,
  BrandProfile,
  GenerationEngine,
} from "@studio/contract";
import {
  DEFAULT_SERIES_CONSISTENCY,
  MAX_IMAGE_STYLE_PRESET_LENGTH,
  MAX_KIT_LOGOS,
  MAX_KIT_SAMPLES,
  MIN_KIT_SAMPLES,
  type SeriesConsistency,
} from "@studio/contract";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  cn,
  IconButton,
  SegmentedControl,
  Spinner,
  TextField,
} from "../../components/ui/controls.tsx";
import { ConfirmDialog } from "../../components/ui/dialog.tsx";
import { FontPicker } from "../../components/ui/font-picker.tsx";
import {
  IconClose,
  IconPlus,
  IconSparkles,
  IconUpload,
  PlatformIcon,
} from "../../components/ui/icons.tsx";
import { ZoomableImage } from "../../components/ui/zoomable-image.tsx";
import { assetUrl, describeError } from "../../lib/api.ts";
import { isKitFamilyName } from "../../lib/fonts.ts";
import { percentText } from "../../lib/format.ts";
import { type BrandTab, useAppStore } from "../../state/app-store.ts";
import { useAccounts, useBrands } from "../../state/studio.tsx";
import type { Access } from "../access/access.ts";
import { useAccess } from "../access/use-access.tsx";
import { ChecksSettingsSection } from "../checks/checks-settings.tsx";
import { useBrandAssets } from "../media/media-data.ts";
import { PageHeader } from "../pane-ui.tsx";
import { openSettings } from "../settings/store.ts";
import { ToolRequired } from "../tools/tools.tsx";
import {
  cardProfile,
  useAnalysisJob,
  useBrandActions,
  useBrandKit,
  useBrandProfiles,
  useWorkerOnline,
} from "./brand-data.ts";
import {
  analysisBlocker,
  brandCard,
  brandFontFamily,
  familyGuess,
  fileTypeLabel,
  fontsForFamily,
  type KitDraft,
  kitDraft,
  kitProblem,
  type LogoGroup,
  type LogoRow,
  logoRows,
  logosFromRows,
  looksLikeNegativeLogo,
  nextLogoName,
  PLATFORM_NAME,
  setToken,
  type TokenRow,
  tokenRows,
  withFontFamily,
} from "./brand-model.ts";
import { BrandMark, EngineSelect, LanguageSelect } from "./brand-views.tsx";
import { claimDetailSlot, InDetailSlot } from "./detail-slot.tsx";
import { ProductsTab } from "./products-tab.tsx";
import { SeriesTab } from "./series-tab.tsx";
import { SkillsSection } from "./skills-section.tsx";
import { SpecialDaysSection } from "./special-days-section.tsx";
import { TemplatesTab } from "./templates-tab.tsx";
import { canSeeUsersTab } from "./users-data.ts";
import { BrandCapSection, UsersTab } from "./users-tab.tsx";

export const BRAND_TAB_OPTIONS: { value: BrandTab; label: string }[] = [
  { value: "general", label: "Genel" },
  { value: "identity", label: "Kimlik" },
  { value: "voice", label: "Ses ve kurallar" },
  { value: "content", label: "İçerik" },
  { value: "products", label: "Ürünler" },
  { value: "access", label: "Erişim" },
];

/** The sections this account sees (all of them; Erişim hides its users list by permission). */
export function brandTabOptions(_access: Access): { value: BrandTab; label: string }[] {
  return BRAND_TAB_OPTIONS;
}

const TEXT_AREA =
  "selectable w-full resize-y rounded-[12px] bg-field px-3 py-2 text-body text-fg shadow-[inset_0_0_0_1px_var(--border-hairline)] outline-none read-only:text-fg-2";

export default function BrandPage({ brandId, tab }: { brandId: string; tab: BrandTab }) {
  const brands = useBrands();
  const brand = (brands.data ?? []).find((b) => b.id === brandId);
  if (!brand) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <PageHeader title="Marka profili" />
        <p className="px-8 text-body text-fg-3">
          {brands.isLoading ? "Yükleniyor…" : "Marka bulunamadı."}
        </p>
      </div>
    );
  }
  return <BrandPageBody key={brand.id} brand={brand} tab={tab} />;
}

function BrandPageBody({ brand, tab: asked }: { brand: Brand; tab: BrandTab }) {
  const navigate = useAppStore((s) => s.navigate);
  const access = useAccess();
  const options = brandTabOptions(access);
  const tab: BrandTab = options.some((o) => o.value === asked) ? asked : "general";
  const setTab = (next: BrandTab) => navigate({ kind: "brand", id: brand.id, tab: next });
  const kit = useBrandKit(brand.id);
  const profiles = useBrandProfiles(brand.id);
  const accounts = useAccounts();
  // One editor for the profile: Kimlik and Ses ve kurallar edit the same draft, and an unsaved
  // edit survives switching between them.
  const editor = useProfileEditor(brand, profiles.data ?? []);
  const card = brandCard({
    brand,
    kit: kit.data,
    profile: cardProfile(profiles.data),
    accounts: accounts.data ?? [],
  });
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader
        title={
          <span className="flex items-center gap-3">
            <BrandMark
              name={card.name}
              initials={card.initials}
              logoAssetId={card.logoAssetId}
              avatarAssetId={card.avatarAssetId}
              color={card.swatches[0]?.hex ?? null}
              size={36}
            />
            <span className="truncate">{brand.name}</span>
            {brand.status === "archived" && (
              <span className="rounded-full bg-control px-2 text-footnote font-normal text-fg-2">
                Arşivde
              </span>
            )}
          </span>
        }
        subtitle={`${card.subtitle} · ${card.profileLine}`}
        actions={<AnalyzeButton brand={brand} />}
      >
        <div className="mt-4">
          <SegmentedControl<BrandTab>
            label="Bölüm"
            value={tab}
            onChange={setTab}
            options={options}
          />
        </div>
      </PageHeader>
      <div className="scroll-area min-h-0 flex-1 px-8 pb-12">
        <div className="w-full min-w-0">
          {tab === "general" && <GeneralTab brand={brand} />}
          {tab === "identity" && <IdentityTab brand={brand} editor={editor} />}
          {tab === "voice" && <VoiceTab brand={brand} editor={editor} />}
          {tab === "content" && <ContentTab brand={brand} />}
          {tab === "products" && <ProductsTab brand={brand} />}
          {tab === "access" && (
            <AccessTab brand={brand} lines={card.platforms} users={canSeeUsersTab(access)} />
          )}
        </div>
      </div>
    </div>
  );
}

// --- analysis -----------------------------------------------------------------------------------------

function AnalyzeButton({ brand }: { brand: Brand }) {
  const kit = useBrandKit(brand.id);
  const actions = useBrandActions();
  const analysis = useAnalysisJob(brand.id);
  const workerOnline = useWorkerOnline();
  const showToast = useAppStore((s) => s.showToast);
  const [starting, setStarting] = useState(false);
  const blocker = analysisBlocker({ brand, kit: kit.data, workerOnline });
  if (analysis) {
    return (
      <span className="flex items-center gap-2 text-body text-fg-2" role="status">
        <Spinner size={13} />
        {analysis.progressMessage ?? "Marka analiz ediliyor…"}
        {analysis.progress !== undefined && (
          <span className="text-fg-3 tabular-nums">{percentText(analysis.progress * 100)}</span>
        )}
      </span>
    );
  }
  return (
    <Button
      variant="primary"
      icon={<IconSparkles size={14} strokeWidth={1.75} />}
      title={blocker ?? undefined}
      disabled={starting}
      onClick={async () => {
        if (blocker) {
          showToast({
            message: blocker,
            action: {
              label: "Örnek post ekle",
              run: () =>
                useAppStore.getState().navigate({ kind: "brand", id: brand.id, tab: "content" }),
            },
          });
          return;
        }
        setStarting(true);
        try {
          await actions.analyze(brand.id);
          showToast({ message: "Marka analizi başladı; bitince taslak profil hazır olur." });
        } catch (error) {
          showToast({ message: describeError(error), tone: "danger" });
        } finally {
          setStarting(false);
        }
      }}
    >
      AI ile analiz et
    </Button>
  );
}

// --- Genel ---------------------------------------------------------------------------------------------

function Row({
  label,
  detail,
  children,
}: {
  label: string;
  detail?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex min-h-[60px] items-center gap-6 border-b border-hairline py-3">
      <div className="min-w-0 flex-1">
        <div className="text-body-lg text-fg">{label}</div>
        {detail && <div className="text-body text-fg-2">{detail}</div>}
      </div>
      <div className="flex shrink-0 items-center gap-2">{children}</div>
    </div>
  );
}

function GeneralTab({ brand }: { brand: Brand }) {
  const actions = useBrandActions();
  const showToast = useAppStore((s) => s.showToast);
  const [name, setName] = useState(brand.name);
  const [slug, setSlug] = useState(brand.slug);
  const [language, setLanguage] = useState(brand.defaultLanguage);
  const [confirmArchive, setConfirmArchive] = useState(false);
  const savedEngine = brand.defaultEngine ?? null;
  const savedStyle = brand.imageStylePreset ?? "";
  const savedSeries = brand.seriesConsistency ?? DEFAULT_SERIES_CONSISTENCY;
  const [engine, setEngine] = useState<GenerationEngine | null>(savedEngine);
  const [style, setStyle] = useState(savedStyle);
  const [series, setSeries] = useState<SeriesConsistency>(savedSeries);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const changed =
    name.trim() !== brand.name ||
    slug.trim() !== brand.slug ||
    language !== brand.defaultLanguage ||
    engine !== savedEngine ||
    style.trim() !== savedStyle ||
    series !== savedSeries;
  const save = async (input: Parameters<typeof actions.update>[1], message: string) => {
    setBusy(true);
    setError(null);
    try {
      await actions.update(brand.id, input);
      showToast({ message });
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-col">
      <AvatarRow brand={brand} />
      <Row label="Marka adı" detail="Sohbetlerde ve kartlarda görünen ad.">
        <TextField className="w-[240px]" value={name} onChange={(e) => setName(e.target.value)} />
      </Row>
      <Row label="Kısa ad" detail="Küçük harf, rakam ve tire (mtm-agro).">
        <TextField className="w-[240px]" value={slug} onChange={(e) => setSlug(e.target.value)} />
      </Row>
      <Row label="İçerik dili" detail="Postlar bu dilde yazılır.">
        <LanguageSelect className="w-[240px]" value={language} onChange={setLanguage} />
      </Row>
      <Row
        label="Varsayılan üretim motoru"
        detail="Post üretirken ajan bu motoru sormadan kullanır. “Sor” seçiliyse her seferinde sorar ve Wecra'yı önerir; motor seçilmezse Wecra kullanılır (Reels: HTML)."
      >
        <EngineSelect className="w-[240px]" value={engine} onChange={setEngine} />
      </Row>
      {engine === "code" && <ToolRequired id="python" className="border-b border-hairline py-2" />}
      <Row
        label="Görsel stili"
        detail="Üretilen görsellere eklenecek stil. Boş bırakılabilir; ürünün kendisi değişmez."
      >
        <TextField
          aria-label="Görsel stili"
          className="w-[240px]"
          placeholder="vintage, retro, minimal…"
          maxLength={MAX_IMAGE_STYLE_PRESET_LENGTH}
          value={style}
          onChange={(e) => setStyle(e.target.value)}
        />
      </Row>
      <Row
        label="Seri tutarlılığı"
        detail="Sıkı: yeni postlar markanın onaylı, planlı ve yayımlanmış postlarının ızgarasını, yazı ölçeğini, logo yerini ve renk kullanımını korur; yalnızca içerik ve düzen kalıbı değişir. Esnek: renk ve yazı tipleri korunur, düzen serbest kalır."
      >
        <select
          aria-label="Seri tutarlılığı"
          value={series}
          onChange={(e) => setSeries(e.target.value === "loose" ? "loose" : "strict")}
          className="no-drag h-7 w-[240px] rounded-full bg-field px-3 text-body text-fg shadow-[inset_0_0_0_1px_var(--border-hairline)] outline-none hover:bg-control"
        >
          <option value="strict">Sıkı (önerilen)</option>
          <option value="loose">Esnek</option>
        </select>
      </Row>
      <BrandCapSection brandId={brand.id} />
      <div className="flex items-center gap-3 pt-4">
        <Button
          variant="primary"
          disabled={!changed || busy || !name.trim()}
          onClick={() =>
            void save(
              {
                ...(name.trim() !== brand.name ? { name: name.trim() } : {}),
                ...(slug.trim() !== brand.slug ? { slug: slug.trim() } : {}),
                ...(language !== brand.defaultLanguage ? { defaultLanguage: language } : {}),
                ...(engine !== savedEngine ? { defaultEngine: engine } : {}),
                ...(style.trim() !== savedStyle ? { imageStylePreset: style.trim() } : {}),
                ...(series !== savedSeries ? { seriesConsistency: series } : {}),
              },
              "Marka kaydedildi.",
            )
          }
        >
          Kaydet
        </Button>
        {error && <span className="text-body text-danger">{error}</span>}
      </div>
      <div className="mt-8 border-t border-hairline pt-4">
        <Row
          label={brand.status === "archived" ? "Arşivden çıkar" : "Arşivle"}
          detail={
            brand.status === "archived"
              ? "Marka yeniden listelerde görünür."
              : "Marka silinmez; listelerden kalkar, sonra geri getirilebilir."
          }
        >
          <Button
            variant={brand.status === "archived" ? "secondary" : "danger"}
            disabled={busy}
            onClick={() => {
              if (brand.status === "archived") {
                void save({ status: "active" }, "Marka arşivden çıkarıldı.");
              } else {
                setConfirmArchive(true);
              }
            }}
          >
            {brand.status === "archived" ? "Arşivden çıkar" : "Arşivle"}
          </Button>
        </Row>
      </div>
      <ConfirmDialog
        open={confirmArchive}
        title={`“${brand.name}” arşivlensin mi?`}
        message="Marka silinmez; aktif marka listelerinden kaldırılır ve istendiğinde yeniden arşivden çıkarılabilir."
        confirmLabel="Arşivle"
        destructive
        busy={busy}
        onClose={() => {
          if (!busy) setConfirmArchive(false);
        }}
        onConfirm={() => {
          setConfirmArchive(false);
          void save({ status: "archived" }, "Marka arşivlendi.");
        }}
      />
    </div>
  );
}

/** The brand's profile picture: a round image shown wherever the brand appears. */
function AvatarRow({ brand }: { brand: Brand }) {
  const kit = useBrandKit(brand.id);
  const actions = useBrandActions();
  const showToast = useAppStore((s) => s.showToast);
  const input = useRef<HTMLInputElement | null>(null);
  const [busy, setBusy] = useState(false);
  const avatar = kit.data?.avatarAssetId ?? null;
  const set = async (work: () => Promise<string | null>, message: string) => {
    if (!kit.data) return;
    setBusy(true);
    try {
      const avatarAssetId = await work();
      await actions.putKit(brand.id, { ...kitDraft(kit.data), avatarAssetId });
      showToast({ message });
    } catch (error) {
      showToast({ message: describeError(error), tone: "danger" });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Row
      label="Profil resmi"
      detail="Markanın yuvarlak resmi; panoda, marka listesinde ve sohbetlerde görünür. Yoksa logo, o da yoksa baş harf kullanılır."
    >
      <span className="flex size-[64px] shrink-0 items-center justify-center overflow-hidden rounded-full bg-control shadow-[inset_0_0_0_1px_var(--border-hairline)]">
        {avatar ? (
          <img src={assetUrl(avatar)} alt="Profil resmi" className="size-full object-cover" />
        ) : (
          <span aria-hidden="true" className="text-heading font-semibold text-fg-2">
            {brand.name.trim().charAt(0).toLocaleUpperCase("tr-TR") || "?"}
          </span>
        )}
      </span>
      <Button
        icon={busy ? <Spinner size={12} /> : <IconUpload size={12} strokeWidth={2} />}
        disabled={busy || !kit.data}
        onClick={() => input.current?.click()}
      >
        {avatar ? "Değiştir" : "Resim yükle"}
      </Button>
      {avatar && (
        <Button
          disabled={busy}
          onClick={() => void set(async () => null, "Profil resmi kaldırıldı.")}
        >
          Kaldır
        </Button>
      )}
      <input
        ref={input}
        type="file"
        hidden
        accept="image/png,image/jpeg,image/webp"
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (!file) return;
          void set(
            async () => (await actions.upload(brand.id, file, "image")).id,
            "Profil resmi kaydedildi.",
          );
        }}
      />
    </Row>
  );
}

// --- the brand kit, saved as you go ------------------------------------------------------------------

type SaveState = "idle" | "saving" | "saved" | { error: string };

/**
 * The kit as a draft that saves itself a short pause after the last change (and when its section
 * is left). Each section that edits the kit (Kimlik, Ses ve kurallar, İçerik) holds one; only one
 * is on screen at a time, and each starts from what the last one saved.
 */
function useKitDraft(brand: Brand, tab: BrandTab) {
  const kit = useBrandKit(brand.id);
  const actions = useBrandActions();
  const assets = useBrandAssets(brand.id);
  const [draft, setDraft] = useState<KitDraft | null>(null);
  const [dirty, setDirty] = useState(0);
  const [save, setSave] = useState<SaveState>("idle");
  const [uploads, setUploads] = useState(0);
  const draftRef = useRef<KitDraft | null>(null);
  draftRef.current = draft;

  useEffect(() => {
    if (kit.data && draft === null) setDraft(kitDraft(kit.data));
  }, [kit.data, draft]);

  const problem = draft ? kitProblem(draft) : null;
  const putKit = useRef(actions.putKit);
  putKit.current = actions.putKit;
  const brandId = brand.id;

  const pending = useRef(false);
  useEffect(() => {
    if (dirty === 0 || problem) return;
    pending.current = true;
    const timer = setTimeout(async () => {
      const current = draftRef.current;
      if (!current) return;
      pending.current = false;
      setSave("saving");
      try {
        await putKit.current(brandId, current);
        setSave("saved");
      } catch (error) {
        setSave({ error: describeError(error) });
      }
    }, 800);
    return () => clearTimeout(timer);
  }, [dirty, problem, brandId]);
  // Leaving the section (or the page) right after an edit still saves it; the section is gone by
  // then, so a failure is said in a toast (with the way back).
  useEffect(
    () => () => {
      const current = draftRef.current;
      if (pending.current && current && !kitProblem(current)) {
        pending.current = false;
        void putKit.current(brandId, current).catch((error: unknown) =>
          useAppStore.getState().showToast({
            message: `Son değişiklik kaydedilemedi: ${describeError(error)}`,
            tone: "danger",
            action: {
              label: "Geri dön",
              run: () => useAppStore.getState().navigate({ kind: "brand", id: brandId, tab }),
            },
          }),
        );
      }
    },
    [brandId, tab],
  );

  const change = (update: (d: KitDraft) => KitDraft) => {
    setDraft((d) => (d ? update(d) : d));
    setDirty((n) => n + 1);
  };

  const uploadFiles = async (files: File[], kind: "logo" | "font" | "image") => {
    setUploads((n) => n + files.length);
    for (const file of files) {
      try {
        const asset = await actions.upload(brand.id, file, kind);
        change((d) => {
          if (kind === "logo") {
            const background: BrandKitLogoBackground = looksLikeNegativeLogo(file.name)
              ? "dark"
              : "any";
            return { ...d, logos: [...d.logos, { assetId: asset.id, background }] };
          }
          if (kind === "font") {
            return {
              ...d,
              fonts: [
                ...d.fonts,
                {
                  source: "file",
                  assetId: asset.id,
                  family: familyGuess(file.name),
                  role: "any",
                  styles: [],
                  licenseNote: "",
                },
              ],
            };
          }
          return { ...d, samples: [...d.samples, { assetId: asset.id }].slice(0, MAX_KIT_SAMPLES) };
        });
      } catch (error) {
        setSave({ error: `${file.name}: ${describeError(error)}` });
      } finally {
        setUploads((n) => n - 1);
      }
    }
  };

  /** One file into the brand's media (null: it failed, said in the status line). */
  const uploadAsset = async (file: File, kind: "logo" | "font" | "image") => {
    setUploads((n) => n + 1);
    try {
      return await actions.upload(brand.id, file, kind);
    } catch (error) {
      setSave({ error: `${file.name}: ${describeError(error)}` });
      return null;
    } finally {
      setUploads((n) => n - 1);
    }
  };

  const failed = problem !== null || typeof save === "object";
  const status =
    problem ??
    (uploads > 0
      ? `${uploads} dosya yükleniyor…`
      : save === "saving"
        ? "Kaydediliyor…"
        : save === "saved"
          ? "Kaydedildi"
          : typeof save === "object"
            ? save.error
            : null);

  return {
    draft,
    change,
    uploadFiles,
    uploadAsset,
    status,
    failed,
    loadError: kit.error,
    asset: (id: string) => assets.data?.find((a) => a.id === id) ?? null,
  };
}

type KitState = ReturnType<typeof useKitDraft>;

function KitLoading({ kit }: { kit: KitState }) {
  return (
    <p className="pt-2 text-body text-fg-3">
      {kit.loadError ? describeError(kit.loadError) : "Yükleniyor…"}
    </p>
  );
}

/** "Kaydediliyor…" / "Kaydedildi" / what is wrong, above a section that saves as you go. */
function KitStatus({ kit }: { kit: KitState }) {
  if (!kit.status) return null;
  return (
    <p className={cn("text-footnote", kit.failed ? "text-danger" : "text-fg-3")} role="status">
      {kit.status}
    </p>
  );
}

function KitSection({
  title,
  detail,
  action,
  children,
}: {
  title: string;
  detail?: string;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className="flex flex-col gap-3">
      <div className="flex items-end gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="text-heading font-semibold text-fg">{title}</h2>
          {detail && <p className="text-body text-fg-2">{detail}</p>}
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return <p className="text-body text-fg-3">{children}</p>;
}

function RemoveButton({ label, onClick }: { label: string; onClick(): void }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className="absolute top-1.5 right-1.5 flex size-6 items-center justify-center rounded-full bg-black/55 text-white hover:bg-black/70"
    >
      <IconClose size={12} strokeWidth={2} />
    </button>
  );
}

function UploadButton({
  label,
  accept,
  onFiles,
}: {
  label: string;
  accept: string;
  onFiles(files: File[]): void;
}) {
  const input = useRef<HTMLInputElement | null>(null);
  return (
    <>
      <Button
        size="sm"
        icon={<IconUpload size={12} strokeWidth={2} />}
        onClick={() => input.current?.click()}
      >
        {label}
      </Button>
      <input
        ref={input}
        type="file"
        multiple
        hidden
        accept={accept}
        onChange={(event) => {
          onFiles([...(event.target.files ?? [])]);
          event.target.value = "";
        }}
      />
    </>
  );
}

// --- the profile, a versioned draft ------------------------------------------------------------------

function useProfileEditor(brand: Brand, profiles: BrandProfile[]) {
  const actions = useBrandActions();
  const showToast = useAppStore((s) => s.showToast);
  const initial = cardProfile(profiles);
  const [version, setVersion] = useState<number | null>(null);
  const selected = profiles.find((p) => p.version === version) ?? initial;
  const [tokens, setTokens] = useState<Record<string, unknown>>(selected?.tokens ?? {});
  const [voice, setVoice] = useState(selected?.voice ?? "");
  const [rules, setRules] = useState(selected?.designRules ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // A different version (or a fresh copy from the server) resets the editor.
  const selectedKey = selected ? `${selected.version}:${selected.updatedAt}` : "";
  useEffect(() => {
    setTokens(selected?.tokens ?? {});
    setVoice(selected?.voice ?? "");
    setRules(selected?.designRules ?? "");
    setError(null);
  }, [selectedKey]);

  const rows = useMemo(() => tokenRows(tokens), [tokens]);
  const isDraft = selected?.status === "draft";
  const dirty =
    !!selected &&
    isDraft &&
    (JSON.stringify(tokens) !== JSON.stringify(selected.tokens) ||
      voice !== selected.voice ||
      rules !== selected.designRules);

  const run = async (work: () => Promise<unknown>, message: string) => {
    setBusy(true);
    setError(null);
    try {
      await work();
      showToast({ message });
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  const saveDraft = async () => {
    if (!selected) return;
    await actions.profiles.update(brand.id, selected.version, {
      tokens,
      voice,
      designRules: rules,
    });
  };

  return {
    profiles,
    selected,
    isDraft,
    dirty,
    busy,
    error,
    rows,
    voice,
    rules,
    setVoice,
    setRules,
    setVersion,
    /** null when accepted, else the Turkish reason. */
    setTokenValue: (row: TokenRow, value: string): string | null => {
      const next = setToken(tokens, row, value);
      if (!next.ok) return next.reason;
      setTokens(next.tokens);
      return null;
    },
    createEmpty: () =>
      run(async () => {
        const created = await actions.profiles.create(brand.id, {});
        setVersion(created.version);
      }, "Boş taslak açıldı."),
    save: () => run(saveDraft, "Taslak kaydedildi."),
    approve: () =>
      run(
        async () => {
          if (!selected) return;
          if (dirty) await saveDraft();
          await actions.profiles.approve(brand.id, selected.version);
        },
        `v${selected?.version ?? ""} onaylandı; postlar artık bu profille üretilir.`,
      ),
    makeCurrent: () =>
      run(
        async () => {
          if (selected) await actions.profiles.approve(brand.id, selected.version);
        },
        `v${selected?.version ?? ""} yeniden güncel.`,
      ),
    /**
     * One family for headings and text. A draft is saved with it; an approved profile gets a new
     * version that is approved right away (the posts use it from then on). No profile: nothing to
     * do here (the kit's font is used).
     */
    setFontFamily: async (family: string) => {
      if (!selected) return;
      const next = withFontFamily(tokens, family);
      if (isDraft) {
        setTokens(next);
        await run(
          () =>
            actions.profiles.update(brand.id, selected.version, {
              tokens: next,
              voice,
              designRules: rules,
            }),
          "Yazı tipi kaydedildi.",
        );
        return;
      }
      await run(async () => {
        const created = await actions.profiles.create(brand.id, {
          tokens: withFontFamily(selected.tokens, family),
          voice: selected.voice,
          designRules: selected.designRules,
        });
        await actions.profiles.approve(brand.id, created.version);
        setVersion(created.version);
      }, "Yazı tipi kaydedildi.");
    },
    /** A draft copy of the selected (approved) version, to edit. */
    edit: () =>
      run(async () => {
        if (!selected) return;
        const created = await actions.profiles.create(brand.id, {
          tokens: selected.tokens,
          voice: selected.voice,
          designRules: selected.designRules,
        });
        setVersion(created.version);
      }, "Düzenleme taslağı açıldı; bitince Onayla."),
  };
}

type ProfileEditor = ReturnType<typeof useProfileEditor>;

/**
 * Where the profile stands and what to do next, in one line: no profile yet, an approved one
 * ("Düzenle" opens a draft copy), or a draft ("Kaydet" / "Onayla").
 */
function ProfileBar({ editor }: { editor: ProfileEditor }) {
  const { selected, profiles, isDraft, dirty, busy } = editor;
  if (!selected) {
    return (
      <div className="flex flex-wrap items-center gap-3 rounded-[12px] bg-field px-4 py-3 shadow-[inset_0_0_0_1px_var(--border-hairline)]">
        <p className="min-w-0 flex-1 text-body text-fg-2">
          Bu markanın profili henüz yok. İçerik bölümüne örnek postlar ekleyip “AI ile analiz et”
          ile çıkarabilir ya da boş bir taslakla kendin doldurabilirsin.
        </p>
        <Button disabled={busy} onClick={() => void editor.createEmpty()}>
          Boş taslak oluştur
        </Button>
        {editor.error && <p className="w-full text-body text-danger">{editor.error}</p>}
      </div>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-[12px] bg-field px-4 py-3 shadow-[inset_0_0_0_1px_var(--border-hairline)]">
      {profiles.length > 1 ? (
        <select
          aria-label="Profil sürümü"
          value={selected.version}
          onChange={(e) => editor.setVersion(Number(e.target.value))}
          className="h-7 rounded-full bg-control px-3 text-body text-fg outline-none"
        >
          {profiles.map((p) => (
            <option key={p.version} value={p.version}>
              v{p.version} · {p.status === "approved" ? "Onaylı" : "Taslak"}
              {p.isCurrent ? " · güncel" : ""}
            </option>
          ))}
        </select>
      ) : (
        <span className="text-body font-semibold text-fg">
          v{selected.version} · {isDraft ? "Taslak" : "Onaylı"}
        </span>
      )}
      <span className="min-w-0 flex-1 text-body text-fg-2">
        {isDraft
          ? "Taslak: düzenle, sonra onayla. Onaylayınca postlar bu profille üretilir."
          : selected.isCurrent
            ? "Postlar bu profille üretiliyor. Değiştirmek için Düzenle."
            : "Eski bir onaylı sürüm."}
      </span>
      {isDraft ? (
        <>
          <Button disabled={!dirty || busy} onClick={() => void editor.save()}>
            Taslağı kaydet
          </Button>
          <Button variant="primary" disabled={busy} onClick={() => void editor.approve()}>
            Onayla
          </Button>
        </>
      ) : (
        <>
          {!selected.isCurrent && (
            <Button disabled={busy} onClick={() => void editor.makeCurrent()}>
              Güncel yap
            </Button>
          )}
          <Button variant="primary" disabled={busy} onClick={() => void editor.edit()}>
            Düzenle
          </Button>
        </>
      )}
      {editor.error && (
        <p className="w-full text-body text-danger" role="alert">
          {editor.error}
        </p>
      )}
    </div>
  );
}

// --- Kimlik ------------------------------------------------------------------------------------------------

function IdentityTab({ brand, editor }: { brand: Brand; editor: ProfileEditor }) {
  const kit = useKitDraft(brand, "identity");
  const { draft, change } = kit;
  if (!draft) return <KitLoading kit={kit} />;
  const family = brandFontFamily(editor.rows, draft.fonts);
  return (
    <div className="flex flex-col gap-8 pt-1">
      <KitStatus kit={kit} />
      <LogosEditor brand={brand} kit={kit} draft={draft} />
      <KitSection title="Yazı tipi">
        <Row
          label="Font ailesi"
          detail="Postlardaki başlık ve metinler bu yazı tipiyle yazılır. Mac'te yüklü yazı tiplerinden seçilir."
        >
          {editor.busy && <Spinner size={13} />}
          <FontPicker
            label="Font ailesi"
            className="w-[240px]"
            placeholder="Sistem fontu"
            value={family ? { family } : null}
            pinned={family ? [family] : []}
            disabledReason={(name) =>
              isKitFamilyName(name)
                ? null
                : "Bu ad kullanılamaz (yalnızca harf, rakam, boşluk, tire)."
            }
            onChange={(choice) => {
              if (family && choice.family.toLowerCase() === family.toLowerCase()) return;
              change((d) => ({ ...d, fonts: fontsForFamily(d.fonts, choice.family) }));
              void editor.setFontFamily(choice.family);
            }}
          />
        </Row>
        {editor.error && (
          <p className="text-body text-danger" role="alert">
            {editor.error}
          </p>
        )}
      </KitSection>
    </div>
  );
}

/** A logo row waiting for its first file (the kit only stores files). */
interface PendingLogo {
  id: number;
  group: LogoGroup;
  name: string;
}

/**
 * Logos as rows: a name and two places, the version for light backgrounds and the one for dark
 * backgrounds. "Marka logoları" are the brand's own (the first is the main one); "Diğer logolar"
 * are partners, sub-brands, certificates.
 */
function LogosEditor({ brand, kit, draft }: { brand: Brand; kit: KitState; draft: KitDraft }) {
  const [pending, setPending] = useState<PendingLogo[]>([]);
  const nextId = useRef(1);
  const fileName = (id: string) => kit.asset(id)?.originalFilename ?? "";
  const rows = logoRows(draft.logos, brand.name, fileName);
  const write = (next: LogoRow[]) => kit.change((d) => ({ ...d, logos: logosFromRows(next) }));
  const full = draft.logos.length >= MAX_KIT_LOGOS;

  const setFile = async (
    target: { row: LogoRow } | { pending: PendingLogo },
    slot: "light" | "dark",
    file: File,
  ) => {
    const asset = await kit.uploadAsset(file, "logo");
    if (!asset) return;
    const logo = { assetId: asset.id, background: slot } as const;
    if ("row" in target) {
      write(rows.map((r) => (r.key === target.row.key ? { ...r, [slot]: logo } : r)));
      return;
    }
    const made: LogoRow = {
      key: asset.id,
      name: target.pending.name.trim() || nextLogoName(rows, brand.name),
      group: target.pending.group,
      light: slot === "light" ? logo : null,
      dark: slot === "dark" ? logo : null,
    };
    setPending((list) => list.filter((p) => p.id !== target.pending.id));
    write([...rows, made]);
  };

  const section = (group: LogoGroup, title: string, detail: string, base: string) => {
    const mine = rows.filter((r) => r.group === group);
    const waiting = pending.filter((p) => p.group === group);
    return (
      <KitSection
        title={title}
        detail={detail}
        action={
          <Button
            size="sm"
            icon={<IconPlus size={12} strokeWidth={2} />}
            disabled={full}
            title={full ? `En çok ${MAX_KIT_LOGOS} logo dosyası eklenebilir.` : undefined}
            onClick={() =>
              setPending((list) => [
                ...list,
                { id: nextId.current++, group, name: nextLogoName([...rows, ...list], base) },
              ])
            }
          >
            Logo ekle
          </Button>
        }
      >
        {mine.length === 0 && waiting.length === 0 ? (
          <Empty>Logo yok.</Empty>
        ) : (
          <ul className="flex flex-col">
            {mine.map((row) => (
              <li
                key={row.key}
                className="flex flex-wrap items-center gap-3 border-b border-hairline py-2"
              >
                <TextField
                  aria-label="Logo adı"
                  className="w-[220px]"
                  value={row.name}
                  onChange={(e) =>
                    write(rows.map((r) => (r.key === row.key ? { ...r, name: e.target.value } : r)))
                  }
                />
                <div className="flex-1" />
                {(["light", "dark"] as const).map((slot) => (
                  <LogoSlot
                    key={slot}
                    slot={slot}
                    logo={row[slot]}
                    fileType={
                      row[slot]
                        ? fileTypeLabel(
                            kit.asset(row[slot].assetId)?.mimeType,
                            fileName(row[slot].assetId),
                          )
                        : null
                    }
                    disabled={full}
                    onFile={(file) => void setFile({ row }, slot, file)}
                    onRemove={() =>
                      write(
                        rows.flatMap((r) => {
                          if (r.key !== row.key) return [r];
                          const next = { ...r, [slot]: null };
                          return next.light || next.dark ? [next] : [];
                        }),
                      )
                    }
                  />
                ))}
                <IconButton
                  icon={<IconClose size={14} strokeWidth={1.75} />}
                  label="Logoyu kaldır"
                  onClick={() => write(rows.filter((r) => r.key !== row.key))}
                />
              </li>
            ))}
            {waiting.map((item) => (
              <li
                key={`pending-${item.id}`}
                className="flex flex-wrap items-center gap-3 border-b border-hairline py-2"
              >
                <TextField
                  aria-label="Logo adı"
                  className="w-[220px]"
                  value={item.name}
                  onChange={(e) =>
                    setPending((list) =>
                      list.map((p) => (p.id === item.id ? { ...p, name: e.target.value } : p)),
                    )
                  }
                />
                <div className="flex-1" />
                {(["light", "dark"] as const).map((slot) => (
                  <LogoSlot
                    key={slot}
                    slot={slot}
                    logo={null}
                    fileType={null}
                    disabled={full}
                    onFile={(file) => void setFile({ pending: item }, slot, file)}
                    onRemove={() => undefined}
                  />
                ))}
                <IconButton
                  icon={<IconClose size={14} strokeWidth={1.75} />}
                  label="Satırı kaldır"
                  onClick={() => setPending((list) => list.filter((p) => p.id !== item.id))}
                />
              </li>
            ))}
          </ul>
        )}
      </KitSection>
    );
  };

  return (
    <>
      {section(
        "brand",
        "Marka logoları",
        "Markanın kendi logosu. Her logonun iki yeri var: açık zeminde kullanılan (koyu renkli) ve koyu zeminde kullanılan (açık renkli) dosya. İlk sıradaki ana logodur. SVG, PNG, JPG ya da WebP.",
        brand.name,
      )}
      {section(
        "other",
        "Diğer logolar",
        "Postlarda yer alan başka logolar: iş ortakları, alt markalar, sertifikalar.",
        "Logo",
      )}
    </>
  );
}

/** One version of a logo on the background it is made for: the file, or a place to add it. */
function LogoSlot({
  slot,
  logo,
  fileType,
  disabled,
  onFile,
  onRemove,
}: {
  slot: "light" | "dark";
  logo: { assetId: string } | null;
  fileType: string | null;
  disabled: boolean;
  onFile(file: File): void;
  onRemove(): void;
}) {
  const input = useRef<HTMLInputElement | null>(null);
  const title = slot === "dark" ? "Koyu zemin" : "Açık zemin";
  return (
    <div className="flex w-[92px] flex-col" title={fileType ? `${title} · ${fileType}` : title}>
      <div
        // Each place shows the ground its version is for: white, black. The viewer has none.
        className={cn(
          "group/slot relative flex h-[34px] items-center justify-center overflow-hidden rounded-[8px] shadow-[inset_0_0_0_1px_var(--border-hairline)]",
          slot === "light" ? "bg-white" : "bg-black",
        )}
      >
        {logo ? (
          <>
            <ZoomableImage
              image={{ assetId: logo.assetId }}
              label={`${title} logosunu aç`}
              alt=""
              className="absolute inset-0 flex items-center justify-center"
              imgClassName="max-h-[72%] max-w-[78%] object-contain"
            />
            <button
              type="button"
              aria-label={`${title} logosunu kaldır`}
              title={`${title} logosunu kaldır`}
              onClick={onRemove}
              className="absolute top-0.5 right-0.5 flex size-4 items-center justify-center rounded-full bg-black/60 text-white opacity-0 hover:bg-black/80 focus-visible:opacity-100 group-hover/slot:opacity-100"
            >
              <IconClose size={9} strokeWidth={2.25} />
            </button>
          </>
        ) : (
          <button
            type="button"
            disabled={disabled}
            onClick={() => input.current?.click()}
            className={cn(
              "flex size-full items-center justify-center gap-1.5 text-footnote disabled:opacity-40",
              slot === "light"
                ? "text-black/55 hover:text-black"
                : "text-white/65 hover:text-white",
            )}
          >
            {slot === "dark" ? "+ Koyu zemin" : "+ Açık zemin"}
          </button>
        )}
      </div>
      <input
        ref={input}
        type="file"
        hidden
        accept=".svg,image/svg+xml,image/png,image/jpeg,image/webp"
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) onFile(file);
        }}
      />
    </div>
  );
}

// --- Ses ve kurallar -----------------------------------------------------------------------------------

type VoiceDoc = "notes" | "voice" | "rules";

/** "1.240 karakter" / "Boş" for a text's row. */
function textSize(text: string): string {
  const n = text.trim().length;
  return n === 0 ? "Boş" : `${n.toLocaleString("tr-TR")} karakter`;
}

/**
 * The brand's texts as a list (what each is for, how long it is); a row opens its text in the
 * right panel's Ayrıntılar, where it is read and edited. The notes belong to the kit (saved as
 * you type); the voice and the design rules belong to the profile (edited in a draft, approved).
 */
function VoiceTab({ brand, editor }: { brand: Brand; editor: ProfileEditor }) {
  const kit = useKitDraft(brand, "voice");
  const { draft, change } = kit;
  const [open, setOpen] = useState<VoiceDoc | null>(null);
  // The text lives in Ayrıntılar while one is open; closing the panel (or picking another pane)
  // closes the text, and leaving the section gives Ayrıntılar back.
  const inDetails = useAppStore((s) => s.panelPresented && s.panelPane === "details");
  useEffect(() => {
    claimDetailSlot(open !== null);
  }, [open]);
  useEffect(() => {
    if (!inDetails) setOpen(null);
  }, [inDetails]);
  useEffect(() => () => claimDetailSlot(false), []);
  if (!draft) return <KitLoading kit={kit} />;
  const hasProfile = editor.selected !== null && editor.selected !== undefined;
  const docs: {
    id: VoiceDoc;
    title: string;
    detail: string;
    text: string;
    /** Part of the profile: there once a profile exists, edited in a draft. */
    profile: boolean;
    set(text: string): void;
  }[] = [
    {
      id: "notes",
      title: "Marka notları",
      detail:
        "Markayı kendi cümlelerinle anlat: ne yapar, kime seslenir, nelerden kaçınır. AI analizi ve sohbet bunları okur.",
      text: draft.notes,
      profile: false,
      set: (text) => change((d) => ({ ...d, notes: text })),
    },
    {
      id: "voice",
      title: "Ton ve ses",
      detail: "Metinler nasıl yazılır: hitap, cümle uzunluğu, hashtag ve çağrı kuralları.",
      text: editor.voice,
      profile: true,
      set: editor.setVoice,
    },
    {
      id: "rules",
      title: "Tasarım kuralları",
      detail: "Postlar nasıl tasarlanır: yazı hiyerarşisi, boşluk, renk oranları, logo kullanımı.",
      text: editor.rules,
      profile: true,
      set: editor.setRules,
    },
  ];
  const shown = docs.find((d) => d.id === open) ?? null;
  const locked = shown?.profile === true && !editor.isDraft;
  return (
    <div className="flex flex-col gap-8 pt-1">
      <ProfileBar editor={editor} />
      <div className="flex flex-col">
        {docs.map((doc) => (
          <button
            key={doc.id}
            type="button"
            aria-pressed={open === doc.id}
            onClick={() => {
              if (open === doc.id) {
                setOpen(null);
                return;
              }
              useAppStore.getState().showPanel("details");
              setOpen(doc.id);
            }}
            className={cn(
              "-mx-3 flex items-center gap-4 rounded-[10px] px-3 py-3 text-left hover:bg-field",
              open === doc.id && "bg-[var(--fill-selected)] hover:bg-[var(--fill-selected)]",
            )}
          >
            <span className="min-w-0 flex-1">
              <span className="block text-heading font-semibold text-fg">{doc.title}</span>
              <span className="block text-body text-fg-2">{doc.detail}</span>
            </span>
            <span className="shrink-0 text-body text-fg-3 tabular-nums">
              {doc.profile && !hasProfile ? "Profil yok" : textSize(doc.text)}
            </span>
            <span aria-hidden="true" className="shrink-0 text-fg-3">
              ›
            </span>
          </button>
        ))}
      </div>
      {shown && (
        <InDetailSlot>
          <div className="flex flex-col gap-3">
            <div className="flex items-start gap-2">
              <div className="min-w-0 flex-1">
                <h2 className="text-heading font-semibold text-fg">{shown.title}</h2>
                <p className="text-body text-fg-2">{shown.detail}</p>
              </div>
              <IconButton
                icon={<IconClose size={14} strokeWidth={1.75} />}
                label="Metni kapat"
                onClick={() => setOpen(null)}
              />
            </div>
            {shown.profile && !hasProfile ? (
              <p className="text-body text-fg-3">
                Bu metin marka profilinin parçası; profil henüz yok. Sayfadan boş bir taslak
                oluşturabilir ya da “AI ile analiz et” ile çıkarabilirsin.
              </p>
            ) : (
              <>
                <textarea
                  aria-label={shown.id === "notes" ? "Notlar" : shown.title}
                  readOnly={locked}
                  value={shown.text}
                  onChange={(e) => shown.set(e.target.value)}
                  className={cn(TEXT_AREA, "h-[calc(100vh-250px)] min-h-[240px] resize-none")}
                />
                {shown.profile ? (
                  <div className="flex items-center gap-2">
                    <p className="min-w-0 flex-1 text-footnote text-fg-3">
                      {locked
                        ? "Onaylı profil salt okunur."
                        : "Taslak: bitince sayfadan Taslağı kaydet ya da Onayla."}
                    </p>
                    {locked && (
                      <Button size="sm" disabled={editor.busy} onClick={() => void editor.edit()}>
                        Düzenle
                      </Button>
                    )}
                  </div>
                ) : (
                  <KitStatus kit={kit} />
                )}
              </>
            )}
          </div>
        </InDetailSlot>
      )}
      <SkillsSection brand={brand} />
      <ChecksSettingsSection brand={brand} />
    </div>
  );
}

// --- İçerik ------------------------------------------------------------------------------------------------

function ContentTab({ brand }: { brand: Brand }) {
  const kit = useKitDraft(brand, "content");
  const { draft, change } = kit;
  if (!draft) return <KitLoading kit={kit} />;
  return (
    <div className="flex flex-col gap-10 pt-1">
      <KitSection
        title={`Örnek postlar · ${draft.samples.length}/${MAX_KIT_SAMPLES}`}
        detail={`Markanın daha önce paylaştığı postlar. AI analizi için en az ${MIN_KIT_SAMPLES} görsel gerekir; altına paylaşılan metni yazabilirsin.`}
        action={
          <div className="flex items-center gap-3">
            <KitStatus kit={kit} />
            <UploadButton
              label="Görsel ekle"
              accept="image/png,image/jpeg,image/webp"
              onFiles={(f) => void kit.uploadFiles(f, "image")}
            />
          </div>
        }
      >
        {draft.samples.length === 0 ? (
          <Empty>Örnek post yok.</Empty>
        ) : (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(150px,1fr))] gap-3">
            {draft.samples.map((sample) => (
              <div key={sample.assetId} className="flex flex-col gap-1.5">
                <div className="relative aspect-[4/5] overflow-hidden rounded-[10px] bg-control">
                  <ZoomableImage
                    image={{ assetId: sample.assetId }}
                    label="Örneği aç"
                    alt=""
                    loading="lazy"
                    className="block size-full"
                  />
                  <RemoveButton
                    label="Örneği kaldır"
                    onClick={() =>
                      change((d) => ({
                        ...d,
                        samples: d.samples.filter((s) => s.assetId !== sample.assetId),
                      }))
                    }
                  />
                </div>
                <textarea
                  aria-label="Paylaşılan metin"
                  rows={2}
                  placeholder="Paylaşılan metin"
                  value={sample.caption ?? ""}
                  onChange={(e) =>
                    change((d) => ({
                      ...d,
                      samples: d.samples.map((s) =>
                        s.assetId === sample.assetId ? { ...s, caption: e.target.value } : s,
                      ),
                    }))
                  }
                  className="selectable resize-none rounded-[8px] bg-field px-2 py-1 text-footnote text-fg shadow-[inset_0_0_0_1px_var(--border-hairline)] outline-none placeholder:text-fg-3"
                />
              </div>
            ))}
          </div>
        )}
      </KitSection>
      <div className="border-t border-hairline pt-8">
        <SeriesTab brand={brand} />
      </div>
      <div className="border-t border-hairline pt-8">
        <TemplatesTab brand={brand} />
      </div>
      <div className="border-t border-hairline pt-8">
        <SpecialDaysSection brand={brand} />
      </div>
    </div>
  );
}

// --- Erişim ------------------------------------------------------------------------------------------------

function AccessTab({
  brand,
  lines,
  users,
}: {
  brand: Brand;
  lines: ReturnType<typeof brandCard>["platforms"];
  users: boolean;
}) {
  return (
    <div className="flex flex-col gap-10 pt-1">
      <KitSection
        title="Sosyal hesaplar"
        detail="Postların yayınlandığı hesaplar."
        action={
          <Button size="sm" onClick={() => openSettings("accounts")}>
            Ayarlar'da yönet
          </Button>
        }
      >
        <div className="flex flex-col">
          {lines.map((line) => (
            <div
              key={line.platform}
              className="flex h-12 items-center gap-3 border-b border-hairline"
            >
              <span className="flex size-4 items-center justify-center text-icon">
                <PlatformIcon platform={line.platform} size={16} />
              </span>
              <span className="flex-1 text-body-lg text-fg">{PLATFORM_NAME[line.platform]}</span>
              <span
                className={cn(
                  "text-body",
                  line.needsOwner
                    ? "text-accent-text"
                    : line.connected
                      ? "text-success"
                      : "text-fg-3",
                )}
              >
                {line.value}
              </span>
            </div>
          ))}
        </div>
      </KitSection>
      {users && (
        <div className="border-t border-hairline pt-8">
          <UsersTab brand={brand} />
        </div>
      )}
    </div>
  );
}
