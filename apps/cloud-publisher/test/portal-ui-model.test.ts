import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  brandPath,
  dayKey,
  formatDay,
  groupByDay,
  monthGrid,
  parseRoute,
  postPath,
  postStatusLabel,
  profileCounts,
  profileGrid,
  shiftMonth,
} from "../public/lib/model.js";

const post = (id: string, status: string, when: string | null, published = false) => ({
  id,
  status,
  scheduledAt: published ? null : when,
  publishedAt: published ? when : null,
});

describe("panel helpers", () => {
  it("label every customer-facing status in Turkish", () => {
    expect(["in_review", "approved", "scheduled", "published"].map(postStatusLabel)).toEqual([
      "Onay bekliyor",
      "Onaylandı",
      "Planlandı",
      "Yayınlandı",
    ]);
  });

  it("put posts on the Istanbul calendar day", () => {
    // 22:30 UTC on the 4th is 01:30 on the 5th in Istanbul (UTC+3).
    expect(dayKey("2026-12-04T22:30:00.000Z")).toBe("2026-12-05");
    const grouped = groupByDay([
      post("b", "scheduled", "2026-12-05T12:00:00.000Z"),
      post("a", "published", "2026-12-04T22:30:00.000Z", true),
      post("x", "in_review", null),
    ]);
    expect([...grouped.keys()]).toEqual(["2026-12-05"]);
    expect(grouped.get("2026-12-05")?.map((p) => p.id)).toEqual(["a", "b"]);
    expect(formatDay("2026-12-05")).toBe("5 Aralık");
  });

  it("build a Monday-first 6-week month grid", () => {
    const weeks = monthGrid(2026, 12); // 1 December 2026 is a Tuesday
    expect(weeks).toHaveLength(6);
    expect(weeks[0]?.[0]).toEqual({ day: "2026-11-30", date: 30, inMonth: false });
    expect(weeks[0]?.[1]).toEqual({ day: "2026-12-01", date: 1, inMonth: true });
    expect(weeks.flat().filter((d) => d.inMonth)).toHaveLength(31);
    expect(shiftMonth(2026, 12, 1)).toEqual({ year: 2027, month: 1 });
    expect(shiftMonth(2026, 1, -1)).toEqual({ year: 2025, month: 12 });
  });

  it("show only published and planned posts on the profile, newest first", () => {
    const posts = [
      post("old", "published", "2026-11-01T09:00:00.000Z", true),
      post("next", "scheduled", "2026-12-10T09:00:00.000Z"),
      post("review", "in_review", "2026-12-12T09:00:00.000Z"),
    ];
    expect(profileGrid(posts).map((p) => p.id)).toEqual(["next", "old"]);
    expect(profileCounts(posts)).toEqual({ published: 1, planned: 1, waiting: 1 });
  });

  it("parse only known in-app routes", () => {
    expect(parseRoute("/")).toEqual({ name: "home" });
    expect(parseRoute("/app/")).toEqual({ name: "home" });
    expect(parseRoute("/app/davet")).toEqual({ name: "invite" });
    expect(parseRoute("/app/yonetim")).toEqual({ name: "admin" });
    expect(parseRoute("/app/m/brand-a")).toEqual({ name: "postlar", brandId: "brand-a" });
    expect(parseRoute("/app/m/brand-a/profil")).toEqual({ name: "profil", brandId: "brand-a" });
    expect(parseRoute("/app/m/brand-a/post/p-1")).toEqual({
      name: "post",
      brandId: "brand-a",
      postId: "p-1",
    });
    for (const bad of ["/app/m/../x", "/app/m/a/ayarlar", "/app/m/<script>", "/etc/passwd"]) {
      expect(parseRoute(bad), bad).toBeNull();
    }
    expect(parseRoute(brandPath("brand a", "planlar"))).toBeNull(); // ids never contain spaces
    expect(parseRoute(postPath("brand-a", "p-1"))?.name).toBe("post");
  });
});

describe("panel files", () => {
  it("are served from the asset layer with the security headers", async () => {
    for (const path of ["/main.js", "/app.js", "/lib/model.js", "/app.css"]) {
      const res = await env.ASSETS.fetch(`https://publisher.test${path}`);
      expect(res.status, path).toBe(200);
    }
    const page = await env.ASSETS.fetch("https://publisher.test/app/m/brand-a/profil", {
      headers: { accept: "text/html", "sec-fetch-mode": "navigate" },
    });
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(await page.text()).toContain('src="/main.js"');
  });
});
