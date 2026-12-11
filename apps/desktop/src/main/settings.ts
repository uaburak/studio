// Persisted preferences of the desktop app: one JSON file in the state directory
// (`desktop-settings.json`), written atomically. Unknown or broken values fall back to the
// defaults, so an older or hand-edited file never stops the app.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import type {
  AgentChoiceValue,
  Appearance,
  DesktopSettings,
  OnboardingState,
  SessionState,
  SettingsPatch,
} from "../shared/ipc.ts";
import { OUTPUT_FOLDER_MAX_LENGTH } from "../shared/output-folder.ts";

export function defaultSettings(repoPath: string): DesktopSettings {
  return {
    hostEnabled: true,
    // "Aynı Wi-Fi" and "Uzaktan erişim" (right panel): off until the owner turns one on; with
    // both off nothing outside this Mac reaches it (no gateway, Bonjour, tunnel or pairing).
    lanEnabled: false,
    repoPath,
    remoteControlEnabled: false,
    // No default: the owner types the tunnel's public hostname in Ayarlar → Gelişmiş.
    remoteHostname: "",
    ownerName: "",
    appearance: "system",
    notificationsEnabled: true,
    keepAwake: true,
    alwaysAwake: false,
    agent: { last: null, conversations: {} },
    session: {
      sidebarPresented: true,
      sidebarWidth: 265,
      panelPresented: false,
      panelPane: "details",
      panelExpanded: false,
      panelWidth: 357,
      route: "new",
      currentBrandId: null,
      chatScope: "general",
      collapsedGroups: [],
    },
    settingsSection: "",
    onboarding: {
      completed: false,
      skipped: false,
      step: "welcome",
      doneSteps: [],
      skippedSteps: [],
      reminderDismissed: false,
    },
    // Chosen in the first-run guide (it asks before anything else) or Ayarlar → Genel.
    outputFolder: "",
  };
}

const bool = (value: unknown, fallback: boolean) => (typeof value === "boolean" ? value : fallback);
const str = (value: unknown, fallback: string) => (typeof value === "string" ? value : fallback);
/** A whole number within [min, max], else the fallback (side panel widths). */
const width = (value: unknown, fallback: number, min: number, max: number) =>
  typeof value === "number" && Number.isFinite(value)
    ? Math.round(Math.min(max, Math.max(min, value)))
    : fallback;

function choice(value: unknown): AgentChoiceValue | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  return typeof v.model === "string" && typeof v.effort === "string"
    ? { model: v.model, effort: v.effort }
    : null;
}

/** Keep what is valid, default the rest. */
export function normalizeSettings(raw: unknown, defaults: DesktopSettings): DesktopSettings {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const appearance: Appearance = ["system", "light", "dark"].includes(r.appearance as string)
    ? (r.appearance as Appearance)
    : defaults.appearance;
  const agentRaw = (r.agent && typeof r.agent === "object" ? r.agent : {}) as Record<
    string,
    unknown
  >;
  const conversations: Record<string, AgentChoiceValue> = {};
  if (agentRaw.conversations && typeof agentRaw.conversations === "object") {
    for (const [id, value] of Object.entries(agentRaw.conversations as Record<string, unknown>)) {
      const c = choice(value);
      if (c) conversations[id] = c;
    }
  }
  const s = (r.session && typeof r.session === "object" ? r.session : {}) as Record<
    string,
    unknown
  >;
  const d = defaults.session;
  const session: SessionState = {
    sidebarPresented: bool(s.sidebarPresented, d.sidebarPresented),
    sidebarWidth: width(s.sidebarWidth, d.sidebarWidth, 200, 420),
    panelPresented: bool(s.panelPresented, d.panelPresented),
    panelPane: str(s.panelPane, d.panelPane),
    panelExpanded: bool(s.panelExpanded, d.panelExpanded),
    panelWidth: width(s.panelWidth, d.panelWidth, 300, 720),
    route: str(s.route, d.route),
    currentBrandId: typeof s.currentBrandId === "string" ? s.currentBrandId : null,
    // Sessions saved before the switch: Marka when a brand was picked, else Genel.
    chatScope:
      s.chatScope === "general" || s.chatScope === "brand"
        ? s.chatScope
        : typeof s.currentBrandId === "string"
          ? "brand"
          : d.chatScope,
    collapsedGroups: Array.isArray(s.collapsedGroups)
      ? s.collapsedGroups.filter((x): x is string => typeof x === "string")
      : [],
  };
  return {
    hostEnabled: bool(r.hostEnabled, defaults.hostEnabled),
    lanEnabled: bool(r.lanEnabled, defaults.lanEnabled),
    repoPath: str(r.repoPath, defaults.repoPath) || defaults.repoPath,
    remoteControlEnabled: bool(r.remoteControlEnabled, defaults.remoteControlEnabled),
    remoteHostname: str(r.remoteHostname, defaults.remoteHostname),
    ownerName: str(r.ownerName, defaults.ownerName),
    appearance,
    notificationsEnabled: bool(r.notificationsEnabled, defaults.notificationsEnabled),
    keepAwake: bool(r.keepAwake, defaults.keepAwake),
    alwaysAwake: bool(r.alwaysAwake, defaults.alwaysAwake),
    agent: { last: choice(agentRaw.last), conversations },
    session,
    settingsSection: str(r.settingsSection, defaults.settingsSection),
    onboarding: onboardingState(r.onboarding, defaults.onboarding),
    outputFolder: outputFolderPath(r.outputFolder),
  };
}

