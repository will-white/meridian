# Phase 6 build plan: Polish

Source of truth: the design spec linked from `CLAUDE.md`. Scope (spec, "Build phases", item 6): full reports and Sankey, OFX import, PWA install, restore-test automation, performance tuning of the grid and simulations. The spec gives this phase no gate; §4 proposes one.

Design: `docs/design/phase-6/polish.md`, amended by the lead. Precedence: the spec, this document, the design. Built after the Phase 5 gate. The working rules are in `docs/completion-plan.md`.

## 1. Binding decisions

1. **Decisions P1 to P6 of the design are accepted.**
2. **One definition of "actual".** Reports call `loadCategoryActuals`, `loadGoalNets` and `loadUncategorized` with a filter; an unfiltered whole month equals the plan page, and a test asserts it on random ledgers.
3. **A split line without a category counts as uncategorized** (S3, a real defect: that money vanishes from the plan today). All four copies of the predicate change together, as one function in `planScope.ts`: `plan.ts`, two in `transactions.ts`, and `retirementBaseline.ts`.
4. **Closed accounts** count in past net worth up to their last snapshot or transaction, in the report and in the dashboard's year-ago figure. Audit fix a6-text-rules-accounts-07 and its tests stay.
5. **OFX rows use `source = "csv"` with ids `ofx:` and `ofx0:`.** An investment transaction may say `ofx`. The parser has no dependency.
6. **The restore check's clock** is its last success or `restore-check-since`, written once. Never `started`, which every container start rewrites.
7. **Backup status is a read-only mount of `backups/status` only.** The web container never sees a backup file.
8. **No cached financial data**: `Cache-Control: no-store` on every `/api` response from one hook, no runtime caching, no persisted queries.
9. **Built from the sweep:** S1 to S4 and S7. **Left out, with the reason in the design:** S5, S6, S8 to S13, S15, S17. S10 is out, not "if time allows".
10. **Contracts in their own files**: `packages/shared/src/reportsApi.ts`, `ofxApi.ts`, `systemApi.ts`, so that three lanes do not edit `api.ts`. (The design names `api.ts`.)
11. **No tuning without a measurement.** Columns of the grid are virtualized only if the scroll budget fails; the simulation is touched only if the idle bench misses its budget.
12. **One migration**, in R0: `split_transaction_idx`, `split_category_idx`, `transaction_tag_tag_idx`. The new import kind has no database CHECK.

## 2. Lanes

### Step R0, by the reports lane, before the others edit an existing file

One small commit, pushed first: the migration; empty `reportsApi.ts`, `ofxApi.ts`, `systemApi.ts`, `reports.ts`, `csvWrite.ts` and `ofx.ts` exported from `packages/shared/src/index.ts`; `UuidList` in `wire.ts`; `routes/reports.ts` and `routes/system.ts` registered in `apps/api/src/app.ts`; `/reports` in `App.tsx` and `navigation.ts` ("Import CSV" becomes "Import"); `reports.ts` exported from the services index. The other two lanes start with new files only (the parser; scripts and icons) and need R0 for the rest.

### Lane R: reports and ledger correctness

Owns `packages/shared/src/reports.ts`, `reportsApi.ts`, `csvWrite.ts`, `wire.ts`, `api.ts`, `index.ts`; `packages/db/src/schema/**` except `sources.ts`, `packages/db/drizzle/**`; services `reports.ts`, `plan.ts`, `planScope.ts`, `transactions.ts`, `retirementBaseline.ts`; `apps/api/src/routes/reports.ts`, `transactions.ts`, `plan.ts`; in `apps/web/src`: `App.tsx`, `lib/navigation.ts`, `pages/reports/`, `components/reports/`, `components/charts/`, `components/plan/DrillPanel.tsx`, `pages/TransactionsPage.tsx`; `docs/phase-6-gate.md`.

