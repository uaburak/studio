// "Kurulumu tamamla" under the empty chat: after the guide, the important steps that were
// skipped and are still missing (an AI, the tools, a brand, an account), each with its way to
// finish. A step done since drops out; ✕ hides the list for good (the guide stays in Yardım).
import { CircleDashed, X } from "lucide-react";
import type { OnboardingState } from "../../../shared/ipc.ts";
import { Button, IconButton } from "../../components/ui/controls.tsx";
import { isWeb } from "../../lib/platform.ts";
import { useSettings } from "../../state/studio.tsx";
import { isOwner } from "../access/access.ts";
import { useAccess } from "../access/use-access.tsx";
import { openSettings } from "../settings/store.ts";
import { useLiveConditions } from "./live.ts";
import { onboardingView, REMINDER_STEPS, type ReminderStep, reminderItems } from "./model.ts";
import { openOnboarding } from "./store.ts";

/** Something may be worth a reminder (cheap: the saved progress alone). */
export function mayRemind(state: OnboardingState): boolean {
  if (!(state.completed || state.skipped) || state.reminderDismissed) return false;
  return REMINDER_STEPS.some((step) => state.skippedSteps.includes(step));
}

function finishStep(step: ReminderStep): void {
  if (step === "social") openSettings("accounts");
  else openOnboarding(step);
}

export function SetupReminder() {
  const { settings } = useSettings();
  const state = onboardingView(settings.onboarding);
  // The web app has no guide; nothing to ask before the saved progress says so.
  if (isWeb() || !mayRemind(state)) return null;
  return <ReminderCard state={state} />;
}

function ReminderCard({ state }: { state: OnboardingState }) {
  const { update } = useSettings();
  const owner = isOwner(useAccess());
  const live = useLiveConditions();
  const items = reminderItems(state, live);
  if (!owner || items.length === 0) return null;
  return (
    <section
      aria-label="Kurulumu tamamla"
      className="glass mt-6 w-full max-w-[460px] animate-fade-in rounded-[14px] px-4 pt-3 pb-2"
    >
      <div className="flex items-center gap-2">
        <h2 className="flex-1 text-body font-semibold text-fg">Kurulumu tamamla</h2>
        <IconButton
          icon={<X size={14} strokeWidth={1.75} />}
          label="Hatırlatmayı kapat"
          size={24}
          tooltip={false}
          onClick={() => update({ onboarding: { ...state, reminderDismissed: true } })}
        />
      </div>
      <ul className="mt-1 flex flex-col">
        {items.map((item) => (
          <li
            key={item.step}
            className="flex items-center gap-2.5 border-b border-hairline py-2 last:border-b-0"
          >
            <CircleDashed
              size={15}
              strokeWidth={1.5}
              className="shrink-0 text-fg-3"
              aria-hidden="true"
            />
            <span className="min-w-0 flex-1 text-body text-fg-2">{item.text}</span>
            <Button size="sm" onClick={() => finishStep(item.step)}>
              {item.action}
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}
