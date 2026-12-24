import { useQuery } from "@tanstack/react-query";
import { backupsQuery, backupState, lastBackupText, offsiteText, restoreCheckText } from "../../lib/backups.js";
import { Badge, Card, ErrorText } from "../ui.js";
import "./BackupsCard.css";

const exact = (iso: string) => new Date(iso).toLocaleString();

/** What the backup container last recorded, judged by the API when it is asked. Read-only for everyone. */
export function BackupsCard() {
  const backups = useQuery(backupsQuery());
  const view = backups.data;
  const state = view?.configured ? backupState(view.state) : null;
  return (
    <Card title="Backups" actions={state && <Badge tone={state.tone}>{state.text}</Badge>}>
      <ErrorText error={backups.error} />
      {backups.isPending && <p className="muted">Loading…</p>}
      {view && !view.configured && <p className="muted settings-note">This server does not report backups: Meridian runs without its backup container.</p>}
      {view?.configured && (
        <>
          {view.problems.length > 0 && (
            <ul className="backup-problems">
              {view.problems.map((problem) => (
                <li key={problem}>{problem}</li>
              ))}
            </ul>
          )}
          <dl className="backup-facts">
            <dt>Last backup</dt>
            <dd>
              {lastBackupText(view)}
              {view.lastBackup && <span className="muted small"> ({exact(view.lastBackup.at)})</span>}
            </dd>
            <dt>Off-site copy</dt>
            <dd>{offsiteText(view)}</dd>
            <dt>Restore check</dt>
            <dd>
              {restoreCheckText(view)}
              {view.restoreCheck?.ok && <span className="muted small backup-detail">{view.restoreCheck.text}</span>}
            </dd>
          </dl>
          <p className="muted small settings-note">Once a month the newest backup is restored into a throwaway database to prove that it works.</p>
        </>
      )}
    </Card>
  );
}
