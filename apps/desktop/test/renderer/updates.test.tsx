// The top bar's update pill and Ayarlar → Hakkında's update line (features/updates).
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UpdatePill } from "../../src/renderer/features/updates/update-pill.tsx";
import { updateDetail, updatePillView } from "../../src/renderer/features/updates/use-updates.ts";
import { createFallbackBridge, setBridge } from "../../src/renderer/lib/bridge.ts";
import type { StudioBridge } from "../../src/shared/ipc.ts";
import type { UpdaterStatus, UpdatesBridge } from "../../src/shared/updates.ts";

const status = (
  state: UpdaterStatus["state"],
  extra: Partial<UpdaterStatus> = {},
): UpdaterStatus => ({
  enabled: true,
  disabledReason: null,
  state,
  manual: false,
  current: "1.0.0",
  checkedAt: null,
  ...extra,
});

function withUpdates(initial: UpdaterStatus) {
  let listener: ((s: UpdaterStatus) => void) | null = null;
  const updates: UpdatesBridge = {
    get: vi.fn(async () => initial),
    check: vi.fn(async () => initial),
    restart: vi.fn(async () => {}),
    onChange: (fn) => {
      listener = fn;
      return () => {
        listener = null;
      };
    },
  };
  setBridge({ ...createFallbackBridge(), updates } as StudioBridge);
  return { updates, push: (s: UpdaterStatus) => act(() => listener?.(s)) };
}

afterEach(() => {
  cleanup();
  setBridge(undefined);
  vi.useRealTimers();
});

describe("updatePillView", () => {
  it("shows a downloaded update always, a check's progress only when asked for", () => {
    expect(updatePillView(status({ kind: "ready", version: "1.1.0" }))).toEqual({
      kind: "ready",
      version: "1.1.0",
    });
    expect(updatePillView(status({ kind: "checking" }))).toEqual({ kind: "none" });
    expect(updatePillView(status({ kind: "checking" }, { manual: true }))).toMatchObject({
      kind: "progress",
      label: "Güncellemeler denetleniyor…",
    });
    expect(
      updatePillView(
        status({ kind: "downloading", percent: 30, version: "1.1.0" }, { manual: true }),
      ),
    ).toMatchObject({ label: "Studio 1.1.0 indiriliyor · %30" });
    expect(
      updatePillView(status({ kind: "upToDate", version: "1.0.0" }, { manual: true })),
    ).toMatchObject({ kind: "result", tone: "success" });
    expect(
      updatePillView(
        status(
          { kind: "error", message: "Güncelleme kaynağına şu an ulaşılamıyor." },
          { manual: true },
        ),
      ),
    ).toMatchObject({ kind: "result", tone: "neutral" });
    expect(updatePillView(status({ kind: "ready", version: "1" }, { enabled: false }))).toEqual({
      kind: "none",
    });
    expect(updatePillView(null)).toEqual({ kind: "none" });
  });

  it("updateDetail: the line under Sürüm", () => {
    expect(updateDetail(null)).toBeNull();
    expect(
      updateDetail(
        status({ kind: "idle" }, { enabled: false, disabledReason: "Geliştirme kopyası" }),
      ),
    ).toBe("Geliştirme kopyası");
    expect(updateDetail(status({ kind: "idle" }))).toMatch(/her gün/);
    expect(updateDetail(status({ kind: "ready", version: "1.1.0" }))).toMatch(/1\.1\.0 indirildi/);
  });
});

describe("UpdatePill", () => {
  it("'Yeniden başlat ve güncelle' restarts through the bridge", async () => {
    const { updates } = withUpdates(status({ kind: "ready", version: "1.1.0" }));
    render(<UpdatePill />);
    const button = await screen.findByRole("button", { name: "Yeniden başlat ve güncelle" });
    fireEvent.click(button);
    expect(updates.restart).toHaveBeenCalled();
  });

  it("follows the pushed state; a check's answer leaves after a few seconds", async () => {
    const { push } = withUpdates(status({ kind: "idle" }));
    render(<UpdatePill />);
    await act(async () => {});
    expect(screen.queryByRole("status")).toBeNull();
    push(status({ kind: "checking" }, { manual: true }));
    expect(screen.getByRole("status")).toHaveTextContent("Güncellemeler denetleniyor…");
    vi.useFakeTimers();
    push(
      status(
        { kind: "error", message: "Güncelleme kaynağına şu an ulaşılamıyor." },
        { manual: true, checkedAt: "2026-12-07T10:00:00.000Z" },
      ),
    );
    expect(screen.getByRole("status")).toHaveTextContent(
      "Güncelleme kaynağına şu an ulaşılamıyor.",
    );
    act(() => {
      vi.advanceTimersByTime(6_000);
    });
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("renders nothing outside Electron", () => {
    setBridge(createFallbackBridge());
    const { container } = render(<UpdatePill />);
    expect(container).toBeEmptyDOMElement();
  });
});
