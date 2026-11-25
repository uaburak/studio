import { env } from "cloudflare:workers";
import {
  BrandSeriesProfile,
  buildSeriesProfile,
  Job,
  type SeriesPostFeatures,
} from "@studio/contract";
import { describe, expect, it } from "vitest";
import { createDb } from "../src/db/client.ts";
import { insertSeriesProfileJob } from "../src/lib/series-profile.ts";
import { api, approvedContent, createBrand, expectError } from "./helpers.ts";

/*
 * The brand's series profile (Faz S): stored computed profile + owner settings, `next` computed
 * on read, and the `brand.series_profile` job queued once per brand after approvals.
 */

function feature(i: number): SeriesPostFeatures {
  return {
    contentId: `c-${String(i).padStart(3, "0")}`,
    version: 1,
    title: `${i} · ${i % 3 === 0 ? "Özellik" : "İpucu"} · Konu`,
    type: "post",
    status: "scheduled",
    at: new Date(Date.UTC(2026, 11, 1 + i, 17)).toISOString(),
    dated: true,
    source: "canvas",
    ground: i % 2 ? "dark" : "light",
    groundColor: i % 2 ? "#0A0A0A" : "#ECECEE",
    colors: [],
    device: { present: i % 3 === 0, model: null },
    photo: false,
    textDensity: "low",
    textChars: 60,
    headline: { form: "stack", place: "top" },
    category: i % 3 === 0 ? "Özellik" : "İpucu",
    categorySource: "title",
    archetype: null,
    slides: 1,
    thumbnailAssetId: null,
    vision: false,
    family: null,
  };
}

async function queuedFor(brandId: string) {
  const rows = await env.DB.prepare(
    "select id from jobs where type = 'brand.series_profile' and status = 'queued' and brand_id = ?",
  )
    .bind(brandId)
    .all();
  return rows.results.length;
}

describe("series profile routes", () => {
  it("is empty until computed, stores the worker's profile and the owner's settings apart", async () => {
    const brand = await createBrand();
    const empty = await api<BrandSeriesProfile>("GET", `/api/brands/${brand.id}/series-profile`);
    expect(empty.status).toBe(200);
    expect(BrandSeriesProfile.parse(empty.body)).toMatchObject({ profile: null, next: null });

    const profile = buildSeriesProfile(
      Array.from({ length: 12 }, (_, i) => feature(i)),
      { now: new Date("2026-11-25T10:00:00Z") },
    );
    const put = await api<BrandSeriesProfile>("PUT", `/api/brands/${brand.id}/series-profile`, {
      profile,
    });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    // The last post (#11) is dark: the next undated post is light.
    expect(put.body.next?.ground?.value).toBe("light");
    expect(put.body.next?.position).toBe(13);

    const settings = await api<BrandSeriesProfile>(
      "PUT",
      `/api/brands/${brand.id}/series-settings`,
      { disabledFamilies: ["device"], rhythm: "off" },
    );
    expect(settings.status).toBe(200);
    expect(settings.body.settings).toEqual({
      disabledFamilies: ["device"],
      rhythm: "off",
      customGrounds: [],
    });
    expect(settings.body.next?.ground).toBeNull();

    // A recompute keeps the owner's settings.
    const again = await api<BrandSeriesProfile>("PUT", `/api/brands/${brand.id}/series-profile`, {
      profile,
    });
    expect(again.body.settings.rhythm).toBe("off");
    expect(again.body.profile?.families.length).toBeGreaterThan(0);
  });

  it("refuses a bad profile and an unknown brand", async () => {
    const brand = await createBrand();
    const bad = await api("PUT", `/api/brands/${brand.id}/series-profile`, { profile: { v: 9 } });
    expectError(bad, 400, "validation_error");
    expectError(await api("GET", "/api/brands/nope/series-profile"), 404, "not_found");
    expectError(
      await api("PUT", `/api/brands/${brand.id}/series-settings`, { rhythm: "sometimes" }),
      400,
      "validation_error",
    );
  });

  it("queues one recompute per brand after approvals and on refresh", async () => {
    const brand = await createBrand();
    await approvedContent(brand.id);
    await approvedContent(brand.id);
    expect(await queuedFor(brand.id)).toBe(1);
    const refresh = await api<Job>("POST", `/api/brands/${brand.id}/series-profile/refresh`);
    expect(refresh.status, JSON.stringify(refresh.body)).toBe(200);
    expect(Job.parse(refresh.body).type).toBe("brand.series_profile");
    expect(await queuedFor(brand.id)).toBe(1);
    // Inside the Hub (after an import): none while one waits.
    expect(
      await insertSeriesProfileJob(createDb(env.DB), brand.id, "import", new Date()),
    ).toBeNull();
  });
});
