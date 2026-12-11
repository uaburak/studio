// The sidebar's Genel / Marka switch (like Claude's Chat / Code). Genel: brand-less
// conversations and new chats without a brand — the agent reaches every brand from there and can
// set a new one up. Marka: the current brand's pages and the brands' conversations (the app as it
// was). Only the owner has the switch; for everyone else the sidebar is the brand one, unchanged.
// The switch follows what is opened: a brand-less conversation → Genel, a brand's conversation or
// one of its pages → Marka; with no brand at all it starts on Genel.
import type { Brand, Conversation } from "@studio/contract";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { type ChatScope, type Route, routeKey, useAppStore } from "../state/app-store.ts";
import { queryKeys, useBrands, useConversations } from "../state/studio.tsx";
import { isOwner } from "./access/access.ts";
import { useAccess } from "./access/use-access.tsx";

export type { ChatScope };

/** The pages of one brand (the sidebar's Profil, Takvim, Medya, Performans, Yorumlar). */
const BRAND_PAGES: ReadonlySet<Route["kind"]> = new Set<Route["kind"]>([
  "posts",
  "calendar",
  "media",
  "performance",
  "comments",
]);

export function isBrandPage(route: Route): boolean {
  return BRAND_PAGES.has(route.kind);
}

/**
 * The scope a route belongs to: a conversation's (by its brand), a brand page's, or null when
 * the route fits both (new chat, Markalar, archive …) or the conversation is not known yet.
 */
export function scopeForRoute(
  route: Route,
  conversations: readonly Conversation[] | undefined,
): ChatScope | null {
  if (route.kind === "conversation") {
    const conversation = conversations?.find((c) => c.id === route.id);
    if (!conversation) return null;
    return conversation.brandId ? "brand" : "general";
  }
  return isBrandPage(route) ? "brand" : null;
}

/** The brand a new chat is sent with: none in Genel, else the current brand. */
export function newChatBrandId(scope: ChatScope | null, currentBrandId: string | null) {
  return scope === "general" ? null : currentBrandId;
}

/** The switch's value for whoever is signed in: null when they have no switch (not the owner). */
export function useChatScope(): ChatScope | null {
  const owner = isOwner(useAccess());
  const scope = useAppStore((s) => s.chatScope);
  return owner ? scope : null;
}

/**
 * Picked on the switch: what is on screen and belongs to the other side (a brand page or a
 * brand's conversation in Genel, a brand-less conversation in Marka) gives way to a new chat.
 */
export function selectChatScope(scope: ChatScope, conversations?: readonly Conversation[]) {
  const store = useAppStore.getState();
  store.setChatScope(scope);
  const owner = scopeForRoute(store.route, conversations);
  if (owner !== null && owner !== scope) store.navigate({ kind: "new" });
}

const isActive = (b: Brand) => b.status === "active";

/** Keeps the switch on the side of what is open (mounted once, by the app shell). */
export function useChatScopeSync(): void {
  const owner = isOwner(useAccess());
  const route = useAppStore((s) => s.route);
  const conversations = useConversations();
  const brands = useBrands();
  const queryClient = useQueryClient();
  const key = routeKey(route);
  const open =
    route.kind === "conversation" ? conversations.data?.find((c) => c.id === route.id) : undefined;
  // undefined: not a (known) conversation; "": brand-less; else its brand.
  const openBrand = open ? (open.brandId ?? "") : undefined;
  const activeCount = brands.data ? brands.data.filter(isActive).length : null;

  // A route (or the open conversation's brand, e.g. set by the agent) decides the side.
  useEffect(() => {
    if (!owner) return;
    const store = useAppStore.getState();
    const scope = scopeForRoute(store.route, conversations.data);
    if (!scope) return;
    store.setChatScope(scope);
    if (!openBrand) return;
    // A brand the agent just set up is not in the list yet: fetch it, and make it the current one
    // when there was none.
    const list = brands.data;
    if (list && !list.some((b) => b.id === openBrand)) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.brands });
    }
    const current = store.currentBrandId;
    if (!current || (list && !list.some((b) => b.id === current && isActive(b)))) {
      store.setCurrentBrand(openBrand);
    }
  }, [owner, key, openBrand]);

  // No brand yet (a fresh install): Genel, where the agent can set the first one up.
  useEffect(() => {
    if (!owner || activeCount !== 0) return;
    const store = useAppStore.getState();
    if (scopeForRoute(store.route, conversations.data) === "brand") return;
    store.setChatScope("general");
  }, [owner, activeCount]);
}
