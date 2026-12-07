// The first-run guide (kurulum sihirbazı): Hoş geldin → Çıktı klasörü (zorunlu) → Yapay zekâ →
// Araçlar → İlk marka → Sosyal hesaplar → iPhone ve uzaktan erişim → Bitiş. Pure step logic;
// the sheet renders it and the desktop settings keep where it stopped (shared/ipc.ts
// OnboardingState), so a guide closed half way resumes there.
//
// The output folder is the one step that cannot be skipped: without it the guide neither moves
// past it nor closes (Esc, the menu, an old `skipped` flag). An owner who finished an earlier
// guide but has no folder yet gets that step alone. Every other step can be passed with
// "Şimdilik geç"; the main screen's "Kurulumu tamamla" list then reminds of the important ones
// while they are still missing.
import { type ClaudeAccountStatus, slugify } from "@studio/contract";
import type { OnboardingState } from "../../../shared/ipc.ts";

export type OnboardingStep =
  | "welcome"
  | "folder"
  | "ai"
  | "tools"
  | "brand"
  | "social"
  | "phone"
  | "done";

/** `required`: cannot be skipped; `optional`: "Şimdilik geç"; `info`: the first and last page. */
export type Requirement = "required" | "optional" | "info";

export interface StepInfo {
  id: OnboardingStep;
  /** The step list's name (and the title of its page). */
  title: string;
  requirement: Requirement;
}

export const STEPS: StepInfo[] = [
  { id: "welcome", title: "Hoş geldin", requirement: "info" },
  { id: "folder", title: "Çıktı klasörü", requirement: "required" },
  { id: "ai", title: "Yapay zekâ", requirement: "optional" },
  { id: "tools", title: "Araçlar", requirement: "optional" },
  { id: "brand", title: "İlk marka", requirement: "optional" },
  { id: "social", title: "Sosyal hesaplar", requirement: "optional" },
  { id: "phone", title: "iPhone ve uzaktan erişim", requirement: "optional" },
  { id: "done", title: "Bitiş", requirement: "info" },
];

export const REQUIREMENT_LABEL: Record<Exclude<Requirement, "info">, string> = {
  required: "Zorunlu",
  optional: "İsteğe bağlı",
};

export function stepInfo(step: OnboardingStep): StepInfo {
  return STEPS.find((s) => s.id === step) ?? (STEPS[0] as StepInfo);
}

export function stepTitle(step: OnboardingStep): string {
  return stepInfo(step).title;
}

/** Where the guide runs. */
export interface FlowContext {
  /**
   * The output folder step applies: the Mac app's owner whose data stays on this Mac (local
   * mode). Not in cloud mode, the web app or the browser stand-in.
   */
  folder: boolean;
  /** Cloud mode: the iPhone signs in to the cloud itself; nothing to pair with this Mac. */
  cloud: boolean;
}

/** The steps of this guide, in order. */
export function flowSteps(ctx: FlowContext): OnboardingStep[] {
  return STEPS.map((s) => s.id).filter(
    (id) => !(id === "folder" && !ctx.folder) && !(id === "phone" && ctx.cloud),
  );
}

/** A saved step id; the earlier guide's ids map onto the new steps. */
export function parseStep(value: string | null | undefined): OnboardingStep {
  if (value === "claude") return "ai";
  if (value === "server") return "phone";
  return STEPS.some((s) => s.id === value) ? (value as OnboardingStep) : "welcome";
}

export function nextStep(step: OnboardingStep, steps: OnboardingStep[]): OnboardingStep {
  const i = steps.indexOf(step);
  if (i === -1) return steps[0] ?? step;
  return steps[Math.min(i + 1, steps.length - 1)] ?? step;
}

export function previousStep(step: OnboardingStep, steps: OnboardingStep[]): OnboardingStep {
  const i = steps.indexOf(step);
  if (i === -1) return steps[0] ?? step;
  return steps[Math.max(i - 1, 0)] ?? step;
}

export const DEFAULT_ONBOARDING: OnboardingState = {
  completed: false,
  skipped: false,
  step: "welcome",
  doneSteps: [],
  skippedSteps: [],
  reminderDismissed: false,
};

/** The saved state with every field (an older settings file, a test's short value). */
export function onboardingView(
  state: Partial<OnboardingState> | null | undefined,
): OnboardingState {
  return {
    ...DEFAULT_ONBOARDING,
    ...state,
    doneSteps: Array.isArray(state?.doneSteps) ? state.doneSteps : [],
    skippedSteps: Array.isArray(state?.skippedSteps) ? state.skippedSteps : [],
  };
}

