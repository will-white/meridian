import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { BackupStatusView } from "@meridian/shared";
import { DEFAULT_BACKUP_MAX_AGE_HOURS, DEFAULT_RESTORE_CHECK_MAX_AGE_DAYS } from "../config.js";
import { readBackupStatus } from "../lib/backupStatus.js";

/** The state of the installation: backups and restore checks (docs/design/phase-6/polish.md §4), for every signed-in member. */
export async function systemRoutes(app: FastifyInstance): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.get("/backups", { schema: { response: { 200: BackupStatusView } } }, () =>
    readBackupStatus({
      dir: app.config.backupStatusDir,
      now: app.now(),
      maxAgeHours: app.config.backupMaxAgeHours ?? DEFAULT_BACKUP_MAX_AGE_HOURS,
      restoreCheckMaxAgeDays: app.config.restoreCheckMaxAgeDays ?? DEFAULT_RESTORE_CHECK_MAX_AGE_DAYS,
    }),
  );
}
