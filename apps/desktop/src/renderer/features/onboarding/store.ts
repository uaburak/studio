// Whether the first-run guide is shown, how (the whole guide, or the output folder step alone),
// and the step a reopen asked for. Its progress (completed / skipped / step / done and skipped
// steps) lives in the desktop settings.
import { create } from "zustand";
import { useAppStore } from "../../state/app-store.ts";
import type { SectionId } from "../settings/catalog.ts";
import { openSettings } from "../settings/store.ts";
import type { OnboardingStep, SheetMode } from "./model.ts";

interface OnboardingSheetState {
  open: boolean;
  mode: SheetMode;
  /** Set by `openOnboarding(step)`; the sheet starts there. */
  requested: OnboardingStep | null;
  /** Bumped on every open (the sheet re-reads where to start). */
  openId: number;
  /**
   * The guide stepped aside for Ayarlar ("Ayarlar → Hesaplar'da bağla"): it comes back at this
   * step when Ayarlar closes.
   */
  resumeAfterSettings: OnboardingStep | null;
  /**
   * The owner's output folder is missing (kept by the sheet): how the guide opens for it (the
   * whole guide, or the folder step alone); null when there is a folder or none applies. Until
   * one is chosen the guide cannot be closed and the tour waits.
   */
  folderGate: SheetMode | null;
  setOpen(open: boolean): void;
}

export const useOnboardingSheet = create<OnboardingSheetState>((set) => ({
  open: false,
  mode: "full",
  requested: null,
  openId: 0,
  resumeAfterSettings: null,
  folderGate: null,
  setOpen(open) {
    set({ open, ...(open ? {} : { requested: null }) });
  },
}));

export function openOnboarding(step?: OnboardingStep, mode: SheetMode = "full"): void {
  const s = useOnboardingSheet.getState();
  useOnboardingSheet.setState({
    open: true,
    mode,
    requested: step ?? null,
    openId: s.openId + 1,
    resumeAfterSettings: null,
  });
}

export function isOnboardingOpen(): boolean {
  return useOnboardingSheet.getState().open;
}

/**
 * Yardım → Kurulumu yeniden göster: the guide from where it stopped — or, while the output
 * folder is missing, the way the folder rule opens it.
 */
export function reopenOnboarding(): void {
  const s = useOnboardingSheet.getState();
  if (s.open) return;
  if (s.folderGate) openOnboarding("folder", s.folderGate);
  else openOnboarding();
}

/**
 * Opens Ayarlar at `section` from the guide; the guide hides meanwhile and comes back at `step`
 * when Ayarlar closes (its progress is saved already).
 */
export function openSettingsFromGuide(section: SectionId, step: OnboardingStep): void {
  useOnboardingSheet.setState({ open: false, requested: null, resumeAfterSettings: step });
  openSettings(section);
  const off = useAppStore.subscribe((state, prev) => {
    if (prev.settingsOpen && !state.settingsOpen) {
      off();
      const back = useOnboardingSheet.getState().resumeAfterSettings;
      if (back) openOnboarding(back);
    }
  });
}
