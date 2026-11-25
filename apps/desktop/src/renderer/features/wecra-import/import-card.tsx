// Ayarlar → Markalar → a brand's "Wecra dosyasından aktar…" (W5): pick a Wecra file of this Mac
// and its page, see which frame becomes which post (and what matches nothing), then import —
// the canvas runner's `canvas.import` job does the work (canvas-runner/import.ts) and its report
// is shown here. Any brand: the match is by the numbers in the names.
import {
  type Brand,
  CanvasImportOutput,
  type CanvasImportPayloadInput,
  type Content,
  type Job,
} from "@studio/contract";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import type { WecraFileInfo, WecraOutlinePage } from "../../../shared/wecra-files.ts";
import { Button, Checkbox, Spinner, TagPill } from "../../components/ui/controls.tsx";
import { describeError, useApi } from "../../lib/api.ts";
import { bridge } from "../../lib/bridge.ts";
import { type ImportPlan, numberLabel, pickPage, planImport } from "./mapping.ts";

const LOCKED = new Set(["publishing", "published"]);
const TERMINAL = new Set(["succeeded", "failed", "cancelled"]);

const selectClass = "h-7 min-w-0 max-w-full rounded-[8px] bg-field px-2 text-body text-fg";

export function WecraImportCard({ brand, onDone }: { brand: Brand; onDone(): void }) {
  const api = useApi();
  const queryClient = useQueryClient();
  const files = bridge().wecraFiles;
  const [list, setList] = useState<WecraFileInfo[] | null>(null);
  const [fileKey, setFileKey] = useState("");
  const [pages, setPages] = useState<WecraOutlinePage[] | null>(null);
  const [pageId, setPageId] = useState("");
  const [posts, setPosts] = useState<Content[] | null>(null);
  const [approve, setApprove] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [job, setJob] = useState<Job | null>(null);

  useEffect(() => {
    if (!files) return;
    files.list().then(
      (l) => {
        setList(l);
        setFileKey((k) => k || (l[0]?.fileKey ?? ""));
      },
      (e) => setError(describeError(e)),
    );
  }, [files]);

  useEffect(() => {
    let alive = true;
    (async () => {
      const out: Content[] = [];
      let cursor: string | undefined;
      for (let i = 0; i < 50; i++) {
        const page = await api.contents.list({
          brandId: brand.id,
          limit: 100,
          ...(cursor ? { cursor } : {}),
        });
        out.push(...page.items);
        if (!page.nextCursor) break;
        cursor = page.nextCursor;
      }
      if (alive) setPosts(out);
    })().catch((e) => alive && setError(describeError(e)));
    return () => {
      alive = false;
    };
  }, [api, brand.id]);

  // The file's pages (an outline of a copy; the copy goes at once — the job makes its own).
  useEffect(() => {
    if (!files || !fileKey) return;
    let alive = true;
    setPages(null);
    setError(null);
    files.open(fileKey).then(
      (opened) => {
        void files.close(opened.copyId);
        if (!alive) return;
        setPageId("");
        setPages(opened.pages);
      },
      (e) => alive && setError(describeError(e)),
    );
    return () => {
      alive = false;
    };
  }, [files, fileKey]);
  // The page whose frames make the most posts (once both are known; the owner may pick another).
  useEffect(() => {
    if (pages && posts && !pageId) setPageId(pickPage(pages, undefined, posts)?.id ?? "");
  }, [pages, posts, pageId]);

  const page = pages?.find((p) => p.id === pageId) ?? null;
  const plan: ImportPlan | null = useMemo(
    () => (page && posts ? planImport(page.frames, posts) : null),
    [page, posts],
  );
  const ready = plan?.matches.filter((m) => !m.problem && !LOCKED.has(m.post.status)) ?? [];

  // The job, followed to its end.
  useEffect(() => {
    if (!job || TERMINAL.has(job.status)) return;
    const timer = setTimeout(() => {
      api.jobs.get(job.id).then(setJob, (e) => setError(describeError(e)));
    }, 2_000);
    return () => clearTimeout(timer);
  }, [api, job]);
  useEffect(() => {
    // The posts' new versions, approvals and schedules everywhere they are shown.
    if (job?.status === "succeeded") void queryClient.invalidateQueries();
  }, [job?.status, queryClient]);

  const run = async () => {
    setError(null);
    try {
      const payload: CanvasImportPayloadInput = { fileKey, page: pageId, dryRun: false, approve };
      setJob(
        await api.jobs.create({
          type: "canvas.import",
          brandId: brand.id,
          payload: payload as Record<string, unknown>,
          maxAttempts: 1,
        }),
      );
    } catch (e) {
      setError(describeError(e));
    }
  };

  const running = job !== null && !TERMINAL.has(job.status);
  const report = job?.status === "succeeded" ? CanvasImportOutput.safeParse(job.output) : null;

  return (
    <div className="mb-3 rounded-[12px] border border-border p-4 animate-fade-in">
      <h4 className="mb-1 text-heading font-semibold text-fg">Wecra dosyasından aktar</h4>
      <p className="mb-3 text-footnote text-fg-3">
        {brand.name} postları, Wecra'daki karelerle başlıktaki numaradan eşleşir (“06 · …”;
        carousel'in diğer kareleri “06 · 2/4 · …”). Her post düzenlenebilir bir Wecra belgesi olarak
        yeni sürüm alır; Wecra dosyasına dokunulmaz.
      </p>
      {!files ? (
        <p className="text-body text-fg-2">
          Wecra dosyaları yalnızca Studio'nun Mac uygulamasından okunur.
        </p>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="Wecra dosyası"
            className={selectClass}
            value={fileKey}
            disabled={running || !list}
            onChange={(e) => setFileKey(e.target.value)}
          >
            {(list ?? []).map((f) => (
              <option key={f.fileKey} value={f.fileKey}>
                {f.name}
              </option>
            ))}
          </select>
          <select
            aria-label="Sayfa"
            className={selectClass}
            value={pageId}
            disabled={running || !pages}
            onChange={(e) => setPageId(e.target.value)}
          >
            {(pages ?? []).map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} ({p.frames.length})
              </option>
            ))}
          </select>
          {(!list || (fileKey && !pages) || !posts) && !error && <Spinner size={12} />}
        </div>
      )}
      {list?.length === 0 && (
        <p className="mt-2 text-body text-fg-2">Bu Mac'te Wecra dosyası yok.</p>
      )}

      {plan && !job && <PlanPreview plan={plan} />}
      {job && <JobState job={job} />}
      {report?.success && <Report report={report.data} />}
      {error && <p className="mt-2 text-body text-danger">{error}</p>}

      <div className="mt-4 flex flex-wrap items-center gap-3">
        <Checkbox checked={approve} onChange={setApprove} disabled={running || job !== null}>
          Onayla, planlı saatleri koru
        </Checkbox>
        <span className="min-w-0 flex-1" />
        <Button onClick={onDone}>{job && !running ? "Kapat" : "Vazgeç"}</Button>
        {!job && (
          <Button
            variant="primary"
            disabled={!plan || ready.length === 0 || running}
            onClick={() => void run()}
          >
            {ready.length ? `${ready.length} postu aktar` : "Aktar"}
          </Button>
        )}
      </div>
    </div>
  );
}

