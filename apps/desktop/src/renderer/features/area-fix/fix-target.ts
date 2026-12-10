// Which picture "Alanı düzelt" works on (the chat viewer's `fix`, lib/lightbox.ts) and what
// becomes of the result. The viewer may show a post's rendered slide: the fix is always made on
// the raw AI picture — an approval request's (the approved one, or the pending candidate shown),
// or for a post the latest such picture of each of its slots (`postFixChoices`).

import {
  type ApiClient,
  type ApprovalEditPlan,
  type ApprovalRequest,
  approvalEditBase,
  approvalEditPlan,
} from "@studio/contract";
import { useQuery } from "@tanstack/react-query";
import { useContext } from "react";
import { ApiContext } from "../../lib/api.ts";
import type { AreaFixTarget } from "../../lib/lightbox.ts";
import { isHostUp, useHost } from "../../state/studio.tsx";
import { approvalKeys } from "../approvals/approvals-data.ts";

/** One picture that can be corrected: its request, the picture, what becomes of the result. */
export interface FixChoice {
  approval: ApprovalRequest;
  assetId: string;
  plan: ApprovalEditPlan;
}

export function fixChoiceOf(approval: ApprovalRequest, wanted?: string | null): FixChoice | null {
  const plan = approvalEditPlan(approval);
  const assetId = approvalEditBase(approval, wanted);
  return plan && assetId ? { approval, assetId, plan } : null;
}

/**
 * A post's correctable pictures: per slot, its latest request (newest first) when that one is
 * pending or approved — an older one is not what the post shows any more.
 */
export function postFixChoices(approvals: readonly ApprovalRequest[]): FixChoice[] {
  const sorted = [...approvals].sort((a, b) =>
    a.createdAt === b.createdAt ? (a.id < b.id ? 1 : -1) : a.createdAt < b.createdAt ? 1 : -1,
  );
  const seen = new Set<string>();
  const out: FixChoice[] = [];
  for (const approval of sorted) {
    if (!approval.contentId || !approval.slotId || approval.kind === "product_photo_upgrade") {
      continue;
    }
    if (approval.status === "superseded" || seen.has(approval.slotId)) continue;
    seen.add(approval.slotId);
    const choice = fixChoiceOf(approval);
    if (choice) out.push(choice);
  }
  return out;
}

/** What happens to the result, said under the button (a new version drops the post's approval). */
export function placementNote(plan: ApprovalEditPlan): string {
  switch (plan.kind) {
    case "placed":
      return "Postun yeni sürümü oluşur; postun onayı yeniden gerekir.";
    case "pending":
      return "Düzeltilen görsel bu kartın yeni hali olur ve onayını bekler.";
    case "ask":
      return "Düzeltilen görsel onayını bekler; onaylarsan ürünün fotoğrafı değişir.";
    default:
      return "Düzeltilen görsel bu görselin yeni hali olur.";
  }
}

/** The toast when the run is done. */
export function doneMessage(plan: ApprovalEditPlan): string {
  switch (plan.kind) {
    case "placed":
      return "Alan düzeltildi; görsel posta yerleşiyor, postun yeni sürümü oluşuyor.";
    case "pending":
      return "Alan düzeltildi; yeni görsel sohbette onayını bekliyor.";
    case "ask":
      return "Alan düzeltildi; yeni fotoğraf sohbette onayını bekliyor.";
    default:
      return "Alan düzeltildi.";
  }
}

/** The pictures a viewer image's "Alanı düzelt" can work on (empty: none, or not loaded yet). */
export function useFixChoices(target: AreaFixTarget | undefined): {
  choices: FixChoice[];
  loading: boolean;
} {
  const api = useContext(ApiContext) as ApiClient | null;
  const up = isHostUp(useHost());
  const ready = up && api !== null && Boolean(api?.approvals);
  const approvalId = target?.kind === "approval" ? target.approvalId : null;
  const contentId = target?.kind === "post" ? target.contentId : null;
  const one = useQuery({
    queryKey: approvalKeys.one(approvalId ?? ""),
    queryFn: () => (api as ApiClient).approvals.get(approvalId ?? ""),
    enabled: ready && approvalId !== null,
    staleTime: 15_000,
  });
  const post = useQuery({
    queryKey: [...approvalKeys.content(contentId ?? ""), "all"],
    queryFn: async () =>
      (
        await (api as ApiClient).approvals.list({
          contentId: contentId ?? "",
          status: "all",
          limit: 50,
        })
      ).items,
    enabled: ready && contentId !== null,
    staleTime: 15_000,
  });
  if (target?.kind === "approval") {
    const choice = one.data ? fixChoiceOf(one.data, target.assetId ?? null) : null;
    return { choices: choice ? [choice] : [], loading: one.isLoading };
  }
  if (target?.kind === "post") {
    return { choices: post.data ? postFixChoices(post.data) : [], loading: post.isLoading };
  }
  return { choices: [], loading: false };
}
