import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { account, balanceSnapshot, holdingSnapshot, investmentTxn, lot, price, transaction } from "@meridian/db";
import { seedRandomLedger, type RandomLedger } from "@meridian/db/testing";
import { seedTenYears, TEN_YEARS_FROM, TEN_YEARS_TODAY, type TenYears } from "@meridian/db/testing/ten-years";
import {
  addMonths,
  BUCKET_NAMES,
  monthEnd,
  NET_WORTH_BAND_NAMES,
  parseCsv,
  type AccountView,
  type BackupStatusView,
  type CashFlowReport,
  type IncomeSpendingReport,
  type NetWorthReport,
  type OfxCommitBody,
  type OfxImportResult,
  type OfxPreviewResponse,
  type PlanResponse,
  type SpendingReport,
  type SubscriptionsReport,
  type UndoImportResponse,
} from "@meridian/shared";
import { createTestApp, signInOwner, TEST_DATABASE_URL, type TestApp } from "./test/helpers.js";

/**
 * Phase 6 gate (docs/phase-6-plan.md §4), through the HTTP API:
 *
 *   1  on ten generated years the reports equal the plan page, cell by cell, and every report's CSV
 *      equals its page, cell by cell;
 *   2  the Sankey balances to the cent on that ledger, for every range and filter tried;
 *   3  an OFX file after a CSV of the same period adds nothing, for a bank and for a brokerage
 *      account, and an undo returns ledger, trades, lots, positions, prices and balance;
 *   4  a restore check run by the schedule passes on a real encrypted backup of the ten years and
 *      shows in Settings; a missed one shows as overdue, a failed one as failed;
 *   5  (opt-in) the built app meets Chromium's install criteria, and after every page was opened no
 *      financial data is in the browser's profile: `PLAYWRIGHT=<folder of the playwright package>`
 *      and a built `apps/web/dist`.
 *
 * The budgets (6) are in packages/db/bench and packages/retirement/bench; the results of all of it
 * are in docs/phase-6-gate.md.
 *
 * The expected figures are worked out here from other sources than the code under test: the plan's
 * cells for the reports, the report's JSON for its CSV (with this file's own formatting), the rows
 * before an import for its undo.
 */

const TODAY = TEN_YEARS_TODAY;
const FROM = TEN_YEARS_FROM;
const LAST_MONTH = TODAY.slice(0, 7);
const TO = monthEnd(LAST_MONTH);
const MONTHS = 120;

const sum = (list: Iterable<bigint>): bigint => [...list].reduce((a, b) => a + b, 0n);
/** Cents as a plain decimal, written without the app's formatter. */
const dec = (cents: string | null): string => {
  if (cents === null) return "";
  const n = BigInt(cents);
  const abs = (n < 0n ? -n : n).toString().padStart(3, "0");
  return `${n < 0n ? "-" : ""}${abs.slice(0, -2)}.${abs.slice(-2)}`;
};
const bp = (v: number | null): string => (v === null ? "" : dec(String(v)));

