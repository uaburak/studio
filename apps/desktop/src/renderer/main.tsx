import "./styles/app.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { AppRoot } from "./components/shell/app-root.tsx";
import { LiveAccessProvider } from "./features/access/use-access.tsx";
import { bridge, isElectron } from "./lib/bridge.ts";
import { useAppStore } from "./state/app-store.ts";
import { StudioProvider } from "./state/studio.tsx";

const root = document.documentElement;
if (isElectron()) root.dataset.electron = "";
// Windows: no vibrancy behind the page (styles/app.css `data-os`).
if (isElectron() && bridge().platform === "win32") root.dataset.os = "win32";

// `?theme=dark|light` forces a theme (headless checks); otherwise the system / app setting
// decides through prefers-color-scheme (main sets nativeTheme.themeSource).
const params = new URLSearchParams(window.location.search);
const theme = params.get("theme");
if (theme === "dark" || theme === "light") root.dataset.theme = theme;
if (
  import.meta.env.DEV &&
  (window.location.hash === "#/gallery" || params.get("route") === "gallery")
) {
  queueMicrotask(() => useAppStore.getState().navigate({ kind: "gallery" }));
}

const container = document.getElementById("root");
if (import.meta.env.DEV && container && params.get("demo") === "post-editor") {
  // The canvas post editor on a demo post, no host needed (dev / headless checks only).
  void import("./features/post-editor/demo/demo.tsx").then(({ PostEditorDemo }) =>
    createRoot(container).render(
      <StrictMode>
        <PostEditorDemo />
      </StrictMode>,
    ),
  );
} else if (import.meta.env.DEV && container && params.get("demo") === "client") {
  // The customer app on sample posts, no server or sign-in (features/client/demo.tsx).
  void import("./features/client/demo.tsx").then(({ ClientDemo }) =>
    createRoot(container).render(
      <StrictMode>
        <ClientDemo />
      </StrictMode>,
    ),
  );
} else if (import.meta.env.DEV && container && params.get("demo") === "chat-lab") {
  // The chat lab: live mesh gradient controls, the board's tiles, the /demo conversation.
  void import("./features/chat-lab/chat-lab.tsx").then(({ ChatLab }) =>
    createRoot(container).render(
      <StrictMode>
        <StudioProvider>
          <LiveAccessProvider>
            <ChatLab />
          </LiveAccessProvider>
        </StudioProvider>
      </StrictMode>,
    ),
  );
} else if (container) {
  createRoot(container).render(
    <StrictMode>
      <StudioProvider>
        <LiveAccessProvider>
          <AppRoot />
        </LiveAccessProvider>
      </StudioProvider>
    </StrictMode>,
  );
}
