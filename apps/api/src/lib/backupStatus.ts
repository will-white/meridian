import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";
import path from "node:path";
import { sanitizeText, type BackupState, type BackupStatusView, type OffsiteState } from "@meridian/shared";

/**
 * What the backup container wrote under backups/status (deploy/backup.sh, restore-check.sh), as
 * the app shows it. The folder is mounted read-only, and only these names are read, each at most
 * 4 KB of `<epoch seconds> <text>`. The state is judged here, from the ages, so a backup container
 * that no longer runs shows as overdue and not as its last good night.
 *
 * The rules are those of `backup.sh --health`, with one difference: a restart does not restart the
 * 26 hours of a backup that exists. The healthcheck gives a server that was off time to make its
 * next backup; a person is told that the last one is old.
 */
const MAX_BYTES = 4096;
const MAX_TEXT = 300;
const HOUR = 3600;
const DAY = 24 * HOUR;

const NAMES = ["started", "last-success", "last-failure", "offsite", "restore-check", "restore-check-ok", "restore-check-since"] as const;
type StatusName = (typeof NAMES)[number];
type StatusLine = { epoch: number; text: string };
/** `null`: there is no such file. `unreadable`: there is one, and it says nothing usable. */
type StatusFile = StatusLine | null | "unreadable";

export interface BackupStatusOptions {
  /** `BACKUP_STATUS_DIR`; undefined when the app runs without the backup container. */
  dir: string | undefined;
  now: Date;
  /** `BACKUP_HEALTH_MAX_AGE_HOURS`. */
  maxAgeHours: number;
  /** `BACKUP_RESTORE_CHECK_MAX_AGE_DAYS`. */
  restoreCheckMaxAgeDays: number;
}

async function readStatusFile(dir: string, name: StatusName): Promise<StatusFile> {
  let raw: string;
  try {
    const file = await open(path.join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const { buffer, bytesRead } = await file.read(Buffer.alloc(MAX_BYTES), 0, MAX_BYTES, 0);
      raw = buffer.toString("utf8", 0, bytesRead);
    } finally {
      await file.close();
    }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : "unreadable";
  }
  // At most eleven digits: seconds a Date can hold.
  const match = /^(\d{1,11}) (.*)/.exec(raw);
  return match ? { epoch: Number(match[1]), text: match[2]! } : "unreadable";
}

const iso = (epoch: number) => new Date(epoch * 1000).toISOString();
const clean = (text: string) => sanitizeText(text, MAX_TEXT);
const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"}`;

export async function readBackupStatus({ dir, now, maxAgeHours, restoreCheckMaxAgeDays }: BackupStatusOptions): Promise<BackupStatusView> {
  if (!dir || !(await stat(dir).then((s) => s.isDirectory(), () => false))) return { configured: false };

  const nowEpoch = Math.floor(now.getTime() / 1000);
  const failed: string[] = [];
  const overdue: string[] = [];
  const lines = {} as Record<StatusName, StatusLine | null>;
  const unreadable: StatusName[] = [];
  for (const name of NAMES) {
    const file = await readStatusFile(dir, name);
    if (file === "unreadable") unreadable.push(name);
    lines[name] = file === "unreadable" ? null : file;
  }
  const { started, "last-success": success, "last-failure": failure } = lines;

  if (failure && failure.epoch > (success?.epoch ?? 0)) failed.push(`The last backup failed: ${clean(failure.text)}`);

  const [offsiteWord = "", ...offsiteRest] = (lines.offsite?.text ?? "").split(" ");
  const offsite: OffsiteState = offsiteWord === "ok" || offsiteWord === "failed" || offsiteWord === "off" ? offsiteWord : "unknown";
  if (offsite === "failed") failed.push(`The off-site copy is failing: ${clean(offsiteRest.join(" "))}`);

  const check = lines["restore-check"];
  const checkWord = check?.text.split(" ", 1)[0];
  if (check && checkWord !== "ok" && checkWord !== "failed") unreadable.push("restore-check");
  const checkText = check ? clean(check.text.slice(checkWord!.length)) : "";
  if (check && checkWord === "failed") failed.push(`The last restore check failed: ${checkText}`);

  // A status that cannot be read is not a healthy one.
  if (unreadable.length > 0) failed.push(`The backup status cannot be read (${[...new Set(unreadable)].join(", ")}).`);

  const waiting = !success && started !== null && nowEpoch - started.epoch <= maxAgeHours * HOUR;
  if (success ? nowEpoch - success.epoch > maxAgeHours * HOUR : !waiting) {
    overdue.push(success ? `No verified backup for over ${plural(maxAgeHours, "hour")}.` : "No verified backup has been made yet.");
  }
  const checkSince = lines["restore-check-ok"] ?? lines["restore-check-since"];
  if (checkSince && nowEpoch - checkSince.epoch > restoreCheckMaxAgeDays * DAY) overdue.push(`No restore check has passed for over ${plural(restoreCheckMaxAgeDays, "day")}.`);

  const state: BackupState = failed.length > 0 ? "failed" : overdue.length > 0 ? "overdue" : waiting ? "waiting" : "ok";
  const event = (line: StatusLine | null) => (line ? { at: iso(line.epoch), text: clean(line.text) } : null);
  return {
    configured: true,
    state,
    lastBackup: event(success),
    lastFailure: event(failure),
    offsite,
    restoreCheck: check && (checkWord === "ok" || checkWord === "failed") ? { at: iso(check.epoch), ok: checkWord === "ok", text: checkText } : null,
    lastRestoreOk: lines["restore-check-ok"] ? iso(lines["restore-check-ok"].epoch) : null,
    problems: [...failed, ...overdue],
  };
}