describe.skipIf(!TEST_DATABASE_URL)("Phase 6 gate: ten years", () => {
  let t: TestApp;
  let big: TenYears;
  let odd: RandomLedger;
  let now = new Date(`${TODAY}T18:00:00Z`);
  const backupRoot = mkdtempSync(path.join(tmpdir(), "meridian-polish-gate-"));
  const webDist = fileURLToPath(new URL("../../web/dist", import.meta.url));

  beforeAll(async () => {
    t = await createTestApp({ now: () => now, config: { backupStatusDir: path.join(backupRoot, "status"), ...(existsSync(webDist) ? { webDistDir: webDist } : {}) } });
    // The volume of the bench, and with it every odd kind of row over the same ten years: goals
    // with a linked account, hidden categories, split lines without one, an off-budget account
    // with and without the investment income category, rows without a payee, reversals.
    big = await seedTenYears(t.db.db);
    odd = await seedRandomLedger(t.db.db, { seed: 6, from: FROM, to: TODAY, rows: 4000 });
    await t.db.client.unsafe("vacuum analyze");
    await signInOwner(t);
  }, 180_000);
  afterAll(async () => {
    await t?.cleanup();
    rmSync(backupRoot, { recursive: true, force: true });
  });

  const get = async <T>(url: string): Promise<T> => {
    const res = await t.call({ method: "GET", url });
    expect(res.statusCode, `${url}: ${res.body.slice(0, 300)}`).toBe(200);
    return res.json() as T;
  };
  const range = (from: string = FROM, to: string = TO): string => `from=${from}&to=${to}&today=${TODAY}`;
  const plans = async (): Promise<PlanResponse[]> => {
    const out: PlanResponse[] = [];
    for (let i = 0; i < MONTHS; i += 24) out.push(await get<PlanResponse>(`/api/plan?from=${addMonths(FROM.slice(0, 7), i)}&to=${addMonths(FROM.slice(0, 7), i + 23)}&today=${TODAY}`));
    return out;
  };

  it("1. the reports equal the plan page: every category, bucket and month, and what is uncategorized", async () => {
    const pages = await plans();
    const summary = pages.flatMap((p) => p.summary);
    expect(summary).toHaveLength(MONTHS);
    const cells = new Map<string, bigint[]>();
    for (const [i, page] of pages.entries())
      for (const row of page.rows) if (row.kind === "category") cells.set(row.categoryId, [...(cells.get(row.categoryId) ?? Array.from({ length: i * 24 }, () => 0n)), ...row.cells.map((c) => BigInt(c.actualCents))]);

    const income = await get<IncomeSpendingReport>(`/api/reports/income-spending?${range()}`);
    expect(income.months.map((m) => [m.month, m.incomeCents, m.billsCents, m.spendingCents, m.goalsCents, m.uncategorized.count, m.uncategorized.cents])).toEqual(
      summary.map((s) => [s.month, s.actual.income, s.actual.bills, s.actual.spending, s.actual.savings, s.uncategorized.count, s.uncategorized.cents]),
    );
    const spending = await get<SpendingReport>(`/api/reports/spending?${range()}&buckets=bills,spending,savings`);
    const flow = await get<CashFlowReport>(`/api/reports/cash-flow?${range()}`);
    const reported = new Map(spending.rows.map((r) => [r.id!, r]));
    const flowing = new Map(flow.categories.map((c) => [c.categoryId, c]));
    let compared = 0;
    for (const page of pages[0]!.rows.concat(...pages.slice(1).map((p) => p.rows)))
      if (page.kind === "category") {
        const months = cells.get(page.categoryId)!;
        expect(months).toHaveLength(MONTHS);
        // Σ over the grid's months is the Sankey's amount; a category without any is in neither report.
        expect([page.name, flowing.get(page.categoryId)?.cents ?? "0"]).toEqual([page.name, sum(months).toString()]);
        if (page.bucket === "income") continue;
        expect([page.name, reported.get(page.categoryId)?.monthCents ?? months.map(() => "0")]).toEqual([page.name, months.map(String)]);
        compared++;
      }
    // 96 categories of the volume and 21 of the odd rows are not income; each is on all five pages.
    expect(compared).toBe((26 + 5 + 65 + 3 + 2 + 16) * pages.length);
    // The odd kinds are really there.
    expect(spending.rows.some((r) => r.hidden && r.amountCents !== "0")).toBe(true);
    expect(spending.rows.filter((r) => r.goalId !== null && r.amountCents !== "0")).toHaveLength(2);
    expect(spending.uncategorized.count).toBeGreaterThan(500);
  }, 120_000);

  /** The table a report's CSV must be, worked out from its JSON. */
  const tables = {
    spending: (r: SpendingReport): string[][] => {
      const byCategory = r.groupBy === "category";
      const cmp = (x: SpendingReport["total"] | SpendingReport["rows"][number]) => [dec(x.previousCents), dec(x.changeCents), bp(x.changeBp), dec(x.yearAgoCents), dec(x.yearAgoChangeCents), bp(x.yearAgoChangeBp)];
      const { previous: p, yearAgo: y } = r.meta.windows;
      const own = byCategory ? ["", "", ""] : [];
      return [
        [byCategory ? "Category" : "Payee", ...(byCategory ? ["Bucket", "Group", "Hidden"] : []), "Amount", "Share %", "Transactions", `Before (${p.from} to ${p.to})`, "Change", "Change %", `Year ago (${y.from} to ${y.to})`, "Change on year", "Change on year %", ...r.months],
        ...r.rows.map((x) => [x.name, ...(byCategory ? [BUCKET_NAMES[x.bucket!], x.groupName ?? "", x.hidden ? "yes" : "no"] : []), dec(x.amountCents), bp(x.shareBp), String(x.count), ...cmp(x), ...x.monthCents.map(dec)]),
        ["Total", ...own, dec(r.total.amountCents), "", String(r.total.count), ...cmp(r.total), ...r.total.monthCents.map(dec)],
        ["Uncategorized (not in the total)", ...own, dec((-BigInt(r.uncategorized.cents)).toString()), "", String(r.uncategorized.count), "", "", "", "", "", "", ...r.months.map(() => "")],
      ];
    },
    "income-spending": (r: IncomeSpendingReport): string[][] => {
      const row = (x: IncomeSpendingReport["total"]) => [x.incomeCents, x.billsCents, x.spendingCents, x.spentCents, x.keptCents].map(dec).concat(bp(x.rateBp), dec(x.goalsCents), String(x.uncategorized.count), dec(x.uncategorized.cents));
      return [
        ["Month", "Partial month", "Income", "Bills", "Spending", "Spent", "Kept", "Savings rate %", "Of it to goals", "Uncategorized transactions", "Uncategorized (money in is positive)"],
        ...r.months.map((m) => [m.month, m.partial ? "yes" : "no", ...row(m)]),
        ["Total", "", ...row(r.total)],
      ];
    },
    "cash-flow": (r: CashFlowReport): string[][] => [
      ["Bucket", "Category", "Hidden", "Amount"],
      ...r.categories.map((c) => [BUCKET_NAMES[c.bucket], c.name, c.hidden ? "yes" : "no", dec(c.cents)]),
      ...(r.uncategorized.count > 0 ? [["Uncategorized", "Uncategorized, money out", "", dec(r.uncategorized.outflowCents)], ["Uncategorized", "Uncategorized, money in", "", dec(r.uncategorized.inflowCents)]] : []),
      ["Balance", BigInt(r.leftOverCents) < 0n ? "From balances" : "Left over", "", dec(r.leftOverCents.replace("-", ""))],
    ],
    "net-worth": (r: NetWorthReport): string[][] => [
      ["Date", ...Object.values(NET_WORTH_BAND_NAMES), "Net worth", "Accounts that start", "Accounts that end"],
      ...r.points.map((p) => [p.date, ...p.bands.map((b) => dec(b.cents)), dec(p.netWorthCents), p.startedAccounts.map((a) => a.name).join("; "), p.endedAccounts.map((a) => a.name).join("; ")]),
    ],
    subscriptions: (r: SubscriptionsReport): string[][] => [
      ["Subscription", "Payee", "Category", "Account", "Status", "Cadence", "Cost a year now", "Paid", "Charges", ...r.years.map((y) => `Paid in ${y.year}${y.partial ? " (part)" : ""}`), "First charge", "First amount", "Last charge", "Last amount", "Price change"],
      ...r.rows.map((x) => [x.name, x.payeeName, x.categoryName ?? "", x.accountName ?? "", x.status, x.cadence.replace("_", " "), dec(x.yearlyCents), dec(x.paidCents), String(x.count), ...x.yearCents.map(dec), x.firstCharge?.date ?? "", dec(x.firstCharge?.cents ?? null), x.lastCharge?.date ?? "", dec(x.lastCharge?.cents ?? null), dec(x.priceChangeCents)]),
      ["Total", "", "", "", "", "", dec(r.runRate.yearlyCents), dec(r.paidCents), String(r.rows.reduce((n, x) => n + x.count, 0)), ...r.years.map((y) => dec(y.cents)), "", "", "", "", ""],
    ],
  };

  it("1. every report's CSV equals its page, cell by cell, over ten years and twelve months, unfiltered and filtered", async () => {
    const filters = ["", `&accountIds=${[big.accountIds[1]!, odd.accountIds[1]!].join(",")}`, `&tagIds=${[big.tagIds[0]!, odd.tagIds[0]!].join(",")}`];
    let cells = 0;
    for (const span of [range(), range(`${addMonths(LAST_MONTH, -11)}-01`)])
      for (const filter of filters)
        for (const [name, extra] of [["spending", ""], ["spending", "&groupBy=payee&buckets=bills,spending,savings"], ["income-spending", ""], ["cash-flow", ""], ["net-worth", ""], ["subscriptions", ""]] as const) {
          const q = `${span}${filter}${extra}`;
          const page = await get<never>(`/api/reports/${name}?${q}`);
          const file = await t.call({ method: "GET", url: `/api/reports/${name}.csv?${q}` });
          expect(file.statusCode).toBe(200);
          const rows = parseCsv(file.body);
          expect(rows, `${name} ${q}`).toEqual(tables[name](page));
          expect(rows.length).toBeGreaterThan(name === "net-worth" ? 12 : 1);
          cells += rows.reduce((n, r) => n + r.length, 0);
        }
    expect(cells).toBeGreaterThan(50_000);
  }, 180_000);

  it("2. the Sankey balances to the cent: ten years, each year, each month, and under filters", async () => {
    const months = Array.from({ length: MONTHS }, (_, i) => addMonths(FROM.slice(0, 7), i));
    const spans = [range(), ...Array.from({ length: 10 }, (_, i) => range(`${2017 + i}-01-01`, `${2017 + i}-12-31`)), ...months.map((m) => range(`${m}-01`, monthEnd(m)))];
    const queries = [...spans, ...spans.slice(0, 11).flatMap((s) => [`${s}&accountIds=${odd.accountIds[0]!},${big.checkingId}`, `${s}&tagIds=${odd.tagIds[1]!}`])];
    const kinds = new Set<string>();
    for (const q of queries) {
      const r = await get<CashFlowReport>(`/api/reports/cash-flow?${q}`);
      const node = new Map(r.nodes.map((n) => [n.id, n]));
      const flow = (side: "source" | "target", id: string) => sum(r.links.filter((l) => l[side] === id).map((l) => BigInt(l.cents)));
      const hub = r.nodes.find((n) => n.kind === "hub")!;
      expect([flow("target", hub.id), flow("source", hub.id)], q).toEqual([BigInt(r.throughCents), BigInt(r.throughCents)]);
      for (const n of r.nodes) {
        kinds.add(n.kind);
        const [into, outOf] = [flow("target", n.id), flow("source", n.id)];
        expect(BigInt(n.cents), `${q} ${n.label}`).toBeGreaterThan(0n);
        // What enters a node leaves it, but at the two ends of the picture.
        expect([into === 0n ? outOf : into, outOf === 0n ? into : outOf], `${q} ${n.label}`).toEqual([BigInt(n.cents), BigInt(n.cents)]);
      }
      for (const l of r.links) expect([node.has(l.source), node.has(l.target)]).toEqual([true, true]);
      // The money is the ledger's: income less the three buckets, with what has no category.
      const of = (b: string) => sum(r.categories.filter((c) => c.bucket === b).map((c) => BigInt(c.cents)));
      expect(of("income") - of("bills") - of("savings") - of("spending") + BigInt(r.uncategorized.cents), q).toBe(BigInt(r.leftOverCents));
    }
    // Every kind of node was drawn at least once.
    expect([...kinds].sort()).toEqual(["bucket", "category", "from_balances", "from_savings", "hub", "income_reversals", "left_over", "other", "refunds", "uncategorized"]);
  }, 180_000);

  describe("4. the scheduled restore check", () => {
    const deploy = (name: string) => fileURLToPath(new URL(`../../../deploy/${name}`, import.meta.url));
    const haveTools = ["pg_dump", "psql", "openssl", "gzip"].every((tool) => spawnSync("sh", ["-c", `command -v ${tool}`]).status === 0);
    const epoch = (iso: string) => Date.parse(iso) / 1000;
    const status = () => get<BackupStatusView>("/api/system/backups");
    const run = (script: string, args: string[], clock: string, extra: Record<string, string> = {}) => {
      // The scripts' `date` and `sleep` follow a simulated clock; the second sleep ends the loop.
      const bin = path.join(backupRoot, "bin");
      mkdirSync(bin, { recursive: true });
      const at = path.join(backupRoot, "clock");
      const wakes = path.join(backupRoot, "wakes");
      writeFileSync(at, `${epoch(clock)}\n`);
      writeFileSync(wakes, "");
      const real = spawnSync("sh", ["-c", "command -v date"], { encoding: "utf8" }).stdout.trim();
      writeFileSync(path.join(bin, "date"), `#!/bin/sh\nif [ "$2" = "-d" ]; then exec ${real} "$@"; fi\nexec ${real} -u -d "@$(cat "${at}")" "$2"\n`);
      writeFileSync(path.join(bin, "sleep"), `#!/bin/sh\necho $(($(cat "${at}") + $1)) > "${at}.new"; mv "${at}.new" "${at}"; echo x >> "${wakes}"\n[ "$(grep -c . "${wakes}")" -ge 2 ] && kill -TERM $PPID; exit 0\n`);
      for (const f of ["date", "sleep"]) chmodSync(path.join(bin, f), 0o755);
      const url = new URL(TEST_DATABASE_URL!);
      return spawnSync("sh", [deploy(script), ...args], {
        encoding: "utf8",
        timeout: 170_000,
        input: "",
        env: {
          PATH: `${bin}:${process.env["PATH"] ?? ""}`,
          HOME: backupRoot,
          BACKUP_ROOT: backupRoot,
          BACKUP_PASSPHRASE: "correct horse battery staple",
          POSTGRES_USER: decodeURIComponent(url.username),
          POSTGRES_PASSWORD: decodeURIComponent(url.password),
          POSTGRES_DB: t.db.databaseName,
          PGHOST: url.hostname,
          PGPORT: url.port || "5432",
          MERIDIAN_ENV_FILE: path.join(backupRoot, "no-such.env"),
          RESTORE_CHECK_PREFIX: `${t.db.databaseName}_rc_`,
          ...extra,
        },
      });
    };

    it.skipIf(!haveTools)("passes on the night's encrypted backup and shows in Settings; a failed one shows as failed, a missed one as overdue", async () => {
      // Noon of the 14th: the loop wakes at 02:00 on the 15th, makes the backup and, as none was ever checked, checks it.
      const night = run("backup.sh", ["--nightly"], "2026-12-14T12:00:00Z");
      expect(night.stdout, night.stderr).toContain("Restore check passed");
      const [name, ...others] = readdirSync(path.join(backupRoot, "daily"));
      expect([name, others]).toEqual(["meridian-20261215T020000Z.sql.gz.enc", []]);
      const bytes = readFileSync(path.join(backupRoot, "daily", name!));
      // Really encrypted: OpenSSL's salted header, and no word of the dump in it.
      expect(bytes.subarray(0, 8).toString("latin1")).toBe("Salted__");
      expect(bytes.length).toBeGreaterThan(1_000_000);
      expect(bytes.includes("PostgreSQL database dump")).toBe(false);
      // No copy of the household's data is left on the server.
      expect(await t.db.client`select datname from pg_database where datname like ${`${t.db.databaseName}_%`}`).toHaveLength(0);
      const passed = await status();
      expect(passed).toMatchObject({ configured: true, state: "ok", problems: [], lastRestoreOk: "2026-12-15T02:00:00.000Z", restoreCheck: { ok: true, at: "2026-12-15T02:00:00.000Z" } });

      // A check with the wrong passphrase fails, says so, and does not forget when it last worked.
      expect(run("restore-check.sh", [], "2026-12-15T12:00:00Z", { BACKUP_PASSPHRASE: "wrong" }).status).toBe(1);
      expect(await status()).toMatchObject({ state: "failed", lastRestoreOk: "2026-12-15T02:00:00.000Z", restoreCheck: { ok: false } });
      expect(run("restore-check.sh", [], "2026-12-15T13:00:00Z").status).toBe(0);
      expect(await status()).toMatchObject({ state: "ok", lastRestoreOk: "2026-12-15T13:00:00.000Z" });

      // Backups go on, checks do not: fine for 40 days from the last that passed, overdue after.
      const seen: string[] = [];
      for (const day of ["2027-01-24T12:00:00Z", "2027-01-24T14:00:00Z"]) {
        now = new Date(day);
        writeFileSync(path.join(backupRoot, "status", "last-success"), `${epoch(day) - 3600} meridian-x.sql.gz.enc\n`);
        // The session of the test is judged by the sign-in clock, which does not move.
        const view = await status();
        seen.push(view.configured ? view.state : "not configured");
        if (view.configured && view.state === "overdue") expect(view.problems).toEqual(["No restore check has passed for over 40 days."]);
      }
      now = new Date(`${TODAY}T18:00:00Z`);
      expect(seen).toEqual(["ok", "overdue"]);
    }, 300_000);
  });

  const playwright = process.env["PLAYWRIGHT"];
  it.skipIf(!playwright || !existsSync(path.join(webDist, "index.html")))("5. Chromium would install the built app, and its profile holds nothing of the ledger after every page was opened", async () => {
    const { chromium } = ((await import(pathToFileURL(path.join(playwright!, "index.js")).href)) as { default: { chromium: ChromiumLike } }).default;
    now = new Date(); // The pages send the browser's day, which the API compares with its own.
    await t.app.listen({ host: "127.0.0.1", port: 0 });
    const origin = `http://localhost:${(t.app.server.address() as AddressInfo).port}`;
    const profile = mkdtempSync(path.join(tmpdir(), "meridian-gate-chromium-"));
    try {
      const context = await chromium.launchPersistentContext(profile, { viewport: { width: 1280, height: 900 } });
      await context.addCookies(Object.entries(t.cookies).map(([name, value]) => ({ name, value, url: origin })));
      const page = await context.newPage();
      await page.goto(`${origin}/dashboard`);
      await page.waitForSelector(".dash-grid");
      await page.evaluate("navigator.serviceWorker.ready.then(() => true)");
      await page.reload(); // From here on the service worker serves the shell.
      await page.waitForSelector(".dash-grid");
      const cdp = await context.newCDPSession(page);
      expect((await cdp.send("Page.getAppManifest"))["errors"]).toEqual([]);
      expect((await cdp.send("Page.getInstallabilityErrors"))["installabilityErrors"]).toEqual([]);

      const paths = ["dashboard", "plan", "transactions", "accounts", "investments", "investments/holdings", "retirement", "goals", "recurring", "subscriptions", "cashflow", "reports", "reports/income", "reports/cash-flow", "reports/net-worth", "reports/subscriptions", "alerts", "rules", "payees", "connections", "import", "settings"];
      let apiCalls = 0;
      page.on("response", (r) => {
        if (new URL(r.url()).pathname.startsWith("/api/")) apiCalls++;
      });
      let shown = "";
      for (const p of paths) {
        await page.goto(`${origin}/${p}`);
        await page.waitForLoadState("networkidle");
        shown += await page.innerText("body");
      }
      expect(apiCalls).toBeGreaterThan(paths.length);
      // The ledger was on the screen.
      for (const word of ["B Checking", "B Payee", "R Brokerage"]) expect(shown).toContain(word);
      const kept = (await page.evaluate(`(async () => {
        const urls = [];
        for (const k of await caches.keys()) for (const r of await (await caches.open(k)).keys()) urls.push(new URL(r.url).pathname);
        return { urls, databases: (await indexedDB.databases()).map((d) => d.name), local: { ...localStorage }, session: { ...sessionStorage }, controlled: navigator.serviceWorker.controller !== null };
      })()`)) as { urls: string[]; databases: string[]; local: Record<string, string>; session: Record<string, string>; controlled: boolean };
      expect(kept.controlled).toBe(true);
      expect(kept.urls).toContain("/index.html");
      expect(kept.urls.filter((u) => u.startsWith("/api"))).toEqual([]);
      expect(kept.databases).toEqual([]);
      expect(JSON.stringify([kept.local, kept.session])).not.toMatch(/B (Checking|Payee|spending)|R Brokerage|\d{4,}/);
      await context.close();

      // And on disk: every file of the profile, HTTP cache included.
      const files = readdirSync(profile, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => path.join(f.parentPath, f.name));
      const holding = (needle: string) => files.filter((f) => readFileSync(f).includes(needle)).map((f) => path.relative(profile, f));
      // The search finds what is cached: the app's own files.
      expect(holding("/assets/").length).toBeGreaterThan(0);
      for (const needle of [`${origin}/api/`, "B Checking", "B Payee", "R Brokerage"]) expect(holding(needle), needle).toEqual([]);
    } finally {
      now = new Date(`${TODAY}T18:00:00Z`);
      rmSync(profile, { recursive: true, force: true });
    }
  }, 180_000);
});

