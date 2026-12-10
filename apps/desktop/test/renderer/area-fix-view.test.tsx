// "Alanı düzelt" in the viewer: the button only for a picture with a correctable AI picture
// behind it; the fix mode says where the result goes (a post's new version drops its approval).
import type { ApiClient, ApprovalRequest } from "@studio/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { approvalKeys } from "../../src/renderer/features/approvals/approvals-data.ts";
import { AreaFix, AreaFixButton } from "../../src/renderer/features/area-fix/area-fix.tsx";
import { ApiContext } from "../../src/renderer/lib/api.ts";

const T = "2026-12-10T10:00:00.000Z";

function approval(over: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    id: "apr_1",
    brandId: "brand_1",
    contentId: "cnt_1",
    productId: null,
    conversationId: "conv_1",
    messageId: "msg_1",
    kind: "product_image",
    assetIds: ["asset_a"],
    checkReport: null,
    status: "approved",
    slotId: "hero",
    replacesAssetId: null,
    approvedAssetId: "asset_a",
    sourceJobId: "job_gen",
    regenerateJobId: null,
    canRegenerate: true,
    decisionNote: null,
    createdAt: T,
    updatedAt: T,
    decidedAt: T,
    ...over,
  };
}

function renderWith(ui: ReactNode, cached: ApprovalRequest) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(approvalKeys.one(cached.id), cached);
  return render(
    <ApiContext.Provider value={{} as ApiClient}>
      <QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>
    </ApiContext.Provider>,
  );
}

const target = { kind: "approval" as const, approvalId: "apr_1", assetId: "asset_a" };

describe("Alanı düzelt in the viewer", () => {
  it("offers the button for a correctable picture only", async () => {
    const onOpen = vi.fn();
    const shown = renderWith(<AreaFixButton target={target} onOpen={onOpen} />, approval());
    await userEvent.click(screen.getByRole("button", { name: "Alanı düzelt" }));
    expect(onOpen).toHaveBeenCalledOnce();
    shown.unmount();

    renderWith(<AreaFixButton target={target} onOpen={onOpen} />, approval({ status: "rejected" }));
    expect(screen.queryByRole("button", { name: "Alanı düzelt" })).toBeNull();
  });

  it("says a post's picture becomes a new version that needs the post's approval again", async () => {
    const onClose = vi.fn();
    renderWith(<AreaFix target={target} onClose={onClose} />, approval());
    expect(
      screen.getByText("Postun yeni sürümü oluşur; postun onayı yeniden gerekir."),
    ).toBeTruthy();
    // Nothing painted, nothing written: the paid run cannot start.
    expect(screen.getByRole("button", { name: "Düzelt" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button", { name: "Fırça" }).getAttribute("aria-pressed")).toBe("true");
    await userEvent.click(screen.getByRole("button", { name: "Silgi" }));
    expect(screen.getByRole("button", { name: "Silgi" }).getAttribute("aria-pressed")).toBe("true");
    await userEvent.click(screen.getByRole("button", { name: "Düzeltmeden çık" }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("a waiting card: the corrected picture waits instead", () => {
    renderWith(
      <AreaFix target={target} onClose={() => {}} />,
      approval({ status: "pending", approvedAssetId: null }),
    );
    expect(
      screen.getByText("Düzeltilen görsel bu kartın yeni hali olur ve onayını bekler."),
    ).toBeTruthy();
  });
});
