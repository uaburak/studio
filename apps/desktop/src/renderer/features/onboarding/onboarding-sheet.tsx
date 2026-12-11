// The first-run guide (kurulum sihirbazı): Hoş geldin → Çıktı klasörü (zorunlu) → Yapay zekâ →
// Araçlar → İlk marka → Sosyal hesaplar → iPhone ve uzaktan erişim → Bitiş, with the steps on
// the left (done, skipped, required or optional). The optional steps reuse Ayarlar's own rows
// (the Claude sign-in, the API keys, the tools list, the Mac's switches and the QR code), so the
// guide and Ayarlar never disagree. In local mode the guide comes after the sign-in screen
// (app-root.tsx): it greets the signed-in account by name, and its phone step says which Google
// account the iPhone signs in with to find this computer.
//
// The output folder rule: while the Mac app's owner has no output folder, the guide is on screen
// and cannot be closed (Esc, ✕, the menu, an old "skipped" flag); an owner who finished an
// earlier guide gets the folder step alone. Otherwise the guide opens by itself once when there
// is something to set up, resumes at the step it stopped and marks what was skipped for the main
// screen's "Kurulumu tamamla" list. ↩ runs the primary button, Esc closes (when it may).
import type { Brand } from "@studio/contract";
import { useQueryClient } from "@tanstack/react-query";
import {
  BadgeCheck,
  CalendarClock,
  CircleCheck,
  CircleDashed,
  CircleDot,
  CircleMinus,
  HardDrive,
  MessageSquareText,
  X,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from "react";
import type { OnboardingState } from "../../../shared/ipc.ts";
import { PhoneConnectionRows } from "../../components/panels/right-panel.tsx";
import { Button, cn, IconButton, Spinner, TagPill } from "../../components/ui/controls.tsx";
import { useModal } from "../../components/ui/modal.ts";
import { describeError, useApi } from "../../lib/api.ts";
import { bridge, isElectron } from "../../lib/bridge.ts";
import { isCloudMode } from "../../lib/cloud-mode.ts";
import { isWeb, platform } from "../../lib/platform.ts";
import { useAppStore } from "../../state/app-store.ts";
import { useOwnerName } from "../../state/owner-name.ts";
import {
  isHostUp,
  queryKeys,
  useAccounts,
  useBrands,
  useHost,
  useSettings,
} from "../../state/studio.tsx";
import { GoogleAccountCard } from "../directory/google-account.tsx";
import { ITEMS } from "../settings/catalog.ts";
import { ConfirmContext, ConfirmDialog, type ConfirmRequest } from "../settings/parts.tsx";
import { ClaudeRow, GeminiRow, KeyRow, ProviderRow } from "../settings/sections/ai.tsx";
import { LivePairingCard } from "../settings/sections/devices.tsx";
import { ToolsList } from "../tools/tools.tsx";
import { BrandForm, createBrandFromDraft, useBrandDraft } from "./brand-form.tsx";
import { useClaudeControl, useLiveConditions, usePhoneCondition } from "./live.ts";
import {
  CLOSE_BLOCKED,
  canVisit,
  closedEarly,
  displayPath,
  type FlowContext,
  finished,
  flowSteps,
  folderGate,
  folderMissing,
  type LiveConditions,
  markStep,
  nextStep,
  type OnboardingStep,
  onboardingView,
  previousStep,
  REQUIREMENT_LABEL,
  type Requirement,
  type StepStatus,
  shouldAutoOpen,
  startStep,
  stepButtons,
  stepInfo,
  stepStatus,
  summaryLines,
} from "./model.ts";
import { OutputFolderPicker, OutputFolderTree, useOutputFolder } from "./output-folder.tsx";
import { openOnboarding, openSettingsFromGuide, useOnboardingSheet } from "./store.ts";
import { startTour } from "./tour.tsx";

/**
 * Where the guide runs, once the host snapshot is known (null before): the output folder step
 * is the Mac app's owner's whose data stays on this Mac — not cloud mode, the web app or a
 * browser preview (no main process to pick and check folders).
 */
export function useFlowContext(): FlowContext | null {
  const host = useHost();
  if (!host) return null;
  const cloud = isCloudMode(host);
  const folder = !cloud && !isWeb() && platform().mac && bridge().outputFolder !== undefined;
  return { folder, cloud };
}

/** The folder rule and the one-time opening after the first load. */
function useGuideGate() {
  const { settings } = useSettings();
  const ctx = useFlowContext();
  const brands = useBrands();
  const claude = useClaudeControl();
  const open = useOnboardingSheet((s) => s.open);
  const state = onboardingView(settings.onboarding);
  const missing = ctx ? folderMissing(ctx, settings.outputFolder ?? "") : false;
  const gate = folderGate(state, missing);

  useEffect(() => {
    useOnboardingSheet.setState({ folderGate: gate });
  }, [gate]);

  // No output folder: the guide is up, whatever else (it steps aside only for Ayarlar it opened).
  useEffect(() => {
    if (!gate || open) return;
    if (useOnboardingSheet.getState().resumeAfterSettings) return;
    openOnboarding(gate === "folder" ? "folder" : undefined, gate);
  }, [gate, open]);

  // Once after the first load, in the Mac app: something to set up → the guide.
  const decided = useRef(false);
  const known = ctx !== null && brands.isSuccess && !claude.isLoading;
  const wanted = shouldAutoOpen(
    state,
    (brands.data ?? []).filter((b) => b.status === "active").length,
    claude.data?.account?.status ?? null,
  );
  useEffect(() => {
    if (decided.current || !isElectron() || ctx === null) return;
    if (gate) {
      // The folder rule opened it already.
      decided.current = true;
      return;
    }
    if (!known) return;
    decided.current = true;
    if (wanted) openOnboarding();
  });
}

export function OnboardingSheet() {
  useGuideGate();
  const open = useOnboardingSheet((s) => s.open);
  const openId = useOnboardingSheet((s) => s.openId);
  if (!open) return null;
  return <OnboardingPanel key={openId} />;
}

function OnboardingPanel() {
  const api = useApi();
  const queryClient = useQueryClient();
  const { settings, update } = useSettings();
  const host = useHost();
  const hostUp = isHostUp(host);
  const ctx = useFlowContext() ?? { folder: false, cloud: isCloudMode(host) };
  const mode = useOnboardingSheet((s) => s.mode);
  const brands = useBrands();
  const accounts = useAccounts();
  const folder = useOutputFolder();
  const missingFolder = folderMissing(ctx, folder.path);
  const steps: OnboardingStep[] = mode === "folder" ? ["folder"] : flowSteps(ctx);

  const [progress, setProgress] = useState<OnboardingState>(() =>
    onboardingView(settings.onboarding),
  );
  const latest = useRef(progress);
  const [step, setStepState] = useState<OnboardingStep>(() =>
    mode === "folder"
      ? "folder"
      : startStep(latest.current, steps, {
          requested: useOnboardingSheet.getState().requested,
          folderMissing: missingFolder,
        }),
  );
  const [blocked, setBlocked] = useState(false);
  useEffect(() => {
    if (!missingFolder) setBlocked(false);
  }, [missingFolder]);

  const conditions = useLiveConditions();
  const phone = usePhoneCondition(!ctx.cloud && hostUp && mode === "full");
  // The brand made on this page counts before the list is fetched again.
  const [created, setCreated] = useState<Brand | null>(null);
  const live: LiveConditions = {
    ...conditions,
    folder: ctx.folder ? !missingFolder : undefined,
    brand: created ? true : conditions.brand,
    phone,
  };

  const save = useCallback(
    (next: OnboardingState) => {
      latest.current = next;
      setProgress(next);
      update({ onboarding: next });
    },
    [update],
  );
  const close = () => useOnboardingSheet.getState().setOpen(false);
  /** To `target`, leaving the current step done or skipped (or just visited). */
  const go = (target: OnboardingStep, outcome?: "done" | "skipped") => {
    let next = latest.current;
    if (outcome && stepInfo(step).requirement !== "info") next = markStep(next, step, outcome);
    save({ ...next, step: target });
    setStepState(target);
    setBlocked(false);
  };
  const tryClose = () => {
    if (missingFolder) {
      setBlocked(true);
      return;
    }
    if (mode === "folder") save(markStep(latest.current, "folder", "done"));
    else save(closedEarly(latest.current, step, steps, live));
    close();
  };
  const finish = (tour: boolean) => {
    save(finished(latest.current, steps, live));
    close();
    if (tour) startTour();
  };

  // --- Brand ---
  const { draft, setDraft, problem } = useBrandDraft();
  const [creating, setCreating] = useState(false);
  const [brandError, setBrandError] = useState<string | null>(null);
  const existing = created ?? (brands.data ?? []).find((b) => b.status === "active") ?? null;
  const createBrand = async () => {
    if (problem || creating) return;
    setCreating(true);
    try {
      const result = await createBrandFromDraft(api, draft);
      setCreated(result.brand);
      setBrandError(result.warning);
      useAppStore.getState().setCurrentBrand(result.brand.id);
      await queryClient.invalidateQueries({ queryKey: queryKeys.brands });
      await queryClient.invalidateQueries({ queryKey: queryKeys.accounts });
      go(nextStep("brand", steps), "done");
    } catch (error) {
      setBrandError(describeError(error));
    } finally {
      setCreating(false);
    }
  };

  const index = Math.max(0, steps.indexOf(step));
  const buttons = stepButtons(step, {
    mode,
    ready: step === "folder" ? !missingFolder : live[step] === true,
    first: index === 0,
    hasBrand: existing !== null,
    createdBrand: created !== null,
    brandName: draft.name,
    brandProblem: problem,
    creating,
  });

  const primary = () => {
    if (!buttons.primary.enabled) return;
    switch (buttons.primary.action) {
      case "advance":
        go(nextStep(step, steps), live[step] === true || step === "folder" ? "done" : undefined);
        break;
      case "skip":
        go(nextStep(step, steps), "skipped");
        break;
      case "create-brand":
        void createBrand();
        break;
      case "finish":
        finish(false);
        break;
      case "finish-folder":
        save(markStep(latest.current, "folder", "done"));
        close();
        break;
    }
  };
  const secondary = () => {
    switch (buttons.secondary?.action) {
      case "skip":
        go(nextStep(step, steps), "skipped");
        break;
      case "advance":
        go(nextStep(step, steps), live[step] === true ? "done" : undefined);
        break;
      case "tour":
        finish(true);
        break;
    }
  };

  // Keys: Esc through the modal (closes when it may), ↩ runs the primary button.
  const panel = useRef<HTMLDivElement | null>(null);
  const tryCloseRef = useRef(tryClose);
  tryCloseRef.current = tryClose;
  const onEscape = useCallback(() => tryCloseRef.current(), []);
  useModal(panel, { open: true, onClose: onEscape });
  const primaryRef = useRef(primary);
  primaryRef.current = primary;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== "Enter") return;
      if (event.metaKey || event.shiftKey || event.altKey || event.ctrlKey) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, button, a, [role=menu], [role=button]")) return;
      if (!panel.current?.contains(target)) return;
      event.preventDefault();
      primaryRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // A new step: its title takes the focus (read out; Tab goes on to its controls).
  const firstStep = useRef(true);
  useEffect(() => {
    if (firstStep.current) {
      firstStep.current = false;
      return;
    }
    panel.current
      ?.querySelector<HTMLElement>("[data-step-heading]")
      ?.focus({ preventScroll: true });
  }, [step]);

  // Ayarlar's rows inside the guide ask through the app's one confirmation dialog.
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const reasonId = useId();
  const closable = !missingFolder;

  return (
    <div className="fixed inset-0 z-[97] flex items-center justify-center bg-black/40 animate-fade-in">
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-label={mode === "folder" ? "Çıktı klasörü" : "Kurulum"}
        tabIndex={-1}
        className={cn(
          "flex animate-pop-in overflow-hidden rounded-[14px] border border-border bg-surface-2 shadow-popover outline-none",
          mode === "folder"
            ? "max-h-[calc(100vh-64px)] w-[min(600px,calc(100vw-48px))]"
            : "h-[min(660px,calc(100vh-64px))] w-[min(900px,calc(100vw-48px))]",
        )}
      >
        <ConfirmContext.Provider value={setConfirm}>
          {mode === "full" && (
            <Stepper
              steps={steps}
              current={step}
              live={live}
              state={progress}
              missingFolder={missingFolder}
              onJump={(target) => go(target)}
            />
          )}
          <div className="flex min-w-0 flex-1 flex-col">
            <div className="flex h-11 shrink-0 items-center gap-2 pr-3 pl-7">
              <span className="text-footnote text-fg-3">
                {mode === "full" ? `Adım ${index + 1} / ${steps.length}` : "Kurulum"}
              </span>
              <span className="flex-1" />
              {closable && (
                <IconButton
                  icon={<X size={15} strokeWidth={1.75} />}
                  label={mode === "full" ? "Kurulumu kapat" : "Kapat"}
                  tooltip={false}
                  onClick={tryClose}
                />
              )}
            </div>
            <div className="scroll-area min-h-0 flex-1 px-7 pb-3">
              <div key={step} className="animate-pop-in">
                {step === "welcome" && <WelcomePage cloud={ctx.cloud} />}
                {step === "folder" && <FolderPage mode={mode} controls={folder} />}
                {step === "ai" && <AiPage ready={live.ai === true} />}
                {step === "tools" && <ToolsPage />}
                {step === "brand" && (
                  <Page
                    title="İlk marka"
                    requirement="optional"
                    text="Müşteri markasının adını yaz. Sonra marka kitine örnek postlarını, logosunu ve renklerini ekleyip profilini çıkaracaksın."
                  >
                    {existing && !created && (
                      <p className="mb-3 text-body text-fg-2">
                        {existing.name} markan hazır. Yeni bir marka eklemek istersen aşağıyı
                        doldur; istemezsen devam et.
                      </p>
                    )}
                    {created && (
                      <p className="mb-3 text-body text-fg-2">{created.name} oluşturuldu.</p>
                    )}
                    <BrandForm
                      draft={draft}
                      onChange={setDraft}
                      onSubmit={() => {
                        if (buttons.primary.enabled) primary();
                      }}
                      autoFocus
                    />
                    {(brandError || (draft.name && problem)) && (
                      <p role="alert" className="mt-3 text-footnote text-danger">
                        {brandError ?? problem}
                      </p>
                    )}
                  </Page>
                )}
                {step === "social" && (
                  <SocialPage
                    brand={existing}
                    connected={(accounts.data ?? []).filter((a) => a.status === "connected").length}
                  />
                )}
                {step === "phone" && <PhonePage hostUp={hostUp} />}
                {step === "done" && (
                  <DonePage
                    lines={summaryLines(steps, live, progress)}
                    folderPath={folder.path}
                    brandName={existing?.name ?? null}
                  />
                )}
              </div>
            </div>
            <div className="flex shrink-0 flex-col gap-2 border-t border-hairline px-6 pt-3 pb-4">
              {blocked && (
                <p role="alert" className="text-footnote text-danger">
                  {CLOSE_BLOCKED}
                </p>
              )}
              <div className="flex items-center gap-2">
                {buttons.back && (
                  <Button size="lg" onClick={() => go(previousStep(step, steps))}>
                    Geri
                  </Button>
                )}
                <span className="flex-1" />
                {buttons.reason && (
                  <span id={reasonId} className="text-footnote text-fg-2">
                    {buttons.reason}
                  </span>
                )}
                {buttons.secondary && (
                  <Button size="lg" variant="ghost" onClick={secondary}>
                    {buttons.secondary.title}
                  </Button>
                )}
                <Button
                  size="lg"
                  variant={buttons.primary.kind}
                  disabled={!buttons.primary.enabled}
                  aria-describedby={buttons.reason ? reasonId : undefined}
                  icon={creating ? <Spinner size={12} /> : undefined}
                  onClick={primary}
                >
                  {buttons.primary.title}
                </Button>
              </div>
            </div>
          </div>
        </ConfirmContext.Provider>
      </div>
      <ConfirmDialog request={confirm} onClose={() => setConfirm(null)} />
    </div>
  );
}

