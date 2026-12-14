// The customer app's shared state: its API (features/client/portal-api.ts), the brands it sees
// and the one it looks at. The pages read it through `useClient()`.
import type { ClientBrand } from "@studio/contract";
import { createContext, useContext } from "react";
import type { ClientPortalApi } from "./portal-api.ts";

export type ClientPage =
  | "profile"
  | "approvals"
  | "calendar"
  | "chat"
  | "account"
  // The web app's two more pages (the iPhone's Sonuçlar and Malzeme gönder).
  | "results"
  | "uploads";

/** A page pushed over the current one (a post's "Gönderi"): the phone's bar shows its "‹". */
export interface ClientNav {
  title: string;
  back(): void;
}

export interface ClientValue {
  api: ClientPortalApi;
  brands: readonly ClientBrand[];
  /** The brand on screen (null while the brands load or when there is none). */
  brandId: string | null;
  setBrand(id: string): void;
  page: ClientPage;
  setPage(page: ClientPage): void;
  /** The pushed page, if any (the phone's navigation bar takes its title and back button). */
  nav: ClientNav | null;
  setNav(nav: ClientNav | null): void;
}

export const ClientContext = createContext<ClientValue | null>(null);

export function useClient(): ClientValue {
  const value = useContext(ClientContext);
  if (!value) throw new Error("ClientContext missing");
  return value;
}

export const clientKeys = {
  all: ["client"] as const,
  brands: ["client", "brands"] as const,
  contents: (brandId: string | null) => ["client", "contents", brandId] as const,
  content: (id: string) => ["client", "content", id] as const,
  feedback: (id: string) => ["client", "feedback", id] as const,
  calendar: (brandId: string | null) => ["client", "calendar", brandId] as const,
  conversations: (brandId: string | null) => ["client", "conversations", brandId] as const,
  performance: (brandId: string | null, days: number) =>
    ["client", "performance", brandId, days] as const,
  uploads: (brandId: string | null) => ["client", "uploads", brandId] as const,
};
