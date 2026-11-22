// The chat demo ("/demo", features/chat-demo) uses ids that start with `demo-`; nothing with such
// an id exists on the server. Openers that would read it from the API say so instead.
import { useAppStore } from "../state/app-store.ts";

export const DEMO_ID_PREFIX = "demo-";

export function isDemoId(id: string | null | undefined): boolean {
  return typeof id === "string" && id.startsWith(DEMO_ID_PREFIX);
}

/** True (and a short notice) when `id` belongs to the demo: the caller does nothing else. */
export function refuseDemoId(id: string | null | undefined): boolean {
  if (!isDemoId(id)) return false;
  useAppStore.getState().showToast({ message: "Test senaryosu · gerçek veri yok" });
  return true;
}