/** Whether each step's condition holds right now (undefined: not known yet). */
export type LiveConditions = Partial<Record<OnboardingStep, boolean | undefined>>;

export type StepStatus = "done" | "skipped" | "pending";

/** The step list's mark: its condition holds now, it was skipped, or it is still ahead. */
export function stepStatus(
  step: OnboardingStep,
  live: LiveConditions,
  state: OnboardingState,
): StepStatus {
  if (live[step] === true) return "done";
  // Not known right now (the worker not up yet): what the guide saw when the step was left.
  if (live[step] === undefined && state.doneSteps.includes(step)) return "done";
  if (state.skippedSteps.includes(step)) return "skipped";
  return "pending";
}

/** The folder step applies and no folder is saved. */
export function folderMissing(ctx: FlowContext, outputFolder: string): boolean {
  return ctx.folder && !outputFolder.trim();
}

export const FOLDER_REASON = "Devam etmek için bir çıktı klasörü seç.";
export const CLOSE_BLOCKED =
  "Çıktı klasörü seçilmeden kurulum kapatılamaz: Studio onaylanan içerikleri oraya kaydeder.";

/** The step list may jump to `target`: never past the folder step while no folder is saved. */
export function canVisit(
  target: OnboardingStep,
  steps: OnboardingStep[],
  missingFolder: boolean,
): boolean {
  const i = steps.indexOf(target);
  if (i === -1) return false;
  if (!missingFolder) return true;
  const folder = steps.indexOf("folder");
  return folder === -1 || i <= folder;
}

/**
 * Where the guide opens: the step asked for (Yardım, a reminder), else where it stopped (from
 * the start again after it was finished) — never past a missing folder.
 */
export function startStep(
  state: OnboardingState,
  steps: OnboardingStep[],
  options: { requested?: OnboardingStep | null; folderMissing: boolean },
): OnboardingStep {
  let step = options.requested ?? parseStep(state.step);
  if (!options.requested && (state.completed || step === "done")) step = "welcome";
  if (!steps.includes(step)) step = steps[0] ?? "welcome";
  if (!canVisit(step, steps, options.folderMissing)) step = "folder";
  return step;
}

/**
 * The output folder is missing, so the guide must open whatever else holds: the whole guide for
 * a new owner, the folder step alone for one who finished (or closed) an earlier guide.
 */
export type SheetMode = "full" | "folder";

export function folderGate(state: OnboardingState, missing: boolean): SheetMode | null {
  if (!missing) return null;
  return state.completed || state.skipped ? "folder" : "full";
}

/** Nothing to set up when there is a brand and Claude is signed in (or its state is unknown). */
export function needsSetup(brandCount: number, claude: ClaudeAccountStatus | null | undefined) {
  if (brandCount === 0) return true;
  return claude === "signed_out" || claude === "not_installed" || claude === "error";
}

/** With a folder saved: opens by itself once when something needs setting up, never after. */
export function shouldAutoOpen(
  state: OnboardingState,
  brandCount: number,
  claude: ClaudeAccountStatus | null | undefined,
): boolean {
  if (state.completed || state.skipped) return false;
  return needsSetup(brandCount, claude);
}

function withStep(list: string[], step: string, present: boolean): string[] {
  const rest = list.filter((s) => s !== step);
  return present ? [...rest, step] : rest;
}

/** A step left done (its condition holds) or passed with "Şimdilik geç". */
export function markStep(
  state: OnboardingState,
  step: OnboardingStep,
  outcome: "done" | "skipped",
): OnboardingState {
  return {
    ...state,
    doneSteps: withStep(state.doneSteps, step, outcome === "done"),
    skippedSteps: withStep(state.skippedSteps, step, outcome === "skipped"),
  };
}

function settle(
  state: OnboardingState,
  steps: OnboardingStep[],
  live: LiveConditions,
): OnboardingState {
  let next = state;
  for (const step of steps) {
    if (stepInfo(step).requirement !== "optional") continue;
    if (live[step] === true) next = markStep(next, step, "done");
    else if (!next.doneSteps.includes(step)) next = markStep(next, step, "skipped");
  }
  return next;
}

/** Closed before the end (Esc, ✕): what is not done yet counts as skipped for the reminder. */
export function closedEarly(
  state: OnboardingState,
  step: OnboardingStep,
  steps: OnboardingStep[],
  live: LiveConditions,
): OnboardingState {
  return {
    ...settle(state, steps, live),
    skipped: true,
    step,
    reminderDismissed: false,
  };
}

/** "Studio'yu kullanmaya başla" / "Turu başlat" on the last page. */
export function finished(
  state: OnboardingState,
  steps: OnboardingStep[],
  live: LiveConditions,
): OnboardingState {
  return {
    ...settle(state, steps, live),
    completed: true,
    skipped: false,
    step: "done",
    reminderDismissed: false,
  };
}

