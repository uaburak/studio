import { describe, expect, it } from "vitest";
import {
  CLOUD_API_FEATURES,
  CLOUD_WORKER_FEATURES,
  ConnectedWorker,
  ContentGeneratePayload,
  decodeMessage,
  effectiveRequirements,
  encodeMessage,
  isMacOnlyFeature,
  isReelGeneration,
  jobRequirementsFor,
  MAC_WORKER_FEATURES,
  macNeededNotice,
  REELS_NEED_MAC_NOTICE,
  WECRA_NEEDS_MAC_NOTICE,
  waitingMessage,
  workerMeets,
} from "../src/index.ts";

describe("hello.features", () => {
  const hello = {
    type: "hello" as const,
    protocolVersion: 1,
    workerId: "w",
    capabilities: ["demo.echo"],
  };

  it("is optional: an older worker's hello still decodes", () => {
    const decoded = decodeMessage(JSON.stringify(hello));
    expect(decoded.ok).toBe(true);
    if (decoded.ok && decoded.message.type === "hello") {
      expect(decoded.message.features).toBeUndefined();
    }
  });

  it("round-trips and is bounded", () => {
    const withFeatures = { ...hello, preference: 0, features: [...CLOUD_WORKER_FEATURES] };
    const decoded = decodeMessage(encodeMessage(withFeatures));
    expect(decoded.ok && decoded.message).toEqual(withFeatures);
    expect(decodeMessage(JSON.stringify({ ...hello, features: [""] })).ok).toBe(false);
    expect(
      decodeMessage(JSON.stringify({ ...hello, features: Array.from({ length: 65 }, () => "x") }))
        .ok,
    ).toBe(false);
  });

  it("presence and the payload carry the new optional fields", () => {
    expect(
      ConnectedWorker.parse({
        workerId: "w",
        capabilities: [],
        concurrency: 1,
        connectedAt: "2026-11-26T00:00:00.000Z",
        lastSeenAt: "2026-11-26T00:00:00.000Z",
        draining: false,
      }).features,
    ).toBeUndefined();
    expect(ContentGeneratePayload.parse({ brief: "x", engineSource: "default" }).engineSource).toBe(
      "default",
    );
    expect(() => ContentGeneratePayload.parse({ brief: "x", engineSource: "ai" })).toThrow();
  });
});

