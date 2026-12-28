import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb, TEST_DATABASE_URL, type TestDb } from "@meridian/db/testing";

/**
 * deploy/backup.sh, restore.sh and restore-check.sh against a real Postgres (audit
 * a7-backup-deploy-secrets 01 to 05, 08, 12, 14, 18). The scripts run under the local /bin/sh
 * with the same tools the backup image has (pg_dump, psql, gzip, openssl); a tool is "missing"
 * by running the script with a PATH that leaves it out.
 */
const deploy = (name: string) => fileURLToPath(new URL(`../../../deploy/${name}`, import.meta.url));
const BACKUP = deploy("backup.sh");
const RESTORE = deploy("restore.sh");
const RESTORE_CHECK = deploy("restore-check.sh");
const TOOLS = ["pg_dump", "psql", "openssl", "gzip", "tail", "tr", "grep", "sort", "awk", "ls", "cut", "date", "mkdir", "chmod", "mv", "rm", "cp", "du", "basename", "touch", "cat", "sed", "id", "head", "dirname", "chown", "mktemp", "sh", "printf"];
const which = (tool: string) => spawnSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).stdout.trim();
const haveTools = ["pg_dump", "psql", "openssl", "gzip"].every((tool) => which(tool).startsWith("/"));
const PASSPHRASE = "correct horse battery staple";
const MARKER = "-- PostgreSQL database dump complete";

