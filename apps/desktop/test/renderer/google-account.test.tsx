// The computer's Google sign-in on the page (features/directory/google-account.tsx): the button
// while signed out, the account once signed in, nothing in cloud mode.
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GoogleAccountCard } from "../../src/renderer/features/directory/google-account.tsx";
import { createFallbackBridge, setBridge } from "../../src/renderer/lib/bridge.ts";
import type { DirectoryBridge, DirectoryView } from "../../src/shared/directory-ipc.ts";

const SIGNED_OUT: DirectoryView = {
  available: true,
  state: "signed_out",
  account: null,
  computerName: null,
  managedTunnel: null,
  detail: null,
};

function fakeDirectory(initial: DirectoryView) {
  let listener: ((view: DirectoryView) => void) | null = null;
  const signedIn: DirectoryView = {
    ...initial,
    state: "signed_in",
    account: { email: "ayse@studio.test", name: "Ayşe", picture: null },
    computerName: "Ayşe'nin Mac'i",
  };
  const bridge: DirectoryBridge = {
    view: vi.fn(async () => initial),
    signIn: vi.fn(async () => {
      listener?.(signedIn);
      return { ok: true as const, view: signedIn };
    }),
    cancel: vi.fn(async () => undefined),
    signOut: vi.fn(async () => ({ ok: true as const, view: initial })),
    onChange: (l) => {
      listener = l;
      return () => {
        listener = null;
      };
    },
  };
  return bridge;
}

afterEach(() => setBridge(undefined));

describe("GoogleAccountCard", () => {
  it("offers Google sign-in, then shows the account", async () => {
    const directory = fakeDirectory(SIGNED_OUT);
    setBridge({ ...createFallbackBridge(), directory });
    render(<GoogleAccountCard />);
    const button = await screen.findByRole("button", { name: /Google ile giriş yap/ });
    await userEvent.click(button);
    expect(directory.signIn).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getByText("Ayşe")).toBeTruthy());
    expect(screen.getByText(/ayse@studio\.test/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Google ile giriş yap/ })).toBeNull();
  });

  it("shows nothing where the directory is not available", async () => {
    const directory = fakeDirectory({ ...SIGNED_OUT, available: false });
    setBridge({ ...createFallbackBridge(), directory });
    const { container } = render(<GoogleAccountCard />);
    await waitFor(() => expect(directory.view).toHaveBeenCalled());
    expect(container.textContent).toBe("");
  });

  it("asks to sign in again when the session ended", async () => {
    const directory = fakeDirectory({
      ...SIGNED_OUT,
      state: "expired",
      account: { email: "ayse@studio.test", name: "Ayşe", picture: null },
      detail: "Google oturumu sona erdi.",
    });
    setBridge({ ...createFallbackBridge(), directory });
    render(<GoogleAccountCard />);
    expect(await screen.findByRole("button", { name: /yeniden giriş yap/ })).toBeTruthy();
    expect(screen.getByText("Google oturumu sona erdi.")).toBeTruthy();
  });
});
