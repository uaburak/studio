// "/demo" (or "/test") in a chat: a test conversation that builds itself, one step every two
// seconds, in the real ChatView (same turns, frames, task list and cards as a real chat). Its
// pictures and posts are the brand's own (cast.ts reads them once; nothing is written), its
// conversation lives only on this page: the controller reads the local engine through a fake
// ApiClient (no worker, no cost), its jobs are the engine's, it is not in the sidebar, and it is
// gone when the view is left.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ChatView } from "../../components/chat/chat-view.tsx";
import { Button, SegmentedControl, TagPill } from "../../components/ui/controls.tsx";
import { ApiContext, registerLocalAssetUrls } from "../../lib/api.ts";
import { FALLBACK_CHOICE } from "../../lib/models.ts";
import { ConversationController } from "../../state/conversation.ts";
import { LocalConversationProvider, LocalJobsProvider } from "../../state/studio.tsx";
import { loadCast } from "./cast.ts";
import type { DemoEngine } from "./engine.ts";
import { createDemoClient } from "./fake-client.ts";
import { DemoPlayer, type DemoSpeed } from "./player.ts";
import { buildScript } from "./scenario.ts";
import { type DemoConnection, demoImageUrls } from "./script.ts";

const CONNECTION_LABEL: Record<DemoConnection, string | null> = {
  connecting: "Bağlanıyor…",
  live: null,
  waiting: "Bağlantı koptu · yeniden deneniyor",
  polling: "Yeniden bağlanıyor…",
};

export function DemoChat({
  onExit,
  player: given,
  autoplay = true,
  brandId = null,
}: {
  onExit?: () => void;
  player?: DemoPlayer;
  /** false (the chat lab): the script waits at step 0 and moves on Bir adım. */
  autoplay?: boolean;
  /** The brand whose pictures and posts play (null: gradient tiles). */
  brandId?: string | null;
}) {
  const root = useRef<HTMLDivElement | null>(null);
  const api = useContext(ApiContext);
  const [player, setPlayer] = useState<DemoPlayer | null>(
    () => given ?? (brandId && api ? null : new DemoPlayer({ root: () => root.current })),
  );

  // The brand's cast, read once; whatever fails to load plays with tiles.
  useEffect(() => {
    if (player || !api || !brandId) return;
    let live = true;
    const start = (script?: ReturnType<typeof buildScript>) => {
      if (live) setPlayer(new DemoPlayer({ root: () => root.current, script }));
    };
    loadCast(api, brandId).then(
      (cast) => start(buildScript(cast)),
      () => start(),
    );
    return () => {
      live = false;
    };
  }, [player, api, brandId]);

  if (!player) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 text-footnote text-fg-3">
        <TagPill tone="accent">Test senaryosu</TagPill>
        <span aria-live="polite">Markanın görselleri ve postları okunuyor…</span>
      </div>
    );
  }
  return <DemoStage player={player} autoplay={autoplay} onExit={onExit} root={root} />;
}

function DemoStage({
  player,
  autoplay,
  onExit,
  root,
}: {
  player: DemoPlayer;
  autoplay: boolean;
  onExit?: () => void;
  root: React.RefObject<HTMLDivElement | null>;
}) {
  const snapshot = useSyncExternalStore(player.subscribe, player.getSnapshot);

  useEffect(() => {
    const undo = registerLocalAssetUrls(demoImageUrls(player.script));
    if (autoplay) player.play();
    return () => {
      player.stop();
      undo();
    };
  }, [player, autoplay]);

  const connection = CONNECTION_LABEL[snapshot.engine.connection];
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <section
        aria-label="Test senaryosu"
        className="flex shrink-0 flex-wrap items-center justify-center gap-x-2 gap-y-1 px-6 pt-2 text-footnote text-fg-2"
      >
        <TagPill tone="accent">
          {player.script.real
            ? "Test senaryosu · hiçbir şey kaydedilmez"
            : "Test senaryosu · gerçek veri yok"}
        </TagPill>
        <span className="tabular-nums" aria-live="polite">
          {snapshot.finished ? "Bitti" : `Adım ${snapshot.index} / ${snapshot.total}`}
        </span>
        {connection && (
          <span className="max-w-[140px] truncate text-fg-3" title={connection}>
            {connection}
          </span>
        )}
        {snapshot.playing ? (
          <Button size="sm" variant="secondary" onClick={() => player.stop()}>
            Durdur
          </Button>
        ) : (
          !snapshot.finished && (
            <Button size="sm" variant="secondary" onClick={() => player.play()}>
              Devam et
            </Button>
          )
        )}
        {!snapshot.finished && (
          <Button size="sm" variant="secondary" onClick={() => player.step()}>
            Bir adım
          </Button>
        )}
        <Button size="sm" variant="secondary" onClick={() => player.restart(autoplay)}>
          Baştan
        </Button>
        <SegmentedControl<string>
          label="Hız"
          value={String(snapshot.speed)}
          onChange={(value) => player.setSpeed(Number(value) as DemoSpeed)}
          options={[
            { value: "0.5", label: "0.5×" },
            { value: "1", label: "1×" },
            { value: "2", label: "2×" },
          ]}
        />
        {onExit && (
          <Button size="sm" variant="ghost" onClick={onExit}>
            Kapat
          </Button>
        )}
      </section>
      <div ref={root} data-chat-demo="" className="relative flex min-h-0 flex-1 flex-col">
        <DemoSession key={snapshot.generation} engine={snapshot.engine} />
      </div>
    </div>
  );
}

/** One run of the script: its own client, query cache, job list and conversation controller. */
function DemoSession({ engine }: { engine: DemoEngine }) {
  const client = useMemo(() => createDemoClient(engine), [engine]);
  const queryClient = useMemo(
    () =>
      new QueryClient({
        defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
      }),
    [],
  );
  const controller = useMemo(
    () =>
      new ConversationController(engine.conversationId, client, {
        choice: () => FALLBACK_CHOICE,
        saveChoice: () => undefined,
      }),
    [engine, client],
  );
  useEffect(() => {
    controller.start();
    return () => controller.stop();
  }, [controller]);
  // What a query read changed in the engine (a post got its design, a job ended, a card arrived).
  useEffect(
    () => engine.onRefresh(() => void queryClient.invalidateQueries()),
    [engine, queryClient],
  );
  useEffect(() => () => queryClient.clear(), [queryClient]);
  return (
    <ApiContext.Provider value={client}>
      <QueryClientProvider client={queryClient}>
        <LocalJobsProvider jobs={engine.jobsFeed}>
          <LocalConversationProvider value={controller}>
            <ChatView id={engine.conversationId} />
          </LocalConversationProvider>
        </LocalJobsProvider>
      </QueryClientProvider>
    </ApiContext.Provider>
  );
}
