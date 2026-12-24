import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import type { DashboardView } from "@meridian/shared";
import { backupLine, backupsQuery } from "../../lib/backups.js";
import { relativeTime } from "../../lib/format.js";
import { Badge, Card } from "../ui.js";
import { syncAttentionText, syncTone } from "./dashboard.js";

/** One line, only when the backups need a look (or could not be read); a healthy night says nothing here. */
function BackupLine() {
  const backups = useQuery(backupsQuery());
  const line = backupLine(backups.data, backups.isError);
  if (!line) return null;
  return (
    <p className="dash-backup">
      <Link to="/settings">Backups</Link>
      <Badge tone={line.tone}>{line.text}</Badge>
    </p>
  );
}

/** When the banks were last read, the connections that need a person, and the backups when they do. */
export function SyncCard({ sync }: { sync: DashboardView["sync"] }) {
  return (
    <Card title="Sync" actions={<Link to="/connections">Connections</Link>}>
      <p className="dash-sub">
        Last sync <strong>{relativeTime(sync.lastSyncAt)}</strong>
        {sync.lastSyncAt && <span className="muted small"> ({new Date(sync.lastSyncAt).toLocaleString()})</span>}
      </p>
      {sync.attention.length === 0 ? (
        <p className="muted small">Every connection is healthy.</p>
      ) : (
        <ul className="dash-review">
          {sync.attention.map((c) => (
            <li key={c.connectionId}>
              <Link to="/connections">{c.name}</Link>
              <Badge tone={syncTone(c.status)}>{syncAttentionText(c)}</Badge>
            </li>
          ))}
        </ul>
      )}
      <BackupLine />
    </Card>
  );
}