| Step | Work | Needs | Proven by |
| --- | --- | --- | --- |
| R0 | Scaffold and migration, above | Phase 5 merged | green tree |
| R1 | `ledgerFilterSql`, filters on the three loaders, decision 3, tag, account and payee filters in the register | R0 | equality rule on `seedPlanFixture` and random ledgers; accounts partition the ledger; −100 split 60 / null 40 gives 6000 and 1 row of 4000 |
| R2 | `comparisonWindows`, `buildSankey`, savings rate, `writeCsv` | R0 | the design's tables; Sankey balances to the cent on random input; hostile CSV cells |
| R3 | Report services and routes, five reports, JSON and CSV from one call | R1, R2 | [seed] figures: 261649; 4729 and 2997 bp; 46149 from balances; 2454576 run rate; net worth 575000 |
| R4 | Report pages, filters in the URL, Sankey, bars, tables, drill-down | R3 | Chromium at desktop width and 390 px; a figure equals the list behind it |
| R5 | Gate suite and `docs/phase-6-gate.md` | O4, I5 | §4 |

### Lane O: OFX and QFX

Owns `packages/shared/src/ofx.ts`, `ofxApi.ts`, `csv.ts`, `enums.ts`, `investmentsCsv.ts`, `__fixtures__/ofx/`; `packages/db/src/schema/sources.ts`; services `csvImport.ts`, `ingest.ts`, `investmentTxns.ts`, `holdings.ts`, `lots.ts` and a new `ofxImport.ts`; `apps/api/src/routes/import.ts`, `views/investments.ts`; `apps/web/src/pages/ImportPage.tsx`, `components/import/`.

| Step | Work | Needs | Proven by |
| --- | --- | --- | --- |
| O1 | `parseOfx`: limits, encodings, tokenizer, values; fixtures, hostile ones too | nothing (new files) | fixtures; 5 MB cases under 2 s; `20261001230000[-7:MST]` is October 1 |
| O2 | Bank and card rows: ids, duplicates, suspects, corrections; `csvIdScheme` | O1, R0 | the five cases of design §2.6; a CSV then OFX of the same period adds nothing |
| O3 | Investment statements, `findSameTrades`, `undoImport` for every kind | O2 | 100 shares at 50.00 with 25.00 gives −502500; two CSV buys and three OFX buys give one new; undo restores ledger, lots, positions |
| O4 | Preview and commit routes, the page's tab | O3 | API suites with a viewer 403; Chromium at both widths |

### Lane I: install, restore test, performance

Owns `deploy/**`, `README.md`, `.env.example`; `apps/api/src/app.ts` (after R0), `config.ts`, `lib/backupStatus.ts`, `routes/system.ts`, `deployScripts.test.ts`, `deployConfig.test.ts`; `packages/shared/src/systemApi.ts`; services `dashboard.ts`, `cashflow.ts`; `packages/db/bench/`; `packages/retirement/**`; `apps/web/vite.config.ts`, `index.html`, `public/`, `pages/SettingsPage.tsx`, `components/settings/`, `components/dashboard/`, `components/plan/PlanGrid.tsx` and `PlanCell.tsx`, `components/Layout.tsx`.

| Step | Work | Needs | Proven by |
| --- | --- | --- | --- |
| I1 | Monthly restore check in `--nightly`, orphan cleanup, status files and modes, `--health` | nothing | `deployScripts.test.ts` on a simulated clock: due, not due, New Year, retry, other databases left alone; a container restarted every week is still reported overdue |
| I2 | Icons, manifest, head tags, `no-store` hook, install card, offline notice | R0 for `app.ts` | Chromium install criteria; no `/api` URL in Cache Storage; every route's header |
| I3 | Status mount, `GET /api/system/backups`, Backups card, dashboard line | I1, R0 | the cases of design §4.2; the mount is read-only and only `status` |
| I4 | Bench generator; `latestBalances` by lateral join with decision 4; the dashboard reads the plan once | R1 | old and new query equal on random data; `loadCategoryActuals` called once; the longer range's first summary equals the one-month plan |
| I5 | Grid measured at 1280 and 390 px; simulation bench on an idle machine; tuning where a budget fails | I4; the other lanes stopped | design §5.3; T41 digests unchanged after any engine change |

