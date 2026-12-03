// The page's line to the app (WecraWebHost.swift):
//
//   app → page   `window.wecraHost.call(name, params)` (WKWebView callAsyncJavaScript): one of the
//                handlers below, its JSON answer (or its error's message) back to the app;
//   page → app   `emit(type, payload)` (the `wecra` script message handler): progress, the
//                editor's state (selection, layers, undo, dirty), logs.
//
// Bytes cross as base64 (pictures, PNG renders, documents). HTTP never does: the page calls the
// Studio API at its own origin (`/api/…`), which the app's scheme handler forwards with the
// session it holds — the page never sees a token.

type Handler = (params: Record<string, unknown>) => unknown;

const handlers = new Map<string, Handler>();

/** `name` answers the app's calls. */
export function handle(name: string, fn: Handler): void {
  handlers.set(name, fn);
}

interface MessageHandler {
  postMessage(message: unknown): void;
}

function bridge(): MessageHandler | null {
  const w = window as unknown as {
    webkit?: { messageHandlers?: Record<string, MessageHandler | undefined> };
  };
  return w.webkit?.messageHandlers?.wecra ?? null;
}

/** A message to the app (nothing when the page runs outside it). */
export function emit(type: string, payload: Record<string, unknown> = {}): void {
  try {
    bridge()?.postMessage({ ...payload, type });
  } catch {
    // the app is going
  }
}

/** The page is in the app (not a desktop browser opened for debugging). */
export const inApp = () => bridge() !== null;

/**
 * A question to the app with its answer (the `wecraNative` reply handler: the app's drafts). A
 * page outside the app gets an error.
 */
export async function ask(type: string, payload: Record<string, unknown> = {}): Promise<unknown> {
  const w = window as unknown as {
    webkit?: {
      messageHandlers?: Record<string, { postMessage(message: unknown): Promise<unknown> } | undefined>;
    };
  };
  const handler = w.webkit?.messageHandlers?.wecraNative;
  if (!handler) throw new Error(`Uygulama yok (${type}).`);
  return handler.postMessage({ ...payload, type });
}

declare global {
  interface Uint8Array {
    toBase64?(): string;
  }
  interface Uint8ArrayConstructor {
    fromBase64?(text: string): Uint8Array;
  }
}

export function toBase64(bytes: Uint8Array): string {
  if (typeof bytes.toBase64 === "function") return bytes.toBase64();
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk)
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return btoa(binary);
}

export function fromBase64(text: string): Uint8Array {
  if (typeof Uint8Array.fromBase64 === "function") return Uint8Array.fromBase64(text);
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function describe(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  return String(error);
}

/** Thrown to the app with this text as it is (Turkish, for the user). */
export class HostError extends Error {
  override name = "HostError";
}

/** Installs `window.wecraHost` (once). */
export function installHost(): void {
  const w = window as unknown as { wecraHost?: unknown };
  if (w.wecraHost) return;
  w.wecraHost = {
    async call(name: string, params: Record<string, unknown> | null): Promise<unknown> {
      const fn = handlers.get(name);
      if (!fn) throw new HostError(`Wecra sayfasında “${name}” yok.`);
      try {
        const result = await fn(params ?? {});
        return result === undefined ? null : result;
      } catch (error) {
        // callAsyncJavaScript gives the app the error's message.
        throw new Error(describe(error).slice(0, 4_000));
      }
    },
    names: () => [...handlers.keys()],
  };
  window.addEventListener("error", (e) => emit("log", { level: "error", message: e.message }));
  window.addEventListener("unhandledrejection", (e) =>
    emit("log", { level: "error", message: describe(e.reason) }),
  );
  // The page's warnings and errors in the app's log (Debug builds print them).
  for (const level of ["error", "warn"] as const) {
    const original = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      original(...args);
      emit("log", {
        level,
        message: args.map((a) => (a instanceof Error ? a.stack ?? a.message : String(a))).join(" ").slice(0, 2_000),
      });
    };
  }
}