/** The little of Playwright's API the browser check uses; the package is no dependency of the app. */
interface ChromiumLike {
  launchPersistentContext(dir: string, options: object): Promise<{
    addCookies(cookies: Array<{ name: string; value: string; url: string }>): Promise<void>;
    newPage(): Promise<PageLike>;
    newCDPSession(page: PageLike): Promise<{ send(method: string): Promise<Record<string, unknown>> }>;
    close(): Promise<void>;
  }>;
}
interface PageLike {
  goto(url: string): Promise<unknown>;
  reload(): Promise<unknown>;
  waitForSelector(selector: string): Promise<unknown>;
  waitForLoadState(state: "networkidle"): Promise<void>;
  evaluate(script: string): Promise<unknown>;
  innerText(selector: string): Promise<string>;
  on(event: "response", handler: (r: { url(): string }) => void): void;
}

describe.skipIf(!TEST_DATABASE_URL)("Phase 6 gate: an OFX file after a CSV of the same period", () => {
  let t: TestApp;
  const day = "2026-10-20";
  const fixture = (name: string): string => readFileSync(new URL(`../../../packages/shared/src/__fixtures__/ofx/${name}`, import.meta.url), "latin1");
  const b64 = (text: string): string => Buffer.from(text, "latin1").toString("base64");
  beforeAll(async () => {
    t = await createTestApp({ now: () => new Date(`${day}T18:00:00Z`) });
    await signInOwner(t);
  });
  afterAll(async () => {
    await t?.cleanup();
  });

  const post = async <T>(url: string, payload: Record<string, unknown>): Promise<T> => {
    const res = await t.call({ method: "POST", url, payload });
    expect(res.statusCode, `${url}: ${res.body.slice(0, 300)}`).toBe(200);
    return res.json() as T;
  };
  const newAccount = async (name: string, type: AccountView["type"]) => (await post<AccountView>("/api/accounts", { name, type })).id;
  const commit = (payload: OfxCommitBody) => post<OfxImportResult>("/api/import/ofx/commit", { today: day, ...payload });
  const undo = (id: string) => post<UndoImportResponse>(`/api/import/${id}/undo`, {});

  /** Everything an import can change about an account, but row ids of the tables that are rebuilt and times. */
  const state = async (id: string) => {
    const strip = (rows: Array<Record<string, unknown>>, ...without: string[]) => rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !["createdAt", "updatedAt", "rebuiltAt", ...without].includes(k)))).sort((a, b) => (key(a) < key(b) ? -1 : 1));
    const key = (r: Record<string, unknown>) => JSON.stringify(r, (_k, v: unknown) => (typeof v === "bigint" ? String(v) : v));
    const db = t.db.db;
    return {
      ledger: strip(await db.select().from(transaction).where(eq(transaction.accountId, id))),
      trades: strip(await db.select().from(investmentTxn).where(eq(investmentTxn.accountId, id))),
      lots: strip(await db.select().from(lot).where(eq(lot.accountId, id)), "id"),
      positions: strip(await db.select().from(holdingSnapshot).where(eq(holdingSnapshot.accountId, id)), "id"),
      balances: strip(await db.select().from(balanceSnapshot).where(eq(balanceSnapshot.accountId, id)), "id"),
      prices: strip(await db.select().from(price).orderBy(asc(price.date)), "id"),
      account: strip(await db.select().from(account).where(eq(account.id, id))),
    };
  };
  const importCsv = async (accountId: string, csvText: string) => {
    const { suggestedMapping, mapping } = await post<{ suggestedMapping?: unknown; mapping?: unknown }>("/api/import/csv/preview", { csvText, accountId });
    return post<{ importLogId: string; created: number }>("/api/import/csv/commit", { csvText, accountId, mapping: mapping ?? suggestedMapping });
  };

  it("3. a bank account: nothing new, nothing changed, and undo takes back what a longer file added", async () => {
    const id = await newAccount("Gate checking", "checking");
    // The bank's own CSV of the same fortnight: other words, and the third row a day later.
    expect(await importCsv(id, ["Date,Description,Amount", "10/01/2026,KING SOOPERS #0123 DENVER CO,-45.32", "10/03/2026,CHECK 1234 RENT SHARE,-277.57", "10/06/2026,AT&T PAYROLL & CO,1500.00", "10/06/2026,CORNER CAFE,-12.50"].join("\n"))).toMatchObject({ created: 4 });
    const rows = async () => (await state(id)).ledger.map((r) => [r["date"], r["amountCents"], r["rawDescription"]]);
    const before = await state(id);
    const listed = await rows();

    const file = b64(fixture("bank-sgml.ofx"));
    const seen = await post<OfxPreviewResponse>("/api/import/ofx/preview", { fileBase64: file, statementIndex: 0, accountId: id, today: day });
    expect(seen.statements[0]!.bank).toMatchObject({ totalRows: 4, duplicateCount: 3, suspectCount: 1 });
    const same = await commit({ fileBase64: file, statementIndex: 0, accountId: id, setBalance: true });
    expect(same.bank).toMatchObject({ created: 0, duplicates: 3, suspects: 1, balanceWritten: true });
    expect(await rows()).toEqual(listed);
    // 1,234.56 on 15 October, the file's ledger balance.
    expect((await state(id)).account[0]).toMatchObject({ balanceCents: 123456n, balanceDate: "2026-10-15" });

    // A longer download: the four again and one more.
    const longer = b64(fixture("bank-sgml.ofx").replace(/<\/BANKTRANLIST>/, "<STMTTRN>\r\n<TRNTYPE>DEBIT\r\n<DTPOSTED>20261014\r\n<TRNAMT>-8.00\r\n<FITID>F5\r\n<NAME>PARKING\r\n</STMTTRN>\r\n</BANKTRANLIST>"));
    const between = await state(id);
    const more = await commit({ fileBase64: longer, statementIndex: 0, accountId: id });
    expect(more.bank).toMatchObject({ created: 1, duplicates: 4 });
    expect(await rows()).toHaveLength(5);
    expect(await undo(more.importLogId)).toMatchObject({ removed: 1 });
    expect(await state(id)).toEqual(between);
    await undo(same.importLogId);
    expect(await state(id)).toEqual(before);
  });

  it("3. a brokerage account: no trade twice, and undo returns ledger, trades, lots, positions, prices and balance", async () => {
    const id = await newAccount("Gate brokerage", "brokerage");
    // The 14 trades of investment.ofx as a broker's CSV writes them (the reinvested dividend in one row).
    const csv = [
      "Date,Action,Symbol,CUSIP,Security Name,Quantity,Price,Fee,Amount",
      "2026-09-02,ELECTRONIC FUNDS TRANSFER RECEIVED,,,,,,,6000.00",
      "2026-09-03,YOU BOUGHT,VTI,922908769,Vanguard Total Stock Market ETF,100,50.00,25.00,-5025.00",
      "2026-09-15,REINVESTMENT,VTI,922908769,Vanguard Total Stock Market ETF,2,10.00,,-20.00",
      "2026-09-20,STOCK SPLIT 2 FOR 1,VTI,922908769,Vanguard Total Stock Market ETF,92,,,",
      "2026-09-20,YOU SOLD,VTI,922908769,Vanguard Total Stock Market ETF,10,60.00,1.00,599.00",
      "2026-09-25,DIVIDEND RECEIVED,VTI,922908769,Vanguard Total Stock Market ETF,,,,12.34",
      "2026-09-26,DIVIDEND REVERSAL,VTI,922908769,Vanguard Total Stock Market ETF,,,,-1.00",
      "2026-09-28,YOU BOUGHT,,921937835,Example Corp 4.5% Note,1000,,,-995.00",
      "2026-09-29,TRANSFER OF ASSETS SHARES RECEIVED,VTI,922908769,Vanguard Total Stock Market ETF,5,,,",
      "2026-09-30,FEE CHARGED,VTI,922908769,Vanguard Total Stock Market ETF,,,,-7.00",
      "2026-09-30,INTEREST EARNED,,,,,,,0.42",
      "2026-09-30,SERVICE FEE,,,,,,,-2.00",
      "2026-10-05,EFT OUT TO BANK,,,,,,,-100.00",
    ].join("\n");
    const column = (name: string) => ({ column: name });
    const mapping = { date: { column: "Date", format: "YYYY-MM-DD" }, action: column("Action"), symbol: column("Symbol"), cusip: column("CUSIP"), name: column("Security Name"), quantity: column("Quantity"), price: column("Price"), amount: column("Amount"), fee: { columns: ["Fee"] }, reinvestRows: "combined" };
    const trades = await post<{ created: number; importLogId: string }>("/api/import/trades/commit", { csvText: csv, accountId: id, mapping, today: day });
    expect(trades).toMatchObject({ created: 14 });
    // Positions of the same day by CSV, a little different, so that a wrong undo would show.
    const positions = "Symbol,Description,Quantity,Last Price,Current Value\nVTI,Vanguard Total Stock Market ETF,190,30.00,\"$5,700.00\"\nCash,Cash,,,\"$380.00\"";
    const { mapping: guessed } = await post<{ mapping: unknown }>("/api/import/positions/preview", { csvText: positions, accountId: id, asOfDate: "2026-10-13" });
    await post("/api/import/positions/commit", { csvText: positions, accountId: id, asOfDate: "2026-10-13", mapping: guessed, today: day });
    const before = await state(id);
    expect(before.lots.length).toBeGreaterThan(0);
    expect(before.positions).toHaveLength(2);

    const file = b64(fixture("investment.ofx"));
    const seen = (await post<OfxPreviewResponse>("/api/import/ofx/preview", { fileBase64: file, statementIndex: 0, accountId: id, today: day })).statements[0]!.investment!;
    expect(seen).toMatchObject({ totalTrades: 14, duplicateCount: 14 });
    // The trades alone: not a row is added, and nothing about the account changes.
    const none = await commit({ fileBase64: file, statementIndex: 0, accountId: id, importPositions: false });
    expect(none.trades).toMatchObject({ created: 0, alreadyThere: 14 });
    expect(await state(id)).toEqual(before);

    // With its positions: they replace the day's; undo puts back the ones before.
    const all = await commit({ fileBase64: file, statementIndex: 0, accountId: id });
    expect(all).toMatchObject({ trades: { created: 0, alreadyThere: 14 }, positions: { totalValueCents: "710576" } });
    const changed = await state(id);
    expect(changed.trades).toEqual(before.trades);
    expect(changed.lots).toEqual(before.lots);
    expect(changed.positions).not.toEqual(before.positions);
    expect(await undo(all.importLogId)).toMatchObject({ positionsRestored: true, balanceRestored: true });
    expect(await state(id)).toEqual(before);
  });

  it("3. undo of a statement that added trades, over an account with a history of its own", async () => {
    const id = await newAccount("Gate history", "brokerage");
    const csv = "Date,Action,Symbol,Quantity,Price,Fee,Amount\n2026-08-03,YOU BOUGHT,VTI,40,45.00,,-1800.00\n2026-09-03,YOU BOUGHT,VTI,100,50.00,25.00,-5025.00";
    const { mapping } = await post<{ mapping: unknown }>("/api/import/trades/preview", { csvText: csv, accountId: id });
    expect(await post("/api/import/trades/commit", { csvText: csv, accountId: id, mapping, today: day })).toMatchObject({ created: 2 });
    const before = await state(id);
    const all = await commit({ fileBase64: b64(fixture("investment.ofx")), statementIndex: 0, accountId: id });
    expect(all.trades).toMatchObject({ created: 13, alreadyThere: 1, ledgerCreated: 2 });
    const after = await state(id);
    // The sale of 10 on 20 September and the split change the August lot too.
    expect(after.lots).not.toEqual(before.lots);
    expect(after.ledger).toHaveLength(2);
    expect(await undo(all.importLogId)).toMatchObject({ removed: 15, positionsRestored: true });
    expect(await state(id)).toEqual(before);
  });
});