/**
 * The saved output folder: an absolute path of this computer, else "" (not chosen). A relative,
 * over-long or control-character path is never a folder the picker returned.
 */
export function outputFolderPath(value: unknown): string {
  if (typeof value !== "string") return "";
  const path = value.trim();
  if (!path || path.length > OUTPUT_FOLDER_MAX_LENGTH) return "";
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused
  if (/[\u0000-\u001f]/.test(path)) return "";
  return isAbsolute(path) ? path : "";
}

/** Step ids of the first-run guide: short strings, each once, at most a handful. */
function stepList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const id = item.trim();
    if (!id || id.length > 40 || out.includes(id)) continue;
    out.push(id);
    if (out.length >= 32) break;
  }
  return out;
}

function onboardingState(value: unknown, fallback: OnboardingState): OnboardingState {
  const o = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  return {
    completed: bool(o.completed, fallback.completed),
    skipped: bool(o.skipped, fallback.skipped),
    step: str(o.step, fallback.step),
    doneSteps: Array.isArray(o.doneSteps) ? stepList(o.doneSteps) : [...fallback.doneSteps],
    skippedSteps: Array.isArray(o.skippedSteps)
      ? stepList(o.skippedSteps)
      : [...fallback.skippedSteps],
    reminderDismissed: bool(o.reminderDismissed, fallback.reminderDismissed),
  };
}

/**
 * One-time move to the phone switches of 2026-12-04 (Mac öncelikli plan, Aşama 2): a file written
 * before them (no `alwaysAwake` yet) had "Yerel ağdan erişim" on by default. Both connection
 * switches start off once; the owner turns on what he needs in the right panel.
 */
export function migrateSettings(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const r = raw as Record<string, unknown>;
  if (Object.keys(r).length === 0 || "alwaysAwake" in r) return raw;
  return { ...r, lanEnabled: false, remoteControlEnabled: false, alwaysAwake: false };
}

export function applyPatch(current: DesktopSettings, patch: SettingsPatch): DesktopSettings {
  const { agent, session, onboarding, ...rest } = patch;
  return {
    ...current,
    ...rest,
    // A page that sends only some of the guide's fields keeps the others.
    onboarding: onboarding ? { ...current.onboarding, ...onboarding } : current.onboarding,
    agent: {
      last: agent?.last !== undefined ? agent.last : current.agent.last,
      conversations: agent?.conversations
        ? { ...current.agent.conversations, ...agent.conversations }
        : current.agent.conversations,
    },
    session: { ...current.session, ...session },
  };
}

export class SettingsStore {
  private value: DesktopSettings;
  private listeners = new Set<(settings: DesktopSettings) => void>();

  constructor(
    private readonly file: string,
    private readonly defaults: DesktopSettings,
  ) {
    let raw: unknown = {};
    try {
      raw = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      raw = {};
    }
    const migrated = migrateSettings(raw);
    this.value = normalizeSettings(migrated, defaults);
    if (migrated !== raw) {
      try {
        this.save();
      } catch {
        // read-only state folder: the migration runs again next time
      }
    }
  }

  get(): DesktopSettings {
    return this.value;
  }

  update(patch: SettingsPatch): DesktopSettings {
    this.value = normalizeSettings(applyPatch(this.value, patch), this.defaults);
    this.save();
    for (const listener of this.listeners) listener(this.value);
    return this.value;
  }

  /** Re-reads `desktop-settings.json` from disk (e.g. after restoring a backup) and notifies listeners. */
  reload(): DesktopSettings {
    let raw: unknown = {};
    try {
      raw = JSON.parse(readFileSync(this.file, "utf8"));
    } catch {
      raw = {};
    }
    this.value = normalizeSettings(migrateSettings(raw), this.defaults);
    for (const listener of this.listeners) listener(this.value);
    return this.value;
  }

  onChange(listener: (settings: DesktopSettings) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private save(): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.value, null, 2)}\n`);
    renameSync(tmp, this.file);
  }
}
