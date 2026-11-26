import { foldSearchText, searchQueryTokens } from "@studio/contract";
import { and, desc, lt, type SQL, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { contents } from "../db/schema.ts";

/**
 * `GET /api/contents?q=`: the ids (newest first, at most `take`) of the filtered posts whose
 * title, brief or caption hold every word of `q`, Turkish-insensitive like the asset search
 * ("çiçek" finds "ÇİÇEK" and "Cicek"). Scanned in JS over narrow rows, a brand's posts are
 * thousands at most. `where` already holds the list's filters and cursor.
 */
export async function matchingContentIds(
  db: Db,
  where: readonly SQL[],
  q: string,
  take: number,
): Promise<string[]> {
  const tokens = searchQueryTokens(q);
  const out: string[] = [];
  const BATCH = 500;
  let after: string | undefined;
  for (;;) {
    const rows = await db
      .select({
        id: contents.id,
        title: contents.title,
        brief: contents.brief,
        caption: contents.caption,
      })
      .from(contents)
      .where(and(...where, ...(after ? [lt(contents.id, after)] : [])))
      .orderBy(desc(contents.id))
      .limit(BATCH);
    for (const row of rows) {
      const text = foldSearchText(`${row.title} ${row.brief} ${row.caption}`);
      if (tokens.every((t) => text.includes(t))) {
        out.push(row.id);
        if (out.length >= take) return out;
      }
    }
    if (rows.length < BATCH) return out;
    after = rows.at(-1)?.id;
  }
}

/**
 * The list's filter for those ids (none matched: nothing). One JSON parameter: a page of up to
 * 101 ids would pass D1's 100 bound parameters as an `in (…)` list.
 */
export function contentIdsFilter(ids: readonly string[]): SQL {
  if (ids.length === 0) return sql`0`;
  return sql`${contents.id} in (select value from json_each(${JSON.stringify(ids)}))`;
}
