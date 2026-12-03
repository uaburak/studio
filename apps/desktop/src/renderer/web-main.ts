// The web app's entry (apps/web, Aşama 6): this renderer, unchanged, on the web platform
// (lib/web-platform.ts: the cookie session and its CSRF token, cloud mode, no Electron). The
// platform goes in first, then the app (main.tsx) as in the Mac app. The Electron build never
// loads this file (its inputs are index.html and canvas-runner.html).
import { installWebPlatform } from "./lib/web-platform.ts";

installWebPlatform();
void import("./main.tsx");
