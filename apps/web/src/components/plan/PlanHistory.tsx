import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { PLAN_HISTORY_ENTITIES, type AuditList, type AuditUndoResponse } from "@meridian/shared";
import { api, ApiError, query } from "../../lib/api.js";
import { monthLabel } from "../../lib/plan.js";
import { describeEntry, groupBatches, historyTime, type HistoryBatch, type HistoryNames } from "../../lib/planHistory.js";
import { ErrorText, LoadErrors } from "../ui.js";

export interface PlanHistoryProps {
  /** Names the plan knows (categories, groups); accounts are read here. */
  names: Omit<HistoryNames, "account">;
  /** One cell's history (the cell menu's "History"), or null for the whole plan. */
  cell: { month: string; categoryId: string } | null;
  canUndo: boolean;
  today: string;
  onClose: () => void;
  onUndone: (message: string) => void;
}

const PAGE = 100;
const SHOWN_PER_BATCH = 6;

/** The query key and parameters of the history list (shared with the tests). */
export function planHistoryQuery(cell: PlanHistoryProps["cell"], cursor: string | null) {
  const params = cell
    ? { entity: "month_plan", entityId: `${cell.month}:${cell.categoryId}`, limit: PAGE, ...(cursor ? { cursor } : {}) }
    : { entities: PLAN_HISTORY_ENTITIES.join(","), limit: PAGE, wholeBatches: true, ...(cursor ? { cursor } : {}) };
  return { queryKey: ["audit", "plan-history", params] as const, params };
}

/**
 * The plan's edit history (spec, Security: edits to plans keep history so they can be reviewed and
 * reverted; Phase 2 plan decision 11, audit decision A30): the audit entries of plan cells,
 * categories, groups, goals, recurring items and settings, newest first, grouped by the request
 * that wrote them, with who and when. An owner can undo a batch: the server puts back everything
 * it changed, created or deleted in one transaction (POST /audit/undo), or says why it cannot; the
 * undo is a new batch, so it can be undone the same way.
 */
export function PlanHistory({ names: planNames, cell, canUndo, today, onClose, onUndone }: PlanHistoryProps) {
  const qc = useQueryClient();
  const accounts = useQuery({ queryKey: ["accounts"], queryFn: () => api<Array<{ id: string; name: string }>>("/accounts") });
  const names = useMemo<HistoryNames>(() => {
    const accountNames = new Map((accounts.data ?? []).map((a) => [a.id, a.name]));
    return { ...planNames, account: (id) => accountNames.get(id) };
  }, [planNames, accounts.data]);
  const [cursors, setCursors] = useState<string[]>([]);
  const cursor = cursors[cursors.length - 1] ?? null;
  const { queryKey, params } = planHistoryQuery(cell, cursor);
  const history = useQuery({ queryKey, queryFn: () => api<AuditList>(`/audit${query(params)}`) });
  const batches = useMemo(() => groupBatches(history.data?.items ?? []), [history.data]);

  const undo = useMutation({
    // A cell's own history undoes that cell only; the plan's history undoes the whole request.
    mutationFn: async (batch: HistoryBatch) => {
      const send = (force: boolean) =>
        api<AuditUndoResponse>("/audit/undo", { method: "POST", body: { batchId: batch.batchId, today, force, ...(cell ? { entityId: `${cell.month}:${cell.categoryId}` } : {}) } });
      try {
        return (await send(false)).undone;
      } catch (error) {
        // Something changed the same values since: the owner decides.
        if (!(error instanceof ApiError) || error.code !== "changed_since") throw error;
        return window.confirm(`${error.message} Undo?`) ? (await send(true)).undone : null;
      }
    },
    onSuccess: (count) => {
      if (count === null) return;
      // An undo reaches categories, charges, payees, the cash flow and the dashboard: read everything again.
      void qc.invalidateQueries();
      setCursors([]);
      onUndone(`Undone: ${count} change${count === 1 ? "" : "s"} put back. The undo is in the history too.`);
    },
  });

  // The panel opens under the grid, which fills the screen: bring it into view, also when a cell's menu asks for another cell.
  const panel = useRef<HTMLElement>(null);
  const shownFor = cell ? `${cell.month}:${cell.categoryId}` : "plan";
  useEffect(() => panel.current?.scrollIntoView({ block: "start" }), [shownFor]);

  const title = cell ? `History of ${names.category(cell.categoryId) ?? "this category"} · ${monthLabel(cell.month)}` : "Plan history";
  return (
    <section ref={panel} className="card plan-history" aria-label={title}>
      <header className="card-head">
        <h2>{title}</h2>
        <div className="card-actions">
          <button type="button" className="link" onClick={onClose}>
            close
          </button>
        </div>
      </header>
      <p className="muted small">
        Planned amounts, categories, groups, goals, recurring items and settings, newest first; each group is one change (a fill-right, a plan from average, an edit).{" "}
        {canUndo ? (cell ? "Undo puts this cell back as it was before that change." : "Undo puts everything a change did back as it was before it: what it created is removed, what it deleted returns.") : "Owners can undo a change."}
      </p>
      <LoadErrors of={[history, accounts]} />
      <ErrorText error={undo.error} />
      {history.isPending && <p className="muted small">Loading the history…</p>}
      {history.data && batches.length === 0 && <p className="muted small">No changes recorded{cell ? " for this cell" : ""} yet.</p>}
      <ol className="plan-history-list">
        {batches.map((b) => (
          <li key={b.batchId}>
            <div className="row space wrap">
              <span>
                <strong>{historyTime(b.at)}</strong> <span className="muted">· {b.username ?? "system"}</span>{" "}
                <span className="muted small">
                  · {b.entries.length} change{b.entries.length === 1 ? "" : "s"}
                </span>
              </span>
              {canUndo && (
                <button type="button" className="secondary small" disabled={undo.isPending} onClick={() => undo.mutate(b)}>
                  Undo
                </button>
              )}
            </div>
            <ul className="small">
              {b.entries.slice(0, SHOWN_PER_BATCH).map((e) => (
                <li key={e.id}>{describeEntry(e, names)}</li>
              ))}
            </ul>
            {b.entries.length > SHOWN_PER_BATCH && (
              <details className="small">
                <summary>and {b.entries.length - SHOWN_PER_BATCH} more</summary>
                <ul>
                  {b.entries.slice(SHOWN_PER_BATCH).map((e) => (
                    <li key={e.id}>{describeEntry(e, names)}</li>
                  ))}
                </ul>
              </details>
            )}
          </li>
        ))}
      </ol>
      <div className="row">
        {cursors.length > 0 && (
          <button type="button" className="link small" onClick={() => setCursors((c) => c.slice(0, -1))}>
            ‹ newer
          </button>
        )}
        {history.data?.nextCursor && (
          <button type="button" className="link small" onClick={() => setCursors((c) => [...c, history.data!.nextCursor!])}>
            older ›
          </button>
        )}
      </div>
    </section>
  );
}
