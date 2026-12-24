import type { RetirementProfileDoc } from "@meridian/shared";
import { historyTime } from "../../lib/planHistory.js";
import type { ChangeNames } from "../../lib/retirement.js";
import { scenarioHistoryRows } from "../../lib/retirementScenario.js";
import { Card, Empty, ErrorText } from "../ui.js";
import { useScenarioHistory } from "./queries.js";

/** Who changed the scenario and how, with the way back (§5.3 "History"). */
export function ScenarioHistory({ id, doc, names, ruleSets, onRevert, pending }: { id: string; doc: RetirementProfileDoc; names: ChangeNames; ruleSets: ReadonlyArray<{ id: string; label: string }>; onRevert: ((auditId: string) => void) | undefined; pending: boolean }) {
  const history = useScenarioHistory(id);
  const rows = scenarioHistoryRows(history.data?.pages.flatMap((p) => p.items) ?? [], doc, names, ruleSets);
  return (
    <Card title="History">
      <ErrorText error={history.error} />
      {history.isPending && <p className="muted">Loading…</p>}
      {history.data && rows.length === 0 && <Empty>No changes recorded yet.</Empty>}
      <ul className="ret-items">
        {rows.map((r) => (
          <li key={r.id} className="ret-item">
            <div className="row space">
              <span className="muted small">
                {historyTime(r.at)}
                {r.username && ` · ${r.username}`}
              </span>
              {r.revertible && onRevert && (
                <button type="button" className="link small" disabled={pending} onClick={() => onRevert(r.id)}>
                  Revert to before this
                </button>
              )}
            </div>
            <ul className="ret-plain small">
              {r.lines.map((l, i) => (
                <li key={i}>{l}</li>
              ))}
            </ul>
          </li>
        ))}
      </ul>
      {history.hasNextPage && (
        <button type="button" className="secondary" disabled={history.isFetchingNextPage} onClick={() => void history.fetchNextPage()}>
          {history.isFetchingNextPage ? "Loading…" : "Show older changes"}
        </button>
      )}
    </Card>
  );
}