// --- the step list ---------------------------------------------------------------------------

const STATUS_TEXT: Record<StepStatus | "current", string> = {
  current: "şu anki adım",
  done: "tamam",
  skipped: "geçildi",
  pending: "sırada",
};

function StatusIcon({ status }: { status: StepStatus | "current" }) {
  switch (status) {
    case "current":
      return (
        <CircleDot size={16} strokeWidth={1.75} aria-hidden className="shrink-0 text-accent-text" />
      );
    case "done":
      return (
        <CircleCheck
          size={16}
          strokeWidth={1.75}
          aria-hidden
          className="shrink-0 text-accent-text"
        />
      );
    case "skipped":
      return (
        <CircleMinus size={16} strokeWidth={1.75} aria-hidden className="shrink-0 text-fg-3" />
      );
    default:
      return (
        <CircleDashed size={16} strokeWidth={1.5} aria-hidden className="shrink-0 text-fg-3" />
      );
  }
}

function Stepper({
  steps,
  current,
  live,
  state,
  missingFolder,
  onJump,
}: {
  steps: OnboardingStep[];
  current: OnboardingStep;
  live: LiveConditions;
  state: OnboardingState;
  missingFolder: boolean;
  onJump(step: OnboardingStep): void;
}) {
  return (
    <nav
      aria-label="Kurulum adımları"
      className="flex w-[228px] shrink-0 flex-col border-r border-hairline bg-surface-1 px-3 pt-4 pb-4"
    >
      <div className="px-2.5 pb-3 text-heading font-semibold text-fg">Kurulum</div>
      <ol className="scroll-area flex min-h-0 flex-1 flex-col gap-0.5">
        {steps.map((id) => {
          const info = stepInfo(id);
          const status = id === current ? "current" : stepStatus(id, live, state);
          const reachable = canVisit(id, steps, missingFolder);
          return (
            <li key={id}>
              <button
                type="button"
                disabled={!reachable}
                aria-current={id === current ? "step" : undefined}
                title={reachable ? undefined : "Önce çıktı klasörünü seç."}
                onClick={() => onJump(id)}
                className={cn(
                  "flex w-full items-center gap-2.5 rounded-[9px] px-2.5 py-1.5 text-left",
                  "transition-colors duration-150 hover:bg-control disabled:pointer-events-none disabled:opacity-45",
                  id === current && "bg-selected hover:bg-selected",
                )}
              >
                <StatusIcon status={status} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-body text-fg">{info.title}</span>
                  {info.requirement !== "info" && (
                    <span
                      className={cn(
                        "block text-caption",
                        info.requirement === "required" ? "text-accent-text" : "text-fg-3",
                      )}
                    >
                      {REQUIREMENT_LABEL[info.requirement]}
                    </span>
                  )}
                </span>
                <span className="sr-only">{`, ${STATUS_TEXT[status]}`}</span>
              </button>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

// --- pages -------------------------------------------------------------------------------------

function Page({
  title,
  text,
  requirement,
  children,
}: {
  title: string;
  text: ReactNode;
  requirement?: Exclude<Requirement, "info">;
  children?: ReactNode;
}) {
  return (
    <div className="flex flex-col pt-1">
      <div className="flex items-center gap-2.5">
        <h2
          data-step-heading=""
          tabIndex={-1}
          className="text-title font-semibold text-fg outline-none"
        >
          {title}
        </h2>
        {requirement && (
          <TagPill tone={requirement === "required" ? "accent" : "neutral"}>
            {REQUIREMENT_LABEL[requirement]}
          </TagPill>
        )}
      </div>
      <p className="mt-2 mb-5 text-body-lg text-fg-2">{text}</p>
      {children}
    </div>
  );
}

/** The welcome page's title: by name once Studio knows it (the Google account, or "Adın"). */
export function welcomeTitle(name: string): string {
  const trimmed = name.trim();
  return trimmed ? `Studio'ya hoş geldin, ${trimmed}` : "Studio'ya hoş geldin";
}

function WelcomePage({ cloud }: { cloud: boolean }) {
  const name = useOwnerName();
  const items: { icon: ReactNode; title: string; text: string }[] = [
    {
      icon: <MessageSquareText size={18} strokeWidth={1.5} />,
      title: "Sohbetle üret",
      text: "Ne istediğini yaz; Studio planlar, metni yazar, görseli hazırlar.",
    },
    {
      icon: <BadgeCheck size={18} strokeWidth={1.5} />,
      title: "Onayla",
      text: "Her içerik senin onayından geçer; beğenmediğini düzelttirirsin.",
    },
    {
      icon: <CalendarClock size={18} strokeWidth={1.5} />,
      title: "Zamanla ve yayınla",
      text: "Onaylananlar takvime girer, zamanı gelince yayınlanır.",
    },
  ];
  return (
    <Page
      title={welcomeTitle(name)}
      text="Studio, markaların için sosyal medya içeriğini sohbetle üretir. Birkaç adımda hazırız; “Zorunlu” olmayan adımları şimdilik geçebilirsin."
    >
      <ol className="grid grid-cols-3 gap-3">
        {items.map((item, i) => (
          <li
            key={item.title}
            className="flex flex-col gap-2 rounded-[12px] border border-hairline bg-surface-1 px-4 py-3.5"
          >
            <span className="flex items-center gap-2 text-fg-2">
              {item.icon}
              <span className="text-footnote text-fg-3">{i + 1}</span>
            </span>
            <span className="text-body-lg font-medium text-fg">{item.title}</span>
            <span className="text-body text-fg-2">{item.text}</span>
          </li>
        ))}
      </ol>
      <p className="mt-5 flex items-center gap-2.5 text-body text-fg-2">
        <HardDrive size={16} strokeWidth={1.5} className="shrink-0" aria-hidden="true" />
        {cloud
          ? "Verilerin Studio bulutunda durur; üretim bu Mac'te yapılır."
          : "Verilerin bu Mac'te kalır; istersen iPhone'dan da bağlanırsın."}
      </p>
    </Page>
  );
}

function FolderPage({
  mode,
  controls,
}: {
  mode: "full" | "folder";
  controls: ReturnType<typeof useOutputFolder>;
}) {
  const name = controls.path ? (controls.path.split(/[\\/]/).filter(Boolean).at(-1) ?? "") : "";
  return (
    <Page
      title="Çıktı klasörü"
      requirement="required"
      text={
        mode === "folder"
          ? "Studio artık onayladığın içerikleri ve ürettiği görselleri senin seçtiğin bir klasöre kaydediyor. Devam etmek için bir klasör seç; sonra Ayarlar → Genel'den değiştirebilirsin."
          : "Onayladığın içerikler ve ürettiğin görseller bu klasöre, markaya ve ürüne göre düzenli kaydedilir. Finder'dan açar, paylaşır, yedeklersin."
      }
    >
      <div className="flex flex-col gap-4">
        <OutputFolderTree root={name || "Çıktı klasörü"} />
        <p className="text-body text-fg-2">
          Studio'nun kendi veri klasörü (veritabanı, medya, kayıtlar) bundan ayrıdır ve yeri
          değişmez.
        </p>
        <OutputFolderPicker controls={controls} />
      </div>
    </Page>
  );
}

function AiPage({ ready }: { ready: boolean }) {
  const [more, setMore] = useState(false);
  const moreId = useId();
  return (
    <Page
      title="Yapay zekâ"
      requirement="optional"
      text="Studio içerikleri bağladığın yapay zekâyla üretir: bu Mac'teki Claude aboneliğin, bir Gemini API anahtarı ya da diğer sağlayıcılar. En az birini bağla."
    >
      <div className="flex flex-col">
        <ClaudeRow />
        <GeminiRow />
        <KeyRow provider="gemini" item={ITEMS.geminiKey} />
        <div className="pt-3">
          <Button
            variant="ghost"
            aria-expanded={more}
            aria-controls={moreId}
            onClick={() => setMore((v) => !v)}
          >
            {more ? "Diğer sağlayıcıları gizle" : "Diğer sağlayıcılar (Codex, OpenAI, Antigravity)"}
          </Button>
        </div>
        <div id={moreId} hidden={!more}>
          {more && (
            <>
              <ProviderRow provider="codex" item={ITEMS.codex} />
              <KeyRow provider="openai" item={ITEMS.openaiKey} />
              <ProviderRow provider="antigravity" item={ITEMS.antigravity} />
            </>
          )}
        </div>
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-3">
        {!ready && (
          <p className="flex-1 text-footnote text-fg-2">
            Şimdilik geçebilirsin; ama bir yapay zekâ bağlamadan üretim yapılamaz.
          </p>
        )}
        <Button variant="ghost" onClick={() => openSettingsFromGuide("ai", "ai")}>
          Tüm yapay zekâ ayarları
        </Button>
      </div>
    </Page>
  );
}

function ToolsPage() {
  return (
    <Page
      title="Araçlar"
      requirement="optional"
      text="Studio görselleri ve videoları bu Mac'te hazırlarken birkaç araç kullanır. Eksik olanları buradan kur; kurulum arka planda sürer, beklemen gerekmez."
    >
      <ToolsList />
    </Page>
  );
}

function SocialPage({ brand, connected }: { brand: Brand | null; connected: number }) {
  return (
    <Page
      title="Sosyal hesaplar"
      requirement="optional"
      text="Instagram, Facebook ve LinkedIn hesaplarını markana bağladığında Studio onayladığın postları zamanı gelince kendisi yayınlar. Bağlantı Meta'nın ya da LinkedIn'in kendi sayfasında yapılır; şifren Studio'ya gelmez."
    >
      {brand ? (
        <div className="flex flex-col gap-3 rounded-[12px] border border-border px-4 py-3">
          <div className="flex items-center gap-2.5 text-body-lg text-fg">
            {connected > 0 ? (
              <CircleCheck
                size={17}
                strokeWidth={1.75}
                className="shrink-0 text-accent-text"
                aria-hidden="true"
              />
            ) : (
              <CircleDashed
                size={17}
                strokeWidth={1.5}
                className="shrink-0 text-fg-3"
                aria-hidden="true"
              />
            )}
            {connected > 0 ? `${connected} hesap bağlı` : "Henüz bağlı hesap yok"}
          </div>
          <div>
            <Button
              variant={connected > 0 ? "secondary" : "primary"}
              onClick={() => openSettingsFromGuide("accounts", "social")}
            >
              Ayarlar → Hesaplar'da bağla
            </Button>
          </div>
        </div>
      ) : (
        <p className="rounded-[12px] border border-hairline bg-surface-1 px-4 py-3 text-body text-fg-2">
          Hesaplar bir markaya bağlanır. Önce bir marka ekle; sonra Ayarlar → Hesaplar'dan
          bağlarsın.
        </p>
      )}
    </Page>
  );
}

function PhonePage({ hostUp }: { hostUp: boolean }) {
  const { settings } = useSettings();
  const bothOff = !settings.lanEnabled && !settings.remoteControlEnabled;
  return (
    <Page
      title="iPhone ve uzaktan erişim"
      requirement="optional"
      text="Studio'yu iPhone'dan da kullanabilirsin. iPhone'da aynı Google hesabıyla giriş yapman yeter, kod gerekmez; istersen QR kodu okut."
    >
      <div className="flex items-start gap-5">
        <div className="flex min-w-0 flex-1 flex-col gap-3">
          <GoogleAccountCard />
          <section
            aria-label="Bu Mac'e erişim"
            className="rounded-[12px] border border-border px-4 py-2.5"
          >
            <PhoneConnectionRows pairRow={false} />
            <p className={cn("mt-1 text-footnote", bothOff ? "text-accent-text" : "text-fg-2")}>
              {bothOff
                ? "İkisi de kapalı: iPhone bu Mac'e ulaşamaz. Bağlanmak için en az birini aç."
                : "“Aynı Wi-Fi” yalnızca aynı ağda, “Uzaktan erişim” her yerden çalışır."}
            </p>
          </section>
        </div>
        {hostUp && (
          <div className="w-[260px] shrink-0">
            <LivePairingCard />
          </div>
        )}
      </div>
    </Page>
  );
}

function DonePage({
  lines,
  folderPath,
  brandName,
}: {
  lines: ReturnType<typeof summaryLines>;
  folderPath: string;
  brandName: string | null;
}) {
  return (
    <Page
      title="Hazırsın"
      text={
        brandName
          ? "Bundan sonra Yeni sohbet'ten bir şey iste: “Bu ayın postlarını planla” gibi. Ekranı tanımak istersen kısa turu başlat."
          : "Bundan sonra Yeni sohbet'e Instagram hesabını (@...) ya da web siteni yaz, markanı sohbetten kurayım. Ekranı tanımak istersen kısa turu başlat."
      }
    >
      <ul className="flex flex-col gap-2.5" aria-label="Kurulum özeti">
        {lines.map((line) => {
          const detail =
            line.status === "done"
              ? line.step === "folder" && folderPath
                ? displayPath(folderPath)
                : line.step === "brand" && brandName
                  ? brandName
                  : null
              : line.later;
          return (
            <li
              key={line.step}
              className={cn(
                "flex items-center gap-2.5 text-body-lg",
                line.status === "done" ? "text-fg" : "text-fg-2",
              )}
            >
              <StatusIcon status={line.status} />
              <span className="min-w-0">
                {line.text}
                {line.status === "skipped" && <span className="text-fg-3"> · geçildi</span>}
                {detail && <span className="text-fg-3"> · {detail}</span>}
              </span>
            </li>
          );
        })}
      </ul>
    </Page>
  );
}
