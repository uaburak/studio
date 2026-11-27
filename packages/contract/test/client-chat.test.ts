import { describe, expect, it } from "vitest";
import {
  AgencyReplyCreate,
  CLIENT_RUN_HEADER,
  ClientConversation,
  ClientConversationCreate,
  type ClientConversationStreamMessage,
  ClientMessage,
  ClientMessageCreate,
  ClientRevisionCreate,
  Conversation,
  ConversationListQuery,
  createApiClient,
  decodeClientConversationStreamMessage,
  encodeClientConversationStreamMessage,
  Message,
} from "../src/index.ts";

/* Customer conversations (client-chat.ts): reduced, strict shapes; the owner's grow additively. */

const ID = "01a21d06-71f3-7000-b39b-58b73951cb9d";
const NOW = "2026-11-27T10:00:00.000Z";

describe("customer conversation contract", () => {
  it("keeps the customer's conversation and message shapes reduced", () => {
    const conversation = ClientConversation.parse({
      id: ID,
      brandId: ID,
      title: "",
      status: "active",
      agentBusy: false,
      lastSeq: 0,
      lastActivityAt: NOW,
      createdAt: NOW,
      // Owner fields are dropped, never passed through.
      agentSession: { id: "s" },
      clientWaitingSince: NOW,
    } as unknown);
    expect(Object.keys(conversation)).not.toContain("agentSession");
    expect(Object.keys(conversation)).not.toContain("clientWaitingSince");
    const message = ClientMessage.parse({
      id: ID,
      conversationId: ID,
      author: "assistant",
      status: "complete",
      parts: [
        { type: "text", text: "Merhaba" },
        { type: "hidden" },
        { type: "status", label: "Ajansa iletildi", state: "done", detail: "Not" },
      ],
      createdAt: NOW,
      usage: { costUsd: 1 },
    } as unknown);
    expect(Object.keys(message)).not.toContain("usage");
    expect(() =>
      ClientMessage.parse({ ...message, parts: [{ type: "consent", consentId: "c" }] }),
    ).toThrow();
  });

  it("validates what customers and the agency send", () => {
    expect(ClientConversationCreate.parse({ brandId: ID })).toEqual({ brandId: ID, title: "" });
    expect(() => ClientMessageCreate.parse({ text: "   " })).toThrow();
    expect(ClientMessageCreate.parse({ text: " Merhaba " })).toEqual({
      text: "Merhaba",
      attachmentAssetIds: [],
    });
    expect(() => ClientMessageCreate.parse({ text: "x", attachmentAssetIds: [ID, ID] })).toThrow();
    expect(() => AgencyReplyCreate.parse({ text: "" })).toThrow();
    expect(() => ClientRevisionCreate.parse({ contentId: ID, body: "" })).toThrow();
    // The owner's list: audience filter, default absent (= owner chats).
    expect(ConversationListQuery.parse({}).audience).toBeUndefined();
    expect(ConversationListQuery.parse({ audience: "client" }).audience).toBe("client");
    expect(() => ConversationListQuery.parse({ audience: "x" })).toThrow();
  });

  it("adds the audience and author fields to the owner's shapes optionally", () => {
    const owner = {
      id: ID,
      brandId: null,
      title: "",
      status: "active",
      activeRunId: null,
      lastSeq: 0,
      lastActivityAt: NOW,
      createdAt: NOW,
      updatedAt: NOW,
    };
    expect(Conversation.parse(owner).audience).toBeUndefined();
    expect(
      Conversation.parse({ ...owner, audience: "client", clientWaitingSince: NOW }).audience,
    ).toBe("client");
    const msg = {
      id: ID,
      conversationId: ID,
      role: "user",
      status: "complete",
      runId: null,
      parts: [],
      createdAt: NOW,
      updatedAt: NOW,
    };
    expect(Message.parse(msg).authorKind).toBeUndefined();
    expect(Message.parse({ ...msg, authorKind: "agency" }).authorKind).toBe("agency");
  });

  it("round-trips stream frames, hidden events included", () => {
    const frames: ClientConversationStreamMessage[] = [
      { type: "event.hidden", seq: 4 },
      { type: "presence", online: true },
      { type: "text.delta", seq: 5, messageId: ID, index: 0, text: "Mer" },
    ];
    for (const frame of frames) {
      const decoded = decodeClientConversationStreamMessage(
        encodeClientConversationStreamMessage(frame),
      );
      expect(decoded).toEqual({ ok: true, message: frame });
    }
    expect(decodeClientConversationStreamMessage("{").ok).toBe(false);
    expect(
      decodeClientConversationStreamMessage(JSON.stringify({ type: "plan.updated", seq: 1 })).ok,
    ).toBe(false);
  });

  it("names the run on the worker's customer-mode calls", async () => {
    const seen: Headers[] = [];
    const client = createApiClient({
      baseUrl: "http://api.test",
      workerToken: "t",
      fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        seen.push(new Headers(init?.headers));
        return new Response(JSON.stringify({ items: [], nextCursor: null }), {
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch,
    });
    await client.workerTurns.client.contents("run_1", { limit: 5 });
    expect(seen[0]?.get(CLIENT_RUN_HEADER)).toBe("run_1");
    expect(seen[0]?.get("authorization")).toBe("Bearer t");
  });
});
