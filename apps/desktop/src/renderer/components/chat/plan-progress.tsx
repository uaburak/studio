// An accepted plan's list under its turn (2026-12-07, Burak: "burada hepsini görmem lazım, işi
// başlamamış olsa bile planı belli olması ve orada sırasını beklemesi lazım"): one row per post of
// the plan from the moment it is accepted. In line: an empty circle; being made: a spinner; ready:
// a check and its picture. A post with a product picture opens into that picture's report (and
// its approval, when it asks); others open into their post.
import type { ApprovalRequest, Plan } from "@studio/contract";
import { useContext, useState } from "react";
import { ApprovalRow, PostLink } from "../../features/approvals/approval-card.tsx";
import { useApprovals } from "../../features/approvals/approvals-data.ts";
import { verdictOf } from "../../features/approvals/report-view.ts";
import { useContent, useVersion } from "../../features/posts/data.ts";
import { ApiContext } from "../../lib/api.ts";
import { shortDate } from "../../lib/format.ts";
import { useJobsSnapshot } from "../../state/studio.tsx";
import { useNow } from "./blocks-clock.ts";
import { FoldBody, FoldList, FoldListItem, FoldRow, type FoldState } from "./fold.tsx";
import { type BoardPhase, type BoardTile, boardTiles, PHASE_LABEL } from "./plan-board.tsx";

const PHASE_STATE: Record<BoardPhase, FoldState> = {
  waiting: "waiting",
  designing: "running",
  picture: "running",
  placing: "running",
  ready: "done",
  stuck: "error",
};

/** The picture shown for a post: the newest request that is not replaced, asking first. */
function approvalFor(approvals: readonly ApprovalRequest[], contentId: string | null) {
  if (!contentId) return null;
  const own = approvals.filter((a) => a.contentId === contentId && a.status !== "superseded");
  return own.find((a) => a.status === "pending") ?? own[own.length - 1] ?? null;
}

/** "10 post · 2 hazır · 1 görsel üretiliyor · 7 sırada"; done: "10 post hazır". */
export function planProgressWords(tiles: readonly BoardTile[]): { title: string; meta: string } {
  const count = (p: BoardPhase) => tiles.filter((t) => t.phase === p).length;
  const ready = count("ready");
  if (tiles.length > 0 && ready === tiles.length)
    return { title: `${tiles.length} post hazır`, meta: "" };
  const making = count("designing") + count("picture") + count("placing");
  const parts = [
    ready ? `${ready} hazır` : null,
    making ? `${making} üretiliyor` : null,
    count("waiting") ? `${count("waiting")} sırada` : null,
    count("stuck") ? `${count("stuck")} takıldı` : null,
  ].filter(Boolean);
  return { title: `${tiles.length} post`, meta: parts.join(" · ") };
}

export function PlanProgress({
  plan,
  approvalIds,
}: {
  plan: Plan;
  approvalIds: readonly string[];
}) {
  const { jobs, presence } = useJobsSnapshot();
  const now = useNow(5_000, true);
  const tiles = boardTiles(plan, jobs, presence, now);
  const busy = tiles.some((t) => t.phase !== "ready" && t.phase !== "stuck");
  const queries = useApprovals(approvalIds);
  const approvals = queries.flatMap((q) => (q.data ? [q.data] : []));
  const [open, setOpen] = useState(true);
  if (tiles.length === 0) return null;
  const shown = new Set<string>();
  const rows = tiles.map((tile) => {
    const approval = approvalFor(approvals, tile.item.contentId);
    if (approval)
      for (const a of approvals) if (a.contentId === tile.item.contentId) shown.add(a.id);
    return { tile, approval };
  });
  // Pictures of the turn that are not of the plan's posts: after the plan's rows.
  const others = approvals.filter((a) => !shown.has(a.id) && a.status !== "superseded");
  const asks = approvals.filter((a) => a.status === "pending").length;
  const look = rows.filter((r) => r.approval && verdictOf(r.approval) === "look").length;
  const stuck = tiles.some((t) => t.phase === "stuck");
  const { title, meta } = planProgressWords(tiles);
  const state: FoldState = busy ? "running" : stuck ? "error" : asks > 0 ? "warning" : "done";
  return (
    <section data-testid="plan-progress" aria-label="Planın postları" className="my-3">
      <FoldRow
        state={state}
        title={title}
        meta={meta || null}
        flag={
          asks > 0
            ? `${asks} tanesi onay bekliyor`
            : look > 0
              ? `${look} tanesine bakman gerekiyor`
              : null
        }
        open={open}
        onToggle={() => setOpen(!open)}
        label="Planın postlarını göster"
      >
        <FoldList label="Planın postları">
          {rows.map(({ tile, approval }) => (
            <FoldListItem key={tile.item.id}>
              {approval && tile.phase !== "waiting" ? (
                <ApprovalRow approval={approval} />
              ) : (
                <PlanItemRow tile={tile} />
              )}
            </FoldListItem>
          ))}
          {others.map((a) => (
            <FoldListItem key={a.id}>
              <ApprovalRow approval={a} />
            </FoldListItem>
          ))}
        </FoldList>
      </FoldRow>
    </section>
  );
}

function PlanItemRow({ tile }: { tile: BoardTile }) {
  const api = useContext(ApiContext);
  return api ? <LivePlanItemRow tile={tile} /> : <PlanItemRowView tile={tile} picture={null} />;
}

function LivePlanItemRow({ tile }: { tile: BoardTile }) {
  const ready = tile.phase === "ready";
  const content = useContent(ready ? tile.item.contentId : null);
  const version = useVersion(
    ready ? tile.item.contentId : null,
    content.data?.currentVersion?.version,
  );
  return <PlanItemRowView tile={tile} picture={version.data?.slides[0]?.renderedAssetId ?? null} />;
}

function PlanItemRowView({ tile, picture }: { tile: BoardTile; picture: string | null }) {
  const [open, setOpen] = useState(false);
  const { item, phase, detail } = tile;
  const date = item.date ? shortDate(item.date) : null;
  const meta = [date, phase === "ready" ? null : PHASE_LABEL[phase].toLocaleLowerCase("tr-TR")]
    .filter(Boolean)
    .join(" · ");
  const opens = phase === "ready" || phase === "stuck";
  return (
    <div data-testid="plan-item-row" data-phase={phase}>
      <FoldRow
        state={PHASE_STATE[phase]}
        title={item.title}
        meta={meta || null}
        thumbnails={picture ? [{ assetId: picture, caption: item.title }] : []}
        open={open}
        onToggle={() => setOpen(!open)}
        label={`Ayrıntıları göster: ${item.title}`}
        strong
      >
        {opens ? (
          <FoldBody>
            {phase === "stuck" && (
              <p className="selectable text-footnote text-danger">
                {detail ?? "Üretim takıldı; panodan yeniden deneyebilirsin."}
              </p>
            )}
            {item.contentId && <PostLink contentId={item.contentId} />}
          </FoldBody>
        ) : null}
      </FoldRow>
    </div>
  );
}
