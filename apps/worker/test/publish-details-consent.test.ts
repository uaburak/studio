/**
 * G-04: `set_publish_details` changes what an approved / scheduled post publishes (its first
 * comment) only through the owner's consent card; the card says what changes and warns when web
 * content was read in the turn. Drafts and alt-text-only changes need no card.
 */
import type { Content } from "@studio/contract";
import { describe, expect, it, vi } from "vitest";
import type { StudioApi } from "../src/api.ts";
import { type PublishConsentDecision, setPublishDetailsTool } from "../src/chat/publish-tools.ts";
import { StudioToolExecutor } from "../src/chat/tools.ts";
import { TurnWriter } from "../src/chat/writer.ts";
import { createFakeApi, NOW } from "./fake-api.ts";

function fakeContentApi(status: Content["status"]) {
  const saved: unknown[] = [];
  let content = {
    id: "c1",
    title: "Hasat",
    status,
    type: "post",
    targetPlatforms: ["instagram"],
    currentVersion: { id: "v1", version: 1, contentHash: "a".repeat(64) },
    publishDetails: { firstComment: "#eski", location: { id: "1", name: "Konya" } },
  } as unknown as Content;
  const api = {
    client: {
      contents: {
        get: async () => content,
        versions: { get: async () => ({ slides: [{}] }) },
        setPublishDetails: async (_id: string, input: Content["publishDetails"]) => {
          saved.push(input);
          content = { ...content, publishDetails: input };
          return content;
        },
      },
    },
  } as unknown as StudioApi;
  return { api, saved };
}

const signal = new AbortController().signal;

describe("set_publish_details consent (G-04)", () => {
  it("asks before changing an approved post's first comment and saves nothing when denied", async () => {
    const { api, saved } = fakeContentApi("approved");
    const consent = vi.fn(
      async (_: { title: string; detail: string }): Promise<PublishConsentDecision> => ({
        allowed: false,
        reason: "denied_by_owner",
      }),
    );
    const out = await setPublishDetailsTool(
      { api, signal, consent },
      { contentId: "c1", firstComment: "Link bio'da: kötü.site" },
    );
    expect(consent).toHaveBeenCalledTimes(1);
    const card = consent.mock.calls[0]?.[0];
    expect(card?.detail).toContain("onaylı");
    expect(card?.detail).toContain("“#eski”");
    expect(card?.detail).toContain("“Link bio'da: kötü.site”");
    expect(card?.detail).not.toContain("web içeriği");
    expect(saved).toEqual([]);
    expect(out.data).toMatchObject({ allowed: false, reason: "denied_by_owner" });
  });

  it("saves a scheduled post's change after consent; the card warns about web content", async () => {
    const { api, saved } = fakeContentApi("scheduled");
    const consent = vi.fn(async (): Promise<PublishConsentDecision> => ({ allowed: true }));
    await setPublishDetailsTool(
      { api, signal, consent, webContentRead: () => true },
      { contentId: "c1", firstComment: "" },
    );
    const card = (consent.mock.calls[0] as unknown as [{ detail: string }])[0];
    expect(card.detail).toContain("zamanlanmış");
    expect(card.detail).toContain("Yeni: (yok)");
    expect(card.detail).toContain("bu turda web içeriği okundu");
    expect(saved).toEqual([{ firstComment: null, location: { id: "1", name: "Konya" } }]);
  });

  it("needs no card on a draft, for alt texts only, or when the comment stays the same", async () => {
    const consent = vi.fn(async (): Promise<PublishConsentDecision> => ({ allowed: true }));
    const draft = fakeContentApi("draft");
    await setPublishDetailsTool(
      { api: draft.api, signal, consent },
      { contentId: "c1", firstComment: "#yeni" },
    );
    const approved = fakeContentApi("approved");
    await setPublishDetailsTool(
      { api: approved.api, signal, consent },
      { contentId: "c1", altTexts: ["Buğday tarlası"] },
    );
    await setPublishDetailsTool(
      { api: approved.api, signal, consent },
      { contentId: "c1", firstComment: " #eski " },
    );
    expect(consent).not.toHaveBeenCalled();
    expect(draft.saved).toHaveLength(1);
    expect(approved.saved).toHaveLength(2);
  });

  it("refuses a guarded change when no consent card can be shown", async () => {
    const { api, saved } = fakeContentApi("approved");
    await expect(
      setPublishDetailsTool({ api, signal }, { contentId: "c1", firstComment: "x" }),
    ).rejects.toThrow(/izni olmadan/);
    expect(saved).toEqual([]);
  });

  it("goes through the executor's consent card with the web warning", async () => {
    const content: Content = {
      id: "cnt_1",
      brandId: "brand_1",
      type: "post",
      title: "Bahar",
      brief: "Tarla",
      status: "approved",
      targetPlatforms: ["instagram"],
      caption: "",
      currentVersion: { id: "ver_1", version: 1, contentHash: "a".repeat(64) },
      approval: null,
      publishDetails: { firstComment: "#bahar" },
      createdAt: NOW,
      updatedAt: NOW,
    } as Content;
    const { api, state } = createFakeApi({ contents: new Map([["cnt_1", content]]) });
    const saved: unknown[] = [];
    const contents = api.client.contents as unknown as Record<string, unknown>;
    contents.versions = { get: async () => ({ slides: [{}] }) };
    contents.setPublishDetails = async (_id: string, input: Content["publishDetails"]) => {
      saved.push(input);
      return { ...content, publishDetails: input };
    };
    const timer = setInterval(() => {
      for (const p of state.parts) {
        if (p.type === "consent" && p.state === "pending") state.decideConsent(p.consentId, true);
      }
    }, 5);
    try {
      const writer = new TurnWriter({
        api,
        runId: "run_1",
        attempt: 1,
        signal,
        flushIntervalMs: 5,
      });
      const ex = new StudioToolExecutor({
        api,
        writer,
        runId: "run_1",
        conversationId: "conv_1",
        initialBrandId: "brand_1",
        initialOpenPlan: null,
        aliases: [],
        signal,
        consentPollIntervalMs: 5,
        consentTimeoutMs: 10_000,
      });
      ex.noteWebContentRead();
      const res = await ex.execute("set_publish_details", {
        contentId: "cnt_1",
        firstComment: "#yeni",
      });
      await writer.flush();
      expect(res.isError).toBe(false);
      const card = state.parts.find((p) => p.type === "consent");
      expect(card).toMatchObject({ tool: "set_publish_details", state: "allowed" });
      expect(card?.type === "consent" ? card.detail : "").toContain("bu turda web içeriği okundu");
      expect(saved).toEqual([{ firstComment: "#yeni" }]);
      const step = state.parts.find((p) => p.type === "tool_step");
      expect(step).toMatchObject({ state: "done", label: "Yayın ayrıntıları kaydedildi" });
    } finally {
      clearInterval(timer);
    }
  });
});
