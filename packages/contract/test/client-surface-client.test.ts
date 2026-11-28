import { describe, expect, it } from "vitest";
import { ApiError, createApiClient } from "../src/index.ts";

/*
 * The customer surface in the typed client (`client.*`): every call goes to /api/client/* (or the
 * account's own /api/auth/*), answers are validated against the contract, and a refusal throws
 * ApiError with the server's code.
 */

const ID = "01a21d06-71f3-7000-b39b-58b73951cb9d";
const NOW = "2026-11-27T10:00:00.000Z";

interface Seen {
  url: string;
  method: string;
  body: unknown;
}

function fake(answer: (url: string) => { status?: number; body: unknown }) {
  const seen: Seen[] = [];
  const client = createApiClient({
    baseUrl: "https://api.test",
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      seen.push({ url, method: init?.method ?? "GET", body: init?.body });
      const out = answer(url);
      return new Response(JSON.stringify(out.body), {
        status: out.status ?? 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch,
  });
  return { client, seen };
}

const conversation = {
  id: ID,
  brandId: ID,
  title: "",
  status: "active",
  agentBusy: false,
  lastSeq: 3,
  lastActivityAt: NOW,
  createdAt: NOW,
};

describe("client surface in the typed client", () => {
  it("calls only /api/client/* with the right methods and query", async () => {
    const { client, seen } = fake((url) => {
      if (url.endsWith("/brands")) return { body: { items: [] } };
      if (url.includes("/messages")) return { body: { items: [], nextCursor: null } };
      if (url.includes("/conversations/")) return { body: conversation };
      if (url.includes("/conversations"))
        return { body: { items: [conversation], nextCursor: null } };
      return { body: { items: [], nextCursor: null } };
    });
    await client.client.brands();
    await client.client.contents({ brandId: ID, limit: 10 });
    await client.client.uploads({ brandId: ID });
    const list = await client.client.conversations.list({ brandId: ID });
    expect(list.items[0]?.id).toBe(ID);
    await client.client.conversations.get(ID);
    await client.client.conversations.messages(ID, { limit: 20 });
    expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual([
      "GET https://api.test/api/client/brands",
      `GET https://api.test/api/client/contents?brandId=${ID}&limit=10`,
      `GET https://api.test/api/client/uploads?brandId=${ID}`,
      `GET https://api.test/api/client/conversations?brandId=${ID}`,
      `GET https://api.test/api/client/conversations/${ID}`,
      `GET https://api.test/api/client/conversations/${ID}/messages?limit=20`,
    ]);
  });

  it("sends writes as JSON and builds media and stream addresses", async () => {
    const { client, seen } = fake(() => ({ body: {} }));
    // The fake answer does not match: the client says so loudly (the request still went out).
    const sent = await client.client.conversations
      .send(ID, { text: "Merhaba" })
      .catch((e: unknown) => e);
    expect(sent).toBeInstanceOf(ApiError);
    expect(seen[0]).toMatchObject({
      method: "POST",
      url: `https://api.test/api/client/conversations/${ID}/messages`,
      body: JSON.stringify({ text: "Merhaba" }),
    });
    expect(client.client.mediaUrl(ID)).toBe(`https://api.test/api/client/media/${ID}`);
    expect(client.client.thumbnailUrl(ID, 300)).toMatch(
      new RegExp(`^https://api.test/api/client/media/${ID}/thumbnail\\?w=\\d+$`),
    );
    expect(client.client.conversations.streamUrl(ID, 7)).toBe(
      `wss://api.test/api/client/conversations/${ID}/stream?after=7`,
    );
    expect(client.client.conversations.streamPath(ID)).toBe(
      `https://api.test/api/client/conversations/${ID}/stream`,
    );
  });

  it("throws the server's code on a refusal", async () => {
    const { client } = fake(() => ({
      status: 404,
      body: { error: { code: "not_found", message: "Bulunamadı." } },
    }));
    const error = await client.client.content(ID).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(404);
    expect((error as ApiError).code).toBe("not_found");
  });

  it("deletes the account with the password", async () => {
    const { client, seen } = fake(() => ({ body: { ok: true } }));
    await client.auth.deleteAccount({ password: "parola-123456" });
    expect(seen[0]).toMatchObject({
      method: "POST",
      url: "https://api.test/api/auth/account/delete",
    });
  });
});
