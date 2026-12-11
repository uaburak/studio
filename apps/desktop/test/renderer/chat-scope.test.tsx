// The sidebar's Genel / Marka switch (features/chat-scope.ts): what each side lists, the switch
// following what is opened, brand-less new chats and the first-brand suggestion.
import type { Brand, Conversation } from "@studio/contract";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  GENERAL_ATTACH_REASON,
  NewChatView,
  SETUP_SUGGESTION,
} from "../../src/renderer/components/chat/new-chat-view.tsx";
import {
  groupConversations,
  Sidebar,
  scopedGroups,
} from "../../src/renderer/components/shell/sidebar.tsx";
import {
  newChatBrandId,
  scopeForRoute,
  selectChatScope,
  useChatScopeSync,
} from "../../src/renderer/features/chat-scope.ts";
import { useAppStore } from "../../src/renderer/state/app-store.ts";
import { startChat } from "../../src/renderer/state/chat-draft.ts";
import { conversation, message, run, text } from "./fixtures.ts";
import { brand, page, renderLive, resetLive } from "./live-harness.tsx";

const BRANDS = [brand("b1", "MTM Agro"), brand("b2", "Partner Agro")];
const CONVERSATIONS = [
  conversation({ id: "c1", title: "Kasım planı", brandId: "b1" }),
  conversation({ id: "c2", title: "Genel soru", brandId: null }),
];

beforeEach(() => {
  useAppStore.setState({
    route: { kind: "new" },
    post: null,
    back: [],
    forward: [],
    currentBrandId: "b1",
    chatScope: "brand",
    collapsedGroups: [],
  });
});

afterEach(() => {
  resetLive();
  useAppStore.setState({ chatScope: "brand", currentBrandId: null, route: { kind: "new" } });
});

function api(brands: Brand[], conversations: Conversation[]) {
  return (method: string, path: string) => {
    if (method !== "GET") return undefined;
    if (path.startsWith("/api/brands")) return page(brands);
    if (path.startsWith("/api/conversations?") && !path.includes("audience=client"))
      return page(conversations);
    return undefined;
  };
}

/** The API's answer to a first message of "cg". */
const sendReply = () => ({
  message: message("u1", "user", [text("x")], { conversationId: "cg" }),
  run: run({ conversationId: "cg", status: "queued" }),
  replayed: false,
});

type StoreState = ReturnType<typeof useAppStore.getState>;

/** Lets the provider restore the saved session, then puts the test's state over it. */
async function settle(state: Partial<StoreState> = {}) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  act(() => useAppStore.setState(state));
}

/** The shell's sync hook next to the sidebar (AppShell mounts both). */
function Shell() {
  useChatScopeSync();
  return <Sidebar />;
}

