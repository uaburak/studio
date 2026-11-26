import { describe, expect, it, vi } from "vitest";
import { fetchAllPages } from "../../src/renderer/lib/paging.ts";

const pages = (count: number) => (cursor: string | undefined) => {
  const at = cursor ? Number(cursor) : 0;
  return Promise.resolve({
    items: [at],
    nextCursor: at + 1 < count ? String(at + 1) : null,
  });
};

describe("fetchAllPages", () => {
  it("reads every page under the cap and says nothing was cut", async () => {
    const onMore = vi.fn();
    expect(await fetchAllPages(pages(3), 10, onMore)).toEqual([0, 1, 2]);
    expect(onMore).toHaveBeenCalledWith(false);
  });

  it("stops at the cap and says more pages were left", async () => {
    const onMore = vi.fn();
    expect(await fetchAllPages(pages(5), 3, onMore)).toEqual([0, 1, 2]);
    expect(onMore).toHaveBeenCalledWith(true);
  });

  it("is not cut when the last page is exactly the cap", async () => {
    const onMore = vi.fn();
    expect(await fetchAllPages(pages(3), 3, onMore)).toEqual([0, 1, 2]);
    expect(onMore).toHaveBeenCalledWith(false);
  });
});
