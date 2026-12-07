// The owner's name in the greeting and the sidebar (never a name written into the code):
// - "Adın" in Ayarlar first;
// - then the Google account Studio is signed in with on this computer (local mode of the desktop
//   app). There nothing else stands in: before the sign-in no name at all, never the Claude
//   account's or the Mac user's;
// - only where there is no Google account (cloud mode, the web app, the browser stand-in): the
//   Claude account's name, else the Mac user's full name.
// The sidebar's round mark shows the Google account's picture when it has one.
import { useQuery } from "@tanstack/react-query";
import { hasGoogleAccountMode, useDirectoryState } from "../features/directory/store.ts";
import { bridge } from "../lib/bridge.ts";
import { isCloudMode } from "../lib/cloud-mode.ts";
import { isWeb } from "../lib/platform.ts";
import { useHost, useJobsSnapshot, useSettings } from "./studio.tsx";

export function ownerName(input: {
  setting: string;
  /** The signed-in Google account's name (null: not signed in). */
  google?: string | null | undefined;
  /** This mode has a Google account (local desktop): no other stand-in then. */
  googleMode?: boolean;
  claude?: string | null | undefined;
  mac?: string | null | undefined;
}): string {
  const own = input.setting.trim();
  if (own) return own;
  if (input.googleMode) return input.google?.trim() || "";
  return input.claude?.trim() || input.mac?.trim() || "";
}

export interface OwnerIdentity {
  name: string;
  /** The Google account's picture (a `data:` URL), or null. */
  picture: string | null;
  /** The name used while "Adın" is empty (Ayarlar shows it as the field's placeholder). */
  fallback: string;
  /** Local mode of the desktop app: the name comes from the Google account. */
  googleMode: boolean;
}

export function useOwnerIdentity(): OwnerIdentity {
  const { settings } = useSettings();
  const { presence } = useJobsSnapshot();
  const host = useHost();
  const directory = useDirectoryState();
  const googleMode = hasGoogleAccountMode(directory, { web: isWeb(), cloud: isCloudMode(host) });
  const account = googleMode ? (directory.view?.account ?? null) : null;
  const mac = useQuery({
    queryKey: ["system", "user-name"],
    queryFn: async () => (await bridge().system?.info())?.userName ?? "",
    // The main process reads it in the background right after start: asked again later if empty.
    staleTime: 60_000,
    enabled: !googleMode && !settings.ownerName.trim() && !presence?.claude?.displayName,
  });
  const sources = {
    // A Google account always has an e-mail; its name may be empty.
    google: account ? account.name.trim() || account.email : null,
    googleMode,
    claude: presence?.claude?.displayName,
    mac: mac.data,
  };
  return {
    name: ownerName({ setting: settings.ownerName, ...sources }),
    picture: account?.picture ?? null,
    fallback: ownerName({ setting: "", ...sources }),
    googleMode,
  };
}

export function useOwnerName(): string {
  return useOwnerIdentity().name;
}