`accounts.ts`, `recurring.ts` and other services are read, not edited. Lane O calls `writeReportedBalance` and `replaceHoldingSnapshot`, which it owns.

## 3. Build order

```
R0 ─ R1 ─ R2 ─ R3 ─ R4 ──────── R5 (gate)
 │    └──────── I4 ── I5 ───────┤
O1 ─ O2 ─ O3 ─ O4 ──────────────┤
I1 ─ I2 ─ I3 ───────────────────┘
```

## 4. Gate (proposed; the spec has none)

1. The equality rule holds on the generated ten-year ledger, and every report's CSV equals its page.
2. The Sankey balances to the cent on that ledger.
3. An OFX file imported after a CSV of the same period adds nothing, for a bank and for a brokerage account; undo returns ledger, lots and positions to their former state.
4. A restore check run by the schedule passes on a real encrypted backup and shows in Settings; a missed one shows as overdue.
5. The app installs in Chromium, and no financial data is in any browser cache.
6. The budgets of design §5.3 are met on an idle machine.
7. A review by agents who built none of it, and a fix round.

## 5. Deviations from the spec, unverified facts, owner's questions

**Deviations** (flagged)

- *OFX* is built here; the spec's source table says Phase 3, its build list Polish.
- *Restore test* restores into a throwaway database, not a throwaway container: a container needs the Docker socket, which is root on the host. It proves the file decrypts and restores, not that a new server can be built from it.
- *Tag filter* does not apply to net worth; balances have no tags.
- *Sankey* has a hub, "Money in", between income and buckets.
- *Bucket override* per transaction stays an unused column.
- *Budgets* are our proposals; the spec names no numbers.

