// Ayarlar → Hesaplar, Instagram history import (Faz I1): the account row's line (progress while
// the job runs, the summary afterwards) and the notice when the import ends.
import type { InstagramImportStatus, Job } from "@studio/contract";
import { describe, expect, it } from "vitest";
import {
  importLine,
  liveImportJob,
} from "../../src/renderer/features/accounts/instagram-import.tsx";
import { finishedNotice, jobTitle, noticeRoute } from "../../src/shared/notices.ts";

const job = (over: Partial<Job>): Job =>
  ({
    id: "j1",
    type: "instagram.import_history",
    status: "running",
    payload: { socialAccountId: "acc-1", reason: "connect" },
    brandId: "b1",
    createdAt: "2026-11-26T09:00:00.000Z",
    updatedAt: "2026-11-26T09:00:00.000Z",
    ...over,
  }) as Job;

const status = (over: Partial<InstagramImportStatus>): InstagramImportStatus => ({
  socialAccountId: "acc-1",
  importedCount: 0,
  lastImportedAt: null,
  jobId: "j1",
  jobStatus: "succeeded",
  progress: null,
  message: null,
  output: null,
  ...over,
});

describe("Instagram history import on the account row", () => {
  it("finds the account's newest import job in the live feed", () => {
    const jobs = [
      job({ id: "j1", status: "succeeded" }),
      job({ id: "j3", status: "running" }),
      job({ id: "j4", payload: { socialAccountId: "acc-2" } }),
      job({ id: "j5", type: "insights.sync", payload: { socialAccountId: "acc-1" } }),
    ];
    expect(liveImportJob(jobs, "acc-1")?.id).toBe("j3");
    expect(liveImportJob(jobs, "acc-9")).toBeNull();
  });

  it("shows progress while running and the summary when done", () => {
    expect(
      importLine(undefined, job({ progress: 0.42, progressMessage: "120/312 paylaşım çekiliyor" })),
    ).toEqual({ text: "Geçmiş: 120/312 paylaşım çekiliyor · %42", tone: "accent" });
    expect(importLine(undefined, job({ status: "queued" }))).toEqual({
      text: "Geçmiş: sırada",
      tone: "accent",
    });
    expect(
      importLine(
        status({ message: "312 paylaşım çekildi, 4 atlandı" }),
        job({ status: "succeeded" }),
      ),
    ).toEqual({ text: "Geçmiş: 312 paylaşım çekildi, 4 atlandı", tone: "muted" });
    expect(
      importLine(status({ jobStatus: "failed", message: "Hesabı yeniden bağlayın." }), null),
    ).toEqual({ text: "Geçmiş çekilemedi: Hesabı yeniden bağlayın.", tone: "danger" });
    expect(importLine(status({ jobStatus: null, jobId: null }), null)).toBeNull();
  });

  it("tells when the import ended, with its summary, and opens Postlar", () => {
    const done = job({
      status: "succeeded",
      output: { summary: "312 paylaşım çekildi, 4 atlandı" },
    });
    expect(jobTitle(done)).toBe("Instagram geçmişini çekme");
    expect(noticeRoute(done)).toBe("posts");
    expect(finishedNotice(done, jobTitle(done))).toEqual({
      id: "job-j1-succeeded",
      title: "Instagram geçmişi çekildi",
      body: "312 paylaşım çekildi, 4 atlandı",
      route: "posts",
    });
    expect(finishedNotice(job({ status: "failed", error: "Token geçersiz" }), "x")?.body).toBe(
      "Token geçersiz",
    );
  });
});
