import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { BackupStatusView } from "@meridian/shared";
import { readBackupStatus } from "./lib/backupStatus.js";
import { createTestApp, signInOwner, TEST_DATABASE_URL, viewerCookies, type TestApp } from "./test/helpers.js";

/**
 * The backups' state as the app shows it (docs/design/phase-6/polish.md §4.2). The cases are the
 * design's table: now is noon of day 100, and "day n" is noon of that day.
 */
const HOUR = 3600;
const DAY = 24 * HOUR;
const DAY_0 = Date.UTC(2026, 6, 1, 12) / 1000;
const day = (n: number) => DAY_0 + n * DAY;
const NOW = day(100);
const at = (epoch: number) => new Date(epoch * 1000).toISOString();

const scratch = mkdtempSync(path.join(tmpdir(), "meridian-backup-status-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
let dirs = 0;
function statusDir(files: Record<string, string>): string {
  const dir = path.join(scratch, String(++dirs));
  mkdirSync(dir);
  for (const [name, body] of Object.entries(files)) writeFileSync(path.join(dir, name), `${body}\n`);
  return dir;
}
type Configured = Extract<BackupStatusView, { configured: true }>;
async function read(files: Record<string, string>): Promise<Configured> {
  const view = await readBackupStatus({ dir: statusDir(files), now: new Date(NOW * 1000), maxAgeHours: 26, restoreCheckMaxAgeDays: 40 });
  expect(view.configured).toBe(true);
  return view as Configured;
}
const FILE = "meridian-20261009T020000Z.sql.gz.enc";
/** A healthy household: a backup 10 hours ago, a restore check that passed on day 95, no off-site copy. */
const GOOD = {
  started: `${day(10)} nightly mode`,
  "last-success": `${NOW - 10 * HOUR} ${FILE}`,
  offsite: `${NOW - 10 * HOUR} off BACKUP_COPY_CMD is not set; no copy leaves the server`,
  "restore-check": `${day(95)} ok ${FILE} (17 migrations, 43 tables, 2 members, 9 accounts, 5120 transactions).`,
  "restore-check-ok": `${day(95)} ok ${FILE} (17 migrations, 43 tables, 2 members, 9 accounts, 5120 transactions).`,
  "restore-check-since": `${day(10)} monthly restore checks`,
};

describe("readBackupStatus: the design's cases", () => {
  it("backup 10 h ago, restore ok on day 95, no off-site copy: ok", async () => {
    expect(await read(GOOD)).toEqual({
      configured: true,
      state: "ok",
      lastBackup: { at: at(NOW - 10 * HOUR), text: FILE },
      lastFailure: null,
      offsite: "off",
      restoreCheck: { at: at(day(95)), ok: true, text: `${FILE} (17 migrations, 43 tables, 2 members, 9 accounts, 5120 transactions).` },
      lastRestoreOk: at(day(95)),
      problems: [],
    });
  });

  it("backup 27 h ago: overdue; exactly 26 h is not", async () => {
    const late = await read({ ...GOOD, "last-success": `${NOW - 27 * HOUR} ${FILE}` });
    expect([late.state, late.problems]).toEqual(["overdue", ["No verified backup for over 26 hours."]]);
    expect((await read({ ...GOOD, "last-success": `${NOW - 26 * HOUR} ${FILE}` })).state).toBe("ok");
    // A restart an hour ago does not make the last backup younger.
    expect((await read({ ...GOOD, "last-success": `${NOW - 27 * HOUR} ${FILE}`, started: `${NOW - HOUR} nightly mode` })).state).toBe("overdue");
  });

  it("the last failure is newer than the last success: failed; an older one is history", async () => {
    const failed = await read({ ...GOOD, "last-failure": `${NOW - HOUR} the dump did not complete: pg_dump exited 1` });
    expect([failed.state, failed.problems]).toEqual(["failed", ["The last backup failed: the dump did not complete: pg_dump exited 1"]]);
    const older = await read({ ...GOOD, "last-failure": `${NOW - 40 * HOUR} disk full` });
    expect([older.state, older.lastFailure]).toEqual(["ok", { at: at(NOW - 40 * HOUR), text: "disk full" }]);
  });

  it("restore check failed on day 99, last ok on day 65: failed, and when it last worked is still known", async () => {
    const view = await read({ ...GOOD, "restore-check": `${day(99)} failed ${FILE}: it does not read back`, "restore-check-ok": `${day(65)} ok x` });
    expect(view.state).toBe("failed");
    expect(view.restoreCheck).toEqual({ at: at(day(99)), ok: false, text: `${FILE}: it does not read back` });
    expect(view.lastRestoreOk).toBe(at(day(65)));
    expect(view.problems).toEqual([`The last restore check failed: ${FILE}: it does not read back`]);
  });

  it("restore last ok on day 59: overdue (41 days); on day 60 not yet", async () => {
    const view = await read({ ...GOOD, "restore-check": `${day(59)} ok x`, "restore-check-ok": `${day(59)} ok x` });
    expect([view.state, view.problems]).toEqual(["overdue", ["No restore check has passed for over 40 days."]]);
    expect((await read({ ...GOOD, "restore-check": `${day(60)} ok x`, "restore-check-ok": `${day(60)} ok x` })).state).toBe("ok");
  });

  it("nothing yet, started 2 h ago: waiting for the first backup; started 27 h ago, or never: overdue", async () => {
    const fresh = await read({ started: `${NOW - 2 * HOUR} nightly mode`, "restore-check-since": `${NOW - 2 * HOUR} monthly restore checks` });
    expect(fresh).toEqual({ configured: true, state: "waiting", lastBackup: null, lastFailure: null, offsite: "unknown", restoreCheck: null, lastRestoreOk: null, problems: [] });
    expect((await read({ started: `${NOW - 27 * HOUR} nightly mode` })).state).toBe("overdue");
    expect((await read({})).problems).toEqual(["No verified backup has been made yet."]);
  });

  it("no restore check ever, the schedule since day 59, restarted on day 99: overdue", async () => {
    const view = await read({ started: `${day(99)} nightly mode`, "last-success": GOOD["last-success"], offsite: GOOD.offsite, "restore-check-since": `${day(59)} monthly restore checks` });
    expect([view.state, view.problems]).toEqual(["overdue", ["No restore check has passed for over 40 days."]]);
  });

  it("a failing off-site copy is a failure; every problem is listed, failures first", async () => {
    const view = await read({ ...GOOD, "last-success": `${NOW - 30 * HOUR} ${FILE}`, offsite: `${NOW - 30 * HOUR} failed 2 file(s) not copied` });
    expect([view.state, view.offsite, view.problems]).toEqual(["failed", "failed", ["The off-site copy is failing: 2 file(s) not copied", "No verified backup for over 26 hours."]]);
  });
});

describe("readBackupStatus: what it reads", () => {
  it("no folder set, or none there: not configured", async () => {
    for (const dir of [undefined, path.join(scratch, "missing")]) {
      expect(await readBackupStatus({ dir, now: new Date(), maxAgeHours: 26, restoreCheckMaxAgeDays: 40 })).toEqual({ configured: false });
    }
  });

  it("a status that cannot be read is not healthy", async () => {
    for (const body of ["", "garbage", "99999999999999999999 ok", `${NOW}`]) {
      const view = await read({ ...GOOD, "last-success": body });
      expect([view.state, view.lastBackup], body).toEqual(["failed", null]);
      expect(view.problems[0], body).toBe("The backup status cannot be read (last-success).");
    }
    const odd = await read({ ...GOOD, "restore-check": `${NOW} running` });
    expect([odd.state, odd.restoreCheck, odd.problems]).toEqual(["failed", null, ["The backup status cannot be read (restore-check)."]]);
  });

  it("text is sanitized and cut, other files are ignored, and a link is not followed", async () => {
    const view = await read({ ...GOOD, "last-failure": `${NOW - 1} <script>alert(1)</script>pg\u0007_dump ${"x".repeat(9000)}`, "offsite-copied": "daily/secret-name.enc", other: "zzz" });
    expect(view.lastFailure!.text).toMatch(/^alert\(1\)pg_dump x+$/);
    expect(view.lastFailure!.text.length).toBeLessThanOrEqual(300);
    expect(JSON.stringify(view)).not.toMatch(/secret-name|zzz/);

    const secret = path.join(scratch, "secret");
    writeFileSync(secret, `${NOW} top secret\n`);
    const dir = statusDir({ ...GOOD });
    rmSync(path.join(dir, "last-success"));
    symlinkSync(secret, path.join(dir, "last-success"));
    const linked = await readBackupStatus({ dir, now: new Date(NOW * 1000), maxAgeHours: 26, restoreCheckMaxAgeDays: 40 });
    expect(JSON.stringify(linked)).not.toContain("top secret");
    expect((linked as Configured).state).toBe("failed");
  });

  it.skipIf(process.getuid?.() === 0)("a file of an older version that only its owner may read says so", async () => {
    const dir = statusDir(GOOD);
    chmodSync(path.join(dir, "last-success"), 0);
    expect(((await readBackupStatus({ dir, now: new Date(NOW * 1000), maxAgeHours: 26, restoreCheckMaxAgeDays: 40 })) as Configured).state).toBe("failed");
  });
});

describe.skipIf(!TEST_DATABASE_URL)("GET /api/system/backups", () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp({ now: () => new Date(NOW * 1000), config: { backupStatusDir: statusDir(GOOD) } });
    await signInOwner(t);
  });
  afterAll(async () => {
    await t?.cleanup();
  });

  it("answers every signed-in member, a viewer included, and nobody else", async () => {
    const owner = await t.call({ method: "GET", url: "/api/system/backups" });
    expect(owner.statusCode).toBe(200);
    expect(owner.json()).toMatchObject({ configured: true, state: "ok", offsite: "off" });
    expect(owner.headers["cache-control"]).toBe("no-store");
    const viewer = await t.app.inject({ method: "GET", url: "/api/system/backups", cookies: await viewerCookies(t) });
    expect(viewer.statusCode).toBe(200);
    expect((await t.app.inject({ method: "GET", url: "/api/system/backups" })).statusCode).toBe(401);
  });

  it("the public health route says nothing about backups", async () => {
    expect((await t.app.inject({ method: "GET", url: "/api/health" })).json()).toEqual({ ok: true });
  });
});
