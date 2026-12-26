import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ImportHistoryItem, UndoImportResponse, UndoPreviewResponse } from "@meridian/shared";
import { api, ApiError } from "../../lib/api.js";
import { undoPreviewLines } from "../../lib/importUndoText.js";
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
 * and OFX files too). `ask` fetches what the undo would do; `ImportUndoPanel` shows it, and only
 * its button undoes. Rows edited by hand are named there, so the undo then removes them too; when
 * one is edited in between, the server refuses and the panel shows the new answer.
 */
export function useImportUndo() {
  const qc = useQueryClient();
  const preview = useMutation({ mutationFn: (id: string) => api<UndoPreviewResponse>(`/import/${id}/undo/preview`, { method: "POST" }) });
  const undo = useMutation({
    mutationFn: (v: { id: string; force: boolean }) => api<UndoImportResponse>(`/import/${v.id}/undo`, { method: "POST", body: { force: v.force } }),
    onSuccess: () => {
      preview.reset();
      invalidateInvestments(qc);
      for (const queryKey of [["transactions"], IMPORT_HISTORY_KEY, PREVIEW_KEY]) void qc.invalidateQueries({ queryKey });
    },
    onError: (error, v) => {
      if (error instanceof ApiError && error.status === 409) preview.mutate(v.id);
    },
  });
  const askedId = preview.isIdle ? null : (preview.variables ?? null);
  return {
    ask: (id: string) => {
      undo.reset();
      preview.mutate(id);
    },
    cancel: () => {
      undo.reset();
      preview.reset();
    },
    confirm: () => {
      if (askedId && preview.data) undo.mutate({ id: askedId, force: preview.data.editedTrades > 0 });
    },
    reset: () => {
      undo.reset();
      preview.reset();
    },
    askedId,
    preview: preview.data,
    data: undo.data,
    error: undo.error ?? preview.error,
    isPending: undo.isPending,
    isAsking: preview.isPending,
  };
}
export type ImportUndo = ReturnType<typeof useImportUndo>;

/** What the undo that was asked for will and will not take back, with the button that does it. */
export function ImportUndoPanel({ undo }: { undo: Pick<ImportUndo, "askedId" | "preview" | "error" | "isPending" | "isAsking" | "confirm" | "cancel"> }) {
  if (undo.askedId === null) return null;
  const lines = undo.preview ? undoPreviewLines(undo.preview) : null;
  return (
    <section className="imp-undo" aria-label="Undo this import" aria-busy={undo.isAsking}>
      {undo.isAsking && !lines && <p className="muted">Checking what the undo would change…</p>}
      <ErrorText error={undo.error} />
      {lines && (
        <>
          <h3>Undoing takes back</h3>
          <ul>
            {lines.takesBack.map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ul>
          {lines.stays.length > 0 && (
            <>
              <h3>It does not take back</h3>
              <ul>
                {lines.stays.map((l) => (
                  <li key={l}>{l}</li>
                ))}
              </ul>
            </>
          )}
          <p className="muted small">The file stays in this list, a mapping you saved stays, and the file can be imported again.</p>
        </>
      )}
      <div className="row wrap">
        {lines && (
          <button type="button" className="danger" disabled={undo.isPending || undo.isAsking} onClick={undo.confirm}>
            {undo.isPending ? "Undoing…" : "Undo the import"}
          </button>
        )}
        <button type="button" className="secondary" disabled={undo.isPending} onClick={undo.cancel}>
          {lines ? "Keep the import" : "Close"}
        </button>
      </div>
    </section>
  );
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
      {history.data !== undefined && history.data.length > 0 && (
        <ul className="imp-history">
          {history.data.map((h) => (
            <li key={h.id} className={h.undoneAt || h.status !== "ok" ? "muted" : ""}>
              <span>{importHistoryLine(h)}</span>{" "}
              {!viewer && h.canUndo && undo.askedId !== h.id && (
                <button type="button" className="link" disabled={undo.isPending} title={undoTitle(h)} onClick={() => undo.ask(h.id)}>
                  Undo
                </button>
              )}
              {undo.askedId === h.id && <ImportUndoPanel undo={undo} />}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
