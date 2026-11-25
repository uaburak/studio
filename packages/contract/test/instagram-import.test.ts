import { describe, expect, it } from "vitest";
import {
  INSTAGRAM_IMPORT_JOB_TYPE,
  INTERNAL_JOB_TYPES,
  InstagramImportPayload,
  instagramContentType,
  instagramImportArtboard,
  instagramImportFilename,
  instagramImportSlideHtml,
  instagramImportSummary,
  instagramImportTitle,
  JOB_PAYLOAD_SCHEMAS,
  JOB_TYPE_REQUIREMENTS,
  JobType,
  jobLane,
  parseInstagramImportFilename,
  readReelVersionInfo,
} from "../src/index.ts";

describe("Instagram history import rules (Faz I1)", () => {
  it("is a heavy, internal, brand job with its payload schema", () => {
    expect(JobType.options).toContain(INSTAGRAM_IMPORT_JOB_TYPE);
    expect(jobLane(INSTAGRAM_IMPORT_JOB_TYPE)).toBe("heavy");
    expect(INTERNAL_JOB_TYPES).toContain(INSTAGRAM_IMPORT_JOB_TYPE);
    expect(JOB_TYPE_REQUIREMENTS[INSTAGRAM_IMPORT_JOB_TYPE]).toEqual({
      brand: true,
      content: false,
    });
    expect(JOB_PAYLOAD_SCHEMAS[INSTAGRAM_IMPORT_JOB_TYPE]).toBe(InstagramImportPayload);
    expect(InstagramImportPayload.parse({ socialAccountId: "a" })).toEqual({
      socialAccountId: "a",
      reason: "manual",
    });
  });

  it("maps Meta's media and product types to Studio's post types", () => {
    expect(instagramContentType("IMAGE", "FEED", 1)).toBe("post");
    expect(instagramContentType("CAROUSEL_ALBUM", "FEED", 3)).toBe("carousel");
    expect(instagramContentType("CAROUSEL_ALBUM", "FEED", 1)).toBe("post");
    expect(instagramContentType("VIDEO", "REELS", 1)).toBe("reel");
    expect(instagramContentType("VIDEO", "FEED", 1)).toBe("reel");
    expect(instagramContentType("VIDEO", null, 1)).toBe("reel");
    expect(instagramContentType("IMAGE", "STORY", 1)).toBe("story");
  });

  it("names files so an interrupted import finds them again", () => {
    const name = instagramImportFilename("17900000000000001", 1, "video", ".mp4");
    expect(name).toBe("instagram-17900000000000001-2-video.mp4");
    expect(parseInstagramImportFilename(name)).toEqual({
      mediaId: "17900000000000001",
      index: 1,
      kind: "video",
    });
    expect(parseInstagramImportFilename("instagram-1-1.jpg")).toEqual({
      mediaId: "1",
      index: 0,
      kind: "image",
    });
    expect(parseInstagramImportFilename("tarla.png")).toBeNull();
  });

  it("titles a post by its caption's first line, else by its day", () => {
    expect(
      instagramImportTitle("\n  Bu haftanın şarkısı  \nikinci satır", "2024-03-12T09:00:00Z"),
    ).toBe("Bu haftanın şarkısı");
    expect([...instagramImportTitle("ş".repeat(120), "2024-03-12T09:00:00Z")]).toHaveLength(80);
    // Türkiye time: 22:30 UTC on 31 Dec is 1 January.
    expect(instagramImportTitle("", "2023-12-31T22:30:00Z")).toBe("Instagram · 1 Ocak 2024");
  });

  it("writes slides that show the picture and carry a Reel's video like Studio's reels", () => {
    const photo = instagramImportSlideHtml({
      mediaId: "m1",
      imageAssetId: "a1",
      width: 1080,
      height: 1350,
      reel: false,
      alt: 'A "B" <c>',
    });
    expect(photo).toContain('<meta name="studio:format" content="1080x1350">');
    expect(photo).toContain('src="/media/a1.jpg"');
    expect(photo).toContain('alt="A &quot;B&quot; &lt;c&gt;"');
    expect(photo).not.toContain("data-reel");
    const reel = instagramImportSlideHtml({
      mediaId: "m2",
      imageAssetId: "cover",
      width: 1080,
      height: 1920,
      reel: true,
      videoAssetId: "video",
      durationMs: 15000,
    });
    expect(readReelVersionInfo(reel)).toMatchObject({
      videoAssetId: "video",
      coverAssetId: "cover",
      durationMs: 15000,
    });
    expect(
      readReelVersionInfo(
        instagramImportSlideHtml({
          mediaId: "m3",
          imageAssetId: "c",
          width: 9,
          height: 16,
          reel: true,
        }),
      ).videoAssetId,
    ).toBeNull();
  });

  it("fits sizes into the artboard limit and summarises in Turkish", () => {
    expect(instagramImportArtboard(1440, 1800)).toEqual({ width: 1440, height: 1800 });
    expect(instagramImportArtboard(8192, 4096)).toEqual({ width: 4096, height: 2048 });
    expect(
      instagramImportSummary({
        imported: 312,
        skipped: 4,
        alreadyInStudio: 0,
        videosWithoutFile: 0,
      }),
    ).toBe("312 paylaşım çekildi, 4 atlandı");
    expect(
      instagramImportSummary({
        imported: 0,
        skipped: 0,
        alreadyInStudio: 12,
        videosWithoutFile: 1,
      }),
    ).toBe("0 paylaşım çekildi, 12 zaten Studio'daydı, 1 videonun yalnızca kapağı alındı");
  });
});