function PlanPreview({ plan }: { plan: ImportPlan }) {
  return (
    <div className="mt-3 flex flex-col gap-2">
      <ul className="max-h-[280px] overflow-y-auto rounded-[8px] border border-border">
        {plan.matches.map((m) => {
          const skip = m.problem ?? (LOCKED.has(m.post.status) ? "Yayımlanmış; değişmez." : null);
          return (
            <li
              key={m.post.id}
              className="flex items-center gap-2 border-b border-border px-2 py-1 text-body last:border-b-0"
            >
              <span className="w-7 shrink-0 tabular-nums text-fg-3">{m.number}</span>
              <span
                className="min-w-0 flex-1 truncate text-fg"
                title={m.frames.map((f) => f.name).join("\n")}
              >
                {m.post.title}
              </span>
              <span className="shrink-0 text-footnote text-fg-3">{m.frames.length} kare</span>
              {skip ? (
                <span title={skip}>
                  <TagPill tone="warning">Atlanacak</TagPill>
                </span>
              ) : (
                <TagPill tone="accent">Aktarılacak</TagPill>
              )}
            </li>
          );
        })}
      </ul>
      {plan.unmatchedFrames.length > 0 && (
        <details className="text-footnote text-fg-2">
          <summary>Postu olmayan kareler ({plan.unmatchedFrames.length})</summary>
          <ul className="mt-1 pl-4">
            {plan.unmatchedFrames.map((f) => (
              <li key={f.id}>
                {f.name} — {f.reason}
              </li>
            ))}
          </ul>
        </details>
      )}
      {plan.unmatchedPosts.length > 0 && (
        <details className="text-footnote text-fg-2">
          <summary>Karesi olmayan postlar ({plan.unmatchedPosts.length})</summary>
          <ul className="mt-1 pl-4">
            {plan.unmatchedPosts.map((p) => (
              <li key={p.id}>
                {p.title} — {p.reason}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

function JobState({ job }: { job: Job }) {
  if (job.status === "failed")
    return (
      <p className="mt-3 text-body text-danger">Aktarım olmadı: {job.error ?? "bilinmeyen hata"}</p>
    );
  if (job.status === "cancelled")
    return <p className="mt-3 text-body text-fg-2">Aktarım durduruldu.</p>;
  if (job.status === "succeeded") return null;
  return (
    <p className="mt-3 flex items-center gap-2 text-body text-fg-2">
      <Spinner size={12} />
      {job.status === "queued"
        ? "Sırada (Studio'nun tuvali hazır olunca başlar)…"
        : `${Math.round((job.progress ?? 0) * 100)}% · ${job.progressMessage ?? "Aktarılıyor"}`}
    </p>
  );
}

function Report({ report }: { report: CanvasImportOutput }) {
  const s = report.summary;
  return (
    <div className="mt-3 flex flex-col gap-2">
      <p className="text-body text-fg">
        {s.imported} post aktarıldı, {s.approved} onaylandı
        {s.skipped ? `, ${s.skipped} atlandı` : ""}
        {s.failed ? `, ${s.failed} olmadı` : ""}.
      </p>
      <ul className="max-h-[280px] overflow-y-auto rounded-[8px] border border-border">
        {report.matches.map((m) => (
          <li
            key={m.contentId}
            className="flex items-center gap-2 border-b border-border px-2 py-1 text-body last:border-b-0"
          >
            <span className="w-7 shrink-0 tabular-nums text-fg-3">
              {numberLabel(Number(m.number))}
            </span>
            <span
              className="min-w-0 flex-1 truncate text-fg"
              title={m.reason ?? m.result?.approveError ?? ""}
            >
              {m.title}
            </span>
            {m.result && (
              <span className="shrink-0 text-footnote text-fg-3">
                v{m.result.version}
                {m.result.diff ? ` · fark %${m.result.diff.meanPercent}` : ""}
                {m.result.schedules.length
                  ? ` · ${m.result.schedules.filter((x) => x.scheduleId).length}/${m.result.schedules.length} plan`
                  : ""}
              </span>
            )}
            <TagPill
              tone={
                m.action === "failed"
                  ? "danger"
                  : m.action === "skip"
                    ? "warning"
                    : m.result?.approved
                      ? "success"
                      : "neutral"
              }
            >
              {m.action === "failed"
                ? "Olmadı"
                : m.action === "skip"
                  ? "Atlandı"
                  : m.result?.approved
                    ? "Onaylandı"
                    : "Aktarıldı"}
            </TagPill>
          </li>
        ))}
      </ul>
      {report.notes.length > 0 && (
        <ul className="text-footnote text-warning">
          {report.notes.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      )}
    </div>
  );
}