// --- buttons ----------------------------------------------------------------------------------

export type PrimaryAction = "advance" | "skip" | "create-brand" | "finish" | "finish-folder";

export interface StepButtons {
  primary: {
    title: string;
    kind: "primary" | "secondary";
    enabled: boolean;
    action: PrimaryAction;
  };
  /** A second, quieter button left of the primary one. */
  secondary: { title: string; action: "skip" | "advance" | "tour" } | null;
  back: boolean;
  /** Why the primary button is off (the required step), shown under it; else null. */
  reason: string | null;
}

export interface ButtonContext {
  mode: SheetMode;
  /** The step's condition holds (folder chosen, AI connected, tools in place …). */
  ready: boolean;
  /** The first step of this guide (no "Geri"). */
  first: boolean;
  hasBrand: boolean;
  createdBrand: boolean;
  brandName: string;
  brandProblem: string | null;
  creating: boolean;
}

export function stepButtons(step: OnboardingStep, ctx: ButtonContext): StepButtons {
  const back = !ctx.first && ctx.mode === "full";
  switch (step) {
    case "welcome":
      return {
        primary: { title: "Başla", kind: "primary", enabled: true, action: "advance" },
        secondary: null,
        back: false,
        reason: null,
      };
    case "folder":
      // The folder is saved as soon as it is chosen (main/output-folder.ts); this only moves on.
      return {
        primary: {
          title: "Devam",
          kind: "primary",
          enabled: ctx.ready,
          action: ctx.mode === "folder" ? "finish-folder" : "advance",
        },
        secondary: null,
        back,
        reason: ctx.ready ? null : FOLDER_REASON,
      };
    case "brand": {
      if (ctx.hasBrand && !ctx.createdBrand && !ctx.brandName.trim()) {
        return {
          primary: { title: "Devam", kind: "primary", enabled: true, action: "advance" },
          secondary: null,
          back,
          reason: null,
        };
      }
      return {
        primary: {
          title: "Markayı oluştur",
          kind: "primary",
          enabled: ctx.brandProblem === null && !ctx.creating,
          action: "create-brand",
        },
        secondary: ctx.hasBrand
          ? { title: "Oluşturmadan devam et", action: "advance" }
          : { title: "Şimdilik geç", action: "skip" },
        back,
        reason: null,
      };
    }
    case "done":
      return {
        primary: {
          title: "Studio'yu kullanmaya başla",
          kind: "primary",
          enabled: true,
          action: "finish",
        },
        secondary: { title: "Turu başlat", action: "tour" },
        back,
        reason: null,
      };
    default:
      // ai, tools, social, phone: optional.
      return ctx.ready
        ? {
            primary: { title: "Devam", kind: "primary", enabled: true, action: "advance" },
            secondary: null,
            back,
            reason: null,
          }
        : {
            primary: { title: "Şimdilik geç", kind: "secondary", enabled: true, action: "skip" },
            secondary: null,
            back,
            reason: null,
          };
  }
}

// --- live conditions ---------------------------------------------------------------------------

/** At least one AI that can produce: Claude signed in, Gemini ready, or another provider ready. */
export function aiReady(input: {
  claude?: ClaudeAccountStatus | null;
  gemini?: string | null;
  providers?: readonly { state: string }[] | null;
}): boolean {
  if (input.claude === "signed_in") return true;
  if (input.gemini === "ready") return true;
  return (input.providers ?? []).some((p) => p.state === "ready");
}

/** Every tool that is not optional is in place (null / empty: the worker never reported). */
export function toolsReady(
  tools: readonly { optional: boolean; state: string }[] | null | undefined,
): boolean | undefined {
  if (!tools || tools.length === 0) return undefined;
  return tools
    .filter((t) => !t.optional)
    .every((t) => t.state === "installed" || t.state === "outdated");
}

/** The home folder as "~" (macOS `/Users/<ad>`, Windows `C:\Users\<ad>`), for showing a path. */
export function displayPath(path: string): string {
  return path
    .replace(/^\/Users\/[^/]+(?=\/|$)/, "~")
    .replace(/^[A-Za-z]:\\Users\\[^\\]+(?=\\|$)/, "~");
}

// --- the last page's summary --------------------------------------------------------------------

/** Where a step that is not done can be finished later. */
export const LATER_PLACE: Partial<Record<OnboardingStep, string>> = {
  ai: "Ayarlar → Yapay zekâ",
  tools: "Ayarlar → Gelişmiş → Araçlar",
  brand: "Markalar",
  social: "Ayarlar → Hesaplar",
  phone: "Ayarlar → Cihazlar",
};

