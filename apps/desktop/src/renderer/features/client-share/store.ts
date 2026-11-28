// Which customer dialog is open (client-share/dialogs.tsx, mounted once by the post layer):
// "Müşteriye gönder" (one post or the bulk bar's picked posts), "Sözlü onay kaydet",
// "Müşteriden geri çek", the post's customer notes, and a bulk send's result.
import type { Content } from "@studio/contract";
import { create } from "zustand";
import type { SkippedSend } from "./model.ts";

export interface SendRequest {
  contents: Content[];
  /** Picked posts a bulk send leaves out (listed in the result). */
  skipped: SkippedSend[];
  /** The bulk bar's send: no single title, a result listing what went and what was left out. */
  bulk?: boolean;
  /** Called after a send that reached at least one post (the bulk bar clears its picks). */
  onDone?: (() => void) | undefined;
}

export interface SendResult {
  mode: "approval" | "info";
  sent: number;
  skipped: SkippedSend[];
}

interface ClientShareUi {
  sending: SendRequest | null;
  verbal: Content | null;
  withdrawing: Content | null;
  notes: Content | null;
  result: SendResult | null;
  askSend(request: SendRequest | null): void;
  askVerbal(content: Content | null): void;
  askWithdraw(content: Content | null): void;
  showNotes(content: Content | null): void;
  showResult(result: SendResult | null): void;
}

export const useClientShareStore = create<ClientShareUi>((set) => ({
  sending: null,
  verbal: null,
  withdrawing: null,
  notes: null,
  result: null,
  askSend: (sending) => set({ sending }),
  askVerbal: (verbal) => set({ verbal }),
  askWithdraw: (withdrawing) => set({ withdrawing }),
  showNotes: (notes) => set({ notes }),
  showResult: (result) => set({ result }),
}));

/** The menu handlers of one post (board tile, the opened post's "…"). */
export function clientShareHandlers(content: Content) {
  const s = useClientShareStore.getState;
  return {
    send: () => s().askSend({ contents: [content], skipped: [] }),
    verbal: () => s().askVerbal(content),
    withdraw: () => s().askWithdraw(content),
    notes: () => s().showNotes(content),
  };
}