describe("Genel / Marka: the pure parts", () => {
  it("knows a route's side and a new chat's brand", () => {
    expect(scopeForRoute({ kind: "conversation", id: "c1" }, CONVERSATIONS)).toBe("brand");
    expect(scopeForRoute({ kind: "conversation", id: "c2" }, CONVERSATIONS)).toBe("general");
    expect(scopeForRoute({ kind: "conversation", id: "c9" }, CONVERSATIONS)).toBeNull();
    expect(scopeForRoute({ kind: "calendar" }, [])).toBe("brand");
    expect(scopeForRoute({ kind: "new" }, [])).toBeNull();
    expect(scopeForRoute({ kind: "brands" }, [])).toBeNull();
    expect(newChatBrandId("general", "b1")).toBeNull();
    expect(newChatBrandId("brand", "b1")).toBe("b1");
    expect(newChatBrandId(null, "b1")).toBe("b1");
  });

  it("lists brand-less chats in Genel and the brands' in Marka", () => {
    const groups = groupConversations(CONVERSATIONS, BRANDS, "b1");
    expect(scopedGroups(groups, "general").map((g) => [g.label, g.conversations.length])).toEqual([
      ["Sohbetler", 1],
    ]);
    expect(scopedGroups(groups, "brand").map((g) => g.id)).toEqual(["b1"]);
    // No switch (not the owner): every group as before.
    expect(scopedGroups(groups, null).map((g) => g.id)).toEqual(["b1", "general"]);
  });

  it("gives way to a new chat when the open thing belongs to the other side", () => {
    useAppStore.setState({ route: { kind: "conversation", id: "c1" } });
    selectChatScope("general", CONVERSATIONS);
    expect(useAppStore.getState().chatScope).toBe("general");
    expect(useAppStore.getState().route).toEqual({ kind: "new" });
    useAppStore.setState({ route: { kind: "brands" } });
    selectChatScope("brand", CONVERSATIONS);
    expect(useAppStore.getState().route).toEqual({ kind: "brands" });
  });

  it("opens a prepared text on the side of its brand", () => {
    startChat("Bunu düzelt", null);
    expect(useAppStore.getState().chatScope).toBe("general");
    startChat("Bunu düzelt", "b2");
    expect(useAppStore.getState()).toMatchObject({ chatScope: "brand", currentBrandId: "b2" });
  });
});

