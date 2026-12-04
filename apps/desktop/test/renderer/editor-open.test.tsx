// "Düzenle" → the canvas: the open's stages measured (open-timing.ts) and the post looked at
// readied ahead (prefetch.ts): its brand kit, its Wecra document and pictures fetched by the main
// process once per version, the previous post's prefetch cancelled — never the opened post's.
import type { ApiClient } from "@studio/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  beginEditorOpen,
  describeOpenTiming,
  endEditorOpen,
  lastEditorOpen,
  markEditorOpen,
} from "../../src/renderer/features/post-editor/open-timing.ts";
import {
  prefetchPostMedia,
  slideMediaAssets,
  usePostPrefetch,
} from "../../src/renderer/features/post-editor/prefetch.ts";
import { usePostsStore } from "../../src/renderer/features/posts/store.ts";
import { ApiContext } from "../../src/renderer/lib/api.ts";
import { createFallbackBridge, setBridge } from "../../src/renderer/lib/bridge.ts";
import type { MediaBridge } from "../../src/shared/media-ipc.ts";

describe("open timing", () => {
  it("measures the stages from Düzenle to a canvas that takes edits", () => {
    beginEditorOpen("post-1");
    markEditorOpen("detail");
    markEditorOpen("workspace");
    markEditorOpen("detail"); // a stage counts once
    markEditorOpen("engine");
    const timing = endEditorOpen("ready");
    expect(timing?.contentId).toBe("post-1");
    expect(timing?.stages.map((s) => s.stage)).toEqual(["detail", "workspace", "engine", "ready"]);
    expect(timing?.total).toBeGreaterThanOrEqual(0);
    const names = performance
      .getEntriesByType("measure")
      .map((e) => e.name)
      .filter((n) => n.startsWith("studio:open:"));
    expect(names).toEqual(
      expect.arrayContaining(["studio:open:detail", "studio:open:ready", "studio:open:total"]),
    );
    // After `ready` only the pictures arriving count.
    markEditorOpen("bundle");
    markEditorOpen("images-in");
    expect(lastEditorOpen()?.stages.map((s) => s.stage)).toEqual([
      "detail",
      "workspace",
      "engine",
      "ready",
      "images-in",
    ]);
    expect(describeOpenTiming(lastEditorOpen() as never)).toMatch(
      /^düzenle→tuval \d+ ms \(ready\)/,
    );
    // Another open starts over (the previous entries go).
    beginEditorOpen("post-2");
    expect(lastEditorOpen()).toBeNull();
    expect(performance.getEntriesByName("studio:open:detail", "measure")).toHaveLength(0);
  });

  it("marks without an open in progress do nothing", () => {
    beginEditorOpen("post-3");
    endEditorOpen("error");
    markEditorOpen("engine");
    expect(lastEditorOpen()?.outcome).toBe("error");
    expect(lastEditorOpen()?.stages.map((s) => s.stage)).toEqual(["ready"]);
  });
});

function fakeMedia() {
  const calls: unknown[] = [];
  const cancels: (string | undefined)[] = [];
  let finish: (cancelled: boolean) => void = () => {};
  const media: MediaBridge = {
    prefetch: (request) => {
      calls.push(request);
      return new Promise((resolve) => {
        finish = (cancelled) => resolve({ stored: 3, failed: 0, cancelled });
      });
    },
    cancelPrefetch: async (key) => {
      cancels.push(key);
    },
  };
  return { media, calls, cancels, finish: (cancelled = false) => finish(cancelled) };
}

const version = (id: string, document: string | null) =>
  ({
    id,
    slides: [
      { html: '<img src="/media/pic-1.png"><div style="background:url(/media/pic-2.jpg)">' },
    ],
    editorDocument: document ? { kind: "wecra", assetId: document, format: 2 } : null,
  }) as never;

describe("the post looked at, readied for Düzenle", () => {
  let fake: ReturnType<typeof fakeMedia>;
  beforeEach(() => {
    fake = fakeMedia();
    const bridge = { ...createFallbackBridge(), media: fake.media };
    window.studio = bridge;
    setBridge(bridge);
  });
  afterEach(() => {
    window.studio = undefined;
    setBridge(undefined);
    usePostsStore.setState({ opened: null });
    vi.useRealTimers();
  });

  it("an HTML version's pictures are read from its slides", () => {
    expect(
      slideMediaAssets([{ html: '<img src="/media/a.png"> <img src="/media/b.webp">' }]),
    ).toEqual(["a", "b"]);
    expect(slideMediaAssets([{ html: '<img src="/brand/logo.svg">' }])).toEqual([]);
  });

  it("fetches a version's document once (not again while it runs, nor after it is in)", async () => {
    prefetchPostMedia(version("v-doc", "doc-1"));
    prefetchPostMedia(version("v-doc", "doc-1"));
    expect(fake.calls).toEqual([{ key: "v-doc", documentAssetId: "doc-1" }]);
    await act(async () => fake.finish());
    prefetchPostMedia(version("v-doc", "doc-1"));
    expect(fake.calls).toHaveLength(1);
    prefetchPostMedia(version("v-html", null));
    expect(fake.calls[1]).toEqual({ key: "v-html", assetIds: ["pic-1", "pic-2"] });
  });

  it("follows the selection after a moment; leaving a post cancels its prefetch, opening it does not", async () => {
    vi.useFakeTimers();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const current = vi.fn(async () => null);
    const api = { brandProfiles: { current } } as unknown as ApiClient;
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>
        <ApiContext.Provider value={api}>{children}</ApiContext.Provider>
      </QueryClientProvider>
    );
    const card = (id: string) => ({
      content: { brandId: "b1" },
      version: version(id, `doc-${id}`),
    });
    const { rerender } = renderHook(({ c }) => usePostPrefetch(c), {
      wrapper,
      initialProps: { c: card("a") as never },
    });
    expect(fake.calls).toHaveLength(0);
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(fake.calls).toEqual([{ key: "a", documentAssetId: "doc-a" }]);
    expect(current).toHaveBeenCalledTimes(1);
    // Another post looked at: a's prefetch is cancelled (by its key), b's follows.
    rerender({ c: card("b") as never });
    expect(fake.cancels).toEqual(["a"]);
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(fake.calls.at(-1)).toEqual({ key: "b", documentAssetId: "doc-b" });
    // The kit is fresh: not asked again.
    expect(current).toHaveBeenCalledTimes(1);
    // b is opened (Düzenle), then the selection moves: b's downloads stay for the editor.
    usePostsStore.setState({ opened: { contentId: "b", tab: "post", origin: null } });
    rerender({ c: null as never });
    expect(fake.cancels).toEqual(["a"]);
  });
});
