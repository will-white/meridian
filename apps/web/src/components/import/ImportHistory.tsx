import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ImportHistoryItem, UndoImportResponse } from "@meridian/shared";
import { api, ApiError } from "../../lib/api.js";
import { importHistoryLine, undoResultText } from "../../lib/ledgerCorrections.js";
import { invalidateInvestments, useIsViewer } from "../investments/queries.js";
import { Card, Empty, ErrorText } from "../ui.js";
import { PREVIEW_KEY } from "./previewQuery.js";

export const IMPORT_HISTORY_KEY = ["import-history"] as const;

/** What undoing an import does to the household's data, on the button. */
export function undoTitle(h: Pick<ImportHistoryItem, "rowsHeld" | "positionsDate">): string {
  const rows = h.rowsHeld > 0 ? `Deletes the ${h.rowsHeld} row${h.rowsHeld === 1 ? "" : "s"} this import added that are still here` : null;
  const positions = h.positionsDate ? "puts the day's positions back as they were" : null;
  if (rows) return positions ? `${rows} and ${positions}` : rows;
  return positions ? positions.charAt(0).toUpperCase() + positions.slice(1) : "Forgets the rows this import found already in the ledger, so the file can be imported again";
}

/**
 * Take an import of any kind back out (audit a5-ingest-transfers-09; Phase 6: trades, positions
 * and OFX files too). Rows edited by hand since stop it (409 `edited_rows`); it is then asked
 * once more, with the server's count.
 */
export function useImportUndo() {
  const qc = useQueryClient();
  const undo = useMutation({
    mutationFn: (v: { id: string; force: boolean }) => api<UndoImportResponse>(`/import/${v.id}/undo`, { method: "POST", body: { force: v.force } }),
    onSuccess: () => {
      invalidateInvestments(qc);
      for (const queryKey of [["transactions"], IMPORT_HISTORY_KEY, PREVIEW_KEY]) void qc.invalidateQueries({ queryKey });
    },
    onError: (error, v) => {
      if (error instanceof ApiError && error.code === "edited_rows" && !v.force && window.confirm(`${error.message}. Continue?`)) undo.mutate({ id: v.id, force: true });
    },
  });
  const ask = (id: string) => {
    if (window.confirm("Take this import back out? The rows it added are deleted; the file can be imported again.")) undo.mutate({ id, force: false });
  };
  return { ask, reset: undo.reset, data: undo.data, error: undo.error, isPending: undo.isPending, pendingId: undo.isPending ? undo.variables.id : null };
}

/**
 * Audit a5-ingest-transfers, second round: the latest imports, so one can be undone after the page
 * that made it is gone (a file imported into the wrong account, or with the wrong sign, noticed
 * later in the register). Phase 6: files of every kind. A viewer sees the list without the undo.
 */
export function ImportHistory() {
  const viewer = useIsViewer();
  const undo = useImportUndo();
  const history = useQuery({ queryKey: IMPORT_HISTORY_KEY, queryFn: () => api<ImportHistoryItem[]>("/import/history") });
  return (
    <Card title="Recent imports">
      <ErrorText error={history.error} />
      {history.isPending && <p className="muted">Loading imports…</p>}
      {history.data !== undefined && history.data.length === 0 && <Empty>No file has been imported yet.</Empty>}
      {undo.data && <p className="notice">{undoResultText(undo.data)}</p>}
      <ErrorText error={undo.error} />
      {history.data !== undefined && history.data.length > 0 && (
        <ul className="imp-history">
          {history.data.map((h) => (
            <li key={h.id} className={h.undoneAt || h.status !== "ok" ? "muted" : ""}>
              <span>{importHistoryLine(h)}</span>{" "}
              {!viewer && h.canUndo && (
                <button type="button" className="link" disabled={undo.isPending} title={undoTitle(h)} onClick={() => undo.ask(h.id)}>
                  {undo.pendingId === h.id ? "Undoing…" : "Undo"}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
