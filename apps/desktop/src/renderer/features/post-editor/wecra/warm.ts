// Wecra's engine readied before the first post opens (prefetch.ts `warmEditor`, while the app is
// idle): its WebAssembly module is compiled and instantiated once per page — Wecra keeps it for
// every editor after (engine/loadEngine.ts) — so the first "Düzenle" only creates an engine on it.
import { loadEngine } from "@/engine/loadEngine";

export async function warmEngine(): Promise<void> {
  await loadEngine();
}