describe("Genel / Marka: the sidebar", () => {
  it("hides the brand's pages and lists only brand-less chats in Genel", async () => {
    renderLive(<Sidebar />, api(BRANDS, CONVERSATIONS));
    await settle({ currentBrandId: "b1", chatScope: "brand" });
    const sidebar = screen.getByRole("complementary", { name: "Kenar çubuğu" });
    const switcher = within(sidebar).getByRole("radiogroup", { name: "Sohbet alanı" });
    expect(within(switcher).getByRole("radio", { name: "Marka" })).toBeChecked();
    expect(await screen.findByText("Kasım planı")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Profil" })).toBeInTheDocument();
    expect(screen.queryByText("Genel soru")).not.toBeInTheDocument();

    await userEvent.click(within(switcher).getByRole("radio", { name: "Genel" }));
    expect(useAppStore.getState().chatScope).toBe("general");
    for (const name of ["Profil", "Takvim", "Medya", "Performans", "Yorumlar"]) {
      expect(screen.queryByRole("button", { name })).not.toBeInTheDocument();
    }
    for (const name of ["Yeni sohbet", "Ara", "Markalar"]) {
      expect(screen.getByRole("button", { name })).toBeInTheDocument();
    }
    expect(screen.getByText("Genel soru")).toBeInTheDocument();
    expect(screen.queryByText("Kasım planı")).not.toBeInTheDocument();
    expect(within(sidebar).getByRole("contentinfo")).toHaveTextContent("· Genel");
  });

  it("follows the opened conversation and a brand set by the agent", async () => {
    const live = renderLive(<Shell />, api(BRANDS, CONVERSATIONS));
    await settle({ currentBrandId: "b1", chatScope: "brand" });
    act(() => useAppStore.getState().navigate({ kind: "conversation", id: "c2" }));
    await waitFor(() => expect(useAppStore.getState().chatScope).toBe("general"));
    act(() => useAppStore.getState().navigate({ kind: "conversation", id: "c1" }));
    await waitFor(() => expect(useAppStore.getState().chatScope).toBe("brand"));
    live.unmount();
    resetLive();

    // A brand-less chat the agent tied to a brand it just set up (not in the list yet).
    const fresh = renderLive(
      <Shell />,
      api([], [conversation({ id: "c3", title: "Kurulum", brandId: "bnew" })]),
    );
    await settle({ currentBrandId: null, chatScope: "general" });
    act(() => useAppStore.getState().navigate({ kind: "conversation", id: "c3" }));
    await waitFor(() =>
      expect(useAppStore.getState()).toMatchObject({ chatScope: "brand", currentBrandId: "bnew" }),
    );
    await waitFor(() =>
      expect(fresh.calls.filter((c) => c.path.startsWith("/api/brands")).length).toBeGreaterThan(1),
    );
    expect(screen.getByText("Kurulum")).toBeInTheDocument();
  });

  it("starts on Genel when there is no brand", async () => {
    renderLive(<Shell />, api([], []));
    await waitFor(() => expect(useAppStore.getState().chatScope).toBe("general"));
    expect(screen.getByRole("radio", { name: "Marka" })).toBeDisabled();
    expect(await screen.findByText("Henüz genel sohbet yok")).toBeInTheDocument();
  });
});

describe("Genel / Marka: the new chat", () => {
  it("offers to set the first brand up and sends without a brand", async () => {
    const live = renderLive(<NewChatView />, (method, path, body) => {
      if (method === "POST" && path === "/api/conversations")
        return conversation({
          id: "cg",
          brandId: null,
          title: String((body as { title?: string } | undefined)?.title),
        });
      if (method === "POST" && path === "/api/conversations/cg/messages") return sendReply();
      return api([], [])(method, path);
    });
    await settle({ chatScope: "general", currentBrandId: null });
    expect(
      await screen.findByText(/Instagram hesabınızı \(@\.\.\.\) ya da web sitenizi yazın/),
    ).toBeInTheDocument();
    const box = await screen.findByRole("textbox", { name: "Mesaj" });
    await waitFor(() => expect(box).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: SETUP_SUGGESTION.label }));
    expect(box).toHaveValue(SETUP_SUGGESTION.text);
    // The handle after the "@" (set whole: typing would open the mention list on the way).
    fireEvent.change(box, { target: { value: `${SETUP_SUGGESTION.text}gituar` } });
    await userEvent.click(screen.getByRole("button", { name: "Gönder" }));
    await waitFor(() =>
      expect(useAppStore.getState().route).toEqual({ kind: "conversation", id: "cg" }),
    );
    const created = live.calls.find((c) => c.method === "POST" && c.path === "/api/conversations");
    expect(created?.body).not.toHaveProperty("brandId");
    const sent = live.calls.find((c) => c.path === "/api/conversations/cg/messages");
    expect(sent?.body).toMatchObject({ text: `${SETUP_SUGGESTION.text}gituar` });
  });

  it("goes without a brand in Genel even with a brand picked, and says why images cannot", async () => {
    const live = renderLive(<NewChatView />, (method, path) => {
      if (method === "POST" && path === "/api/conversations")
        return conversation({ id: "cg", brandId: null });
      if (method === "POST" && path === "/api/conversations/cg/messages") return sendReply();
      return api(BRANDS, [])(method, path);
    });
    await settle({ chatScope: "general", currentBrandId: "b1" });
    expect(await screen.findByText(/Genel sohbet · bütün markalar/)).toBeInTheDocument();
    // The default-brand rule of Marka leaves Genel alone.
    expect(useAppStore.getState()).toMatchObject({ chatScope: "general", currentBrandId: "b1" });
    expect(screen.getByRole("button", { name: GENERAL_ATTACH_REASON })).toBeDisabled();
    const input = live.container.querySelector("input[type=file]") as HTMLInputElement;
    fireEvent.change(input, {
      target: { files: [new File(["png"], "a.png", { type: "image/png" })] },
    });
    expect(await screen.findByText(GENERAL_ATTACH_REASON)).toBeInTheDocument();
    const box = await screen.findByRole("textbox", { name: "Mesaj" });
    await waitFor(() => expect(box).toBeEnabled());
    await userEvent.type(box, "Bütün markaların durumu{Enter}");
    await waitFor(() =>
      expect(useAppStore.getState().route).toEqual({ kind: "conversation", id: "cg" }),
    );
    const created = live.calls.find((c) => c.method === "POST" && c.path === "/api/conversations");
    expect(created?.body).not.toHaveProperty("brandId");
  });
});
