// "/demo" (or "/test") in a new chat: a test conversation that builds itself, one step every two
// seconds, in the real ChatView (same transcript, parts and cards as a real chat). It lives only
// on this page: its controller reads the local engine through a fake ApiClient (no API, no
// worker, no cost), it is not in the sidebar, and it is gone when the view is left.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ChatView } from "../../components/chat/chat-view.tsx";
import { Button, SegmentedControl, TagPill } from "../../components/ui/controls.tsx";
import { ApiContext, registerLocalAssetUrls } from "../../lib/api.ts";
import { FALLBACK_CHOICE } from "../../lib/models.ts";
import { ConversationController } from "../../state/conversation.ts";
import { LocalConversationProvider } from "../../state/studio.tsx";
import type { DemoEngine } from "./engine.ts";
import { createDemoClient } from "./fake-client.ts";
import { DemoPlayer, type DemoSpeed } from "./player.ts";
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
}: {
  onExit?: () => void;
  player?: DemoPlayer;
  /** false (the chat lab): the script waits at step 0 and moves on Bir adım. */
  autoplay?: boolean;
}) {
  const root = useRef<HTMLDivElement | null>(null);
  const [player] = useState(() => given ?? new DemoPlayer({ root: () => root.current }));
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
        className="flex shrink-0 flex-wrap items-center justify-center gap-2 px-6 pt-2 text-footnote text-fg-2"
      >
        <TagPill tone="accent">Test senaryosu · gerçek veri yok</TagPill>
        <span className="tabular-nums" aria-live="polite">
          {snapshot.finished ? "Bitti" : `Adım ${snapshot.index} / ${snapshot.total}`}
        </span>
        {connection && <span className="text-fg-3">{connection}</span>}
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

/** One run of the script: its own client, query cache and conversation controller. */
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
  useEffect(() => () => queryClient.clear(), [queryClient]);
  return (
    <ApiContext.Provider value={client}>
      <QueryClientProvider client={queryClient}>
        <LocalConversationProvider value={controller}>
          <ChatView id={engine.conversationId} />
        </LocalConversationProvider>
      </QueryClientProvider>
    </ApiContext.Provider>
  );
}
