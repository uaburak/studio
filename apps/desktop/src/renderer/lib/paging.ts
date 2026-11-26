// Reading every page of a cursor list (`{ items, nextCursor }`), with a page cap. A list cut at
// the cap (more pages were left) is reported through `onMore`, so a screen can say that its oldest
// entries are not shown (`useListTruncated`).
import { type QueryKey, useQuery } from "@tanstack/react-query";

export async function fetchAllPages<T>(
  page: (cursor: string | undefined) => Promise<{ items: T[]; nextCursor: string | null }>,
  maxPages = 10,
  /** Called once at the end: true when the cap cut the list (another page was left). */
  onMore?: (more: boolean) => void,
): Promise<T[]> {
  const items: T[] = [];
  let cursor: string | undefined;
  let more = false;
  for (let i = 0; i < maxPages; i++) {
    const list = await page(cursor);
    items.push(...list.items);
    if (!list.nextCursor) {
      more = false;
      break;
    }
    cursor = list.nextCursor;
    more = true;
  }
  onMore?.(more);
  return items;
}

/**
 * Where a list query's "cut at the cap" flag is kept: under its own root, so the prefix updates of
 * the lists themselves (`setQueriesData(["posts", "contents"])`) never see a boolean.
 */
export const truncatedKey = (key: QueryKey): QueryKey => ["list-truncated", ...key];

/** True when the list under `key` was cut at its page cap on its last load. */
export function useListTruncated(key: QueryKey): boolean {
  const { data } = useQuery<boolean>({
    queryKey: truncatedKey(key),
    queryFn: () => false,
    enabled: false,
    staleTime: Number.POSITIVE_INFINITY,
  });
  return data === true;
}