**Not verified** (design §8; the OFX specification's hosts were refused by the network): element and field names below class level, the 255-character FITID, the sign of a buy's `TOTAL` (one source each); the meaning of `CORRECTACTION` (one project); the sign of `UNITS` in a sale, `AVGCOSTBASIS`, `AVAILCASH`, `CURRENCY` (no source; the design does not depend on them); the 80% safe zone of maskable icons. Timings were taken on a shared machine, about ±30%. The simulation bench read 8.35 and 6.72 µs per path-year against a budget of 5 while other work ran; I5 repeats it.

**Questions for the owner**, each with the default that is built: savings rate as kept ÷ take-home income, with goal savings beside it; rent and insurance count as subscriptions, as on the Subscriptions page; one real OFX or QFX file per institution, account numbers removed (until then the unverified signs stand); no import of categories from the current budgeting app; the throwaway database; return of capital and average cost not built.

Only the owner can do: install on a real phone (its certificate must be trusted), and try a real file from each institution.

## 6. Build record

One section per lane; each lane writes only in its own.

### Lane R

**R0, scaffold.** Migration `0016_phase6_indexes` with the three indexes; the empty modules of `packages/shared` and the reports service, exported; `reportsRoutes` at `/api/reports` and `systemRoutes` at `/api/system`, registered without a route in them; `/reports` in the app and the navigation, a page that says no report is available until R4; "Import CSV" is now "Import".

- `UuidList` removes duplicates in any letter case before it counts to 50, and returns lower-case ids. `QueryUuidList` of the Phase 3 contracts stays as it is.

**R1, one definition of actual.** `services/planScope.ts` holds the line rules and the `LedgerFilter`; the plan's loaders take a filter and are what the grid, the retirement baseline and the reports read. A split line without a category is uncategorized in the badge, its list, the register filter and the baseline. New register filters: `accountIds`, `tagIds`, `payeeId`, `buckets`, `goalTransfers`; `GET /api/tags`.

- `uncategorized.count` counts transactions, so it is the length of its list; the cents are of the uncategorized lines only, and both gross sums are carried.
- `buckets`, `goalTransfers` and `payeeId=none` are not in the design's filter list. Without them the "Transfers to goals" and payee rows would have no list that equals them.
- `countsInPastNetWorth(asOf)` is decision 4 as a condition. The net worth report uses it; the dashboard's "a year ago" (I4) can take the same one.

**R2, arithmetic and CSV.** `reports.ts` (comparison windows, changes, shares, savings rate, the Sankey, which throws when it does not balance) and `csvWrite.ts`, both pure.

- "Other (n)" folds every group of the Sankey after 12 (refunds, withdrawals and reversals too), not only the four buckets; 13 categories give "Other (1)".
- The CSV writer prefixes `'` also when the risky character follows spaces, and keeps one of the spaces.

**R3, services and routes.** Five `*Report` services; `GET /api/reports/<name>` and `/<name>.csv` make the same call; the CSV is built from the JSON contract in `reportsCsv.ts`.

- A row's `count` is transactions, a split one once, so it equals its list; the total's count is not the sum of the rows' when a split has lines in several rows.
- Subscriptions: first and last charge, the price change and the year totals are within the period, and a year the period cuts is marked. `categoryIds` narrows on the server. The trend needs a first charge at least 24 months old.
- Net worth: a period with no month end up to today has no points. `endedAccounts` is listed beside `startedAccounts`. Tags are ignored and the response says so.

**R4, pages.** `/reports` with five tabs; one filter bar whose state is the URL (a preset by name, so a bookmark follows the calendar; dates when custom); the CSV link is the page's own query; every chart has its table. On a phone the cash flow page shows its table first and a button draws the Sankey, which scrolls sideways.

- `DrillPanel` takes a report's query as well as a plan cell's, and adds up the rows in the direction of the figure. In a split row it shows only the lines the figure counts. In the plan's uncategorized panel a split row now shows its uncategorized part, not the whole amount.
- The register has a tag select. The filters a report's link sets (several accounts or tags, a payee, buckets, goal transfers) appear as chips, without a control of their own to set them.
- Income report: the savings rate is a column, not a line on a second axis. A subscription's list opens in the register, not in a panel. The cash flow table has no drill-down; the spending report has the same categories with one.
- Labels of the Sankey: a bucket whose refunds were drawn on the left says "(net …)", the plan page's figure.
- Checked in headless Chromium at 1280 and 390 px, light and dark, on a random ledger: no sideways overflow of the page, no script error. Every row of the spending report by category and by payee under four filter sets, and every subscription (235 figures), equalled the register's list in amount and count; `reports.test.ts` keeps that check.

**R5, gate.** `apps/api/src/polishGate.test.ts` and `docs/phase-6-gate.md`. Conditions 1 to 5 hold; 6 misses the simulation's time on three threads; 7, the review, is still to be done. Also closed here:

- *An OFX row a CSV dates by another day* was imported a second time. `findRenumbered` now takes such a CSV row, when the statement covers its day and no other row of the statement is it, as a suspect (5 days, strongly similar text). Feed and manual rows are as before.
- *R4's two gaps*: every monthly chart has a month table, and the register has controls for all filters ("More filters"), so what R4 says above of both is out of date.
- *I5's two grid defects*: a focused cell scrolls out from under the name column, and nothing shows through that column in compact. Grid times measured again after it, in budget.
- *The backup container's first start* could fail on a status folder Docker had made as root; `backup.sh` makes it before it hands the folder over.
- The 5 MB parser tests measure processor time, not wall time. The import page was checked as a viewer and in dark mode. The container stack was built and run (gate document).

### Lane O

**O1, parser.** As designed in §2.1 to §2.7, in `packages/shared/src/ofx.ts`. Two more error codes: `not_ofx` (no `<OFX>` element) and `unsupported_security`. Position rows are numbered after the transactions, so that a choice names one row of the statement.

**O2, bank and card rows.** As designed in §2.5 and §2.6. Also:

- A probable duplicate is also looked for among feed and manual rows, within 5 days and only when the texts are strongly similar.
- Corrections are listed and never applied.
- `stats.ofxKey` is the hash of the statement's account; no account number is in `stats`. The raw file in `import_log` holds it.

**O3, investments and undo.** As designed in §2.7 and §2.8. Also:

- `undoImport` is in the new `importUndo.ts`. It also puts back the bank rows an import had marked as transfers and a bank balance it recorded. "Edited by hand" includes memo, basis and lot picks.
- Not reverted by an undo: rows the import updated rather than created, and securities it created. (Both are since the improvements: `docs/improvements.md`, import lane.)
- A positions CSV imported before this release has no `before`, so it cannot be undone (409 `not_undoable`).
- An empty position list is not written: it would empty the account.

**O4, routes and page.** As designed in §2.8. Also:

- The preview takes an optional statement, account, `flipSigns`, `cashChoice` and choices, to compare one statement with the account chosen. The commit has two more switches: `flipBalance` (a card whose file states what is owed as positive) and `importPositions` (transactions only).
- A security chosen for one row counts for every row that names the same security. `acceptIncomplete` is about unreadable positions only.
- New routes for every kind of file: `POST /api/import/:id/undo` and `GET /api/import/history`. The older `/import/csv/...` ones stay. The history is below all four tabs of the page.
- The API suite holds a viewer to 403 on preview, commit and undo. In Chromium, at 1280 px and 390 px: bank, card and investment files, the cash question, both refusals, the question before another account, undo from the result and from the history with an edited row; no sideways scroll and no console error but the refused requests' own.

### Lane I

**I1, restore check.** As designed in §4.1. Also:

- A check that is cut off (any exit status but 0 and 1) is recorded as failed by the nightly loop.
- `restore-check-since` takes its time from `started`, so the first start has one time for both.
- Without `restore-check-ok` and `restore-check-since` the healthcheck says nothing about restore checks: that is an installation that never ran `--nightly`. A file that is there but unreadable counts as overdue.
- The orphan cleanup is in `restore.sh --check`, which has the connection settings; it never drops `POSTGRES_DB`.
- Run in the backup image (busybox) against a Postgres 16.15 container with a migrated, empty database: the scheduled check restored the encrypted backup of the same night and the healthcheck passed; with a database that is not Meridian's the check failed and the healthcheck said why; a day-old copy was dropped.

**I2, install.** As designed in §3. Also:

- One hook sends `no-store` for every path under `/api`, the 404 of an unknown one included. Routes that set the header themselves still do.
- The message keeps "The app tries again on its own.", which existing tests hold it to. The full-screen message of a first load has the same advice in place of "The API is unreachable" (a line in `App.tsx`, lane R's file; three assertions follow the new words).
- Where the browser offers no prompt and is not iOS, the card says to use the browser's menu.
- The Tailscale certificate is copied into Caddy's data volume and named in the Caddyfile by hand; the README has the commands. Caddy 2 loaded that configuration here with a self-signed certificate; a real Tailscale certificate was not tried.

**I3, backup status.** As designed in §4.2. Also:

- `BACKUP_HEALTH_MAX_AGE_HOURS` and `BACKUP_RESTORE_CHECK_MAX_AGE_DAYS` reach the web container too, so that the app and the healthcheck use the same limits.
- A restart does not make an old backup current in the app; in the healthcheck it does, as before, so that a server that was off can make its next backup.
- A failing off-site copy, or a status file that cannot be read, is `failed`. A folder without `started` is `overdue`.

**I4, dashboard performance.** As designed in §5.2, points 2 and 3. Also:

- The dashboard reads the grid once, from this month to the month of the 30th day. When a month ahead has no typed plan, the averages still read three months of actuals; that is one more query over those months, not over the ledger.
- `latestBalances` for a past day uses lane R's `countsInPastNetWorth`; the year-ago figure of the dashboard so follows decision 4.
- `pnpm --filter @meridian/db bench` (with `TEST_DATABASE_URL`) generates the ten years, prints the table and drops its database; `PERF=1` runs the budgets with a factor of 2 as a test. The reports join the table in I5.
- Measured on the shared machine while a test suite ran (load average 4.9), 65,049 transactions: `getDashboard` 393 ms (the design measured 640 to 700), `netWorth` 2 ms (66 to 74), `getPlan` 224 and 255 ms, one cell 4 ms, import of 5,000 rows 6.1 s, its undo 0.3 s. I5 repeats this on an idle machine.

**I5, measured with no other builder at work** (load average 1 to 2; the host's speed still varied by up to about 2×). Every budget of design §5.3 is met but the simulation's two times.

- *Database*, 65,049 transactions, the reports now in the bench, three runs: `getPlan` 208 to 242 ms, `getDashboard` 337 to 427 ms, one cell 4 to 5 ms, import of 5,000 rows 5.7 to 6.1 s, every report 2 to 66 ms over 12 months and 10 to 367 ms over 120. Spending by payee over 120 months had missed (1,090 to 1,131 ms against 500): it read the ledger once per comparison window, by payee, category and month. `loadWindowActuals` now sums all windows in one pass and `loadPayeeActuals` groups by bucket, not category; 349 to 367 ms. Twenty reports were byte for byte the same before and after (edits in lane R's `plan.ts`, `reports.ts` and `ledgerFilter.test.ts`).
- *Plan grid*, 100 categories × 24 months, built app and real API in headless Chromium, 1280 and 390 px, normal and compact. Before: first paint after the data at most 192 ms, an edit to updated totals at most 379 ms, but scrolling had tasks of 55 to 82 ms. Now, over 56 page loads: longest scrolling task 47 ms in normal and 32 in compact, no task over 50 ms; first paint at most 169 ms, an edit at most 397 ms.
- What changed in the grid: rows, cells and the month strip are memoized; the overscan is 4 rows, not 8; compact mounts only the months in view and two on each side (all its cells have one height, so no row can jump). Normal density still mounts every month. The focused column stays mounted, so a draft scrolled out of view is kept. `columnWindow` is in `lib/plan.ts`.
- *Simulation*. In paired runs of old and new code the medians per path-year fell from 9.56 to 7.25 µs (parametric) and 7.61 to 6.03 (bootstrap), and the wall on three threads from 2.37 to 2.12 s and 2.23 to 1.86 s. **The budgets are not met reliably here.** Final code: five bench runs gave 4.26 to 7.47 µs (parametric) and 3.81 to 6.85 (bootstrap) against 5; three `PERF=1` runs gave 2.33 to 2.87 s against 2 in all six wall rows, and missed the parametric one-thread row in two of three. The rows for call counts and garbage collection pass. The engine of Phase 4, unchanged, read 3.15 to 3.31 µs in its own gate and 5.1 to 10.8 on this host now, so much of the miss is the host; that is an inference, to be settled on the home server.
- The results did not change: a fingerprint of 52,873 paths over 47 plans is the same before and after, and the T41 digests are untouched. A repeat of the last tax evaluation is answered from memory, the tax tables copy their unindexed part, and withdrawal tiers are built only in a year that needs money.
- `RETIREMENT_THREADS=auto` ignored a container's CPU quota, which Node does not report: under `--cpus=1` three threads took 9.9 s against 5.6 on one. It now takes the cgroup limit, rounded up, as a ceiling (`apps/worker/src/env.ts`, outside the lane's list). Run in containers on a cgroup v1 host; version 2 is covered by fixture files only. The Phase 4 gate still lists this as not tested.
- Seen, there before, not changed: the grid does not scroll a focused cell out from under the sticky name column (moving left through 24 months, 9 to 23 of 23 steps end covered), and in compact the "⋯" buttons show through that column. Both are in `PlanPage.css`.

## 7. Review and fix round

Two reviews on 2026-12-24 by agents who built none of the phase, one of the reports and the OFX import, one of the deployment and the installed app: 13 findings, 2 high, 6 medium, 5 low. Each was reproduced on the branch first. **All 13 were real and are fixed**; none was rejected.

| Finding | What was wrong | Now |
| --- | --- | --- |
| OFX-1, high | An investment file cut before its list of securities moved known trades to a nameless security, and undo left them there | The file is refused. A whole file without the list keeps the stored securities. Undo puts back the rows and trades an import changed |
| OFX-2, high | A cut bank file imported its half-written last row with a wrong amount | Refused (`cut_short`), in the preview and by the commit. A test cuts the file at every position |
| OFX-3 | A cut file replaced the day's positions and lowered the balance | Refused |
| OFX-4 | A bank that numbers each file from 1 overwrote older purchases, shown as "already imported" | Another purchase under a used id is a row of its own, with a warning. A correction under an id still updates, but the preview counts it and undo reverts it |
| OFX-5 | Equal purchases on other days counted as duplicates of the feed's: 1 of 3 new coffees imported | Another day is only ever a suspect, which "import anyway" adds: 3 of 3 |
| OFX-6 | A CSV after a statement added a purchase again when the two date it differently | A suspect, with the same checkbox on the CSV tab |
| OFX-7, low | `-1,500` was read as −1.50 | A row error |
| OFX-8, low | 20,000 rows of one amount against 20,000 feed rows blocked the API for 217 s | 1.6 to 2.0 s, longest block 0.18 s. See below for the worst case |
| REP-1, low | Charts of small amounts repeated the labels $1 and $0 | Labels a dollar apart at least; an empty period says so |
| deploy-01 | With packets dropped, the installed app showed "Loading…" for 4.5 minutes | "Can't reach Meridian" after 8 s (8.3 s measured in Chromium), and it recovers by itself. Other reads stop after 30 s; changes and imports have no limit |
| deploy-02 | A restore check that Postgres stopped was reported as a damaged file | The status holds Postgres's own first error |
| deploy-03, low | After `BACKUP_COPY_CMD` was removed the app said "Failed" until the next backup | Cleared when the nightly loop starts |
| deploy-04, low | Security headers came twice through Caddy, two with different values | The app alone sets them. Checked in the built stack behind Caddy: each comes once |

The rules for ids and days are in the design, §2.3, §2.4, §2.6, §2.7 and §2.8, each marked as changed by the review. One expected value changed, with its derivation in the test: the feed's AMAZON of 10-12 against the statement's 10-13 was a duplicate and is a suspect. Nothing is added in either case.

Of the gate's open items:

- *A CSV row dated before the statement begins* is now a suspect if it and the file's row are alone: no other row of that amount and text within 5 days. Where there are several, all are imported; a purchase too many can be seen and deleted, one too few cannot.
- *Undo of changed rows* works, as above. Still not undone at the time (closed since, `docs/improvements.md`): securities the import added, split lines and lot picks that a change had dropped, positions CSVs imported before this release, imports made before this fix (they stored no former values).
- *Simulation speed*: measured again and missed at that time. Met since: see "Condition 6" below.
- Left alone: two scratch databases on the build machine, `meridian_test_175d372f7369` and `meridian_test_b8b45d2f336d`, whose owner is not known.

Known limits of the new rules:

- The same amount and text within 5 days under a used id reads as a correction of the date, and the older purchase is moved. The preview marks it "will be changed".
- A deleted row's id stays known, so a different purchase that a bank gives the same id stays out.
- The worst case left for OFX-8 is thousands of different texts with one amount in one month: 20,000 against 20,000 took 6.5 s with one block of 4.5 s.
- Importing 20,000 rows takes about 21 s here; the API answers other requests meanwhile (longest block 0.18 s).

## 8. Last check before hand-over (2026-12-24)

Findings on the app as a new owner meets it, each reproduced and fixed with a test. Those about investments are in `docs/phase-3-plan.md`.

- **Unsaved edits.** `apps/web/src/lib/unsavedGuard.ts` replaces the planner's own guard. Every form with typed input asks before a link, Back or Forward, closing the tab and Sign out: settings, rules, split lines, transactions, recurring items, goals, accounts, positions, trades, securities, allocation targets, statement rows, the planner, and a plan cell being typed in. For Back the app now runs on a data router with one catch-all route (`main.tsx`, `LeaveBlocker.tsx`). Not asked: closing a form on its own page, what-ifs (never saved by design), a chosen import file, and adding or renaming a category.
- **Viewers.** Recurring and the bank CSV import showed a viewer the owner's controls, which only answered "forbidden". Hidden now; `viewerPages.test.tsx` renders both pages in each role.
- **Plan.** When a cell's menu closes, Escape returns the focus to what opened it, and an action moves it to the cell's menu button. Not to the input: an input that takes the focus starts a draft from the old value.
- **Cash flow.** A plan less than $1 above its category's recurring items is rounding and not listed. A larger difference is worded as above its items, apart from amounts with no item at all (`unscheduled[].hasSchedule`; changes audit decision A14 of phase 2).
- **Low-point label.** It starts or ends at its point near the chart's edges and covers the line behind it.
- **Deleting a transaction** no longer asks the API for its transfer candidates.
- **Payees.** A `*` after an unknown processor keeps the merchant's name.
- **Setup.** The README says how devices find the server, to create the owner at once, and how to make and check a first backup. `restore.sh` refuses a value in `.env` whose `$` Docker Compose expands.
- **Holdings.** The Securities figure held the reported cash that the Cash figure beside it shows; it leaves it out now, so the two add up to the total.

A check by an agent who wrote none of these fixes went through all 20 findings of this round on the merged code and found each gone. It found one thing that is still open, see decision 9 in `docs/phase-3-plan.md`.

## 9. Condition 6: the simulation's speed (2026-12-24)

The budget (5 µs per path-year on one thread, 2 s on three threads with their start and the aggregation) was missed at 5.66 to 6.63 µs and 2.38 to 2.96 s. It is met now; the runs are in the gate document. In alternating runs of the bundled engine, old and new, medians:

| | Old | New |
| --- | --- | --- |
| One thread, parametric | 5.45 µs | 3.18 µs |
| One thread, bootstrap | 5.81 µs | 3.09 µs |
| Three threads, parametric | 2,356 ms | 1,294 ms |
| Three threads, bootstrap | 2,215 ms | 1,186 ms |

**No result changed.** The fingerprint of 52,873 paths over 47 plans is the same after every step (`9c2d8246…`; it differs from I5's because engine 2.0.2 changed results on purpose between the two). The T41 digests, R1 to R5 and the Phase 5 gate's digests pass untouched, that gate with `GATE=full`.

What the profiles showed, and what was done:

- **Constants in the bundle.** The bundler turns a module's `const` into `var`, so V8 loaded every record's slot number at run time instead of folding it in. `scripts/topLevelConst.mjs` puts the `const` back where nothing reassigns the variable. It applies to every bundle of the app. Unbundled, V8 does not fold an imported constant either, so the hot modules name their own (`const TI = TI_`).
- **Transferred results.** Moving a chunk's arrays to the main thread, instead of copying them, made V8 drop all compiled code of that thread that reads typed arrays, and compile it again to slower code. The arrays are copied now; `pool.test.ts` guards it. This deviates from `docs/design/phase-4/engine-and-returns.md` §2.5 and §3.13.
- **Preparation in each thread.** Every thread validated and compiled the plan again, about 70 ms. The main thread now sends the prepared tables.
- **Aggregation.** The yearly percentiles are picked by rank (`orderStatistics.ts`) and not by sorting every year: about 65 ms instead of 140.
- **Work nobody needs.** Only the tax table of the status filed in a year is indexed. The federal tax of a full year no longer divides and multiplies by 1. Social Security is not evaluated before anyone can be paid, nor contributions in years without any, nor conversions in a plan without any. A repeated evaluation becomes the year's record and is not copied. Sales and purchases are listed for taxable accounts and recorded paths only.
- **Memory.** `findStep` in `withdrawals/plan.ts` allocated about 1 KB a path until V8 optimized it, late in a run. The test that mostly ends it is now asked by its caller. Over the 2,000 paths of the check the engine allocates about 0.4 MB instead of 2.

Tried and left out: longer functions. Compiling a whole year as one function would save about another 15%, but would be hard to maintain and slower to start.

What is left is spread evenly: no line of the year loop takes more than about 1.3% of the time.
