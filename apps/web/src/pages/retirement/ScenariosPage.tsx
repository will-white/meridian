import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router";
import type { RevertScenarioBody, ScenarioSummary, UpdateScenarioBody } from "@meridian/shared";
import { api } from "../../lib/api.js";
import { deletedScenarios, deleteScenarioConfirm, resultsPageState, scenarioListNote, scenarioRows, type ScenarioRow } from "../../lib/retirementStates.js";
import { useIsViewer } from "../../components/investments/queries.js";
import { invalidateRetirement, useScenarioDeletions, useScenarios } from "../../components/retirement/queries.js";
import { NewScenarioDialog, RenameScenarioDialog } from "../../components/retirement/ScenarioDialogs.js";
import { Badge, Card, Empty, ErrorText } from "../../components/ui.js";

type Open = { kind: "new"; copyFrom?: ScenarioSummary } | { kind: "rename"; scenario: ScenarioSummary };

/** The scenarios (§5.3): each a set of changes over the profile with its own run settings and runs. */
export function ScenariosPage() {
  const isViewer = useIsViewer();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const scenarios = useScenarios();
  const [open, setOpen] = useState<Open | null>(null);
  const refresh = () => invalidateRetirement(qc);
  const change = useMutation({
    mutationFn: ({ id, body }: { id: string; body: UpdateScenarioBody }) => api(`/retirement/scenarios/${id}`, { method: "PATCH", body }),
    onSettled: refresh,
  });
  const remove = useMutation({ mutationFn: (id: string) => api(`/retirement/scenarios/${id}`, { method: "DELETE" }), onSettled: refresh });

  const bringBack = useMutation({
    mutationFn: ({ id, auditId }: { id: string; auditId: string }) => api(`/retirement/scenarios/${id}/revert`, { method: "POST", body: { auditId, expectedRevision: 0 } satisfies RevertScenarioBody }),
    onSettled: refresh,
  });
  const deletions = useScenarioDeletions(!isViewer);

  if (scenarios.data === undefined) return scenarios.error ? <ErrorText error={scenarios.error} /> : <p className="muted">Loading…</p>;
  const items = scenarios.data.items;
  if (items.length === 0) {
    const none = resultsPageState({ isViewer, profileExists: false, run: null, nowMs: 0 });
    return none.kind === "no_profile" ? (
      <Empty>
        {none.text}. {none.link && <Link to={none.link.to}>{none.link.label}</Link>}
      </Empty>
    ) : null;
  }
  const busy = change.isPending || remove.isPending || bringBack.isPending;
  const reset = () => {
    change.reset();
    remove.reset();
    bringBack.reset();
  };
  const act = (s: ScenarioSummary, action: ScenarioRow["actions"][number]) => {
    reset();
    const patch = (body: Omit<UpdateScenarioBody, "expectedRevision">) => change.mutate({ id: s.id, body: { expectedRevision: s.revision, ...body } });
    switch (action) {
      case "open":
        return void navigate(`/retirement/scenarios/${s.id}`);
      case "duplicate":
        return setOpen({ kind: "new", copyFrom: s });
      case "rename":
        return setOpen({ kind: "rename", scenario: s });
      case "make_default":
        return patch({ isDefault: true });
      case "archive":
        return patch({ archived: true });
      case "restore":
        return patch({ archived: false });
      case "delete":
        if (window.confirm(deleteScenarioConfirm(s.name))) remove.mutate(s.id);
    }
  };
  const list = (archived: boolean) => (
    <ul className="ret-items">
      {scenarioRows(items, isViewer)
        .filter((r) => r.archived === archived)
        .map((r) => (
          <ScenarioItem key={r.id} row={r} notes={items.find((s) => s.id === r.id)!.notes} busy={busy} onAction={(a) => act(items.find((s) => s.id === r.id)!, a)} />
        ))}
    </ul>
  );
  const note = scenarioListNote(items);
  const archived = items.filter((s) => s.archived).length;
  const deleted = isViewer ? [] : deletedScenarios(deletions.data?.items ?? [], items);
  return (
    <>
      <Card
        title="Scenarios"
        actions={
          <div className="row">
            {items.filter((s) => !s.archived).length > 1 && <Link to="/retirement/compare">Compare</Link>}
            {!isViewer && (
              <button type="button" onClick={() => setOpen({ kind: "new" })}>
                New scenario
              </button>
            )}
          </div>
        }
      >
        {note && <p className="muted">{note}</p>}
        <ErrorText error={change.error ?? remove.error ?? bringBack.error} />
        {list(false)}
        {archived > 0 && (
          <details className="ret-details">
            <summary>Archived ({archived})</summary>
            {list(true)}
          </details>
        )}
        {deleted.length > 0 && (
          <details className="ret-details">
            <summary>Deleted ({deleted.length})</summary>
            <p className="muted small">Restoring brings back a scenario's changes and run settings, not its runs or studies.</p>
            <ul className="ret-items">
              {deleted.map((d) => (
                <li key={d.id} className="ret-item">
                  <strong>{d.name}</strong>
                  <span className="muted small">{d.deletedText}</span>
                  <div className="row wrap">
                    <button
                      type="button"
                      className="link small"
                      disabled={busy}
                      aria-label={`Restore ${d.name}`}
                      onClick={() => {
                        reset();
                        bringBack.mutate({ id: d.id, auditId: d.auditId });
                      }}
                    >
                      Restore
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          </details>
        )}
      </Card>
      {open?.kind === "new" && <NewScenarioDialog items={items} copyFrom={open.copyFrom} onClose={() => setOpen(null)} onCreated={(id) => void navigate(`/retirement/scenarios/${id}`)} />}
      {open?.kind === "rename" && <RenameScenarioDialog scenario={open.scenario} revision={open.scenario.revision} onClose={() => setOpen(null)} />}
    </>
  );
}

const ACTION_LABEL: Record<Exclude<ScenarioRow["actions"][number], "open">, string> = {
  duplicate: "Duplicate",
  rename: "Rename",
  make_default: "Make default",
  archive: "Archive",
  restore: "Restore",
  delete: "Delete",
};

function ScenarioItem({ row, notes, busy, onAction }: { row: ScenarioRow; notes: string | null; busy: boolean; onAction: (action: ScenarioRow["actions"][number]) => void }) {
  return (
    <li className="ret-item">
      <div className="row space wrap">
        <div className="row wrap">
          <Link to={`/retirement/scenarios/${row.id}`}>
            <strong>{row.name}</strong>
          </Link>
          {row.isDefault && <Badge tone="info">default</Badge>}
          {row.activeText && <Badge tone="info">{row.activeText}</Badge>}
        </div>
        <Link className="small" to={`/retirement?scenario=${row.id}`}>
          Results
        </Link>
      </div>
      <span className="small">
        {row.changesText} · {row.latestRunText}
      </span>
      {notes && <span className="muted small ret-note">{notes}</span>}
      {row.actions.length > 1 && (
        <div className="row wrap">
          {row.actions.map((a) =>
            a === "open" ? null : (
              <button key={a} type="button" className={`link small ${a === "delete" ? "danger" : ""}`} disabled={busy} aria-label={`${ACTION_LABEL[a]} ${row.name}`} onClick={() => onAction(a)}>
                {ACTION_LABEL[a]}
              </button>
            ),
          )}
        </div>
      )}
    </li>
  );
}
