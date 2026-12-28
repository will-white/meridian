import { queryOptions } from "@tanstack/react-query";
import type { BackupState, BackupStatusView } from "@meridian/shared";
import { api } from "./api.js";
import { relativeTime } from "./format.js";

/** The backups' state (`GET /api/system/backups`), shown in Settings and, when it is not well, on the dashboard. */
export const backupsQuery = () =>
  queryOptions({ queryKey: ["system", "backups"], queryFn: () => api<BackupStatusView>("/system/backups"), staleTime: 60_000 });

export type ConfiguredBackups = Extract<BackupStatusView, { configured: true }>;
type Tone = "ok" | "info" | "warn" | "bad";

const STATES: Record<BackupState, { text: string; tone: Tone }> = {
  ok: { text: "Working", tone: "ok" },
  waiting: { text: "Waiting for the first backup", tone: "info" },
  overdue: { text: "Overdue", tone: "warn" },
  failed: { text: "Failed", tone: "bad" },
};
export const backupState = (state: BackupState) => STATES[state];

/** The dashboard's line: null while there is nothing to say (healthy, still loading, or no backup container). */
export function backupLine(view: BackupStatusView | undefined, failedToLoad: boolean): { text: string; tone: Tone } | null {
  if (!view) return failedToLoad ? { text: "state not loaded", tone: "warn" } : null;
  if (!view.configured || view.state === "ok") return null;
  if (view.state === "waiting") return { text: "waiting for the first", tone: "info" };
  return { text: view.state, tone: STATES[view.state].tone };
}

export function lastBackupText(view: ConfiguredBackups): string {
  return view.lastBackup ? relativeTime(view.lastBackup.at) : "none yet";
}

export function offsiteText(view: ConfiguredBackups): string {
  switch (view.offsite) {
    case "ok":
      return "up to date";
    case "failed":
      return "failing";
    case "off":
      return "none: no copy leaves this server";
    case "unknown":
      return "not known yet";
  }
}

export function restoreCheckText(view: ConfiguredBackups): string {
  const check = view.restoreCheck;
  if (!check) return view.lastRestoreOk ? `last passed ${relativeTime(view.lastRestoreOk)}` : "not run yet; it runs after the next nightly backup";
  if (check.ok) return `passed ${relativeTime(check.at)}`;
  return `failed ${relativeTime(check.at)}; ${view.lastRestoreOk ? `last passed ${relativeTime(view.lastRestoreOk)}` : "it has never passed"}`;
}
