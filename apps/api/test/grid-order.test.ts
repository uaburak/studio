import { Content, ContentList, GridOrder } from "@studio/contract";
import { describe, expect, it } from "vitest";
import { api, createBrand, createContent, expectError } from "./helpers.ts";

async function grid(brandId: string) {
  return GridOrder.parse((await api("GET", `/api/brands/${brandId}/grid`)).body);
}

describe("profile grid order", () => {
  it("reads the creation order, swaps two posts and keeps the order for the list and new posts", async () => {
    const brand = await createBrand();
    const boro = await createContent(brand.id, { title: "Venta Boro" });
    const hierro = await createContent(brand.id, { title: "Venta Hierro" });
    const zenfer = await createContent(brand.id, { title: "Venta Zenfer" });

    const before = await grid(brand.id);
    expect(before.items.map((i) => i.id)).toEqual([boro.id, hierro.id, zenfer.id]);
    expect(before.items.every((i) => i.gridPosition === null)).toBe(true);

    // Hierro before Boro: only the two named posts change places.
    const res = await api("POST", `/api/brands/${brand.id}/grid/reorder`, {
      contentIds: [hierro.id, boro.id],
    });
    expect(res.status).toBe(200);
    const after = GridOrder.parse(res.body);
    expect(after.items.map((i) => [i.id, i.gridPosition])).toEqual([
      [hierro.id, 0],
      [boro.id, 1],
      [zenfer.id, 2],
    ]);
    expect((await grid(brand.id)).items.map((i) => i.id)).toEqual([hierro.id, boro.id, zenfer.id]);

    // The posts carry their position.
    const list = ContentList.parse((await api("GET", `/api/contents?brandId=${brand.id}`)).body);
    const positions = Object.fromEntries(list.items.map((c) => [c.id, c.gridPosition]));
    expect(positions).toEqual({ [hierro.id]: 0, [boro.id]: 1, [zenfer.id]: 2 });
    const one = Content.parse((await api("GET", `/api/contents/${boro.id}`)).body);
    expect(one.gridPosition).toBe(1);

    // A new post has none and comes after the ordered ones.
    const zinc = await createContent(brand.id, { title: "Venta Zinc" });
    expect((await grid(brand.id)).items.map((i) => i.id)).toEqual([
      hierro.id,
      boro.id,
      zenfer.id,
      zinc.id,
    ]);
  });

  it("moves one post before or after another", async () => {
    const brand = await createBrand();
    const a = await createContent(brand.id, { title: "A" });
    const b = await createContent(brand.id, { title: "B" });
    const c = await createContent(brand.id, { title: "C" });
    const d = await createContent(brand.id, { title: "D" });

    const moved = GridOrder.parse(
      (await api("POST", `/api/brands/${brand.id}/grid/move`, { contentId: d.id, beforeId: b.id }))
        .body,
    );
    expect(moved.items.map((i) => i.title)).toEqual(["A", "D", "B", "C"]);

    const after = GridOrder.parse(
      (await api("POST", `/api/brands/${brand.id}/grid/move`, { contentId: a.id, afterId: c.id }))
        .body,
    );
    expect(after.items.map((i) => i.title)).toEqual(["D", "B", "C", "A"]);
    expect((await grid(brand.id)).items.map((i) => i.title)).toEqual(["D", "B", "C", "A"]);
  });

  it("reorders a filtered subset in the slots it holds", async () => {
    const brand = await createBrand();
    const posts = [];
    for (const title of ["1", "2", "3", "4", "5"]) {
      posts.push(await createContent(brand.id, { title }));
    }
    const [p1, , p3, , p5] = posts;
    if (!p1 || !p3 || !p5) throw new Error("posts");
    // Only 1, 3 and 5 are on screen (a filter): reversed, 2 and 4 keep their slots.
    const res = GridOrder.parse(
      (
        await api("POST", `/api/brands/${brand.id}/grid/reorder`, {
          contentIds: [p5.id, p3.id, p1.id],
        })
      ).body,
    );
    expect(res.items.map((i) => i.title)).toEqual(["5", "2", "3", "4", "1"]);
  });

  it("refuses posts of another brand, the trash, duplicates and bad moves", async () => {
    const brand = await createBrand();
    const other = await createBrand();
    const a = await createContent(brand.id, { title: "A" });
    const b = await createContent(brand.id, { title: "B" });
    const foreign = await createContent(other.id, { title: "X" });

    expectError(
      await api("POST", `/api/brands/${brand.id}/grid/reorder`, { contentIds: [foreign.id, a.id] }),
      400,
      "validation_error",
    );
    expectError(
      await api("POST", `/api/brands/${brand.id}/grid/reorder`, { contentIds: [a.id, a.id] }),
      400,
      "validation_error",
    );
    expectError(
      await api("POST", `/api/brands/${brand.id}/grid/move`, { contentId: a.id }),
      400,
      "validation_error",
    );
    expectError(
      await api("POST", `/api/brands/${brand.id}/grid/move`, {
        contentId: a.id,
        beforeId: b.id,
        afterId: b.id,
      }),
      400,
      "validation_error",
    );
    expect((await api("DELETE", `/api/contents/${b.id}`)).status).toBe(204);
    expectError(
      await api("POST", `/api/brands/${brand.id}/grid/move`, { contentId: a.id, beforeId: b.id }),
      400,
      "validation_error",
    );
    expectError(await api("GET", "/api/brands/missing/grid"), 404, "not_found");
    // Nothing was written.
    expect((await grid(brand.id)).items.map((i) => [i.id, i.gridPosition])).toEqual([[a.id, null]]);
  });
});