const SUMMARY_TEXT: Partial<Record<OnboardingStep, { ok: string; missing: string }>> = {
  folder: { ok: "Çıktı klasörü seçildi", missing: "Çıktı klasörü seçilmedi" },
  ai: {
    ok: "Yapay zekâ bağlı",
    missing: "Yapay zekâ bağlanmadı: bağlamadan üretim yapılamaz",
  },
  tools: { ok: "Araçlar hazır", missing: "Eksik araçlar var" },
  brand: { ok: "İlk marka hazır", missing: "Marka eklenmedi" },
  social: { ok: "Sosyal hesap bağlı", missing: "Sosyal hesap bağlanmadı" },
  phone: { ok: "iPhone bağlı", missing: "iPhone bağlanmadı" },
};

export interface SummaryLine {
  step: OnboardingStep;
  status: StepStatus;
  text: string;
  /** Where to finish it later (a step not done). */
  later: string | null;
}

/** The last page: every step between the first and the last, done or not (and where to finish). */
export function summaryLines(
  steps: OnboardingStep[],
  live: LiveConditions,
  state: OnboardingState,
): SummaryLine[] {
  return steps
    .filter((step) => stepInfo(step).requirement !== "info")
    .map((step) => {
      const status = stepStatus(step, live, state);
      const text = SUMMARY_TEXT[step] ?? { ok: stepTitle(step), missing: stepTitle(step) };
      return {
        step,
        status,
        text: status === "done" ? text.ok : text.missing,
        later: status === "done" ? null : (LATER_PLACE[step] ?? null),
      };
    });
}

// --- the main screen's "Kurulumu tamamla" -------------------------------------------------------

/** The skipped steps worth a reminder (the phone is a convenience, not a gap). */
export const REMINDER_STEPS = ["ai", "tools", "brand", "social"] as const;
export type ReminderStep = (typeof REMINDER_STEPS)[number];

export interface ReminderItem {
  step: ReminderStep;
  text: string;
  action: string;
}

const REMINDER_TEXT: Record<ReminderStep, { text: string; action: string }> = {
  ai: { text: "Yapay zekâ bağlanmadı: bağlamadan üretim yapılamaz.", action: "Bağla" },
  tools: { text: "Görsel ve video için gereken araçlar eksik.", action: "Kur" },
  brand: { text: "Henüz marka yok: içerikler bir markaya üretilir.", action: "Marka ekle" },
  social: { text: "Sosyal hesap bağlanmadı: yayın için gerekli.", action: "Hesap bağla" },
};

/**
 * The list under the empty chat: after the guide was finished or closed, the important steps
 * that were skipped and are still missing (a step done since then drops out). Nothing for an
 * owner who never ran this guide, and nothing once the list was closed.
 */
export function reminderItems(state: OnboardingState, live: LiveConditions): ReminderItem[] {
  if (!(state.completed || state.skipped) || state.reminderDismissed) return [];
  return REMINDER_STEPS.filter((step) => {
    if (!state.skippedSteps.includes(step)) return false;
    // Only what is known to be missing: an unknown state (the worker not up yet) says nothing.
    if (live[step] !== false) return false;
    // Accounts belong to a brand: without one, "Marka ekle" says it all.
    return step !== "social" || live.brand === true;
  }).map((step) => ({ step, ...REMINDER_TEXT[step] }));
}

// --- the brand form ------------------------------------------------------------------------------

export const LANGUAGES: { tag: string; label: string }[] = [
  { tag: "tr", label: "Türkçe" },
  { tag: "en", label: "İngilizce" },
  { tag: "de", label: "Almanca" },
  { tag: "fr", label: "Fransızca" },
  { tag: "es", label: "İspanyolca" },
  { tag: "it", label: "İtalyanca" },
  { tag: "ar", label: "Arapça" },
  { tag: "ru", label: "Rusça" },
];

export function languageLabel(tag: string): string {
  return LANGUAGES.find((l) => l.tag === tag)?.label ?? tag;
}

/** Why "Markayı oluştur" is disabled, or null. */
export function brandProblem(name: string, slug: string): string | null {
  if (!name.trim()) return "Marka adını yaz.";
  if (slug.length < 2 || slug !== slugify(slug)) {
    return "Kısa ad yalnızca küçük harf, rakam ve tire içerebilir.";
  }
  return null;
}

/** `@handle` for Instagram (BrandSettingsModel.normalizedHandle). */
export function normalizedHandle(raw: string): string {
  const handle = raw.trim();
  if (!handle) return "";
  return (handle.startsWith("@") ? handle : `@${handle}`).slice(0, 100);
}
