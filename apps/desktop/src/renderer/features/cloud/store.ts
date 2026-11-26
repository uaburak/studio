// Cloud mode's two prompts (shared/cloud-ipc.ts), as one small store so any request can ask:
// - the password again (`403 reauth_required`): `requestReauth()` resolves true once
//   `POST /api/auth/reauth` worked, false when the owner cancelled; requests that ask while the
//   dialog is open wait for the same answer;
// - a new sign-in (the session expired or was revoked): `openCloudLogin()`.
import { create } from "zustand";

interface CloudPromptState {
  reauthOpen: boolean;
  loginOpen: boolean;
  waiting: ((ok: boolean) => void)[];
}

export const useCloudPrompts = create<CloudPromptState>(() => ({
  reauthOpen: false,
  loginOpen: false,
  waiting: [],
}));

export function requestReauth(): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    useCloudPrompts.setState((s) => ({ reauthOpen: true, waiting: [...s.waiting, resolve] }));
  });
}

/** The password dialog finished: every request that waited gets the answer. */
export function finishReauth(ok: boolean): void {
  const { waiting } = useCloudPrompts.getState();
  useCloudPrompts.setState({ reauthOpen: false, waiting: [] });
  for (const resolve of waiting) resolve(ok);
}

export function openCloudLogin(): void {
  useCloudPrompts.setState({ loginOpen: true });
}

export function closeCloudLogin(): void {
  useCloudPrompts.setState({ loginOpen: false });
}
