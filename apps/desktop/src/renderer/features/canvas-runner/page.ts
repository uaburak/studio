// The hidden canvas runner page (shared/canvas-runner.ts): takes the jobs the main process hands
// it, runs them with Wecra's engine drawing into an off-screen canvas of the page (real GPU
// renders, the same exporter as the post editor), answers with the job's output or its error.
// API calls go through the app's own origin like every page of the app (the main process adds the
// owner secret); fonts come from this Mac and the brand (wecra/fonts.ts).
//
// Jobs run one after another — the hub's (one at a time) and a design session's calls the main
// process hands over directly (`canvas.session`, session.ts) — so a job never switches the fonts
// under another one's feet.
import type { BrandProfile } from "@studio/contract";
import type { CanvasRunnerBridge } from "../../../shared/canvas-runner.ts";
import { createStudioClient } from "../../lib/api.ts";
import { buildRenderKit } from "../post-editor/model/brand-kit.ts";
import { WECRA_MISSING, wecraVendored } from "../post-editor/wecra/vendored.ts";
import { browserDecodeImage } from "../wecra-import/pixel-diff.ts";
import { TurnQueue } from "./turns.ts";

function describe(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function startCanvasRunnerPage(bridge: CanvasRunnerBridge): void {
  const api = createStudioClient(() => null);
  const controllers = new Map<number, AbortController>();

  const fetchAsset = async (assetId: string): Promise<Uint8Array> => {
    const res = await fetch(api.assets.contentUrl(assetId));
    if (!res.ok) throw new Error(`Varlık okunamadı (${res.status}).`);
    return new Uint8Array(await res.arrayBuffer());
  };

  // The brand whose fonts are installed now, and when (a session's calls don't refetch them).
  let fonts: { brandId: string; at: number } | null = null;
  // One job at a time, in arrival order; a long job can hand its turn on (`yieldTurn`).
  const turns = new TurnQueue();

  // The design sessions the page holds (session.ts, loaded with the first job).
  let openSessions: () => number = () => 0;

  bridge.onCancel((id) => controllers.get(id)?.abort());
  // Answered at once (not behind the jobs): the main process asks whether the page still runs and
  // whether a design is open before it closes the page.
  bridge.onPing((id) => bridge.pong({ id, sessions: openSessions() }));
  bridge.onJob(({ id, job }) => {
    const controller = new AbortController();
    controllers.set(id, controller);
    const work = async () => {
      let release = await turns.acquire();
      try {
        if (!wecraVendored) throw new Error(WECRA_MISSING);
        controller.signal.throwIfAborted();
        // Wecra's editor stack only when a job comes (the page itself stays light); what its
        // embedding patches read is set before any of Wecra's modules runs — with this window's
        // own WebGPU fallback count (the post editor's stays the editor's).
        const { setGfxScope } = await import("../post-editor/wecra/embed.ts");
        setGfxScope("canvas-runner");
        const [{ runCanvasJob }, sessionModule, engine] = await Promise.all([
          import("./run.ts"),
          import("./session.ts"),
          import("./engine.ts"),
        ]);
        const { runSessionJob } = sessionModule;
        openSessions = sessionModule.openSessions;
        const run = job.type === "canvas.session" ? runSessionJob : runCanvasJob;
        const output = await run(job, {
          api,
          fetchAsset,
          prepareFonts: async (brandId) => {
            // A session's next call within a minute: the brand's fonts are still the ones in.
            if (
              job.type === "canvas.session" &&
              fonts?.brandId === brandId &&
              Date.now() - fonts.at < 60_000
            )
              return;
            let profile: BrandProfile | null = null;
            try {
              profile = await api.brandProfiles.current(brandId);
            } catch (error) {
              if ((error as { status?: number }).status !== 404) throw error;
            }
            engine.useBrandFonts(buildRenderKit(profile));
            fonts = { brandId, at: Date.now() };
          },
          openEditor: engine.openEditor,
          settle: engine.settle,
          // `canvas.import`: the Wecra files (main process) and the pixel difference's decoder.
          ...(window.studio?.wecraFiles ? { wecraFiles: window.studio.wecraFiles } : {}),
          decodeImage: browserDecodeImage,
          yieldTurn: async (pause) => {
            release();
            try {
              await pause;
            } catch {
              // the job sees its own cancel when it goes on
            }
            release = await turns.acquire();
            fonts = null;
          },
          signal: controller.signal,
          progress: (value, message) => bridge.progress({ id, value, message }),
        });
        bridge.done({ id, ok: true, output });
      } catch (e) {
        bridge.done({ id, ok: false, error: describe(e).slice(0, 4_000) });
      } finally {
        release();
        controllers.delete(id);
      }
    };
    void work();
  });
  bridge.ready();
}