describe("job requirements", () => {
  it("derives requirements from the payload", () => {
    expect(jobRequirementsFor("content.generate", { engine: "wecra" })).toEqual([
      "engine:wecra",
      "canvas",
    ]);
    expect(
      jobRequirementsFor("content.generate", { engine: "wecra", engineSource: "default" }),
    ).toEqual(["engine:wecra|engine:html"]);
    expect(jobRequirementsFor("content.generate", { engine: "html" })).toEqual([]);
    expect(jobRequirementsFor("content.generate", { engine: "code" })).toEqual(["engine:code"]);
    expect(
      jobRequirementsFor("content.generate", { baseVersion: 2 }, { baseVersionEngine: "code" }),
    ).toEqual(["engine:code"]);
    expect(
      jobRequirementsFor(
        "content.generate",
        { engine: "html", template: { templateId: "t" } },
        { templateKind: "canvas" },
      ),
    ).toEqual(["canvas"]);
    expect(jobRequirementsFor("chat.turn", { runId: "r" }, { model: "opus" })).toEqual([
      "ai:claude",
    ]);
    expect(jobRequirementsFor("chat.turn", { runId: "r" }, { model: "gemini-flash" })).toEqual([]);
    expect(jobRequirementsFor("chat.turn", { runId: "r" }, { model: "codex" })).toEqual([
      "ai:codex",
    ]);
    expect(jobRequirementsFor("image.generate", { preserveProductLabel: true })).toEqual([
      "vision:apple",
    ]);
    expect(jobRequirementsFor("content.render", { codeParams: {} })).toEqual(["engine:code"]);
    expect(jobRequirementsFor("demo.echo", { text: "x" })).toEqual([]);
  });

  it("narrows ordered alternatives to what the connected workers have", () => {
    const mac = [...MAC_WORKER_FEATURES];
    const cloud = [...CLOUD_WORKER_FEATURES];
    const fallback = ["engine:wecra|engine:html"];
    expect(effectiveRequirements(fallback, [mac, cloud])).toEqual(["engine:wecra"]);
    expect(effectiveRequirements(fallback, [cloud])).toEqual(["engine:html"]);
    expect(effectiveRequirements(["engine:wecra"], [cloud])).toBeNull();
    expect(effectiveRequirements(["engine:wecra"], [])).toBeNull();
    // A worker without features (older Mac worker) has everything.
    expect(effectiveRequirements(["engine:wecra"], [undefined])).toEqual(["engine:wecra"]);
    expect(effectiveRequirements(null, [])).toEqual([]);
    expect(workerMeets(cloud, ["engine:wecra"])).toBe(false);
    expect(workerMeets(mac, ["engine:wecra"])).toBe(true);
    expect(workerMeets(undefined, ["engine:wecra", "ai:claude"])).toBe(true);
    expect(workerMeets(cloud, [])).toBe(true);
  });

  it("tells why a job waits", () => {
    expect(isMacOnlyFeature("engine:wecra")).toBe(true);
    expect(isMacOnlyFeature("engine:html")).toBe(false);
    expect(waitingMessage("content.generate", ["engine:wecra", "canvas"])).toBe(
      `Bekliyor: ${WECRA_NEEDS_MAC_NOTICE}`,
    );
    expect(waitingMessage("chat.turn", ["ai:claude"])).toBe(
      "Bekliyor: Mac'teki Studio açılınca yanıtlanacak (Claude)",
    );
    expect(waitingMessage("content.render", [])).toBe(
      "Bekliyor: Mac'teki Studio açılınca yapılacak",
    );
  });

  it("Reels and Wecra posts wait for the Mac with the owner's words (2026-12-04)", () => {
    for (const payload of [
      { type: "reel" },
      { reel: { recipe: "narration" } },
      { repurpose: { sourceContentId: "c", sourceVersion: 1, target: "reel" } },
    ]) {
      expect(isReelGeneration(payload)).toBe(true);
      expect(jobRequirementsFor("content.generate", payload)).toContain("host:mac");
    }
    expect(isReelGeneration({ type: "post" })).toBe(false);
    expect(jobRequirementsFor("content.generate", { type: "post" })).toEqual([]);
    // The Mac announces host:mac; the cloud API's runner and the container never do.
    expect(MAC_WORKER_FEATURES).toContain("host:mac");
    expect(CLOUD_API_FEATURES).not.toContain("host:mac");
    expect(CLOUD_API_FEATURES).not.toContain("engine:wecra");
    // Since 2026-12-04 the cloud makes nothing: no design engine at all, chat only.
    expect(CLOUD_API_FEATURES).toEqual(["ai:gemini"]);
    expect(waitingMessage("content.generate", ["host:mac"])).toBe(
      `Bekliyor: ${REELS_NEED_MAC_NOTICE}`,
    );
    expect(macNeededNotice("content.generate", ["host:mac"])).toBe(
      "Reels yalnızca Mac'te üretilebiliyor. Lütfen Mac'te Studio'yu aç; açılınca bu iş otomatik başlayacak.",
    );
    expect(macNeededNotice("content.generate", ["engine:wecra", "canvas"])).toBe(
      "Bu tasarım Wecra ile yapılıyor; Wecra yalnızca Mac'te çalışıyor. Lütfen Mac'te Studio'yu aç; açılınca bu iş otomatik başlayacak.",
    );
    expect(macNeededNotice("content.generate", ["canvas"])).toBe(WECRA_NEEDS_MAC_NOTICE);
    expect(macNeededNotice("chat.turn", ["ai:claude"])).toBe(
      "Bu iş yalnızca Mac'te yapılabiliyor (Claude). Lütfen Mac'te Studio'yu aç; açılınca bu iş otomatik başlayacak.",
    );
  });
});
