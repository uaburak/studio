// What the window shows for who is signed in (features/access):
// - cloud mode's session ended → the sign-in screen, full window (nothing of the last account);
// - a customer (`client`) → the customer's own simple app (features/client);
// - the owner and an Admin → the app (the Admin's sections trimmed inside it);
// - the owner in the web app → only the "Mac'e bağlı değil" surface (features/mac-off): the cloud's
//   publish calendar and one cloud chat, as on the iPhone while the Mac is off (Mac-first plan of
//   2026-12-04: Studio's data is on the Mac, the cloud's copy is not shown). An Admin keeps the
//   app, as on the iPhone. The Mac app never shows it;
// - an account whose Mac needs another start (the owner runs the worker here, others do not) →
//   one line and a restart button;
// - the web app opened on `/oauth-done` (back from Facebook Login / LinkedIn OAuth,
//   lib/web-oauth-return.ts) → the connect result (features/accounts/oauth-done.tsx), once signed
//   in, then Ayarlar → Hesaplar with the flow.
// Ayarlar → Bulut can open the sign-in screen over the app too (local mode's setup).
import { lazy, Suspense, useState } from "react";
import { AccessWatcher, useAccess } from "../../features/access/use-access.tsx";
import { OAuthDoneScreen } from "../../features/accounts/oauth-done.tsx";
import { webAccounts } from "../../features/accounts/use-accounts.ts";
import { AuthScreen } from "../../features/cloud/auth-screen.tsx";
import { closeCloudLogin, useCloudPrompts } from "../../features/cloud/store.ts";
import { openSettings } from "../../features/settings/store.ts";
import { bridge } from "../../lib/bridge.ts";
import { isWeb } from "../../lib/platform.ts";
import { pendingWebInvite } from "../../lib/web-invite.ts";
import { useWebLayout } from "../../lib/web-layout.ts";
import { clearOAuthReturn, currentOAuthReturn } from "../../lib/web-oauth-return.ts";
import { useHost } from "../../state/studio.tsx";
import { Button, Spinner } from "../ui/controls.tsx";
import { AppShell } from "./app-shell.tsx";

const ClientApp = lazy(() => import("../../features/client/client-app.tsx"));
const OwnerWebApp = lazy(() => import("../../features/mac-off/owner-web-app.tsx"));

/** The owner in the web app gets the "Mac'e bağlı değil" surface instead of the app. */
export function showsMacOffSurface(web: boolean, role: string | undefined): boolean {
  return web && role === "owner";
}

function Centered({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex h-full w-full flex-col bg-page">
      <div className="drag h-11 shrink-0" />
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-8 text-center">
        {children}
      </div>
    </div>
  );
}

export function AppRoot() {
  const host = useHost();
  const access = useAccess();
  const loginOpen = useCloudPrompts((s) => s.loginOpen);
  const cloud = host?.cloud;
  // The web app's layout (desktop / phone) on the root element for the stylesheet.
  useWebLayout();
  // The web app (lib/web-invite.ts): an invite link it was opened with, read once.
  const [invite] = useState(() => (isWeb() ? pendingWebInvite() : null));
  // The web app opened on `/oauth-done` (read once at start; the address is clean already).
  const [oauthReturn, setOAuthReturn] = useState(() => (isWeb() ? currentOAuthReturn() : null));

  let body: React.ReactNode;
  if (cloud?.state === "auth_required") {
    body = <AuthScreen mode="relogin" url={cloud.url} email={cloud.email} inviteCode={invite} />;
  } else if (isWeb() && (!cloud || cloud.state === "connecting")) {
    // The web app reads its session first: nothing of the app before it is known.
    body = (
      <Centered>
        <Spinner />
      </Centered>
    );
  } else if (
    cloud &&
    access.ready &&
    (access.role === "owner") !== ((cloud.role ?? "owner") === "owner")
  ) {
    body = (
      <Centered>
        <p className="max-w-[420px] text-body text-fg-2">
          {`Bu hesap (${access.roleLabel}) için Studio yeniden başlamalı.`}
        </p>
        <Button variant="primary" onClick={() => void bridge().cloud?.relaunch()}>
          Yeniden başlat
        </Button>
      </Centered>
    );
  } else if (cloud && showsMacOffSurface(isWeb(), access.role)) {
    body = (
      <Suspense
        fallback={
          <Centered>
            <Spinner />
          </Centered>
        }
      >
        <OwnerWebApp />
      </Suspense>
    );
  } else if (oauthReturn && cloud && cloud.role !== "client" && access.role !== "client") {
    body = (
      <OAuthDoneScreen
        value={oauthReturn}
        onDone={(flow, view) => {
          clearOAuthReturn();
          setOAuthReturn(null);
          const accounts = webAccounts();
          if (accounts && flow) void accounts.resume(flow);
          else if (accounts && view.tone === "error") accounts.report(view.lines[0] ?? view.title);
          openSettings("accounts");
        }}
      />
    );
  } else if (cloud && access.role === "client") {
    body = (
      <Suspense
        fallback={
          <Centered>
            <Spinner />
          </Centered>
        }
      >
        <ClientApp />
      </Suspense>
    );
  } else {
    body = <AppShell />;
  }

  return (
    <>
      <AccessWatcher />
      {body}
      {loginOpen && cloud?.state !== "auth_required" && (
        <AuthScreen
          mode={cloud ? "relogin" : "setup"}
          {...(cloud ? { url: cloud.url, email: cloud.email } : {})}
          onClose={closeCloudLogin}
        />
      )}
    </>
  );
}
