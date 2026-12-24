import { z } from "zod";

/** Request and response contracts of `/api/system` (docs/design/phase-6/polish.md §4). */

/**
 * `ok`; `waiting` for the first nightly backup; `overdue` (no verified backup, or no restore check
 * that passed, for too long); `failed` (the last backup, the off-site copy or the last restore
 * check failed, or a status file cannot be read).
 */
export const BackupState = z.enum(["ok", "waiting", "overdue", "failed"]);
export type BackupState = z.infer<typeof BackupState>;

/** `off`: no copy leaves the server; `unknown`: no backup has recorded it yet. */
export const OffsiteState = z.enum(["ok", "failed", "off", "unknown"]);
export type OffsiteState = z.infer<typeof OffsiteState>;

/** Something the backup container recorded: when, and its text (a file name or an error). */
export const BackupEvent = z.object({ at: z.string().datetime(), text: z.string() });
export type BackupEvent = z.infer<typeof BackupEvent>;

/** `GET /api/system/backups`, judged at the time of the request. */
export const BackupStatusView = z.discriminatedUnion("configured", [
  /** No status folder: the app runs without the backup container (development). */
  z.object({ configured: z.literal(false) }),
  z.object({
    configured: z.literal(true),
    state: BackupState,
    lastBackup: BackupEvent.nullable(),
    lastFailure: BackupEvent.nullable(),
    offsite: OffsiteState,
    /** The last restore check, passed or failed. */
    restoreCheck: BackupEvent.extend({ ok: z.boolean() }).nullable(),
    /** When a restore check last passed; a later failure does not clear it. */
    lastRestoreOk: z.string().datetime().nullable(),
    /** One sentence for each thing that is wrong, the worst first; empty when `state` is ok or waiting. */
    problems: z.array(z.string()),
  }),
]);
export type BackupStatusView = z.infer<typeof BackupStatusView>;
