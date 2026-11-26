import type { ApiClient, Asset, AssetList, Job } from "@studio/contract";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ImageGeneratorSheet } from "../../src/renderer/features/media/image-generator.tsx";
import { ApiContext } from "../../src/renderer/lib/api.ts";
import { T } from "./fixtures.ts";
import { renderLive, resetLive } from "./live-harness.tsx";

afterEach(() => resetLive());

function photo(id: string, name: string, extra: Partial<Asset> = {}): Asset {
  return {
    id,
    brandId: "b1",
    kind: "image",
    source: "upload",
    objectKey: id,
    mimeType: "image/png",
    bytes: 1,
    sha256: "0".repeat(64),
    width: 800,
    height: 1000,
    durationMs: null,
    originalFilename: name,
    createdAt: T,
    deletedAt: null,
    analysis: null,
    ...extra,
  } as Asset;
}

// U7: every submit starts a paid `image.generate` job; ⌘↩ pressed twice must start one.

async function setup(
  list: (query: Record<string, unknown>) => AssetList = () => ({
    items: [],
    nextCursor: null,
  }),
) {
  let finish: (job: Job) => void = () => undefined;
  const create = vi.fn(
    () =>
      new Promise<Job>((resolve) => {
        finish = resolve;
      }),
  );
  const onClose = vi.fn();
  const assetsList = vi.fn(async (query: Record<string, unknown>) => list(query));
  renderLive(
    <ApiContext.Provider
      value={{ jobs: { create }, assets: { list: assetsList } } as unknown as ApiClient}
    >
      <ImageGeneratorSheet open onClose={onClose} brandId="b1" />
    </ApiContext.Provider>,
  );
  const prompt = await screen.findByPlaceholderText(/hasat sonrası/);
  fireEvent.change(prompt, { target: { value: "tarlada sabah ışığı" } });
  return { create, onClose, prompt, assetsList, finish: (job: Job) => finish(job) };
}

describe("AI image generator", () => {
  it("starts one job when ⌘↩ is pressed twice before the first answer", async () => {
    const { create, onClose, prompt, finish } = await setup();
    fireEvent.keyDown(prompt, { key: "Enter", metaKey: true });
    fireEvent.keyDown(prompt, { key: "Enter", metaKey: true });
    fireEvent.click(screen.getByRole("button", { name: "Gönderiliyor…" }));
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ type: "image.generate", brandId: "b1" }),
    );
    await act(async () => finish({ id: "j1" } as Job));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("can send again once the first job was accepted", async () => {
    const { create, prompt, finish } = await setup();
    fireEvent.keyDown(prompt, { key: "Enter", metaKey: true });
    await act(async () => finish({ id: "j1" } as Job));
    fireEvent.change(prompt, { target: { value: "ikinci tarif" } });
    fireEvent.keyDown(prompt, { key: "Enter", metaKey: true });
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("offers the library's photos as references, searched on the server, next page on demand", async () => {
    const { assetsList } = await setup((query) => {
      if (query.q === "çuval") return { items: [photo("a9", "çuval-eski.png")], nextCursor: null };
      if (query.cursor === "a2") return { items: [photo("a1", "ilk.png")], nextCursor: null };
      return {
        items: [
          photo("a3", "ai.png", { source: "generated" }),
          photo("a2", "urun.png"),
          photo("d1", "belge.pdf", { kind: "document", mimeType: "application/pdf" }),
        ],
        nextCursor: "a2",
      };
    });
    // The first page has one usable photo; the list asks for the next one by itself.
    expect(await screen.findByRole("radio", { name: "urun.png" })).toBeInTheDocument();
    expect(await screen.findByRole("radio", { name: "ilk.png" })).toBeInTheDocument();
    expect(screen.queryByRole("radio", { name: "ai.png" })).toBeNull();
    expect(assetsList).toHaveBeenCalledWith(
      expect.objectContaining({ brandId: "b1", library: true }),
    );
    fireEvent.change(screen.getByRole("searchbox", { name: "Referans fotoğrafı ara" }), {
      target: { value: "çuval" },
    });
    expect(await screen.findByRole("radio", { name: "çuval-eski.png" })).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("radio", { name: "urun.png" })).toBeNull());
  });

  it("does not send an empty description with ⌘↩", async () => {
    const { create, prompt } = await setup();
    fireEvent.change(prompt, { target: { value: "   " } });
    fireEvent.keyDown(prompt, { key: "Enter", metaKey: true });
    expect(create).not.toHaveBeenCalled();
  });
});
