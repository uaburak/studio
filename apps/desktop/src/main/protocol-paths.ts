// Pure helpers of the `studio://` protocol handler (tested without Electron).
import { join, normalize, resolve, sep } from "node:path";

/** The file under `root` for a request path; null when it would leave `root`. */
export function resolveAppFile(root: string, pathname: string): string | null {
  const decoded = decodeURIComponent(pathname);
  const relative = normalize(decoded).replace(/^([/\\])+/, "");
  const file = resolve(root, relative || "index.html");
  if (file !== root && !file.startsWith(root + sep)) return null;
  return file;
}

/** Where the app serves Apple's device bezels (the renderer maps `/brand/device-frames/` here). */
export const DEVICE_FRAMES_PATH = "/device-frames/";
const BEZEL_FILE = /^[a-z0-9][a-z0-9-]*\.png$/;

/**
 * The bezel folder (plan Faz C): `STUDIO_DEVICE_FRAMES_DIR`; packaged (or a host folder given
 * with `STUDIO_HOST_DIR`): `<host>/device-frames` (staged by scripts/build-host.mjs); dev:
 * `apps/desktop/resources/device-frames` (`node scripts/vendor-device-frames.mjs`).
 */
export function deviceFramesDir(input: {
  isPackaged: boolean;
  resourcesPath: string;
  appPath: string;
  env?: Record<string, string | undefined>;
}): string {
  const env = input.env ?? {};
  const explicit = env.STUDIO_DEVICE_FRAMES_DIR?.trim();
  if (explicit) return explicit;
  const host = env.STUDIO_HOST_DIR?.trim();
  if (host) return join(host, "device-frames");
  return input.isPackaged
    ? join(input.resourcesPath, "host", "device-frames")
    : join(input.appPath, "resources", "device-frames");
}

/** The bezel file for a `/device-frames/<id>.png` request; null for any other path or name. */
export function resolveDeviceFrameFile(dir: string | null, pathname: string): string | null {
  if (!dir || !pathname.startsWith(DEVICE_FRAMES_PATH)) return null;
  let name: string;
  try {
    name = decodeURIComponent(pathname.slice(DEVICE_FRAMES_PATH.length));
  } catch {
    return null;
  }
  return BEZEL_FILE.test(name) ? join(dir, name) : null;
}

export function apiTargetUrl(requestUrl: string, apiPort: number): string | null {
  const url = new URL(requestUrl);
  if (!url.pathname.startsWith("/api/")) return null;
  return `http://127.0.0.1:${apiPort}${url.pathname}${url.search}`;
}

/** `scheme://host[:port]` of a URL, also for custom schemes (Node's URL says "null" for those). */
export function originOf(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.host ? `${parsed.protocol}//${parsed.host}` : null;
  } catch {
    return null;
  }
}

/**
 * Whether a request the app's own pages make must carry the owner secret (G1): HTTP or a
 * WebSocket to the local API (127.0.0.1 / localhost on its port), or, in development, the
 * renderer's own `/api/` (the Vite proxy forwards it to the API).
 */
export function needsOwnerHeader(
  url: string,
  apiPort: number | null,
  devOrigin: string | null,
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (
    apiPort !== null &&
    (parsed.protocol === "http:" || parsed.protocol === "ws:") &&
    (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") &&
    parsed.port === String(apiPort)
  ) {
    return true;
  }
  return devOrigin !== null && originOf(url) === devOrigin && parsed.pathname.startsWith("/api/");
}