describe.skipIf(!TEST_DATABASE_URL || !haveTools)("deploy scripts: backup, restore and the restore check", () => {
  let source: TestDb;
  let admin: postgres.Sql;
  let scratch: string;
  let pg: { host: string; port: string; user: string; password: string };
  const others: TestDb[] = [];
  /** Another migrated database with the one owner; dropped (with any copies a restore left beside it) after the suite. */
  const liveDb = async () => {
    const db = await createTestDb();
    await db.client.unsafe(`insert into "user" (username, password_hash, role) values ('owner', 'x', 'owner')`);
    await db.client.end();
    others.push(db);
    return db.databaseName;
  };

  beforeAll(async () => {
    source = await createTestDb();
    await source.client.unsafe(`insert into "user" (username, password_hash, role) values ('owner', 'x', 'owner')`);
    admin = postgres(TEST_DATABASE_URL!, { max: 1, onnotice: () => {} });
    const url = new URL(TEST_DATABASE_URL!);
    pg = { host: url.hostname, port: url.port || "5432", user: decodeURIComponent(url.username), password: decodeURIComponent(url.password) };
    scratch = mkdtempSync(path.join(tmpdir(), "meridian-deploy-scripts-"));
  });

  afterAll(async () => {
    // Every database these tests made starts with the source's name (or the restore-check prefix under it).
    for (const name of [source.databaseName, ...others.map((db) => db.databaseName)]) {
      const leftovers = await admin<{ datname: string }[]>`select datname from pg_database where datname like ${`${name}%`} and datname <> ${source.databaseName}`;
      for (const { datname } of leftovers) await admin.unsafe(`drop database if exists "${datname}" with (force)`);
    }
    await admin.end();
    await source.cleanup();
    rmSync(scratch, { recursive: true, force: true });
  });

  let dirs = 0;
  const newDir = (label: string) => {
    const dir = path.join(scratch, `${label}-${++dirs}`);
    mkdirSync(dir, { recursive: true });
    return dir;
  };
  /**
   * A directory with every tool the scripts use, except `leaveOut`, plus any fake ones. Each tool
   * is started with this process's own PATH: what `command -v` finds may be a wrapper that looks
   * up the program behind it on PATH, and with only this directory to search it would fail ("rm:
   * command not found", so a failed backup kept its .part file). `sh` is a link, because the
   * scripts run themselves with it and must keep the short PATH.
   */
  const pathWith = (leaveOut: string[], fakes: Record<string, string> = {}) => {
    const bin = newDir("bin");
    const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
    for (const tool of TOOLS) {
      const real = which(tool);
      if (leaveOut.includes(tool) || tool in fakes || !real.startsWith("/")) continue;
      if (tool === "sh") {
        symlinkSync(real, path.join(bin, tool));
        continue;
      }
      writeFileSync(path.join(bin, tool), `#!/bin/sh\nPATH=${quote(process.env["PATH"] ?? "")} exec ${quote(real)} "$@"\n`);
      chmodSync(path.join(bin, tool), 0o755);
    }
    for (const [name, body] of Object.entries(fakes)) {
      writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`);
      chmodSync(path.join(bin, name), 0o755);
    }
    return bin;
  };
  const baseEnv = (root: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({
    PATH: process.env["PATH"],
    HOME: scratch,
    BACKUP_ROOT: root,
    BACKUP_PASSPHRASE: PASSPHRASE,
    POSTGRES_USER: pg.user,
    POSTGRES_PASSWORD: pg.password,
    POSTGRES_DB: source.databaseName,
    PGHOST: pg.host,
    PGPORT: pg.port,
    MERIDIAN_ENV_FILE: path.join(scratch, "no-such.env"),
    RESTORE_CHECK_PREFIX: `${source.databaseName}_rc_`,
    ...extra,
  });
  const run = (script: string, args: string[], env: NodeJS.ProcessEnv, cwd = scratch): SpawnSyncReturns<string> =>
    spawnSync("sh", [script, ...args], { env, cwd, encoding: "utf8", timeout: 60_000, input: "" });
  const files = (dir: string) => (existsSync(dir) ? readdirSync(dir).sort() : []);
  const decrypt = (file: string) =>
    spawnSync("sh", ["-c", `openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass env:P -in "$1" | gzip -dc`, "sh", file], { env: { ...process.env, P: PASSPHRASE }, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const encrypt = (text: string, out: string) =>
    spawnSync("sh", ["-c", `gzip -9 | openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -pass env:P -out "$1"`, "sh", out], { env: { ...process.env, P: PASSPHRASE }, input: text });
  const userCount = async (database: string) => {
    const url = new URL(TEST_DATABASE_URL!);
    url.pathname = `/${database}`;
    const sql = postgres(url.toString(), { max: 1, onnotice: () => {} });
    try {
      return Number((await sql<{ n: string }[]>`select count(*)::text as n from "user"`)[0]!.n);
    } finally {
      await sql.end();
    }
  };
  /** A verified backup of the source, made by the script itself. */
  const goodBackup = () => {
    const root = newDir("good");
    const result = run(BACKUP, [], baseEnv(root));
    expect(result.status, result.stderr).toBe(0);
    const [name] = files(path.join(root, "daily"));
    return { root, file: path.join(root, "daily", name!) };
  };
  /** A fake `sleep` that returns at once and stops the nightly loop at its `stopAt`-th call. */
  const fakeSleep = (counter: string, stopAt: number) =>
    `n=$(cat "${counter}" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "${counter}"; [ "$n" -ge ${stopAt} ] && kill -TERM $PPID; exit 0`;

  it("a7-backup-deploy-secrets-01: without openssl a backup fails loudly and writes nothing, once or nightly", () => {
    const root = newDir("no-openssl");
    const bin = pathWith(["openssl"], { sleep: fakeSleep(path.join(root, "sleeps"), 2) });
    const once = run(BACKUP, [], baseEnv(root, { PATH: bin }));
    expect(once.status).not.toBe(0);
    expect(once.stderr).toContain("missing tools: openssl");
    expect(once.stdout).not.toContain("wrote");
    expect(once.stdout).not.toContain("promoted");

    // The nightly loop refuses to start, so the container restarts and shows it, instead of
    // reporting every night as a success.
    const nightly = run(BACKUP, ["--nightly"], baseEnv(root, { PATH: bin }));
    expect(nightly.status).not.toBe(0);
    expect(nightly.stderr).toContain("missing tools: openssl");
    expect(nightly.stdout).not.toContain("promoted");
    expect(files(path.join(root, "daily"))).toEqual([]);
    expect(files(path.join(root, "monthly"))).toEqual([]);
    expect(readFileSync(path.join(root, "status", "last-failure"), "utf8")).toContain("missing tools: openssl");
    expect(run(BACKUP, ["--health"], baseEnv(root)).status).toBe(1);
  });

  /**
   * A simulated clock in a file: the fake `date` reads it (and moves it on by `tick` seconds per
   * reading, so midnight can fall between two readings), the fake `sleep` moves it on by the time
   * asked for, logs the second it wakes at and stops the nightly loop at its `stopAt`-th call.
   */
  const fakeClock = (root: string, start: string, stopAt: number, tick = 0) => {
    const clock = path.join(root, "clock");
    const wakes = path.join(root, "wakes");
    writeFileSync(clock, `${Date.parse(start) / 1000}\n`);
    writeFileSync(wakes, "");
    const real = which("date");
    return {
      fakes: {
        date: `if [ "$2" = "-d" ]; then exec ${real} "$@"; fi\nt=$(cat "${clock}"); echo $((t + ${tick})) > "${clock}"\nexec ${real} -u -d "@$t" "$2"`,
        sleep: `t=$(cat "${clock}"); echo $((t + $1)) > "${clock}"; echo $((t + $1)) >> "${wakes}"\n[ "$(grep -c . "${wakes}")" -ge ${stopAt} ] && kill -TERM $PPID; exit 0`,
      },
      /** When the loop woke to make each backup; the last wake only stopped it. */
      backupsAt: () =>
        readFileSync(wakes, "utf8")
          .trim()
          .split("\n")
          .slice(0, -1)
          .map((t) => new Date(Number(t) * 1000).toISOString().slice(0, 19)),
    };
  };

  it("a7-backup-deploy-secrets-01: in nightly mode a failed backup is reported as FAILED and the loop goes on", () => {
    const root = newDir("nightly-fail");
    const clock = fakeClock(root, "2026-12-23T23:58:00Z", 3);
    const bin = pathWith([], clock.fakes);
    const result = run(BACKUP, ["--nightly"], baseEnv(root, { PATH: bin, POSTGRES_DB: `${source.databaseName}_missing` }));
    // Two nights ran (the third sleep stopped the loop), and each one failed out loud.
    expect(result.stderr.match(/FAILED: the dump did not complete/g)?.length, result.stderr).toBe(2);
    expect(clock.backupsAt()).toEqual(["2026-12-24T02:00:00", "2026-12-25T02:00:00"]);
    expect(result.stdout).not.toContain("wrote");
    expect(result.stdout).not.toContain("promoted");
    expect(files(path.join(root, "daily"))).toEqual([]);
    expect(files(path.join(root, "monthly"))).toEqual([]);
    const health = run(BACKUP, ["--health"], baseEnv(root));
    expect(health.status).toBe(1);
    expect(health.stdout).toContain("the last backup failed");
  });

  it.each([
    // start, BACKUP_HOUR, the first two backups
    ["2026-12-23T23:58:00Z", 2, ["2026-12-24T02:00:00", "2026-12-25T02:00:00"]],
    ["2026-12-23T23:59:59Z", 2, ["2026-12-24T02:00:00", "2026-12-25T02:00:00"]],
    ["2026-12-24T00:00:00Z", 2, ["2026-12-24T02:00:00", "2026-12-25T02:00:00"]],
    ["2026-12-24T01:59:59Z", 2, ["2026-12-24T02:00:00", "2026-12-25T02:00:00"]],
    // Started on the hour or just after it: tonight's hour has come, so the first is tomorrow's.
    ["2026-12-24T02:00:00Z", 2, ["2026-12-25T02:00:00", "2026-12-26T02:00:00"]],
    ["2026-12-24T12:30:00Z", 2, ["2026-12-25T02:00:00", "2026-12-26T02:00:00"]],
    // Backups at midnight itself, across a month and a year.
    ["2026-12-30T23:59:59Z", 0, ["2026-12-31T00:00:00", "2027-01-01T00:00:00"]],
    ["2026-12-31T00:00:00Z", 0, ["2027-01-01T00:00:00", "2027-01-02T00:00:00"]],
    ["2026-12-30T22:59:59Z", 23, ["2026-12-30T23:00:00", "2026-12-31T23:00:00"]],
    ["2026-12-30T23:00:01Z", 23, ["2026-12-31T23:00:00", "2027-01-01T23:00:00"]],
  ] as const)("a7-backup-deploy-secrets-01 (clock): started at %s with BACKUP_HOUR %i, one backup is made each night at the hour", (start, hour, expected) => {
    const root = newDir("nightly-clock");
    const clock = fakeClock(root, start, 3);
    const result = run(BACKUP, ["--nightly"], baseEnv(root, { PATH: pathWith([], clock.fakes), BACKUP_HOUR: String(hour) }));
    expect(clock.backupsAt(), result.stderr).toEqual(expected);
    expect(files(path.join(root, "daily"))).toEqual(expected.map((at) => `meridian-${at.replace(/[-:]/g, "")}Z.sql.gz.enc`));
  });

  it("a7-backup-deploy-secrets-01 (clock): midnight passing between the loop's two readings of the clock skips no night and repeats none", () => {
    // Each reading is a second after the one before, so from 23:59:58 (read once for the start record) the time is read at 23:59:59 and the date on the next day.
    for (const [start, hour, nights] of [
      ["2026-12-23T23:59:58Z", 0, ["2026-12-24", "2026-12-25"]],
      ["2026-12-23T23:59:58Z", 2, ["2026-12-24", "2026-12-25"]],
    ] as const) {
      const root = newDir("nightly-tick");
      const clock = fakeClock(root, start, 3, 1);
      run(BACKUP, ["--nightly"], baseEnv(root, { PATH: pathWith([], clock.fakes), BACKUP_HOUR: String(hour) }));
      expect(clock.backupsAt().map((at) => at.slice(0, 10)), start).toEqual(nights);
      for (const at of clock.backupsAt()) expect(at.slice(11, 16), start).toBe(`${String(hour).padStart(2, "0")}:00`);
      expect(files(path.join(root, "daily")), start).toHaveLength(2);
    }
  });

  it("a7-backup-deploy-secrets-02: a failing pg_dump writes nothing, keeps every good copy and promotes nothing", () => {
    const good = goodBackup();
    const root = newDir("failing-dump");
    mkdirSync(path.join(root, "daily"));
    mkdirSync(path.join(root, "monthly"));
    const seeded = Array.from({ length: 30 }, (_, i) => `meridian-202610${String(i + 1).padStart(2, "0")}T020000Z.sql.gz.enc`);
    for (const name of seeded) copyFileSync(good.file, path.join(root, "daily", name));
    const goodBytes = statSync(good.file).size;

    for (const [label, extra] of [
      ["wrong password", { POSTGRES_PASSWORD: "wrong" }],
      ["no such database", { POSTGRES_DB: `${source.databaseName}_missing` }],
      ["server down", { PGPORT: "1" }],
    ] as const) {
      const result = run(BACKUP, [], baseEnv(root, extra));
      expect(result.status, label).toBe(1);
      expect(result.stderr, label).toContain("FAILED: the dump did not complete: pg_dump exited");
      expect(result.stdout, label).not.toContain("wrote");
      expect(files(path.join(root, "daily")), label).toEqual(seeded);
      expect(files(path.join(root, "monthly")), label).toEqual([]);
    }
    for (const name of seeded) expect(statSync(path.join(root, "daily", name)).size).toBe(goodBytes);
  });

  it("a7-backup-deploy-secrets-02: a good backup is verified, promoted once a month and pruned beyond 30", () => {
    const { root, file } = goodBackup();
    const dump = decrypt(file);
    expect(dump.status).toBe(0);
    expect(dump.stdout).toContain(MARKER);
    expect(files(path.join(root, "monthly"))).toEqual([path.basename(file)]);
    expect(readFileSync(path.join(root, "status", "last-success"), "utf8")).toContain(path.basename(file));
    const health = run(BACKUP, ["--health"], baseEnv(root));
    expect(health.status, health.stdout).toBe(0);

    // 30 older dailies plus the new one: the oldest goes. This month's monthly is not replaced.
    for (let i = 1; i <= 30; i++) copyFileSync(file, path.join(root, "daily", `meridian-202609${String(i).padStart(2, "0")}T020000Z.sql.gz.enc`));
    const again = run(BACKUP, [], baseEnv(root));
    expect(again.status, again.stderr).toBe(0);
    const daily = files(path.join(root, "daily"));
    expect(daily).toHaveLength(30);
    expect(daily).not.toContain("meridian-20260901T020000Z.sql.gz.enc");
    expect(again.stdout).toContain("pruned");
    expect(again.stdout).not.toContain("promoted");
    expect(files(path.join(root, "monthly"))).toEqual([path.basename(file)]);
  });

  it("a7-backup-deploy-secrets-14: backup files and directories are readable by their owner only", () => {
    const { root, file } = goodBackup();
    for (const dir of [root, path.join(root, "daily"), path.join(root, "monthly")]) {
      expect((statSync(dir).mode & 0o777).toString(8), dir).toBe("700");
    }
    // Phase 6 (docs/design/phase-6/polish.md §4.2): the web container, another user, reads the status files.
    expect((statSync(path.join(root, "status")).mode & 0o777).toString(8)).toBe("755");
    for (const name of files(path.join(root, "status"))) expect((statSync(path.join(root, "status", name)).mode & 0o777).toString(8), name).toBe("644");
    expect((statSync(file).mode & 0o777).toString(8)).toBe("600");
    expect((statSync(path.join(root, "monthly", path.basename(file))).mode & 0o777).toString(8)).toBe("600");
  });

  it("a7-backup-deploy-secrets-05: a failed off-site copy fails the run and the healthcheck, and is retried with the monthly copy", () => {
    const root = newDir("offsite");
    const failing = run(BACKUP, [], baseEnv(root, { BACKUP_COPY_CMD: 'echo "remote: unreachable" >&2; exit 1' }));
    expect(failing.status).toBe(3);
    expect(failing.stderr).toContain("off-site copy of daily/");
    expect(failing.stderr).toContain("FAILED");
    expect(readFileSync(path.join(root, "status", "offsite"), "utf8")).toContain("failed");
    // The healthcheck runs in the container, with the same BACKUP_COPY_CMD.
    const unhealthy = run(BACKUP, ["--health"], baseEnv(root, { BACKUP_COPY_CMD: 'echo "remote: unreachable" >&2; exit 1' }));
    expect(unhealthy.status).toBe(1);
    expect(unhealthy.stdout).toContain("off-site copy is failing");

    const remote = newDir("remote");
    const copyCmd = `mkdir -p "${remote}/$2" && cp "$1" "${remote}/$2/"`;
    const working = run(BACKUP, [], baseEnv(root, { BACKUP_COPY_CMD: copyCmd }));
    expect(working.status, working.stderr).toBe(0);
    // Both nights' dailies (the first one's copy had failed) and the month's promotion are off the server.
    expect(files(path.join(remote, "daily"))).toEqual(files(path.join(root, "daily")));
    expect(files(path.join(remote, "daily"))).toHaveLength(2);
    expect(files(path.join(remote, "monthly"))).toEqual(files(path.join(root, "monthly")));
    expect(run(BACKUP, ["--health"], baseEnv(root, { BACKUP_COPY_CMD: copyCmd })).status).toBe(0);
    // Nothing is copied twice. (Backups are named to the second; one made in the same second waits for the next.)
    const third = run(BACKUP, [], baseEnv(root, { BACKUP_COPY_CMD: copyCmd }));
    expect(third.stdout.match(/copied /g)?.length).toBe(1);
  });

  it("a7-backup-deploy-secrets (second round): once BACKUP_COPY_CMD is removed, a copy that failed before no longer fails the healthcheck", () => {
    const root = newDir("offsite-off");
    const failingCmd = 'echo "remote: unreachable" >&2; exit 1';
    expect(run(BACKUP, [], baseEnv(root, { BACKUP_COPY_CMD: failingCmd })).status).toBe(3);
    expect(run(BACKUP, ["--health"], baseEnv(root, { BACKUP_COPY_CMD: failingCmd })).status).toBe(1);

    // The container recreated without it: there is no copy to report on, at once, and the healthcheck says none is made.
    const recreated = run(BACKUP, ["--health"], baseEnv(root));
    expect(recreated.status, recreated.stdout).toBe(0);
    expect(recreated.stdout).not.toContain("off-site copy is failing");
    expect(recreated.stdout).toContain("no off-site copy is made (BACKUP_COPY_CMD is not set)");

    // The next backup records that no copy is made, instead of keeping the old failure.
    const next = run(BACKUP, [], baseEnv(root));
    expect(next.status, next.stderr).toBe(0);
    expect(readFileSync(path.join(root, "status", "offsite"), "utf8")).toMatch(/^\d+ off /);
    expect(run(BACKUP, ["--health"], baseEnv(root)).status).toBe(0);
    // Set again: healthy until a copy has been tried, then a failing one fails the healthcheck again,
    // and every file not copied yet is tried (all three dailies and the monthly).
    expect(run(BACKUP, ["--health"], baseEnv(root, { BACKUP_COPY_CMD: failingCmd })).status).toBe(0);
    const again = run(BACKUP, [], baseEnv(root, { BACKUP_COPY_CMD: failingCmd }));
    expect(again.status).toBe(3);
    expect(again.stderr.match(/off-site copy of (daily|monthly)\//g)).toHaveLength(4);
    expect(run(BACKUP, ["--health"], baseEnv(root, { BACKUP_COPY_CMD: failingCmd })).stdout).toContain("off-site copy is failing");
  });

  it("a7-backup-deploy-secrets-18: the healthcheck fails 26 hours after the last verified backup", () => {
    const { root } = goodBackup();
    const hours = (h: number) => Math.floor(Date.now() / 1000) - h * 3600;
    writeFileSync(path.join(root, "status", "last-success"), `${hours(25)} meridian-x.sql.gz.enc\n`);
    expect(run(BACKUP, ["--health"], baseEnv(root)).status).toBe(0);
    writeFileSync(path.join(root, "status", "last-success"), `${hours(27)} meridian-x.sql.gz.enc\n`);
    const stale = run(BACKUP, ["--health"], baseEnv(root));
    expect(stale.status).toBe(1);
    expect(stale.stdout).toContain("no verified backup for over 26 hours");
    // A container that has just started (no backup yet) is healthy until its first night has passed.
    const fresh = newDir("fresh");
    mkdirSync(path.join(fresh, "status"), { recursive: true });
    writeFileSync(path.join(fresh, "status", "started"), `${hours(1)} nightly mode\n`);
    expect(run(BACKUP, ["--health"], baseEnv(fresh)).status).toBe(0);
    writeFileSync(path.join(fresh, "status", "started"), `${hours(30)} nightly mode\n`);
    expect(run(BACKUP, ["--health"], baseEnv(fresh)).stdout).toContain("no verified backup yet");
  });

  it.skipIf(process.getuid?.() !== 0)("a7-backup-deploy-secrets-12: started as root, the backup hands its directory to BACKUP_RUN_AS and drops to it", () => {
    const root = newDir("drop");
    const calls = path.join(root, "..", `su-exec-calls-${dirs}`);
    const bin = pathWith([], { "su-exec": `echo "$@" >> "${calls}"; exit 0` });
    const result = run(BACKUP, [], baseEnv(root, { PATH: bin, BACKUP_RUN_AS: "nobody" }));
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(calls, "utf8").trim()).toBe(`nobody /bin/sh ${BACKUP}`);
    const nobody = Number(spawnSync("id", ["-u", "nobody"], { encoding: "utf8" }).stdout.trim());
    expect(statSync(root).uid).toBe(nobody);
    // The status folder too, although nothing had made it: made later by Docker it would be root's.
    expect(statSync(path.join(root, "status")).uid).toBe(nobody);
    expect((statSync(root).mode & 0o777).toString(8)).toBe("700");
  });

  it("a7-backup-deploy-secrets-03: a wrong passphrase, a cut-short file or an empty dump leaves the database as it was", async () => {
    const { file } = goodBackup();
    const live = await liveDb();
    const cut = path.join(newDir("cut"), "cut.sql.gz.enc");
    writeFileSync(cut, readFileSync(file).subarray(0, Math.floor(statSync(file).size / 2)));
    const empty = path.join(newDir("empty"), "empty.sql.gz.enc");
    expect(encrypt("", empty).status).toBe(0);

    const other = path.join(newDir("other"), "other.sql.gz.enc");
    writeFileSync(other, "-- a dump that was never encrypted\n");
    // Each says what the owner has to do: another passphrase, or another file.
    for (const [label, backup, extra, says] of [
      ["wrong passphrase", file, { BACKUP_PASSPHRASE: "wrong passphrase" }, "wrong BACKUP_PASSPHRASE, not the one it was made with"],
      ["cut short", cut, {}, "the passphrase is right, but the file is damaged or cut short"],
      ["empty dump", empty, {}, "is not a complete dump (no end marker)"],
      ["another file", other, {}, "it is not a backup made by backup.sh"],
    ] as const) {
      const result = run(RESTORE, ["--yes", backup], baseEnv(newDir("r"), { POSTGRES_DB: live, ...extra }));
      expect(result.status, label).toBe(1);
      expect(result.stderr, label).toContain("nothing was changed");
      expect(result.stderr, label).toContain(says);
      expect(result.stdout, label).not.toContain("Restore complete");
      expect(await userCount(live), label).toBe(1);
    }
    const left = await admin<{ datname: string }[]>`select datname from pg_database where datname like ${`${live}_%`}`;
    expect(left).toEqual([]);
  });

  it("a7-backup-deploy-secrets-03: a restore replaces the database only after it completed, and keeps the one it replaced", async () => {
    const { file } = goodBackup();
    const live = await liveDb();
    const url = new URL(TEST_DATABASE_URL!);
    url.pathname = `/${live}`;
    const liveSql = postgres(url.toString(), { max: 1, onnotice: () => {} });
    await liveSql.unsafe(`insert into "user" (username, password_hash, role) values ('viewer', 'x', 'viewer')`);
    await liveSql.end();

    // Without a terminal, replacing needs --yes.
    const unconfirmed = run(RESTORE, [file], baseEnv(newDir("r"), { POSTGRES_DB: live }));
    expect(unconfirmed.status).toBe(1);
    expect(unconfirmed.stderr).toContain("needs --yes");
    expect(await userCount(live)).toBe(2);

    const result = run(RESTORE, ["--yes", file], baseEnv(newDir("r"), { POSTGRES_DB: live }));
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`Restore complete: "${live}" now holds`);
    expect(await userCount(live)).toBe(1);
    const kept = await admin<{ datname: string }[]>`select datname from pg_database where datname like ${`${live}_before_%`}`;
    expect(kept).toHaveLength(1);
    expect(await userCount(kept[0]!.datname)).toBe(2);
  });

  it("a7-backup-deploy-secrets (second round): the command a restore prints to drop the database it replaced works where the restore ran", async () => {
    const { file } = goodBackup();
    /** The lines the restore prints as commands to run ("[restore]   <command>"). */
    const printed = (stdout: string) => [...stdout.matchAll(/^\[restore\] {3}(\S.*)$/gm)].map((m) => m[1]!.trim());
    const kept = async (live: string) => (await admin<{ datname: string }[]>`select datname from pg_database where datname like ${`${live}_before_%`}`).map((r) => r.datname);
    /** Runs restore.sh as the backup image has it, at /restore.sh ($0), without writing to /. */
    const asImage = (args: string[], env: NodeJS.ProcessEnv) =>
      spawnSync("sh", ["-c", 'f="$1"; shift; . "$f"', "/restore.sh", RESTORE, ...args], { env, cwd: scratch, encoding: "utf8", timeout: 60_000, input: "" });

    // Outside Docker: the command names this script.
    const live = await liveDb();
    // The backup container's environment: PGHOST, PGPORT and the POSTGRES_* settings, but no
    // PGUSER or PGPASSWORD, so a bare psql connects as the operating-system user.
    const env = baseEnv(newDir("r"), { POSTGRES_DB: live });
    expect(env["PGUSER"]).toBeUndefined();
    expect(env["PGPASSWORD"]).toBeUndefined();
    const restored = run(RESTORE, ["--yes", file], env);
    expect(restored.status, restored.stderr).toBe(0);
    const [previous] = await kept(live);
    expect(previous).toMatch(new RegExp(`^${live}_before_\\d{14}$`));
    expect(restored.stdout).toContain(`kept as "${previous}"`);
    const [hostCommand] = printed(restored.stdout);
    const dropped = spawnSync("sh", ["-c", hostCommand!], { env, cwd: scratch, encoding: "utf8", timeout: 60_000, input: "" });
    expect(dropped.status, `${hostCommand}: ${dropped.stderr}`).toBe(0);
    expect(await kept(live)).toEqual([]);
    expect(hostCommand).toBe(`${RESTORE} --drop-kept ${previous}`);
    expect(await userCount(live)).toBe(1);

    // In the backup container (the README's way): the command is the README's, and it works there.
    const second = await liveDb();
    const imageEnv = baseEnv(newDir("r"), { POSTGRES_DB: second });
    const inImage = asImage(["--yes", file], imageEnv);
    expect(inImage.status, inImage.stderr).toBe(0);
    const [kept2] = await kept(second);
    const prefix = "docker compose -f deploy/docker-compose.yml exec backup ";
    expect(printed(inImage.stdout)).toEqual([`${prefix}/restore.sh --drop-kept ${kept2}`]);
    const readme = readFileSync(fileURLToPath(new URL("../../../README.md", import.meta.url)), "utf8");
    expect(readme).toContain(`${prefix}/restore.sh /backups/daily/`);
    expect(readme).toContain(`${prefix}/restore.sh --drop-kept `);
    const droppedInImage = asImage(["--drop-kept", kept2!], imageEnv);
    expect(droppedInImage.status, droppedInImage.stderr).toBe(0);
    expect(droppedInImage.stdout).toContain(`dropped "${kept2}"`);
    expect(await kept(second)).toEqual([]);

    // It drops only a copy a restore kept: never the live database, nor any other.
    for (const name of [live, `${live}_restore_20261114000000`, "postgres", `${live}_before_2026`]) {
      const refused = run(RESTORE, ["--drop-kept", name], env);
      expect(refused.status, name).toBe(1);
      expect(refused.stderr, name).toContain(`only a database a restore kept ("${live}_before_<time>")`);
    }
    const missing = run(RESTORE, ["--drop-kept", `${live}_before_20000101000000`], env);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("there is no database");
    expect(await userCount(live)).toBe(1);
  });

  it("a7-backup-deploy-secrets-04: restore reads the repository's .env from any directory, never runs it, and an already-set value wins", async () => {
    const { file } = goodBackup();
    // A checkout: <repo>/deploy/restore.sh beside <repo>/.env, run from somewhere else entirely.
    const repo = newDir("repo");
    mkdirSync(path.join(repo, "deploy"));
    copyFileSync(RESTORE, path.join(repo, "deploy", "restore.sh"));
    const ran = path.join(repo, "ran");
    writeFileSync(
      path.join(repo, ".env"),
      [
        `POSTGRES_USER=${pg.user}`,
        `POSTGRES_PASSWORD="${pg.password}"`,
        `POSTGRES_DB=${source.databaseName}`,
        `BACKUP_PASSPHRASE='${PASSPHRASE}'`,
        `BACKUP_COPY_CMD=rclone copy "$1" remote:meridian-backups`,
        `SITE_ADDRESS=$(touch ${ran})`,
        "",
      ].join("\n"),
    );
    const env = baseEnv(newDir("r"));
    for (const key of ["POSTGRES_USER", "POSTGRES_PASSWORD", "POSTGRES_DB", "BACKUP_PASSPHRASE", "MERIDIAN_ENV_FILE"]) delete env[key];
    const target = `${source.databaseName}_scratch5`;
    const result = run(path.join(repo, "deploy", "restore.sh"), ["--target-db", target, file], env, tmpdir());
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`Restore complete: "${target}" holds`);
    expect(await userCount(target)).toBe(1);
    expect(existsSync(ran)).toBe(false);

    // POSTGRES_DB already set wins over the file: the restore aims at it, and the database the
    // file names is untouched (no _restore_ or _before_ copy of it appears).
    const aimed = `${source.databaseName}_aimed6`;
    const second = run(path.join(repo, "deploy", "restore.sh"), ["--yes", file], { ...env, POSTGRES_DB: aimed }, tmpdir());
    expect(second.status, second.stderr).toBe(0);
    expect(second.stdout).toContain(`"${aimed}" now holds`);
    expect(await userCount(aimed)).toBe(1);
    const touched = await admin<{ datname: string }[]>`select datname from pg_database where datname like ${`${source.databaseName}_before_%`} or datname like ${`${source.databaseName}_restore_%`}`;
    expect(touched).toEqual([]);
  });

  it("owner-03: a value in .env that Docker Compose expands is refused, not used as written", () => {
    const { file } = goodBackup();
    const envFile = path.join(newDir("env"), ".env");
    const check = (passphraseLine: string, extra: Record<string, string> = {}) => {
      writeFileSync(envFile, `${passphraseLine}\n`);
      const env = baseEnv(newDir("r"), { MERIDIAN_ENV_FILE: envFile });
      delete env["BACKUP_PASSPHRASE"];
      return run(RESTORE, ["--check", file], { ...env, ...extra });
    };
    // Compose reads pa$word1 as "pa" (word1 is not set) in double quotes and without quotes, and as typed in single quotes.
    for (const line of ["BACKUP_PASSPHRASE=pa$word1", 'BACKUP_PASSPHRASE="pa$word1"', "BACKUP_PASSPHRASE=pa${word1}"]) {
      const refused = check(line);
      expect(refused.status, line).toBe(1);
      expect(refused.stderr).toContain("BACKUP_PASSPHRASE");
      expect(refused.stderr).toContain("printenv BACKUP_PASSPHRASE");
      expect(refused.stderr).toContain("nothing was changed");
      expect(refused.stderr).not.toContain("word1");
    }
    // In single quotes it is the passphrase as typed: only then is the file tried (and this one was made with another).
    expect(check("BACKUP_PASSPHRASE='pa$word1'").stderr).toContain("wrong BACKUP_PASSPHRASE");
    // A value given in the environment is used, whatever the file says; so is a comment's "$".
    const given = check("BACKUP_PASSPHRASE=pa$word1", { BACKUP_PASSPHRASE: PASSPHRASE });
    expect(given.status, given.stderr).toBe(0);
    const comment = check(`BACKUP_PASSPHRASE=${PASSPHRASE} # not $HOME`);
    expect(comment.status, comment.stderr).toBe(0);
  });

  it("a7-backup-deploy-secrets-08: the restore check restores the newest backup into a throwaway database and records the result", async () => {
    const { root } = goodBackup();
    const ok = run(RESTORE_CHECK, [], baseEnv(root));
    expect(ok.status, ok.stderr + ok.stdout).toBe(0);
    expect(ok.stdout).toMatch(/Restore check passed: .* \(\d+ migrations, \d+ tables, 1 members, 0 accounts, 0 transactions\)/);
    expect(readFileSync(path.join(root, "status", "restore-check"), "utf8")).toMatch(/^\d+ ok meridian-\d{8}T\d{6}Z\.sql\.gz\.enc/);
    const left = await admin<{ datname: string }[]>`select datname from pg_database where datname like ${`${source.databaseName}_rc_%`}`;
    expect(left).toEqual([]);

    // A damaged newest file fails the check and says so.
    const newest = files(path.join(root, "daily")).at(-1)!;
    const damaged = path.join(root, "daily", newest.replace(/T\d{6}Z/, "T235959Z"));
    writeFileSync(damaged, readFileSync(path.join(root, "daily", newest)).subarray(0, 200));
    const bad = run(RESTORE_CHECK, [], baseEnv(root));
    expect(bad.status).toBe(1);
    expect(readFileSync(path.join(root, "status", "restore-check"), "utf8")).toMatch(/^\d+ failed .*does not read back/);
    expect(await userCount(source.databaseName)).toBe(1);
  });

  it("a restore that Postgres refuses is reported with Postgres's own error, not as a damaged file (Phase 6 review, deploy-02)", () => {
    const root = newDir("refused");
    mkdirSync(path.join(root, "daily"), { recursive: true });
    const file = path.join(root, "daily", "meridian-20261013T020000Z.sql.gz.enc");
    // The second statement fails; over 64 KB after it, so that gzip and openssl find the pipe closed and fail too.
    encrypt(`create table account (x int);\ncreate table account (x int);\n${"-- padding padding padding padding padding\n".repeat(20_000)}${MARKER}\n`, file);
    const result = run(RESTORE_CHECK, [], baseEnv(root));
    expect(result.status).toBe(1);
    const status = readFileSync(path.join(root, "status", "restore-check"), "utf8");
    expect(status).toContain('ERROR: relation "account" already exists');
    expect(status).toMatch(/Postgres/);
    expect(status).not.toMatch(/damaged|PASSPHRASE|gunzip|decrypt/);
  });

  it("a backup whose dump carries Postgres 16.16's column marks restores on any 16.x, and no row is taken for one", async () => {
    const { file } = goodBackup();
    const mark = "ALTER TABLE ONLY public.account ALTER COLUMN id SET (pg_attver=26835680);";
    const plain = decrypt(file).stdout;
    // On a server before 16.16 (the checks on GitHub run 16.15) the marks would stop the restore.
    const root = newDir("marks");
    const marked = path.join(root, "marked.sql.gz.enc");
    encrypt(plain.replace(MARKER, () => `${mark}\nCREATE TABLE public.probe (t text);\nCOPY public.probe (t) FROM stdin;\n${mark}\n\\.\n${mark}\n${MARKER}`), marked);
    const target = `${source.databaseName}_marks`;
    const result = run(RESTORE, ["--target-db", target, marked], baseEnv(root));
    expect(result.status, result.stderr).toBe(0);
    const url = new URL(TEST_DATABASE_URL!);
    url.pathname = `/${target}`;
    const sql = postgres(url.toString(), { max: 1, onnotice: () => {} });
    try {
      expect((await sql<{ t: string }[]>`select t from probe`).map((r) => r.t)).toEqual([mark]);
    } finally {
      await sql.end();
    }
  });

  describe("the monthly restore check (Phase 6, I1)", () => {
    const DAY = 86_400;
    const epoch = (iso: string) => Date.parse(iso) / 1000;
    const statusOf = (root: string, name: string) => {
      const file = path.join(root, "status", name);
      return existsSync(file) ? readFileSync(file, "utf8").trim() : null;
    };
    const putStatus = (root: string, name: string, at: number, text: string) => {
      mkdirSync(path.join(root, "status"), { recursive: true });
      writeFileSync(path.join(root, "status", name), `${at} ${text}\n`);
    };
    /**
     * backup.sh with stand-ins: tonight's backup and the restore check are scripts that log the
     * simulated time they ran at. `backup` and `check` are shell run by them (n = how many times
     * this one has run, now = the simulated time); the check records as restore-check.sh does.
     */
    const nightly = (root: string, start: string, stopAt: number, { backup = "exit 0", check = "ok" }: { backup?: string; check?: string } = {}) => {
      const dir = newDir("scripts");
      const clock = fakeClock(root, start, stopAt);
      const log = path.join(dir, "checks");
      writeFileSync(log, "");
      // The loop runs "$0" again for each backup; the copy sends that call (no argument) to the stand-in.
      const script = readFileSync(BACKUP, "utf8").replace("set -u\n", () => `set -u\n[ $# -gt 0 ] || { n=$(($(cat "${dir}/n" 2>/dev/null || echo 0) + 1)); echo $n > "${dir}/n"; ${backup}; }\n`);
      writeFileSync(path.join(dir, "backup.sh"), script);
      writeFileSync(
        path.join(dir, "restore-check.sh"),
        [
          `now=$(date -u +%s); echo "$now" >> "${log}"; n=$(grep -c . "${log}"); S="$BACKUP_ROOT/status"`,
          `ok() { echo "$now ok stub" > "$S/restore-check-ok"; echo "$now ok stub" > "$S/restore-check"; exit 0; }`,
          `failed() { echo "$now failed stub" > "$S/restore-check"; exit 1; }`,
          check,
        ].join("\n"),
      );
      const result = run(path.join(dir, "backup.sh"), ["--nightly"], baseEnv(root, { PATH: pathWith([], clock.fakes) }));
      const checksAt = readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((t) => new Date(Number(t) * 1000).toISOString().slice(0, 10));
      return { result, checksAt, nights: clock.backupsAt().map((at) => at.slice(0, 10)) };
    };
    /** The healthcheck as it answers at `at`. */
    const healthAt = (root: string, at: number, extra: Record<string, string> = {}) => {
      const real = which("date");
      return run(BACKUP, ["--health"], baseEnv(root, { PATH: pathWith([], { date: `if [ "$2" = "-d" ]; then exec ${real} "$@"; fi\nexec ${real} -u -d "@${at}" "$2"` }), ...extra }));
    };

    it("runs after the first backup and then once a month, across New Year in UTC", () => {
      const root = newDir("monthly");
      // 2026-12-29 12:00: the nights are 30, 31 December, 1, 2 January. Due on the 30th (never run) and on 1 January.
      const run1 = nightly(root, "2026-12-29T12:00:00Z", 5);
      expect(run1.nights).toEqual(["2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02"]);
      expect(run1.checksAt, run1.result.stderr).toEqual(["2026-12-30", "2027-01-01"]);
    });

    it("is not due in a month that has a check already, one run by hand included, and the year counts", () => {
      const done = newDir("done");
      putStatus(done, "restore-check-ok", epoch("2026-10-01T09:00:00Z"), "ok by hand");
      expect(nightly(done, "2026-10-12T12:00:00Z", 4).checksAt).toEqual([]);
      // The same month of the year before is another month.
      const lastYear = newDir("last-year");
      putStatus(lastYear, "restore-check-ok", epoch("2025-10-13T09:00:00Z"), "ok");
      expect(nightly(lastYear, "2026-10-12T12:00:00Z", 4).checksAt).toEqual(["2026-10-13"]);
      // Off on the first of the month: the first night after it catches up.
      const off = newDir("off");
      putStatus(off, "restore-check-ok", epoch("2026-10-01T02:01:00Z"), "ok");
      expect(nightly(off, "2026-11-09T12:00:00Z", 4).checksAt).toEqual(["2026-11-10"]);
    });

    it("a failed check is repeated every night until one passes", () => {
      const root = newDir("retry");
      const { checksAt, result } = nightly(root, "2026-10-12T12:00:00Z", 6, { check: `[ "$n" -lt 3 ] && failed; ok` });
      expect(checksAt).toEqual(["2026-10-13", "2026-10-14", "2026-10-15"]);
      expect(result.stderr.match(/restore check exited 1/g)).toHaveLength(2);
    });

    it("runs when the backup was made but not copied (exit 3), and not after a failed backup", () => {
      const copied = nightly(newDir("uncopied"), "2026-10-12T12:00:00Z", 3, { backup: "exit 3" });
      expect(copied.checksAt).toEqual(["2026-10-13"]);
      const failing = nightly(newDir("failing"), "2026-10-12T12:00:00Z", 4, { backup: '[ "$n" -lt 3 ] && exit 1; exit 0' });
      expect(failing.nights).toEqual(["2026-10-13", "2026-10-14", "2026-10-15"]);
      expect(failing.checksAt).toEqual(["2026-10-15"]);
    });

    it("a check that is cut off is recorded as failed, and the loop goes on", () => {
      const root = newDir("killed");
      const { checksAt } = nightly(root, "2026-10-12T12:00:00Z", 4, { check: "kill -KILL $$" });
      expect(checksAt).toEqual(["2026-10-13", "2026-10-14", "2026-10-15"]);
      expect(statusOf(root, "restore-check")).toMatch(/^\d+ failed the restore check did not finish \(exit 137\)$/);
      expect(statusOf(root, "restore-check-ok")).toBeNull();
    });

    it("restore-check-since is written once, so a container restarted every week is still reported overdue", () => {
      const root = newDir("since");
      const first = epoch("2026-10-01T12:00:00Z");
      for (let week = 0; week <= 5; week++) {
        const at = first + week * 7 * DAY;
        // Restarted: the first sleep already ends it, so no night passes.
        nightly(root, new Date(at * 1000).toISOString(), 1);
        putStatus(root, "last-success", at, "meridian-x.sql.gz.enc");
        expect(statusOf(root, "started")).toBe(`${at} nightly mode`);
        expect(statusOf(root, "restore-check-since")).toBe(`${first} monthly restore checks`);
        expect(healthAt(root, at + 60).status, `week ${week}`).toBe(0);
      }
      // Day 40 is still inside the limit; after day 41's backup it is not, however recent the start.
      const day = (n: number) => first + n * DAY;
      putStatus(root, "last-success", day(40), "meridian-x.sql.gz.enc");
      expect(healthAt(root, day(40)).status).toBe(0);
      nightly(root, new Date(day(41) * 1000).toISOString(), 1);
      putStatus(root, "last-success", day(41), "meridian-x.sql.gz.enc");
      const overdue = healthAt(root, day(41));
      expect(overdue.status).toBe(1);
      expect(overdue.stdout).toContain("no restore check has succeeded for over 40 days");
      expect(healthAt(root, day(41), { BACKUP_RESTORE_CHECK_MAX_AGE_DAYS: "45" }).status).toBe(0);
    });

    it("a container started without BACKUP_COPY_CMD forgets that a copy failed, before the next backup (Phase 6 review, deploy-03)", () => {
      const root = newDir("offsite-removed");
      putStatus(root, "offsite", epoch("2026-10-12T02:00:00Z"), "failed 2 file(s) not copied; BACKUP_COPY_CMD failed");
      nightly(root, "2026-10-12T12:00:00Z", 1);
      expect(statusOf(root, "offsite")).toMatch(/^\d+ off /);
      // A state that is no failure is not rewritten.
      putStatus(root, "offsite", 5, "ok");
      nightly(root, "2026-10-12T13:00:00Z", 1);
      expect(statusOf(root, "offsite")).toBe("5 ok");
    });

    it("the healthcheck fails on a failed check, on one too long ago, and on a status it cannot read", () => {
      const now = epoch("2026-10-13T12:00:00Z");
      const root = newDir("health");
      putStatus(root, "last-success", now - 3600, "meridian-x.sql.gz.enc");
      putStatus(root, "restore-check-since", now - 200 * DAY, "monthly restore checks");
      putStatus(root, "restore-check-ok", now - 35 * DAY, "ok meridian-y.sql.gz.enc");
      putStatus(root, "restore-check", now - 35 * DAY, "ok meridian-y.sql.gz.enc");
      expect(healthAt(root, now).status).toBe(0);
      putStatus(root, "restore-check", now - DAY, "failed meridian-z.sql.gz.enc: it does not read back");
      const failed = healthAt(root, now);
      expect(failed.status).toBe(1);
      expect(failed.stdout).toContain("the last restore check failed: meridian-z.sql.gz.enc: it does not read back");
      // 41 days since the last that passed.
      putStatus(root, "restore-check", now - 41 * DAY, "ok meridian-y.sql.gz.enc");
      putStatus(root, "restore-check-ok", now - 41 * DAY, "ok meridian-y.sql.gz.enc");
      expect(healthAt(root, now).stdout).toContain("no restore check has succeeded for over 40 days");
      // Unreadable: not healthy.
      writeFileSync(path.join(root, "status", "restore-check-ok"), "garbage\n");
      expect(healthAt(root, now).status).toBe(1);
      putStatus(root, "restore-check-ok", now - DAY, "ok meridian-y.sql.gz.enc");
      writeFileSync(path.join(root, "status", "restore-check"), "");
      expect(healthAt(root, now).status).toBe(1);
    });

    it("status files of an earlier version are opened to the app when the container starts", () => {
      const root = newDir("modes");
      putStatus(root, "last-success", epoch("2026-10-12T02:00:00Z"), "meridian-x.sql.gz.enc");
      chmodSync(path.join(root, "status", "last-success"), 0o600);
      chmodSync(path.join(root, "status"), 0o700);
      nightly(root, "2026-10-12T12:00:00Z", 1);
      const mode = (p: string) => (statSync(p).mode & 0o777).toString(8);
      expect(mode(path.join(root, "status"))).toBe("755");
      expect(mode(root)).toBe("700");
      for (const name of files(path.join(root, "status"))) expect(mode(path.join(root, "status", name)), name).toBe("644");
    });

    it("the real scripts: a scheduled check restores the night's encrypted backup and records it, and a later failure keeps when it last worked", async () => {
      const root = newDir("real");
      const clock = fakeClock(root, "2026-10-12T12:00:00Z", 2);
      const result = run(BACKUP, ["--nightly"], baseEnv(root, { PATH: pathWith([], clock.fakes) }));
      expect(result.stdout, result.stderr).toContain("Restore check passed");
      const okLine = `${epoch("2026-10-13T02:00:00Z")} ok meridian-20261013T020000Z.sql.gz.enc`;
      expect(statusOf(root, "restore-check")).toContain(okLine);
      expect(statusOf(root, "restore-check-ok")).toBe(statusOf(root, "restore-check"));
      for (const name of ["restore-check", "restore-check-ok", "restore-check-since", "started", "last-success", "offsite"]) {
        expect((statSync(path.join(root, "status", name)).mode & 0o777).toString(8), name).toBe("644");
      }
      expect(run(RESTORE_CHECK, [], baseEnv(root, { BACKUP_PASSPHRASE: "wrong" })).status).toBe(1);
      expect(statusOf(root, "restore-check")).toMatch(/^\d+ failed /);
      expect(statusOf(root, "restore-check-ok")).toContain(okLine);
    });

    it("a check first drops copies killed checks left over a day ago, and no other database", async () => {
      const { root } = goodBackup();
      const prefix = `${source.databaseName}_rc_`;
      const stamp = (daysAgo: number) => new Date(Date.now() - daysAgo * DAY * 1000).toISOString().replace(/\D/g, "").slice(0, 14);
      const orphan = `${prefix}${stamp(2)}`;
      const keep = [`${prefix}${stamp(0.5)}`, `${prefix}${stamp(3)}1`, `${prefix}${stamp(3).slice(0, 13)}`, `${prefix}x${stamp(3)}`, `${prefix}20260101_copy`, `x${prefix}${stamp(3)}`, `${source.databaseName}_before_${stamp(3)}`, `${prefix.replaceAll("_", "x")}${stamp(3)}`];
      for (const name of [orphan, ...keep]) await admin.unsafe(`create database "${name}"`);
      try {
        const live = `${prefix}${stamp(4)}`; // Named like one, but the database the app uses.
        await admin.unsafe(`create database "${live}"`);
        const result = run(RESTORE_CHECK, [], baseEnv(root, { POSTGRES_DB: live }));
        expect(result.status, result.stdout + result.stderr).toBe(0);
        expect(result.stdout.match(/left behind by an earlier check/g)).toHaveLength(1);
        const left = (await admin<{ datname: string }[]>`select datname from pg_database`).map((r) => r.datname);
        expect(left).not.toContain(orphan);
        for (const name of [...keep, live]) expect(left, name).toContain(name);
      } finally {
        for (const name of [orphan, ...keep, `${prefix}${stamp(4)}`]) await admin.unsafe(`drop database if exists "${name}"`);
      }
    });
  });
});
