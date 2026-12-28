import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import type { SimRunView, UpdateRunBody } from "@meridian/shared";
import { api } from "../../lib/api.js";
import { NO_RUNS_TEXT, runFailureText, runRows } from "../../lib/retirementStates.js";
import { useIsViewer } from "../../components/investments/queries.js";
import { FormDialog } from "../../components/retirement/Dialog.js";
import { invalidateRetirement, useRunHistory } from "../../components/retirement/queries.js";
import { ProgressBar } from "../../components/retirement/runActions.js";
import { Badge, Card, Empty, ErrorText } from "../../components/ui.js";

const STATUS_TONE: Record<SimRunView["status"], "ok" | "bad" | "info" | "neutral"> = { queued: "info", running: "info", done: "ok", failed: "bad", cancelled: "neutral" };

/** Every run, newest first (§5.6). Finished ones past the last 20 of a scenario are deleted unless pinned. */
export function RunsPage() {
  const isViewer = useIsViewer();
  const qc = useQueryClient();
  const history = useRunHistory();
  const [editing, setEditing] = useState<SimRunView | null>(null);
  const refresh = () => invalidateRetirement(qc);
  const cancel = useMutation({ mutationFn: (id: string) => api(`/retirement/runs/${id}/cancel`, { method: "POST" }), onSettled: refresh });
  const remove = useMutation({ mutationFn: (id: string) => api(`/retirement/runs/${id}`, { method: "DELETE" }), onSettled: refresh });
  if (history.data === undefined) return history.error ? <ErrorText error={history.error} /> : <p className="muted">Loading…</p>;
  const runs = history.data.pages.flatMap((p) => p.items);
  const busy = cancel.isPending || remove.isPending;
  return (
    <Card title="Run history">
      <ErrorText error={cancel.error ?? remove.error ?? history.error} />
      {runs.length === 0 ? (
        <Empty>{NO_RUNS_TEXT}</Empty>
      ) : (
        <>
          <p className="muted small">The newest 20 finished runs of each scenario are kept; pin a run to keep it longer.</p>
          <div className="scroll">
            <table className="table small ret-table">
              <thead>
                <tr>
                  <th>Started</th>
                  <th>Scenario</th>
                  <th>Status</th>
                  <th className="num">Success</th>
                  <th className="num">Median ending</th>
                  <th>Return model</th>
                  <th>Strategy</th>
                  <th className="num">Paths</th>
                  <th className="num">Seed</th>
                  <th className="num">Duration</th>
                  <th>Versions</th>
                  {!isViewer && <th>Actions</th>}
                </tr>
              </thead>
              <tbody>
                {runRows(runs, isViewer).map((r, i) => {
                  const run = runs[i]!;
                  const which = `${r.scenario} run of ${r.started}`;
                  return (
                    <tr key={r.id}>
                      <td className="nowrap">
                        <Link to={`/retirement/runs/${r.id}`} aria-label={`${r.started}: open the ${r.scenario} run`}>
                          {r.started}
                        </Link>
                      </td>
                      <td>
                        {r.scenario} {r.pinned && <Badge>pinned</Badge>}
                        {r.note && <div className="muted ret-note">{r.note}</div>}
                      </td>
                      <td>
                        <Badge tone={STATUS_TONE[run.status]}>{r.progress ? `${r.status} ${r.progress}` : r.status}</Badge>
                        {r.progressBp !== undefined && <ProgressBar bp={r.progressBp} label={`${r.scenario} run of ${r.started}: paths simulated`} />}
                        {run.status === "failed" && <div className="error ret-note">{runFailureText(run.errorCode, run.errorMessage)}</div>}
                      </td>
                      <td className="num">{r.success}</td>
                      <td className="num">{r.medianEnding}</td>
                      <td>{r.returnModel}</td>
                      <td>{r.strategy}</td>
                      <td className="num">{r.paths}</td>
                      <td className="num">{r.seed}</td>
                      <td className="num nowrap">{r.duration}</td>
                      <td className="nowrap">{r.versions}</td>
                      {!isViewer && (
                        <td className="nowrap">
                          {r.actions.includes("pin") && (
                            <button type="button" className="link small" disabled={busy} aria-label={`Pin and note: ${which}`} onClick={() => setEditing(run)}>
                              Pin and note
                            </button>
                          )}
                          {r.actions.includes("cancel") && (
                            <button type="button" className="link small" disabled={busy} aria-label={`Cancel: ${which}`} onClick={() => cancel.mutate(r.id)}>
                              Cancel
                            </button>
                          )}
                          {r.actions.includes("delete") && (
                            <button
                              type="button"
                              className="link small danger"
                              disabled={busy}
                              aria-label={`Delete: ${which}`}
                              onClick={() => {
                                if (window.confirm(`Delete the ${which}? This cannot be undone.`)) remove.mutate(r.id);
                              }}
                            >
                              Delete
                            </button>
                          )}
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {history.hasNextPage && (
            <button type="button" className="secondary" disabled={history.isFetchingNextPage} onClick={() => void history.fetchNextPage()}>
              {history.isFetchingNextPage ? "Loading…" : "Show older runs"}
            </button>
          )}
        </>
      )}
      {editing && <RunNoteDialog run={editing} onClose={() => setEditing(null)} />}
    </Card>
  );
}

function RunNoteDialog({ run, onClose }: { run: SimRunView; onClose: () => void }) {
  const qc = useQueryClient();
  const [pinned, setPinned] = useState(run.pinned);
  const [note, setNote] = useState(run.note ?? "");
  const save = useMutation({
    mutationFn: (body: UpdateRunBody) => api(`/retirement/runs/${run.id}`, { method: "PATCH", body }),
    onSuccess: () => {
      invalidateRetirement(qc);
      onClose();
    },
  });
  return (
    <FormDialog id="ret-run-note" title="Pin and note" submit="Save" pending={save.isPending} error={save.error} value={[pinned, note]} onClose={onClose} onSubmit={() => save.mutate({ pinned, note: note.trim() === "" ? null : note.trim() })}>
      <label className="inline ret-check">
        <input type="checkbox" checked={pinned} onChange={(e) => setPinned(e.target.checked)} /> Keep this run
      </label>
      <label>
        Note
        <textarea value={note} rows={3} maxLength={500} onChange={(e) => setNote(e.target.value)} />
      </label>
    </FormDialog>
  );
}
